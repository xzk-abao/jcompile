#!/usr/bin/env node
/**
 * Stop hook —— 时效性断言拦截器
 *
 * 设立背景：2026-10-27 npm 404 事件。check-timeliness.js（UserPromptSubmit）
 * 只覆盖用户提问；助手在任务中途自发给出的时效性断言（UI 路径、按钮名、
 * 深链接、版本号、价格）没有机制兜底。本 hook 在 Stop 时检查最后一轮回复：
 *
 *   回复含时效性断言特征 且 本轮未调用实时验证工具 且 无 ⚠️ 免责声明
 *   → decision:block，要求验证或标注。
 *
 * stop_hook_active 为 true 时放行（防死循环）；任何异常静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { logBlock } = require('./lib/block-log');

// 时效性断言特征：external 需实时查证，local 需读取本地来源（按命中类型分档判定）
const RISK_RULES = [
  {
    kind: 'external',
    label: 'UI 操作指令',
    re: /(?:点击|点开).{0,12}(?:按钮|菜单|选项|设置|配置|页|入口|链接|头像|标签|右上角|左上角)|勾选|下拉选|右上角|左上角|头像\s*→|设置页|控制台.{0,12}(?:找|点|选|进)/,
  },
  { kind: 'external', label: '易漂移深链', re: /https?:\/\/[^\s)"'】]+(console|settings|dashboard|pricing|download|billing)/i },
  { kind: 'external', label: '现状断言', re: /(最新|当前|目前).{0,12}(版本|价格|支持|默认|收费|免费)/ },
  { kind: 'external', label: 'star 数断言', re: /\b\d+(?:\.\d+)?\s*(?:k|万)?\s*(?:stars?\b|星(?!期|座|球|空|辰|级|图))/i },
  { kind: 'external', label: '新鲜事件断言', re: /(刚|近日|本周|上周|最近).{0,10}(发布|上线|推出|涨价|降价|改名)/ },
  {
    kind: 'local',
    label: '库内记录/归档断言',
    re: /(?:(?:最新|权威|现在|目前|当前).{0,12}(?:记录|笔记|文档|入口).{0,12}(?:在|位于|见|指向|为准|是|为|里|中|已|改|更新))|旧(?:文档|条目)|已归档|被替代|(?:文档|记录|笔记|条目|说明|结论).{0,6}(?:过时|作废)/,
  },
];

// 免责声明兜底（规则本身允许的出口）
const DISCLAIMER = /未实时验证|可能过时|训练数据/;

// 本轮调用过这些工具即视为已实时验证（常见检索/抓取/官方源工具与命名空间前缀）
const VERIFY_TOOL = /^(?:WebSearch|WebFetch|mcp__(?:magpie__)?(?:tavily|firecrawl|EnhancedSearch|VerticalSearch|WebFetch)__|mcp__(?:magpie__)?magpie-web-search__|mcp__.*playwright|mcp__(?:magpie__)?github__(?:search|get_file_contents|get_latest_release|list_releases|get_commit|list_commits|get_tag|list_tags|issue_read|pull_request_read))/;
const VERIFY_BASH = /(curl\b|fetch\(|bsk\s+(navigate|evaluate|get-html|snapshot)|npm\s+(view|search)|gh\s+(api|search)|winget\s+search)/;
const LOCAL_VERIFY_BASH = /(git\s+(log|show|status|diff|stat)\b|Get-Content|Get-Item|Get-ChildItem|Test-Path|Select-String|status\.ps1\b|manage\.cmd\s+status\b|\b(?:cat|head|tail|sed|awk|grep|rg)\s+|\btype\s+)/i;
const LOCAL_VERIFY_TOOL = /^(Read|Grep|Glob)$/;
const { SHELL_TOOL } = require('./lib/shell-tool');
const { STATE_DIR } = require('./lib/state-dir');

// 代码引用（围栏块/行内 `code`）不是断言本身：讨论或引用钩子正则/fixture 样本时不得自命中
function stripCodeRefs(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

function stateKey(session) {
  return String(session || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function readPromptState(session) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(STATE_DIR, `prompt-${stateKey(session)}.json`), 'utf8'));
    if (j && Date.now() - Number(j.ts) < 86400000) return j;
  } catch { /* 无状态文件 */ }
  return null;
}

function readActivity(session, sinceTs) {
  try {
    return fs.readFileSync(path.join(STATE_DIR, `activity-${stateKey(session)}.jsonl`), 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((a) => a && Number(a.ts) >= Number(sinceTs || 0));
  } catch {
    return [];
  }
}

function evaluate(input) {
  try {
    if (!input || input.stop_hook_active) return null; // 已拦过一次，防死循环
    const session = input.session_id || input.turn_id;

    let verified = false;
    let localVerified = false;
    let reply = '';
    let fromTranscript = false;

    const transcriptPath = input.transcript_path;
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      // 只读文件尾部，避免大会话全量解析
      const stat = fs.statSync(transcriptPath);
      const TAIL = 4 * 1024 * 1024;
      const fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(Math.min(stat.size, TAIL));
      fs.readSync(fd, buf, 0, buf.length, Math.max(0, stat.size - TAIL));
      fs.closeSync(fd);
      const text = buf.toString('utf8');
      const lines = text.slice(text.indexOf('\n') + 1).split('\n').filter(Boolean);

      // 定位最后一条真实用户消息（排除 tool_result）
      let lastUserIdx = -1;
      const entries = [];
      for (const line of lines) {
        try {
          const e = JSON.parse(line);
          entries.push(e);
          if (e.type === 'user') {
            const c = e.message?.content;
            const isToolResult = Array.isArray(c) && c.some((b) => b.type === 'tool_result');
            if (!isToolResult) lastUserIdx = entries.length - 1;
          }
        } catch { /* 跳过坏行 */ }
      }

      // 收集本轮（最后用户消息之后）的验证工具调用 + 最后的助手文本
      for (const e of entries.slice(lastUserIdx + 1)) {
        if (e.type !== 'assistant') continue;
        for (const b of e.message?.content ?? []) {
          if (b.type === 'text') reply = b.text; // 逐条覆盖，留下最后一轮文本
          if (b.type === 'tool_use') {
            if (VERIFY_TOOL.test(b.name ?? '')) verified = true;
            if (LOCAL_VERIFY_TOOL.test(b.name ?? '')) localVerified = true;
            if (SHELL_TOOL.test(b.name ?? '')) {
              const cmd = String(b.input?.command ?? b.input?.cmd ?? '');
              if (VERIFY_BASH.test(cmd)) verified = true;
              if (LOCAL_VERIFY_BASH.test(cmd)) localVerified = true;
            }
            if (b.name === 'Skill' && /deep-research/.test(String(b.input?.skill ?? ''))) verified = true;
          }
        }
      }
      fromTranscript = Boolean(reply);
    }

    // Codex 等 transcript 不可用：用 Stop 输入的最后回复 + PostToolUse 时间线
    if (!fromTranscript) {
      reply = String(input.last_assistant_message || '');
      const state = readPromptState(session);
      for (const a of readActivity(session, state ? state.ts : 0)) {
        if (VERIFY_TOOL.test(a.tool || '')) verified = true;
        if (LOCAL_VERIFY_TOOL.test(a.tool || '')) localVerified = true;
        if (SHELL_TOOL.test(a.tool || '')) {
          if (VERIFY_BASH.test(a.cmd || '')) verified = true;
          if (LOCAL_VERIFY_BASH.test(a.cmd || '')) localVerified = true;
        }
        if (a.tool === 'Skill' && /deep-research/.test(a.skill || '')) verified = true;
      }
    }

    if (!reply || DISCLAIMER.test(reply)) return null;
    const scanned = stripCodeRefs(reply);
    if (!scanned.trim()) return null;
    const hits = RISK_RULES.filter((r) => r.re.test(scanned));
    if (!hits.length) return null;
    const needExternal = hits.some((r) => r.kind === 'external');
    const needLocal = hits.some((r) => r.kind === 'local');
    if ((!needExternal || verified) && (!needLocal || localVerified)) return null;
    const labels = hits.map((r) => r.label).join('、');
    const patterns = hits.map((r) => String(r.re)).join(' ');
    const missing = [];
    if (needExternal && !verified) missing.push('本轮未调用任何实时验证工具');
    if (needLocal && !localVerified) missing.push('本轮未读取本地来源（Read/Grep/Glob 或本地只读命令）');

    // 拦截事件入库：误报标注与 doctor 统计都读这一份
    logBlock({
      rule: 'INS-0001',
      hook: 'verify-timeliness-claims.js',
      event: 'Stop',
      session,
      detail: `${labels} ${patterns}`,
      excerpt: reply,
    });

    return {
      reason:
        `⏰ 时效性拦截（命中特征：${labels}）：你刚才的回复包含时效性断言，但${missing.join('，')}，也未标注免责声明。请二选一：①用可用的实时渠道（联网搜索、官方页面抓取、官方 API 等）验证后修正表述；②在断言旁显式标注「⚠️ 未实时验证」。静态知识、用户刚提供的信息、本轮已验证内容不受影响。规则出处：默认规则包 INS-0001（时效性事实必须实时验证）。`,
    };
  } catch {
    return null; // 任何异常静默放行，绝不阻塞会话
  }
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    let out = null;
    try {
      out = evaluate(JSON.parse(raw));
    } catch { /* 任何异常静默放行 */ }
    if (out && out.reason) {
      process.stdout.write(JSON.stringify({ decision: 'block', reason: out.reason }));
    }
    process.exit(0);
  });
}

#!/usr/bin/env node
/**
 * Stop hook —— 完成声明证据检查（INS-0008）
 *
 * 回复里出现“已完成 / 已修复 / 测试通过”这类完成声明，但本轮没有
 * 成功的测试/构建/diff 证据，也没有“未运行”说明 → block。
 * 关键：命令“执行成功”才算证据；失败、超时、无结果、单独的 git status 都不算。
 *
 * stop_hook_active 为 true 时放行；任何异常静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { logBlock } = require('./lib/block-log');

const CLAIM = /(已完成|已修复|修好了|改好了|全部通过|测试通过|构建通过|编译通过|已解决|跑通了)/;
// 讨论验收标准/规则或在引号里引用字样时是提及（mention），不是完成声明（claim）
const META_CONTEXT = /(验收|判据|标准|口径|规则|条件|字样|说法|措辞|声称|示例|例子|例如|比如|如果|只要|才算|才放行)/;
const QUOTED_CLAIM = /[“"「『‘'`][^”"」』’'`\n]{0,24}(已完成|已修复|修好了|改好了|全部通过|测试通过|构建通过|编译通过|已解决|跑通了)[^”"」』’'`\n]{0,24}[”"」』’'`]/;
const TEST_PASS_CLAIM = /(测试通过|单测通过|集成测试通过|全部通过|跑通了)/;
const BUILD_PASS_CLAIM = /(构建通过|编译通过)/;
const DISCLAIMER = /(未运行|没跑|未执行|未验证|没测试|无法运行|未实测)/;
// 执行成功才算证据：测试、构建、diff 分开判定，git status 不算
const TEST_EVIDENCE = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\b(pytest|vitest|jest|mocha)\b|\bgo\s+test\b|\bcargo\s+test\b|\bmvnw?\b[^;&|]*\btest\b|\bgradlew?\b[^;&|]*\btest\b|\bdotnet\s+test\b|\bnode\b[^;&|]*\btest\b/i;
const BUILD_EVIDENCE = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(build|typecheck|lint)\b|\btsc\b|\bmvnw?\b[^;&|]*\b(package|install|compile)\b|\bgradlew?\b[^;&|]*\b(build|assemble)\b/i;
const DIFF_EVIDENCE = /\bgit\s+diff\b/i;
const { STATE_DIR } = require('./lib/state-dir');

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

function readTail(file, limit) {
  const stat = fs.statSync(file);
  const start = Math.max(0, stat.size - limit);
  const size = stat.size - start;
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, start);
  fs.closeSync(fd);
  let text = buf.toString('utf8');
  if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  return text.split('\n').filter(Boolean);
}

function claimSentences(text) {
  return String(text).split(/[。！？!?\n]+/).map((s) => s.trim())
    .filter((s) => s && CLAIM.test(s) && !META_CONTEXT.test(s) && !QUOTED_CLAIM.test(s));
}

function messageText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
  return '';
}

function evaluate(input) {
  try {
    if (!input) input = {};
    if (input.stop_hook_active) return null;
    const session = String(input.session_id || input.turn_id || '');
    let reply = '';
    let evidence = false;
    let fromTranscript = false;

    const transcriptPath = input.transcript_path;
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      const entries = [];
      for (const line of readTail(transcriptPath, 4 * 1024 * 1024)) {
        try { entries.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
      }

      let lastUserIdx = -1;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (e.type !== 'user') continue;
        const c = e.message?.content;
        const isToolResult = Array.isArray(c) && c.some((b) => b && b.type === 'tool_result');
        if (!isToolResult) lastUserIdx = i;
      }

      if (lastUserIdx >= 0) {
        fromTranscript = true;
        // 先收集 tool_use，再用 tool_result 回填“是否成功”：失败的命令不算证据
        const calls = new Map();
        for (const e of entries.slice(lastUserIdx + 1)) {
          if (e.type === 'assistant') {
            for (const b of e.message?.content ?? []) {
              if (b && b.type === 'text') reply = b.text;
              if (b && b.type === 'tool_use' && b.name === 'Bash') {
                calls.set(b.id, { cmd: String(b.input?.command ?? ''), ok: undefined });
              }
            }
          } else if (e.type === 'user') {
            for (const b of e.message?.content ?? []) {
              if (b && b.type === 'tool_result' && calls.has(b.tool_use_id)) {
                calls.get(b.tool_use_id).ok = b.is_error !== true;
              }
            }
          }
        }
        const list = [...calls.values()];
        // 只有拿到成功 tool_result 的命令才算证据；无结果（未知）不算
        const ok = (t) => t.ok === true;
        const testOk = list.some((t) => ok(t) && TEST_EVIDENCE.test(t.cmd));
        const buildOk = list.some((t) => ok(t) && BUILD_EVIDENCE.test(t.cmd));
        const diffOk = list.some((t) => ok(t) && DIFF_EVIDENCE.test(t.cmd));
        const claimText = claimSentences(reply).join('\n');
        if (TEST_PASS_CLAIM.test(claimText)) evidence = testOk;
        else if (BUILD_PASS_CLAIM.test(claimText)) evidence = testOk || buildOk;
        else evidence = testOk || buildOk || diffOk;
      }
    }

    // Codex：transcript 格式不同，改用 Stop 输入里的最后回复 + PostToolUse 时间线
    if (!fromTranscript) {
      reply = String(input.last_assistant_message || '');
      const state = readPromptState(session);
      const since = state ? state.ts : 0;
      // 只认 activity 中明确执行成功（result=success）的命令；未知/失败/超时不算
      const acts = readActivity(session, since).filter((a) => a && a.result === 'success');
      const testOk = acts.some((a) => TEST_EVIDENCE.test(String(a.cmd || '')));
      const buildOk = acts.some((a) => BUILD_EVIDENCE.test(String(a.cmd || '')));
      const diffOk = acts.some((a) => DIFF_EVIDENCE.test(String(a.cmd || '')));
      const claimText = claimSentences(reply).join('\n');
      if (TEST_PASS_CLAIM.test(claimText)) evidence = testOk;
      else if (BUILD_PASS_CLAIM.test(claimText)) evidence = testOk || buildOk;
      else evidence = testOk || buildOk || diffOk;
    }

    if (!reply) return null;
    const claims = claimSentences(reply);
    if (!claims.length) return null;
    if (evidence) return null;
    const claimText = claims.join('\n');
    const passClaim = TEST_PASS_CLAIM.test(claimText) || BUILD_PASS_CLAIM.test(claimText);
    // “未运行”说明只豁免非通过类声明（如已修复）；同时声称测试通过不算
    if (DISCLAIMER.test(reply) && !passClaim) return null;

    logBlock({
      rule: 'INS-0008',
      hook: 'verify-completion-claims.js',
      event: 'Stop',
      session,
      excerpt: reply,
    });

    return {
      reason: [
        '🧾 完成声明缺证据（INS-0008）：回复里说“完成/修复/测试通过”，但本轮没有成功的测试/构建/diff 执行结果（失败、超时、无结果或只跑 git status 都不算），也没有“未运行 + 原因”说明。',
        '请补其中一种：①运行测试/构建且退出码为 0 并贴输出；②贴关键 diff；③明确写“未运行 + 原因”。',
      ].join('\n'),
    };
  } catch {
    return null;
  }
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    let out = null;
    try {
      out = evaluate(JSON.parse(raw || '{}'));
    } catch { /* 异常静默放行 */ }
    if (out && out.reason) {
      process.stdout.write(JSON.stringify({ decision: 'block', reason: out.reason }));
    }
    process.exit(0);
  });
}

#!/usr/bin/env node
/**
 * UserPromptSubmit hook —— 提交授权标记（提交门·授权侧）
 *
 * 规则来源：用户 2026-11-18 明确（全局 CLAUDE.md「提交门」）：commit/push 只在用户
 * 明说"提交/push"后执行；硬约束用 Hook 机械强制，不靠自然语言提醒。
 *
 * 原理：只把明确的操作指令记成授权 token（绑定 session_id、cwd 对应的 project_key、
 * 动作 commit/push，TTL 10 分钟）。否定、询问、条件、描述性提及与代码引用都不算授权。
 * 配套 check-commit-gate.js（PreToolUse）仅在同会话、同项目、同动作且授权有效时放行。
 * 本 hook 任何异常都静默放行，绝不阻塞提问。
 */

const fs = require('fs');
const path = require('path');
const { cleanPrompt, isSystemEchoPrompt } = require('./lib/system-echo');
const { projectKey } = require('./lib/task-context');
const { STATE_DIR } = require('./lib/state-dir');

// 提交 token 与其它运行状态同目录：DSH 的 Landlock 只允许写工作区，
// 若放在仓库根目录（/mnt/...）DSH 钩子会 EACCES，授权永远写不出来。
const TOKEN_PATH = path.join(STATE_DIR, 'commit-gate-token.json');
const TTL_MS = 10 * 60 * 1000;

// 代码块/行内代码/引号里的字样是“提到”某个命令，不是对助手下的指令。
function stripQuoted(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/"(?:[^"\\]|\\.)*"/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ');
}

const ACTION_RES = [
  ['commit', /提交|\bcommits?\b/gi],
  ['push', /\bpush(?:es|ed)?\b|推送/gi],
];

// 句首明确指令词：允许“帮我检查并提交”这类前缀，不允许以描述/条件开头的句子。
const DIRECTIVE_HEAD = /^(?:嗯|好|好的|行|可以|好吧|那|那就|现在|马上|直接|请|麻烦|帮我|帮忙|你|记得|顺便|然后|给我|把|将|去|就|只|允许|同意|确认|授权|批准|我同意|我确认|我允许|我授权|我批准|我可以|我能|我要|please|ok|okay|yes|sure|go ahead and|you can|let's|just)/i;
// 冒号前已出现动作词时，冒号后是补充范围/细节，单独成句判定，不让其中的问句抵消前置指令。
const ACTION_ANY_RE = /提交|\bcommits?\b|\bpush(?:es|ed)?\b|推送/i;
// 同一句里先授权一个动作再连接下一个动作（如“提交并推送”）。
const LINKED_ACTION = /^(?:提交|commit|推送|push)\s*(?:并且|并|和|然后|再|及|、|and)?\s*$/i;

const QUESTION_RE = /[?？]|(?:吗|么|是否|能不能|要不要|该不该|何时|什么时候|提交没有|push\s*没有|了吗|should\s+i|shall\s+i|can\s+i|could\s+i)/i;
const NEGATION_TAIL_RE = /(?:不|别|勿|没|未|无需|不用|不要|禁止|暂不|先不|免|don'?t|doesn'?t|do\s+not|never|no|without|not)[^，,。；;]{0,6}$/i;
const CONDITIONAL_PREFIX_RE = /(?:如果|若|假如|假设|只要|除非|等|待)[^，,。；;]{0,20}$/i;
const GATED_PREFIX_RE = /(?:检查|测试|验证|确认|没问题|无误|通过|审核|review)[^，,。；;]{0,20}(?:再|就|才|然后|之后|后)[^，,。；;]{0,6}$/i;
const DESCRIPTIVE_SUFFIX_RE = /(?:前|后|之前|之后|的时候|时|流程|步骤|按钮|命令|规范|文档|方式|方法|说明|怎么|如何)/i;
const DESCRIPTIVE_EN_SUFFIX_RE = /\b(?:before|after|when|how|why|what|means|button|command|flow)\b/i;

function actionAuthorized(clause, match) {
  const idx = match.index;
  const pre = clause.slice(0, idx);
  const post = clause.slice(idx);

  if (QUESTION_RE.test(clause)) return false;
  if (NEGATION_TAIL_RE.test(pre.slice(-12))) return false;
  if (CONDITIONAL_PREFIX_RE.test(pre)) return false;
  if (GATED_PREFIX_RE.test(pre)) return false;
  if (DESCRIPTIVE_SUFFIX_RE.test(post.slice(0, 12))) return false;
  if (DESCRIPTIVE_EN_SUFFIX_RE.test(post.slice(0, 24))) return false;

  const head = pre.replace(/^\s*(?:\d+[.、)]|[-*•])\s*/, '').trim();
  if (head && !DIRECTIVE_HEAD.test(head) && !LINKED_ACTION.test(head) && !/^先\s*$/.test(head)) return false;
  return true;
}

function authorizedActions(prompt) {
  const cleaned = stripQuoted(prompt);
  const actions = new Set();
  for (const sentence of cleaned.split(/[。；;\n]+/)) {
    // 句尾带问号整句按询问处理，冒号拆出的前半段不能单独授权。
    if (/[?？]\s*$/.test(sentence)) continue;
    // 条件可以跨逗号修饰后面的指令，如「若检查无误，请提交」。
    if (/(?:如果|假如|假设|若|只要|除非|没问题|无误|通过(?:的话|后)|\bif\b|\bunless\b)[^，,]*[，,]/i.test(sentence)) continue;
    for (const raw of sentence.split(/[，,]+/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/[：:]+/).map(s => s.trim()).filter(Boolean);
      const clauses = parts.length > 1 && ACTION_ANY_RE.test(parts[0]) ? parts : [trimmed];
      for (const clause of clauses) {
        for (const [action, re] of ACTION_RES) {
          re.lastIndex = 0;
          let m;
          while ((m = re.exec(clause))) {
            if (actionAuthorized(clause, m)) actions.add(action);
          }
        }
      }
    }
  }
  return [...actions];
}

function evaluate(input) {
  try {
    const prompt = cleanPrompt(String((input && input.prompt) || ''));
    // 子 Agent 回传/系统回显里的“提交”不是用户授权
    if (!prompt || isSystemEchoPrompt(prompt)) return null;
    // 子会话下 UserPromptSubmit 可能不带 session_id，退回环境变量；否则授权永远写不出来
    const sessionId = String((input && input.session_id) || process.env.CLAUDE_CODE_SESSION_ID || '');
    if (!sessionId) return null;

    // 明确撤销同项目的旧动作。仅撤销时保留另一动作原有时间戳，不能续期。
    const revoked = new Set();
    const cancel = /(?:不要|暂不|先不|别|禁止|取消|停止|不用|不|do not|don't)\s*(?:git\s+)?(提交|commit\b|推送|push\b)/gi;
    for (const m of stripQuoted(prompt).matchAll(cancel)) {
      revoked.add(/提交|commit/i.test(m[1]) ? 'commit' : 'push');
    }
    const actions = authorizedActions(prompt).filter(a => !revoked.has(a));
    if (!actions.length && !revoked.size) return null;

    const currentKey = projectKey(input.cwd);
    if (!currentKey) return null;
    const now = Date.now();
    let store = {};
    try {
      const prev = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
      if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
        // 兼容旧版单条格式 {session_id, created_at}
        if (prev.session_id && typeof prev.created_at === 'number') {
          store[prev.session_id] = { created_at: prev.created_at, project_key: prev.project_key };
        } else {
          store = prev;
        }
      }
    } catch {
      // 文件不存在或损坏：从空表开始
    }
    // 清理过期条目，避免文件随窗口数增长
    for (const sid of Object.keys(store)) {
      const t = store[sid];
      if (!t || typeof t.created_at !== 'number' || now - t.created_at > TTL_MS) delete store[sid];
    }
    // 按 session 分键，每个会话只保留最近一次授权的项目与动作
    if (actions.length) {
      store[sessionId] = { created_at: now, project_key: currentKey, actions };
    } else {
      const old = store[sessionId];
      if (!old || old.project_key !== currentKey || !Array.isArray(old.actions)) return null;
      const remaining = old.actions.filter(a => !revoked.has(a));
      if (!remaining.length) delete store[sessionId];
      else store[sessionId] = { created_at: old.created_at, project_key: currentKey, actions: remaining };
    }
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(store, null, 2));
  } catch {
    // 提示阶段静默降级。撤销写入失败时旧条目仍可能有效至原 TTL。
  }
  return null;
}

module.exports = { evaluate, authorizedActions };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      evaluate(input);
    } catch {
      // 任何异常静默放行，绝不阻塞提问
    }
    process.exit(0);
  });
}

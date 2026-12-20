#!/usr/bin/env node
/**
 * Stop hook —— 入制度确认器
 *
 * 与 prompt-institution.js 配套：
 *   - 硬触发（进制度/记一下）：本轮没有 jcompile mistake 调用 → block 提醒 + 落 pending 草稿
 *   - 软触发（这个错/又犯/说错了）：只落 pending 草稿，不阻塞
 *
 * stop_hook_active 为 true 时放行（防死循环）；任何异常静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { jcompileCommand } = require('./lib/hook-paths');
const { logBlock } = require('./lib/block-log');
const { redact } = require('./lib/redact');
const { STATE_DIR } = require('./lib/state-dir');
const { acquireLock } = require('./lib/state-lock');
const { sessionArgOf, quoteArg } = require('./lib/session');
const { canonicalProjectPath, projectKey } = require('./lib/task-context');
const { isSystemEchoPrompt } = require('./lib/system-echo');
const { HARD_TRIGGER, SOFT_TRIGGER } = require('./lib/institution-trigger');

const PENDING = process.env.JCOMPILE_PENDING
  ? path.resolve(process.env.JCOMPILE_PENDING)
  : path.join(__dirname, 'compiler', 'pending-mistakes.jsonl');
const RECEIPTS = path.join(STATE_DIR, 'mistake-receipts.jsonl');
const DSH_STOP_BLOCKS = path.join(STATE_DIR, 'dsh-stop-blocks.json');
const REGISTRY = process.env.JCOMPILE_REGISTRY
  ? path.resolve(process.env.JCOMPILE_REGISTRY)
  : path.join(__dirname, 'compiler', 'registry.json');
function stateKey(session) {
  return String(session || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
}

const { promptState, readTurn } = require('./lib/turn-evidence');
function readPromptState(input) {
  const state = promptState(input);
  return state && typeof state.prompt === 'string' && !isSystemEchoPrompt(state.prompt) && state.prompt.length <= 4000 ? state : null;
}

// 只认 jcompile mistake 成功写入后留下的执行回执；命令文本、失败调用、dry-run 都不算完成
function registryInstitution(id) {
  try {
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
    if (!Array.isArray(reg.institutions)) return null;
    return reg.institutions.find((i) => i && String(i.id) === String(id)) || null;
  } catch {
    return null;
  }
}

// project 级制度只能在本项目内满足；其他项目的 project 制度或已退役条目不算入制度
function belongsToCurrentProject(inst, receipt, cwd) {
  if (String(inst.scope || 'global') !== 'project') return true;
  const current = canonicalProjectPath(cwd || process.cwd());
  const declared = String(inst.project_root || receipt.project_root || '');
  const declaredCanon = declared ? canonicalProjectPath(declared) : '';
  if (!current || !declaredCanon || declaredCanon !== current) return false;
  const currentKey = projectKey(cwd || process.cwd());
  if (receipt.project_key && currentKey && String(receipt.project_key) !== String(currentKey)) return false;
  return true;
}

function hasValidMistakeReceipt(session, sinceTs, cwd) {
  try {
    const sessionArg = sessionArgOf(session);
    const lines = fs.readFileSync(RECEIPTS, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r || r.dry_run === true || !r.id) continue;
      if (sessionArgOf(r.session) !== sessionArg) continue;
      if (Number(r.ts || 0) < Number(sinceTs || 0)) continue;
      const inst = registryInstitution(r.id);
      if (!inst) continue;
      if (String(inst.status || '') === 'retired') continue;
      if (r.scope && inst.scope && String(r.scope) !== String(inst.scope)) continue;
      if (!belongsToCurrentProject(inst, r, cwd)) continue;
      return r.id;
    }
  } catch { /* 无回执文件 */ }
  return null;
}

function recordPending(session, prompt, reply) {
  try {
    const promptText = redact(prompt).slice(0, 500);
    const replyText = redact(reply).slice(0, 500);
    if (fs.existsSync(PENDING)) {
      const lines = fs.readFileSync(PENDING, 'utf8').trim().split('\n').filter(Boolean).slice(-30);
      for (const line of lines) {
        try {
          const j = JSON.parse(line);
          if (j.session === session && j.prompt === promptText) return;
        } catch { /* 跳过坏行 */ }
      }
    }
    fs.appendFileSync(PENDING, JSON.stringify({
      ts: new Date().toISOString(),
      session,
      prompt: promptText,
      reply: replyText,
    }) + '\n');
  } catch { /* 草稿失败不影响拦截 */ }
}

// DSH 类输入无法标识重入。同一轮只拦一次，状态不可用时保留原拦截行为。
function isRepeatDshBlock(session, sinceTs) {
  const release = acquireLock('dsh-stop-blocks');
  if (!release) return false;
  try {
    const key = `${stateKey(session)}:${sinceTs}`;
    const now = Date.now();
    let blocks = {};
    try {
      const saved = JSON.parse(fs.readFileSync(DSH_STOP_BLOCKS, 'utf8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) blocks = saved;
    } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) return false;
    }
    for (const [id, ts] of Object.entries(blocks)) {
      if (!Number.isFinite(ts) || now - ts >= 86400000) delete blocks[id];
    }
    if (Object.hasOwn(blocks, key)) return true;
    blocks[key] = now;
    fs.writeFileSync(DSH_STOP_BLOCKS, JSON.stringify(blocks), 'utf8');
    return false;
  } catch {
    return false;
  } finally {
    release();
  }
}

function evaluate(input, shared) {
  try {
    if (!input) input = {};
    if (input.stop_hook_active) return null;
    const session = String(input.session_id || input.turn_id || '');
    const turn = shared || readTurn(input);
    const fromTranscript = turn.source === 'transcript';
    let userText = '';
    let reply = '';
    let sinceTs = 0;

    if (fromTranscript) {
      userText = String(turn.userText || '');
      reply = String(turn.reply || '');
      if (Number.isFinite(turn.userTs) && turn.userTs > 0) sinceTs = turn.userTs;
    } else {
      // Codex/DSH 没有 Claude transcript：走提问状态 + 执行回执
      const state = readPromptState(input);
      if (!state) return null;
      userText = state.prompt || '';
      reply = String(input.last_assistant_message || '');
      sinceTs = Number(state.ts) || 0;
    }

    if (isSystemEchoPrompt(userText)) return null;

    const hard = HARD_TRIGGER.test(userText);
    if (!hard && !SOFT_TRIGGER.test(userText)) return null;
    const startState = readPromptState(input);
    if (startState && Number(startState.ts) > sinceTs) sinceTs = Number(startState.ts);
    // 没有本轮起点时不能拿同会话历史回执充当本轮完成证据。
    if (sinceTs > 0 && hasValidMistakeReceipt(session, sinceTs, input.cwd)) return null;

    const dshLike = !fromTranscript && !reply.trim()
      && (input.stop_hook_active === false || input.stop_hook_active === undefined);
    if (hard && dshLike && isRepeatDshBlock(session, sinceTs)) return null;

    recordPending(session, userText, reply);

    if (!hard) return null;

    logBlock({
      rule: 'INS-0022',
      hook: 'verify-institution.js',
      event: 'Stop',
      session,
      excerpt: userText,
    });

    const sessionFlag = sessionArgOf(session);
    const cwdArg = quoteArg(input.cwd || '');
    const cwdFlag = cwdArg ? ` --cwd "${cwdArg}"` : '';
    return {
      reason: [
        '📌 这次错误还没有入制度（已写入 compiler/pending-mistakes.jsonl）。',
        `本轮必须运行：${jcompileCommand('mistake --text "<这次错误的具体描述>"')}${sessionFlag ? ` --session "${sessionFlag}"` : ''}${cwdFlag}`,
        '已有制度能覆盖时加 --id INS-xxxx；dry-run 或执行失败不算完成。随后补正例/反例，跑 test <ID> 并报告结果。',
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

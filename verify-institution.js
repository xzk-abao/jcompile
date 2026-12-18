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

// 触发词按整词算：「登记/标记一下」「进入制度」「推进制度建设」都是正常表述，不作指令
const HARD_TRIGGER = /((?<![改促推])进制度|(?<![登标惦])记一下|(?<![登标惦])记一笔|(?<!进)入制度|把它记下来)/;
const SOFT_TRIGGER = /(这个错|又犯|说错了|又错了)/;
const PENDING = process.env.JCOMPILE_PENDING
  ? path.resolve(process.env.JCOMPILE_PENDING)
  : path.join(__dirname, 'compiler', 'pending-mistakes.jsonl');
const RECEIPTS = path.join(STATE_DIR, 'mistake-receipts.jsonl');
const DSH_STOP_BLOCKS = path.join(STATE_DIR, 'dsh-stop-blocks.json');
const REGISTRY = process.env.JCOMPILE_REGISTRY
  ? path.resolve(process.env.JCOMPILE_REGISTRY)
  : path.join(__dirname, 'compiler', 'registry.json');
// 宿主注入的内容会被当用户消息读进来：技能清单整段是注入的；
// Orca 并行会话列表用 <<< ... >>> 包住，里面的聊天标题/历史回复常带"入制度/又说错"，不算用户指令
const SKILL_PAYLOAD = /^\s*Base directory for this skill:/;
const ORCA_INJECTED = /^\s*\[Orca:[\s\S]*?>>>\s*/;

function authored(text) {
  const t = String(text || '');
  const m = t.match(ORCA_INJECTED);
  return m ? t.slice(m[0].length) : t;
}

function stateKey(session) {
  return String(session || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
}

// prompt-institution.js 在每次提问时落盘；transcript 不可用（如 Codex）时用它定位本轮
function readPromptState(session) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(STATE_DIR, `prompt-${stateKey(session)}.json`), 'utf8'));
    if (j && typeof j.prompt === 'string' && !isSystemEchoPrompt(j.prompt) && j.prompt.length <= 4000
      && Date.now() - Number(j.ts) < 86400000) return j;
  } catch { /* 无状态文件 */ }
  return null;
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

function messageText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
  }
  return '';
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
  // 只有从文件中间开始读时，才丢弃第一条不完整的行
  if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  return text.split('\n').filter(Boolean);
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

function evaluate(input) {
  try {
    if (!input) input = {};
    if (input.stop_hook_active) return null;
    const session = String(input.session_id || input.turn_id || '');
    let userText = '';
    let reply = '';
    let sinceTs = 0;
    let fromTranscript = false;

    const transcriptPath = input.transcript_path;
    const hasTranscript = transcriptPath && fs.existsSync(transcriptPath);
    if (hasTranscript) {
      const entries = [];
      for (const line of readTail(transcriptPath, 4 * 1024 * 1024)) {
        try {
          entries.push(JSON.parse(line));
        } catch { /* 跳过坏行 */ }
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
        userText = messageText(entries[lastUserIdx].message?.content);
        const ts = Date.parse(entries[lastUserIdx].timestamp || '');
        if (Number.isFinite(ts)) sinceTs = ts;
        for (const e of entries.slice(lastUserIdx + 1)) {
          if (e.type !== 'assistant') continue;
          for (const b of e.message?.content ?? []) {
            if (b && b.type === 'text') reply = b.text;
          }
        }
      }
    }

    // Codex 的 transcript 格式与 Claude Code 不同：改用提问状态 + 执行回执
    if (!fromTranscript) {
      const state = readPromptState(session);
      if (!state) return null;
      userText = state.prompt;
      reply = String(input.last_assistant_message || '');
      sinceTs = Number(state.ts) || 0;
    }

    if (isSystemEchoPrompt(userText) || SKILL_PAYLOAD.test(userText)) return null;
    userText = authored(userText);

    const hard = HARD_TRIGGER.test(userText);
    if (!hard && !SOFT_TRIGGER.test(userText)) return null;
    const promptState = readPromptState(session);
    if (promptState && Number(promptState.ts) > sinceTs) sinceTs = Number(promptState.ts);
    if (hasValidMistakeReceipt(session, sinceTs, input.cwd)) return null;

    const dshLike = !hasTranscript && !reply.trim()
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

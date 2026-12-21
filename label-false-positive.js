#!/usr/bin/env node
'use strict';

/**
 * UserPromptSubmit hook —— 误报标注
 *
 * 用户明确说“这是误报 / 误判了 / 这次不算”时，把本会话最近 30 分钟内的
 * 一条拦截事件标成误报，写入 compiler/.state/fp-labels.jsonl；
 * 用户明确说“这次拦对了 / 确实该拦”时写入 fp-correct.jsonl（确认正确拦截）。
 * jcompile doctor 用它算误报率下限与正确/误报/疑似/未裁定分类统计。
 *
 * 只认明确断言：讨论“误报率”、引用 hook 回显都不触发；任何异常静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { jcompileAdminCommand } = require('./lib/hook-paths');
const { STATE_DIR, EVENTS_PATH } = require('./lib/block-log');
const { redact } = require('./lib/redact');
const { cleanPrompt, isSystemEchoPrompt } = require('./lib/system-echo');

const LABELS_PATH = process.env.JCOMPILE_FP_LABELS
  ? path.resolve(process.env.JCOMPILE_FP_LABELS)
  : path.join(STATE_DIR, 'fp-labels.jsonl');
// Agent 自己发现的疑似误报单独记这里，等用户确认后才进 fp-labels（不计入用户明确误报率）
const SUSPECTED_PATH = process.env.JCOMPILE_FP_SUSPECTED
  ? path.resolve(process.env.JCOMPILE_FP_SUSPECTED)
  : path.join(STATE_DIR, 'fp-suspected.jsonl');
// 用户明确确认拦截正确：与误报互斥，用于把拦截分成有效/错误/疑似/未裁定
const CORRECT_PATH = process.env.JCOMPILE_FP_CORRECT
  ? path.resolve(process.env.JCOMPILE_FP_CORRECT)
  : path.join(STATE_DIR, 'fp-correct.jsonl');
const TRIGGER = /(这是(?:一次)?误报|这次(?:是|算)误报|误判了|误伤了|拦错了|这次不算|不该拦|标记(?:为)?误报)/;
const CORRECT_TRIGGER = /(这次(?:拦)?(?:对|正确|得对)|确实该拦|应该拦|这次不是误报)/;
const MAX_PROMPT = 500;
const WINDOW_MS = 30 * 60 * 1000;

function readJsonl(p) {
  try {
    return fs.readFileSync(p, 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// 用户裁定覆盖 Agent 的疑似记录：从疑似台账移除该事件，避免同一事件既疑似又已裁定。
function removeEventRecords(p, eventId) {
  const rows = readJsonl(p);
  if (!rows.some((r) => r && r.eventId === eventId)) return;
  const kept = rows.filter((r) => !(r && r.eventId === eventId));
  if (kept.length) fs.writeFileSync(p, kept.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  else { try { fs.unlinkSync(p); } catch { /* 台账不存在或无法删除时保持原状 */ } }
}

// 未裁定 = 既未标误报/正确，也未被 Agent 标为疑似（与 doctor 的 unjudged 口径一致）。
function listUnadjudicated(now = Date.now(), days = 30) {
  const labeled = new Set(readJsonl(LABELS_PATH).map((l) => l && l.eventId));
  const corrects = new Set(readJsonl(CORRECT_PATH).map((l) => l && l.eventId));
  const suspected = new Set(readJsonl(SUSPECTED_PATH).map((l) => l && l.eventId));
  const cutoff = now - days * 86400000;
  return readJsonl(EVENTS_PATH)
    .filter((e) => e && e.id && !labeled.has(e.id) && !corrects.has(e.id) && !suspected.has(e.id)
      && Number.isFinite(Date.parse(e.ts)) && Date.parse(e.ts) >= cutoff && Date.parse(e.ts) <= now)
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

function runSample(argv) {
  const i = argv.indexOf('--sample');
  const raw = argv[i + 1];
  const n = /^\d+$/.test(raw || '') && Number(raw) > 0 ? Math.min(Number(raw), 50) : 10;
  const items = listUnadjudicated(Date.now(), 30);
  console.log(`未裁定拦截抽样（近 30 天，共 ${items.length} 条；显示最近 ${Math.min(n, items.length)} 条）：`);
  if (!items.length) {
    console.log('没有未裁定拦截。');
    return true;
  }
  const script = path.join(__dirname, 'label-false-positive.js').replace(/\\/g, '/');
  items.slice(0, n).forEach((e, idx) => {
    console.log(`${idx + 1}. ${e.id} [${e.ts}] ${e.rule || '未标规则'} ${e.hook || ''} ${e.event || ''}`.trim());
    if (e.excerpt) console.log(`   ${String(e.excerpt).replace(/\s+/g, ' ').slice(0, 120)}`);
    console.log(`   拦对了：node "${script}" --mark ${e.id} correct`);
    console.log(`   误报  ：node "${script}" --mark ${e.id} fp`);
  });
  console.log('说明：可追加 --note "复盘抽样" 记录裁定依据。');
  return true;
}

function runMark(argv) {
  const i = argv.indexOf('--mark');
  const eventId = argv[i + 1];
  const verdict = argv[i + 2];
  const isFp = ['fp', 'false-positive', '误报'].includes(verdict);
  const isCorrect = ['correct', '正确', '拦对了'].includes(verdict);
  const script = path.join(__dirname, 'label-false-positive.js').replace(/\\/g, '/');
  const usage = `用法：node "${script}" --mark 事件ID correct|fp [--note "说明"]`;
  if (!eventId || (!isFp && !isCorrect)) {
    console.error(usage);
    process.exitCode = 1;
    return true;
  }
  const event = readJsonl(EVENTS_PATH).find((e) => e && e.id === eventId);
  if (!event) {
    console.error(`找不到拦截事件 ${eventId}`);
    process.exitCode = 1;
    return true;
  }
  const labels = new Set(readJsonl(LABELS_PATH).map((l) => l && l.eventId));
  const corrects = new Set(readJsonl(CORRECT_PATH).map((l) => l && l.eventId));
  if (isFp && labels.has(eventId)) {
    console.log(`事件 ${eventId} 已标为用户明确误报，无需重复记录。`);
    return true;
  }
  if (isCorrect && corrects.has(eventId)) {
    console.log(`事件 ${eventId} 已标为确认正确拦截，无需重复记录。`);
    return true;
  }
  if (isFp && corrects.has(eventId)) {
    console.error(`事件 ${eventId} 已标为正确拦截，与误报互斥；请先人工核对台账。`);
    process.exitCode = 1;
    return true;
  }
  if (isCorrect && labels.has(eventId)) {
    console.error(`事件 ${eventId} 已标为用户误报，与正确拦截互斥；请先人工核对台账。`);
    process.exitCode = 1;
    return true;
  }
  const noteIdx = argv.indexOf('--note');
  const note = noteIdx >= 0 ? String(argv[noteIdx + 1] || '') : '';
  const rec = {
    ts: new Date().toISOString(),
    eventId,
    rule: event.rule || '',
    hook: event.hook || '',
    prompt: redact(event.excerpt || '').slice(0, 200),
    source: 'user-review',
  };
  if (note) rec.note = redact(note).slice(0, 200);
  const target = isFp ? LABELS_PATH : CORRECT_PATH;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, JSON.stringify(rec) + '\n', 'utf8');
  removeEventRecords(SUSPECTED_PATH, eventId);
  console.log(`${isFp ? '已记录误报' : '已记录正确拦截'}：${event.rule || '未标规则'}（${event.hook || '未知 hook'}，事件 ${eventId}）。`);
  return true;
}

// CLI（模型被 Stop 钩子误拦后调用）：把本会话最近一条（或指定 --event）未标注拦截记为“疑似误报（待用户确认）”。
// 也支持复盘批量裁定：--sample [N] 列出未裁定拦截，--mark <eventId> correct|fp 记录用户裁定。
function runCli(argv) {
  if (argv.includes('--sample')) return runSample(argv);
  if (argv.includes('--mark')) return runMark(argv);
  if (!argv.includes('--suspected-last')) return false;
  const val = (k) => { const i = argv.indexOf(k); return i >= 0 ? String(argv[i + 1] || '') : ''; };
  const session = val('--session');
  const eventId = val('--event');
  const note = val('--note');
  if (!session && !eventId) {
    console.error('用法：node label-false-positive.js --suspected-last --session <id> [--event <eventId>] [--note "证据"]');
    process.exitCode = 1;
    return true;
  }
  const labeled = new Set(readJsonl(LABELS_PATH).map((l) => l && l.eventId));
  const corrects = new Set(readJsonl(CORRECT_PATH).map((l) => l && l.eventId));
  const suspected = new Set(readJsonl(SUSPECTED_PATH).map((l) => l && l.eventId));
  const now = Date.now();
  const hit = readJsonl(EVENTS_PATH)
    .filter((e) => e && e.id && !labeled.has(e.id) && !corrects.has(e.id) && !suspected.has(e.id)
      && (eventId ? e.id === eventId : String(e.session) === session)
      && Number.isFinite(Date.parse(e.ts)) && now - Date.parse(e.ts) <= WINDOW_MS)
    .pop();
  if (!hit) {
    console.log('没有可标注的拦截事件（近 30 分钟本会话无未标注拦截）。');
    return true;
  }
  fs.mkdirSync(path.dirname(SUSPECTED_PATH), { recursive: true });
  fs.appendFileSync(SUSPECTED_PATH, JSON.stringify({
    ts: new Date().toISOString(),
    eventId: hit.id,
    rule: hit.rule || '',
    hook: hit.hook || '',
    session: session || String(hit.session || ''),
    source: 'agent',
    confirmed: false,
    note: redact(note).slice(0, 200),
  }) + '\n', 'utf8');
  console.log(`已记录疑似误报：${hit.rule || '未标规则'}（${hit.hook || '未知 hook'}，事件 ${hit.id}），待用户确认；不计入用户明确误报率。`);
  return true;
}

function evaluate(input) {
  try {
    const prompt = cleanPrompt(String((input && (input.prompt || input.user_prompt)) || '')).trim();
    if (!prompt || prompt.length > MAX_PROMPT) return null;
    if (isSystemEchoPrompt(prompt)) return null;
    const isFp = TRIGGER.test(prompt);
    const isCorrect = !isFp && CORRECT_TRIGGER.test(prompt);
    if (!isFp && !isCorrect) return null;

    const session = String((input && (input.session_id || input.turn_id)) || 'default');
    const labels = new Set(readJsonl(LABELS_PATH).map((l) => l && l.eventId));
    const corrects = new Set(readJsonl(CORRECT_PATH).map((l) => l && l.eventId));
    const now = Date.now();
    const hit = readJsonl(EVENTS_PATH)
      .filter((e) => e && e.id && !labels.has(e.id) && !corrects.has(e.id)
        && String(e.session) === session
        && now - Date.parse(e.ts) <= WINDOW_MS)
      .pop();
    if (!hit) return null;

    if (isCorrect) {
      fs.mkdirSync(path.dirname(CORRECT_PATH), { recursive: true });
      fs.appendFileSync(CORRECT_PATH, JSON.stringify({
        ts: new Date().toISOString(),
        eventId: hit.id,
        rule: hit.rule || '',
        hook: hit.hook || '',
        prompt: redact(prompt).slice(0, 200),
        source: 'user',
      }) + '\n', 'utf8');
      removeEventRecords(SUSPECTED_PATH, hit.id);
      return `已记录正确拦截：${hit.rule || '未标规则'}（${hit.hook || '未知 hook'}，事件 ${hit.id}）。累计统计见 ${jcompileAdminCommand('doctor')}。`;
    }

    fs.mkdirSync(path.dirname(LABELS_PATH), { recursive: true });
    fs.appendFileSync(LABELS_PATH, JSON.stringify({
      ts: new Date().toISOString(),
      eventId: hit.id,
      rule: hit.rule || '',
      hook: hit.hook || '',
      prompt: redact(prompt).slice(0, 200),
    }) + '\n', 'utf8');
    removeEventRecords(SUSPECTED_PATH, hit.id);

    return `已记录误报：${hit.rule || '未标规则'}（${hit.hook || '未知 hook'}，事件 ${hit.id}）。累计统计见 ${jcompileAdminCommand('doctor')}。`;
  } catch {
    return null;
  }
}

module.exports = { evaluate };

if (require.main === module && runCli(process.argv.slice(2))) process.exit(process.exitCode || 0);

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw || '{}');
      const context = evaluate(input);
      if (!context) process.exit(0);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: context,
        },
      }));
    } catch {
      process.exit(0);
    }
  });
}

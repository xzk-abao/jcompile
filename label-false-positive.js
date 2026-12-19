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

// CLI（模型被 Stop 钩子误拦后调用）：把本会话最近一条（或指定 --event）未标注拦截记为“疑似误报（待用户确认）”。
// node label-false-positive.js --suspected-last --session <id> [--event <eventId>] [--note "证据"]
function runCli(argv) {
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
  const suspected = new Set(readJsonl(SUSPECTED_PATH).map((l) => l && l.eventId));
  const now = Date.now();
  const hit = readJsonl(EVENTS_PATH)
    .filter((e) => e && e.id && !labeled.has(e.id) && !suspected.has(e.id)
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

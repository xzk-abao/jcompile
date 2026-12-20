#!/usr/bin/env node
// 只保存判定标签。本轮起点缺失时仍记录诊断状态，但不作为成功证据。
const fs = require('node:fs');
const path = require('node:path');
const { STATE_DIR } = require('./lib/state-dir');
const { scope, promptState, classify, outcome } = require('./lib/turn-evidence');
const MAX_LINES = 2000;

function evaluate(input) {
  try {
    const i = input || {};
    const files = scope(i);
    const tool = String(i.tool_name || i.tool || i.name || '');
    if (!files || !tool) return null;
    const args = i.tool_input || i.input || i.arguments || {};
    const state = promptState(i,files);
    const response = i.tool_response ?? i.toolResponse ?? i.result;
    const activity = {
      ts: Date.now(), turn: state?.turn, tool: tool.slice(0,80),
      ...classify(tool,args), result: outcome(i,response),
    };
    if (args.command || args.cmd || args.script || typeof args === 'string') activity.cmd = '[已脱敏]';
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const file = files.activity;
    fs.appendFileSync(file, JSON.stringify(activity) + '\n');

    // 控制体积：超过上限时只留最近一半
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > MAX_LINES) {
      fs.writeFileSync(file, lines.slice(-MAX_LINES / 2).join('\n') + '\n', 'utf8');
    }
  } catch { console.error('[PostToolUse] 活动记录失败，本次无可用证据'); }
  return null;
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      evaluate(JSON.parse(raw || '{}'));
    } catch { console.error('[PostToolUse] 活动记录失败，本次无可用证据'); }
    process.exit(0);
  });
}

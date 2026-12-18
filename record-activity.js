#!/usr/bin/env node
/**
 * PostToolUse hook —— 会话时间线记录（跨 agent 证据源）
 *
 * Claude Code 的 transcript 是稳定 JSONL，Codex 的 transcript 格式不保证兼容。
 * 这里把每次工具调用的工具名与命令追加到 compiler/.state/activity-<session>.jsonl，
 * 供 Stop 侧（完成声明、入制度、时效性）在 transcript 不可用时取证。
 *
 * 只落本地、按 session 分文件、最多保留最近 2000 行；任何异常静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { redact } = require('./lib/redact');
const { STATE_DIR } = require('./lib/state-dir');

const MAX_LINES = 2000;

function stateKey(session) {
  return String(session || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function evaluate(input) {
  try {
    const i = input || {};
    const session = i.session_id || i.turn_id || 'default';
    const tool = String(i.tool_name || i.tool || i.name || '');
    const ti = i.tool_input || i.input || i.arguments || {};
    const cmd = typeof ti === 'string' ? ti : String(ti.command || ti.cmd || ti.script || '');
    const skill = String(ti.skill || '');
    if (!tool && !cmd) return null;

    fs.mkdirSync(STATE_DIR, { recursive: true });
    const file = path.join(STATE_DIR, `activity-${stateKey(session)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({
      ts: Date.now(),
      tool: tool.slice(0, 80),
      cmd: redact(cmd).slice(0, 2000),
      skill: skill.slice(0, 120),
    }) + '\n');

    // 控制体积：超过上限时只留最近一半
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > MAX_LINES) {
      fs.writeFileSync(file, lines.slice(-MAX_LINES / 2).join('\n') + '\n', 'utf8');
    }
  } catch { /* 记录失败不影响工具调用 */ }
  return null;
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      evaluate(JSON.parse(raw || '{}'));
    } catch { /* 记录失败不影响工具调用 */ }
    process.exit(0);
  });
}

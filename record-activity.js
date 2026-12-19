#!/usr/bin/env node
/**
 * PostToolUse hook —— 会话时间线记录（跨 agent 证据源）
 *
 * Claude Code 的 transcript 是稳定 JSONL，Codex 的 transcript 格式不保证兼容。
 * 这里把每次工具调用的工具名、命令与执行结果分类追加到 compiler/.state/activity-<session>.jsonl，
 * 供 Stop 侧（完成声明、入制度、时效性）在 transcript 不可用时取证。
 * 拿不到明确结果（如 Codex 只给纯文本 tool_response 或没有 tool_response）记为 unknown，
 * 不能被当作执行成功。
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

// 只认显式结果信号；纯文本 tool_response 分不清成功与失败，记为 unknown
function resultOf(i) {
  const tr = i.tool_response !== undefined ? i.tool_response
    : (i.toolResponse !== undefined ? i.toolResponse : i.result);
  const obj = tr && typeof tr === 'object' ? tr : null;
  if (i.timed_out === true || i.timedOut === true
    || (obj && (obj.timed_out === true || obj.timedOut === true))) return 'timeout';
  if (i.is_error === true || i.isError === true || i.error) return 'error';
  if (obj) {
    if (obj.is_error === true || obj.isError === true || obj.error || obj.interrupted === true) return 'error';
    const code = obj.exit_code !== undefined ? obj.exit_code : obj.exitCode;
    if (typeof code === 'number') return code === 0 ? 'success' : 'error';
    if (obj.status === 'failed' || obj.status === 'cancelled' || obj.status === 'error') return 'error';
    if (obj.status === 'success' || obj.status === 'completed' || obj.success === true) return 'success';
    if (obj.interrupted === false) return 'success';
  }
  return 'unknown';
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
      result: resultOf(i),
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

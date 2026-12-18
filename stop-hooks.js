#!/usr/bin/env node
/**
 * Stop 总入口：一次 node 启动依次执行采集与各项停止检查。
 *
 * 顺序：先采集任务用量（副作用不受后续检查影响），再依次跑时效/入制度/完成声明/
 * 文档体检；单项异常只跳过自身，命中时合并 block 理由输出。
 * 各子脚本保留独立入口供 fixtures 与手动调用。
 */

const usage = require('./record-task-usage');
const timeliness = require('./verify-timeliness-claims');
const institution = require('./verify-institution');
const completion = require('./verify-completion-claims');
const docHealth = require('./doc-health-if-present');
const { lastAssistantMessage } = require('./lib/dsh-last-assistant');

const checks = [usage, timeliness, institution, completion, docHealth];

function evaluateAll(input) {
  // DSH 桥的 Stop payload 不带 transcript / last_assistant_message；从 DSH 会话日志补最后
  // 一条 assistant 文本后，三项回复校验按（Codex 同款）末条回复 + activity 时间线路径执行。
  if (process.env.JCOMPILE_HOST === 'dsh' && !input.last_assistant_message) {
    const last = lastAssistantMessage(input.session_id || input.turn_id);
    if (last) input = Object.assign({}, input, { last_assistant_message: last });
  }
  const activeChecks = checks;
  const reasons = [];
  for (const mod of activeChecks) {
    try {
      const out = mod.evaluate(input);
      if (out && typeof out === 'object' && out.reason) reasons.push(out.reason);
      else if (typeof out === 'string' && out.trim()) reasons.push(out);
    } catch { /* 单个检查异常不影响其余检查 */ }
  }
  return reasons.length ? reasons.join('\n\n') : null;
}

module.exports = { evaluateAll, checks };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    let reason = null;
    try {
      reason = evaluateAll(JSON.parse(raw || '{}'));
    } catch { /* 异常静默放行 */ }
    if (reason) process.stdout.write(JSON.stringify({ decision: 'block', reason }));
    process.exit(0);
  });
}

#!/usr/bin/env node
/**
 * PostToolUse 总入口：一次 node 启动依次执行时间线记录与配置 parse 校验。
 *
 * 子脚本仍保留独立入口供 fixtures 与手动调用；任一检查抛错只跳过自身，
 * 有 block 理由时按统一 PostToolUse 协议输出。
 */

const checks = [require('./record-activity'), require('./validate-config-write')];

function evaluateAll(input) {
  const reasons = [];
  for (const mod of checks) {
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

#!/usr/bin/env node
// 安全检查模块初始化也可能失败，必须在能返回拒绝决定的边界内捕获。
function loadCheck(id, file) {
  try { return {id, mod:require(file)}; }
  catch { return {id, mod:null}; }
}

const checks = [
  loadCheck('commit-gate', './check-commit-gate'),
  loadCheck('powershell-inline', './check-powershell-inline'),
  loadCheck('staged-secrets', './check-staged-secrets'),
  loadCheck('trust-gate', './check-trust-gate'),
];

function failureReason(id, err) {
  const msg = err?.code || err?.name || '检查未加载';
  return `安全检查 ${id} 异常，未能确认安全，已按 fail-closed 阻断：${msg}`;
}

function evaluateAll(input) {
  const reasons = [];
  for (const { id, mod } of checks) {
    try {
      if (!mod || typeof mod.evaluate !== 'function') throw new Error('缺少 evaluate');
      const out = mod.evaluate(input);
      if (out && out.reason) reasons.push(out.reason);
    } catch (e) {
      reasons.push(failureReason(id, e));
    }
  }
  return reasons.length ? reasons.join('\n\n') : null;
}

function denyPayload(reason) {
  return {
    decision: 'block',
    reason,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

module.exports = { evaluateAll, checks, denyPayload };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    let reason = null;
    try {
      const input = JSON.parse(raw);
      if (!input || typeof input.tool_name !== 'string' || !input.tool_name.trim()) throw new Error('缺少工具名称');
      reason = evaluateAll(input);
    } catch (e) {
      reason = `pretool-shell-checks 输入解析或执行异常，安全检查未完成，已按 fail-closed 阻断：${e.name}`;
    }
    if (reason) process.stdout.write(JSON.stringify(denyPayload(reason)));
    process.exit(0);
  });
}
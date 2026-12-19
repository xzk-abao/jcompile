#!/usr/bin/env node
/**
 * PreToolUse 合并入口 —— 一次 stdin 读取跑完 Bash/PowerShell 三个安全检查
 *
 * 合并原因：每次 Bash/PowerShell 调用原本各起一个 node 进程跑提交门、内联
 * PowerShell 门与暂存敏感材料检查，合并后只起 1 个；三个脚本保留独立入口供
 * fixtures 与手动调用。
 *
 * 失败策略 fail-closed：这些是安全拦截检查，检查自身异常时不能当作已受保护放行，
 * 必须阻断并说明是检查故障。提示型钩子（posttool/stop/user-prompt）仍 fail-open。
 */

const checks = [
  { id: 'commit-gate', mod: require('./check-commit-gate') },
  { id: 'powershell-inline', mod: require('./check-powershell-inline') },
  { id: 'staged-secrets', mod: require('./check-staged-secrets') },
];

function failureReason(id, err) {
  const msg = err && err.message ? err.message : String(err);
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
      const input = JSON.parse(raw || '{}');
      reason = evaluateAll(input);
    } catch (e) {
      reason = `pretool-shell-checks 输入解析或执行异常，安全检查未完成，已按 fail-closed 阻断：${e && e.message ? e.message : e}`;
    }
    if (reason) process.stdout.write(JSON.stringify(denyPayload(reason)));
    process.exit(0);
  });
}
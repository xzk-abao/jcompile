#!/usr/bin/env node
/**
 * PreToolUse 合并入口 —— 一次 stdin 读取跑完 Bash/PowerShell 三个规则检查
 *
 * 合并原因：每次 Bash/PowerShell 调用原本各起一个 node 进程跑提交门、内联
 * PowerShell 门与暂存敏感材料检查，合并后只起 1 个；三个脚本保留独立入口供
 * fixtures 与手动调用。逐项运行后合并 deny 理由，任何单项异常只跳过自身。
 */

const checks = [
  require('./check-commit-gate'),
  require('./check-powershell-inline'),
  require('./check-staged-secrets'),
];

function evaluateAll(input) {
  const reasons = [];
  for (const mod of checks) {
    try {
      const out = mod.evaluate(input);
      if (out && out.reason) reasons.push(out.reason);
    } catch {
      // 单个检查失败不影响其他检查
    }
  }
  return reasons.length ? reasons.join('\n\n') : null;
}

module.exports = { evaluateAll };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw || '{}');
      const reason = evaluateAll(input);
      if (!reason) process.exit(0);
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      }));
    } catch {
      process.exit(0); // 任何异常静默放行，绝不阻塞工具调用
    }
  });
}

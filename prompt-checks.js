#!/usr/bin/env node
/**
 * UserPromptSubmit 合并入口 —— 一次 stdin 读取跑完多个无状态规则检查
 *
 * 合并原因：UserPromptSubmit 原本每个纯正则检查各起一个 node 进程（每次提问约
 * 2 个进程），合并后只起 1 个；各检查仍保留独立脚本入口，fixtures 可单独测。
 * 任何单个检查异常只跳过该检查，整体不阻塞用户提问。
 */

const checks = [
  ['timeliness', require('./check-timeliness')],
  ['prior-art', require('./check-prior-art')],
];

function evaluateAll(input) {
  const contexts = [];
  for (const [, mod] of checks) {
    try {
      const ctx = mod.evaluate(input);
      if (ctx) contexts.push(ctx);
    } catch {
      // 单个检查失败不影响其他检查
    }
  }
  return contexts.length ? contexts.join('\n\n') : null;
}

module.exports = { evaluateAll, checks };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      const context = evaluateAll(input);
      if (!context) process.exit(0);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: context,
        },
      }));
    } catch {
      process.exit(0); // 任何异常静默放行，绝不阻塞用户
    }
  });
}

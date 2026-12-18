#!/usr/bin/env node
/**
 * UserPromptSubmit 总入口 —— 一次 stdin 读取跑完所有提示词检查与副作用
 *
 * 合并原因：每次用户提问原本各起一个 node 进程跑 prompt-checks、提交授权标记、
 * 入制度提醒、误报标注、任务上下文注入；合并后只起 1 个。各脚本保留独立入口
 * 与 evaluate(input)，fixtures 仍可单项测试；单项异常只跳过自身。
 */

const checks = [
  require('./prompt-checks'),
  require('./flag-commit-authorization'),
  require('./prompt-institution'),
  require('./label-false-positive'),
  require('./inject-task-context'),
];

function evaluateAll(input) {
  const contexts = [];
  for (const mod of checks) {
    try {
      const out = typeof mod.evaluateAll === 'function'
        ? mod.evaluateAll(input)
        : mod.evaluate(input);
      if (typeof out === 'string' && out.trim()) contexts.push(out);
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
      const input = JSON.parse(raw || '{}');
      const context = evaluateAll(input);
      if (!context) process.exit(0);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: context,
        },
      }));
    } catch {
      process.exit(0); // 任何异常静默放行，绝不阻塞用户提问
    }
  });
}

#!/usr/bin/env node
/**
 * 全局钩子与制度编译器的状态根目录统一入口。
 * 优先级：TASK_USAGE_STATE（任务/复盘状态）> JCOMPILE_STATE_DIR（jcompile 兼容旧变量）
 * > 默认位置。进程内只读一次，测试用环境变量指向临时目录。
 *
 * Windows 宿主（Claude Code / Codex，含经 wrapper 的 Windows node）沿用
 * `<hooks>/compiler/.state`；WSL/DSH 的 Linux node 钩子受 Landlock 限制，只能写
 * 工作目录，因此默认落到 `<CLAUDE_PROJECT_DIR 或 cwd>/.jcompile-state`。
 * 这样 DSH 的 prompt 状态、提交 token、block 事件、usage 与 mistake 回执都能真正落盘。
 */

const path = require('node:path');

const raw = process.env.TASK_USAGE_STATE || process.env.JCOMPILE_STATE_DIR || '';
function defaultStateDir() {
  if (process.platform === 'win32') return path.join(__dirname, '..', 'compiler', '.state');
  const base = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  return path.join(base, '.jcompile-state');
}
const STATE_DIR = raw ? path.resolve(raw) : defaultStateDir();

module.exports = { STATE_DIR };

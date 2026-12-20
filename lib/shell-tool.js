'use strict';

// 共用的「shell 类工具名」判定。Claude/Codex 用 Bash / PowerShell，
// DSH 的 exec 工具名是 bash / pwsh——少一个就会让 PreToolUse 检查提前放行。
const SHELL_TOOL = /^(Bash|PowerShell|pwsh|shell|shell_command|run_shell|exec|exec_command|cmd|terminal)$/i;

// 与 record-activity 的宿主字段兼容。调用方仍须先排除非 shell 工具。
function shellCommand(input) {
  const ti = input && (input.tool_input || input.input || input.arguments);
  if (typeof ti === 'string') return ti;
  const cmd = ti && (ti.command || ti.cmd || ti.script);
  return Array.isArray(cmd) ? cmd.map(String).join(' ') : String(cmd || '');
}

// 提交门与暂存扫描共用同一批动作。只识别常用 Git 命令行，不解释 shell 表达式。
function gitActions(command) {
  const re = /\bgit(?:\.exe)?\s+((?:(?:-C|-c|--git-dir|--work-tree|--config-env)\s+(?:"[^"]*"|'[^']*'|[^\s;&|'"]+)\s+|(?!(?:-C|-c|--git-dir|--work-tree|--config-env)\s)--?[^\s;&|]+\s+)*)(add|commit|push)\b/gi;
  return Array.from(command.matchAll(re), m => ({
    action: m[2].toLowerCase(),
    args: command.slice(m.index + m[0].length).split(/[;&|\r\n]/, 1)[0],
    redirected: /(?:^|\s)(?:-C|--git-dir|--work-tree)/.test(m[1])
      || /(?:^|[;&|\n])\s*(?:cd|chdir|pushd|set-location|push-location)\s+/i.test(command.slice(0, m.index)),
  }));
}

module.exports = { SHELL_TOOL, shellCommand, gitActions };

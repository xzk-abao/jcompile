'use strict';

// 共用的「shell 类工具名」判定。Claude/Codex 用 Bash / PowerShell，
// DSH 的 exec 工具名是 bash / pwsh——少一个就会让 PreToolUse 检查提前放行。
const SHELL_TOOL = /^(Bash|PowerShell|pwsh|shell|shell_command|run_shell|exec|exec_command|cmd|terminal)$/i;

module.exports = { SHELL_TOOL };

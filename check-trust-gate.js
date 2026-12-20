'use strict';

/**
 * PreToolUse —— 防止 Agent 自行写入/移除 docgov 项目信任清单。
 *
 * 信任清单是用户对「以用户权限运行项目代码」的授权记录；写入/移除必须由用户
 * 本人在终端确认（`!` 直接执行 shell 不经过模型工具，不受此门影响）。读取类
 * 子命令（check/list/status）仍允许 Agent 使用。
 *
 * 覆盖两类入口：shell 文本里的 trust add/remove，以及 Write/Edit/apply_patch
 * 等文件工具直接改写信任清单、锁或审计日志。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SHELL_TOOL, shellCommand } = require('./lib/shell-tool');

// 兼容 `python .../docgov.py agent-hook trust add`、`docgov agent-hook trust remove`
// 以及被 shell 包装的调用；只拦写操作 add/remove，不拦 check/list/status。
const MUTATION = /\bagent-hook\s+trust\s+(?:add|remove)\b/i;
const ALIASED = /\bdocgov(?:\.py)?\b[^\r\n;&|]*\btrust\s+(?:add|remove)\b/i;
const FILE_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit|apply_patch)$/i;

function canonicalPath(value) {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync.native(resolved);
  } catch { /* 目标尚未创建时按已存在的父目录归一路径 */ }
  try {
    return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
}

function normalizeForCompare(value) {
  const canonical = canonicalPath(value);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function protectedTrustFiles(env = process.env) {
  const targets = new Set();
  const addTrustFile = (file) => {
    const resolved = path.resolve(file);
    targets.add(normalizeForCompare(`${resolved}.lock`));
    targets.add(normalizeForCompare(path.join(path.dirname(resolved), 'trust-audit.jsonl')));
    targets.add(normalizeForCompare(resolved));
  };
  addTrustFile(path.join(os.homedir(), '.config', 'docgov', 'trusted-projects.json'));
  const raw = String((env && env.DOCGOV_TRUST_FILE) || '').trim();
  if (raw) addTrustFile(path.resolve(raw));
  return targets;
}

function addPathCandidate(list, value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text) list.push(text);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) addPathCandidate(list, item);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'files']) {
      if (key in value) addPathCandidate(list, value[key]);
    }
  }
}

function fileToolTargets(input) {
  const toolInput = (input && input.tool_input && typeof input.tool_input === 'object')
    ? input.tool_input
    : {};
  const rawPaths = [];
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'files']) {
    if (key in toolInput) addPathCandidate(rawPaths, toolInput[key]);
  }
  const patch = toolInput.patch
    || toolInput.input
    || (String((input && input.tool_name) || '').toLowerCase() === 'apply_patch' ? toolInput.command : '');
  if (typeof patch === 'string') {
    for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
      if (match[1] && match[1].trim()) rawPaths.push(match[1].trim());
    }
    for (const match of patch.matchAll(/^\*\*\* Move to: (.+)$/gm)) {
      if (match[1] && match[1].trim()) rawPaths.push(match[1].trim());
    }
  }
  const base = (input && input.cwd) || process.cwd();
  return rawPaths.map((item) => (path.isAbsolute(item) ? path.resolve(item) : path.resolve(base, item)));
}

function fileWriteDeny(input) {
  const targets = new Set(protectedTrustFiles());
  const hits = fileToolTargets(input).filter((item) => targets.has(normalizeForCompare(item)));
  if (!hits.length) return null;
  return {
    rule: 'DOCGOV-TRUST',
    hook: 'check-trust-gate.js',
    reason:
      '信任清单授权门：信任清单、锁文件与审计日志只能由用户本人在终端确认写入或移除，'
      + 'Agent 不得通过 Write/Edit/apply_patch 直接改写。'
      + '请由用户本人通过 `! python <docgov仓>/docgov.py agent-hook trust add <项目根>` '
      + '（或 remove）执行；读取状态可用 trust check/list/status。',
  };
}

function patchTextTargets(text, base) {
  const rawPaths = [];
  if (typeof text !== 'string') return [];
  for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
    if (match[1] && match[1].trim()) rawPaths.push(match[1].trim());
  }
  for (const match of text.matchAll(/^\*\*\* Move to: (.+)$/gm)) {
    if (match[1] && match[1].trim()) rawPaths.push(match[1].trim());
  }
  return rawPaths.map((item) => (path.isAbsolute(item) ? path.resolve(item) : path.resolve(base, item)));
}

function shellPatchDeny(input, command) {
  if (!/\bapply_patch\b/i.test(command)) return null;
  const base = (input && input.cwd) || process.cwd();
  const targets = new Set(protectedTrustFiles());
  const hits = patchTextTargets(command, base)
    .filter((item) => targets.has(normalizeForCompare(item)));
  if (!hits.length) return null;
  return fileWriteDeny({ cwd: base, tool_input: { patch: command } });
}

function evaluate(input) {
  const toolName = String((input && input.tool_name) || '');
  if (FILE_TOOLS.test(toolName)) {
    return fileWriteDeny(input);
  }
  if (toolName && !SHELL_TOOL.test(toolName)) return null;
  const command = shellCommand(input);
  if (!command) return null;
  const patchDeny = shellPatchDeny(input, command);
  if (patchDeny) return patchDeny;
  if (!MUTATION.test(command) && !ALIASED.test(command)) return null;
  return {
    rule: 'DOCGOV-TRUST',
    hook: 'check-trust-gate.js',
    reason:
      '信任清单授权门：信任清单只能由用户本人在终端确认写入或移除，'
      + 'Agent 不得自行执行 `docgov agent-hook trust add/remove`。'
      + '请由用户本人通过 `! python <docgov仓>/docgov.py agent-hook trust add <项目根>` '
      + '（或 remove）执行；读取状态可用 trust check/list/status。',
  };
}

module.exports = { evaluate, protectedTrustFiles, fileToolTargets };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw || '{}');
      const out = evaluate(input);
      if (!out) process.exit(0);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: out.reason,
        },
      }));
    } catch (error) {
      const reason = `安全检查 check-trust-gate 异常，未能确认安全，已按 fail-closed 阻断：${error && error.message ? error.message : error}`;
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      }));
    }
  });
}
#!/usr/bin/env node
/**
 * PreToolUse hook (matcher: Bash|PowerShell) —— 提交门（执行侧拦截）
 *
 * 覆盖 PowerShell tool 是必须的：同样能跑 git commit，只匹配 Bash 会漏。
 *
 * 规则来源：用户 2026-11-18 明确（全局 CLAUDE.md「提交门」）。
 * 教训：2026-11-18 模型把"检查无误则可提交"自行解释为"无问题已成立"，
 * 未经用户确认就 commit——自然语言约束不够，必须机械拦截。
 *
 * 原理：任何 Bash 命令命中 git commit / git push，必须有 10 分钟内、同会话、
 * 同项目、同动作的明确授权 token（由 flag-commit-authorization.js 在用户消息是
 * 明确指令时写入），否则 deny。deny 在 bypassPermissions 下同样生效。出路两条：
 * 用户消息里明确说"提交/推送"，或用户用 `! git commit` 自己跑。
 *
 * git add / status / log / diff / reset / revert / restore 一律不管：
 * 暂存无发布副作用，回滚路径按 CLAUDE.md 由模型自律，门只管出门的动作。
 */

const fs = require('fs');
const path = require('path');
const { logBlock } = require('./lib/block-log');
const { projectKey } = require('./lib/task-context');
const { STATE_DIR } = require('./lib/state-dir');

const TOKEN_PATH = path.join(STATE_DIR, 'commit-gate-token.json');
const TTL_MS = 10 * 60 * 1000;
const { SHELL_TOOL, shellCommand, gitActions } = require('./lib/shell-tool');

function evaluate(input) {
  let command = '';
  let sessionId = '';
  try {
    // Codex 的 shell 工具名不一定是 Bash；只按“有 command 的 shell 类工具”判断
    const toolName = String((input && input.tool_name) || '');
    if (toolName && !SHELL_TOOL.test(toolName)) return null;
    command = shellCommand(input);
    if (!command) return null;
    // 与授权侧同一回退规则：子会话的 hook 输入可能没有 session_id
    sessionId = String((input && input.session_id) || process.env.CLAUDE_CODE_SESSION_ID || '');
  } catch {
    return null;
  }

  const publish = gitActions(command).filter(a => a.action !== 'add');
  if (!publish.length) return null;

  // token 文件按 session 分键存多条，互不覆盖；兼容旧的单条格式
  let store = null;
  let currentKey = null;
  try {
    currentKey = projectKey(input.cwd);
    store = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
  } catch {
    // 无法确定项目或读取 token 时按未授权处理
  }
  let entry = null;
  if (store && typeof store === 'object' && !Array.isArray(store)) {
    if (store.session_id && typeof store.created_at === 'number') {
      entry = store.session_id === sessionId ? store : null;
    } else {
      entry = store[sessionId] || null;
    }
  }
  const fresh = entry
    && sessionId
    && currentKey
    && entry.project_key === currentKey
    && typeof entry.created_at === 'number'
    && entry.created_at <= Date.now()
    && Date.now() - entry.created_at <= TTL_MS;
  const actions = entry && Array.isArray(entry.actions) ? entry.actions : [];
  const blocked = publish.find(a => a.redirected || !fresh || !actions.includes(a.action));
  if (!blocked) return null;
  const { action } = blocked;

  const expiredAgeMin = entry && currentKey && entry.project_key === currentKey
    && typeof entry.created_at === 'number' && Date.now() - entry.created_at > TTL_MS
    ? Math.round((Date.now() - entry.created_at) / 60000) : 0;
  const actionLabel = action === 'commit' ? '提交（commit）' : '推送（push）';
  const authState = expiredAgeMin
    ? `本会话对本项目的${actionLabel}授权已过期（约 ${expiredAgeMin} 分钟前，长检查/修复已超过 10 分钟 TTL）`
    : fresh
      ? `本会话 10 分钟内的授权动作只有 ${actions.join('/') || '（无）'}，不含 ${action}`
      : `本会话 10 分钟内没有用户对本项目的${actionLabel}授权`;

  logBlock({
    rule: 'INS-0002',
    hook: 'check-commit-gate.js',
    event: 'PreToolUse',
    session: sessionId || 'default',
    excerpt: command,
  });

  return {
    rule: 'INS-0002',
    hook: 'check-commit-gate.js',
    reason: blocked.redirected
      ? '提交门拦截：命令切换了工作目录或仓库，无法用当前目录核对授权。请在目标仓库工作目录的会话中由用户重新明说授权后再执行，或由用户自己在提示符用 `!` 执行完整可粘贴的单行短命令（不含占位符；长命令拆成多条）。'
      : '提交门拦截：检测到 `git ' + action + '`，但' + authState + '。'
      + '出路：① 用户消息里明确说"提交/commit/push"后重试；② 用户自己在提示符输入 `! git '
      + action + ' …` 执行。规则见全局 CLAUDE.md「提交门」——commit/push 只在用户明说后执行，'
      + '条件式授权中"有无问题"的判定权在用户。长检查/修复后准备提交前，先请用户重新明说授权，不要等门拦下再解释。'
      + '请用户代跑时必须给完整可粘贴的单行短命令（不含占位符；长命令拆成多条），不要让用户再拼参数。',
  };
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      const out = evaluate(input);
      if (!out) process.exit(0);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: out.reason,
        },
      }));
    } catch (e) {
      // 安全类检查异常不得静默放行
      const reason = `安全检查 commit-gate 异常，未能确认安全，已按 fail-closed 阻断：${e && e.message ? e.message : e}`;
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

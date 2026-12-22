#!/usr/bin/env node
/**
 * PreToolUse hook —— 暂存/提交前的敏感材料检查（INS-0018）
 *
 * 拦两类：
 *   1. git add . / -A / --all —— 暂存清单不可控，直接拒绝；
 *   2. git commit 时检查已暂存文件名与 diff 内容：.env、私钥/凭据文件、
 *      禁止入库目录、高置信度密钥格式。
 *
 * 只读 git（diff --cached），不执行提交；检查自身异常由调用方按 fail-closed 阻断。
 */

const { spawnSync } = require('node:child_process');
const { logBlock } = require('./lib/block-log');

const { SHELL_TOOL, shellCommand, gitActions } = require('./lib/shell-tool');
const FORBIDDEN_PATH = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)(id_rsa|id_ed25519|credentials\.json|\.npmrc|\.pypirc)$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(服务器|账号|水文行业|swj)(\/|$)/,
  /(简历|证书|学籍|录音|私聊|证件).*\.(pdf|docx?|jpe?g|png|mp3|m4a|zip)$/i,
];
// 已存在于 HEAD 的仓内环境文件（.gitignore 显式放行且不含密钥的配置）允许提交；新增 .env* 仍拦
const TRACKED_ENV = /(^|\/)\.env\.(example|sample|template|development|production|localauth)$/i;
// 拆开拼接，避免本文件自身被当成私钥样例拦下
const SECRET = [
  new RegExp('-----BEGIN [A-Z ]*PRIVATE' + ' KEY-----'),
  /\b(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  /\{\{[A-Z][A-Z0-9_]*_[A-Za-z0-9]{6,12}\}\}/,
];

function deny(reason, session) {
  logBlock({
    rule: 'INS-0018',
    hook: 'check-staged-secrets.js',
    event: 'PreToolUse',
    session: session || 'default',
    excerpt: reason,
  });
  return { rule: 'INS-0018', hook: 'check-staged-secrets.js', reason };
}

function git(cwd, args) {
  // 整批重构提交的 diff 可达数 MB，默认 maxBuffer 1MB 会 ENOBUFS 误拦，放宽上限
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) throw new Error(`git ${args[0]} 执行失败：${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args[0]} 退出码 ${r.status}，无法核对暂存内容`);
  return String(r.stdout || '');
}

function isTracked(cwd, file) {
  const r = spawnSync('git', ['-C', cwd, 'ls-tree', '--name-only', '-z', 'HEAD', '--', file],
    { encoding: 'utf8', timeout: 15000, windowsHide: true });
  return r.status === 0 && String(r.stdout || '').length > 0;
}

function evaluate(input) {
  const session = String((input && input.session_id) || process.env.CLAUDE_CODE_SESSION_ID || 'default');
  const toolName = String((input && input.tool_name) || '');
  if (toolName && !SHELL_TOOL.test(toolName)) return null;
  const actions = gitActions(shellCommand(input));

  // 禁止 git add . / -A / --all：暂存清单不可控
  if (actions.some(a => a.action === 'add' && /(?:^|\s)["']?(?:\.|-A|--all)["']?(?=\s|$)/.test(a.args))) {
    return deny('暂存被拦截（INS-0018）：禁止 git add . / -A / --all。请逐个文件 git add，并在暂存前确认清单。', session);
  }

  if (!actions.some(a => a.action === 'commit')) return null;
  if (actions.some(a => a.action === 'commit' && a.redirected)) {
    return deny('暂存检查无法确认切换后的仓库。请在目标仓库的工作目录单独执行提交。', session);
  }
  // 这些选项会在检查后改变提交内容。忽略引号中的说明文本。
  const changesIndex = /(?:^|\s)(?:--(?:all|only|include|interactive|patch|pathspec-from-file)(?:=|\s|$)|--\s+\S|-[qvns]*[aoip])/;
  if (actions.some(a => a.action === 'commit' && changesIndex.test(a.args.replace(/"[^"]*"|'[^']*'/g, 'VALUE')))) {
    return deny('暂存检查只覆盖当前索引。请先逐个文件暂存，再单独提交，不要自动暂存或指定提交路径。', session);
  }
  const firstAdd = actions.findIndex(a => a.action === 'add');
  if (firstAdd >= 0 && actions.slice(firstAdd + 1).some(a => a.action === 'commit')) {
    return deny('暂存检查只能读取当前索引。请分开执行暂存与提交，以便核对实际提交内容。', session);
  }

  const cwd = String((input && input.cwd) || process.cwd());
  const staged = git(cwd, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
  if (!staged.length) return null;

  const badFiles = staged.filter((f) => {
    if (/\.env\.(example|sample|template)$/i.test(f)) return false;
    if (TRACKED_ENV.test(f) && isTracked(cwd, f)) return false;
    return FORBIDDEN_PATH.some((re) => re.test(f));
  });
  if (badFiles.length) {
    return deny([
      '提交被拦截（INS-0018）：暂存区包含禁止入库的敏感材料。',
      ...badFiles.map((f) => '  · ' + f),
      '请 git restore --staged <文件> 移出暂存区；确需提交时先脱敏并征得用户确认。',
    ].join('\n'), session);
  }

  const diff = git(cwd, ['diff', '--cached', '--no-color']);
  let file = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4);
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    // fixtures 里放的是密钥格式样例，不是真凭据
    if (/fixtures\//i.test(file)) continue;
    for (const re of SECRET) {
      if (re.test(line)) {
        return deny([
          '提交被拦截（INS-0018）：暂存内容命中高置信度密钥格式（' + String(re) + '）。',
          '请把密钥移到本地环境变量或未跟踪文件；笔记/代码里不写密钥。',
        ].join('\n'), session);
      }
    }
  }
  return null;
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw || '{}');
      const out = evaluate(input);
      if (!out) process.exit(0);
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason: out.reason,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: out.reason,
        },
      }));
    } catch (e) {
      // 安全类检查异常不得静默放行
      const reason = `安全检查 staged-secrets 异常，未能确认安全，已按 fail-closed 阻断：${e && e.message ? e.message : e}`;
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

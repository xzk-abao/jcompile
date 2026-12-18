#!/usr/bin/env node
/**
 * Stop hook：当前仓库存在 scripts/doc_health.py 时自动跑文档体检。
 *
 * 通用钩子：任何仓库只要接入这个脚本就生效；没有脚本的仓库静默跳过。
 * 失败用退出码 2 阻止会话结束；stop_hook_active 时放行，避免死循环。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function debug(message) {
  const file = process.env.DOC_HEALTH_HOOK_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // 调试日志失败不影响主流程
  }
}

function findRepoRoot(start) {
  let dir = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(dir, 'scripts', 'doc_health.py'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function evaluate(input) {
  try {
    if (!input) input = {};
    if (input.stop_hook_active) return null;

    const start = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const root = findRepoRoot(start);
    if (!root) {
      debug(`skip: no scripts/doc_health.py under ${start}`);
      return null;
    }

    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const candidates = process.env.PYTHON
      ? [process.env.PYTHON]
      : ['python', 'python3'];
    let notFound = null;

    for (const python of candidates) {
      try {
        execFileSync(python, [path.join(root, 'scripts', 'doc_health.py'), '--hook'], {
          cwd: root,
          encoding: 'utf8',
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        debug(`ok: ${root}`);
        return null;
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          notFound = error;
          continue;
        }
        const output = `${error.stdout || ''}${error.stderr || ''}`.trim();
        debug(`fail: ${root}\n${output}`);
        const tail = '文档体检未通过：先修再结束（scripts/doc_health.py --hook）。';
        const reason = output ? `${output}\n${tail}` : tail;
        return { reason, stderr: reason };
      }
    }

    debug(`skip: python not found (${notFound && notFound.message})`);
    return null;
  } catch (error) {
    debug(`error: ${error && error.message}`);
    return null;
  }
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', () => {
    let out = null;
    try {
      out = evaluate(JSON.parse(raw || '{}'));
    } catch { /* 异常静默放行 */ }
    if (out && out.stderr) {
      process.stderr.write(`${out.stderr}\n`);
      process.exit(2);
    }
    process.exit(0);
  });
}

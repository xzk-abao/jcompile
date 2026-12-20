#!/usr/bin/env node
/**
 * Stop hook：当前项目根存在 scripts/doc_health.py 时自动跑文档体检。
 *
 * 与 docgov-on-edit.js 共用信任校验、最近项目根、Python 解释器与环境白名单：
 * 只运行用户信任且可执行闭包未变化的项目；未信任或闭包变化时跳过并提示，
 * 不阻止会话结束；受信任项目体检失败仍用退出码 2 阻止结束。
 */

const { execFileSync } = require('node:child_process');
const docgov = require('./docgov-on-edit');

function debug(message, env = process.env) {
  const file = env.DOC_HEALTH_HOOK_LOG || env.DOCGOV_HOOK_LOG;
  if (!file) return;
  try {
    const { appendFileSync } = require('node:fs');
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // 调试日志失败不影响主流程
  }
}

function evaluate(input, opts = {}) {
  const env = opts.env || process.env;
  try {
    if (!input) input = {};
    if (input.stop_hook_active) return null;

    const start = input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd();
    const found = docgov.findProjectRoot(start);
    if (!found) {
      debug(`skip: no project root under ${start}`, env);
      return null;
    }
    const root = docgov.canonicalPath(found);
    const entry = docgov.entryFile(root, 'scripts/doc_health.py');
    if (!entry) {
      debug(`skip: nearest root has no scripts/doc_health.py: ${root}`, env);
      return null;
    }

    const trust = docgov.verifyTrust(root, opts);
    if (!trust.trusted) {
      const shown = (trust.differences || []).slice(0, 3).join('；');
      const more = (trust.differences || []).length > 3 ? '；…' : '';
      debug(`untrusted: ${root}: ${trust.reason} ${trust.differences.join('; ')}`, env);
      process.stderr.write(
        `[docgov] 未执行文档体检：未信任或可执行闭包已变化（${trust.reason}`
        + `${shown ? `：${shown}${more}` : ''}）：${root}\n`
        + `  请由用户本人确认：python docgov.py agent-hook trust check "${root}"`
        + ` / trust add "${root}"\n`,
      );
      return null;
    }

    const python = docgov.resolvePython(root, env);
    if (!python) {
      debug(`skip: no safe python found for ${root}`, env);
      return null;
    }
    const childEnv = docgov.buildChildEnv(root, env);
    try {
      execFileSync(python, [entry, '--hook'], {
        cwd: root,
        encoding: 'utf8',
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: opts.timeoutMs || 55_000,
        windowsHide: true,
      });
      debug(`ok: ${root}`, env);
      return null;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        debug(`skip: python not found (${error.message})`, env);
        return null;
      }
      const output = `${(error && error.stdout) || ''}${(error && error.stderr) || ''}`.trim();
      debug(`fail: ${root}\n${output}`, env);
      const tail = '文档体检未通过：先修再结束（scripts/doc_health.py --hook）。';
      const reason = output ? `${output}\n${tail}` : tail;
      return { reason, stderr: reason };
    }
  } catch (error) {
    debug(`error: ${error && error.message}`, env);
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
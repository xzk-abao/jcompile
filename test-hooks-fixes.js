// 回归探针：钩子关键修复（时效性自命中、提交门过期文案、retro 命令路径解析）
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
let pass = 0, fail = 0;
const check = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : '')); cond ? pass++ : fail++; };

// 1) 时效性钩子：引用自身正则（代码引用内）不应命中风险规则
const vt = require('./verify-timeliness-claims.js');
const r1 = vt.evaluate({ session_id: 'probe-timeliness', last_assistant_message: '命中特征来自引用代码 `/(最新|权威).{0,12}(记录|笔记)/` 本身，这句是在讨论钩子正则。' });
check('时效性钩子不自命中代码引用', r1 === null, r1 ? String(r1.reason).slice(0, 60) : '放行');

// 2) 提交门：同会话同项目 token 已过期时，deny 文案须区分「过期」与「未授权」
const gatePath = path.join(__dirname, 'check-commit-gate.js');
const tokenPath = path.join(require('./lib/state-dir').STATE_DIR, 'commit-gate-token.json');
const { projectKey } = require('./lib/task-context');
const origToken = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8') : null;
try {
  const cwd = __dirname;
  const store = { 'probe-expired': { session_id: 'probe-expired', project_key: projectKey(cwd), created_at: Date.now() - 11 * 60 * 1000 } };
  fs.writeFileSync(tokenPath, JSON.stringify(store));
  delete require.cache[require.resolve('./check-commit-gate.js')];
  const gate = require('./check-commit-gate.js');
  const r2 = gate.evaluate({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, session_id: 'probe-expired', cwd });
  check('提交门过期文案区分未授权', Boolean(r2) && /过期/.test(r2.reason), r2 ? r2.reason.slice(0, 80) : 'null');
} finally {
  if (origToken === null) { try { fs.unlinkSync(tokenPath); } catch {} } else fs.writeFileSync(tokenPath, origToken);
}

// 3) retro-trigger：retro.md 路径须可移植解析（仓库内副本优先于 homedir 硬编码）
const rt = require('./lib/retro-trigger.js');
check('retro-trigger 导出 resolveRetroCmd', typeof rt.resolveRetroCmd === 'function');
if (typeof rt.resolveRetroCmd === 'function') {
  const p = rt.resolveRetroCmd();
  check('resolveRetroCmd 返回存在的文件', Boolean(p) && fs.existsSync(p), p);
}

// 4) PreToolUse 安全检查 fail-closed：子检查异常时阻断并说明，不当作已受保护
const pretool = require('./pretool-shell-checks');
const withChecks = (mod, list, fn) => {
  const saved = mod.checks.slice();
  mod.checks.length = 0;
  mod.checks.push(...list);
  try { return fn(); } finally { mod.checks.length = 0; mod.checks.push(...saved); }
};
const pr = withChecks(pretool, [{ id: 'probe-security', mod: { evaluate() { throw new Error('probe-boom'); } } }],
  () => pretool.evaluateAll({ tool_name: 'Bash', tool_input: { command: 'echo hello' }, session_id: 'probe' }));
check('pretool 安全检查异常时 fail-closed 阻断', Boolean(typeof pr === 'string' && /probe-security/.test(pr) && /fail-closed/.test(pr)), pr ? String(pr).slice(0, 100) : 'null');
const malformed = spawnSync(process.execPath, [path.join(__dirname, 'pretool-shell-checks.js')], { input: 'not json', encoding: 'utf8', windowsHide: true });
let malformedOut = null;
try { malformedOut = JSON.parse(malformed.stdout); } catch {}
check('pretool 输入解析失败时 fail-closed 阻断', malformed.status === 0 && Boolean(malformedOut) && malformedOut.decision === 'block' && /fail-closed/.test(String(malformedOut.reason)), String(malformed.stdout || '').slice(0, 140));
const okRun = spawnSync(process.execPath, [path.join(__dirname, 'pretool-shell-checks.js')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hello' }, session_id: 'probe' }), encoding: 'utf8', windowsHide: true });
check('pretool 正常路径不误拦', okRun.status === 0 && String(okRun.stdout || '').trim() === '', String(okRun.stdout || '').slice(0, 80));

// 5) 提示型合并入口：单个检查异常只跳过自身，不阻塞正常任务
const promptHooks = require('./user-prompt-hooks');
const promptOut = withChecks(promptHooks, [
  { evaluateAll() { throw new Error('probe-advisory'); } },
  { evaluate() { return 'ok'; } },
], () => promptHooks.evaluateAll({ prompt: 'hi' }));
check('提示型钩子单个检查异常不阻塞', promptOut === 'ok', String(promptOut));

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

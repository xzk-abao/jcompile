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
const r1b = vt.evaluate({ session_id: 'probe-timeliness', last_assistant_message: '双反引号示例 ``/(最新|权威).{0,12}(记录|笔记)/`` 也在讨论正则。' });
check('时效性钩子不自命中双反引号行内代码', r1b === null, r1b ? String(r1b.reason).slice(0, 60) : '放行');
const r1c = vt.evaluate({ session_id: 'probe-timeliness', last_assistant_message: '```js\n最新版本 9.9 已发布\n```\n以上是引用样例。' });
check('时效性钩子剥离反引号围栏块', r1c === null, r1c ? String(r1c.reason).slice(0, 60) : '放行');
const r1d = vt.evaluate({ session_id: 'probe-timeliness', last_assistant_message: '~~~\n当前价格 免费\n~~~\n以上是引用样例。' });
check('时效性钩子剥离波浪号围栏块', r1d === null, r1d ? String(r1d.reason).slice(0, 60) : '放行');
const r1e = vt.evaluate({ session_id: 'probe-timeliness', last_assistant_message: '- 操作入口：\n\n    点击右上角头像，勾选自动更新\n' });
check('列表续行缩进不被当代码块剥离（真实断言仍拦截）', Boolean(r1e && r1e.reason), r1e ? String(r1e.reason).slice(0, 60) : 'null');
const r1g = vt.evaluate({ session_id: 'probe-timeliness', last_assistant_message: '```\n最新版本 9.9 已发布\n以上未闭合围栏后的正文仍受检。' });
check('未闭合围栏不吞后文（真实断言仍拦截）', Boolean(r1g && r1g.reason), r1g ? String(r1g.reason).slice(0, 60) : 'null');
const r1f = vt.evaluate({ session_id: 'probe-timeliness', last_assistant_message: '最新版本是 9.9，示例代码 `/(最新|权威).{0,12}(记录|笔记)/`。' });
check('真实时效断言旁边带代码引用仍拦截', Boolean(r1f && r1f.reason), r1f ? String(r1f.reason).slice(0, 60) : 'null');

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
  check('提交门 deny 文案给出用户代跑命令规范', Boolean(r2) && /可粘贴/.test(r2.reason) && /占位符/.test(r2.reason) && /单行/.test(r2.reason), r2 ? r2.reason.slice(-90) : 'null');
  const rUnauth = gate.evaluate({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, session_id: 'probe-none', cwd });
  check('提交门未授权分支给出区分文案', Boolean(rUnauth) && /没有用户对本项目的提交/.test(rUnauth.reason) && !/过期/.test(rUnauth.reason), rUnauth ? rUnauth.reason.slice(0, 90) : 'null');
  const rRedirect = gate.evaluate({ tool_name: 'Bash', tool_input: { command: 'git -C D:/projects/jcompile commit -m x' }, session_id: 'probe-expired', cwd });
  check('提交门切换仓库分支提示可粘贴单行命令', Boolean(rRedirect) && /切换/.test(rRedirect.reason) && /可粘贴/.test(rRedirect.reason) && /占位符/.test(rRedirect.reason), rRedirect ? rRedirect.reason.slice(0, 90) : 'null');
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
const inst = rt.buildRetroInstruction({ ts: Date.now(), session: 's1', reason: 'turns', transcript: 'D:/x/s1.jsonl', cwd: 'D:/x', hash: 'h', turns: 8 }, 's1');
check('自动复盘指令只要求一行摘要不展开完整候选清单', /不要.*完整候选清单/.test(inst) && /一行摘要/.test(inst) && !/只展示候选并等用户确认/.test(inst), inst.slice(-80));
const retroMd = fs.readFileSync(path.join(__dirname, 'commands', 'retro.md'), 'utf8');
check('retro 命令与自动复盘指令一致（默认一行摘要、/retro --pending 按需展开）', /不要在回复正文粘贴整张候选表/.test(retroMd) && /\/retro --pending/.test(retroMd) && /--sample 10/.test(retroMd) && !/展示给用户.*逐条编号/.test(retroMd));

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

// 6) 拦截裁定 CLI：--sample 列未裁定，--mark 写互斥台账并覆盖疑似；blockStats 与抽样口径一致
const os = require('os');
const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'label-sample-'));
try {
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  const future = new Date(Date.now() + 2 * 86400000).toISOString();
  const eventsPath = path.join(tmpState, 'block-events.jsonl');
  fs.writeFileSync(eventsPath, [
    { id: 'ev-1', ts: now, rule: 'INS-T', hook: 'h.js', event: 'Stop', excerpt: 'first' },
    { id: 'ev-2', ts: now, rule: 'INS-T', hook: 'h.js', event: 'Stop', excerpt: 'second' },
    { id: 'ev-3', ts: old, rule: 'INS-T', hook: 'h.js', event: 'Stop', excerpt: 'old' },
    { id: 'ev-4', ts: now, rule: 'INS-T', hook: 'h.js', event: 'Stop', excerpt: 'fourth' },
    { id: 'ev-future', ts: future, rule: 'INS-T', hook: 'h.js', event: 'Stop', excerpt: 'future' },
    { ts: now, rule: 'INS-T', hook: 'h.js', event: 'Stop', excerpt: 'no-id' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  const suspectedPath = path.join(tmpState, 'fp-suspected.jsonl');
  fs.writeFileSync(suspectedPath, JSON.stringify({ eventId: 'ev-4', rule: 'INS-T', hook: 'h.js', source: 'agent' }) + '\n');
  const env = {
    ...process.env,
    JCOMPILE_STATE_DIR: tmpState,
    JCOMPILE_FP_LABELS: path.join(tmpState, 'fp-labels.jsonl'),
    JCOMPILE_FP_SUSPECTED: suspectedPath,
    JCOMPILE_FP_CORRECT: path.join(tmpState, 'fp-correct.jsonl'),
  };
  const runLabel = (args) => spawnSync(process.execPath, [path.join(__dirname, 'label-false-positive.js'), ...args], { env, encoding: 'utf8', windowsHide: true });
  const sample = runLabel(['--sample', '10']);
  check('裁定抽样列出未裁定事件且排除超窗/疑似/未来/无 id', sample.status === 0 && /ev-1/.test(sample.stdout) && /ev-2/.test(sample.stdout)
    && !/ev-3|ev-4|ev-future|no-id/.test(sample.stdout), String(sample.stdout).slice(0, 140));
  check('裁定抽样为每条打印可直接复制的完整命令', sample.status === 0 && /node "[^"]*label-false-positive\.js" --mark ev-1 correct/.test(sample.stdout)
    && /--mark ev-1 fp/.test(sample.stdout) && !/<eventId>/.test(sample.stdout), String(sample.stdout).split('\n').slice(2, 5).join(' | '));
  check('裁定抽样只读不写台账', !fs.existsSync(path.join(tmpState, 'fp-labels.jsonl')) && !fs.existsSync(path.join(tmpState, 'fp-correct.jsonl'))
    && /ev-4/.test(fs.readFileSync(suspectedPath, 'utf8')));
  const markOk = runLabel(['--mark', 'ev-1', 'correct']);
  const markFp = runLabel(['--mark', 'ev-2', 'fp', '--note', '复盘抽样']);
  const markOverride = runLabel(['--mark', 'ev-4', 'correct']);
  check('裁定 --mark 写入正确/误报互斥台账', markOk.status === 0 && markFp.status === 0 && markOverride.status === 0
    && /ev-1/.test(fs.readFileSync(path.join(tmpState, 'fp-correct.jsonl'), 'utf8'))
    && /ev-2/.test(fs.readFileSync(path.join(tmpState, 'fp-labels.jsonl'), 'utf8')), `${markOk.status}/${markFp.status}/${markOverride.status}`);
  const fpRec = fs.readFileSync(path.join(tmpState, 'fp-labels.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)[0];
  check('裁定记录保留原始摘录并单列 note', fpRec.prompt === 'second' && fpRec.note === '复盘抽样', JSON.stringify(fpRec));
  check('用户裁定覆盖 Agent 疑似记录', !fs.existsSync(suspectedPath) || !/ev-4/.test(fs.readFileSync(suspectedPath, 'utf8')));
  const dup = runLabel(['--mark', 'ev-1', 'correct']);
  check('裁定重复提交幂等不追加', dup.status === 0 && fs.readFileSync(path.join(tmpState, 'fp-correct.jsonl'), 'utf8').trim().split('\n').length === 2, `${dup.status}`);
  const conflict = runLabel(['--mark', 'ev-1', 'fp']);
  const invalidId = runLabel(['--mark', 'no-such', 'correct']);
  const invalidVerdict = runLabel(['--mark', 'ev-2', 'maybe']);
  check('裁定互斥冲突/无效事件/无效结论均拒绝', conflict.status === 1 && invalidId.status === 1 && invalidVerdict.status === 1, `${conflict.status}/${invalidId.status}/${invalidVerdict.status}`);
  const again = runLabel(['--sample', '10']);
  check('裁定后事件不再进入未裁定抽样', !/ev-1|ev-2|ev-4/.test(again.stdout) && /没有未裁定拦截/.test(again.stdout), String(again.stdout).trim().slice(0, 80));
  const statsRun = spawnSync(process.execPath, ['-e', "const m=require('./compiler/jcompile.js'); console.log(JSON.stringify(m.blockStats(30)));"], { cwd: __dirname, env, encoding: 'utf8', windowsHide: true });
  let st = null;
  try { st = JSON.parse(statsRun.stdout); } catch {}
  check('blockStats 与抽样口径一致并输出裁定覆盖字段', statsRun.status === 0 && st && st.total === 3 && st.correct === 2 && st.fp === 1
    && st.unjudged === 0 && st.adjudicated === 3 && st.adjudicatedShare === 1 && Math.abs(st.adjudicatedFpRate - 1 / 3) < 1e-9, String(statsRun.stdout).trim().slice(0, 160));
} finally {
  fs.rmSync(tmpState, { recursive: true, force: true });
}

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

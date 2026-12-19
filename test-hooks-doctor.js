'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, after } = require('node:test');
const { resolveDshConfig, discoverDshConfig, parseWslDistroList, uncDedupeKey, checkTarget } = require('./compiler/hooks-doctor');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-doctor-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const own = path.join(tmp, '.config', 'jcompile', 'dsh-hooks.json');
const local = path.join(tmp, 'targets.local.json');
const file = path.join(tmp, 'input.json');
const missing = path.join(tmp, 'missing.json');
const unc = ['','', 'wsl.localhost','test','home','hooks root'].join('\\');
function cli(script, args, env = {}) {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'compiler', script + '.js'), ...args], {
    env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(result.error);
  return result;
}
const render = (...args) => cli('hooks-render', ['--target', 'dsh', ...args]);
const original = JSON.parse(render().stdout);
function check(change) {
  const doc = structuredClone(original);
  change(doc.hooks, doc.hooks.Stop[0].hooks[0]);
  fs.writeFileSync(file, JSON.stringify(doc));
  return checkTarget('dsh', file);
}

test('路径优先级，每次写入后立即断言', () => {
  fs.mkdirSync(path.dirname(own), { recursive: true });
  assert.equal(resolveDshConfig(tmp, local, [], () => []), own);
  fs.writeFileSync(local, JSON.stringify({ dsh_hooks: unc }));
  assert.equal(resolveDshConfig(tmp, local), process.platform === 'win32' ? unc : own);
  fs.writeFileSync(own, '{}');
  assert.equal(resolveDshConfig(tmp, local), own);
  for (const raw of ['{bad', '{"dsh_hooks":" "}', '{"dsh_hooks":42}']) {
    fs.writeFileSync(local, raw);
    assert.equal(resolveDshConfig(path.join(tmp, 'empty'), local, [], () => []), path.join(tmp, 'empty', '.config/jcompile/dsh-hooks.json'));
  }
});
test('WSL 配置自动发现：唯一候选命中、重复根去重、多候选回落', () => {
  const root = path.join(tmp, 'fake-wsl');
  const cfgA = path.join(root, 'DistroA', 'home', 'alice', '.config', 'jcompile', 'dsh-hooks.json');
  fs.mkdirSync(path.dirname(cfgA), { recursive: true });
  fs.writeFileSync(cfgA, '{}');
  assert.deepEqual(discoverDshConfig([root]), [cfgA]);
  assert.deepEqual(discoverDshConfig([root, root]), [cfgA]); // 同一文件经重复根只算一次
  assert.deepEqual(discoverDshConfig([path.join(tmp, 'no-such-root')]), []);
  const cfgB = path.join(root, 'DistroB', 'root', '.config', 'jcompile', 'dsh-hooks.json');
  fs.mkdirSync(path.dirname(cfgB), { recursive: true });
  fs.writeFileSync(cfgB, '{}');
  assert.equal(discoverDshConfig([root]).length, 2);
  const emptyHome = path.join(tmp, 'empty2');
  const ownDefault = path.join(emptyHome, '.config', 'jcompile', 'dsh-hooks.json');
  const badLocal = path.join(tmp, 'bad-local.json');
  fs.writeFileSync(badLocal, '{bad');
  const hit = resolveDshConfig(emptyHome, badLocal, [], () => [cfgA]);
  assert.equal(hit, process.platform === 'win32' ? cfgA : ownDefault);
  const warnings = [];
  const miss = resolveDshConfig(emptyHome, badLocal, warnings, () => [cfgA, cfgB]);
  assert.equal(miss, ownDefault);
  if (process.platform === 'win32') assert.ok(warnings.some(w => w.includes('多个 WSL DSH 配置')));
});
test('双入口同一文件去重键归一，其余路径大小写保留', () => {
  const a = uncDedupeKey('//wsl.localhost/DSH-Lab/home/Alice/.config/jcompile/dsh-hooks.json');
  const b = uncDedupeKey('//wsl$/DSH-Lab/home/Alice/.config/jcompile/dsh-hooks.json');
  assert.equal(a, b);
  assert.notEqual(a, uncDedupeKey('//wsl.localhost/DSH-Lab/home/alice/.config/jcompile/dsh-hooks.json'));
});
test('wsl 发行版列表解析剥 BOM 与 NUL', () => {
  assert.deepEqual(parseWslDistroList('﻿Ubuntu\r\nDSH-Lab\r\n'), ['Ubuntu', 'DSH-Lab']);
  assert.deepEqual(parseWslDistroList('Ubuntu\0\r\n\0DSH-Lab\0\r\n'), ['Ubuntu', 'DSH-Lab']);
});
test('渲染回读：DSH Stop 回复校验改为日志补字段（无 UNSUPPORTED）', () => {
  const r = check(() => {});
  assert.equal(r.status, 'PASS');
  assert.equal(r.checks.filter(c => c.status === 'UNSUPPORTED').length, 0);
});
for (const [name, change] of Object.entries({
  '漏接': h => h.Stop.pop(),
  '重复组': h => h.Stop.push(h.Stop[0]),
  '重复命令': (h,s) => h.Stop[0].hooks.push(s),
  '跨事件多挂': h => h.SessionStart.push(h.Stop[0]),
  '超时变化': (h,s) => s.timeout++,
  '缺 timeout': (h,s) => delete s.timeout,
  'matcher 大小写': h => h.PreToolUse[0].matcher = 'Bash|pwsh',
  '错误前缀': (h,s) => s.command = s.command.replace('dsh ', 'other '),
  '假执行器': (h,s) => s.command = s.command.replace('node ', 'echo '),
  '附带命令': (h,s) => s.command += ' && echo extra',
  '分离 args 重复挂载': (h,s) => h.Stop[0].hooks.push({type: 'command', command: 'node', args: [s.command.split('"')[1]]}),
  '单挂子模块': h => h.Stop[0].hooks.push({ type: 'command', command: 'node "' + path.join(__dirname, 'record-task-usage.js') + '"' }),
  '单挂 unsupported': h => h.Stop[0].hooks.push({ type: 'command', command: 'node verify-completion-claims.js' }),
  '同名异路径': (h,s) => {
    const copy = path.join(tmp, 'stop-hooks.js');
    fs.writeFileSync(copy, '');
    s.command = 'JCOMPILE_HOST=dsh node "' + copy + '"';
  },
  '路径已删除': (h,s) => {
    const old = path.join(tmp, 'stop-hooks.js');
    fs.writeFileSync(old, '');
    fs.unlinkSync(old);
    s.command = 'JCOMPILE_HOST=dsh node "' + old + '"';
  },
  '类型漂移': (h,s) => s.type = 'prompt',
  '异步执行': (h,s) => s.async = true,
})) test(name, () => assert.equal(check(change).status, 'FAIL'));

test('非本仓库 hook 可共存', () => {
  assert.equal(check(h => h.Stop.push({ hooks: [{ type: 'command', command: 'node "/opt/other.js"' }] })).status, 'PASS');
});
test('坏 JSON 不泄露内容，非法 UTF-8 不容错替换，接受 BOM', () => {
  fs.writeFileSync(file, '{secret}');
  assert.doesNotMatch(checkTarget('dsh', file).reason, /secret/);
  assert.equal(checkTarget('dsh', file).status, 'FAIL');
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(original));
  assert.equal(checkTarget('dsh', file).status, 'PASS');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('{"x":"'), Buffer.from([255]), Buffer.from('",'+JSON.stringify(original).slice(1))]));
  assert.equal(checkTarget('dsh', file).status, 'FAIL');
});
test('两个 CLI 都不能将缺文件报为成功', () => {
  const r = cli('hooks-doctor', ['--target', 'dsh', '--dsh-config', missing, '--json']);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).targets.dsh.status, 'FAIL');
  const j = cli('jcompile', ['doctor'], { JCOMPILE_DSH_HOOKS: missing });
  assert.equal(j.status, 1);
  assert.match(j.stdout, /ERROR hook 接线 FAIL dsh/);
});
test('渲染保留空格、转换 WSL UNC、拒绝模糊路径及其他宿主', () => {
  assert.match(render('--hooks-root', 'D:\\a b').stdout, /\/mnt\/d\/a b\//);
  assert.match(render('--hooks-root', unc).stdout, /\/home\/hooks root\//);
  for (const root of ['//server/share', '/tmp/$HOME', 'D:relative', '']) assert.equal(render('--hooks-root', root).status, 2);
  for (const target of ['claude', 'codex']) assert.equal(cli('hooks-render', ['--target', target]).status, 2);
});
test('独占创建，重复输出保留原文件并说明原因', () => {
  const out = path.join(tmp, 'generated.json');
  assert.equal(render('--out', out).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(out)), original);
  fs.writeFileSync(out, 'retained');
  const r = render('--out', out);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /已存在/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'retained');
});

test('Codex 原始 hooks 保留，Windows 实际命令覆盖普通命令，超时取宿主值', () => {
  const hooks = {};
  for (const {event, script, targets, timeout} of require('./compiler/hooks-doctor').loadManifest().hooks) {
    if (!targets.codex) continue;
    const handler = { type: 'command', command: 'node "' + path.join(__dirname, script) + '"', timeout: targets.codex.timeout ?? timeout };
    (hooks[event] ??= []).push({ hooks: [handler] });
  }
  const read = () => {
    fs.writeFileSync(file, JSON.stringify({hooks}));
    return checkTarget('codex', file, undefined, {includeHooks: true});
  };
  const r = read();
  assert.equal(r.status, 'PASS');
  assert.deepEqual(r.hooks, hooks);
  hooks.SessionStart[0].hooks[0].timeout = 5;
  assert.equal(read().status, 'FAIL');
  hooks.SessionStart[0].hooks[0].timeout = 10;
  hooks.Stop[0].hooks[0].commandWindows = 'echo disabled';
  assert.equal(read().status, process.platform === 'win32' ? 'FAIL' : 'PASS');
});
test('Codex 信任状态区分已信任/未信任/禁用/配置变动', () => {
  const jcompile = require('./compiler/jcompile');
  const group = { hooks: [{ type: 'command', command: 'node "/x/inject-ledger.js"', timeout: 10 }] };
  const doc = { hooks: { SessionStart: [group] } };
  const hooksFile = path.join(tmp, 'codex-trust', 'hooks.json');
  const key = `${path.resolve(hooksFile)}:session_start:0:0`;
  const hash = jcompile.codexHookHash('SessionStart', group, jcompile.codexHandlerTable('SessionStart', group.hooks[0]));
  const status = (configText) => jcompile.codexTrustStatus(doc, { hooksFile, configText });
  assert.equal(status('').status, 'untrusted');
  assert.equal(status('[hooks.state]').status, 'untrusted');
  assert.equal(status(`[hooks.state.'${key}']\nenabled = true\ntrusted_hash = "${hash}"`).status, 'trusted');
  const off = status(`[hooks.state.'${key}']\nenabled = false\ntrusted_hash = "${hash}"`);
  assert.equal(off.status, 'disabled');
  assert.match(off.issues.join('\n'), /未启用/);
  const changed = status(`[hooks.state.'${key}']\nenabled = true\ntrusted_hash = "sha256:deadbeef"`);
  assert.equal(changed.status, 'modified');
  assert.match(changed.issues.join('\n'), /不一致/);
});
test('doctor：Codex 未信任报 ERROR 并失败，已信任才显示生效层级', () => {
  const jcompile = require('./compiler/jcompile');
  const manifest = require('./compiler/hooks-doctor').loadManifest();
  const hooks = {};
  for (const { event, script, targets, timeout } of manifest.hooks) {
    if (!targets.codex) continue;
    const handler = { type: 'command', command: 'node "' + path.join(__dirname, script) + '"', timeout: targets.codex.timeout ?? timeout };
    (hooks[event] ??= []).push({ hooks: [handler] });
  }
  const codexHooks = path.join(tmp, 'codex-doctor', 'hooks.json');
  const codexConfig = path.join(tmp, 'codex-doctor', 'config.toml');
  fs.mkdirSync(path.dirname(codexHooks), { recursive: true });
  fs.writeFileSync(codexHooks, JSON.stringify({ hooks }));
  fs.writeFileSync(codexConfig, '');
  const env = { JCOMPILE_CODEX_HOOKS: codexHooks, JCOMPILE_CODEX_CONFIG: codexConfig };
  const denied = cli('jcompile', ['doctor', '--targets', 'codex'], env);
  assert.equal(denied.status, 1);
  assert.match(denied.stdout, /ERROR Codex hooks\.json 已接线但未找到 \[hooks\.state\] 信任记录/);
  assert.match(denied.stdout, /Codex 生效状态：.*宿主信任 未信任.*事件实际触发 未实测/);
  const label = (e) => e.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const lines = [];
  for (const [event, groups] of Object.entries(hooks)) {
    groups.forEach((group, gi) => group.hooks.forEach((handler, hi) => {
      const key = `${path.resolve(codexHooks)}:${label(event)}:${gi}:${hi}`;
      const hash = jcompile.codexHookHash(event, group, jcompile.codexHandlerTable(event, handler));
      lines.push(`[hooks.state.'${key}']`, 'enabled = true', `trusted_hash = "${hash}"`);
    }));
  }
  fs.writeFileSync(codexConfig, lines.join('\n') + '\n');
  const trusted = cli('jcompile', ['doctor', '--targets', 'codex'], env);
  assert.equal(trusted.status, 0, trusted.stdout);
  assert.match(trusted.stdout, /Codex 生效状态：.*宿主信任 已信任.*事件实际触发 未实测/);
});
test('Stop 总入口在 DSH 与普通宿主下都执行全部 5 个模块', () => {
  const stop = require('./stop-hooks');
  const previous = process.env.JCOMPILE_HOST;
  const calls = [];
  const saved = stop.checks.map(m => m.evaluate);
  try {
    stop.checks.forEach((m, i) => { m.evaluate = () => { calls.push(i); }; });
    process.env.JCOMPILE_HOST = 'dsh';
    stop.evaluateAll({});
    assert.deepEqual(calls.splice(0), [0, 1, 2, 3, 4]);
    delete process.env.JCOMPILE_HOST;
    stop.evaluateAll({});
    assert.deepEqual(calls, [0, 1, 2, 3, 4]);
  } finally {
    stop.checks.forEach((m, i) => { m.evaluate = saved[i]; });
    if (previous === undefined) delete process.env.JCOMPILE_HOST;
    else process.env.JCOMPILE_HOST = previous;
  }
});

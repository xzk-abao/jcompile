'use strict';

/**
 * docgov 项目信任与钩子最小权限回归测试（node test-docgov-trust.js）。
 *
 * 覆盖：未信任跳过、闭包修改/新增/删除重新拒绝、最近项目根不回退、
 * 编辑路径优先、假 python 排除、环境变量脱敏、Stop 钩子、信任授权门、
 * 清单损坏 fail-closed，以及 Node 侧闭包算法与 Python CLI 写出的信任清单兼容。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const docgovOnEditPath = path.join(__dirname, 'docgov-on-edit.js');
const docHealthPath = path.join(__dirname, 'doc-health-if-present.js');
const trustGatePath = path.join(__dirname, 'check-trust-gate.js');
const docgov = require('./docgov-on-edit');
const docHealth = require('./doc-health-if-present');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docgov-trust-'));
const cleanup = [];
let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ` :: ${extra}` : ''}`);
  if (cond) pass += 1;
  else fail += 1;
}
function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
  cleanup.push(dir);
  return dir;
}
function realPython() {
  const r = spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 || !r.stdout.trim()) return null;
  const value = r.stdout.trim().split(/\r?\n/).pop();
  return value && fs.existsSync(value) ? value : null;
}
const pythonExe = realPython();
if (!pythonExe) {
  console.log('SKIP: 未找到 python，无法运行 docgov 信任测试');
  process.exit(0);
}
const candidates = [
  process.env.DOCGOV_PY,
  'D:/projects/docgov/docgov.py',
  path.resolve(__dirname, '..', 'docgov', 'docgov.py'),
].filter(Boolean);
const docgovPy = candidates.find((item) => fs.existsSync(item));
if (!docgovPy) {
  console.log('SKIP: 未找到 docgov.py（可用 DOCGOV_PY 指定）');
  process.exit(0);
}
const docgovRepo = path.dirname(docgovPy);

function addTrust(root, trustFile) {
  const code = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(docgovRepo)})`,
    'from docgov.trust import add_trusted',
    `add_trusted(${JSON.stringify(root)}, ${JSON.stringify(trustFile)})`,
  ].join('\n');
  const r = spawnSync(pythonExe, ['-c', code], { encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `add_trusted 失败：${r.stderr || r.stdout}`);
}

function writeProject(root, {
  marker,
  healthMarker,
  healthExit = 0,
  scriptBody = null,
  localHelper = true,
} = {}) {
  fs.mkdirSync(path.join(root, 'scripts', 'local'), { recursive: true });
  const hookBody = scriptBody || [
    'import pathlib, sys',
    `pathlib.Path(${JSON.stringify(marker)}).write_text("ran", encoding="utf-8")`,
    'data = sys.stdin.read()',
    'sys.exit(0)',
  ].join('\n');
  fs.writeFileSync(path.join(root, 'scripts', 'docgov_hook.py'), `${hookBody}\n`, 'utf8');
  if (healthMarker !== undefined || healthExit !== 0) {
    const healthBody = [
      'import pathlib, sys',
      `pathlib.Path(${JSON.stringify(healthMarker || marker + '.health')}).write_text("ran", encoding="utf-8")`,
      `sys.exit(${healthExit})`,
    ].join('\n');
    fs.writeFileSync(path.join(root, 'scripts', 'doc_health.py'), `${healthBody}\n`, 'utf8');
  }
  if (localHelper) {
    fs.writeFileSync(path.join(root, 'scripts', 'local', 'check.py'), 'print("ok")\n', 'utf8');
  }
  fs.writeFileSync(
    path.join(root, 'contract.yaml'),
    [
      'root_allow: []',
      'checks:',
      '  - id: contract',
      '    runtime: builtin',
      '    path: contract',
      '  - id: local',
      '    runtime: python',
      '    path: scripts/local/check.py',
      '',
    ].join('\n'),
    'utf8',
  );
  return root;
}

function runHook(script, payload, env = {}) {
  return spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
    windowsHide: true,
  });
}

function hookPayload(root, filePath) {
  return {
    tool_name: 'Write',
    cwd: root,
    tool_input: { file_path: filePath || path.join(root, 'note.md') },
  };
}

try {
  // 1. 未信任：跳过且不执行项目脚本，退出 0，有可见提示
  {
    const base = tempDir('untrusted');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    const trustFile = path.join(base, 'trusted-projects.json');
    const r = runHook(docgovOnEditPath, hookPayload(root), { DOCGOV_TRUST_FILE: trustFile });
    check('未信任项目不执行钩子且退出 0', r.status === 0 && !fs.existsSync(path.join(base, 'hook.ran')), `status=${r.status} stderr=${r.stderr.slice(0, 80)}`);
    check('未信任项目输出可见提示', /未在信任清单|未执行自动体检/.test(r.stderr), r.stderr.slice(0, 120));
  }

  // 2. 受信任：执行项目脚本
  {
    const base = tempDir('trusted');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(root, trustFile);
    const r = runHook(docgovOnEditPath, hookPayload(root), { DOCGOV_TRUST_FILE: trustFile });
    check('受信任项目执行 docgov_hook', r.status === 0 && fs.existsSync(path.join(base, 'hook.ran')), `status=${r.status} stderr=${r.stderr.slice(0, 120)}`);
  }

  // 3. 闭包修改/新增/删除都使信任失效
  {
    const base = tempDir('closure');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(root, trustFile);
    const hookFile = path.join(root, 'scripts', 'docgov_hook.py');
    const original = fs.readFileSync(hookFile, 'utf8');
    fs.writeFileSync(hookFile, `${original}\n# tampered\n`, 'utf8');
    let r = runHook(docgovOnEditPath, hookPayload(root), { DOCGOV_TRUST_FILE: trustFile });
    check('闭包内文件修改后跳过', r.status === 0 && !fs.existsSync(path.join(base, 'hook.ran')) && /修改：scripts\/docgov_hook.py/.test(r.stderr), r.stderr.slice(0, 160));
    fs.writeFileSync(hookFile, original, 'utf8');
    fs.writeFileSync(path.join(root, 'scripts', 'extra.py'), 'x = 1\n', 'utf8');
    r = runHook(docgovOnEditPath, hookPayload(root), { DOCGOV_TRUST_FILE: trustFile });
    check('闭包内新增文件后跳过', r.status === 0 && !fs.existsSync(path.join(base, 'hook.ran')) && /新增：scripts\/extra.py/.test(r.stderr), r.stderr.slice(0, 160));
    fs.unlinkSync(path.join(root, 'scripts', 'extra.py'));
    fs.unlinkSync(path.join(root, 'scripts', 'local', 'check.py'));
    r = runHook(docgovOnEditPath, hookPayload(root), { DOCGOV_TRUST_FILE: trustFile });
    check('闭包内文件删除后跳过', r.status === 0 && !fs.existsSync(path.join(base, 'hook.ran')) && /缺失：scripts\/local\/check.py/.test(r.stderr), r.stderr.slice(0, 160));
  }

  // 3b. contract 登记的外部检查目录（含同级模块）也纳入闭包
  {
    const base = tempDir('external');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    fs.mkdirSync(path.join(root, 'docs', 'tools', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'tools', 'check.py'), 'print("external")\n', 'utf8');
    fs.writeFileSync(path.join(root, 'docs', 'tools', 'lib', 'helper.py'), 'VALUE = 1\n', 'utf8');
    const contractPath = path.join(root, 'contract.yaml');
    fs.appendFileSync(
      contractPath,
      '  - id: external\n    runtime: python\n    path: docs/tools/check.py\n',
      'utf8',
    );
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(root, trustFile);
    const ok = docgov.verifyTrust(root, { trustFile });
    check(
      '外部检查目录及同级模块纳入闭包',
      ok.trusted && 'docs/tools/lib/helper.py' in ok.files,
      ok.reason || Object.keys(ok.files || {}).join(','),
    );
    fs.writeFileSync(path.join(root, 'docs', 'tools', 'lib', 'helper.py'), 'VALUE = 2\n', 'utf8');
    const bad = docgov.verifyTrust(root, { trustFile });
    check(
      '外部检查同级模块修改后信任失效',
      !bad.trusted && bad.differences.some((item) => item.includes('docs/tools/lib/helper.py')),
      bad.differences.join('; '),
    );
  }

  // 3c. 根级检查脚本（不在 scripts/ 内）两侧闭包一致
  {
    const base = tempDir('root-check');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    fs.writeFileSync(path.join(root, 'check.py'), 'print("root")\n', 'utf8');
    const contractPath = path.join(root, 'contract.yaml');
    fs.appendFileSync(
      contractPath,
      '  - id: root\n    runtime: python\n    path: check.py\n',
      'utf8',
    );
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(root, trustFile);
    const ok = docgov.verifyTrust(root, { trustFile });
    check(
      '根级 contract 检查脚本纳入 Node 闭包校验',
      ok.trusted && 'check.py' in (ok.files || {}),
      ok.reason || (ok.differences || []).join('; '),
    );
    fs.writeFileSync(path.join(root, 'check.py'), 'print("changed")\n', 'utf8');
    const bad = docgov.verifyTrust(root, { trustFile });
    check(
      '根级检查脚本修改后信任失效',
      !bad.trusted && bad.differences.some((item) => item.includes('check.py')),
      bad.differences.join('; '),
    );
  }

  // 4. 信任清单损坏 fail-closed
  {
    const base = tempDir('malformed');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    const trustFile = path.join(base, 'trusted-projects.json');
    fs.writeFileSync(trustFile, '{bad json', 'utf8');
    const r = runHook(docgovOnEditPath, hookPayload(root), { DOCGOV_TRUST_FILE: trustFile });
    check('信任清单损坏时不执行', r.status === 0 && !fs.existsSync(path.join(base, 'hook.ran')) && /无法解析/.test(r.stderr), r.stderr.slice(0, 140));
  }

  // 5. 最近项目根不回退外层；编辑路径优先于 cwd
  {
    const base = tempDir('nested');
    const outer = writeProject(path.join(base, 'outer'), { marker: path.join(base, 'outer.ran') });
    const inner = path.join(outer, 'inner');
    fs.mkdirSync(path.join(inner, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(inner, 'scripts', 'doc_health.py'), 'import sys\nsys.exit(0)\n', 'utf8');
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(outer, trustFile);
    const r = runHook(
      docgovOnEditPath,
      hookPayload(outer, path.join(inner, 'note.md')),
      { DOCGOV_TRUST_FILE: trustFile },
    );
    check('最近根缺少入口时不回退外层项目', r.status === 0 && !fs.existsSync(path.join(base, 'outer.ran')), r.stderr.slice(0, 120));

    const outer2 = writeProject(path.join(base, 'outer2'), { marker: path.join(base, 'outer2.ran') });
    const inner2 = writeProject(path.join(base, 'outer2', 'inner2'), { marker: path.join(base, 'inner2.ran') });
    addTrust(outer2, trustFile);
    addTrust(inner2, trustFile);
    const r2 = runHook(
      docgovOnEditPath,
      hookPayload(path.join(base, 'unrelated'), path.join(inner2, 'note.md')),
      { DOCGOV_TRUST_FILE: trustFile },
    );
    check(
      'PostToolUse 按编辑文件路径定位最近项目根',
      r2.status === 0 && fs.existsSync(path.join(base, 'inner2.ran')) && !fs.existsSync(path.join(base, 'outer2.ran')),
      `stderr=${r2.stderr.slice(0, 120)}`,
    );
  }

  // 6. 项目根内假 python 不被选中
  {
    const base = tempDir('fakepython');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    const fakeMarker = path.join(base, 'fake.ran');
    const fakeName = process.platform === 'win32' ? 'python.exe' : 'python3';
    const fakePath = path.join(root, fakeName);
    if (process.platform === 'win32') {
      fs.writeFileSync(fakePath, `@echo off\r\necho fake > "${fakeMarker}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(fakePath, `#!/bin/sh\necho fake > "${fakeMarker}"\n`, { encoding: 'utf8', mode: 0o755 });
    }
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(root, trustFile);
    const envPath = `${root}${path.delimiter}${path.dirname(pythonExe)}${path.delimiter}${process.env.PATH || ''}`;
    const env = { ...process.env, DOCGOV_TRUST_FILE: trustFile, PATH: envPath, PYTHON: '' };
    const r = spawnSync(process.execPath, [docgovOnEditPath], {
      input: JSON.stringify(hookPayload(root)),
      encoding: 'utf8',
      env,
      windowsHide: true,
    });
    check('排除项目根内的假 python', r.status === 0 && fs.existsSync(path.join(base, 'hook.ran')) && !fs.existsSync(fakeMarker), `status=${r.status} stderr=${r.stderr.slice(0, 120)}`);
  }

  // 7. 环境变量白名单：密钥/令牌/PYTHONPATH 不传给项目脚本
  {
    const base = tempDir('env');
    const dump = path.join(base, 'env.json');
    const marker = path.join(base, 'hook.ran');
    const scriptBody = [
      'import json, os, pathlib, sys',
      `pathlib.Path(${JSON.stringify(marker)}).write_text("ran", encoding="utf-8")`,
      `pathlib.Path(${JSON.stringify(dump)}).write_text(json.dumps(dict(os.environ)), encoding="utf-8")`,
      'sys.stdin.read()',
      'sys.exit(0)',
    ].join('\n');
    const root = writeProject(path.join(base, 'proj'), { marker, scriptBody });
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(root, trustFile);
    const r = runHook(docgovOnEditPath, hookPayload(root), {
      DOCGOV_TRUST_FILE: trustFile,
      FAKE_API_KEY: 'secret-1',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      GITHUB_TOKEN: 'ghp_secret',
      PYTHONPATH: 'C:/evil',
      PYTHONSTARTUP: path.join(base, 'startup.py'),
    });
    const dumped = fs.existsSync(dump) ? JSON.parse(fs.readFileSync(dump, 'utf8')) : {};
    const keys = Object.keys(dumped);
    const forbidden = ['FAKE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'PYTHONPATH', 'PYTHONSTARTUP', 'DOCGOV_TRUST_FILE'];
    check('受信任项目仍正常执行写环境快照', r.status === 0 && fs.existsSync(marker), `status=${r.status}`);
    check('敏感环境变量不传给项目脚本', forbidden.every((key) => !keys.includes(key)), `leaked=${forbidden.filter((k) => keys.includes(k)).join(',')}`);
    check('Python 隔离环境变量已设置', dumped.PYTHONNOUSERSITE === '1' && dumped.PYTHONDONTWRITEBYTECODE === '1' && dumped.PYTHONUTF8 === '1');
    const pathSegments = String(dumped.PATH || dumped.Path || '').split(path.delimiter);
    check('子进程 PATH 剔除项目根', !pathSegments.some((seg) => seg && docgov.isWithin(root, seg)), pathSegments.join(';'));
  }

  // 8. Stop 钩子：受信任失败阻止、未信任跳过、最近根不回退
  {
    const base = tempDir('stop');
    const okRoot = writeProject(path.join(base, 'ok'), { marker: path.join(base, 'ok.hook'), healthMarker: path.join(base, 'ok.health'), healthExit: 0 });
    const badRoot = writeProject(path.join(base, 'bad'), { marker: path.join(base, 'bad.hook'), healthMarker: path.join(base, 'bad.health'), healthExit: 2 });
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(okRoot, trustFile);
    addTrust(badRoot, trustFile);
    const trustEnv = { DOCGOV_TRUST_FILE: trustFile };
    check('受信任 Stop 体检通过返回 null', docHealth.evaluate({ cwd: okRoot }, { trustFile }) === null && fs.existsSync(path.join(base, 'ok.health')));
    const failed = docHealth.evaluate({ cwd: badRoot }, { trustFile });
    check('受信任 Stop 体检失败返回阻断理由', Boolean(failed && failed.reason && /文档体检未通过/.test(failed.reason)), failed && failed.reason.slice(0, 80));

    const untrustedRoot = writeProject(path.join(base, 'untrusted'), { marker: path.join(base, 'u.hook'), healthMarker: path.join(base, 'u.health') });
    const quiet = docHealth.evaluate({ cwd: untrustedRoot }, { trustFile });
    check('未信任 Stop 跳过且不阻止结束', quiet === null && !fs.existsSync(path.join(base, 'u.health')));

    const outer = writeProject(path.join(base, 'outer'), { marker: path.join(base, 'o.hook'), healthMarker: path.join(base, 'o.health') });
    const inner = path.join(outer, 'inner');
    fs.mkdirSync(path.join(inner, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(inner, 'scripts', 'docgov_hook.py'), 'print(1)\n', 'utf8');
    addTrust(outer, trustFile);
    const noFallback = docHealth.evaluate({ cwd: inner }, { trustFile });
    check('Stop 最近根缺少 doc_health 不回退外层', noFallback === null && !fs.existsSync(path.join(base, 'o.health')));
    void trustEnv;
  }

  // 9. 路径大小写/斜杠归一（Windows）与 CRLF 不敏感
  {
    const base = tempDir('normalize');
    const root = writeProject(path.join(base, 'proj'), { marker: path.join(base, 'hook.ran') });
    const trustFile = path.join(base, 'trusted-projects.json');
    addTrust(root, trustFile);
    const helper = path.join(root, 'scripts', 'local', 'check.py');
    fs.writeFileSync(helper, fs.readFileSync(helper, 'utf8').replace(/\n/g, '\r\n'), 'utf8');
    check('CRLF 换行变化不使信任失效', docgov.verifyTrust(root, { trustFile }).trusted);
    if (process.platform === 'win32') {
      const alt = root.replace(/\\/g, '/').toUpperCase();
      check('Windows 路径大小写/斜杠归一匹配信任记录', docgov.verifyTrust(alt, { trustFile }).trusted);
    }
  }

  // 10. 信任授权门：拦截 Agent 执行 trust add/remove，放行只读命令
  {
    const gate = require('./check-trust-gate');
    const add = gate.evaluate({ tool_name: 'Bash', tool_input: { command: 'python D:/projects/docgov/docgov.py agent-hook trust add D:/x' } });
    const remove = gate.evaluate({ tool_name: 'PowerShell', tool_input: { command: 'python docgov.py agent-hook trust remove D:/x' } });
    const checkCmd = gate.evaluate({ tool_name: 'Bash', tool_input: { command: 'python docgov.py agent-hook trust check D:/x' } });
    const listCmd = gate.evaluate({ tool_name: 'Bash', tool_input: { command: 'docgov agent-hook trust list' } });
    const other = gate.evaluate({ tool_name: 'Write', tool_input: { file_path: 'x' } });
    check('拦截 Agent 执行 trust add', Boolean(add && /信任清单授权门/.test(add.reason)));
    check('拦截 Agent 执行 trust remove', Boolean(remove && /信任清单授权门/.test(remove.reason)));
    check('放行 trust check/list 与普通命令', checkCmd === null && listCmd === null && other === null);
    const gateBase = tempDir('trust-gate');
    const gateTrust = path.join(gateBase, 'trusted-projects.json');
    const previousTrustEnv = process.env.DOCGOV_TRUST_FILE;
    process.env.DOCGOV_TRUST_FILE = gateTrust;
    try {
      const writeTrust = gate.evaluate({
        tool_name: 'Write',
        cwd: gateBase,
        tool_input: { file_path: gateTrust },
      });
      const editLock = gate.evaluate({
        tool_name: 'Edit',
        cwd: gateBase,
        tool_input: { file_path: `${gateTrust}.lock` },
      });
      const writeAudit = gate.evaluate({
        tool_name: 'Write',
        cwd: gateBase,
        tool_input: { file_path: path.join(gateBase, 'trust-audit.jsonl') },
      });
      const patchTrust = gate.evaluate({
        tool_name: 'apply_patch',
        cwd: gateBase,
        tool_input: { command: `*** Begin Patch\n*** Update File: ${gateTrust}\n@@\n-a\n+b\n*** End Patch` },
      });
      const normalWrite = gate.evaluate({
        tool_name: 'Write',
        cwd: gateBase,
        tool_input: { file_path: path.join(gateBase, 'notes', 'trusted-projects.json') },
      });
      const shellPatch = gate.evaluate({
        tool_name: 'Bash',
        cwd: gateBase,
        tool_input: { command: `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: ${gateTrust}\n@@\n-a\n+b\n*** End Patch\nEOF` },
      });
      check(
        '授权门拦截 Write/Edit/apply_patch 改写信任清单、锁与审计',
        Boolean(writeTrust && editLock && writeAudit && patchTrust && shellPatch) && normalWrite === null,
        JSON.stringify({ writeTrust: Boolean(writeTrust), editLock: Boolean(editLock), writeAudit: Boolean(writeAudit), patchTrust: Boolean(patchTrust), shellPatch: Boolean(shellPatch), normalWrite }),
      );
    } finally {
      if (previousTrustEnv === undefined) delete process.env.DOCGOV_TRUST_FILE;
      else process.env.DOCGOV_TRUST_FILE = previousTrustEnv;
    }
    const pretool = require('./pretool-shell-checks');
    const combined = pretool.evaluateAll({ tool_name: 'Bash', tool_input: { command: 'python D:/projects/docgov/docgov.py agent-hook trust add D:/x' } });
    check('pretool 合并入口已接入信任授权门', typeof combined === 'string' && /信任清单授权门/.test(combined));
    const malformed = spawnSync(process.execPath, [trustGatePath], { input: 'not json', encoding: 'utf8', windowsHide: true });
    let parsed = null;
    try { parsed = JSON.parse(malformed.stdout); } catch { /* ignore */ }
    check('信任授权门异常输入 fail-closed', malformed.status === 0 && Boolean(parsed && parsed.decision === 'block' && /fail-closed/.test(parsed.reason)), String(malformed.stdout || '').slice(0, 120));
  }

  // 11. 模块化导出可用（doc-health 复用）
  check('docgov-on-edit 导出共享函数', ['findProjectRoot', 'verifyTrust', 'resolvePython', 'buildChildEnv', 'closureState'].every((name) => typeof docgov[name] === 'function'));
} finally {
  for (const dir of cleanup) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
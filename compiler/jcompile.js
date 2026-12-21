#!/usr/bin/env node
'use strict';

/**
 * jcompile — 制度编译器（P0）
 *
 * 把“AI 犯过的错”变成可执行、可验证、可退役的制度：
 *   registry.json  台账：每条制度的触发条件、载体、挂点、豁免、证据
 *   fixtures/      反例与正例：制度可被证伪的机械实现
 *   test           回归：spawn 真实 hook，比对 deny/allow/inject
 *   doctor         对账：registry ↔ hook 文件 ↔ Claude/Codex/DSH hook 接线 ↔ junction
 *   ledger         台账的 Markdown 视图（由 registry 生成，不手工维护）
 *
 * 设计约束：
 *   - 只读 settings.json，绝不写入；接线补丁交给用户确认。
 *   - hook 一律在临时目录副本里跑，隔离 token/日志等运行时状态。
 *   - 任何制度没有反例 fixture，doctor 判失败——没测过误报等于没验收。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const REGISTRY_PATH = process.env.JCOMPILE_REGISTRY
  ? path.resolve(process.env.JCOMPILE_REGISTRY)
  : path.join(ROOT, 'registry.json');
// 运行平台分文件：Windows 沿用旧文件名，Linux 等另存，防止跨平台 test 互相覆盖证据。
const TEST_PLATFORM_TAG = process.platform === 'win32' ? '' : `.${process.platform}`;
const LAST_TEST_PATH = process.env.JCOMPILE_LAST_TEST
  ? path.resolve(process.env.JCOMPILE_LAST_TEST)
  : path.join(ROOT, `.jcompile-last-test${TEST_PLATFORM_TAG}.json`);
const LAST_TEST_SINGLE_PATH = process.env.JCOMPILE_LAST_TEST_SINGLE
  ? path.resolve(process.env.JCOMPILE_LAST_TEST_SINGLE)
  : path.join(ROOT, `.jcompile-last-test-single${TEST_PLATFORM_TAG}.json`);
const PENDING_PATH = process.env.JCOMPILE_PENDING
  ? path.resolve(process.env.JCOMPILE_PENDING)
  : path.join(ROOT, 'pending-mistakes.jsonl');
const HOME = os.homedir();
const GLOBAL_SETTINGS = process.env.JCOMPILE_SETTINGS
  ? path.resolve(process.env.JCOMPILE_SETTINGS)
  : path.join(HOME, '.claude', 'settings.json');
const CODEX_HOOKS = process.env.JCOMPILE_CODEX_HOOKS
  ? path.resolve(process.env.JCOMPILE_CODEX_HOOKS)
  : path.join(HOME, '.codex', 'hooks.json');
const CODEX_CONFIG = process.env.JCOMPILE_CODEX_CONFIG
  ? path.resolve(process.env.JCOMPILE_CODEX_CONFIG)
  : path.join(HOME, '.codex', 'config.toml');
const HOOKS_LINK = path.join(HOME, '.claude', 'hooks');
const DEFAULT_HOOKS_REPO = path.resolve(__dirname, '..');
const STALE_CHALLENGE_DAYS = 14;
const STALE_DRAFT_DAYS = 7;
const STALE_DORMANT_DAYS = 30;
const STALE_TEST_DAYS = 30;
const STALE_PENDING_DAYS = 7;
const { STATE_DIR } = require('../lib/state-dir');
const { redact } = require('../lib/redact');
const { sessionArgOf } = require('../lib/session');
const BLOCK_EVENTS_PATH = path.join(STATE_DIR, 'block-events.jsonl');
const FP_LABELS_PATH = process.env.JCOMPILE_FP_LABELS
  ? path.resolve(process.env.JCOMPILE_FP_LABELS)
  : path.join(STATE_DIR, 'fp-labels.jsonl');
const FP_SUSPECTED_PATH = process.env.JCOMPILE_FP_SUSPECTED
  ? path.resolve(process.env.JCOMPILE_FP_SUSPECTED)
  : path.join(STATE_DIR, 'fp-suspected.jsonl');
const FP_CORRECT_PATH = process.env.JCOMPILE_FP_CORRECT
  ? path.resolve(process.env.JCOMPILE_FP_CORRECT)
  : path.join(STATE_DIR, 'fp-correct.jsonl');
const RECEIPTS_PATH = path.join(STATE_DIR, 'mistake-receipts.jsonl');
const FP_WARN_RATE = 0.3;

const { SCHEMA_ENUMS, SCHEMA_NOTE, GROUPS, checkRegistryNote, checkGroups } = require('./registry-schema.js');

function repoRoot() {
  return process.env.JCOMPILE_REPO ? path.resolve(process.env.JCOMPILE_REPO) : DEFAULT_HOOKS_REPO;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// 首次读入的原文，写回前用来判断是否被其他会话改过
let REG_RAW = null;

function loadRegistry() {
  REG_RAW = fs.readFileSync(REGISTRY_PATH, 'utf8');
  const reg = JSON.parse(REG_RAW);
  if (!Array.isArray(reg.institutions)) throw new Error('registry.json 缺少 institutions 数组');
  return reg;
}

// 两个会话同时改台账时，后写的会覆盖先写的：写前比对原文，变了就放弃
function saveRegistry(reg) {
  let nowRaw = null;
  try {
    nowRaw = fs.readFileSync(REGISTRY_PATH, 'utf8');
  } catch { /* 文件被删，按首次读入处理 */ }
  if (REG_RAW !== null && nowRaw !== null && nowRaw !== REG_RAW) {
    throw new Error('台账在本次操作期间被其他会话修改，已放弃写入；请重跑命令（会基于最新内容重新计算）');
  }
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(reg, null, 2) + '\n', 'utf8');
  REG_RAW = fs.readFileSync(REGISTRY_PATH, 'utf8');
}

function findInstitution(reg, id) {
  const hit = reg.institutions.find(
    (i) => String(i.id).toLowerCase() === String(id).toLowerCase() || String(i.name).includes(id),
  );
  if (!hit) throw new Error(`找不到制度：${id}`);
  return hit;
}

function resolveHook(hooksRepo, hook) {
  return path.isAbsolute(hook) ? hook : path.join(hooksRepo, hook);
}

// 制度台账字段约束：类型/枚举不合规是错误，说明文字为空只提示
function schemaCheck(inst) {
  const errors = [];
  const warns = [];
  const id = inst.id || '(缺 id)';
  if (typeof inst.id !== 'string' || !/^INS-\d{4}$/.test(inst.id)) errors.push(`${id}: id 需为 INS-xxxx`);
  if (typeof inst.name !== 'string' || !inst.name.trim()) errors.push(`${id}: 缺 name`);
  for (const key of ['scope', 'class', 'carrier', 'severity', 'status']) {
    const v = inst[key];
    if (typeof v !== 'string' || !v) { errors.push(`${id}: 缺 ${key}`); continue; }
    if (!SCHEMA_ENUMS[key].includes(v)) errors.push(`${id}: ${key}=${v} 不在枚举 ${SCHEMA_ENUMS[key].join('/')}`);
  }
  if (inst.agents !== undefined && inst.agents !== null) {
    if (!Array.isArray(inst.agents) || !inst.agents.length) {
      errors.push(`${id}: agents 需为非空数组`);
    } else {
      for (const a of inst.agents) {
        if (!SCHEMA_ENUMS.agents.includes(a)) errors.push(`${id}: agents 含未知值 ${a}`);
      }
    }
  }
  if (inst.wire !== undefined && !Array.isArray(inst.wire)) errors.push(`${id}: wire 需为数组`);
  for (const w of Array.isArray(inst.wire) ? inst.wire : []) {
    if (!w || typeof w !== 'object') { errors.push(`${id}: wire 项需为对象`); continue; }
    if (!SCHEMA_ENUMS.events.includes(w.event)) errors.push(`${id}: wire.event=${w.event} 不是已知事件`);
    if (typeof w.script !== 'string' || !w.script.trim()) errors.push(`${id}: wire.script 缺失`);
    if (w.matcher !== undefined && typeof w.matcher !== 'string') errors.push(`${id}: wire.matcher 需为字符串`);
    if (w.codex_matcher !== undefined && typeof w.codex_matcher !== 'string') errors.push(`${id}: wire.codex_matcher 需为字符串`);
  }
  for (const key of ['trigger', 'action']) {
    if (inst[key] !== undefined && typeof inst[key] !== 'string') errors.push(`${id}: ${key} 需为字符串`);
  }
  if (inst.class !== 'truth') {
    if (!String(inst.trigger || '').trim()) warns.push(`${id}: trigger 为空，未写清何时触发`);
    if (!String(inst.action || '').trim()) warns.push(`${id}: action 为空，未写清要求动作`);
  }
  return { errors, warns };
}

function sha1(data) {
  return crypto.createHash('sha1').update(data).digest('hex');
}

function hashFile(p) {
  try { return sha1(fs.readFileSync(p)); } catch { return 'missing'; }
}

function listFiles(dir) {
  let out = [];
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory()) out = out.concat(listFiles(p).map((x) => path.join(name, x)));
      else if (st.isFile()) out.push(name);
    }
  } catch { /* 目录不存在按空处理 */ }
  return out;
}

function hashDir(dir) {
  const h = crypto.createHash('sha1');
  for (const rel of listFiles(dir)) {
    h.update(rel.replace(/\\/g, '/'));
    h.update('\0');
    h.update(hashFile(path.join(dir, rel)));
    h.update('\n');
  }
  return h.digest('hex');
}

function hooksRepoHash(hooksRepo) {
  const h = crypto.createHash('sha1');
  let names = [];
  try { names = fs.readdirSync(hooksRepo).filter((n) => /\.js$/i.test(n)).sort(); } catch { /* ignore */ }
  for (const n of names) h.update(n + ':' + hashFile(path.join(hooksRepo, n)) + '\n');
  h.update('lib:' + hashDir(path.join(hooksRepo, 'lib')));
  return h.digest('hex');
}

// 状态与历史不算测试内容：转正/改状态不应让刚跑过的测试失效
function stableInst(inst) {
  const copy = Object.assign({}, inst);
  delete copy.status;
  delete copy.history;
  return JSON.stringify(copy);
}

function wireScriptPath(inst, w, hooksRepo) {
  const p = resolveHook(hooksRepo, w.script);
  if (fs.existsSync(p)) return p;
  if (inst.external && fs.existsSync(inst.external)) return inst.external;
  return p;
}

function fixturePath(inst) {
  if (!inst || !inst.fixtures) return '';
  return path.isAbsolute(inst.fixtures) ? inst.fixtures : path.join(ROOT, inst.fixtures);
}

function instFingerprint(inst, hooksRepo) {
  const h = crypto.createHash('sha1');
  h.update(stableInst(inst));
  if (inst.fixtures) {
    const fxPath = fixturePath(inst);
    h.update('\0fixture:' + hashFile(fxPath));
    try {
      const fx = readJson(fxPath);
      for (const hk of (Array.isArray(fx.hooks) ? fx.hooks : [])) {
        h.update('\0fxhook:' + hk + ':' + hashFile(resolveHook(hooksRepo, hk)));
      }
    } catch { /* fixture 缺失或损坏由 doctor/test 另行报错 */ }
  }
  for (const w of inst.wire || []) {
    h.update('\0wire:' + w.event + ':' + w.script + ':' + hashFile(wireScriptPath(inst, w, hooksRepo)));
  }
  h.update('\0lib:' + hashDir(path.join(hooksRepo, 'lib')));
  return h.digest('hex');
}

function globalFingerprint(hooksRepo) {
  const h = crypto.createHash('sha1');
  let reg = {};
  try { reg = JSON.parse(REG_RAW || '{}'); } catch { /* 台账损坏由 doctor/test 另行报错 */ }
  h.update(JSON.stringify((reg.institutions || []).map(stableInst)));
  h.update('\0fixtures:' + hashDir(path.join(ROOT, 'fixtures')));
  h.update('\0hooks:' + hooksRepoHash(hooksRepo));
  return h.digest('hex');
}

function readJsonSafe(p) {
  try { return readJson(p); } catch { return null; }
}

// 测试记录的平台校验：新记录写 runtime.platform；旧记录无该字段只认 Windows 的旧文件。
// Windows 记录是正式回归基线，WSL/DSH 的 Linux node 没有本平台记录时允许复用它（不覆盖、各存各的）。
function recordMatchesPlatform(rec, platform = process.platform) {
  if (!rec) return false;
  if (rec.runtime && rec.runtime.platform) {
    return rec.runtime.platform === platform || rec.runtime.platform === 'win32';
  }
  return platform === 'win32';
}

// 转正门禁只认与当前内容指纹一致、平台可接受（本平台或 win32 基线）、且全部通过的测试记录
function passingTestFor(inst, hooksRepo) {
  const fp = instFingerprint(inst, hooksRepo);
  const recordFiles = [[LAST_TEST_SINGLE_PATH, '单项'], [LAST_TEST_PATH, '全量']];
  if (process.platform !== 'win32') {
    recordFiles.push(
      [path.join(ROOT, '.jcompile-last-test-single.json'), '单项(win32)'],
      [path.join(ROOT, '.jcompile-last-test.json'), '全量(win32)'],
    );
  }
  for (const [file, label] of recordFiles) {
    const rec = readJsonSafe(file);
    if (!rec || !rec.byId || rec.fail > 0) continue;
    if (!recordMatchesPlatform(rec)) continue;
    const row = rec.byId[inst.id];
    if (!row || !row.total || row.pass !== row.total) continue;
    if (row.fingerprint === fp) return { where: label, ts: rec.ts };
  }
  return null;
}

// source 约定：可带 #锚点的文件路径（~ 开头按主目录展开，相对路径按台账目录解析）；
// 纯文字标签返回 null——那等于追溯不到出处，规则类条目不该这么写
function resolveSourcePath(source) {
  const raw = String(source || '').split('#')[0].trim();
  if (!raw || !/[\\/]/.test(raw)) return null;
  const p = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
}

function trunc(s, n = 180) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// ---------- 执行与断言 ----------

function makeSandbox() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jcompile-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp 清理失败不影响结果 */ }
}

const HOOK_DEPENDENCIES = {
  'doc-health-if-present.js': ['docgov-on-edit.js'],
  'pretool-shell-checks.js': [
    'check-commit-gate.js',
    'check-powershell-inline.js',
    'check-staged-secrets.js',
    'check-trust-gate.js',
  ],
};

function copyHooks(fixture, hooksRepo, dir) {
  const list = Array.isArray(fixture.hooks) ? fixture.hooks : [];
  if (!list.length) throw new Error('fixture 缺少 hooks 数组');
  const copied = new Set();
  const pending = list.map((h) => path.basename(h));
  while (pending.length) {
    const name = pending.shift();
    if (copied.has(name)) continue;
    const match = list.find((h) => path.basename(h) === name);
    const src = match
      ? resolveHook(hooksRepo, match)
      : path.join(hooksRepo, name);
    if (!fs.existsSync(src)) throw new Error(`hook 不存在：${src}`);
    fs.copyFileSync(src, path.join(dir, name));
    copied.add(name);
    for (const dep of HOOK_DEPENDENCIES[name] || []) {
      if (!copied.has(dep)) pending.push(dep);
    }
  }
  // hook 共用的 lib/（拦截事件日志）一起进沙箱，否则 require 找不到模块
  const libSrc = path.join(hooksRepo, 'lib');
  if (fs.existsSync(libSrc)) fs.cpSync(libSrc, path.join(dir, 'lib'), { recursive: true });
}

function writeFiles(dir, files) {
  const base = path.resolve(dir);
  for (const [name, content] of Object.entries(files || {})) {
    const p = path.resolve(base, name);
    const rel = path.relative(base, p);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error(`fixture 文件路径逃出沙箱：${name}`);
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, String(content), 'utf8');
  }
}

function subst(value, dir) {
  if (typeof value === 'string') return value.split('${TMPDIR}').join(dir);
  if (Array.isArray(value)) return value.map((v) => subst(v, dir));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = subst(v, dir);
    return out;
  }
  return value;
}

function preparePayload(step, dir) {
  // hook 默认在仓库目录外运行；cwd 让 git 类 hook 知道该查哪个仓库
  let payload = Object.assign({ cwd: dir }, subst(step.payload || {}, dir));
  if (Array.isArray(step.transcript)) {
    const tp = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(tp, step.transcript.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    payload = Object.assign({}, payload, { transcript_path: tp });
  }
  return payload;
}

// 需要 git 场景的 fixture：{ git: { add: ["a.md"], commit: "msg" } }
function setupGit(dir, spec) {
  if (!spec) return;
  const g = (args) => spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  g(['init', '-q']);
  g(['config', 'user.email', 'fixture@example.com']);
  g(['config', 'user.name', 'fixture']);
  for (const f of spec.add || []) g(['add', '--', f]);
  if (spec.commit) g(['commit', '-q', '-m', String(spec.commit)]);
}

// 沙箱子进程不继承宿主凭据类环境变量；fixture 显式声明的 env 在之后覆盖
function childBaseEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function trustSandbox(dir) {
  const docgov = require(path.join(dir, 'docgov-on-edit.js'));
  const state = docgov.closureState(dir);
  if (state.errors.length) throw new Error(`fixture 沙箱闭包无效：${state.errors.join('; ')}`);
  const store = {
    schema_version: 1,
    projects: {
      [docgov.rootKey(dir)]: {
        root: docgov.canonicalPath(dir).replace(/\\/g, '/'),
        approved_at: 'fixture',
        docgov_version: 'fixture',
        closure: { scan_dirs: state.scanDirs, files: state.files },
      },
    },
  };
  const file = path.join(dir, 'trusted-projects.json');
  fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
  return file;
}

function runHook(dir, hookName, payload, env, timeout) {
  const script = path.join(dir, path.basename(hookName));
  const r = spawnSync(process.execPath, [script], {
    cwd: dir,
    input: JSON.stringify(payload || {}),
    encoding: 'utf8',
    timeout: timeout || 10000,
    windowsHide: true,
    // 合并入口也会尝试撤销旧授权，绝不能读写宿主 token 或继承宿主状态目录。
    env: Object.assign(childBaseEnv(), {
      AGENT_GUARD_DIRECT_DELETE_FILE: path.join(dir, 'direct-delete.allowed.json'),
      TASK_USAGE_STATE: '', JCOMPILE_STATE_DIR: '',
    }, env || {}),
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error, signal: r.signal };
}

function parseOutput(stdout) {
  const t = String(stdout || '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

function outcome(r) {
  const out = parseOutput(r.stdout);
  const hso = (out && out.hookSpecificOutput) || {};
  const perm = String(hso.permissionDecision || '');
  const dec = String((out && out.decision) || '');
  const context = typeof hso.additionalContext === 'string' && hso.additionalContext.trim().length > 0;
  return {
    out,
    perm,
    dec,
    context,
    status: r.status,
    signal: r.signal || '',
    error: r.error || null,
    stdout: r.stdout,
    stderr: r.stderr,
  };
}

function decisionOf(o) {
  if (o.perm === 'deny') return 'deny';
  if (o.perm === 'ask') return 'ask';
  if (o.dec === 'block') return 'block';
  return 'allow';
}

// 业务断言前先确认子进程正常跑完：异常退出/超时/非 JSON 输出不能当成 allow 通过
function protocolErrors(exp, o) {
  const errs = [];
  if (o.error) errs.push(`进程执行失败：${o.error.message || o.error}`);
  if (o.status === null || o.status === undefined) errs.push('进程没有退出码（未正常启动或被杀）');
  if (exp.exitCode === undefined) {
    if (o.status !== 0) errs.push(`期望正常退出 exit=0，实际 exit=${o.status}`);
  } else if (o.status !== exp.exitCode) {
    errs.push(`期望 exit=${exp.exitCode}，实际 ${o.status}`);
  }
  const stdout = String(o.stdout || '').trim();
  if (stdout && !o.out) errs.push('stdout 不是合法 JSON');
  const needsOutput =
    (exp.decision && exp.decision !== 'allow') ||
    exp.context === 'present' ||
    Boolean(exp.contextContains);
  if (needsOutput && !o.out) errs.push('期望有合法 JSON 输出，实际没有');
  return errs;
}

function checkExpect(exp, o) {
  const errs = protocolErrors(exp, o);
  if (exp.decision) {
    const actual = decisionOf(o);
    if (actual !== exp.decision) {
      errs.push(`期望 ${exp.decision}，实际 ${actual}（permissionDecision=${o.perm || '-'}，decision=${o.dec || '-'}）`);
    }
  }
  if (exp.context) {
    const actual = o.context ? 'present' : 'absent';
    if (actual !== exp.context) errs.push(`期望 context=${exp.context}，实际 ${actual}`);
  }
  if (exp.contextContains) {
    const text = (o.out && o.out.hookSpecificOutput && o.out.hookSpecificOutput.additionalContext) || '';
    if (!text.includes(exp.contextContains)) errs.push(`context 不含「${exp.contextContains}」`);
  }
  if (exp.stderrContains && !o.stderr.includes(exp.stderrContains)) {
    errs.push(`stderr 不含「${exp.stderrContains}」`);
  }
  return errs;
}

function runCase(fixture, c, hooksRepo) {
  const dir = makeSandbox();
  try {
    copyHooks(fixture, hooksRepo, dir);
    writeFiles(dir, Object.assign({}, fixture.files || {}, c.files || {}));
    setupGit(dir, Object.assign({}, fixture.git || {}, c.git || {}));
    const payload = preparePayload(c, dir);
    const env = subst(Object.assign({}, fixture.env || {}, c.env || {}), dir);
    if (fixture.trust || c.trust) env.DOCGOV_TRUST_FILE = trustSandbox(dir);
    const o = outcome(runHook(dir, c.hook, payload, env, c.timeout));
    const errs = checkExpect(c.expect || {}, o);
    return { ok: errs.length === 0, errs, outcome: o };
  } finally {
    cleanup(dir);
  }
}

function runScenario(fixture, sc, hooksRepo) {
  const dir = makeSandbox();
  const results = [];
  try {
    copyHooks(fixture, hooksRepo, dir);
    writeFiles(dir, Object.assign({}, fixture.files || {}, sc.files || {}));
    setupGit(dir, Object.assign({}, fixture.git || {}, sc.git || {}));
    const steps = Array.isArray(sc.steps) ? sc.steps : [];
    if (!steps.length) {
      results.push({ name: sc.name || '(scenario)', ok: false, errs: ['scenario 没有 steps'], outcome: { stdout: '', stderr: '' } });
      return results;
    }
    const trustFile = (fixture.trust || sc.trust) ? trustSandbox(dir) : null;
    for (const step of steps) {
      const payload = preparePayload(step, dir);
      const env = subst(Object.assign({}, fixture.env || {}, sc.env || {}, step.env || {}), dir);
      if (trustFile) env.DOCGOV_TRUST_FILE = trustFile;
      const o = outcome(runHook(dir, step.hook, payload, env, step.timeout));
      // 没写 expect 的 setup step 也要过协议检查，否则崩溃/超时/非 JSON 会被静默当成成功
      const errs = checkExpect(step.expect || {}, o);
      results.push({ name: step.name || step.hook, ok: errs.length === 0, errs, outcome: o });
      if (errs.length) break; // 后续步骤依赖前序状态，失败即停
    }
    return results;
  } finally {
    cleanup(dir);
  }
}

// ---------- test ----------

function cmdTest(args) {
  const reg = loadRegistry();
  const hooksRepo = repoRoot();
  const single = args.length ? findInstitution(reg, args[0]) : null;
  const targets = single
    ? [single]
    : reg.institutions.filter((i) => (i.status === 'active' || i.status === 'challenged') && i.fixtures);

  let total = 0;
  let pass = 0;
  let fail = 0;
  const byId = {};

  for (const inst of targets) {
    if (!inst.fixtures) {
      console.log(`SKIP ${inst.id} ${inst.name}（无 fixtures）`);
      continue;
    }
    const fxPath = fixturePath(inst);
    if (!fs.existsSync(fxPath)) {
      console.log(`FAIL ${inst.id} fixtures 不存在：${inst.fixtures}`);
      total += 1;
      fail += 1;
      continue;
    }
    const fx = readJson(fxPath);
    console.log(`\n== ${inst.id} ${inst.name} ==`);
    let ip = 0;
    let it = 0;

    for (const c of fx.cases || []) {
      const r = runCase(fx, c, hooksRepo);
      it += 1;
      total += 1;
      if (r.ok) {
        ip += 1;
        pass += 1;
        console.log(`  PASS ${c.name}`);
      } else {
        fail += 1;
        console.log(`  FAIL ${c.name}`);
        for (const e of r.errs) console.log(`       ${e}`);
        if (r.outcome.stdout || r.outcome.stderr) {
          console.log(`       out=${trunc(r.outcome.stdout)} err=${trunc(r.outcome.stderr)}`);
        }
      }
    }

    for (const sc of fx.scenarios || []) {
      const rs = runScenario(fx, sc, hooksRepo);
      const ok = rs.every((x) => x.ok);
      it += 1;
      total += 1;
      if (ok) {
        ip += 1;
        pass += 1;
        console.log(`  PASS ${sc.name}`);
      } else {
        fail += 1;
        console.log(`  FAIL ${sc.name}`);
        for (const x of rs) {
          if (x.ok) continue;
          console.log(`       step: ${x.name}`);
          for (const e of x.errs) console.log(`         ${e}`);
          console.log(`         out=${trunc(x.outcome.stdout)} err=${trunc(x.outcome.stderr)}`);
        }
      }
    }

    byId[inst.id] = { pass: ip, total: it, fingerprint: instFingerprint(inst, hooksRepo) };
    console.log(`  -> ${ip}/${it}`);
  }

  console.log(`\n合计：${pass}/${total} 通过，${fail} 失败`);
  try {
    const record = {
      ts: new Date().toISOString(), pass, fail, total, byId,
      runtime: { platform: process.platform, node: process.version, execPath: process.execPath },
    };
    if (single) {
      // 单项结果单独落盘，不覆盖全量回归记录
      record.mode = 'single';
      record.targets = [single.id];
      record.fingerprint = instFingerprint(single, hooksRepo);
      fs.writeFileSync(LAST_TEST_SINGLE_PATH, JSON.stringify(record, null, 2), 'utf8');
    } else {
      record.mode = 'full';
      record.targets = targets.map((i) => i.id);
      record.fingerprint = globalFingerprint(hooksRepo);
      fs.writeFileSync(LAST_TEST_PATH, JSON.stringify(record, null, 2), 'utf8');
    }
  } catch { /* 结果落盘失败不影响退出码 */ }
  process.exitCode = fail === 0 ? 0 : 1;
}

// ---------- doctor ----------

function countFixtureSignals(fx) {
  const exps = [];
  for (const c of fx.cases || []) if (c.expect) exps.push(c.expect);
  for (const sc of fx.scenarios || []) {
    for (const st of sc.steps || []) if (st.expect) exps.push(st.expect);
  }
  let pos = 0;
  let neg = 0;
  for (const e of exps) {
    if (e.decision === 'deny' || e.decision === 'ask' || e.decision === 'block') pos += 1;
    else if (e.decision === 'allow') neg += 1;
    else if (e.context === 'present' || e.contextContains) pos += 1;
    else if (e.context === 'absent') neg += 1;
    else if (e.exitCode !== undefined && e.exitCode !== 0) pos += 1;
    else if (e.exitCode === 0) neg += 1;
  }
  return { pos, neg };
}

function samePath(a, b) {
  try {
    return fs.realpathSync(a).toLowerCase() === fs.realpathSync(b).toLowerCase();
  } catch {
    return path.resolve(String(a).replace(/\\/g, '/')).toLowerCase()
      === path.resolve(String(b).replace(/\\/g, '/')).toLowerCase();
  }
}

// 只认解析到同一真实文件的接线：同名脚本放在别处不算已接线
function settingsHas(settings, event, scriptPath, matcher, codex = false) {
  const { effectiveCommand, localPath } = require('./hooks-doctor');
  const groups = (((settings || {}).hooks || {})[event]) || [];
  return groups.some((g) => {
    if (matcher !== undefined && matcher !== null && String(g.matcher || '') !== String(matcher)) return false;
    return g.hooks.some((h) => {
      if (h.type !== 'command' || h.async === true) return false;
      const cmd = effectiveCommand(h, codex && process.platform === 'win32');
      const match = /^node\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s|$)/.exec(String(cmd || '').trim());
      return !!match && samePath(localPath(match[1] || match[2] || match[3]), scriptPath);
    });
  });
}

// Codex 的信任哈希算法：hook_hash 把规范化后的 {event_name, matcher?, hooks:[handler]}
// 序列化成 TOML（None 字段省略）再 sort_all_objects + 紧凑 JSON + sha256（codex-rs/config/src/fingerprint.rs）
const CODEX_EVENT_LABELS = {
  PreModelRequest: 'pre_model_request',
  PostModelRequest: 'post_model_request',
  PreToolUse: 'pre_tool_use',
  PermissionRequest: 'permission_request',
  PostToolUse: 'post_tool_use',
  PreCompact: 'pre_compact',
  PostCompact: 'post_compact',
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Stop: 'stop',
  Interrupt: 'interrupt',
};
const CODEX_MATCHER_EVENTS = new Set([
  'PreToolUse', 'PermissionRequest', 'PostToolUse', 'SessionStart', 'SessionEnd',
  'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact',
]);
const CODEX_CONTEXT_EVENTS = new Set([
  'PreToolUse', 'PostToolUse', 'SessionStart', 'UserPromptSubmit', 'SubagentStart',
]);
const CODEX_DEFAULT_CONTEXT_LIMIT = 2500;
const CODEX_MAX_MCP_CONTEXT_LIMIT = 10000;

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}

// 对应 discovery.rs 的 normalize_command_hook / append_matcher_groups 规范化结果
function codexHandlerTable(eventName, raw) {
  const h = raw || {};
  const isEdge = eventName === 'SessionEnd' || eventName === 'Interrupt';
  let timeout = h.timeout !== undefined && h.timeout !== null ? Number(h.timeout) : (isEdge ? 1 : 600);
  if (isEdge) timeout = Math.min(3, Math.max(1, timeout));
  else timeout = Math.max(1, timeout);
  let acl = h.additionalContextLimit !== undefined ? h.additionalContextLimit : h.additional_context_limit;
  if (acl === null) acl = undefined;
  if (h.type === 'command') {
    let command = h.command !== undefined && h.command !== null ? String(h.command) : '';
    if (process.platform === 'win32') {
      const cw = h.commandWindows !== undefined ? h.commandWindows : h.command_windows;
      if (cw !== undefined && cw !== null) command = String(cw);
    }
    const out = { type: 'command', command, timeout, async: h.async === true };
    if (h.statusMessage !== undefined && h.statusMessage !== null) out.statusMessage = h.statusMessage;
    if (h.onFailure !== undefined && h.onFailure !== null) out.onFailure = h.onFailure;
    if (h.includeWorkspaceRoots === true) out.includeWorkspaceRoots = true;
    if (acl !== undefined) {
      if (CODEX_CONTEXT_EVENTS.has(eventName) && acl !== CODEX_DEFAULT_CONTEXT_LIMIT) out.additionalContextLimit = acl;
    }
    return out;
  }
  if (h.type === 'mcp_tool') {
    const out = {
      type: 'mcp_tool',
      server: h.server !== undefined && h.server !== null ? String(h.server) : '',
      tool: h.tool !== undefined && h.tool !== null ? String(h.tool) : '',
      input: h.input && typeof h.input === 'object' ? h.input : {},
      timeout,
    };
    if (h.statusMessage !== undefined && h.statusMessage !== null) out.statusMessage = h.statusMessage;
    if (h.onFailure !== undefined && h.onFailure !== null) out.onFailure = h.onFailure;
    if (h.includeWorkspaceRoots === true) out.includeWorkspaceRoots = true;
    if (acl !== undefined && CODEX_CONTEXT_EVENTS.has(eventName)) {
      if (!(acl >= 1 && acl <= CODEX_MAX_MCP_CONTEXT_LIMIT)) acl = CODEX_MAX_MCP_CONTEXT_LIMIT;
      if (acl !== CODEX_DEFAULT_CONTEXT_LIMIT) out.additionalContextLimit = acl;
    }
    return out;
  }
  return null;
}

function codexHookHash(eventName, group, handlerTable) {
  const ident = { event_name: CODEX_EVENT_LABELS[eventName] };
  if (CODEX_MATCHER_EVENTS.has(eventName) && group && group.matcher !== undefined && group.matcher !== null) {
    ident.matcher = group.matcher;
  }
  ident.hooks = [handlerTable];
  const json = JSON.stringify(sortDeep(ident));
  return 'sha256:' + crypto.createHash('sha256').update(json).digest('hex');
}

function parseCodexHookStates(txt) {
  const states = new Map();
  let cur = null;
  for (const raw of String(txt || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^\[hooks\.state\.(.+)\]\s*(?:#.*)?$/.exec(line);
    if (m) {
      let key = m[1].trim();
      if ((key.startsWith("'") && key.endsWith("'")) || (key.startsWith('"') && key.endsWith('"'))) {
        const inner = key.slice(1, -1);
        key = key[0] === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner;
      }
      cur = { key, enabled: undefined, trusted_hash: undefined };
      states.set(key, cur);
      continue;
    }
    if (line.startsWith('[')) { cur = null; continue; }
    if (!cur) continue;
    const e = /^enabled\s*=\s*(true|false)\b/.exec(line);
    if (e) { cur.enabled = e[1] === 'true'; continue; }
    const h = /^trusted_hash\s*=\s*"([^"]*)"/.exec(line);
    if (h) cur.trusted_hash = h[1];
  }
  return states;
}

// 返回信任分级与问题清单：配置成功不等于宿主会执行，未信任/禁用/hash 变动都不得报生效
function codexTrustStatus(hooksDoc, options = {}) {
  const issues = [];
  const hooksFile = options.hooksFile || CODEX_HOOKS;
  let txt = options.configText;
  if (txt === undefined) {
    try { txt = fs.readFileSync(options.configFile || CODEX_CONFIG, 'utf8'); } catch { /* 无配置按未信任处理 */ txt = ''; }
  }
  const hooks = (hooksDoc && hooksDoc.hooks) || {};
  const hasHooks = Object.values(hooks).some((groups) => Array.isArray(groups) && groups.length);
  if (!hasHooks) return { status: 'not-wired', issues };
  if (!/^\[hooks\.state/m.test(txt)) {
    issues.push('Codex hooks.json 已接线但未找到 [hooks.state] 信任记录，未信任的钩子不会执行');
    return { status: 'untrusted', issues };
  }
  const states = parseCodexHookStates(txt);
  const base = path.resolve(hooksFile);
  const missing = [];
  const modified = [];
  const untrusted = [];
  let off = 0;
  for (const [eventName, groups] of Object.entries(hooks)) {
    const label = CODEX_EVENT_LABELS[eventName];
    if (!label || !Array.isArray(groups)) continue;
    groups.forEach((group, gi) => {
      const handlers = Array.isArray(group && group.hooks) ? group.hooks : [];
      handlers.forEach((handler, hi) => {
        if (handler && handler.type === 'mcp_tool' && eventName === 'SessionEnd') return;
        const table = codexHandlerTable(eventName, handler);
        if (!table) return;
        const key = `${base}:${label}:${gi}:${hi}`;
        const state = states.get(key);
        if (!state) { missing.push(key); return; }
        if (state.enabled === false) { off += 1; return; }
        if (!state.trusted_hash) { untrusted.push(key); return; }
        if (state.trusted_hash !== codexHookHash(eventName, group, table)) modified.push(key);
      });
    });
  }
  const sample = (list) => (list.length ? `（如 ${list[0]}）` : '');
  if (missing.length) issues.push(`Codex config.toml 有 ${missing.length} 个钩子无 hooks.state 信任记录，未信任的钩子不会执行${sample(missing)}`);
  if (untrusted.length) issues.push(`Codex config.toml 有 ${untrusted.length} 个钩子缺 trusted_hash，未信任的钩子不会执行${sample(untrusted)}`);
  if (modified.length) issues.push(`Codex config.toml 有 ${modified.length} 个钩子的 trusted_hash 与当前 hooks.json 不一致（已修改未重新信任，不会执行）${sample(modified)}`);
  if (off) issues.push(`Codex config.toml 有 ${off} 个 hooks.state 未启用（enabled=false），相关钩子不会执行`);
  const status = off ? 'disabled' : modified.length ? 'modified' : (missing.length || untrusted.length) ? 'untrusted' : 'trusted';
  return { status, issues };
}

function codexTrustWarnings(hooksDoc) {
  return codexTrustStatus(hooksDoc).issues;
}

function doctorTargets(args) {
  let raw = process.env.JCOMPILE_TARGETS || '';
  for (let i = 0; i < (args || []).length; i++) {
    if (args[i] === '--targets' && args[i + 1]) raw = args[i + 1];
    else if (args[i].startsWith('--targets=')) raw = args[i].slice('--targets='.length);
  }
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const names = list.length ? [...new Set(list)] : ['claude', 'codex', 'dsh'];
  const unknown = names.filter((n) => !['claude', 'codex', 'dsh'].includes(n));
  if (unknown.length) throw new Error(`--targets 只能包含 claude/codex/dsh，未知：${unknown.join(',')}`);
  return names;
}

function checkHookWiring(notes, warns, errors, manifest, selected = ['claude', 'codex', 'dsh']) {
  const { runTargets, resolveDshConfig } = require('./hooks-doctor');
  const files = {
    claude: GLOBAL_SETTINGS,
    codex: CODEX_HOOKS,
    dsh: process.env.JCOMPILE_DSH_HOOKS || resolveDshConfig(HOME, undefined, warns),
  };
  const targets = {};
  for (const name of selected) Object.assign(targets, runTargets(files, { target: name, includeHooks: true, manifest }));
  for (const [name, result] of Object.entries(targets)) {
    const checks = result.checks || [];
    const unsupported = checks.filter((c) => c.status === 'UNSUPPORTED').length;
    const details = checks.filter((c) => c.status === 'FAIL' || c.status === 'UNKNOWN')
      .map((c) => `${c.script} ${c.reason}`);
    const line = [`hook 接线 ${result.status} ${name}`, result.file,
      unsupported && `（${unsupported} 项 UNSUPPORTED）`, result.reason, ...details].filter(Boolean).join(' ');
    if (result.status !== 'PASS') errors.push(line);
    else notes.push(line);
  }
  return targets;
}

function daysSince(iso) {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Infinity : (Date.now() - t) / 86400000;
}

// ---------- 拦截与误报统计 ----------

function readJsonl(p) {
  try {
    return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// 误报/正确拦截标注都只覆盖被标注的事件，未标注不等于正确拦截；
// 误报率只报用户明确误报占全部拦截的下限，同时给出正确/疑似/未裁定与安全/流程分类统计
function blockStats(days) {
  const now = Date.now();
  const cutoff = now - days * 86400000;
  // 与 label-false-positive.js --sample 的未裁定口径一致：必须有 id、时间可解析且落在 [cutoff, now]
  const events = readJsonl(BLOCK_EVENTS_PATH)
    .filter((e) => {
      if (!e || !e.id) return false;
      const ts = Date.parse(e.ts);
      return Number.isFinite(ts) && ts >= cutoff && ts <= now;
    });
  const labels = new Set(readJsonl(FP_LABELS_PATH).map((l) => l && l.eventId));
  // 模型标注的疑似误报单独统计，等用户确认后进 fp-labels 才计入误报率
  const suspected = new Set(readJsonl(FP_SUSPECTED_PATH).map((l) => l && l.eventId));
  const corrects = new Set(readJsonl(FP_CORRECT_PATH).map((l) => l && l.eventId));
  const byRule = new Map();
  const byCategory = {
    security: { total: 0, correct: 0, fp: 0, suspected: 0 },
    flow: { total: 0, correct: 0, fp: 0, suspected: 0 },
  };
  let fp = 0;
  let correct = 0;
  let suspectedCount = 0;
  for (const e of events) {
    const key = e.rule || '(未标)';
    const row = byRule.get(key) || { rule: key, n: 0, correct: 0, fp: 0, suspected: 0 };
    row.n += 1;
    const cat = e.event === 'PreToolUse' ? byCategory.security : byCategory.flow;
    cat.total += 1;
    if (labels.has(e.id)) {
      row.fp += 1;
      fp += 1;
      cat.fp += 1;
    } else if (corrects.has(e.id)) {
      row.correct += 1;
      correct += 1;
      cat.correct += 1;
    } else if (suspected.has(e.id)) {
      row.suspected += 1;
      suspectedCount += 1;
      cat.suspected += 1;
    }
    byRule.set(key, row);
  }
  for (const c of Object.values(byCategory)) c.unjudged = c.total - c.correct - c.fp - c.suspected;
  const top = [...byRule.values()].sort((a, b) => b.n - a.n).slice(0, 3);
  const total = events.length;
  const adjudicated = fp + correct;
  return {
    total,
    correct,
    fp,
    suspected: suspectedCount,
    unjudged: total - fp - correct - suspectedCount,
    adjudicated,
    adjudicatedShare: total ? adjudicated / total : null,
    adjudicatedFpRate: adjudicated ? fp / adjudicated : null,
    labeledShare: total ? fp / total : null,
    suspectedShare: total ? suspectedCount / total : null,
    byCategory,
    top,
  };
}

// ---------- 制度拦截统计（复发观察 + TTL 候选退役） ----------

// 纯函数：每条制度近 days 天拦截数、最近一次触发、是否超 staleDays 未触发（仅 active）。
// lastMs 取全部事件里的最近一次，不限窗口——TTL 看"多久没响过"，窗口计数看"最近有多吵"。
function institutionStats(insts, events, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : 30;
  const staleDays = Number.isFinite(opts.staleDays) && opts.staleDays > 0 ? opts.staleDays : 90;
  const cutoff = now - days * 86400000;
  const byRule = new Map();
  for (const e of events || []) {
    if (!e || !e.rule) continue;
    const ts = Date.parse(e.ts);
    // 窗口为 [cutoff, now]：未来时间戳（时钟漂移/手工写入）不得计入或压制 stale
    if (!Number.isFinite(ts) || ts > now) continue;
    const row = byRule.get(e.rule) || { n30: 0, lastMs: null };
    if (ts >= cutoff) row.n30 += 1;
    if (row.lastMs === null || ts > row.lastMs) row.lastMs = ts;
    byRule.set(e.rule, row);
  }
  return (insts || []).filter((inst) => inst && inst.id).map((inst) => {
    const b = byRule.get(inst.id);
    const lastMs = b ? b.lastMs : null;
    const sinceMs = Date.parse(inst.since || '');
    const staleRef = lastMs !== null ? lastMs : (Number.isFinite(sinceMs) ? sinceMs : null);
    return {
      id: inst.id,
      name: inst.name || '',
      status: inst.status || '',
      n30: b ? b.n30 : 0,
      lastAt: lastMs !== null ? new Date(lastMs).toISOString() : null,
      neverTriggered: lastMs === null,
      sinceInvalid: !Number.isFinite(sinceMs),
      stale: inst.status === 'active' && staleRef !== null && (now - staleRef) > staleDays * 86400000,
    };
  }).sort((a, b) => (b.n30 - a.n30) || String(a.id).localeCompare(String(b.id)));
}

// 复发口径：近 days 天 vs 前 days 天拦截数对比。delta>0=升温（同类问题在复发）、<0=收敛。
// 窗口同 institutionStats：[now-days, now] 与 [now-2*days, now-days)，未来/脏时间戳跳过。
function trendStats(insts, events, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : 30;
  const dayMs = 86400000;
  const curStart = now - days * dayMs;
  const prevStart = now - 2 * days * dayMs;
  const byRule = new Map();
  for (const e of events || []) {
    if (!e || !e.rule) continue;
    const ts = Date.parse(e.ts);
    if (!Number.isFinite(ts) || ts > now) continue;
    const row = byRule.get(e.rule) || { current: 0, prev: 0 };
    if (ts >= curStart) row.current += 1;
    else if (ts >= prevStart) row.prev += 1;
    byRule.set(e.rule, row);
  }
  return (insts || []).filter((inst) => inst && inst.id).map((inst) => {
    const b = byRule.get(inst.id) || { current: 0, prev: 0 };
    return { id: inst.id, name: inst.name || '', status: inst.status || '', current: b.current, prev: b.prev, delta: b.current - b.prev };
  }).filter((r) => r.current + r.prev > 0)
    .sort((a, b) => (b.current - a.current) || (b.prev - a.prev) || String(a.id).localeCompare(String(b.id)));
}

function cmdStats(args = []) {
  const optVal = (flag, dflt) => {
    const i = args.indexOf(flag);
    if (i < 0) return dflt;
    const v = Number(args[i + 1]);
    if (Number.isFinite(v) && v > 0) return v;
    console.error(`警告：${flag} 参数非法（${args[i + 1]}），回落默认 ${dflt}`);
    return dflt;
  };
  const days = optVal('--days', 30);
  const staleDays = optVal('--stale-days', 90);
  const reg = loadRegistry();
  const now = Date.now();
  const evts = readJsonl(BLOCK_EVENTS_PATH);
  const rows = institutionStats(reg.institutions, evts, { now, days, staleDays });
  const hit = rows.filter((r) => r.n30 > 0);
  console.log(`制度拦截统计（近 ${days} 天，TTL 阈值 ${staleDays} 天）：`);
  for (const r of hit) {
    console.log(`  ${r.id} ${r.n30} 次  最近 ${r.lastAt ? r.lastAt.slice(0, 10) : '-'}  ${r.name}`);
  }
  if (!hit.length) console.log('  （窗口内无拦截事件）');
  const trend = trendStats(reg.institutions, evts, { now, days });
  console.log(`复发对比（近 ${days} 天 vs 前 ${days} 天，delta>0 升温、<0 收敛；含非 active）：`);
  const validTs = evts.map((e) => Date.parse(e && e.ts)).filter((ts) => Number.isFinite(ts) && ts <= now);
  const earliest = validTs.length ? Math.min(...validTs) : null;
  if (earliest !== null && now - 2 * days * 86400000 < earliest) {
    console.log(`  注：事件日志起于 ${new Date(earliest).toISOString().slice(0, 10)}，前窗覆盖不足，delta 暂仅作计数、不判升温/收敛。`);
  }
  for (const r of trend) {
    console.log(`  ${r.id}${r.status && r.status !== 'active' ? `(${r.status})` : ''} 近${r.current} 前${r.prev} delta ${r.delta >= 0 ? '+' : ''}${r.delta}  ${r.name}`);
  }
  if (!trend.length) console.log('  （双窗均无拦截事件）');
  const stale = rows.filter((r) => r.stale);
  console.log(`TTL 候选退役复核（active 且超 ${staleDays} 天未触发，共 ${stale.length} 条）：`);
  for (const r of stale) {
    console.log(`  ${r.id}  since=${(reg.institutions.find((i) => i.id === r.id) || {}).since || '?'} 最近=${r.lastAt ? r.lastAt.slice(0, 10) : '从未触发'}  ${r.name}`);
  }
  // 观察名单按窗口口径（与 hit/stale 同一时间基准）：active、未超 TTL、窗口内未触发；从未触发是其子集单列
  const cutoff = now - days * 86400000;
  const windowQuiet = rows.filter((r) => r.status === 'active' && !r.stale
    && (r.lastAt === null || Date.parse(r.lastAt) < cutoff));
  const neverQuiet = windowQuiet.filter((r) => r.neverTriggered).length;
  console.log(`继续观察（active、未超 TTL、近 ${days} 天窗口内未触发，共 ${windowQuiet.length} 条，其中从未触发 ${neverQuiet} 条）：`);
  for (const r of windowQuiet) {
    console.log(`  ${r.id}  最近=${r.lastAt ? r.lastAt.slice(0, 10) : '从未触发'}  ${r.name}`);
  }
  const sinceInvalid = rows.filter((r) => r.sinceInvalid && r.status === 'active').length;
  if (sinceInvalid) console.log(`异常：${sinceInvalid} 条 active 制度 since 缺失/不可解析，无法按 TTL 判定（不会自动进候选名单）。`);
  console.log('注：block-events 只统计已落盘拦截；从未触发可能因事件日志起始晚于制度 since，退役前须人工复核。');
}

// ---------- pending（AI 犯错待处理队列） ----------

// 行号是稳定序号：新记录只追加，旧条目的序号不会变
function readPendingItems() {
  if (!fs.existsSync(PENDING_PATH)) return [];
  return fs.readFileSync(PENDING_PATH, 'utf8').split('\n').filter((l) => l.trim()).map((line, i) => {
    try {
      return Object.assign({ n: i + 1, line }, JSON.parse(line));
    } catch {
      return { n: i + 1, line, bad: true };
    }
  });
}

// 只进不出的记录队列等于没闭环：必须能标"已入制度/忽略"，否则永远分不清哪条处理过
function cmdPending(args) {
  const items = readPendingItems();
  const markAt = args.indexOf('--mark');
  const asAt = args.indexOf('--as');

  if (markAt >= 0) {
    const n = Number(args[markAt + 1]);
    const as = asAt >= 0 ? String(args[asAt + 1] || '') : '';
    if (!Number.isInteger(n) || n < 1 || n > items.length || !as) {
      console.error('用法：jcompile pending --mark <序号> --as <INS-xxxx|dismissed>');
      process.exitCode = 1;
      return;
    }
    const it = items[n - 1];
    if (it.bad) {
      console.error(`第 ${n} 行不是合法 JSON，未改动`);
      process.exitCode = 1;
      return;
    }
    const lines = items.map((x) => x.line);
    const obj = JSON.parse(it.line);
    obj.triage = { as, date: new Date().toISOString().slice(0, 10) };
    lines[n - 1] = JSON.stringify(obj);
    fs.writeFileSync(PENDING_PATH, lines.join('\n') + '\n', 'utf8');
    if (readPendingItems().length !== items.length) {
      console.error('写入后行数不一致，请人工检查 pending-mistakes.jsonl');
      process.exitCode = 1;
      return;
    }
    console.log(`已标记 #${n} → ${as}`);
    return;
  }

  const all = args.includes('--all');
  const list = all ? items : items.filter((x) => !x.triage);
  for (const it of list) {
    const date = it.ts ? String(it.ts).slice(0, 10) : '(无日期)';
    const tag = it.triage ? `[已处理:${it.triage.as}]` : '[未处理]';
    console.log(`#${it.n} ${date} ${tag} ${trunc(it.prompt || it.reply || '', 80)}`);
  }
  const pending = items.filter((x) => !x.triage).length;
  console.log(`— 共 ${items.length} 条，未处理 ${pending} 条${all ? '' : '（--all 看全部）'}`);
  if (pending) console.log('  处理方式：入制度后 jcompile pending --mark <序号> --as INS-xxxx；不打算入制度用 --as dismissed');
}

function cmdDoctor(args = []) {
  const errors = [];
  const warns = [];
  const notes = [];
  const selected = doctorTargets(args);

  let reg;
  try {
    reg = loadRegistry();
  } catch (e) {
    console.error(`ERROR registry.json 无法读取：${e.message}`);
    process.exitCode = 1;
    return;
  }

  const hooksRepo = repoRoot();
  const manifest = require('./hooks-doctor').loadManifest();
  const { claude: settings, codex: codexSettings } = checkHookWiring(notes, warns, errors, manifest, selected);
  const seen = new Set();
  let ruleOnlyHigh = 0;
  const noteIssue = checkRegistryNote(reg);
  if (noteIssue) warns.push(noteIssue);
  for (const e of checkGroups(reg)) errors.push(e);

  for (const inst of reg.institutions) {
    const id = inst.id || '(缺 id)';
    if (!inst.id) errors.push('存在缺 id 的制度');
    if (seen.has(inst.id)) errors.push(`${id}: id 重复`);
    seen.add(inst.id);
    const schema = schemaCheck(inst);
    for (const e of schema.errors) errors.push(e);
    for (const w of schema.warns) warns.push(w);

    const isHook = String(inst.carrier || '').includes('hook');
    const active = inst.status === 'active';
    // 挑战态仍需接线与回归：反例正是最该被持续执行的，不能因为"有问题"就退出检查
    const enforced = active || inst.status === 'challenged';

    if (isHook && enforced) {
      if (!Array.isArray(inst.wire) || inst.wire.length === 0) {
        errors.push(`${id}: hook 类制度没有 wire 定义`);
      }
      for (const w of inst.wire || []) {
        const entry = manifest.hooks.find(h => h.event === w.event && h.script === w.script);
        if (entry?.targets.claude && w.timeout != null) {
          const timeout = entry.targets.claude.timeout ?? entry.timeout;
          if (timeout !== w.timeout) warns.push(`${id}: ${w.script} 台账 timeout=${w.timeout}，Claude 清单 timeout=${timeout ?? '省略'}`);
        }
        if (inst.agents?.includes('dsh') && !entry?.targets.dsh) {
          errors.push(`${id}: DSH 清单缺少 ${w.event} ← ${w.script}`);
        }
        const scriptPath = wireScriptPath(inst, w, hooksRepo);
        if (!fs.existsSync(scriptPath)) errors.push(`${id}: 脚本不存在 ${scriptPath}`);
        if (settings && settings.hooks && !settingsHas(settings, w.event, scriptPath, w.matcher)) {
          errors.push(`${id}: settings.json 未接线 ${w.event} ← ${scriptPath}`);
        }
        if (Array.isArray(inst.agents) && inst.agents.includes('codex')
          && codexSettings && codexSettings.hooks && !settingsHas(codexSettings, w.event, scriptPath, w.codex_matcher, true)) {
          errors.push(`${id}: Codex hooks.json 未接线 ${w.event} ← ${scriptPath}`);
        }
      }
      if (inst.fixture_exempt) {
        notes.push(`${id}: 免 fixtures（${inst.fixture_exempt}）`);
      } else if (!inst.fixtures) {
        errors.push(`${id}: 没有 fixtures 路径`);
      } else {
        const fxPath = fixturePath(inst);
        if (!fs.existsSync(fxPath)) {
          errors.push(`${id}: fixtures 不存在 ${inst.fixtures}`);
        } else {
          const { pos, neg } = countFixtureSignals(readJson(fxPath));
          if (!pos) errors.push(`${id}: fixtures 缺正例`);
          if (!neg) errors.push(`${id}: fixtures 缺反例（制度不可证伪）`);
        }
      }
    }

    if (isHook && !enforced) notes.push(`${id}: ${inst.status}，跳过接线与 fixtures 检查`);

    // 规则/技能类制度的载体就是文档，出处必须能定位；路径写错或被删时台账会悄悄失真
    if (!isHook && enforced && inst.source) {
      const src = resolveSourcePath(inst.source);
      if (!src) warns.push(`${id}: source 不是文件路径，无法核对出处（${inst.source}）`);
      else if (!fs.existsSync(src)) errors.push(`${id}: source 指向的文件不存在 ${src}`);
    }

    if (!isHook && inst.severity === 'high') {
      ruleOnlyHigh += 1;
      if (inst.compile_candidate) warns.push(`${id}: 高优先级 + 可编译候选，尚未机械化（${inst.compile_candidate}）`);
    }

    // 只看最近一条历史：被挑战的日期是最后一次状态变更，不是最早那条老记录
    const lastChange = (inst.history || [])
      .filter((h) => h.date)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .pop();
    if (inst.status === 'challenged' && lastChange && daysSince(lastChange.date) > STALE_CHALLENGE_DAYS) {
      warns.push(`${id}: challenged 已超过 ${STALE_CHALLENGE_DAYS} 天，需修订或退役`);
    }
    // 草稿与休眠都是"没有出口"的状态，久了就该二选一：转正或退役
    if (inst.status === 'draft' && lastChange && daysSince(lastChange.date) > STALE_DRAFT_DAYS) {
      warns.push(`${id}: draft 已超过 ${STALE_DRAFT_DAYS} 天，转正或退役`);
    }
    if (inst.status === 'dormant' && lastChange && daysSince(lastChange.date) > STALE_DORMANT_DAYS) {
      warns.push(`${id}: dormant 已超过 ${STALE_DORMANT_DAYS} 天，确认是否该 retired`);
    }
  }

  // junction / 部署对账：仅当 ~/.claude/hooks 实际存在时检查（直接接线仓库脚本的安装不建 junction）
  if (fs.existsSync(HOOKS_LINK)) {
    try {
      const target = fs.realpathSync(HOOKS_LINK);
      const expected = fs.realpathSync(hooksRepo);
      if (path.resolve(target).toLowerCase() !== path.resolve(expected).toLowerCase()) {
        warns.push(`~/.claude/hooks 指向 ${target}，与台账仓库 ${expected} 不一致`);
      }
    } catch (e) {
      warns.push(`无法解析 ~/.claude/hooks 或台账仓库：${e.message}`);
    }
  }

  // 错误记录只进不出等于没闭环：一周还没归入制度也没标忽略的，提醒一次
  const stalePending = readPendingItems()
    .filter((x) => !x.bad && !x.triage && x.ts && Number.isFinite(daysSince(x.ts)))
    .filter((x) => daysSince(x.ts) > STALE_PENDING_DAYS);
  if (stalePending.length) {
    warns.push(`pending-mistakes.jsonl 有 ${stalePending.length} 条超过 ${STALE_PENDING_DAYS} 天未处理（jcompile pending）`);
  }

  // 拦截噪音：没有裁定标注就算不出误报率，只报用户明确标注的误报占比（真实误报率下限）
  const stats = blockStats(30);
  const pct = (x) => `${Math.round(x * 100)}%`;
  if (!stats.total) {
    console.log('拦截统计（近 30 天）：无拦截事件');
  } else {
    const sec = stats.byCategory.security;
    const flow = stats.byCategory.flow;
    console.log(
      `拦截统计（近 30 天）：${stats.total} 次；确认正确拦截 ${stats.correct} 次；用户明确标注误报 ${stats.fp} 次` +
      `（占全部拦截 ${pct(stats.labeledShare)}，是误报率下限，未标注不代表正确拦截）` +
      (stats.suspected ? `；Agent 标注疑似误报 ${stats.suspected} 次（待用户确认，不计入误报率）` : '') +
      `；未裁定 ${stats.unjudged} 次`,
    );
    console.log(
      `  · 裁定覆盖：已裁定 ${stats.adjudicated} / ${stats.total}（${pct(stats.adjudicatedShare)}）` +
      (stats.adjudicated
        ? `；已裁定样本误报率 ${pct(stats.adjudicatedFpRate)}（${stats.fp} / ${stats.adjudicated}，仅代表已标样本，未随机抽样不能外推总体）`
        : '；已裁定样本误报率 —（尚无裁定样本）'),
    );
    console.log(
      `  · 分类：安全拦截（PreToolUse）${sec.total} 次（正确 ${sec.correct} / 误报 ${sec.fp} / 疑似 ${sec.suspected} / 未裁定 ${sec.unjudged}）；` +
      `流程校验（Stop/UserPromptSubmit）${flow.total} 次（正确 ${flow.correct} / 误报 ${flow.fp} / 疑似 ${flow.suspected} / 未裁定 ${flow.unjudged}）`,
    );
    if (stats.top.length) {
      console.log('  · ' + stats.top.map((x) => `${x.rule} ${x.n} 次${x.correct ? `（正确 ${x.correct}）` : ''}${x.fp ? `（误报 ${x.fp}）` : ''}${x.suspected ? `（疑似 ${x.suspected}）` : ''}`).join('；'));
    }
    if (stats.fp && stats.labeledShare >= FP_WARN_RATE) {
      warns.push(`近 30 天用户明确标注误报占全部拦截 ${pct(stats.labeledShare)}（${stats.fp} / ${stats.total}，≥ ${Math.round(FP_WARN_RATE * 100)}%），先修规则措辞再新增制度`);
    }
  }
  if (stats.total && stats.suspectedShare >= FP_WARN_RATE) {
    warns.push(`近 30 天 Agent 标注疑似误报占全部拦截 ${pct(stats.suspectedShare)}（${stats.suspected} / ${stats.total}，待用户确认），先复核规则措辞`);
  }

  // 测试新鲜度：只认全量回归记录，且要覆盖当前所有应测制度并匹配内容指纹
  // 配置已写入/接线已核对只说明磁盘状态；宿主信任不通过时钩子不会执行，不能只报 WARN
  if (codexSettings && Object.keys(codexSettings.hooks || {}).length) {
    const trust = codexTrustStatus(codexSettings);
    const wiring = codexSettings.status === 'PASS' ? '接线已核对' : '接线未通过';
    if (trust.status === 'trusted') {
      notes.push(`Codex 生效状态：配置已写入 → ${wiring} → 宿主信任 已信任 → 事件实际触发 未实测`);
    } else {
      for (const w of trust.issues) errors.push(w);
      const label = { untrusted: '未信任', disabled: '已禁用', modified: '配置变动未重新信任' }[trust.status] || trust.status;
      notes.push(`Codex 生效状态：配置已写入 → ${wiring} → 宿主信任 ${label} → 事件实际触发 未实测（钩子不会执行）`);
    }
  }

  if (fs.existsSync(LAST_TEST_PATH)) {
    const last = readJson(LAST_TEST_PATH);
    const age = daysSince(last.ts);
    if (age > STALE_TEST_DAYS) warns.push(`最近一次全量回归测试在 ${Math.floor(age)} 天前，制度可能已漂移`);
    if (last.fail > 0) errors.push(`最近一次全量回归测试有 ${last.fail} 条失败，先修复再信任台账`);
    const expected = reg.institutions.filter(
      (i) => (i.status === 'active' || i.status === 'challenged') && i.fixtures,
    );
    const missing = expected.filter((i) => !last.byId || !last.byId[i.id] || !last.byId[i.id].total);
    if (missing.length) {
      warns.push(`最近一次全量回归未覆盖 ${missing.length} 条制度：${missing.map((i) => i.id).join(', ')}（重跑 jcompile test）`);
    }
    const stale = [];
    for (const i of expected) {
      const row = last.byId && last.byId[i.id];
      if (!row || !row.total) continue;
      if (!row.fingerprint || row.fingerprint !== instFingerprint(i, hooksRepo)) stale.push(i.id);
    }
    if (stale.length) {
      warns.push(`回归测试后台账/hook/fixture 有变化，需重跑 jcompile test：${stale.join(', ')}`);
    }
    if (last.fingerprint && last.fingerprint !== globalFingerprint(hooksRepo)) {
      warns.push('回归测试后 hooks 仓库顶层脚本/fixture 目录/台账有变化，需重跑 jcompile test');
    }
  } else {
    warns.push('从未跑过全量回归测试（jcompile test）');
  }

  console.log(`制度总数：${reg.institutions.length}`);
  console.log(`hook 类：${reg.institutions.filter((i) => String(i.carrier || '').includes('hook')).length}；高优先级纯规则：${ruleOnlyHigh}`);
  for (const n of notes) console.log(`  · ${n}`);
  for (const w of warns) console.log(`WARN  ${w}`);
  for (const e of errors) console.log(`ERROR ${e}`);
  if (!errors.length && !warns.length) console.log('OK 台账、接线、fixtures 三方一致');
  process.exitCode = errors.length ? 1 : 0;
}

// ---------- ledger ----------

function ledgerTable(list) {
  const rows = [
    '| ID | 名称 | 类别 | 载体 | 挂点 | Agent | 状态 | 验证 |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const i of list) {
    const wire = (i.wire || []).map((w) => `${w.event}:${w.script}`).join('<br>') || '—';
    const verify = i.fixtures ? i.fixtures.replace(/^fixtures\//, '') : (i.fixture_exempt ? '豁免' : '—');
    const mark = i.compile_candidate ? ' ⚑' : '';
    const agents = (i.agents || ['claude']).join('+');
    rows.push(`| ${i.id} | ${i.name}${mark} | ${i.class} | ${i.carrier} | ${wire} | ${agents} | ${i.status} | ${verify} |`);
  }
  return rows.join('\n');
}

function cmdSchema(args = []) {
  if (!args.includes('--write')) {
    console.log(SCHEMA_NOTE);
    return;
  }
  const reg = loadRegistry();
  reg.note = SCHEMA_NOTE;
  saveRegistry(reg);
  console.log(`已更新 ${path.basename(REGISTRY_PATH)} 的 note（由 compiler/registry-schema.js 生成）`);
}

function cmdLedger(args) {
  const reg = loadRegistry();
  // truth 类是一次踩坑的教训记录，不是可接线的制度：两者生命周期不同，分表列
  const insts = reg.institutions.filter((i) => i.class !== 'truth');
  const lessons = reg.institutions.filter((i) => i.class === 'truth');
  const groupSection = Object.entries(GROUPS).map(([key, g]) => {
    const members = g.ids.map((id) => {
      const inst = reg.institutions.find((i) => i.id === id);
      return inst ? `${id} ${inst.name}` : `${id}（缺失）`;
    });
    return `- **${g.title}**（${key}）：${members.join('；')}`;
  });
  const md = [
    '# 制度台账',
    '',
    '> 由 `jcompile ledger --write` 从 registry.json 生成，勿手工编辑。',
    `> 更新时间：${new Date().toISOString().slice(0, 10)}`,
    '',
    '## 制度（有载体或需纪律执行，进回归）',
    '',
    ledgerTable(insts),
    '',
    '## 合并组（只合并维护入口与上下文展示，成员保留原 ID 追溯）',
    '',
    ...groupSection,
    '',
    '## 行为教训（一次踩坑的记录，用于提醒，不做接线预期）',
    '',
    lessons.length ? ledgerTable(lessons) : '（无）',
    '',
    '⚑ = 高优先级、可编译候选（目前仍是文字规则）。',
    '',
  ].join('\n');

  if (args.includes('--write')) {
    const out = path.join(ROOT, 'LEDGER.md');
    fs.writeFileSync(out, md, 'utf8');
    console.log(`已写入 ${out}`);
  } else {
    process.stdout.write(md);
  }
}

// ---------- mistake ----------

function parseFlags(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) o[key] = true;
    else { o[key] = next; i++; }
  }
  return o;
}

function nextId(reg) {
  let max = 0;
  for (const i of reg.institutions) {
    const m = /^INS-(\d+)$/.exec(i.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return 'INS-' + String(max + 1).padStart(4, '0');
}

function resolveProjectInfo(cwdArg) {
  try {
    const { findProjectRoot, projectKey } = require('../lib/task-context');
    const cwd = cwdArg ? path.resolve(cwdArg) : process.cwd();
    const root = findProjectRoot(cwd);
    if (!root) return { cwd, project_root: null, project_key: null };
    return { cwd, project_root: root, project_key: projectKey(root) };
  } catch {
    return { cwd: cwdArg ? path.resolve(cwdArg) : process.cwd(), project_root: null, project_key: null };
  }
}

// 执行回执：verify-institution 只认真正写入台账的那次调用，不认命令文本或 dry-run
function writeMistakeReceipt(rec) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(RECEIPTS_PATH, JSON.stringify(rec) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

function mistakeReceiptBase(text, f, pinfo, scope) {
  return {
    ts: Date.now(),
    session: typeof f.session === 'string' ? sessionArgOf(f.session) : '',
    cwd: pinfo.cwd,
    project_root: pinfo.project_root,
    project_key: pinfo.project_key,
    scope,
    text_hash: sha1(text),
    excerpt: redact(text).slice(0, 120),
    dry_run: false,
  };
}

// --exceptions 支持「a；b」分号/|分隔或 JSON 数组字符串，逐条脱敏
function parseExceptions(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const t = raw.trim();
  let parts = null;
  if (t.startsWith('[')) {
    try {
      const v = JSON.parse(t);
      if (Array.isArray(v)) parts = v;
    } catch { parts = null; }
  }
  if (!parts) parts = t.split(/[;；|]/);
  const cleaned = parts.map((x) => redact(String(x)).trim()).filter(Boolean);
  return [...new Set(cleaned)];
}

function cmdMistake(args) {
  const f = parseFlags(args);
  const text = typeof f.text === 'string' ? f.text.trim() : '';
  if (!text) throw new Error('mistake 需要 --text "这次 AI 错在哪"');
  const safeText = redact(text);
  const dry = Boolean(f['dry-run']);
  const reg = loadRegistry();
  const today = new Date().toISOString().slice(0, 10);
  const pinfo = resolveProjectInfo(typeof f.cwd === 'string' ? f.cwd : '');
  const scope = typeof f.scope === 'string' ? f.scope : (pinfo.project_root ? 'project' : 'global');
  if (!SCHEMA_ENUMS.scope.includes(scope)) {
    throw new Error(`--scope 只能是 ${SCHEMA_ENUMS.scope.join('/')}`);
  }
  if (scope === 'project' && !pinfo.project_root) {
    throw new Error('当前目录不在项目根下，无法确定 project 归属；请在项目内运行或显式加 --scope global');
  }
  const exceptions = parseExceptions(f.exceptions);

  if (f.id) {
    const inst = findInstitution(reg, f.id);
    inst.history = inst.history || [];
    inst.history.push({ date: today, change: '新错误：' + trunc(safeText, 120) });
    if (inst.status === 'active') inst.status = 'challenged';
    inst.exceptions = Array.isArray(inst.exceptions) ? inst.exceptions : [];
    const addedExceptions = [];
    for (const ex of exceptions) {
      if (!inst.exceptions.includes(ex)) {
        inst.exceptions.push(ex);
        addedExceptions.push(ex);
      }
    }
    if (!dry) {
      reg.updated = today;
      saveRegistry(reg);
      writeMistakeReceipt(Object.assign(mistakeReceiptBase(text, f, pinfo, inst.scope || scope), {
        id: inst.id,
        change: inst.status === 'challenged' ? 'challenged' : 'updated',
      }));
    }
    console.log(`归入已有制度：${inst.id} ${inst.name}（status=${inst.status}）`);
    const mergeVerb = dry ? '将并入' : '并入';
    if (addedExceptions.length) console.log(`  ${mergeVerb} exceptions：${addedExceptions.join('；')}`);
    else if (exceptions.length) console.log(`  ${mergeVerb} exceptions：无新增（已存在）`);
    console.log(`下一步：在 ${inst.fixtures || 'fixtures/' + inst.id + '.json'} 加一条能复现这次错误的反例，跑 test 确认它先失败。`);
    if (dry) console.log('（dry-run，未写入，不产生执行回执）');
    return;
  }

  const entry = {
    id: nextId(reg),
    name: typeof f.name === 'string' ? trunc(redact(f.name), 80) : trunc(safeText, 36),
    scope,
    class: typeof f.class === 'string' ? f.class : 'truth',
    carrier: typeof f.carrier === 'string' ? f.carrier : 'rule',
    severity: typeof f.severity === 'string' ? f.severity : 'medium',
    source: 'AI 犯错记录 ' + today,
    since: today,
    trigger: typeof f.trigger === 'string' ? redact(f.trigger) : '',
    action: typeof f.action === 'string' ? redact(f.action) : '',
    wire: [],
    exceptions,
    fixtures: null,
    status: 'draft',
    compile_candidate: false,
    history: [{ date: today, change: '由错误记录生成草稿：' + trunc(safeText, 100) }],
  };
  if (scope === 'project') {
    entry.project_root = pinfo.project_root;
    entry.project_key = pinfo.project_key;
  }
  if (typeof f.external === 'string') entry.external = f.external;
  if (typeof f.hook === 'string') {
    entry.wire.push({ event: typeof f.event === 'string' ? f.event : 'PreToolUse', script: f.hook });
    entry.fixtures = 'fixtures/' + entry.id + '.json';
  }
  entry.compile_candidate = (entry.carrier === 'rule' || entry.carrier === 'skill') && entry.severity === 'high';

  if (dry) {
    console.log('（dry-run，未写入，不产生执行回执）将新增：');
    console.log(JSON.stringify(entry, null, 2));
    return;
  }

  reg.institutions.push(entry);
  reg.updated = today;
  saveRegistry(reg);
  const receiptOk = writeMistakeReceipt(Object.assign(mistakeReceiptBase(text, f, pinfo, scope), {
    id: entry.id,
    change: 'new',
  }));

  console.log(`新增制度草稿：${entry.id} ${entry.name}`);
  console.log(`  类别 ${entry.class} / 载体 ${entry.carrier} / 作用域 ${entry.scope} / 状态 ${entry.status}`);
  if (receiptOk && typeof f.session === 'string' && f.session) {
    console.log(`  执行回执：已记录到 ${RECEIPTS_PATH}`);
  } else if (!receiptOk) {
    console.log(`  警告：执行回执写入失败（${RECEIPTS_PATH}），Stop 侧可能无法确认本次入制度`);
  }
  console.log('下一步：');
  console.log(`  1. 补正例与反例：${entry.fixtures || '先决定载体，hook 类需写 fixtures/' + entry.id + '.json'}`);
  console.log(`  2. node jcompile.js test ${entry.id}（应先在反例上失败，再修载体）`);
  console.log('  3. node jcompile.js doctor（接线补丁人工确认后才改 settings.json）');
}

// ---------- status ----------

function cmdStatus(args) {
  const id = args[0];
  const status = args[1];
  const allowed = ['active', 'challenged', 'dormant', 'retired'];
  if (!id || !allowed.includes(status)) {
    throw new Error('用法：jcompile status <ID> <active|challenged|dormant|retired> [--reason "…"] [--force]');
  }
  const f = parseFlags(args.slice(2));
  const reason = typeof f.reason === 'string' ? f.reason.trim() : '';
  const force = Boolean(f.force);
  const reg = loadRegistry();
  const inst = findInstitution(reg, id);
  const before = inst.status;

  if (status === 'active' && before !== 'active') {
    if (before === 'retired' && !force) {
      throw new Error(`${inst.id} 已退役，不能直接恢复 active；确需恢复请显式加 --force 并在 --reason 说明`);
    }
    if (before === 'retired' && force && !reason) {
      throw new Error(`${inst.id} 恢复 active 需同时提供 --reason 说明原因`);
    }
    if (!force) {
      const schema = schemaCheck(inst);
      if (schema.errors.length) {
        throw new Error(`${inst.id} 字段不合规，不能转 active：${schema.errors.join('；')}`);
      }
      if (inst.class !== 'truth' && (!String(inst.trigger || '').trim() || !String(inst.action || '').trim())) {
        throw new Error(`${inst.id} 缺 trigger 或 action，补全后再转 active`);
      }
      const isHook = String(inst.carrier || '').includes('hook');
      if (isHook) {
        if (!Array.isArray(inst.wire) || !inst.wire.length) {
          throw new Error(`${inst.id} 是 hook 类但没有 wire，不能转 active`);
        }
        if (!inst.fixtures) throw new Error(`${inst.id} 是 hook 类但没有 fixtures，不能转 active`);
        const fxPath = fixturePath(inst);
        if (!fs.existsSync(fxPath)) throw new Error(`${inst.id} fixtures 不存在：${inst.fixtures}`);
        const { pos, neg } = countFixtureSignals(readJson(fxPath));
        if (!pos) throw new Error(`${inst.id} fixtures 缺正例，不能转 active`);
        if (!neg) throw new Error(`${inst.id} fixtures 缺反例（制度不可证伪），不能转 active`);
        const passed = passingTestFor(inst, repoRoot());
        if (!passed) {
          throw new Error(`${inst.id} 尚未通过当前内容的回归测试，请先跑 node jcompile.js test ${inst.id}`);
        }
        console.log(`已验证：${inst.id} 的${passed.where}回归通过（${passed.ts}）`);
      }
    } else {
      console.log(`警告：--force 跳过转 active 门禁（${inst.id} ${before} → active）`);
    }
  }

  inst.status = status;
  inst.history = inst.history || [];
  inst.history.push({
    date: new Date().toISOString().slice(0, 10),
    change: `状态 ${before} → ${status}${reason ? '：' + trunc(reason, 120) : ''}${force && status === 'active' && before !== 'active' ? '（--force）' : ''}`,
  });
  reg.updated = new Date().toISOString().slice(0, 10);
  saveRegistry(reg);
  console.log(`${inst.id} ${inst.name}：${before} → ${status}`);
  if (status === 'challenged') console.log('下一步：补一条能复现的反例，修好后改回 active；超过 14 天 doctor 会告警。');
  if (status === 'retired') console.log('已退役：doctor 将跳过接线与 fixtures 检查。');
  if (status === 'active') console.log('下一步：跑 node jcompile.js test <ID> 与 doctor 确认接线。');
}

// ---------- 入口 ----------

function printHelp() {
  console.log([
    'jcompile — 制度编译器（P0）',
    '',
    '用法：',
    '  node jcompile.js ledger [--write]   台账视图；--write 生成 LEDGER.md',
    '  node jcompile.js schema [--write]   打印 schema 字段说明；--write 刷新 registry.json 的 note',
    '  node jcompile.js test [ID]          跑 fixtures 回归；不传 ID 跑全部 active + challenged 制度',
    '  node jcompile.js doctor [--targets claude,codex,dsh]  对账 registry ↔ hook 文件 ↔ 接线 ↔ fixtures（--targets 只查指定端，默认三端）',
    '  node jcompile.js stats [--days 30] [--stale-days 90]  每制度拦截数/最近触发/TTL 候选退役',
    '  node jcompile.js mistake --text "…" 把一次 AI 犯错记成制度草稿',
    '  node jcompile.js pending [--all]   AI 犯错待处理队列；--mark <序号> --as <INS-xxxx|dismissed> 标记处理结果',
    '  node jcompile.js status <ID> <active|challenged|dormant|retired> [--reason "…"] [--force]',
    '',
    'mistake 可选参数：',
    '  --id INS-xxxx   归入已有制度（标 challenged，等补反例）',
    '  --name --class --carrier --severity --trigger --action',
    '  --exceptions "出口1；出口2"  例外/确认出口，分号/竖线分隔或 JSON 数组（含分隔符的文本用 JSON 数组）；--id 时追加去重',
    '  --scope global|project|machine        作用域；缺省按当前 cwd 所属项目归 project，否则 global',
    '  --cwd <dir>     指定判断项目归属的目录',
    '  --session <id>  记录执行回执的会话，供 Stop 侧确认',
    '  --hook script.js --event PreToolUse   同时生成 wire 骨架',
    '  --external <path>                    载体在 hook 仓库外时指定绝对路径',
    '  --dry-run       只打印，不写 registry、不产生执行回执',
    '',
    '环境变量：',
    '  JCOMPILE_REPO   覆盖 hook 仓库路径（默认 = 本仓库）',
    '  JCOMPILE_DSH_HOOKS  覆盖 DSH 配置路径。默认 ~/.config/jcompile/dsh-hooks.json，Windows 缺失时查 targets.local.json 或自动发现唯一 WSL 配置',
    '  JCOMPILE_PENDING 覆盖犯错待处理队列路径（默认 compiler/pending-mistakes.jsonl）',
    '',
    '约定：',
    '  - 只读 settings.json，不自动改接线。',
    '  - hook 在临时目录副本中执行，隔离 token/日志。',
    '  - 每条 hook 制度必须同时有正例与反例 fixture。',
    '  - semantic/governance 的 rule/skill 类建议同步填写 trigger/action/exceptions；名称含「须/不得/禁止」等绝对词时，尤其要写明确认出口，避免被误读为绝对禁令。',
    '  - project 作用域语义规则优先指针化：规则全文以项目 AGENTS.md 为唯一口径，台账只写出处指针与出口，避免双源漂移。',
  ].join('\n'));
}

// 仅作为 CLI 直接执行时才跑命令；被 require（单测）时只导出纯函数
if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'test') cmdTest(rest.filter((a) => !a.startsWith('-')));
    else if (cmd === 'doctor') cmdDoctor(rest);
    else if (cmd === 'stats') cmdStats(rest);
    else if (cmd === 'ledger') cmdLedger(rest);
    else if (cmd === 'schema') cmdSchema(rest);
    else if (cmd === 'mistake') cmdMistake(rest);
    else if (cmd === 'pending') cmdPending(rest);
    else if (cmd === 'status') cmdStatus(rest);
    else {
      printHelp();
      process.exitCode = cmd ? 1 : 0;
    }
  } catch (e) {
    console.error(`jcompile: ${e.message}`);
    process.exitCode = 2;
  }
}

module.exports = { parseExceptions, institutionStats, trendStats, blockStats, recordMatchesPlatform, codexTrustStatus, codexHookHash, codexHandlerTable, schemaCheck, SCHEMA_ENUMS, SCHEMA_NOTE, GROUPS };

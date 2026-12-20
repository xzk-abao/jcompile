#!/usr/bin/env node
/**
 * Agent 编辑钩子：找到最近项目根里由 docgov 托管的 scripts/docgov_hook.py 并执行。
 *
 * 安全边界：
 * - 只执行用户级信任清单（~/.config/docgov/trusted-projects.json）中登记的项目；
 * - 信任记录绑定可执行闭包（contract.yaml、scripts/ 下全部非缓存文件、contract
 *   登记的检查脚本）的 SHA-256，任一文件修改/新增/删除都会使信任失效；
 * - 只运行最近的项目根，不向上回退外层项目；
 * - 入口与闭包拒绝符号链接/路径逃逸；Python 解释器从绝对路径解析并排除项目根内
 *   的假解释器；子进程只继承最小环境变量白名单（不传 API key、令牌等）。
 *
 * 未信任、闭包变化或清单异常时只跳过并提示，不阻断会话；失败提示与原有行为一致。
 * Claude Code 与 Codex 共用同一套 PostToolUse 事件协议；没有接入 docgov 的项目
 * 静默跳过。防抖和体检逻辑在 Python 侧，这里只负责定位项目与转交原始 JSON。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const TRUST_SCHEMA = 1;
const SCAN_DIRS = ['scripts'];
const IGNORED_DIRS = new Set(['__pycache__', '.git', 'node_modules', '.pytest_cache']);
const IGNORED_SUFFIXES = ['.pyc', '.pyo'];
const ENTRY_CANDIDATES = ['scripts/docgov_hook.py', 'scripts/doc_health.py'];
const EDIT_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'applypatch',
  'apply-patch',
]);
const ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'USER',
  'LOGNAME',
  'SHELL',
  'DOCGOV_HOOK_LOG',
  'DOC_HEALTH_HOOK_LOG',
  'DOCGOV_HOOK_DEBOUNCE',
  'DOCGOV_HOOK_STATE_DIR',
]);

function debug(message, env = process.env) {
  const file = env.DOCGOV_HOOK_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // 调试日志失败不影响主流程
  }
}

function stripLongPrefix(value) {
  if (value.startsWith('\\\\?\\') || value.startsWith('\\\\.\\')) return value.slice(4);
  return value;
}

function canonicalPath(target) {
  const resolved = path.resolve(String(target));
  try {
    return stripLongPrefix(fs.realpathSync.native(resolved));
  } catch {
    return resolved;
  }
}

function rootKey(target) {
  let text = canonicalPath(target).replace(/\\/g, '/');
  if (text.length > 1) text = text.replace(/\/+$/, '');
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

function isWithin(root, target) {
  const norm = (value) => {
    const canonical = canonicalPath(value);
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  };
  const left = norm(root);
  const right = norm(target);
  if (left === right) return true;
  const rel = path.relative(left, right);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSafeRel(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let text = raw.replace(/\\/g, '/').trim();
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null;
  const parts = text.split('/').filter((item) => item.length > 0);
  if (!parts.length || parts.some((item) => item === '..' || item === '.')) return null;
  text = parts.join('/');
  return text;
}

function sha256FileNormalized(file) {
  const data = fs.readFileSync(file);
  const lf = Buffer.from([10]);
  const parts = [];
  let start = 0;
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] === 13 && data[i + 1] === 10) {
      parts.push(data.subarray(start, i), lf);
      i += 1;
      start = i + 1;
    }
  }
  parts.push(data.subarray(start));
  return crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex');
}

function addClosureFile(root, rel, files, errors) {
  const safe = isSafeRel(rel);
  if (!safe) {
    errors.push(`非法路径：${rel}`);
    return;
  }
  const target = path.join(root, safe);
  let info;
  try {
    info = fs.lstatSync(target);
  } catch (error) {
    errors.push(`文件不可读：${safe}（${error && error.message ? error.message : error}）`);
    return;
  }
  if (info.isSymbolicLink()) {
    errors.push(`符号链接不允许：${safe}`);
    return;
  }
  if (!info.isFile()) {
    errors.push(`不是普通文件：${safe}`);
    return;
  }
  if (!isWithin(root, target)) {
    errors.push(`路径越出项目根：${safe}`);
    return;
  }
  try {
    files[safe] = sha256FileNormalized(target);
  } catch (error) {
    errors.push(`文件不可读：${safe}（${error && error.message ? error.message : error}）`);
  }
}

function scanTree(root, relDir, files, errors) {
  const scripts = path.join(root, relDir);
  let info;
  try {
    info = fs.lstatSync(scripts);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    errors.push(`${relDir} 目录不可读：${error && error.message ? error.message : error}`);
    return;
  }
  if (info.isSymbolicLink()) {
    errors.push(`符号链接不允许：${relDir}`);
    return;
  }
  if (!info.isDirectory()) {
    errors.push(`${relDir} 不是目录`);
    return;
  }

  const walk = (directory, currentRel) => {
    let names;
    try {
      names = fs.readdirSync(directory).sort();
    } catch (error) {
      errors.push(`目录不可读：${currentRel}（${error && error.message ? error.message : error}）`);
      return;
    }
    for (const name of names) {
      const child = path.join(directory, name);
      const rel = `${currentRel}/${name}`;
      let childInfo;
      try {
        childInfo = fs.lstatSync(child);
      } catch (error) {
        errors.push(`文件不可读：${rel}（${error && error.message ? error.message : error}）`);
        continue;
      }
      if (childInfo.isSymbolicLink()) {
        errors.push(`符号链接不允许：${rel}`);
        continue;
      }
      if (childInfo.isDirectory()) {
        if (IGNORED_DIRS.has(name)) continue;
        walk(child, rel);
        continue;
      }
      if (childInfo.isFile()) {
        if (IGNORED_SUFFIXES.some((suffix) => name.toLowerCase().endsWith(suffix))) continue;
        if (!isWithin(root, child)) {
          errors.push(`路径越出项目根：${rel}`);
          continue;
        }
        try {
          files[rel] = sha256FileNormalized(child);
        } catch (error) {
          errors.push(`文件不可读：${rel}（${error && error.message ? error.message : error}）`);
        }
        continue;
      }
      errors.push(`不支持的文件类型：${rel}`);
    }
  };
  walk(scripts, relDir);
}

function closureState(root, scanDirs = SCAN_DIRS, extraFiles = []) {
  const canonical = canonicalPath(root);
  const files = {};
  const errors = [];
  if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) {
    errors.push(`项目根不存在或不是目录：${canonical}`);
    return { files, scanDirs: scanDirs.slice(), errors };
  }
  const contract = path.join(canonical, 'contract.yaml');
  let contractInfo = null;
  try {
    contractInfo = fs.lstatSync(contract);
  } catch {
    contractInfo = null;
  }
  if (contractInfo) addClosureFile(canonical, 'contract.yaml', files, errors);
  const safeDirs = [];
  for (const rawDir of scanDirs) {
    const safeDir = isSafeRel(rawDir);
    if (!safeDir || safeDir !== rawDir) {
      errors.push(`非法路径：${rawDir}`);
      continue;
    }
    safeDirs.push(safeDir);
    scanTree(canonical, safeDir, files, errors);
  }
  // Node 不解析 contract.yaml，根级检查脚本这类存储闭包中的单文件需由调用方传入补扫；
  // 新增根级检查项会先改变 contract.yaml 哈希，不会因这里只补扫已存文件而漏检。
  for (const rawRel of extraFiles) {
    const safeRel = isSafeRel(rawRel);
    if (!safeRel || safeRel !== rawRel || safeRel in files || safeRel === 'contract.yaml') continue;
    if (safeDirs.some((dir) => safeRel === dir || safeRel.startsWith(`${dir}/`))) continue;
    addClosureFile(canonical, safeRel, files, errors);
  }
  const sorted = {};
  for (const key of Object.keys(files).sort()) sorted[key] = files[key];
  return { files: sorted, scanDirs: scanDirs.slice(), errors };
}

function trustFileFromEnv(env = process.env) {
  const raw = String((env && env.DOCGOV_TRUST_FILE) || '').trim();
  if (raw) return path.resolve(raw);
  return path.join(os.homedir(), '.config', 'docgov', 'trusted-projects.json');
}

function loadTrustStore(trustPath) {
  let text;
  try {
    text = fs.readFileSync(trustPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { store: { schema_version: TRUST_SCHEMA, projects: {} }, error: null };
    }
    return { store: null, error: `信任清单无法读取：${trustPath}` };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { store: null, error: `信任清单无法解析：${trustPath}` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { store: null, error: `信任清单格式无效：${trustPath}` };
  }
  if (data.schema_version !== TRUST_SCHEMA) {
    return { store: null, error: `信任清单 schema_version 不受支持：${data.schema_version}` };
  }
  if (!data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) {
    return { store: null, error: `信任清单缺少 projects 映射：${trustPath}` };
  }
  return { store: data, error: null };
}

function validateTrustEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '信任记录不是对象';
  if (typeof entry.root !== 'string' || !entry.root.trim()) return '信任记录缺少 root';
  const closure = entry.closure;
  if (!closure || typeof closure !== 'object' || Array.isArray(closure)) {
    return '信任记录缺少 closure';
  }
  if (
    !Array.isArray(closure.scan_dirs)
    || !closure.scan_dirs.length
    || !closure.scan_dirs.includes('scripts')
    || new Set(closure.scan_dirs).size !== closure.scan_dirs.length
    || closure.scan_dirs.some((item) => typeof item !== 'string' || isSafeRel(item) !== item)
  ) {
    return '信任记录 scan_dirs 不受支持';
  }
  const files = closure.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    return '信任记录 closure.files 格式无效';
  }
  for (const [key, value] of Object.entries(files)) {
    if (typeof key !== 'string' || typeof value !== 'string') {
      return '信任记录 closure.files 格式无效';
    }
  }
  return null;
}

function verifyTrust(root, opts = {}) {
  const canonical = canonicalPath(root);
  const env = opts.env || process.env;
  const trustPath = opts.trustFile || trustFileFromEnv(env);
  const { store, error } = loadTrustStore(trustPath);
  if (error) return { trusted: false, root: canonical, reason: error, differences: [] };
  const key = rootKey(canonical);
  const entry = store.projects[key];
  if (!entry) {
    return { trusted: false, root: canonical, reason: '未在信任清单中', differences: [] };
  }
  const invalid = validateTrustEntry(entry);
  if (invalid) {
    return {
      trusted: false,
      root: canonical,
      reason: `信任记录无效：${invalid}`,
      differences: [],
    };
  }
  const stored = entry.closure.files;
  const current = closureState(canonical, entry.closure.scan_dirs, Object.keys(stored));
  const differences = [];
  for (const rel of Object.keys(stored).sort()) {
    const safe = isSafeRel(rel);
    if (!safe || safe !== rel) {
      differences.push(`非法路径：${rel}`);
      continue;
    }
    if (!(safe in current.files)) differences.push(`缺失：${safe}`);
    else if (current.files[safe] !== stored[rel]) differences.push(`修改：${safe}`);
  }
  for (const rel of Object.keys(current.files).sort()) {
    if (!(rel in stored)) differences.push(`新增：${rel}`);
  }
  for (const item of current.errors) differences.push(`检查失败：${item}`);
  if (differences.length) {
    return {
      trusted: false,
      root: canonical,
      reason: '可执行闭包已变化',
      differences,
      approvedAt: String(entry.approved_at || ''),
    };
  }
  return {
    trusted: true,
    root: canonical,
    key,
    approvedAt: String(entry.approved_at || ''),
    files: current.files,
    entries: ENTRY_CANDIDATES.filter((rel) => entryFile(canonical, rel)),
  };
}

function findProjectRoot(start) {
  let dir = canonicalPath(start);
  while (true) {
    const hasEntry = ENTRY_CANDIDATES.some((rel) => {
      try {
        fs.lstatSync(path.join(dir, rel));
        return true;
      } catch {
        return false;
      }
    });
    if (hasEntry) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function entryFile(root, rel) {
  const target = path.join(root, rel);
  let info;
  try {
    info = fs.lstatSync(target);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) return null;
  if (!isWithin(root, target)) return null;
  return canonicalPath(target);
}

function hasEditInput(input) {
  if (input && Array.isArray(input.files)) return true;
  const toolInput = input && input.tool_input;
  if (!toolInput || typeof toolInput !== 'object') return false;
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'files', 'patch']) {
    if (key in toolInput) return true;
  }
  return false;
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
    for (const key of ['file_path', 'filePath', 'path', 'files']) {
      if (key in value) addPathCandidate(list, value[key]);
    }
  }
}

function extractEditPaths(input) {
  const base = (input && input.cwd) || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const rawPaths = [];
  if (input && typeof input === 'object') {
    if (Array.isArray(input.files)) addPathCandidate(rawPaths, input.files);
    const toolInput = input.tool_input;
    if (toolInput && typeof toolInput === 'object') {
      for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'files']) {
        if (key in toolInput) addPathCandidate(rawPaths, toolInput[key]);
      }
      const patch = toolInput.patch || toolInput.input;
      if (typeof patch === 'string') {
        for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
          if (match[1] && match[1].trim()) rawPaths.push(match[1].trim());
        }
        for (const match of patch.matchAll(/^\*\*\* Move to: (.+)$/gm)) {
          if (match[1] && match[1].trim()) rawPaths.push(match[1].trim());
        }
      }
    }
  }
  const result = [];
  const seen = new Set();
  for (const item of rawPaths) {
    const resolved = path.isAbsolute(item) ? path.resolve(item) : path.resolve(base, item);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      result.push(resolved);
    }
  }
  return result;
}

function safeExecutable(candidate, root) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const raw = candidate.trim();
  if (!path.isAbsolute(raw)) return null;
  const canonical = canonicalPath(raw);
  try {
    if (!fs.statSync(canonical).isFile()) return null;
  } catch {
    return null;
  }
  if (isWithin(root, raw) || isWithin(root, canonical)) return null;
  return canonical;
}

function resolvePython(root, env = process.env) {
  const canonicalRoot = canonicalPath(root);
  const override = (env && env.PYTHON) || '';
  if (override) {
    const safe = safeExecutable(override, canonicalRoot);
    if (safe) return safe;
  }
  const rawPath = (env && (env.PATH || env.Path)) || '';
  const names = process.platform === 'win32'
    ? ['python.exe', 'python3.exe']
    : ['python3', 'python'];
  for (const rawDir of String(rawPath).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir)) continue;
    const canonicalDir = canonicalPath(dir);
    if (isWithin(canonicalRoot, dir) || isWithin(canonicalRoot, canonicalDir)) continue;
    for (const name of names) {
      const safe = safeExecutable(path.join(canonicalDir, name), canonicalRoot);
      if (safe) return safe;
    }
  }
  return null;
}

function sanitizePathValue(value, root) {
  const segments = String(value || '').split(path.delimiter);
  const kept = [];
  for (const raw of segments) {
    const segment = raw.trim().replace(/^"|"$/g, '');
    if (!segment || !path.isAbsolute(segment)) continue;
    const canonicalSegment = canonicalPath(segment);
    if (isWithin(root, segment) || isWithin(root, canonicalSegment)) continue;
    kept.push(segment);
  }
  return kept.join(path.delimiter);
}

function buildChildEnv(root, baseEnv = process.env, extra = {}) {
  const canonical = canonicalPath(root);
  const env = {};
  const allow = new Set(ENV_ALLOWLIST);
  for (const key of Object.keys(extra)) allow.add(key.toUpperCase());
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue;
    if (!allow.has(key.toUpperCase())) continue;
    if (key.toUpperCase() === 'PATH') env[key] = sanitizePathValue(value, canonical);
    else env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUTF8 = '1';
  env.PYTHONNOUSERSITE = '1';
  env.PYTHONDONTWRITEBYTECODE = '1';
  return env;
}

function resolvePostToolUseRoot(input) {
  const paths = extractEditPaths(input);
  for (const item of paths) {
    const root = findProjectRoot(path.dirname(item));
    if (root) return { root, start: path.dirname(item) };
  }
  const cwd = (input && input.cwd) || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const root = findProjectRoot(cwd);
  return root ? { root, start: cwd } : null;
}

function evaluatePostToolUse(input, rawPayload, opts = {}) {
  const env = opts.env || process.env;
  const toolName = String((input && input.tool_name) || '').toLowerCase();
  if (toolName ? !EDIT_TOOLS.has(toolName) : !hasEditInput(input || {})) {
    debug(`skip tool: ${toolName || '(unknown)'}`, env);
    return { action: 'skip', root: null, reason: 'not-edit' };
  }
  const found = resolvePostToolUseRoot(input || {});
  if (!found) {
    const cwd = (input && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd();
    debug(`skip: no project root under ${cwd}`, env);
    return { action: 'skip', root: null, reason: 'no-project-root' };
  }
  const root = canonicalPath(found.root);
  const entry = entryFile(root, 'scripts/docgov_hook.py');
  if (!entry) {
    debug(`skip: nearest root has no scripts/docgov_hook.py: ${root}`, env);
    return { action: 'skip', root, reason: 'no-entry' };
  }
  const trust = verifyTrust(root, opts);
  if (!trust.trusted) {
    debug(`untrusted: ${root}: ${trust.reason} ${trust.differences.join('; ')}`, env);
    return {
      action: 'untrusted',
      root,
      reason: trust.reason,
      differences: trust.differences || [],
      exitCode: 0,
    };
  }
  const python = resolvePython(root, env);
  if (!python) {
    debug(`skip: no safe python found for ${root}`, env);
    return { action: 'skip', root, reason: 'no-python' };
  }
  const childEnv = buildChildEnv(root, env);
  try {
    execFileSync(python, [entry, '--hook'], {
      cwd: root,
      input: rawPayload !== undefined ? rawPayload : JSON.stringify(input || {}),
      encoding: 'utf8',
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: opts.timeoutMs || 30_000,
      windowsHide: true,
    });
    debug(`ok: ${root}`, env);
    return { action: 'ran', root, exitCode: 0 };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      debug(`skip: python not found (${error.message})`, env);
      return { action: 'skip', root, reason: 'no-python' };
    }
    const output = `${(error && error.stdout) || ''}${(error && error.stderr) || ''}`.trim();
    debug(`fail: ${root}\n${output}`, env);
    return { action: 'failed', root, output, exitCode: 2 };
  }
}

module.exports = {
  TRUST_SCHEMA,
  SCAN_DIRS,
  ENTRY_CANDIDATES,
  EDIT_TOOLS,
  debug,
  canonicalPath,
  rootKey,
  isWithin,
  isSafeRel,
  sha256FileNormalized,
  closureState,
  trustFileFromEnv,
  loadTrustStore,
  verifyTrust,
  findProjectRoot,
  entryFile,
  hasEditInput,
  extractEditPaths,
  resolvePostToolUseRoot,
  resolvePython,
  buildChildEnv,
  evaluatePostToolUse,
};

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', () => {
    try {
      let input = {};
      try {
        input = JSON.parse(raw || '{}');
      } catch {
        input = {};
      }
      const result = evaluatePostToolUse(input, raw);
      if (result.action === 'untrusted') {
        const shown = (result.differences || []).slice(0, 3).join('；');
        const more = (result.differences || []).length > 3 ? '；…' : '';
        process.stderr.write(
          `[docgov] 未执行自动体检：未信任或可执行闭包已变化（${result.reason}`
          + `${shown ? `：${shown}${more}` : ''}）：${result.root}\n`
          + `  请由用户本人确认：python docgov.py agent-hook trust check "${result.root}"`
          + ` / trust add "${result.root}"\n`,
        );
        process.exit(0);
      }
      if (result.action === 'failed') {
        if (result.output) process.stderr.write(`${result.output}\n`);
        process.stderr.write('文档体检未通过：先修再继续（PostToolUse 自动检查）。\n');
        process.exit(2);
      }
      process.exit(0);
    } catch (error) {
      debug(`error: ${error && error.message}`);
      process.exit(0);
    }
  });
}
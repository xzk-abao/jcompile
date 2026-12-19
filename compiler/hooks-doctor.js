#!/usr/bin/env node
'use strict';

// 只读配置并检查命令指向的文件，不执行 hook。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const hosts = ['claude', 'codex', 'dsh'];
const repo = path.resolve(process.env.JCOMPILE_REPO || path.join(__dirname, '..'));

function wslPath(file) {
  return file.replace(/\\/g, '/')
    .replace(/^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+\//i, '/')
    .replace(/^([a-z]):\//i, (_, drive) => '/mnt/' + drive.toLowerCase() + '/');
}

function localPath(file) {
  if (process.platform === 'win32') return file.replace(/^\/mnt\/([a-z])\//i, '$1:/');
  return wslPath(file);
}

function readConfig(file) {
  const bytes = fs.readFileSync(localPath(file));
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

const WSL_UNC_ROOTS = ['\\\\wsl.localhost\\', '\\\\wsl$\\'];

// 新机器无 targets.local.json 时定位唯一 DSH 配置：当前用户默认路径永远优先，
// 发现多个候选不猜，由 resolveDshConfig 告警回落。Node 枚举 UNC 根在部分系统
// 返回 ENOENT，枚举不到发行版时回退 wsl -l -q（输出为 UTF-16LE，按字节解码）。
function parseWslDistroList(text) {
  return String(text || '').replace(/^﻿/, '').replace(/\0/g, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

function wslDistroNames() {
  try {
    const r = spawnSync('wsl', ['-l', '-q'], { windowsHide: true, timeout: 10000 });
    if (r.status !== 0 || !r.stdout || !r.stdout.length) return [];
    return parseWslDistroList(new TextDecoder('utf-16le').decode(r.stdout));
  } catch {
    return [];
  }
}

// wsl$ 与 wsl.localhost 是同一发行版的两个入口；仅归一首段（host/盘符大小写），
// 其余路径段在 WSL 文件系统中区分大小写，保留原样避免误去重。
function uncDedupeKey(real) {
  const parts = String(real).split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return String(real);
  const first = parts[0].toLowerCase();
  parts[0] = ['wsl.localhost', 'wsl$'].includes(first) ? 'wsl.localhost' : first;
  return parts.join('/');
}

function discoverDshConfig(roots) {
  const explicit = roots !== undefined;
  const found = [];
  const seen = new Set();
  const add = (file) => {
    try {
      if (!fs.statSync(file).isFile()) return;
      const key = uncDedupeKey(fs.realpathSync.native(file));
      if (seen.has(key)) return;
      seen.add(key);
      found.push(file);
    } catch { /* 不存在或不可达跳过 */ }
  };
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const scanBase = (base) => {
    const homes = [];
    const homeDir = path.join(base, 'home');
    let users = [];
    try { users = fs.readdirSync(homeDir); } catch { users = []; }
    for (const user of users) {
      const p = path.join(homeDir, user);
      if (isDir(p)) homes.push(p);
    }
    homes.push(path.join(base, 'root'));
    for (const h of homes) add(path.join(h, '.config', 'jcompile', 'dsh-hooks.json'));
  };
  let enumerated = false;
  for (const root of roots ?? WSL_UNC_ROOTS) {
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const base = path.join(root, name);
      if (!isDir(base)) continue;
      enumerated = true;
      scanBase(base);
    }
  }
  if (!explicit && !enumerated && process.platform === 'win32') {
    for (const name of wslDistroNames()) {
      for (const root of WSL_UNC_ROOTS) scanBase(path.join(root, name));
    }
  }
  return found;
}

function resolveDshConfig(home, localFile = path.join(__dirname, 'targets.local.json'), warnings = [], discover = discoverDshConfig) {
  const own = path.join(home, '.config', 'jcompile', 'dsh-hooks.json');
  // WSL 只读当前发行版的 home，不能把另一发行版的 UNC 当作相对路径。
  if (process.platform !== 'win32' || fs.statSync(own, { throwIfNoEntry: false })) return own;
  let explicit = null;
  try {
    const file = readConfig(localFile)?.dsh_hooks;
    if (typeof file === 'string' && file.trim() && path.isAbsolute(file.trim())) explicit = file.trim();
    else warnings.push('targets.local.json 缺少绝对路径 dsh_hooks，将尝试自动发现 WSL 配置');
  } catch (err) {
    if (err.code !== 'ENOENT') warnings.push('targets.local.json 读取或解析失败，将尝试自动发现 WSL 配置');
  }
  if (explicit) return explicit;
  let candidates = [];
  try {
    candidates = discover();
  } catch {
    candidates = [];
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) warnings.push('发现多个 WSL DSH 配置，请用 JCOMPILE_DSH_HOOKS 指定：' + candidates.join('；'));
  return own;
}

function effectiveCommand(handler, windows) {
  return windows ? handler?.commandWindows ?? handler?.command_windows ?? handler?.command : handler?.command;
}

function commands(hooks, windows) {
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw Error('缺少有效的 hooks 对象');
  const entries = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) throw Error(event + ' 事件组应为数组');
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) throw Error(event + ' 组内 hooks 应为数组');
      if (group.matcher != null && typeof group.matcher !== 'string') throw Error(event + ' matcher 应为字符串');
      for (const handler of group.hooks) {
        const raw = effectiveCommand(handler, windows);
        if (typeof raw !== 'string') {
          if (!handler?.type || handler.type === 'command') throw Error(event + ' 缺少有效命令');
          continue;
        }
        if (handler.args != null && (!Array.isArray(handler.args) || handler.args.some(a => typeof a !== 'string'))) {
          throw Error(event + ' args 应为字符串数组');
        }
        const command = [raw.trim(), ...(handler.args || []).map(arg => '"' + arg + '"')].join(' ');
        // 收集所有 JS 引用，避免包装命令的第一个参数掩盖后续挂载。
        for (const m of command.matchAll(/"([^"]+\.js)"|'([^']+\.js)'|([^\s"';&|]+\.js)(?=$|[\s"';&|])/gi)) {
          const file = m[1] ?? m[2] ?? m[3];
          entries.push({ event, matcher: group.matcher ?? null, command, handler, file, script: path.win32.basename(file) });
        }
      }
    }
  }
  return entries;
}

function canonical(file) {
  const real = fs.realpathSync.native(localPath(file));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function checkHook(target, { id, event, script, timeout, targets }, entries) {
  const result = { id, event, script };
  const expected = targets[target];
  const matches = entries.filter(e => e.event === event && e.script === script);
  if (!matches.length) return { ...result, status: 'FAIL', reason: '未接线' };
  if (matches.length > 1) return { ...result, status: 'FAIL', reason: '重复挂载 ' + matches.length + ' 次' };
  const { matcher, command, handler, file } = matches[0];
  const normalize = m => target === 'codex' ? m ?? '*' : m;
  const errors = [];
  if (normalize(matcher) !== normalize(expected.matcher)) {
    errors.push('matcher 期望 ' + normalize(expected.matcher) + '，实际 ' + normalize(matcher));
  }
  const limit = expected.timeout ?? timeout;
  if (handler.timeout !== limit) errors.push('timeout 期望 ' + (limit ?? '省略') + '，实际 ' + (handler.timeout ?? '省略'));
  if (handler.type !== 'command' || (handler.async ?? false) !== false) errors.push('要求同步 command');
  const prefix = expected.env_prefix || '';
  if (!command.startsWith(prefix)) errors.push('缺少命令前缀 ' + prefix.trim());
  const node = command.slice(prefix.length);
  const invocation = /^node\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/.exec(node);
  if (!invocation || (invocation[1] || invocation[2] || invocation[3]) !== file) {
    errors.push('命令应直接通过 node 执行该脚本');
  }
  // Windows DSH 用 Windows node 运行，脚本路径可以是盘符路径；Linux/WSL 要求 POSIX 绝对路径。
  const dshPathOk = process.platform === 'win32'
    ? (path.win32.isAbsolute(file) || file.startsWith('/')) && !file.includes('\\')
    : file.startsWith('/') && !file.includes('\\');
  if (target === 'dsh' ? !dshPathOk : !path.win32.isAbsolute(file)) {
    errors.push('宿主脚本路径无效');
  }
  try {
    if (!fs.statSync(localPath(file), { throwIfNoEntry: false })?.isFile()) errors.push('脚本不存在或不是文件 ' + file);
    else if (canonical(file) !== canonical(path.join(repo, script))) errors.push('未指向仓库脚本 ' + script);
  } catch (err) {
    errors.push('无法核实脚本 ' + file + ' (' + err.code + ')');
  }
  return errors.length ? { ...result, status: 'FAIL', reason: errors.join('，') } : { ...result, status: 'PASS' };
}

function loadManifest() {
  const manifest = readConfig(path.join(__dirname, 'hooks.manifest.json'));
  if (manifest.schema_version !== 1 || !Array.isArray(manifest.hooks)) throw Error('清单版本或结构错误');
  const ids = new Set();
  const pairs = new Set();
  for (const { id, event, script, targets, timeout, failure_policy } of manifest.hooks) {
    const pair = event + '/' + script;
    if (!id || !event || !/^[\w-]+\.js$/.test(script) || ids.has(id) || pairs.has(pair)) throw Error('清单条目无效或重复 ' + pair);
    if (failure_policy !== 'open' && failure_policy !== 'closed') throw Error('清单 failure_policy 必须是 open|closed ' + id);
    if (id === 'pretool-shell' && failure_policy !== 'closed') throw Error('安全检查入口 pretool-shell 必须 fail-closed');
    ids.add(id);
    pairs.add(pair);
    if (!Object.keys(targets).length) throw Error('清单缺少 target ' + id);
    for (const [name, spec] of Object.entries(targets)) {
      const limit = spec.timeout ?? timeout;
      const prefix = name === 'dsh' && event === 'Stop' ? 'JCOMPILE_HOST=dsh ' : undefined;
      if (!hosts.includes(name) || !(spec.matcher === null || typeof spec.matcher === 'string')
          || spec.env_prefix !== prefix || (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0))) {
        throw Error('清单 target 无效 ' + id + '/' + name);
      }
    }
  }
  for (const name of hosts) if (!manifest.hooks.some(h => h.targets[name])) throw Error('清单缺少宿主 ' + name);
  return manifest;
}

function checkTarget(target, file, manifest = loadManifest(), options = {}) {
  try {
    if (!hosts.includes(target)) throw Error('未知宿主');
    const config = readConfig(file);
    if (config?.disableAllHooks === true) throw Error('disableAllHooks 已启用');
    const windows = target === 'codex' && (process.platform === 'win32' || /^\/mnt\/[a-z]\//i.test(file));
    const entries = commands(config?.hooks, windows);
    const expected = manifest.hooks.filter(h => h.targets[target]);
    const checks = expected.map(h => checkHook(target, h, entries));
    const scripts = new Set(manifest.hooks.map(h => h.script.toLowerCase()));
    for (const name of fs.readdirSync(repo)) {
      if (/\.js$/i.test(name) && !name.startsWith('test-')) scripts.add(name.toLowerCase());
    }
    for (const e of entries) {
      if (expected.some(h => h.event === e.event && h.script === e.script)) continue;
      // 只管清单入口和本仓库脚本，允许其它独立 hook 共存。
      const dir = path.dirname(localPath(e.file));
      let managed = scripts.has(e.script.toLowerCase());
      try { managed ||= path.isAbsolute(dir) && canonical(dir) === canonical(repo); } catch { /* 外部目录可能不可见 */ }
      if (managed) checks.push({ event: e.event, script: e.script, status: 'FAIL', reason: '清单外接线' });
    }
    if (target === 'dsh') {
      for (const script of manifest.unsupported_on_dsh) {
        checks.push(entries.some(e => e.script.toLowerCase() === script.toLowerCase())
          ? { script, status: 'FAIL', reason: 'DSH 不应单独挂载 Stop 子模块' }
          : { script, status: 'UNSUPPORTED', reason: 'DSH 缺少回复校验所需字段' });
      }
    }
    const status = checks.some(c => c.status === 'FAIL') ? 'FAIL' : 'PASS';
    const result = { file, status, checks };
    if (options.includeHooks) result.hooks = config.hooks;
    return result;
  } catch (err) {
    // settings 可能含敏感值，解析错误只展示位置，不回显配置片段。
    const location = err.message.match(/position \d+(?: \(line \d+ column \d+\))?/i);
    const reason = err instanceof SyntaxError ? 'JSON 解析失败 ' + (location?.[0] || '（格式无效）') : err.message;
    return { file, status: 'FAIL', reason };
  }
}

function runTargets(files, { target = 'all', includeHooks = false, manifest = loadManifest() } = {}) {
  const names = target === 'all' ? hosts : [target];
  const targets = {};
  for (const name of names) {
    if (!Object.hasOwn(files, name)) throw Error('--target 只支持 all|claude|codex|dsh');
    targets[name] = checkTarget(name, files[name], manifest, { includeHooks });
  }
  return targets;
}

module.exports = { checkTarget, runTargets, loadManifest, wslPath, resolveDshConfig, discoverDshConfig, wslDistroNames, parseWslDistroList, uncDedupeKey, effectiveCommand, localPath };

function main() {
  const { values } = parseArgs({ options: {
    target: { type: 'string', default: 'all' },
    'claude-settings': { type: 'string' },
    'codex-hooks': { type: 'string' },
    'dsh-config': { type: 'string' },
    json: { type: 'boolean' }
  } });
  const home = os.homedir();
  const warnings = [];
  const files = {
    claude: values['claude-settings'] || process.env.JCOMPILE_SETTINGS || path.join(home, '.claude', 'settings.json'),
    codex: values['codex-hooks'] || process.env.JCOMPILE_CODEX_HOOKS || path.join(home, '.codex', 'hooks.json'),
    dsh: values['dsh-config'] || process.env.JCOMPILE_DSH_HOOKS || (['all', 'dsh'].includes(values.target) && resolveDshConfig(home, undefined, warnings))
  };
  const targets = runTargets(files, { target: values.target });
  if (values.json) {
    console.log(JSON.stringify({ targets, warnings }, null, 2));
  } else {
    for (const warning of warnings) console.error('WARN', warning);
    for (const [name, result] of Object.entries(targets)) {
      console.log([result.status, name, result.file, result.reason].filter(Boolean).join(' '));
      for (const check of result.checks || []) {
        console.log('  ' + [check.status, check.event, check.script, check.reason].filter(Boolean).join(' '));
      }
    }
  }
  return Object.values(targets).some(t => t.status !== 'PASS') ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ status: 'FAIL', reason: err.message }));
    else console.error('FAIL', err.message);
    process.exitCode = 2;
  }
}

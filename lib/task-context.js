#!/usr/bin/env node
/**
 * 任务上下文引擎共用部分（inject-task-context.js 与 record-task-usage.js 共用）。
 * 作用域：全局引擎只按 cwd 解析当前项目根，读该项目本地任务索引（规则与表格都在索引页里）；
 * 无本地索引不注入，绝不回退读其它项目的索引。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_TYPES = 2;
const MAX_INDEX_BYTES = 512 * 1024;
const MAX_CONTRACT_BYTES = 512 * 1024;
const MAX_MATCH_RULES = 100;
const MAX_PATTERN_CHARS = 300;
const MAX_MATCH_PROMPT_CHARS = 10000;
const MAX_CONTEXT_CHARS = 6000;
const MAX_CELL_CHARS = 1000;
const { STATE_DIR } = require('./state-dir');
const STATE_RETENTION_MS = 7 * 86400000;
const USAGE_LOG = path.join(STATE_DIR, 'usage.jsonl');

// 项目根识别：最近的显式治理根（contract.yaml，或非 delta 的根 AGENTS.md）。
// CLAUDE.md / .git / .claude 不算根：子仓与子目录可以有各自的 CLAUDE.md 与 .git，但仍隶属外层项目根。
const ROOT_CONTRACTS = ['contract.yaml', 'AGENTS.md'];
const DELTA_AGENTS_RE = /^父契约\s*[：:]/;
const INDEX_POINTER_RE = /^[ \t>*-]*任务类型索引\s*[：:]\s*(?:`([^`\n]+)`|([^\s`，,。;；]+))/gm;
const INDEX_CANDIDATES = [
  '任务类型-制度索引.md',
  'docs/任务类型-制度索引.md',
  'docs/guides/任务类型-制度索引.md',
];

// 会话摘要、Stop 钩子反馈、技能正文、子 Agent 回传由 lib/system-echo.js 统一过滤
const { ORCA_INJECTED, SYSTEM_ECHO, SYSTEM_ECHO_ANY, cleanPrompt, isSystemEchoPrompt } = require('./system-echo');

function realPathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isDeltaAgents(file) {
  try {
    const dir = path.dirname(file);
    const realDir = realPathOrNull(dir);
    const real = realPathOrNull(file);
    if (!realDir || !real || !isInsideDir(realDir, real)) return false;
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > MAX_CONTRACT_BYTES) return false;
    const head = fs.readFileSync(real, 'utf8').replace(/^﻿/, '').trimStart().slice(0, 4096);
    return DELTA_AGENTS_RE.test(head);
  } catch {
    return false; // 读不到仍按根契约处理，避免向上借到外层索引
  }
}

function isProjectRootDir(dir) {
  try {
    if (fs.statSync(path.join(dir, 'contract.yaml')).isFile()) return true;
  } catch {
    // 继续看 AGENTS.md
  }
  try {
    const agents = path.join(dir, 'AGENTS.md');
    if (fs.statSync(agents).isFile() && !isDeltaAgents(agents)) return true;
  } catch {
    // 无根契约
  }
  return false;
}

function realPathOf(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return p;
  }
}

// 从 cwd 逐级向上找最近的显式治理根（中间可隔普通目录；嵌套独立项目按最近根边界归属）。
// 先解析真实路径：经 junction/符号链接进入项目时与物理路径找到同一个根。
function findProjectRoot(cwd) {
  if (!cwd) return null;
  let dir = realPathOf(path.resolve(String(cwd)));
  for (;;) {
    if (isProjectRootDir(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isInsideDir(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// 项目归属键：最近的显式治理根；无显式根时退回规范化 cwd（隔离不可靠时宁可分开，不合并）。
// 只接受绝对路径：相对路径依赖进程 cwd，会让同一次调用归属摇摆。
// 先解析真实路径再找根：junction/符号链接指向项目子目录时与物理路径归到同一个键。
function canonicalProjectPath(cwd) {
  if (!cwd) return null;
  const raw = String(cwd);
  if (!path.isAbsolute(raw)) return null;
  const resolved = realPathOf(path.resolve(raw));
  const root = findProjectRoot(resolved) || resolved;
  const real = realPathOf(root);
  let normalized = real.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
    if (/^[a-z]:\/$/.test(normalized)) return normalized;
  }
  normalized = normalized.replace(/\/+$/, '');
  return normalized || '/';
}

function projectKey(cwd) {
  const canonical = canonicalProjectPath(cwd);
  if (!canonical) return null;
  const hash = crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 12);
  const base = canonical.split('/').filter(Boolean).pop() || 'root';
  const slug = base.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'project';
  return `${slug}-${hash}`;
}

// 免备份授权两端只信 hook 明示的现存目录。项目边界覆盖值不代表调用者所在项目。
function deleteProjectKey(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  try {
    const real = fs.realpathSync.native(cwd);
    return fs.statSync(real).isDirectory() ? projectKey(real) : null;
  } catch {
    return null;
  }
}

function projectStateDir(cwd) {
  const key = projectKey(cwd);
  return key ? path.join(STATE_DIR, 'projects', key) : null;
}

function readIndexPointers(root, realRoot) {
  const pointers = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const abs = path.join(root, name);
    let text;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_CONTRACT_BYTES) continue;
      const real = fs.realpathSync(abs);
      if (!isInsideDir(realRoot, real)) continue;
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    INDEX_POINTER_RE.lastIndex = 0;
    let m;
    while ((m = INDEX_POINTER_RE.exec(text))) pointers.push((m[1] || m[2] || '').trim());
  }
  return pointers;
}

function readTaskIndexFile(indexPath, projectRoot) {
  if (!indexPath || !projectRoot) return '';
  try {
    const st = fs.statSync(indexPath);
    if (!st.isFile() || st.size > MAX_INDEX_BYTES) return '';
    const realRoot = realPathOrNull(projectRoot);
    const real = fs.realpathSync(indexPath);
    if (!realRoot || !isInsideDir(realRoot, real)) return '';
    return fs.readFileSync(indexPath, 'utf8');
  } catch {
    return '';
  }
}

// 返回 { projectRoot, indexPath }；无项目根或无本地索引时对应字段为 null。
function resolveTaskIndex(cwd) {
  const projectRoot = findProjectRoot(cwd);
  if (!projectRoot) return { projectRoot: null, indexPath: null };
  const realRoot = realPathOrNull(projectRoot);
  if (!realRoot) return { projectRoot, indexPath: null };
  const candidates = [...new Set([...readIndexPointers(projectRoot, realRoot), ...INDEX_CANDIDATES])];
  for (const rel of candidates) {
    if (!rel || path.isAbsolute(rel)) continue;
    const abs = path.resolve(projectRoot, rel);
    if (!isInsideDir(projectRoot, abs)) continue;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_INDEX_BYTES) continue;
      // 软链接指到项目外也不认（防借指针读别处索引）
      if (!isInsideDir(realRoot, fs.realpathSync(abs))) continue;
      return { projectRoot, indexPath: abs };
    } catch {
      // 不可读或不存在，试下一个候选
    }
  }
  return { projectRoot, indexPath: null };
}

// 项目索引可能来自不受信任的项目：长度/规则数/嵌套量词/flag 白名单受限，避免慢正则
function looksUnsafeRegex(src) {
  if (/\\[1-9]/.test(src)) return true;
  return /\((?:\?:)?[^()]*[+*{][^()]*\)\s*(?:[+*]|\{\d*,?\d*\})/.test(src);
}

// 索引页 `## 匹配规则` 下的 ```task-match 代码块：每行 `任务类型 :: 正则`，顺序即优先级。
// 正则支持 JS 字面量 `/.../flags`（缺省 i）或裸 pattern（按 i 编译）。
function parseMatchRules(md) {
  const lines = String(md || '').split(/\r?\n/);
  let inSection = false;
  let inOtherFence = false;
  let block = null;
  for (const raw of lines) {
    const stripped = raw.trim();
    if (block !== null) {
      if (/^```/.test(stripped)) break;
      block.push(raw);
      continue;
    }
    if (inOtherFence) {
      if (/^```/.test(stripped)) inOtherFence = false;
      continue;
    }
    if (/^```/.test(stripped)) {
      if (inSection && stripped === '```task-match') block = [];
      else inOtherFence = true;
      continue;
    }
    if (/^##\s/.test(raw)) {
      inSection = stripped === '## 匹配规则';
      continue;
    }
  }
  if (block === null) return [];
  const rules = [];
  for (const raw of block) {
    if (rules.length >= MAX_MATCH_RULES) break;
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const sep = line.indexOf('::');
    if (sep <= 0) continue;
    const type = line.slice(0, sep).trim();
    const src = line.slice(sep + 2).trim();
    if (!type || !src) continue;
    if (src.length > MAX_PATTERN_CHARS) continue;
    const lit = src.match(/^\/(.*)\/([a-z]*)$/);
    const pattern = lit ? lit[1] : src;
    const flags = lit ? lit[2] || 'i' : 'i';
    if (!/^[ims]*$/.test(flags) || looksUnsafeRegex(pattern)) continue;
    let re;
    try {
      re = new RegExp(pattern, flags);
    } catch {
      continue; // 坏正则跳过单条，别让整页失效（一致性由 check_task_index.py 兜底）
    }
    rules.push({ type, re });
  }
  return rules;
}

function matchTypes(prompt, rules) {
  const matched = [];
  const input = String(prompt || '').slice(0, MAX_MATCH_PROMPT_CHARS);
  for (const rule of rules || []) {
    if (rule.re.test(input) && !matched.includes(rule.type)) matched.push(rule.type);
    if (matched.length >= MAX_TYPES) break;
  }
  return matched;
}

function parseRows(md) {
  const rows = [];
  const lines = md.split(/\r?\n/);
  let inTable = false;
  let inFence = false;
  for (const line of lines) {
    const stripped = line.trim();
    if (/^```/.test(stripped)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^##\s*索引表/.test(line)) {
      inTable = true;
      continue;
    }
    if (inTable && /^##\s/.test(line)) break;
    if (!inTable || !stripped.startsWith('|')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 4 || cells[0] === '任务类型' || /^[-: ]+$/.test(cells[0])) continue;
    rows.push({
      type: cells[0],
      ins: cells[1],
      incidents: cells[2].replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'),
      acceptance: cells[3],
    });
  }
  return rows;
}

function clipCell(value, max) {
  const s = String(value || '');
  return s.length > max ? `${s.slice(0, max)}…[截断]` : s;
}

function buildContext(rows, matched, indexPath) {
  const lines = [`📋 任务上下文卡（源：${indexPath}）：`];
  for (const type of matched) {
    const row = rows.find((r) => r.type === type);
    if (!row) continue;
    lines.push(`【${clipCell(row.type, 120)}】`);
    lines.push(`制度：${clipCell(row.ins, MAX_CELL_CHARS)}`);
    if (row.incidents && row.incidents !== '—' && row.incidents !== '-') {
      // 长清单按标题回查，保留制度与验收的上下文预算。
      lines.push(row.incidents.length > 96 ? '事故归档：见源索引同名行' : `事故归档：${row.incidents}`);
    }
    lines.push(`验收标准（结果证据）：${clipCell(row.acceptance, MAX_CELL_CHARS)}`);
  }
  if (lines.length === 1) return '';
  const out = lines.join('\n');
  return out.length > MAX_CONTEXT_CHARS ? `${out.slice(0, MAX_CONTEXT_CHARS)}\n…[上下文超长已截断]` : out;
}

function stateKey(session) {
  return String(session || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
}

// 子会话/Codex/DSH 可能不传 session_id：先回退环境变量，再回退 turn_id，避免每轮唯一 turn_id 冲掉会话
function sessionOf(input) {
  return String(
    (input && input.session_id) || process.env.CLAUDE_CODE_SESSION_ID || (input && input.turn_id) || 'default',
  );
}

// 任务状态同时绑定项目与会话：同名会话跨项目、或缺少绝对 cwd 时不共用一份文件。
function taskStatePath(session, cwd) {
  const sid = String(session || '');
  if (!sid || sid === 'default') return null;
  const key = projectKey(cwd);
  if (!key) return null;
  const digest = crypto.createHash('sha256').update(JSON.stringify([key, sid])).digest('hex').slice(0, 32);
  return path.join(STATE_DIR, `taskctx-${digest}.json`);
}

function saveTaskState(session, data, cwd) {
  const file = taskStatePath(session, cwd || data?.cwd || data?.project);
  if (!file) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  }
  const cutoff = Date.now() - STATE_RETENTION_MS;
  for (const f of fs.readdirSync(STATE_DIR)) {
    if (!f.startsWith('taskctx-')) continue;
    const p = path.join(STATE_DIR, f);
    try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* 忽略单个文件 */ }
  }
}

function readTaskState(session, cwd) {
  const file = taskStatePath(session, cwd);
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  MAX_TYPES,
  STATE_DIR,
  ROOT_CONTRACTS,
  INDEX_CANDIDATES,
  SYSTEM_ECHO,
  isSystemEchoPrompt,
  USAGE_LOG,
  findProjectRoot,
  canonicalProjectPath,
  projectKey,
  deleteProjectKey,
  projectStateDir,
  resolveTaskIndex,
  readTaskIndexFile,
  parseMatchRules,
  matchTypes,
  sessionOf,
  cleanPrompt,
  parseRows,
  buildContext,
  stateKey,
  taskStatePath,
  saveTaskState,
  readTaskState,
};

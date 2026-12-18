#!/usr/bin/env node
/**
 * /retro 复盘用的会话摘要器（只读，不写任何文件）。
 *
 * 用法：
 *   node retro-digest.js --which [--session <id>] [--cwd <dir>]   只打印定位到的 transcript 路径
 *   node retro-digest.js [<transcript.jsonl>] [--session <id>] [--max-chars N]
 *
 * 定位：显式路径 > 会话 id（--session，或未显式指定 --cwd 时的 CLAUDE_CODE_SESSION_ID）>
 *       当前项目（--cwd 或进程 cwd 的最近显式治理根）的最新会话文件；
 *       无会话 id 时只选当前项目的 transcript，不跨项目取最新。
 * 支持 Claude Code transcript JSONL 与 Codex rollout JSONL（尽力而为）。
 * 只提取人类用户消息与助手可见文本，不输出 thinking / tool_use / 工具结果。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redact } = require('./lib/redact');
const { findProjectRoot, projectKey } = require('./lib/task-context');

const HOME = os.homedir();
const CLAUDE_PROJECTS = process.env.CLAUDE_PROJECTS_DIR || path.join(HOME, '.claude', 'projects');
const CODEX_SESSIONS = process.env.CODEX_SESSIONS_DIR || path.join(HOME, '.codex', 'sessions');
const MAX_CHARS_DEFAULT = 60000;
const MAX_USER_CHARS = 1200;
const MAX_ASSISTANT_CHARS = 600;

const SKIP_CODEX_PREFIX = /^\s*(# AGENTS\.md instructions|<environment_context>|<user_instructions>|<permissions|<hook_prompt)/;
const CLAUDE_SYSTEM_TEXT = /^\s*(?:<(?:system-reminder|local-command-caveat|local-command-stdout|command-name|command-message|command-args|ide_opened_file|ide_selection|user-prompt-submit-hook|task-notification|hook_prompt)\b|This session is being continued from a previous conversation\b|Caveat: The messages below were generated)/;

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'subagents') continue; // 子 Agent transcript 不是用户会话
      walk(p, out);
    } else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
}

function readFirstLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.slice(0, n).toString('utf8').split(/\r?\n/)[0] || '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
  }
}

function encodedProjectDir(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function samePath(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function claudeProjectDirsForCwd(cwd) {
  const resolved = path.resolve(cwd);
  const root = findProjectRoot(resolved);
  const paths = root ? [root] : [];
  if (!paths.some((p) => samePath(p, resolved))) paths.push(resolved);
  return [...new Set(paths.map((p) => encodedProjectDir(p)))];
}

function transcriptCwd(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.slice(0, n).toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o.cwd === 'string' && o.cwd) return o.cwd;
      } catch {
        /* 截断行或非 JSON 行跳过 */
      }
    }
  } catch {
    /* 读失败按无 cwd 处理 */
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
  }
  return '';
}

function candidateDirsForCwd(cwd) {
  return claudeProjectDirsForCwd(cwd).map((enc) => path.resolve(CLAUDE_PROJECTS, enc));
}

function isUnderAnyDir(file, dirs) {
  const norm = (p) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const f = norm(file);
  return dirs.some((d) => {
    const nd = norm(d);
    return f === nd || f.startsWith(`${nd}${path.sep}`);
  });
}

function claudeProjectMatch(file, targetKey, dirs) {
  const inCandidates = isUnderAnyDir(file, dirs);
  const fileCwd = transcriptCwd(file);
  if (fileCwd && targetKey) {
    const fileKey = projectKey(fileCwd);
    if (fileKey && fileKey !== targetKey) return false;
    return Boolean(fileKey) || inCandidates;
  }
  return inCandidates;
}

function newestClaudeForCwd(cwd) {
  const targetKey = projectKey(cwd);
  const dirs = candidateDirsForCwd(cwd);
  const all = [];
  walk(CLAUDE_PROJECTS, all);
  const files = [];
  for (const p of all) {
    try { files.push({ p, m: fs.statSync(p).mtimeMs }); } catch { /* 忽略单个文件 */ }
  }
  files.sort((a, b) => b.m - a.m);
  for (const f of files) {
    // 编码目录可能碰撞（如 a/b 与 a-b），有 cwd 字段时必须校验项目归属；
    // 其他目录里的文件按 transcript cwd 的 projectKey 认领，覆盖 junction/别名路径启动的会话。
    if (claudeProjectMatch(f.p, targetKey, dirs)) return f;
  }
  return null;
}

function findClaudeSessionInProject(session, cwd) {
  const targetKey = projectKey(cwd);
  const dirs = candidateDirsForCwd(cwd);
  const all = [];
  walk(CLAUDE_PROJECTS, all);
  const matches = all.filter(
    (p) => path.basename(p) === `${session}.jsonl` && claudeProjectMatch(p, targetKey, dirs),
  );
  return newestOf(matches);
}

function newestOf(files) {
  let best = '';
  let bestM = -1;
  for (const p of files) {
    try {
      const m = fs.statSync(p).mtimeMs;
      if (m > bestM) {
        best = p;
        bestM = m;
      }
    } catch {
      /* 忽略单个文件 */
    }
  }
  return best;
}

function codexSessionMeta(file) {
  try {
    const o = JSON.parse(readFirstLine(file));
    if (o && o.type === 'session_meta' && o.payload) return o.payload;
  } catch {
    /* 非 Codex rollout 或首行损坏 */
  }
  return null;
}

function newestCodexForCwd(cwd) {
  const key = projectKey(cwd);
  if (!key) return null;
  const all = [];
  walk(CODEX_SESSIONS, all);
  let best = null;
  for (const p of all) {
    const meta = codexSessionMeta(p);
    if (!meta || !meta.cwd) continue;
    if (meta.source && meta.source.subagent) continue;
    if (projectKey(meta.cwd) !== key) continue;
    try {
      const m = fs.statSync(p).mtimeMs;
      if (!best || m > best.m) best = { p, m };
    } catch {
      /* 忽略单个文件 */
    }
  }
  return best;
}

function codexMetaIsSubagent(meta) {
  return Boolean(meta && meta.source && meta.source.subagent);
}

function findCodexSessionInProject(session, cwd) {
  const key = projectKey(cwd);
  if (!key) return '';
  const all = [];
  walk(CODEX_SESSIONS, all);
  const matches = all.filter((p) => {
    if (!path.basename(p).includes(session)) return false;
    const meta = codexSessionMeta(p);
    if (!meta || !meta.cwd) return false;
    if (codexMetaIsSubagent(meta)) return false;
    return projectKey(meta.cwd) === key;
  });
  return newestOf(matches);
}

function findCodexSessionGlobal(session) {
  const all = [];
  walk(CODEX_SESSIONS, all);
  const matches = all.filter((p) => {
    if (!path.basename(p).includes(session)) return false;
    return !codexMetaIsSubagent(codexSessionMeta(p));
  });
  return newestOf(matches);
}

function resolveTranscript({ explicit, session, cwd, sessionFromEnv }) {
  if (explicit) return path.resolve(explicit);
  if (session) {
    if (cwd) {
      const scopedClaude = findClaudeSessionInProject(session, cwd);
      if (scopedClaude) return scopedClaude;
      if (!sessionFromEnv) {
        const scopedCodex = findCodexSessionInProject(session, cwd);
        if (scopedCodex) return scopedCodex;
      }
    }
    // 环境变量推导的当前会话只认当前项目；找不到按无会话处理，避免回退取到别项目
    if (!sessionFromEnv) {
      const claude = [];
      walk(CLAUDE_PROJECTS, claude);
      const hit = newestOf(claude.filter((p) => path.basename(p) === `${session}.jsonl`));
      if (hit) return hit;
      const hitCodex = findCodexSessionGlobal(session);
      if (hitCodex) return hitCodex;
      return '';
    }
  }
  if (!cwd) return '';
  const claude = newestClaudeForCwd(cwd);
  const codex = newestCodexForCwd(cwd);
  if (claude && codex) return claude.m >= codex.m ? claude.p : codex.p;
  return (claude && claude.p) || (codex && codex.p) || '';
}

function clip(text, max) {
  const s = String(text || '').trim();
  return s.length > max ? `${s.slice(0, max)}…[截断 ${s.length - max} 字]` : s;
}

function isClaudeHuman(o) {
  if (o.isMeta === true) return false;
  const kind = o.origin && typeof o.origin === 'object' ? o.origin.kind : null;
  if (kind === 'human' || kind === 'sdk') return true;
  if (kind) return false;
  if (o.turnOrigin === 'human') return true;
  // 无 origin 的 SDK/旧版 CLI 记录：仅在元数据标明外部用户输入时认作人类消息
  if (o.userType === 'external') return true;
  return typeof o.entrypoint === 'string' && /sdk/i.test(o.entrypoint);
}

function readClaude(lines) {
  const msgs = [];
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    if (o.isSidechain) continue;
    if (o.type === 'user') {
      const c = o.message && o.message.content;
      const text =
        typeof c === 'string'
          ? c
          : Array.isArray(c)
            ? c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
            : '';
      if (isClaudeHuman(o) && text.trim() && !CLAUDE_SYSTEM_TEXT.test(text)) {
        msgs.push({ role: '用户', ts: o.timestamp || '', text });
      }
    } else if (o.type === 'assistant') {
      const blocks = (o.message && o.message.content) || [];
      if (!Array.isArray(blocks)) continue;
      const text = blocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      if (text.trim()) msgs.push({ role: '助手', ts: o.timestamp || '', text });
    }
  }
  return msgs;
}

// Codex rollout：response_item.message（role user/assistant），跳过注入的指令块
function readCodex(lines) {
  const msgs = [];
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    if (o.type !== 'response_item') continue;
    const pl = o.payload || {};
    if (pl.type !== 'message') continue;
    const role = pl.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const blocks = Array.isArray(pl.content) ? pl.content : [];
    const text = blocks
      .map((b) => (b && (b.text || (b.type === 'input_text' ? b.text : ''))) || '')
      .join('\n')
      .trim();
    if (!text) continue;
    if (role === 'user' && SKIP_CODEX_PREFIX.test(text)) continue;
    msgs.push({ role: role === 'user' ? '用户' : '助手', ts: o.timestamp || '', text });
  }
  return msgs;
}

function detectCodex(file, lines) {
  for (const line of lines.slice(0, 50)) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    if (o.type === 'session_meta' || o.type === 'response_item' || o.type === 'event_msg' || o.type === 'turn_context' || o.type === 'compacted') return true;
    if (o.type === 'user' || o.type === 'assistant' || o.type === 'system' || o.type === 'summary' || o.type === 'file-history-snapshot' || o.type === 'progress' || o.type === 'queue-operation') return false;
  }
  const norm = path.resolve(file).replace(/\\/g, '/');
  const base = path.resolve(CODEX_SESSIONS).replace(/\\/g, '/');
  const inCodexDir = process.platform === 'win32'
    ? norm.toLowerCase().startsWith(`${base.toLowerCase()}/`)
    : norm.startsWith(`${base}/`);
  return inCodexDir || norm.includes('/.codex/');
}

// 会话路径含用户名与项目目录：只显示相对主目录的路径或文件名
function displayPath(file) {
  const norm = path.resolve(file);
  const home = path.resolve(HOME);
  const rel = path.relative(home, norm);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return '~/' + rel.replace(/\\/g, '/');
  return path.basename(norm);
}

function buildDigest(file, lines, maxChars) {
  const isCodex = detectCodex(file, lines);
  const msgs = isCodex ? readCodex(lines) : readClaude(lines);
  const header = [
    `会话文件：${displayPath(file)}`,
    `格式：${isCodex ? 'Codex rollout' : 'Claude Code transcript'}`,
    `消息数：用户 ${msgs.filter((m) => m.role === '用户').length} / 助手 ${msgs.filter((m) => m.role === '助手').length}`,
    '读取方式：只读摘要；thinking / tool_use / 工具结果已省略。',
    '',
  ].join('\n') + '\n';
  const blocks = msgs.map((m) => {
    const limit = m.role === '用户' ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS;
    return `--- ${m.role} ${m.ts}\n${clip(redact(m.text), limit)}\n`;
  });
  const total = header.length + blocks.reduce((n, b) => n + b.length, 0);
  if (total <= maxChars) return header + blocks.join('');

  // 超长会话保留开头与最近消息：只取开头会让复盘看不到最近发生的纠正/踩坑
  const budget = Math.max(0, maxChars - header.length);
  const headBudget = Math.floor(budget * 0.25);
  let headEnd = 0;
  let headLen = 0;
  while (headEnd < blocks.length && headLen + blocks[headEnd].length <= headBudget) {
    headLen += blocks[headEnd].length;
    headEnd += 1;
  }
  let tailStart = blocks.length;
  let tailLen = 0;
  const tailBudget = budget - headLen;
  while (tailStart > headEnd && tailLen + blocks[tailStart - 1].length <= tailBudget) {
    tailLen += blocks[tailStart - 1].length;
    tailStart -= 1;
  }
  const marker = (omitted) =>
    `…[摘要总字数达到上限，已省略中间 ${omitted} 条消息（保留开头与最近）；可提高 --max-chars 或直接查看会话文件]\n`;
  // 标记本身也占预算；超出时从最近段的最早一条开始丢弃
  while (tailStart < blocks.length || headEnd > 0) {
    const omitted = blocks.length - headEnd - (blocks.length - tailStart);
    const size = header.length + headLen + tailLen + (omitted ? marker(omitted).length : 0);
    if (size <= maxChars) break;
    if (tailStart < blocks.length) {
      tailLen -= blocks[tailStart].length;
      tailStart += 1;
    } else if (headEnd > 0) {
      headEnd -= 1;
      headLen -= blocks[headEnd].length;
    }
  }
  const omitted = blocks.length - headEnd - (blocks.length - tailStart);
  return (
    header +
    blocks.slice(0, headEnd).join('') +
    (omitted ? marker(omitted) : '') +
    blocks.slice(tailStart).join('')
  );
}

function parseArgs(argv) {
  const args = { explicit: '', session: '', sessionFromEnv: false, sessionGiven: false, which: false, maxChars: MAX_CHARS_DEFAULT, cwd: process.cwd() };
  let cwdExplicit = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--which') args.which = true;
    else if (a === '--session') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) { process.stderr.write('--session 缺少会话 id\n'); process.exit(1); }
      args.session = v;
      args.sessionGiven = true;
      i += 1;
    }
    else if (a === '--cwd') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) { process.stderr.write('--cwd 缺少目录\n'); process.exit(1); }
      args.cwd = path.resolve(v);
      cwdExplicit = true;
      i += 1;
    }
    else if (a === '--max-chars') {
      const v = argv[i + 1];
      if (!v || !/^\d+$/.test(v) || Number(v) <= 0) {
        process.stderr.write('--max-chars 缺少正整数\n');
        process.exit(1);
      }
      args.maxChars = Number(v);
      i += 1;
    }
    else if (!a.startsWith('--') && !args.explicit) args.explicit = a;
  }
  // 显式 --cwd 指定了归属时忽略环境变量里的当前会话 id，避免把它当成目标项目的会话
  if (!args.sessionGiven && !cwdExplicit && process.env.CLAUDE_CODE_SESSION_ID) {
    args.session = process.env.CLAUDE_CODE_SESSION_ID;
    args.sessionFromEnv = true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = resolveTranscript(args);
  if (!file) {
    process.stderr.write('未找到会话 transcript（可用参数传路径，或确认当前项目的 ~/.claude/projects 会话文件存在）\n');
    process.exit(1);
  }
  if (args.which) {
    try {
      if (!fs.statSync(file).isFile()) throw new Error('不是文件');
    } catch (err) {
      process.stderr.write(`读取会话文件失败：${err.message}\n`);
      process.exit(1);
    }
    process.stdout.write(`${file}\n`);
    return;
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    process.stderr.write(`读取会话文件失败：${err.message}\n`);
    process.exit(1);
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  process.stdout.write(buildDigest(file, lines, args.maxChars));
}

if (require.main === module) main();

module.exports = { resolveTranscript, readClaude, readCodex, buildDigest };

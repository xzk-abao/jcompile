#!/usr/bin/env node
/**
 * 自动复盘触发引擎（P0）：会话轮次/纠正信号/SessionEnd/时间兜底 → pending →
 * 节流与内容哈希去重 → 在下一次 UserPromptSubmit 注入只读复盘指令。
 *
 * 状态全部落在 compiler/.state/projects/<project>/（TASK_USAGE_STATE 可覆盖根目录），
 * 按项目根（无显式根时按规范化 cwd）隔离，不写任何仓库：
 *   retro-session-<session>.json  本轮复盘周期内累计的用户消息轮数
 *   retro-pending-<session>.json  待交付的复盘触发（带会话记录路径与内容哈希）
 *   retro-meta.json               上次指令交付时间、每日交付次数、已交付内容哈希
 * 旧版平铺在 compiler/.state 根下的状态无法可靠判断项目归属，不再读取/交付。
 * 任何异常静默返回空指令，绝不阻塞用户提问。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { USAGE_LOG, stateKey, projectKey, projectStateDir } = require('./task-context');
const { acquireLock } = require('./state-lock');

const DEFAULTS = {
  TURN_THRESHOLD: 8,
  MIN_INTERVAL_MS: 30 * 60000,
  MAX_PER_DAY: 4,
  TIME_FALLBACK_MS: 3 * 86400000,
  PENDING_TTL_MS: 3 * 86400000,
  SESSION_END_MIN_TURNS: 2,
  META_RETENTION_MS: 180 * 86400000,
  USAGE_GRACE_MS: 10 * 60000,
  HASH_KEEP: 50,
};

// 高精度纠正/不满信号：常见中性说法（又犯困/怎么又报错/重来一遍）不算
const CORRECTION_RE = /你(又)?(错|搞错|理解错|弄错|搞反)了|你(到底)?(有没有|在干|怎么)[^\n。？！]{0,12}(思路|在干嘛|搞什么)|你确定(你)?.{0,6}(分析|审查|想).{0,4}好|又(犯同样的?错|搞错|不听话|来这一套)|我说过|说了多少(次|遍)|不是(我)?(要|说)的|别再(这样|犯|糊弄)|不要再这样|不想(人工|手动|手填|自己记|自己填)|为什么(又|要|让|又要让)我?.{0,8}(手填|手工|手动|自己记|自己填)/;

const REVIEWER_MARKER = /^\s*(?:RETRO_REVIEWER=1|\[retro-reviewer\])/i;

function envInt(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

function isReviewerPrompt(prompt) {
  return REVIEWER_MARKER.test(String(prompt || ''));
}

// Claude Code 可能把 /retro 展开成命令正文再送进 UserPromptSubmit
function isManualRetroPrompt(prompt) {
  const s = String(prompt || '');
  return (
    /^\s*\/retro(?:\s|$)/.test(s) ||
    (s.includes('按下面步骤做会话复盘') && (s.includes('retro-digest.js') || s.includes('retro-candidates.js')))
  );
}

function stateDirOf(cwd) {
  return projectStateDir(cwd || process.cwd());
}
function metaPath(cwd) {
  const dir = stateDirOf(cwd);
  return dir ? path.join(dir, 'retro-meta.json') : null;
}
function sessionStatePath(session, cwd) {
  const dir = stateDirOf(cwd);
  return dir ? path.join(dir, `retro-session-${stateKey(session)}.json`) : null;
}
function pendingPath(session, cwd) {
  const dir = stateDirOf(cwd);
  return dir ? path.join(dir, `retro-pending-${stateKey(session)}.json`) : null;
}

function readJson(file) {
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 临时文件 + rename，避免并发读到半个 JSON
function writeJson(file, data) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, JSON.stringify(data), 'utf8');
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
  }
}

function cleanupRetroState(now, cwd) {
  const dir = stateDirOf(cwd);
  if (!dir) return;
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = now - 7 * 86400000;
  for (const f of files) {
    if (!f.startsWith('retro-session-') && !f.startsWith('retro-pending-')) continue;
    const p = path.join(dir, f);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    } catch {
      /* 忽略单个文件 */
    }
  }
}

// 本地日切：每日上限按用户本地日期重置
function dayKey(now) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function loadMeta(cwd = process.cwd()) {
  const m = readJson(metaPath(cwd));
  const obj = m && typeof m === 'object' ? m : {};
  return {
    created_at: Number(obj.created_at) || 0,
    last_review_ts: Number(obj.last_review_ts) || 0,
    reviews: obj.reviews && typeof obj.reviews === 'object' ? obj.reviews : {},
    hashes: Array.isArray(obj.hashes) ? obj.hashes : [],
  };
}

function saveMeta(meta, now, cwd = process.cwd()) {
  if (!meta.created_at) meta.created_at = now;
  const retention = envInt('RETRO_META_RETENTION_MS', DEFAULTS.META_RETENTION_MS);
  const cutoffDay = dayKey(now - retention);
  for (const k of Object.keys(meta.reviews)) {
    if (k < cutoffDay) delete meta.reviews[k];
  }
  if (meta.hashes.length > DEFAULTS.HASH_KEEP) meta.hashes = meta.hashes.slice(-DEFAULTS.HASH_KEEP);
  writeJson(metaPath(cwd), meta);
}

// 首次使用即建立时间兜底 baseline，避免“从没复盘过就永远不触发 3 天兜底”
function touchMeta(now, cwd) {
  const meta = loadMeta(cwd);
  if (meta.created_at) return;
  meta.created_at = now;
  saveMeta(meta, now, cwd);
}

function hashFile(file) {
  if (!file) return '';
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

function readSessionState(session, cwd = process.cwd()) {
  const s = readJson(sessionStatePath(session, cwd));
  return { turns: Number(s && s.turns) || 0, ts: Number(s && s.ts) || 0 };
}

function writeSessionState(session, state, now, cwd = process.cwd()) {
  writeJson(sessionStatePath(session, cwd), state);
  cleanupRetroState(now || Date.now(), cwd);
}

function pendingTtl() {
  return envInt('RETRO_PENDING_TTL_MS', DEFAULTS.PENDING_TTL_MS);
}

function writePending(data, cwd) {
  const p = pendingPath(data.session, cwd);
  if (!p) return false;
  const existing = readJson(p);
  if (existing && typeof existing.ts === 'number' && Date.now() - existing.ts <= pendingTtl()) {
    return false; // 同一会话保留最早的有效 pending
  }
  if (existing) {
    try { fs.unlinkSync(p); } catch { /* 忽略 */ }
  }
  writeJson(p, data);
  return true;
}

// 只枚举当前项目状态目录下的 pending；其他项目/旧平铺文件不在交付范围
function listPending(now, cwd = process.cwd()) {
  const dir = stateDirOf(cwd);
  if (!dir) return [];
  const ttl = pendingTtl();
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    if (!f.startsWith('retro-pending-') || !f.endsWith('.json')) continue;
    const file = path.join(dir, f);
    const data = readJson(file);
    if (!data || typeof data !== 'object' || typeof data.ts !== 'number') {
      try { fs.unlinkSync(file); } catch { /* 忽略 */ }
      continue;
    }
    if (now - data.ts > ttl) {
      try { fs.unlinkSync(file); } catch { /* 忽略 */ }
      continue;
    }
    out.push({ file, data });
  }
  out.sort((a, b) => a.data.ts - b.data.ts);
  return out;
}

function hasUsageSince(since, cwd) {
  const key = projectKey(cwd || '');
  if (!key) return false;
  let text;
  try {
    text = fs.readFileSync(USAGE_LOG, 'utf8');
  } catch {
    return false;
  }
  const cache = new Map();
  const keyOf = (raw) => {
    if (!raw) return null;
    const s = String(raw);
    if (!cache.has(s)) cache.set(s, projectKey(s));
    return cache.get(s);
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (!(Number(ev.ts_end || ev.ts_start || 0) > since)) continue;
      if (ev.project_key) {
        if (ev.project_key === key) return true;
        continue;
      }
      const evKey = keyOf(ev.project) || keyOf(ev.cwd);
      if (evKey === key) return true;
    } catch {
      /* 跳过坏行 */
    }
  }
  return false;
}

function shouldTimeFallback(now, cwd = process.cwd()) {
  const meta = loadMeta(cwd);
  const baseline = meta.last_review_ts || meta.created_at;
  if (!baseline) return false;
  const fallback = envInt('RETRO_TIME_FALLBACK_MS', DEFAULTS.TIME_FALLBACK_MS);
  if (now - baseline < fallback) return false;
  // 排除复盘交付当轮自己的 Stop 事件，避免“交付即制造新任务记录”；只看同项目 usage
  return hasUsageSince(baseline + envInt('RETRO_USAGE_GRACE_MS', DEFAULTS.USAGE_GRACE_MS), cwd);
}

function checkThrottle(meta, now) {
  const minInterval = envInt('RETRO_MIN_INTERVAL_MS', DEFAULTS.MIN_INTERVAL_MS);
  if (meta.last_review_ts && now - meta.last_review_ts < minInterval) return 'min_interval';
  const maxPerDay = envInt('RETRO_MAX_PER_DAY', DEFAULTS.MAX_PER_DAY);
  if ((meta.reviews[dayKey(now)] || 0) >= maxPerDay) return 'max_per_day';
  return '';
}

function recordDelivery(meta, now, hash, cwd) {
  meta.last_review_ts = now;
  const k = dayKey(now);
  meta.reviews[k] = (meta.reviews[k] || 0) + 1;
  if (hash && !meta.hashes.includes(hash)) meta.hashes.push(hash);
  saveMeta(meta, now, cwd);
}

function consumePending(item, pSession, now, cwd) {
  try { fs.unlinkSync(item.file); } catch { /* 忽略 */ }
  if (pSession) {
    const st = readSessionState(pSession, cwd);
    if (st.turns) writeSessionState(pSession, { turns: 0, ts: now }, now, cwd);
  }
}

function reasonLabel(p) {
  if (p.reason === 'turns') return `连续 ${p.turns || '多'} 轮用户消息未复盘`;
  if (p.reason === 'time') {
    const fallback = envInt('RETRO_TIME_FALLBACK_MS', DEFAULTS.TIME_FALLBACK_MS);
    return `超过 ${Math.round(fallback / 86400000)} 天未复盘且有新任务记录`;
  }
  if (p.reason === 'correction') return '检测到用户纠正/不满信号';
  if (p.reason === 'session_end') return '上次会话结束';
  return p.reason || '到期';
}

// retro.md 解析：显式配置 > 钩子仓库内副本 > Claude 用户命令目录 > reviewer-prompt 兜底。
// 不得只拼 os.homedir()：WSL/DSH 的 home 里没有 ~/.claude/commands，指令会指向不存在的文件。
function resolveRetroCmd() {
  const candidates = [
    process.env.RETRO_CMD_PATH,
    path.join(os.homedir(), '.claude', 'commands', 'retro.md'),
    path.join(__dirname, '..', 'commands', 'retro.md'),
    path.join(__dirname, '..', 'retro', 'reviewer-prompt.md'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c.replace(/\\/g, '/'); } catch { /* 继续下一个候选 */ }
  }
  return candidates[candidates.length - 1].replace(/\\/g, '/');
}

function buildRetroInstruction(p, session) {
  const crossSession = Boolean(p.session && p.session !== session);
  const from = crossSession ? `；复盘对象为会话 ${p.session}（不是当前会话）` : '';
  const hooksDir = path.resolve(__dirname, '..').replace(/\\/g, '/');
  const retroScript = `${hooksDir}/retro-digest.js`;
  // 安装器会把带 {{JCOMPILE_REPO}} 占位的 reviewer-prompt 渲染到 ~/.claude/jcompile/；优先用渲染副本
  const renderedReviewer = path.join(os.homedir(), '.claude', 'jcompile', 'reviewer-prompt.md');
  const reviewerPrompt = fs.existsSync(renderedReviewer)
    ? renderedReviewer.replace(/\\/g, '/')
    : `${hooksDir}/retro/reviewer-prompt.md`;
  const retroCmd = resolveRetroCmd();
  // 双引号包裹并转义 shell 元字符（\ " $ `），路径含空格/美元符/反引号时不会被展开或截断
  const quote = (s) => `"${String(s).replace(/[\\"$`]/g, '\\$&')}"`;
  const cmdCwd = p.cwd ? String(p.cwd).replace(/\\/g, '/') : '';
  const cwdArg = cmdCwd ? ` --cwd ${quote(cmdCwd)}` : '';
  const sessionArg = p.session && p.session !== 'default' ? ` --session ${quote(p.session)}` : '';
  const which = `node ${retroScript} --which${sessionArg}${cwdArg}`;
  const target = p.transcript
    ? `读取${crossSession ? `复盘对象会话 ${p.session} 的` : ''}会话记录（路径按原样传参，含空格请加引号）：${p.transcript}`
    : `未提供会话记录路径，先运行 ${which} 找到${crossSession ? `会话 ${p.session} 的` : '最近的'}会话记录`;
  const attribution = crossSession
    ? `复盘对象核验：本次复盘对象是会话 ${p.session}，不是当前会话；子代理报告开头须标注「复盘对象：会话 ${p.session}（非本次会话）」，不要用「本次会话」指代该记录。`
    : null;
  const ledgerArg = cmdCwd ? `；若当前 shell cwd 与项目根不一致，记录/查询台账时加 --cwd ${quote(cmdCwd)}` : '';
  return [
    `⏰ 自动复盘到期（原因：${reasonLabel(p)}${from}）。`,
    '处理方式：先正常完成并回答用户本轮消息，再按 ' + retroCmd + ' 的流程对上述复盘对象做一次只读复盘并把候选记入本机台账；不要因为复盘推迟、阻塞或改写本轮回答。',
    target,
    attribution,
    `调用子代理（subagent_type: "Explore"）读取 ${reviewerPrompt} 产出候选清单；当前工具没有子代理时自行只读完成。`,
    `这是自动复盘：先按 ${retroCmd} 完成记录，再运行 node ${hooksDir}/retro-candidates.js auto-triage${cwdArg}（只把低风险候选追加到当前项目 docs/retro-auto/observations.md，状态 observed、未经用户确认，不改规则/索引/配置、不提交；项目未启用时自动跳过）；其余候选留待用户拍板；不要在回复正文展开完整候选清单，只在主回答末尾追加一行摘要（新增/复现条数、自动观察条数、待拍板总数，提示需要时回复 /retro --pending），不要要求用户当场逐条确认。`,
  ].filter(Boolean).join('\n');
}

/**
 * UserPromptSubmit 侧入口：计数 → 写触发 pending → 按节流/去重交付。
 * 返回要追加到 additionalContext 的复盘指令（无需注入时返回空串）。
 */
function onUserPrompt({ prompt, session, transcript, cwd, isSidechain }) {
  if (process.env.RETRO_REVIEWER === '1' || isSidechain || isReviewerPrompt(prompt)) return '';
  if (!projectStateDir(cwd || '')) return '';
  // 大 transcript 的 SHA1 放在锁外计算，缩短跨进程锁持有时间
  const transcriptHash = hashFile(transcript);
  const release = acquireLock(`retro-trigger-${projectKey(cwd) || 'unknown'}`);
  if (!release) return '';
  try {
    const now = Date.now();
    touchMeta(now, cwd);

    // 用户手动 /retro：清掉本会话 pending 并记一次交付（占用自动复盘节流额度）
    if (isManualRetroPrompt(prompt)) {
      const meta = loadMeta(cwd);
      recordDelivery(meta, now, transcriptHash, cwd);
      for (const item of listPending(now, cwd)) {
        if (item.data.session === session) {
          try { fs.unlinkSync(item.file); } catch { /* 忽略 */ }
        }
      }
      writeSessionState(session, { turns: 0, ts: now }, now, cwd);
      return '';
    }

    const turns = readSessionState(session, cwd).turns + 1;
    writeSessionState(session, { turns, ts: now }, now, cwd);

    const threshold = envInt('RETRO_TURN_THRESHOLD', DEFAULTS.TURN_THRESHOLD);
    let newReason = '';
    if (CORRECTION_RE.test(prompt)) newReason = 'correction';
    else if (turns >= threshold) newReason = 'turns';
    else if (shouldTimeFallback(now, cwd)) newReason = 'time';

    if (newReason) {
      writePending(
        {
          ts: now,
          session,
          reason: newReason,
          transcript,
          cwd,
          hash: transcriptHash,
          turns,
        },
        cwd,
      );
    }

    const pending = listPending(now, cwd);
    if (!pending.length) return '';
    // 同项目有当前会话的 pending 时优先，避免旧会话任务被交付到当前会话造成复盘对象错位
    const item = pending.find((x) => x.data.session === session) || pending[0];
    const p = item.data;
    const pSession = p.session || session;
    const pHash = p.hash || (p.transcript === transcript ? transcriptHash : hashFile(p.transcript));
    const meta = loadMeta(cwd);

    if (pHash && meta.hashes.includes(pHash)) {
      // 同一份会话记录已交付过：消费 pending 并归零，不重复提醒
      consumePending(item, pSession, now, cwd);
      return '';
    }
    if (checkThrottle(meta, now)) return '';
    recordDelivery(meta, now, pHash, cwd);
    consumePending(item, pSession, now, cwd);
    return buildRetroInstruction(p, session);
  } catch {
    return '';
  } finally {
    release();
  }
}

/**
 * SessionEnd 侧入口：只写 pending 标记，不在退出阶段做重活。
 */
function onSessionEnd({ session, transcript, cwd }) {
  if (process.env.RETRO_REVIEWER === '1') return;
  if (!projectStateDir(cwd || '')) return;
  const transcriptHash = hashFile(transcript || '');
  const release = acquireLock(`retro-trigger-${projectKey(cwd) || 'unknown'}`);
  if (!release) return;
  try {
    const now = Date.now();
    const st = readSessionState(session, cwd);
    const minTurns = envInt('RETRO_SESSION_END_MIN_TURNS', DEFAULTS.SESSION_END_MIN_TURNS);
    if (st.turns < minTurns) return;
    writePending(
      {
        ts: now,
        session,
        reason: 'session_end',
        transcript: transcript || '',
        cwd: cwd || '',
        hash: transcriptHash,
        turns: st.turns,
      },
      cwd,
    );
    cleanupRetroState(now, cwd);
  } catch {
    /* 静默 */
  } finally {
    release();
  }
}

module.exports = {
  DEFAULTS,
  CORRECTION_RE,
  isReviewerPrompt,
  isManualRetroPrompt,
  onUserPrompt,
  onSessionEnd,
  loadMeta,
  listPending,
  shouldTimeFallback,
  buildRetroInstruction,
  resolveRetroCmd,
};

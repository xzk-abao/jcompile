#!/usr/bin/env node
/**
 * 复盘候选台账（P1，本机 append-only JSONL，按项目隔离）：
 *   compiler/.state/projects/<project>/retro-candidates.jsonl
 * 每个项目根（无显式根时按规范化 cwd）一份台账；同一摘要在不同项目互不合并且互不可见。
 * 每条候选带证据、建议落点、状态（pending/accepted/rejected）与复现次数。
 * 只有用户确认（accepted）的候选才能进入规则/制度/skill；
 * 流程封装类还要求 recurrence>=2（按不同 source 计数，A/B/A 只算 2 个）。
 * 记录前统一脱敏，避免敏感值落盘；写操作带跨进程锁。不写任何仓库文件。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { projectKey, projectStateDir } = require('./task-context');
const { acquireLock } = require('./state-lock');
const { redact } = require('./redact');

const CATEGORIES = ['用户纠正/偏好', '踩坑/可进制度', '可复用流程', '文档/知识更新'];
const STATUSES = ['pending', 'accepted', 'rejected'];

function ledgerFile(cwd) {
  const dir = projectStateDir(cwd || process.cwd());
  if (!dir) throw new Error('无法解析当前项目状态目录');
  return path.join(dir, 'retro-candidates.jsonl');
}

function resolveLedgerFile(fileOrOpts) {
  if (typeof fileOrOpts === 'string' && fileOrOpts) return fileOrOpts;
  const opts = fileOrOpts || {};
  if (opts.file) return opts.file;
  return ledgerFile(opts.cwd || process.cwd());
}

function projectKeyFromFile(file) {
  const parts = String(file || '').replace(/\\/g, '/').split('/');
  const i = parts.lastIndexOf('projects');
  return i >= 0 && parts[i + 1] ? parts[i + 1] : null;
}

function normalizeCategory(raw) {
  const s = String(raw || '').replace(/\s+/g, '');
  if (s.includes('纠正') || s.includes('偏好')) return '用户纠正/偏好';
  if (s.includes('踩坑') || s.includes('制度')) return '踩坑/可进制度';
  if (s.includes('流程') || s.includes('封装') || /skill/i.test(s)) return '可复用流程';
  if (s.includes('文档') || s.includes('知识')) return '文档/知识更新';
  return '';
}

function normalizeConfidence(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return '';
  const s = String(raw).trim().toLowerCase();
  if (s === 'high' || s === '高') return '高';
  if (s === 'low' || s === '低') return '低';
  return '中';
}

// source 归一：文件路径取 basename，去掉 .jsonl 后缀，避免同一会话两种写法计成两个来源
function normalizeSource(raw) {
  const s = redact(raw).trim().replace(/^["']|["']$/g, '');
  const base = s.split(/[\\/]/).pop() || s;
  return base.replace(/\.jsonl$/i, '').trim();
}

// 精确归一：只去空白/标点/大小写。近义改写不会自动合并，评审查台账时应复用已有 summary。
function fingerprint(category, summary) {
  const norm = String(summary || '')
    .toLowerCase()
    .replace(/[\s，。；：、,.!?！？:;"'“”‘’()（）]/g, '');
  return `${category}|${norm}`;
}

function candidateId(category, summary) {
  return 'RC-' + crypto.createHash('sha1').update(fingerprint(category, summary)).digest('hex').slice(0, 8);
}

// 用户确认绑定的是内容版本：结论/建议落点/作用域变化必须换 revision，旧批准不自动转移
function contentSignature(rec) {
  return JSON.stringify({
    category: rec.category || '',
    summary: rec.summary || '',
    target: rec.target || '',
    scope: rec.scope || '',
  });
}

function contentHash(rec) {
  return crypto.createHash('sha1').update(contentSignature(rec)).digest('hex');
}

function revisionOf(rec) {
  const n = Number(rec.revision);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

function observation(rec, ts, source, evidence) {
  const prev = Array.isArray(rec.observations) ? rec.observations : [];
  const item = { ts, source: source || '', evidence: evidence || '' };
  const same = prev.some((o) => o && o.source === item.source && o.evidence === item.evidence);
  const list = same ? prev.slice() : prev.concat(item).slice(-20);
  return list;
}

function stripDecision(rec) {
  const copy = { ...rec };
  for (const k of [
    'status',
    'decided_ts',
    'decision_time',
    'decision_note',
    'decision_evidence_ref',
    'approved_revision',
    'approved_content_hash',
    'approved_target',
    'approved_scope',
  ]) {
    delete copy[k];
  }
  return copy;
}

function readLedger(fileOrOpts) {
  const target = resolveLedgerFile(fileOrOpts);
  const latest = new Map();
  let text = '';
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch {
    return [];
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && rec.id) latest.set(rec.id, rec);
    } catch {
      /* 跳过坏行 */
    }
  }
  return [...latest.values()];
}

function appendRecord(rec, fileOrOpts) {
  const target = resolveLedgerFile(fileOrOpts);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    const buf = fs.readFileSync(target);
    if (buf.length && buf[buf.length - 1] !== 10) fs.appendFileSync(target, '\n', 'utf8');
  } catch {
    /* 文件不存在则直接新建 */
  }
  fs.appendFileSync(target, JSON.stringify(rec) + '\n', 'utf8');
}

function validateCandidate(raw, defaultSource) {
  const category = normalizeCategory(raw && raw.category);
  const summary = redact(raw && raw.summary).trim();
  const evidence = redact(raw && raw.evidence).trim();
  if (!category) throw new Error(`未知分类：${raw && raw.category}`);
  if (!summary) throw new Error('缺少 summary（一句话结论）');
  if (!evidence) throw new Error(`候选缺少证据：${summary.slice(0, 30)}`);
  const source = normalizeSource((raw && raw.source) || defaultSource || process.env.RETRO_REVIEW_SOURCE || '');
  if (!source || source === 'unknown') {
    throw new Error(`候选缺少 source（用 --source 指定会话 id/日期）：${summary.slice(0, 30)}`);
  }
  return {
    category,
    summary,
    evidence,
    target: redact(raw && raw.target).trim(),
    scope: redact(raw && raw.scope).trim(),
    confidence: normalizeConfidence(raw && raw.confidence),
    source,
  };
}

function withLedgerLock(fn) {
  const release = acquireLock('retro-ledger');
  if (!release) throw new Error('复盘台账正被其它会话写入，请稍后重试');
  try {
    return fn();
  } finally {
    release();
  }
}

function recordCandidates(rawCandidates, options) {
  const opts = typeof options === 'string' ? { file: options } : options || {};
  const target = resolveLedgerFile(opts);
  // 显式 file 且未给（或给不出）cwd 归属时从路径 projects/<key>/ 取键，不拿进程 cwd 顶替
  const cwdKey = opts.cwd ? projectKey(opts.cwd) : null;
  const pKey = cwdKey || (opts.file ? projectKeyFromFile(target) : projectKey(process.cwd()));
  const now = Number(opts.now) || Date.now();
  const inputs = Array.isArray(rawCandidates) ? rawCandidates : [rawCandidates];
  const normalized = inputs.map((c) => validateCandidate(c, opts.source)); // 先整体校验，避免半写入
  if (opts.source) {
    const forced = normalizeSource(opts.source);
    for (const c of normalized) c.source = forced;
  }
  return withLedgerLock(() => {
    const existing = new Map(readLedger(target).map((r) => [r.id, r]));
    const results = [];
    for (const c of normalized) {
      const id = candidateId(c.category, c.summary);
      const prev = existing.get(id);
      if (prev) {
        const prevSources = Array.isArray(prev.sources)
          ? prev.sources.slice()
          : prev.last_source
            ? [prev.last_source]
            : [];
        if (c.source && !prevSources.includes(c.source)) prevSources.push(c.source);
        const history = Array.isArray(prev.evidence_history) ? prev.evidence_history.slice() : [];
        if (c.evidence && !history.includes(c.evidence)) history.push(c.evidence);
        const prevRev = revisionOf(prev);
        const nextTarget = c.target || prev.target || '';
        const nextScope = c.scope || prev.scope || '';
        const contentChanged = nextTarget !== (prev.target || '') || nextScope !== (prev.scope || '');
        const observations = observation(prev, now, c.source, c.evidence);
        if (contentChanged) {
          // 内容/落点/作用域变化：旧确认失效，生成待确认的新 revision，旧批准记录留在历史行
          const base = stripDecision(prev);
          const rec = {
            ...base,
            v: 1,
            ts: now,
            ts_iso: new Date(now).toISOString(),
            project_key: prev.project_key || pKey || null,
            category: c.category,
            summary: prev.summary || c.summary,
            evidence: c.evidence || prev.evidence,
            evidence_history: history.slice(-5),
            target: nextTarget,
            scope: nextScope,
            confidence: c.confidence || prev.confidence || '中',
            sources: prevSources,
            last_source: c.source,
            recurrence: Math.max(Number(prev.recurrence) || 1, prevSources.length),
            last_seen: now,
            status: 'pending',
            revision: prevRev + 1,
            revision_created_at: now,
            observations,
          };
          rec.content_hash = contentHash(rec);
          existing.set(id, rec);
          appendRecord(rec, target);
          results.push({ ...rec, created: false, revised: true });
        } else {
          // 同版本新证据只增 observation，不改已确认的结论/落点与状态
          const rec = {
            ...prev,
            v: 1,
            ts: now,
            ts_iso: new Date(now).toISOString(),
            project_key: prev.project_key || pKey || null,
            category: c.category,
            summary: prev.summary || c.summary,
            evidence: prev.evidence || c.evidence,
            evidence_history: history.slice(-5),
            target: nextTarget,
            scope: nextScope,
            confidence: prev.confidence || c.confidence || '中',
            sources: prevSources,
            last_source: c.source,
            recurrence: Math.max(Number(prev.recurrence) || 1, prevSources.length),
            last_seen: now,
            status: prev.status || 'pending',
            revision: prevRev,
            content_hash: prev.content_hash || contentHash(prev),
            observations,
          };
          existing.set(id, rec);
          appendRecord(rec, target);
          results.push({ ...rec, created: false });
        }
      } else {
        const rec = {
          v: 1,
          id,
          ts: now,
          ts_iso: new Date(now).toISOString(),
          created_at: now,
          first_seen: now,
          last_seen: now,
          project_key: pKey || null,
          last_source: c.source,
          sources: [c.source],
          category: c.category,
          summary: c.summary,
          evidence: c.evidence,
          evidence_history: [c.evidence],
          target: c.target,
          scope: c.scope || '',
          confidence: c.confidence || '中',
          status: 'pending',
          recurrence: 1,
          revision: 1,
          observations: observation({}, now, c.source, c.evidence),
        };
        rec.content_hash = contentHash(rec);
        existing.set(id, rec);
        appendRecord(rec, target);
        results.push({ ...rec, created: true });
      }
    }
    return results;
  });
}

function decideCandidate(id, status, options) {
  const opts = options || {};
  const validStatuses = ['accepted', 'rejected'];
  if (!id || !validStatuses.includes(status)) {
    throw new Error('用法：decide <RC-id> accepted|rejected [--note 说明]');
  }
  const target = resolveLedgerFile(opts);
  return withLedgerLock(() => {
    const now = Number(opts.now) || Date.now();
    const list = readLedger(target);
    const prev = list.find((r) => r.id === id);
    if (!prev) throw new Error(`未找到候选：${id}`);
    const note = redact(opts.note || '').trim();
    const rev = revisionOf(prev);
    const hash = prev.content_hash || contentHash(prev);
    if (prev.status === status && (prev.decision_note || '') === note && prev.approved_content_hash === hash) {
      return { ...prev, unchanged: true };
    }
    const rec = {
      ...prev,
      ts: now,
      ts_iso: new Date(now).toISOString(),
      revision: rev,
      content_hash: hash,
      status,
      decided_ts: now,
      decision_time: new Date(now).toISOString(),
      decision_note: note,
      decision_evidence_ref: prev.last_source || (Array.isArray(prev.sources) ? prev.sources.slice(-1)[0] || '' : ''),
      approved_revision: rev,
      approved_content_hash: hash,
      approved_target: prev.target || '',
      approved_scope: prev.scope || '',
    };
    appendRecord(rec, target);
    return { ...rec, unchanged: false };
  });
}

function listCandidates(options) {
  const opts = options || {};
  let list = readLedger(resolveLedgerFile(opts));
  if (opts.status) list = list.filter((r) => r.status === opts.status);
  if (opts.category) list = list.filter((r) => r.category === opts.category);
  return list.sort((a, b) => (a.ts || 0) - (b.ts || 0));
}

function stats(options) {
  const opts = options || {};
  const list = readLedger(resolveLedgerFile(opts));
  const byStatus = { pending: 0, accepted: 0, rejected: 0 };
  const byCategory = {};
  let recurrenceTotal = 0;
  for (const r of list) {
    if (byStatus[r.status] === undefined) byStatus[r.status] = 0;
    byStatus[r.status] += 1;
    byCategory[r.category] = (byCategory[r.category] || 0) + 1;
    recurrenceTotal += Number(r.recurrence) || 0;
  }
  const acceptedFlow = list.filter(
    (r) => r.category === '可复用流程' && r.status === 'accepted' && (Number(r.recurrence) || 0) >= 2,
  );
  const pendingRecurring = list.filter((r) => r.status === 'pending' && (Number(r.recurrence) || 0) >= 2);
  return {
    total: list.length,
    by_status: byStatus,
    by_category: byCategory,
    recurrence_total: recurrenceTotal,
    pending_recurring: pendingRecurring.map((r) => r.id),
    eligible_skills: acceptedFlow.map((r) => r.id),
  };
}

function formatList(list) {
  if (!list.length) return '暂无复盘候选记录。';
  return list
    .map((r) => {
      const lines = [
        `${r.id} [${r.status}] recurrence=${r.recurrence || 1} [${r.category}] ${r.summary}`,
        `  证据：${r.evidence}`,
        r.target ? `  建议落点：${r.target}` : '',
        r.decision_note ? `  决定备注：${r.decision_note}` : '',
      ];
      return lines.filter(Boolean).join('\n');
    })
    .join('\n');
}

module.exports = {
  ledgerFile,
  CATEGORIES,
  STATUSES,
  redact,
  normalizeCategory,
  candidateId,
  contentHash,
  readLedger,
  recordCandidates,
  decideCandidate,
  listCandidates,
  stats,
  formatList,
};

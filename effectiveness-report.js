#!/usr/bin/env node
/**
 * L4 度量（P2）：AI 工程化有效性观察报告，只读聚合本机状态。
 *
 * 用法：
 *   node effectiveness-report.js [--days N] [--json]
 *
 * 聚合来源（全部在 compiler/.state，TASK_USAGE_STATE 可覆盖目录）：
 *   usage.jsonl           任务类型/耗时事件（跨项目全局日志，L4 聚合用）
 *   block-events.jsonl    钩子拦截事件（按制度统计）
 *   projects/<key>/retro-meta.json        复盘次数与上次复盘时间（按项目隔离，聚合读取）
 *   projects/<key>/retro-candidates.jsonl 复盘候选台账状态（按项目隔离，聚合读取）
 *   projects/<key>/retro-pending-*.json   尚未交付的复盘触发（按项目隔离，聚合读取）
 * 旧版平铺在 .state 根下的 retro-* 状态无法判断归属，不再计入报告。
 * 以及 compiler/pending-mistakes.jsonl（待转制度 mistake）。
 *
 * 「最近一次复盘前后」只做观察性对比，样本小且无对照组，不代表因果。
 */

const fs = require('node:fs');
const path = require('node:path');

const { STATE_DIR } = require('./lib/state-dir');
const { groupOfEvent } = require('./lib/project-group');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readJsonl(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

function readLedger(file) {
  const latest = new Map();
  for (const rec of readJsonl(file)) {
    if (rec.id) latest.set(rec.id, rec);
  }
  return [...latest.values()];
}

function dayKey(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function fmtTime(ts) {
  const n = Number(ts || 0);
  if (!n) return '—';
  const d = new Date(n);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function usageTs(ev) {
  return Number(ev.ts_end || ev.ts_start || 0);
}

function blockTs(ev) {
  const parsed = Date.parse(ev.ts || '');
  return Number.isFinite(parsed) ? parsed : Number(ev.ts_epoch || 0);
}

function summarizeUsage(events) {
  const totalMs = events.reduce((sum, ev) => sum + Number(ev.duration_ms || 0), 0);
  const byType = new Map();
  for (const ev of events) {
    const dur = Number(ev.duration_ms || 0);
    const types = Array.isArray(ev.types) ? ev.types : [];
    for (const t of types) {
      const cur = byType.get(t) || { type: t, count: 0, total_ms: 0 };
      cur.count += 1;
      cur.total_ms += dur;
      byType.set(t, cur);
    }
  }
  const byCwd = new Map();
  for (const ev of events) {
    const cwd = String(ev.cwd || '（未知目录）');
    const cur = byCwd.get(cwd) || { cwd, count: 0, total_ms: 0 };
    cur.count += 1;
    cur.total_ms += Number(ev.duration_ms || 0);
    byCwd.set(cwd, cur);
  }
  const byProject = new Map();
  for (const ev of events) {
    const pg = groupOfEvent(ev);
    const cur = byProject.get(pg.key) || { project: pg.project, project_key: pg.project_key, count: 0, total_ms: 0 };
    cur.count += 1;
    cur.total_ms += Number(ev.duration_ms || 0);
    if (!cur.project_key && pg.project_key) cur.project_key = pg.project_key;
    byProject.set(pg.key, cur);
  }
  return {
    total_events: events.length,
    total_duration_ms: totalMs,
    avg_duration_ms: events.length ? Math.round(totalMs / events.length) : 0,
    by_type: [...byType.values()].sort((a, b) => b.count - a.count || b.total_ms - a.total_ms),
    by_cwd: [...byCwd.values()].sort((a, b) => b.count - a.count),
    by_project: [...byProject.values()].sort((a, b) => b.count - a.count || b.total_ms - a.total_ms),
  };
}

function summarizeBlocks(events) {
  const byRule = new Map();
  const byHook = new Map();
  for (const ev of events) {
    const rule = String(ev.rule || '（未标注）');
    const hook = String(ev.hook || '（未知钩子）');
    byRule.set(rule, (byRule.get(rule) || 0) + 1);
    byHook.set(hook, (byHook.get(hook) || 0) + 1);
  }
  const sortPairs = (map, keyName) =>
    [...map.entries()].sort((a, b) => b[1] - a[1]).map(([k, count]) => ({ [keyName]: k, count }));
  return {
    total: events.length,
    by_rule: sortPairs(byRule, 'rule'),
    by_hook: sortPairs(byHook, 'hook'),
  };
}

function summarizeCandidates(records) {
  const byStatus = { pending: 0, observed: 0, accepted: 0, rejected: 0 };
  const byCategory = {};
  let recurrenceTotal = 0;
  for (const r of records) {
    const status = String(r.status || 'pending');
    byStatus[status] = (byStatus[status] || 0) + 1;
    const cat = String(r.category || '（未分类）');
    byCategory[cat] = (byCategory[cat] || 0) + 1;
    recurrenceTotal += Number(r.recurrence) || 0;
  }
  return {
    total: records.length,
    by_status: byStatus,
    by_category: byCategory,
    recurrence_total: recurrenceTotal,
    pending_recurring: records
      .filter((r) => r.status === 'pending' && (Number(r.recurrence) || 0) >= 2)
      .map((r) => r.id),
    eligible_skills: records
      .filter((r) => r.category === '可复用流程' && r.status === 'accepted' && (Number(r.recurrence) || 0) >= 2)
      .map((r) => r.id),
  };
}

function summarizePeriod(events, blocks, boundary) {
  const before = events.filter((ev) => usageTs(ev) < boundary);
  const after = events.filter((ev) => usageTs(ev) >= boundary);
  const types = new Set();
  for (const ev of events) for (const t of ev.types || []) types.add(t);
  const rows = [...types].map((type) => {
    const pick = (list) => {
      const hit = list.filter((ev) => (ev.types || []).includes(type));
      const total = hit.reduce((sum, ev) => sum + Number(ev.duration_ms || 0), 0);
      return { count: hit.length, avg_ms: hit.length ? Math.round(total / hit.length) : 0 };
    };
    return { type, before: pick(before), after: pick(after) };
  });
  return {
    boundary,
    before: { usage_events: before.length, blocks: blocks.filter((ev) => blockTs(ev) < boundary).length },
    after: { usage_events: after.length, blocks: blocks.filter((ev) => blockTs(ev) >= boundary).length },
    by_type: rows,
  };
}

function listProjectStateDirs(stateDir) {
  const base = path.join(stateDir, 'projects');
  let entries;
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => path.join(base, e.name))
    .sort();
}

function aggregateMeta(projectDirs) {
  const acc = { created_at: 0, last_review_ts: 0, reviews: {}, hashes: [] };
  const hashes = new Set();
  for (const dir of projectDirs) {
    const meta = readJson(path.join(dir, 'retro-meta.json'), {}) || {};
    acc.created_at = Math.max(acc.created_at, Number(meta.created_at) || 0);
    acc.last_review_ts = Math.max(acc.last_review_ts, Number(meta.last_review_ts) || 0);
    if (meta.reviews && typeof meta.reviews === 'object') {
      for (const [day, count] of Object.entries(meta.reviews)) {
        acc.reviews[day] = (acc.reviews[day] || 0) + (Number(count) || 0);
      }
    }
    if (Array.isArray(meta.hashes)) for (const h of meta.hashes) hashes.add(h);
  }
  acc.hashes = [...hashes];
  return acc;
}

function collectCandidates(projectDirs) {
  const out = [];
  for (const dir of projectDirs) out.push(...readLedger(path.join(dir, 'retro-candidates.jsonl')));
  return out;
}

function pendingTriggerSummary(projectDirs, now) {
  let oldest = 0;
  let live = 0;
  const ttlRaw = process.env.RETRO_PENDING_TTL_MS;
  const ttlNum = ttlRaw === undefined || ttlRaw === '' ? NaN : Number(ttlRaw);
  const ttl = Number.isFinite(ttlNum) && ttlNum >= 0 ? ttlNum : 3 * 86400000;
  for (const dir of projectDirs) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.startsWith('retro-pending-') && f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      const data = readJson(path.join(dir, f), {}) || {};
      const ts = Number(data.ts || 0);
      if (!ts) continue; // 损坏/无时间戳的 pending 不计入
      if (now - ts > ttl) continue; // 过期 pending 不算待交付（下一次 UserPromptSubmit 才会清）
      live += 1;
      if (!oldest || ts < oldest) oldest = ts;
    }
  }
  return { count: live, oldest_age_ms: oldest ? Math.max(0, now - oldest) : 0 };
}

function buildReport(options) {
  const opts = options || {};
  const now = Number(opts.now) || Date.now();
  const days = Number(opts.days) > 0 ? Number(opts.days) : 30;
  const cutoff = now - days * 86400000;
  const stateDir = opts.stateDir || STATE_DIR;
  const projectDirs = listProjectStateDirs(stateDir);

  const usageAll = readJsonl(path.join(stateDir, 'usage.jsonl')).filter((ev) => ev && Array.isArray(ev.types));
  const usage = usageAll.filter((ev) => usageTs(ev) >= cutoff);
  const blocksAll = readJsonl(path.join(stateDir, 'block-events.jsonl'));
  const blocks = blocksAll.filter((ev) => {
    const ts = blockTs(ev);
    return ts > 0 && ts >= cutoff;
  });
  const ledgerAll = collectCandidates(projectDirs);
  const ledger = ledgerAll.filter((r) => {
    const latest = Math.max(
      Number(r.ts) || 0,
      Number(r.last_seen) || 0,
      Number(r.decided_ts) || 0,
      Number(r.first_seen) || 0,
      Number(r.created_at) || 0,
    );
    return latest >= cutoff;
  });
  const meta = aggregateMeta(projectDirs);
  const reviewsByDay = meta.reviews && typeof meta.reviews === 'object' ? meta.reviews : {};
  const cutoffDay = dayKey(cutoff);
  let reviewsInWindow = 0;
  for (const [day, count] of Object.entries(reviewsByDay)) {
    if (day >= cutoffDay) reviewsInWindow += Number(count) || 0;
  }
  const pendingMistakesFile =
    opts.pendingMistakesFile ||
    process.env.RETRO_PENDING_MISTAKES_FILE ||
    path.join(stateDir, '..', 'pending-mistakes.jsonl');
  // 与 jcompile pending 同口径：未标 triage 的才算待转制度
  const pendingMistakeRecords = readJsonl(pendingMistakesFile);
  const pendingMistakes = pendingMistakeRecords.filter((r) => !r.triage).length;
  const handledMistakes = pendingMistakeRecords.length - pendingMistakes;
  const lastReviewTs = Number(meta.last_review_ts) || 0;
  const lastReviewInWindow = lastReviewTs >= cutoff;

  return {
    generated_at: now,
    window_days: days,
    retro: {
      deliveries_in_window: reviewsInWindow,
      last_delivery_ts: lastReviewTs,
      last_delivery_in_window: lastReviewInWindow,
      pending_triggers: pendingTriggerSummary(projectDirs, now),
    },
    usage: summarizeUsage(usage),
    blocks: summarizeBlocks(blocks),
    candidates: summarizeCandidates(ledger),
    pending_mistakes: pendingMistakes,
    pending_mistakes_total: pendingMistakeRecords.length,
    pending_mistakes_handled: handledMistakes,
    before_after: lastReviewInWindow ? summarizePeriod(usage, blocks, lastReviewTs) : null,
  };
}

function render(report) {
  const lines = [];
  const days = report.window_days;
  lines.push(`# AI 工程化有效性报告（近 ${days} 天）`);
  lines.push(`生成时间：${fmtTime(report.generated_at)}`);
  lines.push('');
  lines.push('## 概览');
  lines.push(`复盘指令交付：${report.retro.deliveries_in_window}（上次指令交付：${fmtTime(report.retro.last_delivery_ts)}；待交付触发：${report.retro.pending_triggers.count}；交付≥指令发出，不代表模型一定执行）`);
  lines.push(`任务事件：${report.usage.total_events}（总耗时 ${fmtDuration(report.usage.total_duration_ms)}，平均 ${fmtDuration(report.usage.avg_duration_ms)}）`);
  lines.push(`钩子拦截：${report.blocks.total}（按制度见下）`);
  lines.push(
    `候选台账：共 ${report.candidates.total}（pending=${report.candidates.by_status.pending} observed=${report.candidates.by_status.observed || 0} accepted=${report.candidates.by_status.accepted} rejected=${report.candidates.by_status.rejected}）；可封装 skill：${report.candidates.eligible_skills.join(', ') || '无'}`,
  );
  lines.push(
    `待转制度 mistake（未处理，不随窗口过滤）：${report.pending_mistakes}（共 ${report.pending_mistakes_total ?? report.pending_mistakes} 条，已处理 ${report.pending_mistakes_handled ?? 0} 条）`,
  );
  lines.push('');
  lines.push('## 按任务类型（一条事件可命中多类，按类型耗时允许重叠，之和可能大于总耗时）');
  if (!report.usage.by_type.length) lines.push('（无事件）');
  else {
    lines.push('| 任务类型 | 次数 | 总耗时 |');
    lines.push('|---|---|---|');
    for (const t of report.usage.by_type) {
      lines.push(`| ${t.type} | ${t.count} | ${fmtDuration(t.total_ms)} |`);
    }
  }
  lines.push('');
  lines.push('## 按项目');
  if (!report.usage.by_project.length) lines.push('（无事件）');
  else {
    lines.push('| 项目 | 事件数 | 总耗时 |');
    lines.push('|---|---|---|');
    for (const p of report.usage.by_project) lines.push(`| ${p.project} | ${p.count} | ${fmtDuration(p.total_ms)} |`);
  }
  lines.push('');
  lines.push('## 钩子拦截按制度');
  if (!report.blocks.by_rule.length) lines.push('（无拦截事件）');
  else {
    lines.push('| 制度 | 次数 |');
    lines.push('|---|---|');
    for (const r of report.blocks.by_rule) lines.push(`| ${r.rule} | ${r.count} |`);
  }
  if (report.before_after) {
    const ba = report.before_after;
    lines.push('');
    lines.push(`## 最近一次复盘指令交付前后（观察性，非因果；分界 ${fmtTime(ba.boundary)}；按指令交付时间切分，不代表实际执行复盘）`);
    lines.push(`事件数：前 ${ba.before.usage_events} / 后 ${ba.after.usage_events}；拦截：前 ${ba.before.blocks} / 后 ${ba.after.blocks}`);
    if (ba.by_type.length) {
      lines.push('');
      lines.push('| 任务类型 | 前次数 | 前平均耗时 | 后次数 | 后平均耗时 |');
      lines.push('|---|---|---|---|---|');
      for (const row of ba.by_type) {
        lines.push(`| ${row.type} | ${row.before.count} | ${fmtDuration(row.before.avg_ms)} | ${row.after.count} | ${fmtDuration(row.after.avg_ms)} |`);
      }
    }
  } else {
    lines.push('');
    lines.push('## 最近一次复盘指令交付前后');
    lines.push('（窗口内没有已记录的复盘指令交付，暂无前后对比）');
  }
  return lines.join('\n') + '\n';
}

function main() {
  const argv = process.argv.slice(2);
  let days = 30;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--days') {
      days = Number(argv[i + 1]) || 0;
      i += 1;
    }
  }
  const report = buildReport({ days });
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else process.stdout.write(render(report));
}

if (require.main === module) main();

module.exports = { buildReport, render, summarizeUsage, summarizeBlocks, summarizeCandidates };

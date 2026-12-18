#!/usr/bin/env node
/**
 * L4 度量：聚合本机任务使用事件日志（compiler/.state/usage.jsonl），只读。
 *
 * 用法：
 *   node usage-report.js [--days N] [--json]
 *
 * 默认表格：按任务类型汇总（次数 / 总耗时 / 平均 / 最近一次）与按目录汇总。
 * 日志位置同 record-task-usage.js（TASK_USAGE_STATE 可覆盖目录）。
 */

const fs = require('node:fs');
const path = require('node:path');

const { STATE_DIR } = require('./lib/state-dir');
const { groupOfEvent } = require('./lib/project-group');
const USAGE_LOG = path.join(STATE_DIR, 'usage.jsonl');

function readEvents(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && Array.isArray(ev.types) && ev.types.length) events.push(ev);
    } catch { /* 跳过坏行 */ }
  }
  return events;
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
  return new Date(n).toISOString().slice(0, 16).replace('T', ' ');
}

function summarize(events) {
  const byType = new Map();
  const byCwd = new Map();
  const byProject = new Map();
  for (const ev of events) {
    const dur = Number(ev.duration_ms || 0);
    const ts = Number(ev.ts_end || ev.ts_start || 0);
    for (const t of ev.types) {
      const cur = byType.get(t) || { type: t, count: 0, totalMs: 0, lastTs: 0 };
      cur.count += 1;
      cur.totalMs += dur;
      if (ts > cur.lastTs) cur.lastTs = ts;
      byType.set(t, cur);
    }
    const cwd = String(ev.cwd || '（未知目录）');
    const cur = byCwd.get(cwd) || { cwd, count: 0, totalMs: 0 };
    cur.count += 1;
    cur.totalMs += dur;
    byCwd.set(cwd, cur);

    const pg = groupOfEvent(ev);
    const pcur = byProject.get(pg.key) || { project: pg.project, project_key: pg.project_key, count: 0, totalMs: 0, lastTs: 0 };
    pcur.count += 1;
    pcur.totalMs += dur;
    if (!pcur.project_key && pg.project_key) pcur.project_key = pg.project_key;
    if (ts > pcur.lastTs) pcur.lastTs = ts;
    byProject.set(pg.key, pcur);
  }
  const types = [...byType.values()].sort((a, b) => b.totalMs - a.totalMs || b.count - a.count);
  const cwds = [...byCwd.values()].sort((a, b) => b.totalMs - a.totalMs || b.count - a.count);
  const projects = [...byProject.values()].sort((a, b) => b.totalMs - a.totalMs || b.count - a.count);
  return { totalEvents: events.length, types, cwds, projects };
}

function render(summary, { days }) {
  const lines = [];
  lines.push(`# 任务使用汇总${days ? `（近 ${days} 天）` : '（全部）'}`);
  lines.push(`事件数：${summary.totalEvents}`);
  lines.push('');
  lines.push('## 按任务类型');
  if (!summary.types.length) lines.push('（无事件）');
  else {
    lines.push('| 任务类型 | 次数 | 总耗时 | 平均 | 最近一次 |');
    lines.push('|---|---|---|---|---|');
    for (const t of summary.types) {
      const avg = t.count ? fmtDuration(t.totalMs / t.count) : '—';
      lines.push(`| ${t.type} | ${t.count} | ${fmtDuration(t.totalMs)} | ${avg} | ${fmtTime(t.lastTs)} |`);
    }
  }
  lines.push('');
  lines.push('## 按项目');
  if (!summary.projects || !summary.projects.length) lines.push('（无事件）');
  else {
    lines.push('| 项目 | 事件数 | 总耗时 | 最近一次 |');
    lines.push('|---|---|---|---|');
    for (const p of summary.projects) lines.push(`| ${p.project} | ${p.count} | ${fmtDuration(p.totalMs)} | ${fmtTime(p.lastTs)} |`);
  }
  lines.push('');
  lines.push('## 按目录');
  if (!summary.cwds.length) lines.push('（无事件）');
  else {
    lines.push('| 目录 | 事件数 | 总耗时 |');
    lines.push('|---|---|---|');
    for (const c of summary.cwds) lines.push(`| ${c.cwd} | ${c.count} | ${fmtDuration(c.totalMs)} |`);
  }
  return lines.join('\n') + '\n';
}

function main() {
  const argv = process.argv.slice(2);
  let days = 0;
  let json = false;
  let file = USAGE_LOG;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--days') { days = Number(argv[i + 1]) || 0; i += 1; }
    else if (a === '--file') { file = argv[i + 1] || file; i += 1; }
  }
  let events = readEvents(file);
  if (days > 0) {
    const cutoff = Date.now() - days * 86400000;
    events = events.filter((ev) => Number(ev.ts_end || ev.ts_start || 0) >= cutoff);
  }
  const summary = summarize(events);
  if (json) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } else {
    process.stdout.write(render(summary, { days }));
  }
}

if (require.main === module) main();

module.exports = { readEvents, summarize, fmtDuration, render };

#!/usr/bin/env node
'use strict';

/**
 * 本机状态目录清理预览与受控清理（P2）。
 *
 * 默认只读预览：列出可清理的过期临时文件，不删除任何东西。
 *   node state-gc.js [--state <dir>] [--days 30] [--json]
 *   node state-gc.js --apply [--days 30]      只清理临时/遗留/陈旧锁三类
 *
 * 保护名单（永不清理）：usage / block-events / fp-* / mistake-receipts /
 * commit-gate-token 等授权、评估与审计证据，以及 projects/ 下按项目隔离的复盘台账。
 * 过期授权条目只统计不删除，授权文件本身不清空。
 */

const fs = require('node:fs');
const path = require('node:path');
const { STATE_DIR } = require('./lib/state-dir');

const PROTECTED_FILES = new Set([
  'usage.jsonl',
  'block-events.jsonl',
  'fp-labels.jsonl',
  'fp-suspected.jsonl',
  'fp-correct.jsonl',
  'mistake-receipts.jsonl',
  'commit-gate-token.json',
  'delete-gate-token.json',
  'retro-candidates.jsonl',
  'retro-meta.json',
]);
const EPHEMERAL = [
  [/^activity-.*\.jsonl$/, 'activity'],
  [/^prompt-.*\.json$/, 'prompt'],
  [/^taskctx-.*\.json$/, 'taskctx'],
];
const LEGACY = /^retro-(?:session|pending)-.*\.json$/;
const LOCK_STALE_MS = 24 * 3600 * 1000;

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function expiredTokenEntries(stateDir, now) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(stateDir, 'commit-gate-token.json'), 'utf8'));
  } catch {
    return 0;
  }
  const entries = doc && typeof doc === 'object' ? Object.values(doc) : [];
  return entries.filter((e) => e && typeof e === 'object' && Number(e.expiresAt || e.exp || 0) > 0 && Number(e.expiresAt || e.exp) <= now).length;
}

function collectStateGc(options = {}) {
  const stateDir = path.resolve(options.stateDir || STATE_DIR);
  const now = Number(options.now) || Date.now();
  const days = Number(options.days) > 0 ? Number(options.days) : 30;
  const cutoff = now - days * 86400000;
  const candidates = [];
  const kept = { protectedCount: 0, protectedBytes: 0, otherCount: 0, otherBytes: 0 };

  for (const ent of listDir(stateDir)) {
    if (!ent.isFile()) continue;
    const abs = path.join(stateDir, ent.name);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    const data = { rel: ent.name, path: abs, size: st.size, ageDays: Math.floor((now - st.mtimeMs) / 86400000) };
    if (PROTECTED_FILES.has(ent.name) || /token/i.test(ent.name)) {
      kept.protectedCount += 1;
      kept.protectedBytes += st.size;
      continue;
    }
    let category = null;
    for (const [re, name] of EPHEMERAL) {
      if (re.test(ent.name)) { category = name; break; }
    }
    if (!category && LEGACY.test(ent.name)) category = 'legacy';
    if (!category && /\.bak$/i.test(ent.name)) category = 'backup';
    if (category && st.mtimeMs < cutoff) {
      candidates.push({ ...data, category, applyable: category !== 'backup' });
    } else {
      kept.otherCount += 1;
      kept.otherBytes += st.size;
    }
  }

  const lockDir = path.join(stateDir, '.locks');
  const lockCutoff = now - Math.min(days, 1) * 86400000;
  for (const ent of listDir(lockDir)) {
    if (!ent.isFile()) continue;
    const abs = path.join(lockDir, ent.name);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (st.mtimeMs >= lockCutoff || now - st.mtimeMs < LOCK_STALE_MS) continue;
    candidates.push({
      rel: `.locks/${ent.name}`,
      path: abs,
      size: st.size,
      ageDays: Math.floor((now - st.mtimeMs) / 86400000),
      category: 'lock',
      applyable: true,
    });
  }

  const byCategory = {};
  const totals = { count: candidates.length, bytes: 0, byCategory };
  for (const c of candidates) {
    totals.bytes += c.size;
    byCategory[c.category] = byCategory[c.category] || { count: 0, bytes: 0 };
    byCategory[c.category].count += 1;
    byCategory[c.category].bytes += c.size;
  }
  return {
    stateDir,
    days,
    generatedAt: now,
    candidates: candidates.sort((a, b) => b.size - a.size),
    totals,
    kept,
    expiredTokenEntries: expiredTokenEntries(stateDir, now),
  };
}

function applyStateGc(report) {
  const root = path.resolve(report.stateDir);
  let deleted = 0;
  let bytes = 0;
  const failed = [];
  for (const c of report.candidates || []) {
    if (!c.applyable) continue;
    const abs = path.resolve(c.path);
    if (!abs.startsWith(root + path.sep)) { failed.push(`${c.rel}: 路径不在状态目录内，跳过`); continue; }
    try {
      fs.unlinkSync(abs);
      deleted += 1;
      bytes += c.size;
    } catch (e) {
      failed.push(`${c.rel}: ${e.message}`);
    }
  }
  return { deleted, bytes, failed };
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function renderGc(rep, applied) {
  const lines = [];
  lines.push(`状态目录清理预览：${rep.stateDir}`);
  lines.push(`过期阈值：${rep.days} 天；候选 ${rep.totals.count} 项 / ${fmtBytes(rep.totals.bytes)}`);
  const cats = Object.entries(rep.totals.byCategory || {});
  if (!cats.length) lines.push('（没有可清理候选）');
  for (const [cat, v] of cats) lines.push(`  · ${cat}：${v.count} 项 / ${fmtBytes(v.bytes)}`);
  lines.push(`受保护证据：${rep.kept.protectedCount} 个 / ${fmtBytes(rep.kept.protectedBytes)}（永不清理）；其他保留：${rep.kept.otherCount} 个 / ${fmtBytes(rep.kept.otherBytes)}`);
  lines.push(`过期授权条目：${rep.expiredTokenEntries} 条（只统计，不清理授权文件）`);
  if (applied) {
    lines.push(`已清理：${applied.deleted} 项 / ${fmtBytes(applied.bytes)}${applied.failed.length ? `；失败 ${applied.failed.length}：${applied.failed.join('；')}` : ''}`);
  } else {
    const applyable = (rep.candidates || []).filter((c) => c.applyable).length;
    lines.push(`未执行清理（预览模式）。可清理 ${applyable} 项；加 --apply 只删 activity/prompt/taskctx/legacy/lock，backup 与受保护文件不动。`);
  }
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const opts = { days: 30, json: false, apply: false, stateDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--days') { opts.days = Number(argv[++i]) || 0; if (!opts.days) return { error: '--days 需要正整数' }; }
    else if (a === '--state') { opts.stateDir = argv[++i]; if (!opts.stateDir) return { error: '--state 缺少目录' }; }
    else if (a === '--help' || a === '-h') opts.help = true;
    else return { error: `未知参数：${a}` };
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { console.error(opts.error); process.exit(2); }
  if (opts.help) {
    console.log('用法：node state-gc.js [--state <dir>] [--days N] [--json] [--apply]');
    process.exit(0);
  }
  const rep = collectStateGc(opts);
  const applied = opts.apply ? applyStateGc(rep) : null;
  if (opts.json) process.stdout.write(JSON.stringify({ ...rep, applied }, null, 2) + '\n');
  else process.stdout.write(renderGc(rep, applied));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { collectStateGc, applyStateGc, renderGc, parseArgs, PROTECTED_FILES };
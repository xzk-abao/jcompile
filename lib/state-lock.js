#!/usr/bin/env node
/**
 * 本机状态文件的跨进程互斥（.state/.locks）：多会话同时触发时避免
 * meta/pending/台账的读-改-写丢更新。锁被占用时短暂重试，仍失败则让调用方
 * fail-open（本轮跳过，状态留给下一次），不阻塞用户。
 *
 * 回收陈旧锁：先按 token 快照判断，再把锁文件原子改名到唯一隔离名，核对
 * 移走的正是那把陈旧锁后才删除；改名期间若已被新持有者重建则放回，避免
 * check-then-unlink 误删他人的新锁。持有者进程仍存活时不按 5 分钟硬抢，
 * 只有超过 HARD_STALE_MS 才作为死锁兜底回收。
 */

const fs = require('node:fs');
const path = require('node:path');
const { STATE_DIR } = require('./task-context');

const LOCK_DIR = path.join(STATE_DIR, '.locks');
const STALE_MS = 5 * 60 * 1000;
const HARD_STALE_MS = 30 * 60 * 1000;
// 锁文件先 openSync 再 writeSync，刚创建瞬间内容可能为空，给写入留出宽限
const DEAD_PID_GRACE_MS = 2000;

function sleepSync(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* 短暂忙等，避免引入异步 */
  }
}

function parseToken(content) {
  const token = String(content || '').trim();
  const m = /^(\d+)-/.exec(token);
  return { token, pid: m ? Number(m[1]) : 0 };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

function isStale(info, now) {
  const age = now - info.mtimeMs;
  if (age > HARD_STALE_MS) return true;
  if (!info.pid) return age > STALE_MS;
  if (pidAlive(info.pid)) return false;
  return age > (age > STALE_MS ? 0 : DEAD_PID_GRACE_MS);
}

function readLockInfo(file) {
  try {
    const st = fs.statSync(file);
    const content = fs.readFileSync(file, 'utf8');
    return Object.assign(parseToken(content), { content, mtimeMs: st.mtimeMs });
  } catch {
    return null;
  }
}

function tryReclaimStaleLock(file) {
  const snap = readLockInfo(file);
  if (!snap || !isStale(snap, Date.now())) return false;
  const quarantine = `${file}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(file, quarantine);
  } catch {
    return false;
  }
  let moved = null;
  try {
    moved = fs.readFileSync(quarantine, 'utf8');
  } catch {
    /* 隔离副本读失败按未确认处理 */
  }
  if (moved === snap.content) {
    try { fs.unlinkSync(quarantine); } catch { /* 忽略 */ }
    return true;
  }
  // 检查与改名之间旧锁已被合法释放并重建：用排他写入放回，绝不覆盖他人的新锁
  try {
    fs.copyFileSync(quarantine, file, fs.constants.COPYFILE_EXCL);
  } catch {
    /* 路径已被新持有者占用或复制失败，只能丢弃隔离副本 */
  }
  try { fs.unlinkSync(quarantine); } catch { /* 忽略 */ }
  return false;
}

function acquireLock(name, options) {
  const opts = options || {};
  const retries = Number(opts.retries) || 12;
  const waitMs = Number(opts.waitMs) || 40;
  const safe = String(name || 'state').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'state';
  const file = path.join(LOCK_DIR, `${safe}.lock`);
  try {
    fs.mkdirSync(LOCK_DIR, { recursive: true });
  } catch {
    return null;
  }
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  for (let i = 0; i < retries; i += 1) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, token);
      fs.closeSync(fd);
      return () => {
        try {
          if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file);
        } catch {
          /* 锁已被回收或替换 */
        }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
      tryReclaimStaleLock(file);
      if (i < retries - 1) sleepSync(waitMs);
    }
  }
  return null;
}

module.exports = { acquireLock };

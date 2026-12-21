// 回归探针：自动复盘交付的会话归属与跨会话措辞（RC-94b67a5c / RC-b20d2393）
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-trigger-'));
process.env.TASK_USAGE_STATE = root;
process.env.RETRO_MIN_INTERVAL_MS = '0';
process.env.RETRO_MAX_PER_DAY = '99';
process.env.RETRO_TURN_THRESHOLD = '99';
const { projectStateDir, stateKey } = require('./lib/task-context');
const rt = require('./lib/retro-trigger');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function setup(name) {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# root\n');
  const dir = projectStateDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  return { cwd, dir };
}
function writePending(dir, data) {
  fs.writeFileSync(path.join(dir, `retro-pending-${stateKey(data.session)}.json`), JSON.stringify(data));
}

test('同项目有当前会话 pending 时优先交付当前会话', () => {
  const { cwd, dir } = setup('prefer-current');
  const now = Date.now();
  writePending(dir, { ts: now - 5000, session: 'old-sess', reason: 'turns', transcript: 'D:/x/old.jsonl', cwd, hash: 'h-old', turns: 8 });
  writePending(dir, { ts: now - 1000, session: 'cur-sess', reason: 'turns', transcript: 'D:/x/cur.jsonl', cwd, hash: 'h-cur', turns: 8 });
  const out = rt.onUserPrompt({ prompt: 'hello', session: 'cur-sess', transcript: 'D:/x/cur.jsonl', cwd, isSidechain: false });
  assert.ok(out.includes('D:/x/cur.jsonl'));
  assert.ok(!out.includes('old.jsonl'));
  assert.ok(!out.includes('不是当前会话'));
});

test('仅有其他会话 pending 时跨会话交付须明写复盘对象', () => {
  const { cwd, dir } = setup('cross-session');
  const now = Date.now();
  writePending(dir, { ts: now - 1000, session: 'old-sess', reason: 'session_end', transcript: 'D:/x/old.jsonl', cwd, hash: 'h-old', turns: 8 });
  const out = rt.onUserPrompt({ prompt: 'hello', session: 'cur-sess', transcript: 'D:/x/cur.jsonl', cwd, isSidechain: false });
  assert.ok(out.includes('D:/x/old.jsonl'));
  assert.ok(!out.includes('D:/x/cur.jsonl'));
  assert.ok(out.includes('复盘对象'));
  assert.ok(out.includes('old-sess'));
  assert.ok(out.includes('不是当前会话'));
});
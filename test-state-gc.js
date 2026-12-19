// 回归探针：state-gc 只预览/清理临时状态，不碰授权、评估与审计证据
// 跑法：node test-state-gc.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gc = require('./state-gc.js');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS ${name}${extra ? ` :: ${extra}` : ''}`); }
  else { fail += 1; console.log(`FAIL ${name}${extra ? ` :: ${extra}` : ''}`); }
}

const now = Date.parse('2026-12-19T00:00:00Z');
const day = 86400000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jcompile-gc-test-'));
function put(rel, content, ageDays) {
  const abs = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  const t = new Date(now - ageDays * day);
  fs.utimesSync(abs, t, t);
}
try {
  put('activity-old.jsonl', 'x'.repeat(100), 40);
  put('activity-new.jsonl', 'x', 2);
  put('prompt-old.json', '{}', 40);
  put('prompt-new.json', '{}', 2);
  put('taskctx-old.json', '{}', 40);
  put('retro-session-old.json', '{}', 40);
  put('retro-candidates.jsonl', 'legacy', 40);
  put('usage.jsonl', 'keep', 400);
  put('block-events.jsonl', 'keep', 400);
  put('fp-labels.jsonl', 'keep', 400);
  put('fp-correct.jsonl', 'keep', 400);
  put('commit-gate-token.json', JSON.stringify({ s1: { expiresAt: now - 1000 }, s2: { expiresAt: now + 100000 } }), 400);
  put('settings.json.old.bak', 'bak', 40);
  put('projects/p1/retro-meta.json', 'keep', 400);
  put('.locks/stale.lock', '123-dead', 2);
  put('.locks/fresh.lock', '123-alive', 0.1);

  const rep = gc.collectStateGc({ stateDir: tmp, now, days: 30 });
  const rels = rep.candidates.map((c) => c.rel).sort();
  check('只列过期临时/遗留/陈旧锁/备份候选', JSON.stringify(rels) === JSON.stringify([
    '.locks/stale.lock', 'activity-old.jsonl', 'prompt-old.json', 'retro-session-old.json', 'settings.json.old.bak', 'taskctx-old.json',
  ]), rels.join(','));
  check('受保护文件不进候选', !rels.some((r) => /usage|block-events|fp-|commit-gate|retro-candidates|retro-meta/.test(r)));
  check('统计过期授权条目但不清理', rep.expiredTokenEntries === 1, `expired=${rep.expiredTokenEntries}`);
  check('预览不删除文件', fs.existsSync(path.join(tmp, 'activity-old.jsonl')));

  const preview = gc.renderGc(rep, null);
  check('预览渲染含受保护与 --apply 提示', preview.includes('永不清理') && preview.includes('--apply'));

  const applied = gc.applyStateGc(rep);
  check('apply 只删可清理项', applied.deleted === 5 && applied.failed.length === 0, JSON.stringify(applied));
  check('activity/prompt 旧文件已删、新文件保留', !fs.existsSync(path.join(tmp, 'activity-old.jsonl')) && fs.existsSync(path.join(tmp, 'activity-new.jsonl')));
  check('备份与受保护文件保留', fs.existsSync(path.join(tmp, 'settings.json.old.bak')) && fs.existsSync(path.join(tmp, 'usage.jsonl')) && fs.existsSync(path.join(tmp, 'commit-gate-token.json')));
  check('legacy retro-candidates 保留', fs.existsSync(path.join(tmp, 'retro-candidates.jsonl')));
  check('projects 目录保留', fs.existsSync(path.join(tmp, 'projects', 'p1', 'retro-meta.json')));
  check('新鲜锁保留', fs.existsSync(path.join(tmp, '.locks', 'fresh.lock')));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
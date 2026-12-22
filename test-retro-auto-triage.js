'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-auto-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function setup(name, withInbox) {
  const dir = path.join(ROOT, name);
  const project = path.join(dir, 'project');
  const state = path.join(dir, 'state');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'AGENTS.md'), '# test project\n');
  if (withInbox) {
    fs.mkdirSync(path.join(project, 'docs', 'retro-auto'), { recursive: true });
    fs.writeFileSync(
      path.join(project, 'docs', 'retro-auto', 'observations.md'),
      '# 自动观察记录（未经用户确认）\n<!-- retro-auto: enabled -->\n'
    );
  }
  const env = { ...process.env, TASK_USAGE_STATE: state };
  env.RETRO_REVIEW_SOURCE = '';
  return { dir, project, state, env };
}

function run(ctx, args, input) {
  const cli = path.join(__dirname, 'retro-candidates.js');
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: ctx.project,
    env: ctx.env,
    input,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function record(ctx, cands) {
  const p = run(ctx, ['record', '-'], JSON.stringify(cands));
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(run(ctx, ['list', '--json']).stdout);
}

const base = (overrides) => ({
  category: '文档/知识更新',
  summary: '文档更新观察',
  evidence: '原始证据原话不应出现在观察页',
  target: '02-Areas/示例.md',
  confidence: '中',
  source: 's1',
  ...overrides,
});

test('auto-triage 将低风险候选写入观察页并标 observed，不复制证据', () => {
  const ctx = setup('basic', true);
  record(ctx, [
    base({ summary: '低风险文档观察' }),
    base({ category: '可复用流程', summary: '流程需用户确认' }),
  ]);
  const p = run(ctx, ['auto-triage']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /自动观察 1 条/);
  const list = JSON.parse(run(ctx, ['list', '--json']).stdout);
  const low = list.find((r) => r.summary === '低风险文档观察');
  const flow = list.find((r) => r.summary === '流程需用户确认');
  assert.equal(low.status, 'observed');
  assert.equal(low.decided_by, 'auto');
  assert.equal(low.auto_landed_path, 'docs/retro-auto/observations.md');
  assert.equal(flow.status, 'pending');
  const page = fs.readFileSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md'), 'utf8');
  assert.match(page, new RegExp(low.id));
  assert.match(page, /未经用户确认/);
  assert.ok(!page.includes('原始证据原话不应出现在观察页'), '观察页不得复制证据原话');
  const stats = JSON.parse(run(ctx, ['stats', '--json']).stdout);
  assert.equal(stats.by_status.observed, 1);
  assert.equal(stats.by_status.pending, 1);
  assert.deepEqual(stats.eligible_skills, []);
});

test('未启用观察页的项目 auto-triage 不写任何东西', () => {
  const ctx = setup('disabled', false);
  record(ctx, [base()]);
  const p = run(ctx, ['auto-triage']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /自动观察 0 条/);
  assert.equal(JSON.parse(run(ctx, ['list', '--json']).stdout)[0].status, 'pending');
  assert.ok(!fs.existsSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md')));
});

test('观察页缺少启用标记时不自动观察', () => {
  const ctx = setup('no-marker', false);
  fs.mkdirSync(path.join(ctx.project, 'docs', 'retro-auto'), { recursive: true });
  fs.writeFileSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md'), '# 自动观察记录（未经用户确认）\n');
  record(ctx, [base({ summary: '未启用标记的观察页' })]);
  const p = run(ctx, ['auto-triage']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /自动观察 0 条/);
  assert.equal(JSON.parse(run(ctx, ['list', '--json']).stdout)[0].status, 'pending');
});

test('decide 拒绝或确认 observed 时同步观察页注记', () => {
  const ctx = setup('decide-observed', true);
  record(ctx, [base({ summary: '将被拒绝的观察' }), base({ summary: '将被确认的观察', target: '02-Areas/示例2.md' })]);
  assert.equal(run(ctx, ['auto-triage']).status, 0);
  const list = JSON.parse(run(ctx, ['list', '--json']).stdout);
  const rejectId = list.find((r) => r.summary === '将被拒绝的观察').id;
  const acceptId = list.find((r) => r.summary === '将被确认的观察').id;
  assert.equal(run(ctx, ['decide', rejectId, 'rejected']).status, 0);
  assert.equal(run(ctx, ['decide', acceptId, 'accepted']).status, 0);
  const page = fs.readFileSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md'), 'utf8');
  assert.match(page, new RegExp(`已撤销：${rejectId}`));
  assert.match(page, new RegExp(`已确认：${acceptId}`));
});

test('历史被用户 rejected/accepted 的候选不自动复活', () => {
  const ctx = setup('history', true);
  let list = record(ctx, [base({ summary: '曾被拒绝的候选' })]);
  const id = list[0].id;
  assert.equal(run(ctx, ['decide', id, 'rejected']).status, 0);
  // 落点变化生成新 revision pending
  const f = path.join(ctx.dir, 'rev.json');
  fs.writeFileSync(f, JSON.stringify([base({ summary: '曾被拒绝的候选', target: '02-Areas/新落点.md' })]), 'utf8');
  assert.equal(run(ctx, ['record', f]).status, 0);
  list = JSON.parse(run(ctx, ['list', '--json']).stdout);
  assert.equal(list[0].status, 'pending');
  assert.equal(list[0].revision, 2);
  const p = run(ctx, ['auto-triage']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /自动观察 0 条/);
  assert.equal(JSON.parse(run(ctx, ['list', '--json']).stdout)[0].status, 'pending');
});

test('dry-run 不写台账和观察页', () => {
  const ctx = setup('dry', true);
  record(ctx, [base({ summary: 'dry run 候选' })]);
  const before = fs.readFileSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md'), 'utf8');
  const p = run(ctx, ['auto-triage', '--dry-run']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /预演/);
  assert.equal(JSON.parse(run(ctx, ['list', '--json']).stdout)[0].status, 'pending');
  assert.equal(fs.readFileSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md'), 'utf8'), before);
});

test('revert 撤销自动观察并阻止再次自动采信', () => {
  const ctx = setup('revert', true);
  const list = record(ctx, [base({ summary: '需撤销的观察' })]);
  const id = list[0].id;
  assert.equal(run(ctx, ['auto-triage']).status, 0);
  assert.equal(JSON.parse(run(ctx, ['list', '--json']).stdout)[0].status, 'observed');
  const p = run(ctx, ['revert', id, '--note', '用户认为不成立']);
  assert.equal(p.status, 0, p.stderr);
  const rec = JSON.parse(run(ctx, ['list', '--json']).stdout)[0];
  assert.equal(rec.status, 'rejected');
  assert.equal(rec.decided_by, 'user');
  assert.equal(rec.reverted_from, 'observed');
  const page = fs.readFileSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md'), 'utf8');
  assert.match(page, new RegExp(`已撤销：${id}`));
  // 再次 auto-triage 不复活
  assert.equal(run(ctx, ['auto-triage']).status, 0);
  assert.equal(JSON.parse(run(ctx, ['list', '--json']).stdout)[0].status, 'rejected');
});

test('用户可将 observed 升级 accepted，decided_by 变 user', () => {
  const ctx = setup('promote', true);
  const list = record(ctx, [base({ summary: '可升级的观察' })]);
  const id = list[0].id;
  assert.equal(run(ctx, ['auto-triage']).status, 0);
  assert.equal(run(ctx, ['decide', id, 'accepted', '--note', '用户确认']).status, 0);
  const rec = JSON.parse(run(ctx, ['list', '--json']).stdout)[0];
  assert.equal(rec.status, 'accepted');
  assert.equal(rec.decided_by, 'user');
});

test('observed 候选内容修订后再次 auto-triage 追加新版本观察，不覆盖旧观察', () => {
  const ctx = setup('revise', true);
  const list = record(ctx, [base({ summary: '观察修订前' })]);
  const id = list[0].id;
  assert.equal(run(ctx, ['auto-triage']).status, 0);
  const f = path.join(ctx.dir, 'rev-obs.json');
  fs.writeFileSync(f, JSON.stringify([base({ summary: '观察修订前', target: '02-Areas/新落点.md' })]), 'utf8');
  assert.equal(run(ctx, ['record', f]).status, 0);
  const rec = JSON.parse(run(ctx, ['list', '--json']).stdout)[0];
  assert.equal(rec.status, 'pending');
  assert.equal(rec.revision, 2);
  assert.equal(run(ctx, ['auto-triage']).status, 0);
  const page = fs.readFileSync(path.join(ctx.project, 'docs', 'retro-auto', 'observations.md'), 'utf8');
  assert.match(page, new RegExp(`<!-- ${id} r1 -->`));
  assert.match(page, new RegExp(`<!-- ${id} r2 -->`));
});
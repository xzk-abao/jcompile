// 回归探针：jcompile institutionStats 纯函数（近 30 天拦截数 / last_at / TTL 候选退役）
// 跑法：node test-jcompile-stats.js
const mod = require('./compiler/jcompile.js');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS ${name}${extra ? ` :: ${extra}` : ''}`); }
  else { fail += 1; console.log(`FAIL ${name}${extra ? ` :: ${extra}` : ''}`); }
}

check('institutionStats 已导出为函数', typeof mod.institutionStats === 'function');

if (typeof mod.institutionStats === 'function') {
  const NOW = Date.parse('2026-12-17T00:00:00Z');
  const insts = [
    { id: 'INS-A', name: '甲', status: 'active', since: '2026-01-01' },
    { id: 'INS-B', name: '乙', status: 'active', since: '2026-01-01' },
    { id: 'INS-C', name: '丙', status: 'active', since: '2026-12-10' },
    { id: 'INS-D', name: '丁', status: 'retired', since: '2026-01-01' },
    { id: 'INS-E', name: '戊', status: 'active', since: '2026-01-01' },
    { id: 'INS-F', name: '己', status: 'active', since: '2026-09-18' },
    { id: 'INS-G', name: '庚', status: 'active', since: 'bogus' },
  ];
  const events = [
    { rule: 'INS-A', ts: '2026-12-16T10:00:00Z' },
    { rule: 'INS-A', ts: '2026-12-01T10:00:00Z' },
    { rule: 'INS-A', ts: '2026-08-01T10:00:00Z' }, // 30 天窗口外
    { rule: 'INS-A', ts: '2027-01-01T10:00:00Z' }, // 未来时间戳：不得计入窗口或压制 lastAt/stale
    { rule: 'INS-E', ts: '2026-11-17T00:00:00Z' }, // 恰等于 cutoff（窗口下界含端点）
    { rule: 'INS-UNREG', ts: '2026-12-16T10:00:00Z' }, // 未登记规则事件不应崩
    { rule: 'INS-A', ts: 'not-a-date' }, // 脏 ts 忽略
  ];
  const rows = mod.institutionStats(insts, events, { now: NOW, days: 30, staleDays: 90 });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

  check('近30天计数只含窗口内事件', byId['INS-A'] && byId['INS-A'].n30 === 2, JSON.stringify(byId['INS-A']));
  check('lastAt 取最近一次事件', byId['INS-A'] && String(byId['INS-A'].lastAt).startsWith('2026-12-16'), String(byId['INS-A'] && byId['INS-A'].lastAt));
  check('活跃且近期触发→非 stale', byId['INS-A'] && byId['INS-A'].stale === false);
  check('老制度零触发→stale 候选退役', byId['INS-B'] && byId['INS-B'].stale === true && byId['INS-B'].neverTriggered === true, JSON.stringify(byId['INS-B']));
  check('新制度零触发→非 stale', byId['INS-C'] && byId['INS-C'].stale === false && byId['INS-C'].neverTriggered === true);
  check('retired 不列 stale', byId['INS-D'] && byId['INS-D'].stale === false);
  check('制度行数等于登记数', rows.length === insts.length, `rows=${rows.length}`);
  check('排序按 n30 降序在前', rows[0] && rows[0].id === 'INS-A', rows.map((r) => r.id).join(','));
  check('恰等于 cutoff 的事件计入窗口', byId['INS-E'] && byId['INS-E'].n30 === 1, JSON.stringify(byId['INS-E']));
  check('恰满 90 天未触发→非 stale（大于才判）', byId['INS-F'] && byId['INS-F'].stale === false, JSON.stringify(byId['INS-F']));
  check('since 不可解析→非 stale 且标 sinceInvalid', byId['INS-G'] && byId['INS-G'].stale === false && byId['INS-G'].sinceInvalid === true, JSON.stringify(byId['INS-G']));
  let nullOk = false;
  try {
    const r2 = mod.institutionStats([...insts, null], events, { now: NOW, days: 30, staleDays: 90 });
    nullOk = r2.length === insts.length;
  } catch { nullOk = false; }
  check('insts 含 null 元素不崩', nullOk);
  const r3 = mod.institutionStats(insts, events, { now: NOW, days: NaN, staleDays: NaN });
  check('days/staleDays=NaN 回落默认不静默归零', r3.find((r) => r.id === 'INS-A').n30 === 2);
}

check('trendStats 已导出为函数', typeof mod.trendStats === 'function');
if (typeof mod.trendStats === 'function') {
  const TNOW = Date.parse('2026-12-17T00:00:00Z');
  const tInsts = [
    { id: 'INS-A', name: '甲', status: 'active', since: '2026-01-01' },
    { id: 'INS-B', name: '乙', status: 'active', since: '2026-01-01' },
    { id: 'INS-C', name: '丙', status: 'active', since: '2026-12-10' },
  ];
  const tEvents = [
    { rule: 'INS-A', ts: '2026-12-16T10:00:00Z' },
    { rule: 'INS-A', ts: '2026-12-01T10:00:00Z' },
    { rule: 'INS-A', ts: '2026-11-01T10:00:00Z' },
    { rule: 'INS-A', ts: '2026-10-20T10:00:00Z' },
    { rule: 'INS-A', ts: '2027-01-01T10:00:00Z' },
    { rule: 'INS-B', ts: '2026-11-10T10:00:00Z' },
    { rule: 'INS-C', ts: '2027-01-01T10:00:00Z' },
  ];
  const tRows = mod.trendStats(tInsts, tEvents, { now: TNOW, days: 30 });
  const tById = Object.fromEntries(tRows.map((r) => [r.id, r]));
  check('趋势：近30天2/前30天2/delta0', tById['INS-A'] && tById['INS-A'].current === 2 && tById['INS-A'].prev === 2 && tById['INS-A'].delta === 0, JSON.stringify(tById['INS-A']));
  check('趋势：仅前窗有事件→收敛 delta-1', tById['INS-B'] && tById['INS-B'].current === 0 && tById['INS-B'].prev === 1 && tById['INS-B'].delta === -1, JSON.stringify(tById['INS-B']));
  check('趋势：双窗皆0不入表', !tById['INS-C'] && tRows.length === 2, `rows=${tRows.length}`);
  check('趋势：按近窗计数降序', tRows[0] && tRows[0].id === 'INS-A', tRows.map((r) => r.id).join(','));
}

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

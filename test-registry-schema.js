// 回归探针：registry schema 单一来源（枚举校验与 note 说明一致）
// 跑法：node test-registry-schema.js
const fs = require('node:fs');
const path = require('node:path');

const schema = require('./compiler/registry-schema.js');
const jc = require('./compiler/jcompile.js');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS ${name}${extra ? ` :: ${extra}` : ''}`); }
  else { fail += 1; console.log(`FAIL ${name}${extra ? ` :: ${extra}` : ''}`); }
}

const note = schema.SCHEMA_NOTE;
for (const key of ['scope', 'class', 'carrier', 'severity', 'status', 'agents']) {
  const missing = schema.SCHEMA_ENUMS[key].filter((v) => !note.includes(v));
  check(`note 包含 ${key} 全部枚举值`, missing.length === 0, missing.join(','));
}
check('note 由 schemaNote() 生成', schema.schemaNote() === note && jc.SCHEMA_NOTE === note);
check('jcompile 与 schema 共用同一枚举', JSON.stringify(jc.SCHEMA_ENUMS) === JSON.stringify(schema.SCHEMA_ENUMS));
check('note 包含合并组枚举值', Object.keys(schema.GROUPS).every((g) => note.includes(g)));

const reg = JSON.parse(fs.readFileSync(path.join(__dirname, 'compiler', 'registry.json'), 'utf8'));
check('registry.note 与 schema 说明一致（不一致时运行 schema --write）', schema.checkRegistryNote(reg) === null, String(reg.note || '').slice(0, 40));
check('registry 合并组成员标记一致', schema.checkGroups(reg).length === 0, schema.checkGroups(reg).join('; '));
const badGroup = JSON.parse(JSON.stringify(reg));
badGroup.institutions.find((i) => i.id === 'INS-0011').group = 'no-such-group';
check('checkGroups 拒绝未知合并组', schema.checkGroups(badGroup).some((e) => e.includes('group=no-such-group')));
const missingMember = JSON.parse(JSON.stringify(reg));
missingMember.institutions = missingMember.institutions.filter((i) => i.id !== 'INS-0047');
check('checkGroups 报告合并组缺成员', schema.checkGroups(missingMember).some((e) => e.includes('INS-0047')));
check('registry 每条制度通过 schemaCheck', (() => {
  for (const inst of reg.institutions) {
    const r = jc.schemaCheck(inst);
    if (r.errors.length) return false;
  }
  return true;
})());

const bad = { id: 'INS-9999', name: 'x', scope: 'bad', class: 'mechanical', carrier: 'rule', severity: 'high', status: 'active' };
check('schemaCheck 拒绝非法枚举值', jc.schemaCheck(bad).errors.some((e) => e.includes('scope=bad')));
const okCarrier = { ...bad, scope: 'global', carrier: 'hook' };
check('schemaCheck 拒绝合法 hook 枚举外值', jc.schemaCheck(okCarrier).errors.every((e) => !e.includes('carrier')));

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
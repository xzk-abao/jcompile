// jcompile.js parseExceptions 的回归测试：直接 require 纯函数，断言解析结果
const { parseExceptions } = require('./compiler/jcompile.js');

const cases = [
  { name: '缺省参数返回空', raw: undefined, want: [] },
  { name: '非字符串参数返回空', raw: 42, want: [] },
  { name: '空白字符串返回空', raw: '   ', want: [] },
  { name: '中文分号/英文分号/竖线混合拆分', raw: '出口一；出口二;出口三|出口四', want: ['出口一', '出口二', '出口三', '出口四'] },
  { name: '同输入内重复项保序去重', raw: 'A；A;B|C;A', want: ['A', 'B', 'C'] },
  { name: 'JSON 数组保留内部分隔符', raw: '["出口 A|B","出口C"]', want: ['出口 A|B', '出口C'] },
  { name: 'JSON 数组去重并保留字面竖线', raw: '["a|b;c","a|b;c"]', want: ['a|b;c'] },
  { name: 'JSON 数组非字符串元素 String 化', raw: '[42,true]', want: ['42', 'true'] },
  { name: 'JSON 数组空串/空白项去除', raw: '[" ",""]', want: [] },
  { name: '空 JSON 数组返回空', raw: '[]', want: [] },
  { name: 'JSON 数组 null 元素 String 化', raw: '[null,42]', want: ['null', '42'] },
  { name: '非法 JSON 回退分隔符拆分', raw: '[not json；第二条', want: ['[not json', '第二条'] },
  { name: '每项 trim 与整体空白清理', raw: ' ; A ； B | ', want: ['A', 'B'] },
  { name: '逐条脱敏', raw: '联系 test@example.com', want: ['联系 [邮箱已脱敏]'] },
];

let pass = 0;
for (const c of cases) {
  const got = parseExceptions(c.raw);
  const ok = JSON.stringify(got) === JSON.stringify(c.want);
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${c.name}]`);
  if (!ok) console.log(`   期望=${JSON.stringify(c.want)} 实际=${JSON.stringify(got)}`);
}
console.log(`\n${pass}/${cases.length} 通过`);
process.exit(pass === cases.length ? 0 : 1);
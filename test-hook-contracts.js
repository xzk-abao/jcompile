'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'hook-contract-'));
process.env.TASK_USAGE_STATE = process.env.JCOMPILE_STATE_DIR = root;
process.env.AGENT_GUARD_DIRECT_DELETE_FILE = path.join(root,'fixture.json');
after(() => fs.rmSync(root, {recursive:true, force:true}));
const hook = 'pretool-shell-checks.js';
function run(file, input, options = {}) {
  return spawnSync(process.execPath,[file],{cwd:root,encoding:'utf8',input,timeout:8000,windowsHide:true,...options});
}
for (const tool_name of ['Bash','shell','pwsh']) {
  test(`安全子模块未加载时返回明确拒绝 · ${tool_name}`, () => {
    const copy = path.join(root,hook);
    fs.copyFileSync(path.join(__dirname,hook),copy);
    const r = run(copy,JSON.stringify({tool_name,tool_input:{command:'pwd'}}));
    assert.equal(r.status,0,r.stderr);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision,'deny');
  });
}
test('无效输入拒绝，普通输入放行，进程超时不可作为放行', () => {
  const file = path.join(__dirname,hook);
  for (const bad of ['','not-json','null','[]','{}']) {
    const r = run(file,bad);
    assert.equal(r.status,0);
    assert.equal(JSON.parse(r.stdout).decision,'block');
  }
  const ok = run(file,JSON.stringify({tool_name:'Bash',tool_input:{command:'pwd'},cwd:root}));
  assert.equal(ok.status,0);
  assert.equal(ok.stdout,'');
  const r = run(file,'{}',{timeout:1});
  assert.equal(r.error?.code,'ETIMEDOUT');
  assert.notEqual(r.status,0);
});
test('提示检查缺一项仍能拦截有证据要求的声明，故障可见', () => {
  for (const file of ['stop-hooks.js','verify-completion-claims.js']) fs.copyFileSync(path.join(__dirname,file),path.join(root,file));
  fs.cpSync(path.join(__dirname,'lib'),path.join(root,'lib'),{recursive:true});
  const r = run(path.join(root,'stop-hooks.js'),JSON.stringify({session_id:'fallback',last_assistant_message:'测试通过。'}));
  assert.equal(r.status,0);
  assert.match(r.stderr,/Stop/);
  assert.match(JSON.parse(r.stdout).reason,/INS-0008/);
});
test('长事故名从来源行回查，制度、短事故名和验收不丢', () => {
  const {buildContext} = require('./lib/task-context');
  const rows = [{type:'one',ins:'INS-0001',incidents:'short',acceptance:'first'},
    {type:'two',ins:'INS-0008',incidents:'long-'.repeat(100),acceptance:'second'}];
  const card = buildContext(rows,['one','two'],'index.md');
  for(const part of ['index.md','one','two','INS-0001','INS-0008','first','second','short','事故']) assert.ok(card.includes(part),part);
  assert.doesNotMatch(card,/usage\.jsonl|long-long-long/);
  assert.ok(card.length<300);
});
test('没有可用会话键时不创建共用任务状态', () => {
  const {taskStatePath} = require('./lib/task-context');
  const dir = path.join(root,'project'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'AGENTS.md'),'任务类型索引：index.md\n');
  assert.equal(taskStatePath('default',dir),null);
  const before = fs.readdirSync(root).filter((f)=>f.startsWith('taskctx-'));
  const r = run(path.join(__dirname,'inject-task-context.js'),JSON.stringify({cwd:dir,prompt:'检查状态'}),{env:{...process.env,CLAUDE_CODE_SESSION_ID:''}});
  assert.equal(r.status,0);
  const after = fs.readdirSync(root).filter((f)=>f.startsWith('taskctx-'));
  assert.deepEqual(after,before);
});
test('同名会话在不同项目使用独立任务状态，不跨项目采集', () => {
  const {saveTaskState,readTaskState,taskStatePath} = require('./lib/task-context');
  const usage = require('./record-task-usage');
  const a = path.join(root,'proj-a'), b = path.join(root,'proj-b');
  fs.mkdirSync(a,{recursive:true}); fs.mkdirSync(b,{recursive:true});
  const fa = taskStatePath('same',a), fb = taskStatePath('same',b);
  assert.ok(fa && fb && fa !== fb);
  assert.equal(taskStatePath('same',''),null);
  saveTaskState('same',{ts:Date.now(),types:['甲'],cwd:a,project:a,consumed:false},a);
  saveTaskState('same',{ts:Date.now(),types:['乙'],cwd:b,project:b,consumed:false},b);
  assert.deepEqual(readTaskState('same',a).types,['甲']);
  assert.deepEqual(readTaskState('same',b).types,['乙']);
  usage.evaluate({session_id:'same',cwd:path.join(root,'proj-other')});
  assert.equal(readTaskState('same',a).consumed,false);
  assert.ok(!fs.existsSync(path.join(root,'usage.jsonl')));
  usage.evaluate({session_id:'same',cwd:a});
  const rows = fs.readFileSync(path.join(root,'usage.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].types,['甲']);
  assert.equal(readTaskState('same',a).consumed,true);
  assert.equal(readTaskState('same',b).consumed,false);
});

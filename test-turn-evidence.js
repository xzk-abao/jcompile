'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-evidence-'));
process.env.TASK_USAGE_STATE = process.env.JCOMPILE_STATE_DIR = root;
process.env.JCOMPILE_PENDING = path.join(root, 'pending.jsonl');
process.env.AGENT_GUARD_DIRECT_DELETE_FILE = path.join(root, 'delete.json');
after(() => fs.rmSync(root, { recursive: true, force: true }));
test('常规提问、命令和查询正文不写入活动记录，免备份授权不保存原话', () => {
  const ctx = {cwd:root, session_id:'private'};
  prompt.evaluate({...ctx,prompt:'normal private-value'});
  record.evaluate({...ctx,tool_name:'Bash',tool_input:{command:'npm test -- private-value'},tool_response:{exit_code:0,stdout:'private-value'}});
  assert.equal(completion.evaluate({...ctx,last_assistant_message:'测试通过。'}), null);
  const files = fs.readdirSync(root).filter(name=>/^(prompt|activity)-/.test(name));
  assert.ok(files.length >= 2);
  for (const name of files) assert.ok(!fs.readFileSync(path.join(root,name),'utf8').includes('private-value'));
  if (fs.existsSync(path.join(__dirname,'flag-delete-authorization.js'))) {
    require('./flag-delete-authorization').evaluate({...ctx,prompt:'删除 private-value 不需要备份'});
    const store = JSON.parse(fs.readFileSync(process.env.AGENT_GUARD_DIRECT_DELETE_FILE,'utf8'));
    assert.equal(store.tokens.length,1);
    assert.ok(!JSON.stringify(store).includes('private-value'));
  }
});
const freshness = require('./verify-timeliness-claims');
const completion = require('./verify-completion-claims');
const institution = require('./verify-institution');
const record = require('./record-activity');
const prompt = require('./prompt-institution');
const user = content => ({type: 'user', message: {content}});
const bot = (...content) => ({type: 'assistant', message: {content}});
const say = text => bot({type: 'text', text});
const call = (name, input = {}, id = 'a') => bot({type: 'tool_use', name, input, id});
const result = (content, extra = {}) => user([{type: 'tool_result', tool_use_id: 'a', content, ...extra}]);
function replay(check, ...entries) {
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, [user('请查证'), ...entries].map(x => JSON.stringify(x)).join('\n'));
  return check.evaluate({cwd: root, session_id: 'claude', transcript_path: file});
}
const web = call('WebSearch', {query: 'library release'});
const claim = say('该库最新版本是 3。');
for (const [label, events] of Object.entries({
  '查到错误': [result('network error', {is_error:true})], '无返回': [], '空白': [result('  ')],
  '空列表': [result([{type:'text',text:'{"success":true,"results":[]}'}])],
  '无正文': [result('{"statusCode":200,"markdown":"","metadata":{"title":"x"}}')],
  '无结果措辞': [result('No search results found.')],
  '带查询无结果': [result('No search results for library release')],
  '中文无结果': [result('没有找到搜索结果')],
  '错误响应': [result('{"success":false,"error":"denied"}')],
  '工具不匹配': [result('v3', {tool_use_id: 'b'})], '隔轮': [result('v3'), user('重查')],
})) test(`外部查证缺证据时拦截 · ${label}`, () => assert.ok(replay(freshness, web, ...events, claim)?.reason));
test('正文和成功返回在结论前才生效', () => {
  assert.equal(replay(freshness, web, result([{type:'text',text:'published version 3'}]), claim), null);
  assert.ok(replay(freshness, web, claim, result('version 3'))?.reason);
  assert.ok(replay(freshness, call('Bash',{command:'bsk status'}), result('connected'), claim)?.reason);
});
test('本地核对与网页操作指引分开', () => {
  const local = [call('Read'), result('有依据')];
  assert.equal(replay(freshness, ...local, say('本地清单已勾选，已归档。')),null);
  assert.equal(replay(freshness, ...local, say('已勾选 3 项任务，已归档。')),null);
  assert.ok(replay(freshness, ...local, say('请勾选网站的授权选项。'))?.reason);
  assert.ok(replay(freshness, ...local, say('请在设置里勾选自动更新。'))?.reason);
  assert.ok(replay(freshness, call('Read'),result('error',{is_error:true}),say('已归档。'))?.reason);
  assert.ok(replay(freshness,web,result('version 3'),say('该库最新版本是 3。已归档。'))?.reason);
});
test('本机网关探针放行本机路由可用性陈述，外部断言照常拦截', () => {
  const probe = [call('Bash',{command:'magpie provider test modelscope longcat'}), result('✗ chat 429 限流\n✓ chat 200')];
  assert.equal(replay(freshness, ...probe, say('modelscope 当前限流/部分模型不支持；longcat 现在就能用。')), null);
  assert.ok(replay(freshness, ...probe, say('这个库现在最新版本是 5.2。'))?.reason);
  assert.ok(replay(freshness, say('modelscope 当前限流/部分模型不支持。'))?.reason);
  assert.ok(replay(freshness, call('Bash',{command:'magpie provider test modelscope'}), result('failed',{is_error:true}), say('modelscope 当前限流/部分模型不支持。'))?.reason);
});
test('完成声明区分成功、无返回、错误和后台任务启动', () => {
  const c = call('Bash',{command:'npm test'}), text = say('测试通过。');
  assert.equal(replay(completion,c,result('ok'),text),null);
  for(const events of [[], [result('timeout',{timed_out:true})], [result('failed',{is_error:true})], [result('exit',{exit_code:1})]]) assert.ok(replay(completion,c,...events,text)?.reason);
  assert.ok(replay(completion,call('Bash',{command:'npm test',run_in_background:true}),result('started'),text)?.reason);
  assert.equal(replay(completion,call('pwsh',{script:'python -m unittest discover'}),result('OK'),text),null);
  assert.ok(replay(completion,c,result('ok'),say('测试通过。构建通过。'))?.reason);
});
test('后台任务须完成通知带退出码 0 且输出非空才作完成证据', () => {
  const out = path.join(root, 'bg-ok.out');
  const empty = path.join(root, 'bg-empty.out');
  fs.writeFileSync(out, 'pass 1\n');
  fs.writeFileSync(empty, ' \n');
  const start = () => call('Bash', {command:'npm test', run_in_background:true}, 'bg');
  const started = () => result('Command running in background with ID: bg1. Output is being written to: out', {tool_use_id:'bg'});
  const note = (status, summary, file) => ({
    type:'attachment',
    attachment:{type:'queued_command', prompt:[
      '<task-notification>', '<task-id>bg1</task-id>', '<tool-use-id>bg</tool-use-id>',
      `<output-file>${file}</output-file>`, `<status>${status}</status>`, `<summary>${summary}</summary>`,
      '</task-notification>',
    ].join('\n')},
  });
  const done = (file = out) => note('completed', 'Background command "npm test" completed (exit code 0)', file);
  assert.equal(replay(completion, start(), started(), done(), say('测试通过。')), null);
  assert.ok(replay(completion, start(), started(), say('测试通过。'))?.reason);
  assert.ok(replay(completion, start(), started(), done(empty), say('测试通过。'))?.reason);
  assert.ok(replay(completion, start(), started(), note('failed', 'Background command "npm test" failed with exit code 2', out), say('测试通过。'))?.reason);
  assert.ok(replay(completion, start(), started(), note('completed', 'Background command "npm test" completed (exit code 1)', out), say('测试通过。'))?.reason);
  assert.ok(replay(completion, start(), started(), say('测试通过。'), done())?.reason);
});
test('跨宿主时间线只用同项目、本轮、确定成功且有内容的查证', () => {
  const cwd = path.join(root,'one'), other=path.join(root,'two');
  for (const d of [cwd,other]) fs.mkdirSync(d);
  const ctx = {cwd,session_id:'otherhost'}, stop = {...ctx,last_assistant_message:'最新版本是 3。'};
  const event = {...ctx,tool_name:'WebSearch',tool_input:{query:'private terms'}};
  const ok = {...event,tool_response:{success:true, results:[{title:'release 3'}]}};
  record.evaluate(ok);
  assert.ok(freshness.evaluate(stop)?.reason);
  prompt.evaluate({...ctx,prompt:'first'});
  for(const res of [undefined, 'unknown', {success:false}, {success:true,results:[]}, {exit_code:0,stdout:''}]) {
    record.evaluate({...event,tool_response:res});
    assert.ok(freshness.evaluate(stop)?.reason);
  }
  record.evaluate(ok);
  assert.equal(freshness.evaluate(stop),null);
  assert.ok(freshness.evaluate({...stop,cwd:other})?.reason);
  prompt.evaluate({...ctx,prompt:'again'});
  assert.ok(freshness.evaluate(stop)?.reason);
  assert.ok(completion.evaluate({...stop,last_assistant_message:'测试通过。'})?.reason);
});
test('非 transcript 只有显式退出码或成功标志才算成功，空结果也须如此', () => {
  const ctx = {cwd:root,session_id:'strict-exit'};
  prompt.evaluate({...ctx,prompt:'跑测试'});
  const event = {...ctx,tool_name:'Bash',tool_input:{command:'npm test'}};
  const say = last => completion.evaluate({...ctx,last_assistant_message:last});
  record.evaluate({...event,tool_response:{stdout:'ok',stderr:'',interrupted:false}});
  assert.ok(say('测试通过。')?.reason);
  record.evaluate({...event,tool_response:{stdout:'',interrupted:false}});
  assert.ok(say('测试通过。')?.reason);
  record.evaluate({...event,tool_response:{exit_code:0,stdout:''}});
  assert.equal(say('测试通过。'),null);
  prompt.evaluate({...ctx,prompt:'再跑测试'});
  record.evaluate({...event,tool_response:{ok:true,stdout:'ok'}});
  assert.equal(say('测试通过。'),null);
});
function transcriptFile(name, rows) {
  const file = path.join(root, name);
  fs.writeFileSync(file, rows.map(x => JSON.stringify(x)).join('\n'));
  return file;
}
test('入制度两处触发口径一致，候选标签不触发', () => {
  const file = transcriptFile('candidate.jsonl', [user('这个流程可进制度吗'), say('只是候选。')]);
  assert.equal(institution.evaluate({cwd:root,session_id:'candidate',transcript_path:file}),null);
});
test('入制度 transcript 跳过 isMeta 与系统回显，无起点不借历史回执', () => {
  const metaAfter = transcriptFile('meta-after.jsonl', [
    user('记一下这个错误'), {...user('宿主注入的系统提示'), isMeta:true}, say('已经处理。'),
  ]);
  assert.ok(institution.evaluate({cwd:root,session_id:'meta-after',transcript_path:metaAfter})?.reason);
  const echoAfter = transcriptFile('echo-after.jsonl', [
    user('记一下这个错误'), user('Base directory for this skill:\n/skill'), say('已经处理。'),
  ]);
  assert.ok(institution.evaluate({cwd:root,session_id:'echo-after',transcript_path:echoAfter})?.reason);
  const metaOnly = transcriptFile('meta-only.jsonl', [
    user('今天先聊聊'), {...user('记一下'), isMeta:true}, say('好的。'),
  ]);
  assert.equal(institution.evaluate({cwd:root,session_id:'meta-only',transcript_path:metaOnly}),null);
  fs.appendFileSync(path.join(root,'mistake-receipts.jsonl'),
    JSON.stringify({ts:1,session:'no-start',id:'INS-0001',scope:'global',change:'new',dry_run:false})+'\n');
  const noStart = transcriptFile('no-start.jsonl', [user('记一下这个错误'), say('已入制度。')]);
  assert.ok(institution.evaluate({cwd:root,session_id:'no-start',transcript_path:noStart})?.reason);
});
if (fs.existsSync(path.join(__dirname,'verify-platform-claim.js'))) test('平台规则必须在首次推荐前查到正文', () => {
  const platform = require('./verify-platform-claim');
  const p = call('web_search',{queries:['闲鱼 规则']}), msg = say('闲鱼可以发。');
  assert.equal(replay(platform,p,result('公告内容'),msg),null);
  assert.ok(replay(platform,p,result(''),msg)?.reason);
  assert.ok(replay(platform,p,msg,result('公告内容'),msg)?.reason);
  const ctx = {session_id:'dsh-policy', cwd:root};
  prompt.evaluate({...ctx,prompt:'如何发布'});
  const event = {...ctx,tool_name:'web_search',tool_input:{query:'闲鱼 规则'}};
  const stop = {...ctx,last_assistant_message:'闲鱼可以发。'};
  record.evaluate({...event,tool_response:{success:false}});
  assert.ok(platform.evaluate(stop)?.reason);
  record.evaluate({...event,tool_response:{success:true,results:[{title:'公告'}]}});
  assert.equal(platform.evaluate(stop),null);
});
const codexRow = payload => ({type:'response_item', payload});
const codexUser = text => codexRow({type:'message', role:'user', content:[{type:'text', text}]});
const codexBot = text => codexRow({type:'message', role:'assistant', content:[{type:'text', text}]});
const codexCall = (name, args, id = 'call_1') => codexRow({type:'function_call', name, arguments: JSON.stringify(args), call_id: id});
const codexOut = (output, id = 'call_1') => codexRow({type:'function_call_output', call_id: id, output});
const codexFile = (name, rows) => transcriptFile(name, rows);
test('Codex transcript 识别 shell 测试成功、失败和静默退出', () => {
  const base = [
    codexUser('# AGENTS.md instructions\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>'),
    codexUser('请运行测试'),
    codexCall('exec_command', {cmd:'node --test'}),
  ];
  const ok = codexFile('codex-ok.jsonl', [...base,
    codexOut('Chunk ID: abc\nWall time: 0.2 seconds\nProcess exited with code 0\nOriginal token count: 9\nOutput:\npass 1\n'),
    codexBot('测试通过。'),
  ]);
  assert.equal(completion.evaluate({cwd:root,session_id:'codex-ok',transcript_path:ok,last_assistant_message:'测试通过。'}),null);
  const silent = codexFile('codex-silent.jsonl', [...base,
    codexOut('Chunk ID: abc\nWall time: 0.2 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n'),
    codexBot('测试通过。'),
  ]);
  assert.equal(completion.evaluate({cwd:root,session_id:'codex-silent',transcript_path:silent,last_assistant_message:'测试通过。'}),null);
  const fail = codexFile('codex-fail.jsonl', [...base,
    codexOut('Chunk ID: abc\nWall time: 0.2 seconds\nProcess exited with code 1\nOriginal token count: 3\nOutput:\nfail\n'),
    codexBot('测试通过。'),
  ]);
  assert.ok(completion.evaluate({cwd:root,session_id:'codex-fail',transcript_path:fail,last_assistant_message:'测试通过。'})?.reason);
});
test('Codex transcript 跳过 hook_prompt 回填并保留本轮工具证据', () => {
  const file = codexFile('codex-hook-prompt.jsonl', [
    codexUser('请运行测试'),
    codexCall('exec_command', {cmd:'node --test'}),
    codexOut('Chunk ID: abc\nProcess exited with code 0\nOutput:\npass 1\n'),
    codexBot('测试通过。'),
    codexUser('<hook_prompt hook_run_id="stop:1:/home/x/.codex/hooks.json">请补证据</hook_prompt>'),
    codexBot('测试通过。`node --test` 退出码 0。'),
  ]);
  assert.equal(completion.evaluate({cwd:root,session_id:'codex-hook-prompt',transcript_path:file,last_assistant_message:'测试通过。`node --test` 退出码 0。'}),null);
  const wrapped = codexFile('codex-hook-prompt-wrapped.jsonl', [
    codexUser('请运行测试'),
    codexCall('exec_command', {cmd:'node --test'}),
    codexOut('Chunk ID: abc\nProcess exited with code 0\nOutput:\npass 1\n'),
    codexUser('Reminder: <hook_prompt hook_run_id="stop:1">请补证据</hook_prompt>'),
    codexBot('测试通过。'),
  ]);
  assert.equal(completion.evaluate({cwd:root,session_id:'codex-hook-prompt-wrapped',transcript_path:wrapped,last_assistant_message:'测试通过。'}),null);
});
test('Codex transcript 包装输出、metadata 退出码与异常输出不误判成功', () => {
  const base = [
    codexUser('请运行测试'),
    codexCall('exec_command', {cmd:'node --test'}),
  ];
  const failed = [
    ['wrapped-object', JSON.stringify({content:[{type:'text',text:'Chunk ID: abc\nProcess exited with code 1\nOutput:\nfail'}]})],
    ['wrapped-array', JSON.stringify([{type:'input_text',text:'Chunk ID: abc\nProcess exited with code 1\nOutput:\nfail'}])],
    ['metadata-exit', {output:'fail text', metadata:{exit_code:1}}],
    ['timeout-text', JSON.stringify([{type:'input_text',text:'command timed out after 10000 milliseconds'}])],
    ['negative-exit', 'Exit code -1\nkilled by signal'],
  ];
  for (const [name, output] of failed) {
    const file = codexFile(`codex-bad-${name}.jsonl`, [...base, codexOut(output), codexBot('测试通过。')]);
    assert.ok(completion.evaluate({cwd:root,session_id:`codex-bad-${name}`,transcript_path:file,last_assistant_message:'测试通过。'})?.reason, name);
  }
  const emptyWeb = codexFile('codex-empty-web.jsonl', [
    codexUser('查一下这个库最新版本'),
    codexCall('magpie_web_search__web_search', {query:'library latest version'}),
    codexOut(JSON.stringify([{type:'input_text',text:'Wall time: 0.2 seconds\nProcess exited with code 0\nOutput:\n'}])),
    codexBot('该库最新版本是 3。'),
  ]);
  assert.ok(freshness.evaluate({cwd:root,session_id:'codex-empty-web',transcript_path:emptyWeb,last_assistant_message:'该库最新版本是 3。'})?.reason);
});
test('Codex transcript 纯图片用户轮不继承上一轮证据', () => {
  const file = codexFile('codex-image-turn.jsonl', [
    codexUser('请运行测试'),
    codexCall('exec_command', {cmd:'node --test'}),
    codexOut('Chunk ID: abc\nProcess exited with code 0\nOutput:\npass 1\n'),
    codexBot('测试通过。'),
    codexRow({type:'message', role:'user', content:[{type:'input_image', image_url:'data:image/png;base64,AA=='}]}),
    codexBot('测试通过。'),
  ]);
  assert.ok(completion.evaluate({cwd:root,session_id:'codex-image-turn',transcript_path:file,last_assistant_message:'测试通过。'})?.reason);
});
test('Codex transcript 跳过 user_instructions 包装的指令起点', () => {
  const { readTurn } = require('./lib/turn-evidence');
  const file = codexFile('codex-user-instructions.jsonl', [
    codexUser('<user_instructions># AGENTS.md instructions\n记一下这个错误</user_instructions>'),
    codexBot('好的。'),
  ]);
  const turn = readTurn({cwd:root,session_id:'codex-user-instructions',transcript_path:file,last_assistant_message:'好的。'});
  assert.equal(turn.userText, '');
});
test('Codex transcript 不把 firecrawl 批量任务发起当查证正文', () => {
  const file = codexFile('codex-web-batch.jsonl', [
    codexUser('查一下这个库最新版本'),
    codexCall('firecrawl__firecrawl_batch_create', {urls:['https://example.com']}),
    codexOut(JSON.stringify([{type:'input_text',text:'Wall time: 0.2 seconds\nOutput:\n{"id":"job_1","status":"completed","data":{"version":"3"}}'}])),
    codexBot('该库最新版本是 3。'),
  ]);
  assert.ok(freshness.evaluate({cwd:root,session_id:'codex-web-batch',transcript_path:file,last_assistant_message:'该库最新版本是 3。'})?.reason);
});
test('Codex transcript 识别数组命令与 write_stdin 回收的测试结果', () => {
  const arrayCmd = codexFile('codex-array-cmd.jsonl', [
    codexUser('请运行测试'),
    codexCall('shell', {command:['npm','test']}),
    codexOut('Chunk ID: abc\nProcess exited with code 0\nOutput:\npass 1\n'),
    codexBot('测试通过。'),
  ]);
  assert.equal(completion.evaluate({cwd:root,session_id:'codex-array-cmd',transcript_path:arrayCmd,last_assistant_message:'测试通过。'}),null);
  const background = codexFile('codex-background.jsonl', [
    codexUser('请运行测试'),
    codexCall('exec_command', {cmd:'node --test'}, 'call_1'),
    codexOut('Chunk ID: abc\nWall time: 0.1 seconds\nProcess running with session ID 5011\nOriginal token count: 0\nOutput:\n','call_1'),
    codexCall('write_stdin', {session_id:5011, chars:''}, 'call_2'),
    codexOut('Chunk ID: def\nWall time: 0.2 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\npass 1\n','call_2'),
    codexBot('测试通过。'),
  ]);
  assert.equal(completion.evaluate({cwd:root,session_id:'codex-background',transcript_path:background,last_assistant_message:'测试通过。'}),null);
  const emptyBackground = codexFile('codex-background-empty.jsonl', [
    codexUser('请运行测试'),
    codexCall('exec_command', {cmd:'node --test'}, 'call_1'),
    codexOut('Chunk ID: abc\nWall time: 0.1 seconds\nProcess running with session ID 5011\nOriginal token count: 0\nOutput:\n','call_1'),
    codexCall('write_stdin', {session_id:5011, chars:''}, 'call_2'),
    codexOut('Chunk ID: def\nWall time: 0.2 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n','call_2'),
    codexBot('测试通过。'),
  ]);
  assert.ok(completion.evaluate({cwd:root,session_id:'codex-background-empty',transcript_path:emptyBackground,last_assistant_message:'测试通过。'})?.reason);
});
test('Codex transcript 识别 search_pro 与 library_read 查证，正文退出码措辞不误判', () => {
  const search = codexFile('codex-search-pro.jsonl', [
    codexUser('查一下这个库最新版本'),
    codexCall('EnhancedSearch__search_pro', {query:'library latest version'}),
    codexOut(JSON.stringify([{type:'input_text',text:'Wall time: 0.2 seconds\nOutput:\n{"results":[{"title":"release 3"}]}' }])),
    codexBot('该库最新版本是 3。'),
  ]);
  assert.equal(freshness.evaluate({cwd:root,session_id:'codex-search-pro',transcript_path:search,last_assistant_message:'该库最新版本是 3。'}),null);
  const library = codexFile('codex-library-read.jsonl', [
    codexUser('查一下这个库最新版本'),
    codexCall('firecrawl__alexandria_library_read', {library:'example'}),
    codexOut(JSON.stringify([{type:'input_text',text:'Wall time: 0.2 seconds\nOutput:\n{"records":[{"version":"3"}]}'}])),
    codexBot('该库最新版本是 3。'),
  ]);
  assert.equal(freshness.evaluate({cwd:root,session_id:'codex-library-read',transcript_path:library,last_assistant_message:'该库最新版本是 3。'}),null);
  const prose = codexFile('codex-exit-prose.jsonl', [
    codexUser('查一下这个库最新版本'),
    codexCall('magpie_web_search__web_search', {query:'library release notes'}),
    codexOut('The docs say you might see Exit code 1 in the log; Process exited with code 1 is only an example. The request timed out'),
    codexBot('该库最新版本是 3。'),
  ]);
  assert.equal(freshness.evaluate({cwd:root,session_id:'codex-exit-prose',transcript_path:prose,last_assistant_message:'该库最新版本是 3。'}),null);
});
test('Codex transcript 识别 MCP 查证返回正文并按 web 计证', () => {
  const file = codexFile('codex-web.jsonl', [
    codexUser('查一下这个库最新版本'),
    codexCall('magpie_web_search__web_search', {query:'library latest version'}),
    codexOut(JSON.stringify([{type:'input_text', text:'Wall time: 0.2 seconds\nOutput:\n{"results":[{"title":"release 3"}]}' }])),
    codexBot('该库最新版本是 3。'),
  ]);
  assert.equal(freshness.evaluate({cwd:root,session_id:'codex-web',transcript_path:file,last_assistant_message:'该库最新版本是 3。'}),null);
  const empty = codexFile('codex-web-empty.jsonl', [
    codexUser('查一下这个库最新版本'),
    codexCall('magpie_web_search__web_search', {query:'library latest version'}),
    codexOut(JSON.stringify([{type:'input_text', text:'Wall time: 0.2 seconds\nOutput:\nNo search results found.' }])),
    codexBot('该库最新版本是 3。'),
  ]);
  assert.ok(freshness.evaluate({cwd:root,session_id:'codex-web-empty',transcript_path:empty,last_assistant_message:'该库最新版本是 3。'})?.reason);
});

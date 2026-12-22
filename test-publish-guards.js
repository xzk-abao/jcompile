// 只向钩子传合成输入，不执行发布命令，不借用宿主授权。
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-test-'));
process.env.TASK_USAGE_STATE = process.env.JCOMPILE_STATE_DIR = tmp;
const flag = require('./flag-commit-authorization');
const gate = require('./check-commit-gate');
const staged = require('./check-staged-secrets');
const input = { session_id: 'test-one', cwd: tmp, tool_name: 'exec_command' };
const denied = (command) => Boolean(gate.evaluate({ ...input, tool_input: { command } }));
function check(name, ok) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name);
  if (!ok) process.exitCode = 1;
}

try {
  check('条件跨逗号不授权', ['若检查无误，提交', '如果测试通过，请提交并推送', '没问题的话，push'].every(s => !flag.authorizedActions(s).length));
  const sameSet = (a, b) => a.length === b.length && b.every(x => a.includes(x));
  check('授权类前缀是指令', sameSet(flag.authorizedActions('授权提交并且推送'), ['commit', 'push'])
    && sameSet(flag.authorizedActions('我授权提交'), ['commit'])
    && sameSet(flag.authorizedActions('我批准推送'), ['push']));
  check('冒号后疑问不抵消前置指令', sameSet(flag.authorizedActions('提交并且推送清理范围：是否批准处理上面 A 项'), ['commit', 'push']));
  check('冒号后疑问句本身不授权', !flag.authorizedActions('是否批准提交？').length
    && !flag.authorizedActions('提交并且推送：现在吗？').length
    && !flag.authorizedActions('部署流程：提交代码触发构建').length);
  flag.evaluate({ ...input, prompt: '只提交，不要 push' });
  check('单动作授权', !denied('git commit -m ok') && denied('git push'));
  check('逐动作核对', denied('git commit -m ok && git push'));
  check('cmd 字段', Boolean(gate.evaluate({ ...input, tool_input: { cmd: 'git push' } })));
  check('禁止通配暂存后连接其他命令', Boolean(staged.evaluate({ ...input, tool_input: { cmd: 'git add .; git status' } })));
  check('暂存和提交要分步核验', Boolean(staged.evaluate({ ...input, tool_input: { command: 'git add file && git commit' } })));
  check('带选项的提交仍核对目录', Boolean(staged.evaluate({ ...input, tool_input: { command: 'git -C other commit' } })));
  check('不保存用户原话', !fs.readFileSync(path.join(tmp, 'commit-gate-token.json'), 'utf8').includes('只提交'));
  const other = gate.evaluate({ ...input, session_id: 'test-two', tool_input: { command: 'git push' } });
  check('拒绝理由不列出其他会话', other && !other.reason.includes(input.session_id));
  flag.evaluate({ ...input, prompt: '请提交并推送' });
  check('双动作授权', !denied('git commit -m ok && git push'));
  check('通过后仍属条件授权', !flag.authorizedActions('测试通过后，请提交').length);
  flag.evaluate({ ...input, prompt: '先别推送' });
  check('明确撤销推送，提交授权不变', denied('git push') && !denied('git commit'));
  flag.evaluate({ ...input, prompt: '暂时不要提交' });
  check('明确撤销提交', denied('git commit'));
  flag.evaluate({ ...input, prompt: '请提交并推送' });
  check('不借用缺失 cwd 的授权', Boolean(gate.evaluate({ ...input, cwd: '', tool_input: { command: 'git push' } })));
  check('提交动作不能附带自动暂存', ['-a', '-am msg', '--all', '--only -- path', '-m msg -- path'].every(args => {
    try { return Boolean(staged.evaluate({ ...input, tool_input: { command: 'git commit ' + args } })); }
    catch { return false; }
  }));
  check('显式切换目录不能借用当前授权', denied('git -C "other repo" commit') && denied('cd other && git push'));
  check('只读不受影响', !denied('git -C other status') && !denied('git log --oneline'));
  check('非 shell 正文不处理', !gate.evaluate({ ...input, tool_name: 'apply_patch', tool_input: { cmd: 'git push' } }));

  const repo = path.join(tmp, 'staged-repo');
  fs.mkdirSync(repo, { recursive: true });
  const g = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  g('init');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  g('add', 'base.txt');
  g('commit', '-m', 'init');
  fs.writeFileSync(path.join(repo, '.env.production'), 'APP_MODE=prod\n');
  g('add', '-f', '.env.production');
  const repoInput = { session_id: 'test-one', cwd: repo, tool_name: 'exec_command', tool_input: { command: 'git commit -m ok' } };
  check('新增未跟踪 .env.production 仍拦截', Boolean(staged.evaluate(repoInput)));
  g('commit', '-m', 'track env');
  fs.writeFileSync(path.join(repo, '.env.production'), 'APP_MODE=prod2\n');
  g('add', '.env.production');
  check('HEAD 已跟踪的 .env.production 修改放行', !staged.evaluate(repoInput));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

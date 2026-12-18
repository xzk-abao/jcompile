// DSH 原生运行时冒烟测试（Linux node 执行）。
// jcompile test 的 fixture 用 process.execPath 启动子进程，在 Windows 上只覆盖 Windows node；
// 本脚本在 WSL 下用 Linux node 真正跑代表性 hook，重点覆盖 DSH matcher 的 bash/pwsh 与 Stop 分派。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : ''));
  cond ? pass++ : fail++;
};

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jcompile-dsh-state-'));
const cwdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jcompile-dsh-cwd-'));
const baseEnv = Object.assign({}, process.env, {
  TASK_USAGE_STATE: stateDir,
  JCOMPILE_STATE_DIR: stateDir,
  CLAUDE_CODE_SESSION_ID: '',
});

function runHook(script, payload, envExtra) {
  const r = spawnSync(process.execPath, [path.join(__dirname, script)], {
    cwd: cwdDir,
    input: JSON.stringify(payload || {}),
    encoding: 'utf8',
    timeout: 15000,
    env: Object.assign({}, baseEnv, envExtra || {}),
  });
  let out = null;
  try { out = JSON.parse(String(r.stdout || '').trim() || 'null'); } catch { out = null; }
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), out };
}

try {
  // 1) PreToolUse：DSH 的 pwsh 工具名必须进入三个子检查，不能被提前放行
  const psBad = 'powershell -NoProfile -Command "Get-Process | Where-Object { $_.Name -match \'x\' }"';
  const r1 = runHook('pretool-shell-checks.js', {
    hook_event_name: 'PreToolUse', tool_name: 'pwsh',
    tool_input: { command: psBad }, session_id: 'dsh-smoke-1', cwd: cwdDir,
  });
  check('PreToolUse pwsh 危险内联 → deny', r1.status === 0 && r1.out && r1.out.decision === 'block' && r1.out.hookSpecificOutput.permissionDecision === 'deny', r1.stdout.slice(0, 120));

  const r2 = runHook('pretool-shell-checks.js', {
    hook_event_name: 'PreToolUse', tool_name: 'bash',
    tool_input: { command: 'echo hello' }, session_id: 'dsh-smoke-2', cwd: cwdDir,
  });
  check('PreToolUse bash 普通命令 → 放行', r2.status === 0 && !r2.stdout.trim(), r2.stdout.slice(0, 120));

  const r3 = runHook('pretool-shell-checks.js', {
    hook_event_name: 'PreToolUse', tool_name: 'pwsh',
    tool_input: { command: 'echo hello' }, session_id: 'dsh-smoke-3', cwd: cwdDir,
  });
  check('PreToolUse pwsh 普通命令 → 放行', r3.status === 0 && !r3.stdout.trim(), r3.stdout.slice(0, 120));

  const r4 = runHook('pretool-shell-checks.js', {
    hook_event_name: 'PreToolUse', tool_name: 'bash',
    tool_input: { command: 'git add .' }, session_id: 'dsh-smoke-4', cwd: cwdDir,
  });
  check('PreToolUse bash 暂存通配 → deny', r4.status === 0 && r4.out && r4.out.decision === 'block', r4.stdout.slice(0, 120));

  // 2) UserPromptSubmit：普通提问不注入、不抛异常（不碰真实 state）
  const r5 = runHook('user-prompt-hooks.js', {
    hook_event_name: 'UserPromptSubmit', prompt: '今天几号', session_id: 'dsh-smoke-5', cwd: cwdDir,
  });
  check('UserPromptSubmit 普通提问 → exit 0 无输出', r5.status === 0 && !r5.stdout.trim(), (r5.stderr || r5.stdout).slice(0, 120));

  // 3) Stop：JCOMPILE_HOST=dsh 走 usage + verify-institution + doc-health，不因缺字段崩溃
  const r6 = runHook('stop-hooks.js', {
    hook_event_name: 'Stop', session_id: 'dsh-smoke-6', cwd: cwdDir,
    stop_hook_active: false, transcript_path: '', last_assistant_message: undefined,
  }, { JCOMPILE_HOST: 'dsh' });
  check('Stop JCOMPILE_HOST=dsh → exit 0 且输出合法（或不输出）', r6.status === 0 && (r6.out === null || typeof r6.out.decision === 'string'), (r6.stderr || r6.stdout).slice(0, 160));

  // 4) DSH 会话日志补 last_assistant_message：用合成 zstd 日志验证读取与末条选取
  const { lastAssistantMessage } = require('./lib/dsh-last-assistant');
  const zstFile = path.join(cwdDir, 'session.v4.jsonl.zstd');
  const py = 'import sys,json,zstandard as zstd\n' +
    'lines=[{"type":"assistant/message","data":{"message":{"role":"assistant","content":[{"type":"text","text":"旧回复"}]}}},' +
    '{"type":"assistant/message","data":{"message":{"role":"assistant","content":[{"type":"text","text":"最终回复"}]}}}]\n' +
    'with open(sys.argv[1],"wb") as f:\n' +
    '    with zstd.ZstdCompressor().stream_writer(f) as w:\n' +
    '        w.write((chr(10).join(json.dumps(x,ensure_ascii=False) for x in lines)+chr(10)).encode())\n';
  const wz = spawnSync('python3', ['-c', py, zstFile], { encoding: 'utf8' });
  check('合成 DSH 会话日志 zstd 写入', wz.status === 0, (wz.stderr || '').slice(0, 120));
  const last = lastAssistantMessage('probe', { file: zstFile });
  check('从 DSH 会话日志读取末条 assistant 文本', last === '最终回复', JSON.stringify(last));

  // 5) 运行平台身份：本脚本必须是在 Linux node 下执行（提醒以后别用 Windows 跑它）
  check('运行平台为 linux（此测试只验证 DSH 原生 Linux node）', process.platform === 'linux', process.platform);
} finally {
  try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(cwdDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

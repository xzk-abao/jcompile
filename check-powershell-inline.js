#!/usr/bin/env node
/**
 * PreToolUse hook (matcher: Bash|PowerShell) —— Windows PowerShell 调用门
 *
 * 规则来源：全局 CLAUDE.md「Windows PowerShell 调用规范」（2026-11-21 用户拍板规范化）。
 * 教训：同一会话内联 `powershell -Command` 连踩三坑——`$_`/`\$var` 被 bash 先行展开
 * （产出 "unsetenv.Name" 类怪错）、嵌套引号 `(Get-Date)'...'` 解析错误、无 BOM 的
 * UTF-8 .ps1 被 PowerShell 5.1 按 GBK 读取导致中文字面量解析炸。自然语言提醒不顶用，
 * 在这里机械 deny，强制改走 .ps1 + BOM + -File。
 *
 * deny 条件（仅当命令里出现 powershell/pwsh 时扫描整条命令）：
 *   1) \$ / \` —— bash 双引号转义 workaround 信号，本身就是坑中坑
 *   2) $ + 变量名字符，处于双引号内或无引号区 —— bash 会先行变量展开
 *   3) 反引号（双引号内或无引号区）—— bash 命令替换 + PS 转义符双重风险
 *   4) \" —— 尝试嵌套转义引号，bash→PS 双层引号解析错误高发点
 *   5) -File 指向的 .ps1 含非 ASCII 字节但无 UTF-8 BOM —— PS 5.1 按 GBK 解析会炸
 * bash 单引号内的 $/反引号安全（bash 不展开），放行；纯字面量内联命令放行。
 */

const fs = require('fs');
const { logBlock } = require('./lib/block-log');

const PS_RE = /(?:^|[\s;&|(])(?:powershell|pwsh)(?:\.exe)?(?=$|[\s;)|&])/i;
const { SHELL_TOOL } = require('./lib/shell-tool');

function scanQuoting(cmd) {
  const hits = [];
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const nx = cmd[i + 1] || '';

    if (inSingle) {                       // bash 单引号：内容原样传给 PS，安全区
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {                       // bash 双引号：$ ` \" 都会被 bash 动手脚
      if (ch === '\\') {
        if (nx === '$') hits.push('\\$ 转义美元（bash 双引号硬撑的信号，改用 .ps1 文件）');
        else if (nx === '`') hits.push('\\` 转义反引号（同上）');
        else if (nx === '"') hits.push('\\" 嵌套转义引号（bash→PS 双层引号解析错误高发点）');
        if (nx) i++;
        continue;
      }
      if (ch === '"') { inDouble = false; continue; }
      if (ch === '$' && /[A-Za-z_{#$@?!0-9]/.test(nx)) hits.push('$' + nx + '（双引号内变量引用，bash 会先行展开）');
      if (ch === '`') hits.push('反引号（双引号内 bash 会执行命令替换；PS 里还是转义符）');
      continue;
    }

    // 无引号区
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '\\') {
      if (nx === '$') hits.push('\\$ 转义美元（bash 转义 workaround 信号）');
      else if (nx === '`') hits.push('\\` 转义反引号（同上）');
      else if (nx === '"') hits.push('\\" 嵌套转义引号');
      if (nx) i++;
      continue;
    }
    if (ch === '`') hits.push('反引号（bash 命令替换风险）');
    if (ch === '$' && /[A-Za-z_{#$@?!0-9]/.test(nx)) hits.push('$' + nx + '（无引号变量引用，bash 会先行展开）');
  }
  return [...new Set(hits)];
}

function checkPsFile(cmd) {
  const m = /-File\s+["']?([^\s"']+\.ps1)["']?/i.exec(cmd);
  if (!m) return null;
  const candidates = [m[1]];
  const g = /^\/([a-zA-Z])\/(.*)/.exec(m[1]);
  if (g) candidates.push(g[1].toUpperCase() + ':/' + g[2]);
  for (const c of candidates) {
    let buf;
    try { if (fs.existsSync(c)) buf = fs.readFileSync(c); else continue; } catch { continue; }
    const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
    let nonAscii = false;
    for (const b of buf) { if (b > 0x7F) { nonAscii = true; break; } }
    return (nonAscii && !hasBom) ? c : null;
  }
  return null;
}

function evaluate(input) {
  let command = '';
  let sessionId = 'default';
  try {
    // Codex 的 shell 工具名不一定是 Bash；只按“有 command 的 shell 类工具”判断
    const toolName = String((input && input.tool_name) || '');
    if (toolName && !SHELL_TOOL.test(toolName)) return null;
    command = String((input && input.tool_input && input.tool_input.command) || '');
    if (!command) return null;
    sessionId = String((input && input.session_id) || process.env.CLAUDE_CODE_SESSION_ID || 'default');
  } catch { return null; }

  if (!PS_RE.test(command)) return null;

  const hits = scanQuoting(command);
  const badFile = checkPsFile(command);

  if (!hits.length && !badFile) return null;

  const lines = ['PowerShell 调用门拦截（规则见全局 CLAUDE.md「Windows PowerShell 调用规范」）。命中问题：'];
  lines.push(...hits.map((h) => '  · ' + h));
  if (badFile) lines.push('  · -File 脚本 ' + badFile + ' 含非 ASCII 字节但无 UTF-8 BOM（PS 5.1 按 GBK 解析）');
  lines.push('');
  lines.push('正确做法：');
  lines.push('  ① 用 Write 工具把逻辑写成 .ps1（脚本消息尽量纯英文；中文输出用 Out-File -Encoding utf8 落文件）');
  lines.push("  ② 脚本含非 ASCII 时补 BOM：printf '\\xef\\xbb\\xbf' | cat - a.ps1 > a.bom.ps1 && mv a.bom.ps1 a.ps1");
  lines.push('  ③ powershell -NoProfile -ExecutionPolicy Bypass -File a.ps1 执行；复杂结果写文件再读回');
  lines.push('  纯字面量内联 -Command（无 $、无反引号、无嵌套引号）不受此门限制');

  logBlock({
    rule: 'INS-0003',
    hook: 'check-powershell-inline.js',
    event: 'PreToolUse',
    session: sessionId,
    detail: hits.join('；'),
    excerpt: command,
  });

  return {
    rule: 'INS-0003',
    hook: 'check-powershell-inline.js',
    reason: lines.join('\n'),
  };
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      const out = evaluate(input);
      if (!out) process.exit(0);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: out.reason,
        },
      }));
    } catch (e) {
      // 安全类检查异常不得静默放行
      const reason = `安全检查 powershell-inline 异常，未能确认安全，已按 fail-closed 阻断：${e && e.message ? e.message : e}`;
      process.stdout.write(JSON.stringify({
        decision: 'block',
        reason,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      }));
    }
  });
}

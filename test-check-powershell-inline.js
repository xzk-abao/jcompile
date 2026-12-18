// check-powershell-inline.js 的回归测试：cases.json 驱动，spawn node 执行 hook，比对 deny/allow
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOOK = path.join(__dirname, 'check-powershell-inline.js');
const FIXDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'test-pshook-'));
process.on('exit', () => { try { fs.rmSync(FIXDIR, { recursive: true, force: true }); } catch {} });

// fixture: 无 BOM 含中文的 ps1 / 有 BOM 的 ps1
const cnBody = "# 测试脚本\r\nWrite-Host '中文内容' # 含非ASCII\r\n";
fs.writeFileSync(path.join(FIXDIR, 'no-bom.ps1'), cnBody, 'utf8');
fs.writeFileSync(path.join(FIXDIR, 'with-bom.ps1'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(cnBody, 'utf8')]));

const cases = [
  { name: 'A 本次事故$_双引号', cmd: `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'x' } | Select Name"`, want: 'deny' },
  { name: 'B \\$转义美元', cmd: `powershell -NoProfile -Command "\\$p='D:\\\\tools\\\\x.exe'"`, want: 'deny' },
  { name: 'C 纯字面量', cmd: `powershell -NoProfile -Command "Get-Date -Format 'yyyy-MM-dd'"`, want: 'allow' },
  { name: 'D 管道无变量', cmd: `powershell -NoProfile -Command "Get-Process | Select-Object Name"`, want: 'allow' },
  { name: 'E 反引号', cmd: `powershell -NoProfile -Command "Write-Host \`hi\`"`, want: 'deny' },
  { name: 'F 无BOM中文ps1', cmd: `powershell -NoProfile -ExecutionPolicy Bypass -File '${FIXDIR.replace(/\//g, '\\')}\\no-bom.ps1'`, want: 'deny' },
  { name: 'G 有BOM中文ps1', cmd: `powershell -NoProfile -ExecutionPolicy Bypass -File '${FIXDIR.replace(/\//g, '\\')}\\with-bom.ps1'`, want: 'allow' },
  { name: 'H 普通git命令', cmd: `git status`, want: 'allow' },
  { name: 'I 无引号$env', cmd: `powershell -Command "$env:TEMP"`, want: 'deny' },
  { name: 'J 单引号安全区$_', cmd: `powershell -NoProfile -Command 'Get-Process | Where-Object { $_.Name -eq "cc" }'`, want: 'allow' },
  { name: 'K 中文echo头+字面量', cmd: `powershell -NoProfile -Command "'=== msiexec 命令行 ==='"`, want: 'allow' },
  { name: 'L 嵌套\\"', cmd: `powershell -NoProfile -Command "Get-ItemProperty \\"HKLM:\\\\Software\\" | Format-List"`, want: 'deny' },
];

let pass = 0;
for (const c of cases) {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: c.cmd }, session_id: 'regression-test' });
  const r = spawnSync('node', [HOOK], { input: payload, encoding: 'utf8' });
  const decided = (r.stdout || '').includes('"permissionDecision":"deny"') ? 'deny' : 'allow';
  const ok = decided === c.want;
  if (ok) pass++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${c.name}] 期望=${c.want} 实际=${decided}`);
  if (!ok) console.log('   命令: ' + c.cmd + '\n   输出: ' + (r.stdout || '').slice(0, 200));
}
console.log(`\n${pass}/${cases.length} 通过`);
process.exit(pass === cases.length ? 0 : 1);

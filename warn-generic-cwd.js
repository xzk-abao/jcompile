#!/usr/bin/env node
// 根治“项目记忆混进通用桶”：会话从非项目通用目录启动时阻断提醒。
// Claude Code 按【启动目录】给记忆分桶；在 C:\Windows\System32 启动，
// 任何项目工作产生的记忆都会落进 C--Windows-System32 通用桶，造成多项目串味。
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let cwd = '';
  try {
    const payload = JSON.parse(raw || '{}');
    cwd = String(payload.cwd || process.cwd() || '');
  } catch {
    cwd = process.cwd() || '';
  }
  const norm = cwd.replace(/\\/g, '/').toUpperCase();
  // 只精确命中通用目录，避免误伤其下的真实项目（=== 比较，不做前缀匹配）
  const genericDirs = ['C:/WINDOWS/SYSTEM32', 'C:/WINDOWS'];
  const hit = genericDirs.some((d) => norm === d);
  if (!hit) process.exit(0);

  console.error(
    '【记忆分桶警告】当前会话从通用目录启动：' + cwd + '\n' +
    'Claude Code 按启动目录隔离项目记忆；继续在此会话做项目工作，记忆会全部写进通用桶（C--Windows-System32），再次造成项目串味。\n' +
    '请退出本会话 → cd 到具体项目根目录（如 D:/work/my-project）→ 重新启动 claude。'
  );
  process.exit(2);
});

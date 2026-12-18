#!/usr/bin/env node
/**
 * SessionEnd（全局钩子，P0 自动复盘触发）：会话结束时若自上次复盘后
 * 至少有 N 轮用户提问，就只写一条本机 pending 标记；真正的复盘指令由
 * 下一次 UserPromptSubmit（inject-task-context.js）注入，不在退出阶段做重活。
 * 状态只写 compiler/.state，不碰任何仓库；异常静默 exit 0。
 */

const { onSessionEnd } = require('./lib/retro-trigger');
const { sessionOf } = require('./lib/task-context');

let raw = '';
process.stdin.on('data', (chunk) => (raw += chunk));
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(raw || '{}');
    if (input.isSidechain || input.agent_id || input.agent_type) process.exit(0); // 子代理会话不写复盘 pending
    onSessionEnd({
      session: sessionOf(input),
      transcript: String(input.transcript_path || ''),
      cwd: String(input.cwd || ''),
    });
  } catch {
    // 静默放行
  }
  process.exit(0);
});

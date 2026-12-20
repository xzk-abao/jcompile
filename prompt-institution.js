#!/usr/bin/env node
/**
 * UserPromptSubmit hook —— 错误入制度提醒
 *
 * 用户说“进制度 / 记一下”时，把流程注入当轮上下文；Stop 侧
 * verify-institution.js 负责确认这件事真的做了。任何异常静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { jcompileCommand, jcompileAdminCommand, fixturesPath } = require('./lib/hook-paths');
const { redact } = require('./lib/redact');
const { STATE_DIR } = require('./lib/state-dir');
const { sessionArgOf, quoteArg } = require('./lib/session');
const { cleanPrompt, isSystemEchoPrompt } = require('./lib/system-echo');
const { HARD_TRIGGER, SOFT_TRIGGER } = require('./lib/institution-trigger');
const MAX_PROMPT = 4000;

const { scope } = require('./lib/turn-evidence');
const { randomUUID } = require('node:crypto');

// 每轮更换标记，避免同毫秒内前一轮活动被复用。只有复盘触发需要脱敏文本。
function savePrompt(input, prompt) {
  try {
    const files = scope(input);
    if (!files) return;
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const text = HARD_TRIGGER.test(prompt) || SOFT_TRIGGER.test(prompt) ? redact(prompt).slice(0, MAX_PROMPT) : '';
    fs.writeFileSync(files.prompt, JSON.stringify({ts: Date.now(), turn: randomUUID(), hostTurn: input.turn_id, prompt: text}), 'utf8');
    const cutoff = Date.now() - 7 * 86400000;
    for (const f of fs.readdirSync(STATE_DIR)) {
      if (!/^(prompt|activity)-/.test(f)) continue;
      const p = path.join(STATE_DIR, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* 忽略单个文件 */ }
    }
  } catch { /* 状态失败不影响提醒 */ }
}

function evaluate(input) {
  try {
    input = input || {};
    const prompt = cleanPrompt(String(input.prompt || input.user_prompt || ''));
    const systemEcho = isSystemEchoPrompt(prompt) || prompt.length > MAX_PROMPT;
    if (prompt && !isSystemEchoPrompt(prompt)) savePrompt(input, systemEcho ? '' : prompt);
    if (systemEcho || !HARD_TRIGGER.test(prompt)) return null;

    const sessionArg = sessionArgOf(input.session_id || input.turn_id || '');
    const sessionFlag = sessionArg ? ` --session "${sessionArg}"` : '';
    const cwdArg = quoteArg(input.cwd || '');
    const cwdFlag = cwdArg ? ` --cwd "${cwdArg}"` : '';
    return [
      '📌 用户要求把这次 AI 错误入制度（jcompile）。本轮必须完成：',
      `1. 运行 ${jcompileCommand('mistake --text "<这次错误的具体描述>"')}${sessionFlag}${cwdFlag}；已有制度能覆盖时加 --id INS-xxxx。`,
      '   作用域：默认按当前目录所属项目归 --scope project；用户明确要求全局制度时才加 --scope global。',
      `2. 在 ${fixturesPath} 补正例与反例，没有反例不算完成。`,
      `3. 跑 ${jcompileAdminCommand('test <ID>')}，报告先红后绿；再跑 ${jcompileAdminCommand('doctor')} 核对接线。`,
      '4. 错误来自 hook 或工具自身缺陷时，同时给出修复补丁路径。',
      '没有实际执行成功（dry-run 或失败不算），就不要说“已入制度”。',
    ].join('\n');
  } catch {
    return null;
  }
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw || '{}');
      const context = evaluate(input);
      if (!context) process.exit(0);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: context,
        },
      }));
    } catch {
      process.exit(0);
    }
  });
}

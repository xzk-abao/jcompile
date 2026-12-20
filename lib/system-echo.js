'use strict';

// 宿主会把会话摘要、Stop 钩子反馈、技能正文、子 Agent 回传包装成 UserPromptSubmit 输入，
// 这些不算用户提问。所有读 prompt 的钩子统一走这里，避免各写一份正则漏过滤。
const ORCA_INJECTED = /^\s*\[Orca:[\s\S]*?>>>\s*/;
const SYSTEM_ECHO = /^\s*(?:This session is being continued from a previous conversation|Stop hook feedback|Stop hook blocking error|<hook_prompt\b|Base directory for this skill:|pending-mistakes\.jsonl|\[Subagent hand-back\]|Another Claude session sent a message|\[SYSTEM NOTIFICATION|This is an automated background-task event)/;
// 宿主可能把系统通知/子代理回传包装后再送进来：除开头锚点外，再检查前 1200 字里的强标识，
// 避免把其中的“你搞错了”“这是误报”等引文当用户说话。
const SYSTEM_ECHO_ANY = /(?:Another Claude session sent a message:|<agent-message\b|<task-notification\b|<hook_prompt\b|\[Subagent hand-back\]|\[SYSTEM NOTIFICATION|Stop hook feedback:|Stop hook blocking error:|Base directory for this skill:|This session is being continued from a previous conversation)/;

function cleanPrompt(prompt) {
  // Orca 并行会话列表用 <<< ... >>> 包在用户消息前面，去掉后才算用户正文
  return String(prompt || '').replace(ORCA_INJECTED, '');
}

function isSystemEchoPrompt(prompt) {
  const s = cleanPrompt(prompt);
  if (SYSTEM_ECHO.test(s)) return true;
  return SYSTEM_ECHO_ANY.test(s.slice(0, 1200));
}

module.exports = {
  ORCA_INJECTED,
  SYSTEM_ECHO,
  SYSTEM_ECHO_ANY,
  cleanPrompt,
  isSystemEchoPrompt,
};

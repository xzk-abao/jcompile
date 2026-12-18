#!/usr/bin/env node
'use strict';

/**
 * 会话 ID 入参清洗：prompt-institution 注入的 --session 与 verify-institution 比对
 * 必须同源，否则带特殊字符的 session_id 会被过滤成不同字符串而互相不认。
 */
function sessionArgOf(session) {
  return String(session || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80);
}

// 传给 Agent 的 shell 参数：路径去掉双引号，避免破坏提示里的 `--cwd "..."` 示例
function quoteArg(value) {
  return String(value || '').replace(/"/g, '').replace(/[\r\n]/g, ' ').trim();
}

module.exports = { sessionArgOf, quoteArg };

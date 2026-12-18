#!/usr/bin/env node
/**
 * UserPromptSubmit hook —— 提交授权标记（提交门·授权侧）
 *
 * 规则来源：默认规则包 INS-0002（提交门：commit/push 需用户明确授权）。
 *
 * 原理：用户消息命中"提交/commit/push"字样 → 写授权 token（绑定 session_id 和
 * cwd 对应的 project_key，TTL 10 分钟）。配套 check-commit-gate.js（PreToolUse）
 * 仅在同会话、同项目且授权有效时放行。本 hook 任何异常都静默放行，绝不阻塞提问。
 */

const fs = require('fs');
const path = require('path');
const { cleanPrompt, isSystemEchoPrompt } = require('./lib/system-echo');
const { projectKey } = require('./lib/task-context');
const { STATE_DIR } = require('./lib/state-dir');

// 提交 token 与其它运行状态同目录：DSH 的 Landlock 只允许写工作区，
// 若放在仓库根目录（/mnt/...）DSH 钩子会 EACCES，授权永远写不出来。
const TOKEN_PATH = path.join(STATE_DIR, 'commit-gate-token.json');
const TTL_MS = 10 * 60 * 1000;

function evaluate(input) {
  try {
    const prompt = cleanPrompt(String((input && input.prompt) || ''));
    // 子 Agent 回传/系统回显里的“提交”不是用户授权
    if (!prompt || isSystemEchoPrompt(prompt)) return null;
    // 子会话下 UserPromptSubmit 可能不带 session_id，退回环境变量；否则授权永远写不出来
    const sessionId = String((input && input.session_id) || process.env.CLAUDE_CODE_SESSION_ID || '');
    if (!prompt || !sessionId) return null;

    // 授权关键词：明确说出"提交/commit/push"（提问/陈述也算——token 只影响
    // 模型 git commit 是否被拦，误写无害；真正防的是"用户没说过就自己 commit"）
    const lower = prompt.toLowerCase();
    const authorized =
      /提交/.test(prompt) || /\bcommits?\b/.test(lower) || /\bpush(es|ed)?\b/.test(lower);
    if (!authorized) return null;

    const currentKey = projectKey(input.cwd || process.cwd());
    if (!currentKey) return null;
    const now = Date.now();
    let store = {};
    try {
      const prev = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
      if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
        // 兼容旧版单条格式 {session_id, created_at}
        if (prev.session_id && typeof prev.created_at === 'number') {
          store[prev.session_id] = { created_at: prev.created_at, project_key: prev.project_key, prompt_excerpt: prev.prompt_excerpt };
        } else {
          store = prev;
        }
      }
    } catch {
      // 文件不存在或损坏：从空表开始
    }
    // 清理过期条目，避免文件随窗口数增长
    for (const sid of Object.keys(store)) {
      const t = store[sid];
      if (!t || typeof t.created_at !== 'number' || now - t.created_at > TTL_MS) delete store[sid];
    }
    // 按 session 分键，每个会话只保留最近一次授权的项目
    store[sessionId] = { created_at: now, project_key: currentKey, prompt_excerpt: prompt.slice(0, 120) };
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(store, null, 2));
  } catch {
    // 静默：授权标记失败最多导致后续 commit 被 ask/deny，用户重说一次即可
  }
  return null;
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      evaluate(input);
    } catch {
      // 任何异常静默放行，绝不阻塞提问
    }
    process.exit(0);
  });
}

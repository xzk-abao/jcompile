#!/usr/bin/env node
/**
 * UserPromptSubmit（全局钩子）：按用户消息匹配任务类型，把「当前项目」本地
 * 任务类型索引对应行注入上下文，并记录本轮类型供 Stop 侧采集。
 * 同时承担自动复盘触发交付（P0）：轮次/纠正/SessionEnd/时间兜底达到条件时，
 * 在同一份 additionalContext 里追加只读复盘指令。
 *
 * 作用域：按 cwd 逐级向上找最近的显式治理根（含 contract.yaml 或非 delta 的根 AGENTS.md；子目录 delta AGENTS.md 以「父契约：」开头跳过；仅 .git/CLAUDE.md 不算根），
 * 只读该项目根内由根 AGENTS.md/CLAUDE.md 的 `任务类型索引：<相对路径>` 指针（或固定候选路径）
 * 指定的本地索引；无项目根或无本地索引时不注入，绝不回退读其它项目的索引。
 * 跨 Agent：Claude Code / Codex / DSH 在各自的 UserPromptSubmit 注册本脚本。
 * 宁缺勿滥：无命中且无到期复盘时不输出；任何异常静默放行，不阻塞用户提问。
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  isSystemEchoPrompt,
  parseMatchRules,
  matchTypes,
  parseRows,
  buildContext,
  resolveTaskIndex,
  readTaskIndexFile,
  saveTaskState,
  sessionOf,
  cleanPrompt,
} = require('./lib/task-context');
const { onUserPrompt, isReviewerPrompt, isManualRetroPrompt } = require('./lib/retro-trigger');

function evaluate(input) {
  try {
    input = input || {};
    const prompt = cleanPrompt(input.prompt || '');
    if (!prompt || isSystemEchoPrompt(prompt)) return null;
    // 子 Agent/评审会话不注入任务卡、不写父会话 taskctx、不计数
    if (input.isSidechain || input.agent_id || input.agent_type || isReviewerPrompt(prompt)) return null;

    const session = sessionOf(input);
    const transcript = String(input.transcript_path || '');
    // 缺 cwd 不回落到钩子进程 cwd，避免把无归属会话误记到别的项目/索引
    const cwd = String(input.cwd || '');
    if (!cwd || !path.isAbsolute(cwd)) return null;
    const { projectRoot, indexPath } = resolveTaskIndex(cwd);

    // 手动 /retro（含 Claude Code 展开后的命令正文）：只让触发引擎清 pending/记交付，不注入任务卡
    if (isManualRetroPrompt(prompt)) {
      onUserPrompt({ prompt, session, transcript, cwd, isSidechain: false });
      return null;
    }

    // 任务卡与复盘交付互不连坐：索引读取失败时仍要交付 pending 中的复盘指令
    let matched = [];
    let context = '';
    try {
      if (indexPath) {
        const md = readTaskIndexFile(indexPath, projectRoot);
        matched = matchTypes(prompt, parseMatchRules(md));
        if (matched.length) {
          // 只向模型展示项目内相对路径，采集状态仍用绝对路径。
          const source = path.relative(projectRoot, indexPath).split(path.sep).join('/');
          context = buildContext(parseRows(md), matched, source);
        }
      }
    } catch {
      matched = [];
      context = '';
    }

    const retroInstruction = onUserPrompt({ prompt, session, transcript, cwd, isSidechain: false });

    if (!context) {
      // 未命中也要清掉本轮旧状态，避免上一轮未消费的类型延续到这一轮
      try {
        saveTaskState(session, {
          ts: Date.now(),
          types: [],
          index: indexPath || null,
          project: projectRoot || null,
          consumed: true,
        }, cwd);
      } catch { /* 忽略 */ }
      if (!retroInstruction) return null;
    } else {
      // 记录本轮命中的任务类型与开始时间；Stop 钩子据此向本机 usage.jsonl 记一条事件（不写任何仓库）
      try {
        saveTaskState(session, {
          ts: Date.now(),
          types: matched,
          index: indexPath,
          cwd,
          project: projectRoot || null,
          consumed: false,
        }, cwd);
      } catch { /* 状态写入失败不影响注入 */ }
    }

    const additionalContext = [context, retroInstruction].filter(Boolean).join('\n\n');
    return additionalContext || null;
  } catch {
    return null; // 任何异常静默放行，绝不阻塞用户
  }
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw || '{}');
      const additionalContext = evaluate(input);
      if (!additionalContext) process.exit(0);
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext },
        }),
      );
    } catch {
      process.exit(0);
    }
  });
}

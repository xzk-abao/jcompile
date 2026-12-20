#!/usr/bin/env node
/**
 * Stop（全局钩子，采集层）：把本轮命中的任务类型与耗时追加到本机
 * `compiler/.state/usage.jsonl`，不写任何仓库文件（知识库/业务仓都不碰）。
 *
 * 事件：{v:1, event_id, ts_start, ts_end, duration_ms, session, cwd, project, project_key, types[]}
 * 状态来自 inject-task-context.js 落的 taskctx-<项目+会话摘要>.json（含项目根 project）；写完置 consumed 防重复。
 * 任何异常静默 exit 0，绝不阻塞。
 */

const fs = require('node:fs');
const path = require('node:path');
const { USAGE_LOG, readTaskState, saveTaskState, sessionOf, projectKey } = require('./lib/task-context');

const MAX_AGE_MS = 24 * 3600000;

function evaluate(input) {
  try {
    if (!input) input = {};
    if (input.isSidechain || input.agent_id || input.agent_type) return null;
    const session = sessionOf(input);
    const stateCwd = String(input.cwd || '');
    const state = readTaskState(session, stateCwd);
    if (!state || state.consumed || !Array.isArray(state.types) || !state.types.length) return null;

    const now = Date.now();
    const age = now - Number(state.ts || 0);
    if (!(age >= 0) || age > MAX_AGE_MS) {
      saveTaskState(session, { ...state, consumed: true }, stateCwd);
      return null;
    }

    // cwd 与 project_key 同源：以分类时记录的 state.cwd 为准，回落值两处一致
    const projectCwd = state.cwd || input.cwd || state.project || '';
    const event = {
      v: 1,
      event_id: `${session}:${state.ts}`,
      ts_start: Number(state.ts),
      ts_end: now,
      duration_ms: age,
      session,
      cwd: String(projectCwd),
      project: state.project || null,
      project_key: projectKey(projectCwd),
      types: state.types,
    };
    fs.mkdirSync(path.dirname(USAGE_LOG), { recursive: true });
    if (fs.existsSync(USAGE_LOG)) {
      const st = fs.statSync(USAGE_LOG);
      if (st.size > 0) {
        const fd = fs.openSync(USAGE_LOG, 'r');
        const b = Buffer.alloc(1);
        fs.readSync(fd, b, 0, 1, st.size - 1);
        fs.closeSync(fd);
        if (b[0] !== 10) fs.appendFileSync(USAGE_LOG, '\n', 'utf8');
      }
    }
    fs.appendFileSync(USAGE_LOG, JSON.stringify(event) + '\n', 'utf8');
    saveTaskState(session, { ...state, consumed: true }, stateCwd);
  } catch {
    // 采集失败不影响任何流程
  }
  return null;
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', () => {
    try {
      evaluate(JSON.parse(raw || '{}'));
    } catch { /* 采集失败不影响任何流程 */ }
    process.exit(0);
  });
}

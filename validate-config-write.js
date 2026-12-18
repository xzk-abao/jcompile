#!/usr/bin/env node
/**
 * PostToolUse hook —— 配置文件写入后 parse 校验（INS-0020）
 *
 * 写入 .json 后立刻读回解析；失败就把错误反馈给模型，避免“写坏了才发现”。
 * 跳过 tsconfig/jsconfig（允许注释）与 node_modules/.git；YAML 无依赖解析，暂不校验。
 * 任何异常静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { logBlock } = require('./lib/block-log');

const EDIT_TOOL = /^(Edit|Write|MultiEdit|apply_patch)$/i;

function candidates(input) {
  const ti = input.tool_input || {};
  const out = [];
  if (ti.file_path) out.push(String(ti.file_path));
  if (ti.path) out.push(String(ti.path));
  const patch = String(ti.command || ti.patch || ti.input || ti.diff || '');
  for (const m of patch.matchAll(/^\*\*\* (?:Update|Add) File:\s*(.+)$/gm)) out.push(m[1].trim());
  return out;
}

function evaluate(input) {
  try {
    const i = input || {};
    const tool = String(i.tool_name || '');
    if (!EDIT_TOOL.test(tool)) return null;

    const cwd = String(i.cwd || process.cwd());
    const errors = [];
    for (const p of candidates(i)) {
      if (!/\.json$/i.test(p)) continue;
      if (/(^|[\\/])(node_modules|\.git)[\\/]/i.test(p)) continue;
      if (/^(tsconfig|jsconfig).*\.json$/i.test(path.basename(p))) continue;

      const full = path.isAbsolute(p) ? p : path.resolve(cwd, p);
      let text;
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue; // 删除文件或尚未落盘
      }
      try {
        JSON.parse(text);
      } catch (e) {
        errors.push(`${p}: ${e.message}`);
      }
    }

    if (!errors.length) return null;
    const reason = [
      '配置写入后解析失败（INS-0020）：JSON 已落盘但无法 parse，请立即修复。',
      ...errors.map((e) => '  · ' + e),
      '修改配置必须读入→parse→只改目标字段→写回→回读校验；不要对全文做字符串替换。',
    ].join('\n');
    logBlock({
      rule: 'INS-0020',
      hook: 'validate-config-write.js',
      event: 'PostToolUse',
      session: i.session_id || i.turn_id || 'default',
      detail: errors.join('；'),
    });
    return { rule: 'INS-0020', hook: 'validate-config-write.js', reason };
  } catch { /* 异常静默放行 */ }
  return null;
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw || '{}');
      const out = evaluate(input);
      if (out && out.reason) {
        process.stdout.write(JSON.stringify({ decision: 'block', reason: out.reason }));
      }
    } catch { /* 异常静默放行 */ }
    process.exit(0);
  });
}

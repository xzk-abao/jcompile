#!/usr/bin/env node
/**
 * SessionStart hook —— 注入关键制度摘要（INS-0023）
 *
 * 每次会话启动时，把 registry 里 scope 为 global/machine、active 且 critical/high 的制度压缩成几行，
 * 作为 additionalContext 注入；项目级（project）制度不进入全局摘要，由项目本地索引/规则承载。
 * 排序 critical 优先，超过上限时明确提示未展示条数，不悄悄截断。
 *
 * 台账路径：JCOMPILE_REGISTRY 覆盖；默认取 ./compiler/registry.json。
 * 文件缺失或解析失败 → 静默放行。
 */

const fs = require('node:fs');
const path = require('node:path');
const { jcompileAdminCommand } = require('./lib/hook-paths');
const { resolveTaskIndex } = require('./lib/task-context');

const REG = process.env.JCOMPILE_REGISTRY || path.join(__dirname, 'compiler', 'registry.json');
const MAX = 16;
const MAX_LINE = 120;
const GLOBAL_SCOPES = new Set(['global', 'machine']);
const SEVERITY_ORDER = { critical: 0, high: 1 };

// 按分号/逗号切在完整分句上：硬切 120 字会把 "PostToolUse" 切成 "Pos"
function clip(s, max = MAX_LINE) {
  const t = String(s || '');
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const cut = Math.max(head.lastIndexOf('；'), head.lastIndexOf(';'), head.lastIndexOf('，'));
  return (cut >= max / 2 ? head.slice(0, cut) : head) + '…';
}

let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  try {
    let input = {};
    try {
      input = JSON.parse(raw || '{}') || {};
    } catch {
      input = {};
    }
    if (!fs.existsSync(REG)) process.exit(0);
    const reg = JSON.parse(fs.readFileSync(REG, 'utf8'));
    const eligible = (reg.institutions || [])
      .map((item, index) => ({ item, index }))
      .filter(
        ({ item }) =>
          item &&
          item.status === 'active' &&
          GLOBAL_SCOPES.has(item.scope || 'global') &&
          Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, item.severity),
      )
      .sort((a, b) => SEVERITY_ORDER[a.item.severity] - SEVERITY_ORDER[b.item.severity] || a.index - b.index)
      .map(({ item }) => item);
    const items = eligible.slice(0, MAX);
    if (items.length === 0) process.exit(0);

    const lines = items.map((i) => {
      const action = clip(i.action);
      return action ? `- ${i.id} ${i.name}：${action}` : `- ${i.id} ${i.name}`;
    });
    const omitted = eligible.length - items.length;
    if (omitted > 0) lines.push(`- 另有 ${omitted} 条全局/机器级高优先级制度未展示，见完整台账`);
    const cwd = String(input.cwd || process.cwd());
    const { projectRoot, indexPath } = resolveTaskIndex(cwd);
    if (indexPath) {
      const rel = path.relative(projectRoot, indexPath).split(path.sep).join('/');
      lines.push(`任务开始前：先看 ${rel} 对应任务类型行（制度 ID + 事故归档）`);
    }
    const context = [
      '📚 本机关键制度（jcompile 台账，全局/机器级 active + critical/high）：',
      ...lines,
      `以上为全局与机器级制度摘要；其中机械类由 hook/Stop 拦截，语义/治理类靠 Agent 遵守；完整台账：${jcompileAdminCommand('ledger')}`,
    ].join('\n');

    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: context,
      },
    }));
  } catch {
    process.exit(0);
  }
});
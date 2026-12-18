#!/usr/bin/env node
/**
 * UserPromptSubmit hook —— 不熟功能先调研（research-before-build）
 *
 * 规则来源：默认规则包 INS-0004（不熟功能先调研再动手）。
 * Skill 靠 description 自动匹配，可能漏触发；本 hook 命中"写功能/引依赖"
 * 类请求时向上下文强制注入提醒并点名 skill，作为兜底。
 *
 * 与 check-timeliness.js 同一模式：异常一律放行，绝不阻塞用户提问。
 */

const { cleanPrompt, isSystemEchoPrompt } = require('./lib/system-echo');

function evaluate(input) {
  const prompt = cleanPrompt(String((input && input.prompt) || ''));
  if (!prompt || isSystemEchoPrompt(prompt)) return null;

  // "写功能/引依赖"触发词（中英文）
  const TRIGGERS = [
    '实现', '开发一个', '写一个', '做一个', '新增一个', '新加一个', '加一个',
    '接入', '集成', '引入', '自研', '搭一个',
    'implement', 'build a', 'add a feature', 'integrate', 'using a library',
  ];

  // 明显不是"新功能开发"的请求不打扰
  const SKIP = [
    '报错', '修复', '异常', '为什么', '什么是', '解释', '对比一下', '怎么看',
    'debug', 'fix ', 'error', 'why ', 'what is', 'explain',
  ];

  const lower = prompt.toLowerCase();
  if (SKIP.some((k) => lower.includes(k.toLowerCase()))) return null;
  const hit = TRIGGERS.find((k) => lower.includes(k.toLowerCase()));
  if (!hit) return null;

  return (
    `🔎 硬规则触发（hook 命中关键词「${hit}」）：若这是实现不熟悉的功能或引入新依赖，` +
    '必须先调用 research-before-build skill——先查产品内部已有职责（PFE），再联网调研 GitHub/包生态' +
    '（至少 3 个候选，核对维护活跃度、LICENSE、依赖兼容性、issues/CVE 踩坑），' +
    '给出「内部复用/外部引入/借鉴自研/纯自研」结论后再写代码；复杂选型先等用户确认。' +
    '若属于 bugfix/配置/测试/一次性脚本/项目内已有同款模式，一句话说明跳过理由即可。'
  );
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      const context = evaluate(input);
      if (!context) process.exit(0);
      const out = {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: context,
        },
      };
      process.stdout.write(JSON.stringify(out));
    } catch {
      process.exit(0); // 任何异常静默放行，绝不阻塞用户
    }
  });
}

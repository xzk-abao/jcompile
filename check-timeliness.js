#!/usr/bin/env node
/**
 * UserPromptSubmit hook —— 时效性数据强制查证
 *
 * 规则来源：默认规则包 INS-0001（时效性事实必须实时验证）。
 *
 * 原理：用户每次提交问题时扫描关键词；命中即向模型上下文注入硬规则提醒
 * （hookSpecificOutput.additionalContext），保证规则在关键时刻必然在场。
 * 任何异常都静默放行，绝不阻塞用户提问。
 */

const { cleanPrompt, isSystemEchoPrompt } = require('./lib/system-echo');

function evaluate(input) {
  const prompt = cleanPrompt(String((input && input.prompt) || ''));
  if (!prompt || isSystemEchoPrompt(prompt)) return null;

  // 强注入关键词（精确取向，宁缺勿滥；中英文都覆盖）
  const KEYWORDS = [
    // 版本/流行度
    '最新', '过时', '还流行', '还推荐', '还能用', '现在还能', '现在还',
    '当前版本', '最新版本', '出到', '发布了', '现状',
    // 价格/数据
    '多少钱', '价格', '星数', '排名',
    // 选型对比
    '对比', '哪个好', '官网', '下载地址',
    // 英文
    'latest', 'outdated', 'deprecated', ' vs ',
  ];

  // 轻量搜索意图词：知识库搜索按当轮读盘/权威入口为准，避免静态知识误加强规则
  const SEARCH_INTENT = [
    '搜索', '搜一下', '查一下', '查查', '找一下', '查资料', '查记录',
    '文档里', '有没有', '哪个权威', '权威入口', '归档', '旧文档',
    '实时', '现在', '目前', '当前', '今年', '2026',
  ];

  const lower = prompt.toLowerCase();
  const strongHit = KEYWORDS.find((k) => lower.includes(k.toLowerCase()));
  const searchHit = SEARCH_INTENT.find((k) => lower.includes(k.toLowerCase()));
  if (!strongHit && !searchHit) return null;

  const strongContext =
        `⏰ 硬规则触发（hook 命中关键词「${strongHit}」）：该提问涉及时效性事实。回答前必须先用可用的实时渠道查证（联网搜索、官方页面抓取、官方 API 等，按当前环境可用工具选择；重要断言优先官方来源并尽量交叉验证），禁止只凭训练数据作答；若实时渠道全部失败或无法联网，必须在回答开头显式标注「⚠️ 未实时验证，以下基于训练数据可能过时」。此规则优先级高于回答速度。`;
  const searchContext =
        `🔎 知识库搜索规则（hook 命中搜索意图「${searchHit}」）：本次搜索必须是当轮最新记录——本地事实用本轮 Read/Grep/Glob/git log 实测，按权威入口与修改时间排序；旧文档与归档只作历史线索，不得当现状；外部时效事实仍按硬规则实时联网；静态语法/概念不误伤。`;

  return strongHit ? strongContext : searchContext;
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

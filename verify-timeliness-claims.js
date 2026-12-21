#!/usr/bin/env node
/**
 * Stop hook —— 时效性断言拦截器
 *
 * 设立背景：2026-10-27 npm 404 事件。check-timeliness.js（UserPromptSubmit）
 * 只覆盖用户提问；助手在任务中途自发给出的时效性断言（UI 路径、按钮名、
 * 深链接、版本号、价格）没有机制兜底。本 hook 在 Stop 时检查最后一轮回复：
 *
 *   回复含时效性断言特征 且 本轮没有可用查证结果 且 无 ⚠️ 免责声明
 *   → decision:block，要求验证或标注。
 *
 * stop_hook_active 为 true 时放行（防死循环）；任何异常静默放行。
 */

const { readTurn } = require('./lib/turn-evidence');
const { logBlock } = require('./lib/block-log');

// 时效性断言特征：external 需实时查证，local 需读取本地来源（按命中类型分档判定）
const RISK_RULES = [
  {
    kind: 'external',
    label: 'UI 操作指令',
    re: /(?:点击|点开).{0,12}(?:按钮|菜单|选项|设置|配置|页|入口|链接|头像|标签|右上角|左上角)|勾选.{0,10}(?:复选框|选项|按钮|框|开关|同意|协议|条款|自动更新|自动同步)|(?:网站|网页|页面|界面|弹窗|设置|控制台|表单).{0,10}勾选|(?:请|点击|去|先|需要|记得).{0,4}勾选|下拉选|右上角|左上角|头像\s*→|设置页|控制台.{0,12}(?:找|点|选|进)/,
  },
  { kind: 'external', label: '易漂移深链', re: /https?:\/\/[^\s)"'】]+(console|settings|dashboard|pricing|download|billing)/i },
  { kind: 'external', label: '现状断言', re: /(最新|当前|目前).{0,12}(版本|价格|支持|默认|收费|免费)/ },
  { kind: 'external', label: 'star 数断言', re: /\b\d+(?:\.\d+)?\s*(?:k|万)?\s*(?:stars?\b|星(?!期|座|球|空|辰|级|图))/i },
  { kind: 'external', label: '新鲜事件断言', re: /(刚|近日|本周|上周|最近).{0,10}(发布|上线|推出|涨价|降价|改名)/ },
  {
    kind: 'local',
    label: '库内记录/归档断言',
    re: /(?:(?:最新|权威|现在|目前|当前).{0,12}(?:记录|笔记|文档|入口).{0,12}(?:在|位于|见|指向|为准|是|为|里|中|已|改|更新))|旧(?:文档|条目)|已归档|被替代|(?:文档|记录|笔记|条目|说明|结论).{0,6}(?:过时|作废)/,
  },
];

// 免责声明兜底（规则本身允许的出口）
const DISCLAIMER = /未实时验证|可能过时|训练数据/;
// 本机网关探针结果（同轮 magpie provider test/quota 等）只豁免明确在说本机路由/供应商状态的现状断言
const GATEWAY_LINE = /(?:供应商|provider|路由组?|网关|gateway|额度|余额|欠费|配额|限流|探针|闲置|✓|✗|✔|×)/i;
function onlyGatewayContext(text, re) {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m, any = false;
  while ((m = g.exec(text))) {
    any = true;
    const start = text.lastIndexOf('\n', m.index - 1) + 1;
    const nl = text.indexOf('\n', m.index);
    const line = text.slice(start, nl < 0 ? undefined : nl);
    if (!GATEWAY_LINE.test(line)) return false;
    if (!m[0].length) g.lastIndex++;
  }
  return any;
}

// 代码引用（闭合围栏块/行内 code）不是断言本身；缩进块可能是列表续行、未闭合围栏可能是正文，
// 按 fail-closed 原则都不整体剥离，宁可偶发自命中也不放过真实断言。
function stripCodeRefs(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const noFence = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^ {0,3}(`{3,}|~{3,})/);
    if (!open) { noFence.push(lines[i]); continue; }
    const marker = open[1];
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const close = lines[j].match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === marker[0] && close[1].length >= marker.length) { closeIdx = j; break; }
    }
    if (closeIdx < 0) { noFence.push(lines[i]); continue; }
    for (let k = i; k <= closeIdx; k++) noFence.push('');
    i = closeIdx;
  }
  return noFence.join('\n').replace(/(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, ' ');
}

function evaluate(input, shared) {
  try {
    if (!input || input.stop_hook_active) return null;
    const session = input.session_id || input.turn_id;
    const { reply, beforeReply } = shared || readTurn(input);
    const successful = beforeReply.filter(a => a.result === 'success');
    const verified = successful.some(a => a.web);
    const localVerified = successful.some(a => a.local);
    const probed = successful.some(a => a.probe);
    if (!reply || DISCLAIMER.test(reply)) return null;
    const scanned = stripCodeRefs(reply).replace(/(本地清单|任务清单|待办清单|复选框清单)(?:中)?已勾选/g, '$1已标记');
    if (!scanned.trim()) return null;
    const hits = RISK_RULES.filter((r) => {
      if (r.kind === 'external' && r.label === '现状断言' && probed && onlyGatewayContext(scanned, r.re)) return false;
      return r.re.test(scanned);
    });
    if (!hits.length) return null;
    const needExternal = hits.some((r) => r.kind === 'external');
    const needLocal = hits.some((r) => r.kind === 'local');
    if ((!needExternal || verified) && (!needLocal || localVerified)) return null;
    const labels = hits.map((r) => r.label).join('、');
    const patterns = hits.map((r) => String(r.re)).join(' ');
    const missing = [];
    if (needExternal && !verified) missing.push('本轮缺少成功且有正文的实时查证');
    if (needLocal && !localVerified) missing.push('本轮缺少有效本地读取结果（Read/Grep/Glob 或本地只读命令）');

    // 拦截事件入库：误报标注与 doctor 统计都读这一份
    logBlock({
      rule: 'INS-0001',
      hook: 'verify-timeliness-claims.js',
      event: 'Stop',
      session,
      detail: `${labels} ${patterns}`,
      excerpt: reply,
    });

    return {
      reason:
        `⏰ 时效性拦截（命中特征：${labels}）：你刚才的回复包含时效性断言，但${missing.join('，')}，也未标注免责声明。请二选一：①用可用的实时渠道（联网搜索、官方页面抓取、官方 API 等）验证后修正表述；②在断言旁显式标注「⚠️ 未实时验证」。静态知识、用户刚提供的信息、本轮已验证内容不受影响。规则出处：默认规则包 INS-0001（时效性事实必须实时验证）。`,
    };
  } catch {
    console.error('[Stop] 时效性检查异常');
    return null;
  }
}

module.exports = { evaluate };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    let out = null;
    try {
      out = evaluate(JSON.parse(raw));
    } catch { /* 任何异常静默放行 */ }
    if (out && out.reason) {
      process.stdout.write(JSON.stringify({ decision: 'block', reason: out.reason }));
    }
    process.exit(0);
  });
}

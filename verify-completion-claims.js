#!/usr/bin/env node
/**
 * Stop hook —— 完成声明证据检查（INS-0008）
 *
 * 回复里出现“已完成 / 已修复 / 测试通过”这类完成声明，但本轮没有
 * 成功的测试/构建/diff 证据，也没有“未运行”说明 → block。
 * 关键：命令“执行成功”才算证据；失败、超时、无结果、单独的 git status 都不算。
 *
 * stop_hook_active 为 true 时放行；任何异常静默放行。
 */

const { readTurn } = require('./lib/turn-evidence');
const { logBlock } = require('./lib/block-log');

const CLAIM = /(已完成|已修复|修好了|改好了|全部通过|测试通过|构建通过|编译通过|已解决|跑通了)/;
// 讨论验收标准/规则或在引号里引用字样时是提及（mention），不是完成声明（claim）
const META_CONTEXT = /(验收|判据|标准|口径|规则|条件|字样|说法|措辞|声称|示例|例子|例如|比如|如果|只要|才算|才放行)/;
const QUOTED_CLAIM = /[“"「『‘'`][^”"」』’'`\n]{0,24}(已完成|已修复|修好了|改好了|全部通过|测试通过|构建通过|编译通过|已解决|跑通了)[^”"」』’'`\n]{0,24}[”"」』’'`]/;
const TEST_PASS_CLAIM = /(测试通过|单测通过|集成测试通过|全部通过|跑通了)/;
const BUILD_PASS_CLAIM = /(构建通过|编译通过)/;
const DISCLAIMER = /(未运行|没跑|未执行|未验证|没测试|无法运行|未实测)/;
function claimSentences(text) {
  return String(text).split(/[。！？!?\n]+/).map((s) => s.trim())
    .filter((s) => s && CLAIM.test(s) && !META_CONTEXT.test(s) && !QUOTED_CLAIM.test(s));
}

function evaluate(input, shared) {
  try {
    if (!input || input.stop_hook_active) return null;
    const session = String(input.session_id || input.turn_id || '');
    const { reply, beforeReply } = shared || readTurn(input);
    // 成功的静默命令可作退出码证据；后台任务须同时有非空输出（INS-0008），外部资料查证另需非空正文。
    const ok = beforeReply.filter(c => (c.result === 'success' || c.result === 'empty')
      && !(c.background && c.result === 'empty'));
    if (!reply) return null;
    const claims = claimSentences(reply);
    if (!claims.length) return null;
    const claimText = claims.join('\n');
    const needTest = TEST_PASS_CLAIM.test(claimText);
    const needBuild = BUILD_PASS_CLAIM.test(claimText);
    const passClaim = needTest || needBuild;
    if (passClaim ? (!needTest || ok.some(c => c.test)) && (!needBuild || ok.some(c => c.build))
      : ok.some(c => c.test || c.build || c.diff)) return null;
    // “未运行”说明只豁免非通过类声明（如已修复）；同时声称测试通过不算
    if (DISCLAIMER.test(reply) && !passClaim) return null;

    logBlock({
      rule: 'INS-0008',
      hook: 'verify-completion-claims.js',
      event: 'Stop',
      session,
      excerpt: reply,
    });

    return {
      reason: [
        '🧾 完成声明缺证据（INS-0008）：回复里说“完成/修复/测试通过”，但本轮没有成功的测试/构建/diff 执行结果（失败、超时、无结果或只跑 git status 都不算），也没有“未运行 + 原因”说明。',
        '请补其中一种：①运行测试/构建且退出码为 0 并贴输出；②贴关键 diff；③明确写“未运行 + 原因”。',
      ].join('\n'),
    };
  } catch {
    console.error('[Stop] 完成声明检查异常');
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
      out = evaluate(JSON.parse(raw || '{}'));
    } catch { /* 异常静默放行 */ }
    if (out && out.reason) {
      process.stdout.write(JSON.stringify({ decision: 'block', reason: out.reason }));
    }
    process.exit(0);
  });
}

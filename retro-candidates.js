#!/usr/bin/env node
/**
 * 复盘候选台账 CLI（P1）：
 *   node retro-candidates.js record <file.json|-> --source <会话id或日期>
 *      记录候选（数组或 {candidates:[...]}；- 从 stdin 读；source 必填）
 *   node retro-candidates.js list [--status pending] [--category ...] [--json]
 *   node retro-candidates.js decide <RC-id> accepted|rejected [--note 说明]
 *   node retro-candidates.js stats [--json]
 * 所有子命令支持 --cwd <dir> 指定项目归属，缺省取当前进程 cwd。
 * 台账文件：compiler/.state/projects/<project>/retro-candidates.jsonl（按当前 cwd 的项目根隔离；
 * TASK_USAGE_STATE 可覆盖状态根目录）。只写本机状态，不写任何仓库。
 */

const fs = require('node:fs');
const path = require('node:path');
const ledger = require('./lib/retro-ledger');

function parseOpts(argv) {
  const opts = {};
  const rest = [];
  const takeValue = (flag, i) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) fail(`${flag} 缺少参数值`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--status') {
      opts.status = takeValue('--status', i);
      i += 1;
    } else if (a === '--category') {
      opts.category = takeValue('--category', i);
      i += 1;
    } else if (a === '--note') {
      opts.note = takeValue('--note', i);
      i += 1;
    } else if (a === '--source') {
      opts.source = takeValue('--source', i);
      i += 1;
    } else if (a === '--cwd') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) fail('--cwd 缺少目录');
      opts.cwd = argv[i + 1];
      i += 1;
    } else rest.push(a);
  }
  return { opts, rest };
}

function fail(msg) {
  process.stderr.write(msg + '\n');
  process.exit(1);
}

function main() {
  const { opts, rest } = parseOpts(process.argv.slice(2));
  const cmd = rest[0];
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  if (cmd === 'record') {
    const src = rest[1];
    if (!src) fail('用法：record <file.json|->');
    let text;
    if (src === '-') text = fs.readFileSync(0, 'utf8');
    else {
      try {
        text = fs.readFileSync(src, 'utf8');
      } catch (e) {
        fail(`读取候选文件失败：${e.message}`);
      }
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      fail(`候选 JSON 解析失败：${e.message}`);
    }
    const candidates = Array.isArray(data) ? data : data && Array.isArray(data.candidates) ? data.candidates : null;
    if (!candidates) fail('候选 JSON 需为数组或 {candidates:[...]}');
    try {
      const results = ledger.recordCandidates(candidates, { source: opts.source, cwd });
      if (opts.json) {
        process.stdout.write(JSON.stringify(results, null, 2) + '\n');
      } else {
        for (const r of results) {
          const tag = r.created ? '新增' : '复现';
          process.stdout.write(`${tag} ${r.id} [${r.status}] recurrence=${r.recurrence} [${r.category}] ${r.summary}\n`);
        }
      }
    } catch (e) {
      fail(e.message);
    }
    return;
  }
  if (cmd === 'list') {
    try {
      const list = ledger.listCandidates({ status: opts.status, category: opts.category, cwd });
      if (opts.json) process.stdout.write(JSON.stringify(list, null, 2) + '\n');
      else process.stdout.write(ledger.formatList(list) + '\n');
    } catch (e) {
      fail(e.message);
    }
    return;
  }
  if (cmd === 'decide') {
    const id = rest[1];
    const status = rest[2];
    try {
      const rec = ledger.decideCandidate(id, status, { note: opts.note, cwd });
      if (opts.json) process.stdout.write(JSON.stringify(rec, null, 2) + '\n');
      else process.stdout.write(`${rec.unchanged ? '未变更' : '已记录'} ${rec.id} [${rec.status}] ${rec.summary}\n`);
    } catch (e) {
      fail(e.message);
    }
    return;
  }
  if (cmd === 'stats') {
    try {
      const s = ledger.stats({ cwd });
      if (opts.json) process.stdout.write(JSON.stringify(s, null, 2) + '\n');
      else {
        process.stdout.write(
          [
            `候选总数：${s.total}`,
            `状态：pending=${s.by_status.pending} accepted=${s.by_status.accepted} rejected=${s.by_status.rejected}`,
            `分类：${Object.entries(s.by_category).map(([k, v]) => `${k}=${v}`).join('，') || '—'}`,
            `待确认且复现≥2：${s.pending_recurring.join(', ') || '无'}`,
            `已确认可封装 skill：${s.eligible_skills.join(', ') || '无'}`,
          ].join('\n') + '\n',
        );
      }
    } catch (e) {
      fail(e.message);
    }
    return;
  }
  fail('用法：node retro-candidates.js record|list|decide|stats ...');
}

main();

#!/usr/bin/env node
/**
 * 复盘候选台账 CLI（P1）：
 *   node retro-candidates.js record <file.json|-> --source <会话id或日期>
 *      记录候选（数组或 {candidates:[...]}；- 从 stdin 读；source 必填）
 *   node retro-candidates.js list [--status pending] [--category ...] [--json] [--all]
 *   node retro-candidates.js decide <RC-id> accepted|rejected [--note 说明]
 *   node retro-candidates.js auto-triage [--dry-run] [--json]
 *      把文档/知识更新类且落点非治理资产的 pending 候选自动追加到项目 docs/retro-auto/observations.md（observed，未经用户确认）；
 *      项目未启用该文件时全部跳过；踩坑/制度、用户偏好、低置信度、可复用流程、历史有用户裁定、工作项目不自动处理
 *   node retro-candidates.js revert <RC-id> [--note 说明]
 *      用户撤销自动观察（observed → rejected），并在观察页追加撤销提示
 *   node retro-candidates.js stats [--json]
 * 所有子命令支持 --cwd <dir> 指定项目归属，缺省取当前进程 cwd。
 * 台账文件：compiler/.state/projects/<project>/retro-candidates.jsonl（按当前 cwd 的项目根隔离；
 * TASK_USAGE_STATE 可覆盖状态根目录）。台账只写本机状态；auto-triage 只追加项目观察页，
 * 不改规则/索引/配置、不提交。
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
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--all') opts.all = true;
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
      if (opts.all) {
        const projectsDir = path.dirname(path.dirname(ledger.ledgerFile(cwd)));
        let all = [];
        try {
          for (const name of fs.readdirSync(projectsDir)) {
            const f = path.join(projectsDir, name, 'retro-candidates.jsonl');
            if (!fs.existsSync(f)) continue;
            let list = ledger.readLedger(f);
            if (opts.status) list = list.filter((r) => r.status === opts.status);
            if (opts.category) list = list.filter((r) => r.category === opts.category);
            all.push(...list.map((r) => ({ ...r, project_key: r.project_key || name })));
          }
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
        all.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        if (opts.json) process.stdout.write(JSON.stringify(all, null, 2) + '\n');
        else process.stdout.write(ledger.formatList(all, { showProject: true }) + '\n');
      } else {
        const list = ledger.listCandidates({ status: opts.status, category: opts.category, cwd });
        if (opts.json) process.stdout.write(JSON.stringify(list, null, 2) + '\n');
        else process.stdout.write(ledger.formatList(list) + '\n');
      }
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
  if (cmd === 'auto-triage') {
    try {
      const r = ledger.autoTriage({ cwd, dryRun: opts.dryRun });
      if (opts.json) {
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      } else {
        const verb = r.dry_run ? '预演：将自动观察' : '自动观察';
        if (r.reason) {
          process.stdout.write(`${verb} 0 条（${r.reason}）；其余候选保持 pending\n`);
          if (r.dry_run) process.stdout.write('（dry-run，未写入任何文件）\n');
        } else {
          const ids = r.observed.map((x) => x.id).join(', ');
          const where = r.observed.length ? ` → ${r.observed[0].path || r.inbox}` : '';
          process.stdout.write(`${verb} ${r.observed.length} 条${ids ? `：${ids}` : ''}${where}\n`);
          process.stdout.write(`保留待拍板 ${r.skipped.length} 条\n`);
          if (r.dry_run) process.stdout.write('（dry-run，未写入任何文件）\n');
        }
      }
    } catch (e) {
      fail(e.message);
    }
    return;
  }
  if (cmd === 'revert') {
    const id = rest[1];
    try {
      const rec = ledger.revertCandidate(id, { note: opts.note, cwd });
      if (opts.json) process.stdout.write(JSON.stringify(rec, null, 2) + '\n');
      else process.stdout.write(`已撤销 ${rec.id} [${rec.status}] ${rec.summary}\n`);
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
            `状态：pending=${s.by_status.pending} observed=${s.by_status.observed} accepted=${s.by_status.accepted} rejected=${s.by_status.rejected}`,
            `分类：${Object.entries(s.by_category).map(([k, v]) => `${k}=${v}`).join('，') || '—'}`,
            `高优先待拍板：${s.pending_high.join(', ') || '无'}`,
            `待补信息待拍板：${s.pending_needs_info.join(', ') || '无'}`,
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
  fail('用法：node retro-candidates.js record|list|decide|auto-triage|revert|stats ...');
}

main();

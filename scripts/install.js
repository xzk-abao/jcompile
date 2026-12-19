#!/usr/bin/env node
'use strict';

/**
 * jcompile 安装器（Windows v1）
 *
 * 一次安装：
 *   1. 把 hooks.manifest.json 中的 claude 钩子合并进 <home>/.claude/settings.json
 *   2. 把 rules/ai-workflow.md 写入 <home>/.claude/CLAUDE.md 的受管片段
 *   3. 安装 /retro 命令与两份 skill（research-before-build / incident-docs）
 *   4. 跑 fixture 回归与 doctor 自检（只查已安装的端）
 *
 * 可选：--codex 接 Codex（~/.codex/hooks.json + AGENTS.md 规则片段）
 *       --dsh   接 Windows 侧 DSH（~/.config/jcompile/dsh-hooks.json + ~/.dsh/cordis.patch.yml）
 *       --project <dir> 为项目初始化 AGENTS.md / contract.yaml / 任务类型索引模板
 *       --uninstall 移除本安装器写入的受管内容
 *       --home <dir> 指定目标用户目录（默认当前用户主目录，便于测试）
 *       --no-verify 跳过安装后的 test/doctor 自检
 *
 * 所有写入都是语义化的（JSON 读入→改目标字段→写回→回读校验）并保留用户已有内容；
 * 原文件被修改前会留 .jcompile-bak-<时间戳> 备份。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const REPO = path.resolve(__dirname, '..');
const REPO_SLASH = REPO.replace(/\\/g, '/');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(REPO, 'compiler', 'hooks.manifest.json'), 'utf8'));
const RULES_SRC = path.join(REPO, 'rules', 'ai-workflow.md');
const BLOCK_BEGIN = '<!-- jcompile:begin (managed by jcompile install; edits here are overwritten on reinstall) -->';
const BLOCK_END = '<!-- jcompile:end -->';
const DSH_BEGIN = '# >>> jcompile-hooks (managed by jcompile install; do not edit) >>>';
const DSH_END = '# <<< jcompile-hooks <<<';
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

function log(msg) { console.log(`[jcompile] ${msg}`); }
function warn(msg) { console.error(`[jcompile] WARN ${msg}`); }
function sha1(text) { return crypto.createHash('sha1').update(text).digest('hex'); }
function slash(p) { return String(p).replace(/\\/g, '/'); }
function readText(p) { return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n'); }

function backupIfExists(file) {
  if (!fs.existsSync(file)) return;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return;
  } catch { return; }
  const bak = `${file}.jcompile-bak-${STAMP}`;
  fs.copyFileSync(file, bak);
  log(`已备份 ${file} -> ${bak}`);
}

function writeIfChanged(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let cur = null;
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) cur = readText(file);
  } catch { cur = null; }
  if (cur === content) return false;
  if (fs.existsSync(file)) backupIfExists(file);
  fs.writeFileSync(file, content, 'utf8');
  return true;
}

function readJsonFile(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  const text = readText(file);
  if (!text.trim()) return fallback;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} 不是合法 JSON，已中止（未改动该文件）：${err.message}`);
  }
}

function writeJsonChecked(file, obj) {
  const content = JSON.stringify(obj, null, 2) + '\n';
  writeIfChanged(file, content);
  JSON.parse(fs.readFileSync(file, 'utf8')); // 回读校验
}

function installManifestPath(home) { return path.join(home, '.jcompile', 'install.json'); }

function loadInstallManifest(home) {
  try { return readJsonFile(installManifestPath(home), null); } catch { return null; }
}

// ---------- 规则受管片段 ----------

function ruleBlock() {
  const raw = readText(RULES_SRC);
  const body = raw.replace(/^# .*\n+/, '').trim();
  return `${BLOCK_BEGIN}\n${body}\n${BLOCK_END}\n`;
}

function upsertBlock(file, block) {
  let cur = fs.existsSync(file) ? readText(file) : '';
  const bi = cur.indexOf(BLOCK_BEGIN);
  const ei = bi >= 0 ? cur.lastIndexOf(BLOCK_END) : -1;
  if (bi >= 0 && ei > bi) {
    const tail = cur.slice(ei + BLOCK_END.length).replace(/^\n/, '');
    cur = cur.slice(0, bi) + block + tail;
  } else if (bi >= 0 || ei >= 0) {
    throw new Error(`${file} 中 jcompile 受管标记不成对，请人工检查后再运行`);
  } else {
    cur = cur.trim() ? cur.replace(/\n*$/, '\n\n') + block : block;
  }
  writeIfChanged(file, cur);
}

function removeBlock(file) {
  if (!fs.existsSync(file)) return false;
  let cur = readText(file);
  const bi = cur.indexOf(BLOCK_BEGIN);
  const ei = bi >= 0 ? cur.lastIndexOf(BLOCK_END) : -1;
  if (bi < 0 || ei < bi) return false;
  const tail = cur.slice(ei + BLOCK_END.length).replace(/^\n/, '');
  const next = (cur.slice(0, bi).replace(/\n+$/, '\n') + tail).replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
  writeIfChanged(file, next);
  return true;
}

// ---------- Claude / Codex hooks 合并 ----------

function targetScriptNames(target) {
  return new Set(MANIFEST.hooks.filter((h) => h.targets[target]).map((h) => h.script.toLowerCase()));
}

function isManagedHandler(handler, target, repoRoots) {
  if (!handler || typeof handler.command !== 'string') return false;
  const m = /^node\s+(?:"([^"]+\.js)"|'([^']+\.js)'|(\S+\.js))$/.exec(handler.command.trim());
  if (!m) return false;
  const file = slash(m[1] || m[2] || m[3]);
  const base = path.posix.basename(file).toLowerCase();
  if (!targetScriptNames(target).has(base)) return false;
  const dir = slash(path.posix.dirname(file)).replace(/\/+$/, '').toLowerCase();
  return repoRoots.some((root) => slash(root).replace(/\/+$/, '').toLowerCase() === dir);
}

function mergeHooks(doc, target, repoRoots) {
  if (doc.hooks !== undefined && (typeof doc.hooks !== 'object' || doc.hooks === null || Array.isArray(doc.hooks))) {
    throw new Error('配置中的 hooks 字段不是对象，已中止（未改动该文件）');
  }
  const hooks = doc.hooks || {};
  // 先整体移除旧的受管 handler，再逐条追加；否则同一轮追加的条目会被后续事件的处理误删
  for (const event of Object.keys(hooks)) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : null;
    if (!groups) continue;
    const next = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { next.push(g); continue; }
      const rest = g.hooks.filter((h) => !isManagedHandler(h, target, repoRoots));
      if (rest.length === g.hooks.length) next.push(g);
      else if (rest.length) next.push(Object.assign({}, g, { hooks: rest }));
    }
    if (next.length) hooks[event] = next;
    else delete hooks[event];
  }
  for (const { event, script, timeout, targets } of MANIFEST.hooks) {
    const spec = targets[target];
    if (!spec) continue;
    const kept = Array.isArray(hooks[event]) ? hooks[event] : [];
    const handler = { type: 'command', command: `node "${REPO_SLASH}/${script}"`, timeout: spec.timeout ?? timeout };
    const group = { hooks: [handler] };
    if (spec.matcher != null) group.matcher = spec.matcher;
    kept.push(group);
    hooks[event] = kept;
  }
  doc.hooks = hooks;
  return doc;
}

function removeHooks(doc, target, repoRoots) {
  if (!doc || !doc.hooks || typeof doc.hooks !== 'object') return doc;
  for (const [event, groups] of Object.entries(doc.hooks)) {
    if (!Array.isArray(groups)) continue;
    const next = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { next.push(g); continue; }
      const rest = g.hooks.filter((h) => !isManagedHandler(h, target, repoRoots));
      if (rest.length === g.hooks.length) next.push(g);
      else if (rest.length) next.push(Object.assign({}, g, { hooks: rest }));
    }
    if (next.length) doc.hooks[event] = next;
    else delete doc.hooks[event];
  }
  if (doc.hooks && Object.keys(doc.hooks).length === 0) delete doc.hooks;
  return doc;
}

function repoRootsFor(home) {
  const prev = loadInstallManifest(home);
  const roots = new Set([REPO_SLASH]);
  if (prev && typeof prev.repoRoot === 'string') roots.add(slash(prev.repoRoot));
  if (prev && Array.isArray(prev.repoRoots)) prev.repoRoots.forEach((r) => roots.add(slash(r)));
  return [...roots];
}

// ---------- DSH（Windows） ----------

function renderDshHooks() {
  const hooks = {};
  for (const { event, script, timeout, targets } of MANIFEST.hooks) {
    const dsh = targets.dsh;
    if (!dsh) continue;
    const handler = {
      type: 'command',
      command: `${dsh.env_prefix || ''}node "${REPO_SLASH}/${script}"`,
      timeout: dsh.timeout ?? timeout,
    };
    const group = { hooks: [handler] };
    if (dsh.matcher != null) group.matcher = dsh.matcher;
    (hooks[event] || (hooks[event] = [])).push(group);
  }
  return { hooks };
}

function dshBlock(configPath) {
  const escaped = configPath.replace(/'/g, "''");
  return [
    DSH_BEGIN,
    '- insert:',
    '    - id: jcompile-hooks',
    "      name: '@deepseek-ai/dsh-hooks-claude-code'",
    '      config:',
    `        configPath: '${escaped}'`,
    DSH_END,
    '',
  ].join('\n');
}

function upsertDshPatch(file, block) {
  let cur = fs.existsSync(file) ? readText(file) : '';
  const bi = cur.indexOf(DSH_BEGIN);
  const ei = bi >= 0 ? cur.lastIndexOf(DSH_END) : -1;
  if (bi >= 0 && ei > bi) {
    const tail = cur.slice(ei + DSH_END.length).replace(/^\n/, '');
    cur = cur.slice(0, bi) + block + tail;
  } else if (bi >= 0 || ei >= 0) {
    throw new Error(`${file} 中 jcompile 受管标记不成对，请人工检查后再运行`);
  } else {
    cur = cur.trim() ? cur.replace(/\n*$/, '\n\n') + block : block;
  }
  writeIfChanged(file, cur);
}

function removeDshPatch(file) {
  if (!fs.existsSync(file)) return false;
  const cur = readText(file);
  const bi = cur.indexOf(DSH_BEGIN);
  const ei = bi >= 0 ? cur.lastIndexOf(DSH_END) : -1;
  if (bi < 0 || ei < bi) return false;
  const tail = cur.slice(ei + DSH_END.length).replace(/^\n/, '');
  const next = (cur.slice(0, bi).replace(/\n+$/, '\n') + tail).replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
  writeIfChanged(file, next);
  return true;
}

// ---------- 命令与 skill ----------

function renderRetro(home) {
  const raw = readText(path.join(REPO, 'commands', 'retro.md'));
  return raw
    .replace(/\{\{JCOMPILE_REPO\}\}/g, REPO_SLASH)
    .replace(/\{\{JCOMPILE_CLAUDE_DIR\}\}/g, slash(path.join(home, '.claude')));
}

function renderReviewerPrompt() {
  return readText(path.join(REPO, 'retro', 'reviewer-prompt.md')).replace(/\{\{JCOMPILE_REPO\}\}/g, REPO_SLASH);
}

// Claude Code 与 Codex 的用户级 skill 发现位置不同，两份都写，避免只装 Claude 侧
const SKILL_HOST_DIRS = ['.claude/skills', '.agents/skills'];

function installSkill(home, name, text) {
  const installed = [];
  for (const relDir of SKILL_HOST_DIRS) {
    const dir = path.join(home, ...relDir.split('/'), name);
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) {
        warn(`~/${relDir}/${name} 是符号链接（已存在外部 skill），跳过不覆盖；请自行合并或移除后重跑`);
        continue;
      }
    } catch { /* 不存在 */ }
    const dest = path.join(dir, 'SKILL.md');
    writeIfChanged(dest, text);
    installed.push({ rel: `${relDir}/${name}/SKILL.md`, dest });
  }
  return installed;
}

// ---------- 项目脚手架 ----------

function scaffoldProject(dir) {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  const name = path.basename(root);
  let created = 0;
  const agents = path.join(root, 'AGENTS.md');
  if (!fs.existsSync(agents)) {
    const text = [
      `# ${name} · 共享协作规则（AGENTS.md）`,
      '',
      '任务类型索引：docs/任务类型-制度索引.md',
      '',
      '本文件是项目根契约的 AI 侧，Claude Code / Codex / DSH 等工具共用。',
      '',
      '## 规则',
      '',
      '- 通用默认规则由 jcompile 安装到用户级规则文件（Claude Code：`~/.claude/CLAUDE.md`；Codex：`~/.codex/AGENTS.md`；DSH：`~/.dsh/AGENTS.md`），本项目不重复抄写。',
      '- 项目级补充规则写在本节下方；任务类型索引由根 `AGENTS.md` 的「任务类型索引：」指针指定，全局钩子只读本项目内索引，不跨项目回退。',
      '- 信息保鲜：结论性事实就地改；会过期的数值带 `↳ 源 <指针> · 核对 YYYY-MM-DD` 从属标记。',
      '',
    ].join('\n');
    fs.writeFileSync(agents, text, 'utf8');
    created += 1;
  } else {
    const cur = readText(agents);
    if (!/任务类型索引\s*[：:]/.test(cur)) warn(`${agents} 已存在但缺少「任务类型索引：docs/任务类型-制度索引.md」指针，任务上下文注入不会生效；未改动该文件`);
  }
  const contract = path.join(root, 'contract.yaml');
  if (!fs.existsSync(contract)) {
    const text = [
      `# ${name} 项目根契约（docgov 基座零依赖子集 YAML；配合 docgov 使用见仓库说明）`,
      'root_allow: []',
      'root_entries: []',
      'scan_dirs:',
      '  - docs',
      'data_dirs: []',
      'ignore: []',
      'freshness_include: []',
      'freshness_exclude: []',
      'freshness_exclude_prefixes: []',
      'freshness_exclude_files: []',
      'freshness_days: 90',
      'link_include: []',
      'link_exclude: []',
      'checks:',
      '  - id: contract',
      '    name: 项目契约',
      '    runtime: builtin',
      '    path: contract',
      '',
    ].join('\n');
    fs.writeFileSync(contract, text, 'utf8');
    created += 1;
  }
  const index = path.join(root, 'docs', '任务类型-制度索引.md');
  if (!fs.existsSync(index)) {
    fs.mkdirSync(path.dirname(index), { recursive: true });
    const text = [
      '# 任务类型-制度索引',
      '',
      '> 本项目本地任务类型索引：全局 UserPromptSubmit 钩子按 cwd 找到项目根后只读本页，不读其它项目索引。',
      `> 规则原文以 jcompile 台账为准（node "${REPO_SLASH}/compiler/jcompile.js" ledger）。`,
      '',
      '## 用法',
      '',
      '1. 开始任务时先看下表对应的一行，按制度 ID 执行。',
      '2. 「匹配规则」每行 `任务类型 :: 正则`，顺序即优先级，最多命中 2 类；任务类型名须与索引表首列一致。',
      '3. 任务使用情况由 Stop 钩子记到本机日志，不写回本页。',
      '',
      '## 索引表',
      '',
      '| 任务类型 | 开始前该看的制度 | 相关事故归档 | 验收标准（结果证据） |',
      '|---|---|---|---|',
      '| 写代码 / 改代码 | INS-0007 先 plan、INS-0008 TDD+看证据、INS-0004 不熟先调研、INS-0014 照参考读源码、INS-0016 完成后归档 | — | 本轮有测试/构建/git 证据（或写明“未运行+原因”）；复杂改动有方案确认；完成后有 docs/ 归档 |',
      '| 改配置 | INS-0020 修改语义化、INS-0011 草拟不既定、INS-0012 不编造用户决策 | — | 配置读入→改目标字段→写回→回读校验通过 |',
      '| Git 暂存 / 提交 | INS-0002 提交门、INS-0018 敏感材料不提交 | — | 用户本轮明确说提交/push 才执行；提交前核对暂存清单无敏感材料 |',
      '| 联网查证 / 时效性回答 | INS-0001 实时验证 | — | 时效性断言本轮调用实时工具，或标注“⚠️ 未实时验证” |',
      '| 犯错后 / 制度维护 | INS-0022 自动提醒入制度、INS-0023 会话注入、INS-0035 误报标注 | — | 用户说“进制度”本轮跑 jcompile mistake 入台账；误报当场标注 |',
      '',
      '## 匹配规则',
      '',
      '```task-match',
      '写代码 / 改代码 :: /(写|修改|改|实现|新增|修复|重构|优化)[^\\n。？！]{0,40}(代码|功能|接口|方法|函数|脚本|测试|bug|类|模块|页面|组件)|修(?:复|改|一下)?[^\\n。？！]{0,10}\\bbug\\b|重构|单测|单元测试|\\bTDD\\b/i',
      '改配置 :: /(改|修改|调整|更新)[^\\n。？！]{0,12}(配置|settings|hooks?|路由|模型|contract\\.yaml)|settings\\.json/i',
      'Git 暂存 / 提交 :: /(?:\\bgit\\s+(?:add|commit|push)\\b)|(?:(?<!不)(?<!未)(?<!别)(?<!勿)(?<!没)(?<!再)(?<!不要)(?<!不要 )(?<!没有)(?<!暂不)(?<!无需)(?<!不用)(?:提交(?![了过吗么?？])(?:一下|代码|改动|变更|这次|本次|本批|到|并|和|[，,。！？!?\\s]|$)|暂存(?![了过])|commit\\b(?![了过])|push\\b(?![了过])|推送(?![了过])))/i',
      '联网查证 / 时效性回答 :: /(最新|实时|查证|核实|联网|搜一下|搜索|\\bstar\\b|版本号|价格|多少钱|发布了|官网)/i',
      '```',
      '',
    ].join('\n');
    fs.writeFileSync(index, text, 'utf8');
    created += 1;
  }
  log(`项目脚手架 ${root}：新建 ${created} 个文件（已存在的文件不改）`);
}

// ---------- 安装 / 卸载 ----------

function install(opts) {
  const home = path.resolve(opts.home || os.homedir());
  const targets = ['claude', ...(opts.codex ? ['codex'] : []), ...(opts.dsh ? ['dsh'] : [])];
  const repoRoots = repoRootsFor(home);
  const files = {};

  // 1) Claude settings.json
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const settings = readJsonFile(settingsPath, {});
  mergeHooks(settings, 'claude', repoRoots);
  writeJsonChecked(settingsPath, settings);
  log(`Claude 钩子已合并 -> ${settingsPath}`);

  // 2) 规则片段
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
  upsertBlock(claudeMd, ruleBlock());
  log(`规则片段已写入 -> ${claudeMd}`);

  // 3) /retro 命令、reviewer-prompt 渲染副本、skill
  const retroDest = path.join(home, '.claude', 'commands', 'retro.md');
  const retroText = renderRetro(home);
  writeIfChanged(retroDest, retroText);
  files['.claude/commands/retro.md'] = sha1(retroText);
  log(`/retro 命令 -> ${retroDest}`);

  const promptDest = path.join(home, '.claude', 'jcompile', 'reviewer-prompt.md');
  const promptText = renderReviewerPrompt();
  writeIfChanged(promptDest, promptText);
  files['.claude/jcompile/reviewer-prompt.md'] = sha1(promptText);
  log(`复盘评审提示 -> ${promptDest}`);

  const skillRoot = path.join(REPO, 'skills');
  const skillNames = fs.readdirSync(skillRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillRoot, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
  for (const skill of skillNames) {
    const text = readText(path.join(skillRoot, skill, 'SKILL.md'));
    for (const { rel, dest } of installSkill(home, skill, text)) {
      files[rel] = sha1(text);
      log(`skill ${skill} -> ${dest}`);
    }
  }

  // 4) Codex（可选）
  if (opts.codex) {
    const codexDir = path.join(home, '.codex');
    const codexHooks = path.join(codexDir, 'hooks.json');
    const doc = readJsonFile(codexHooks, {});
    mergeHooks(doc, 'codex', repoRoots);
    writeJsonChecked(codexHooks, doc);
    log(`Codex 钩子已合并 -> ${codexHooks}（首次运行需在 Codex 中信任 hooks，doctor 会检查信任状态）`);
    const agents = path.join(codexDir, 'AGENTS.md');
    upsertBlock(agents, ruleBlock());
    log(`Codex 规则片段已写入 -> ${agents}`);
  }

  // 5) DSH（可选，Windows）
  let dshHooksPath = null;
  if (opts.dsh) {
    if (process.platform !== 'win32') {
      warn('--dsh 在 Windows v1 只支持 Windows 侧 DSH（WSL 侧请参考 scripts/jcompile-wsl.sh 与 compiler/hooks-render.js）');
    } else {
      const explicitHome = Boolean(opts.home);
      const dshHome = explicitHome ? path.join(home, '.dsh') : (process.env.DSH_HOME || path.join(home, '.dsh'));
      if (!fs.existsSync(dshHome)) {
        warn(`未找到 DSH 目录 ${dshHome}，跳过 DSH 接线（可在 DSH_HOME 指定）`);
      } else {
        dshHooksPath = path.join(home, '.config', 'jcompile', 'dsh-hooks.json');
        const rendered = renderDshHooks();
        writeJsonChecked(dshHooksPath, rendered);
        log(`DSH 钩子配置已渲染 -> ${dshHooksPath}`);
        const patchFile = path.join(dshHome, 'cordis.patch.yml');
        upsertDshPatch(patchFile, dshBlock(slash(dshHooksPath)));
        log(`DSH 插件已登记 -> ${patchFile}（id: jcompile-hooks）`);
        const dshAgents = path.join(dshHome, 'AGENTS.md');
        upsertBlock(dshAgents, ruleBlock());
        log(`DSH 规则片段已写入 -> ${dshAgents}`);
        const profilesDir = path.join(dshHome, 'profiles');
        try {
          for (const p of fs.readdirSync(profilesDir)) {
            const pkgFile = path.join(profilesDir, p, 'package.json');
            if (!fs.existsSync(pkgFile)) continue;
            try {
              const deps = JSON.parse(readText(pkgFile)).dependencies || {};
              if (!deps['@deepseek-ai/dsh-hooks-claude-code']) {
                warn(`DSH profile "${p}" 缺依赖 @deepseek-ai/dsh-hooks-claude-code，该 profile 不会加载桥接插件`);
              }
            } catch { /* 单 profile 解析失败跳过 */ }
          }
        } catch { /* 无 profiles 目录 */ }
      }
    }
  }

  // 6) 安装记录
  const manifest = {
    version: 1,
    repoRoot: REPO_SLASH,
    repoRoots,
    targets,
    installedAt: new Date().toISOString(),
    files,
    dshHooks: dshHooksPath ? slash(dshHooksPath) : null,
  };
  fs.mkdirSync(path.dirname(installManifestPath(home)), { recursive: true });
  fs.writeFileSync(installManifestPath(home), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // 7) 自检
  if (!opts.noVerify) {
    const childEnv = Object.assign({}, process.env, {
      USERPROFILE: home,
      HOME: home,
      JCOMPILE_SETTINGS: settingsPath,
      JCOMPILE_CODEX_HOOKS: path.join(home, '.codex', 'hooks.json'),
      JCOMPILE_CODEX_CONFIG: path.join(home, '.codex', 'config.toml'),
    });
    if (dshHooksPath) childEnv.JCOMPILE_DSH_HOOKS = dshHooksPath;
    const jcompile = path.join(REPO, 'compiler', 'jcompile.js');
    const run = (args) => spawnSync(process.execPath, [jcompile, ...args], {
      cwd: REPO, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 120000,
    });
    const t = run(['test']);
    if (t.status !== 0) {
      console.error((t.stdout || '') + (t.stderr || ''));
      throw new Error('fixture 回归未通过，安装中止于自检（接线已写入，可修复后重跑）');
    }
    const tailLine = String(t.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
    log(`fixture 回归：${tailLine}`);
    const d = run(['doctor', '--targets', targets.join(',')]);
    const out = String(d.stdout || '').trim();
    console.log(out);
    const codexUntrusted = targets.includes('codex') && /ERROR Codex .*(信任记录|trusted_hash|未启用|hooks\.state)/.test(out);
    if (d.status !== 0) {
      if (codexUntrusted) {
        throw new Error('Codex 钩子配置已写入并完成接线核对，但宿主信任未通过，钩子不会执行；请在 Codex 中信任 hooks 后重跑 doctor（安装尚未生效）');
      }
      throw new Error('doctor 自检未通过，请按上方 ERROR 修复');
    }
    for (const target of targets) {
      if (!new RegExp(`hook 接线 PASS ${target} `, 'm').test(out)) {
        throw new Error(`doctor 未报告 hook 接线 PASS ${target}`);
      }
    }
    if (targets.includes('codex') && !/Codex 生效状态：.*宿主信任 已信任/.test(out)) {
      throw new Error('doctor 未报告 Codex 宿主信任通过（配置已写入并接线核对，但钩子未必生效）');
    }
    log(`doctor 自检通过（${targets.join(', ')}；配置与接线已核对，事件实际触发未实测）`);
  } else {
    log('已跳过自检（--no-verify）：配置已写入，接线、宿主信任与实际生效均未核对');
    return;
  }
  log(`安装完成（home=${home}，端：${targets.join(', ')}；配置已写入、接线已核对${targets.includes('codex') ? '、宿主信任已确认' : ''}，事件实际触发未实测）`);
}

function uninstall(opts) {
  const home = path.resolve(opts.home || os.homedir());
  const manifest = loadInstallManifest(home) || { repoRoot: REPO_SLASH, repoRoots: [REPO_SLASH], targets: ['claude', 'codex', 'dsh'], files: {} };
  const roots = new Set([REPO_SLASH]);
  if (manifest.repoRoot) roots.add(slash(manifest.repoRoot));
  (manifest.repoRoots || []).forEach((r) => roots.add(slash(r)));
  const repoRoots = [...roots];
  const targets = manifest.targets || ['claude'];

  const settingsPath = path.join(home, '.claude', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    const doc = readJsonFile(settingsPath, {});
    removeHooks(doc, 'claude', repoRoots);
    writeJsonChecked(settingsPath, doc);
    log(`已移除 Claude 受管钩子（${settingsPath}）`);
  }
  if (removeBlock(path.join(home, '.claude', 'CLAUDE.md'))) log('已移除 CLAUDE.md 受管规则片段');

  if (fs.existsSync(path.join(home, '.codex', 'hooks.json'))) {
    const doc = readJsonFile(path.join(home, '.codex', 'hooks.json'), {});
    removeHooks(doc, 'codex', repoRoots);
    writeJsonChecked(path.join(home, '.codex', 'hooks.json'), doc);
    log('已移除 Codex 受管钩子');
  }
  if (removeBlock(path.join(home, '.codex', 'AGENTS.md'))) log('已移除 Codex AGENTS.md 受管规则片段');
  if (removeBlock(path.join(home, '.dsh', 'AGENTS.md'))) log('已移除 DSH AGENTS.md 受管规则片段');

  const dshHome = opts.home ? path.join(home, '.dsh') : (process.env.DSH_HOME || path.join(home, '.dsh'));
  if (removeDshPatch(path.join(dshHome, 'cordis.patch.yml'))) log('已移除 DSH 插件登记');

  const recorded = manifest.files || {};
  const rels = new Set([...Object.keys(recorded), '.config/jcompile/dsh-hooks.json']);
  for (const rel of rels) {
    const file = path.join(home, rel);
    if (!fs.existsSync(file)) continue;
    const text = readText(file);
    if (rel.endsWith('dsh-hooks.json')) {
      if (manifest.dshHooks || fs.existsSync(path.join(home, '.config', 'jcompile', 'dsh-hooks.json'))) {
        try { fs.unlinkSync(file); log(`已删除 ${file}`); } catch (err) { warn(`删除失败 ${file}：${err.message}`); }
      }
      continue;
    }
    if (recorded[rel] && sha1(text) === recorded[rel]) {
      try { fs.unlinkSync(file); log(`已删除 ${file}`); } catch (err) { warn(`删除失败 ${file}：${err.message}`); }
    } else {
      warn(`${file} 与安装时内容不同，保留不删`);
    }
  }
  try { fs.unlinkSync(installManifestPath(home)); } catch { /* 不存在 */ }
  log('卸载完成（仓库本身与备份文件保留）');
  return targets;
}

function main() {
  const { values } = parseArgs({ options: {
    home: { type: 'string' },
    codex: { type: 'boolean', default: false },
    dsh: { type: 'boolean', default: false },
    project: { type: 'string' },
    uninstall: { type: 'boolean', default: false },
    'no-verify': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  } });
  const opts = {
    home: values.home,
    codex: Boolean(values.codex),
    dsh: Boolean(values.dsh),
    noVerify: Boolean(values.noVerify ?? values['no-verify']),
    project: values.project,
    uninstall: Boolean(values.uninstall),
  };
  if (values.help) {
    console.log([
      '用法：node scripts/install.js [选项]',
      '  --codex            同时接入 Codex（~/.codex/hooks.json + AGENTS.md 规则片段）',
      '  --dsh              同时接入 Windows 侧 DSH（~/.config/jcompile/dsh-hooks.json + ~/.dsh/cordis.patch.yml）',
      '  --project <dir>    为项目初始化 AGENTS.md / contract.yaml / docs/任务类型-制度索引.md 模板',
      '  --uninstall        移除本安装器写入的受管内容',
      '  --home <dir>       指定目标用户目录（默认当前用户主目录）',
      '  --no-verify        跳过安装后的 fixture 回归与 doctor 自检',
    ].join('\n'));
    return;
  }
  if (opts.project) scaffoldProject(opts.project);
  if (opts.uninstall) { uninstall(opts); return; }
  if (!opts.project) install(opts);
}

try {
  main();
} catch (err) {
  console.error(`[jcompile] ERROR ${err.message}`);
  process.exitCode = 1;
}
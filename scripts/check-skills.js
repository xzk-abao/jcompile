#!/usr/bin/env node
/**
 * Skills 可移植性检查（P2）：校验 skills/ 下每个 SKILL.md 的通用元数据
 * （name 与目录一致、description 非空），并核对安装器的宿主发现目录声明。
 *
 *   node scripts/check-skills.js [--root <dir>]
 *
 * 退出码 0 通过，1 有发现，2 用法错误。只检查仓库内容，不访问网络。
 */

const fs = require('node:fs');
const path = require('node:path');

const REQUIRED_HOST_DIRS = ['.claude/skills', '.agents/skills'];

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return { error: '缺少 YAML frontmatter（--- 开头）', data: {} };
  const data = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) data[kv[1]] = kv[2].trim();
  }
  return { error: null, data };
}

function checkSkills(root) {
  const findings = [];
  const skillRoot = path.join(root, 'skills');
  if (!fs.existsSync(skillRoot)) {
    findings.push('skills/ 目录不存在');
    return findings;
  }
  const names = [];
  for (const ent of fs.readdirSync(skillRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    names.push(ent.name);
    const file = path.join(skillRoot, ent.name, 'SKILL.md');
    if (!fs.existsSync(file)) {
      findings.push(`skills/${ent.name}: 缺少 SKILL.md`);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const { error, data } = parseFrontmatter(text);
    if (error) { findings.push(`skills/${ent.name}/SKILL.md: ${error}`); continue; }
    if (data.name !== ent.name) {
      findings.push(`skills/${ent.name}/SKILL.md: frontmatter name=${data.name || '(缺)'} 与目录名不一致`);
    }
    if (!data.description || data.description.length < 20) {
      findings.push(`skills/${ent.name}/SKILL.md: description 缺失或过短（需写清何时触发）`);
    }
  }
  if (!names.length) findings.push('skills/ 下没有技能目录');

  const installer = path.join(root, 'scripts', 'install.js');
  if (!fs.existsSync(installer)) {
    findings.push('scripts/install.js 不存在');
  } else {
    const src = fs.readFileSync(installer, 'utf8');
    for (const dir of REQUIRED_HOST_DIRS) {
      if (!src.includes(dir)) findings.push(`scripts/install.js: 未声明宿主 skill 发现目录 ${dir}`);
    }
    if (!src.includes("'skills'")) {
      findings.push('scripts/install.js: 未引用 skills/ 目录');
    }
  }
  return findings;
}

function parseArgs(argv) {
  const opts = { root: path.resolve(__dirname, '..') };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') {
      const v = argv[++i];
      if (!v) return { error: '--root 缺目录参数' };
      opts.root = path.resolve(v);
    } else if (a === '--help' || a === '-h') opts.help = true;
    else return { error: `未知参数：${a}` };
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { console.error(opts.error); process.exit(2); }
  if (opts.help) {
    console.log('用法：node scripts/check-skills.js [--root <dir>]');
    process.exit(0);
  }
  const findings = checkSkills(opts.root);
  if (findings.length) {
    console.error(`Skills 可移植性检查发现 ${findings.length} 处问题：`);
    for (const f of findings) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`Skills 可移植性检查通过：${opts.root}（宿主目录：${REQUIRED_HOST_DIRS.join(', ')}）`);
  process.exit(0);
}

module.exports = { checkSkills, parseFrontmatter, REQUIRED_HOST_DIRS };

if (require.main === module) main(process.argv.slice(2));
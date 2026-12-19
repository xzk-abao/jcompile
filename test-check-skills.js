// 回归探针：Skills 可移植性检查能识别 frontmatter 问题与安装器宿主目录声明
// 跑法：node test-check-skills.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mod = require('./scripts/check-skills.js');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log(`PASS ${name}${extra ? ` :: ${extra}` : ''}`); }
  else { fail += 1; console.log(`FAIL ${name}${extra ? ` :: ${extra}` : ''}`); }
}

const repoFindings = mod.checkSkills(path.resolve(__dirname));
check('当前仓库 skills 检查通过', repoFindings.length === 0, repoFindings.join('; '));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jcompile-skills-test-'));
try {
  fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'scripts', 'install.js'), "const dirs = ['.claude/skills', '.agents/skills']; const root = 'skills';");
  fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Use when demonstrating a portable skill for a host.\n---\n\n# demo\n');
  check('合法 skill 通过', mod.checkSkills(tmp).length === 0, mod.checkSkills(tmp).join('; '));

  fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), '---\nname: other\ndescription: short\n---\n');
  const bad = mod.checkSkills(tmp);
  check('name 不一致被报出', bad.some((e) => e.includes('name=other')));
  check('description 过短被报出', bad.some((e) => e.includes('description')));

  fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), 'no frontmatter');
  check('缺 frontmatter 被报出', mod.checkSkills(tmp).some((e) => e.includes('frontmatter')));

  fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Use when demonstrating a portable skill for a host.\n---\n');
  fs.writeFileSync(path.join(tmp, 'scripts', 'install.js'), "const dirs = ['.claude/skills'];");
  check('安装器缺宿主目录被报出', mod.checkSkills(tmp).some((e) => e.includes('.agents/skills')));

  const cli = spawnSync(process.execPath, [path.join(__dirname, 'scripts', 'check-skills.js')], { encoding: 'utf8' });
  check('CLI 入口通过', cli.status === 0, cli.stderr.slice(0, 120));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n合计：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
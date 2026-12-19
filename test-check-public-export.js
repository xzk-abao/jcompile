#!/usr/bin/env node
/**
 * scripts/check-public-export.js 自测
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'scripts', 'check-public-export.js');
const REPO = __dirname;
const SAMPLE_DESKTOP = ['D:/', '\u684c\u9762'].join('');
const SAMPLE_PRIVATE_IP = ['192.168.', '1.10'].join('');
const SAMPLE_KEY = ['sk', '-test0123456789abcdef'].join('');

function run(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function minimalRegistry(overrides) {
  return JSON.stringify({
    version: 1,
    institutions: [Object.assign({
      id: 'INS-0001',
      name: '示例制度',
      scope: 'global',
      class: 'semantic',
      carrier: 'rule',
      severity: 'low',
      source: '../rules/ai-workflow.md#INS-0001',
      trigger: '示例触发',
      action: '示例动作',
      status: 'active',
    }, overrides || {})],
  }, null, 2);
}

function makeSample(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-pub-'));
  fs.mkdirSync(path.join(dir, 'compiler'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rules', 'ai-workflow.md'), '# 规则\n\n## INS-0001 示例制度\n\n- 文本\n');
  fs.writeFileSync(path.join(dir, 'compiler', 'registry.json'), minimalRegistry());
  if (extra) extra(dir);
  return dir;
}

const tmpDirs = [];
function sample(extra) {
  const d = makeSample(extra);
  tmpDirs.push(d);
  return d;
}

try {
  // 1. 当前发布树通过
  let r = run([]);
  assert.strictEqual(r.code, 0, `当前树应通过，实际 ${r.code}\n${r.out}`);

  // 2. 干净样本通过
  r = run(['--root', sample()]);
  assert.strictEqual(r.code, 0, `干净样本应通过\n${r.out}`);

  // 3. 个人路径 → 失败
  r = run(['--root', sample((d) => fs.writeFileSync(path.join(d, 'note.md'), '配置在 ' + SAMPLE_DESKTOP + '/secret.txt\n'))]);
  assert.strictEqual(r.code, 1, `个人路径样本应失败\n${r.out}`);
  assert.match(r.out, /个人信息\/本机路径/);

  // 4. registry 空 trigger → 失败
  r = run(['--root', sample((d) => fs.writeFileSync(path.join(d, 'compiler', 'registry.json'), minimalRegistry({ trigger: '' })))]);
  assert.strictEqual(r.code, 1, `空 trigger 应失败\n${r.out}`);
  assert.match(r.out, /缺非空字段 trigger/);

  // 5. registry name 截断 → 失败
  r = run(['--root', sample((d) => fs.writeFileSync(path.join(d, 'compiler', 'registry.json'), minimalRegistry({ name: '被截断的名称…' })))]);
  assert.strictEqual(r.code, 1, `截断 name 应失败\n${r.out}`);
  assert.match(r.out, /疑似截断/);

  // 6. 私网 IP → 失败
  r = run(['--root', sample((d) => fs.writeFileSync(path.join(d, 'note.md'), '内网地址 ' + SAMPLE_PRIVATE_IP + '\n'))]);
  assert.strictEqual(r.code, 1, `私网 IP 应失败\n${r.out}`);
  assert.match(r.out, /私网 IP/);

  // 7. 密钥 → 失败；测试夹具的短假 key 头不误报
  r = run(['--root', sample((d) => fs.writeFileSync(path.join(d, 'note.md'), 'key: ' + SAMPLE_KEY + '\n'))]);
  assert.strictEqual(r.code, 1, `密钥应失败\n${r.out}`);
  assert.match(r.out, /密钥\/凭据/);
  r = run(['--root', sample((d) => fs.writeFileSync(path.join(d, 'fixture.json'), '{"k":"-----BEGIN RSA PRIVATE KEY-----\\nabc\\n"}\n'))]);
  assert.strictEqual(r.code, 0, `短假 key 夹具不应误报\n${r.out}`);

  // 8. 运行态文件存在但未被 git 跟踪 → 通过；被跟踪 → 失败
  const gsample = sample((d) => {
    fs.mkdirSync(path.join(d, 'compiler', '.state'), { recursive: true });
    fs.writeFileSync(path.join(d, 'compiler', '.state', 'x.jsonl'), '{}\n');
  });
  r = run(['--root', gsample]);
  assert.strictEqual(r.code, 0, `未入 git 的运行态文件应通过\n${r.out}`);

  const trackedSample = sample((d) => {
    fs.mkdirSync(path.join(d, 'compiler', '.state'), { recursive: true });
    fs.writeFileSync(path.join(d, 'compiler', '.state', 'x.jsonl'), '{}\n');
    spawnSync('git', ['init', '-q'], { cwd: d });
    spawnSync('git', ['add', '--', 'compiler/.state/x.jsonl'], { cwd: d });
  });
  r = run(['--root', trackedSample]);
  assert.strictEqual(r.code, 1, `被 git 跟踪的运行态文件应失败\n${r.out}`);
  assert.match(r.out, /运行态文件/);

  console.log(`test-check-public-export：8 组用例全部通过`);
} finally {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
}

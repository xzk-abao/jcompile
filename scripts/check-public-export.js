#!/usr/bin/env node
/**
 * 公开导出前检查（INS-0048）
 *
 * 检查仓库是否适合公开：个人路径/账号、密钥、私网 IP、registry 完整性、
 * 运行态文件是否误入库。退出码 0 通过，1 有发现，2 用法错误。
 *
 *   node scripts/check-public-export.js [--root <dir>]
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.tmp', 'state', '.state', '.jcompile-state']);
const SKIP_FILE = /(\.jcompile-last-test.*\.json$|\.jcompile-bak-|\.DS_Store$|Thumbs\.db$)/i;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|exe|dll|woff2?|ttf|eot|mp4|mp3)$/i;

// 公开仓库 URL 里的账号名属于公开地址，不算个人信息
const PUBLIC_URL = new RegExp(['github\\.com/xzk', '-abao/jcompile|xzk', '-abao/jcompile'].join(''), 'g');

// 规则字面量分段拼接，避免检查脚本自身的模式文本触发自身
const rx = (parts, flags) => new RegExp(parts.join(''), flags);
const PERSON_RULES = [
  ['个人账号', rx(['H', 'Baba'], 'i')],
  ['个人账号', rx(['xzk', '-abao'], 'i')],
  ['私人项目名', rx(['md', 'Study|personal', '-knowledge-base|claude', '-hooks|agent', '-guard'], 'i')],
  ['本机目录', rx(['[A-Za-z]:[\\\\/]+(', '桌面|md', 'Study|tools)([\\\\/]|$)'], 'i')],
  ['用户目录', rx(['[A-Za-z]:[\\\\/]+Users[\\\\/]+[A-Za-z0-9._-]+'], 'i')],
  ['WSL 本机目录', rx(['/mnt/[a-z]/(tools|桌面|md', 'Study)'], 'i')],
];

const RULES = [
  {
    name: '个人信息/本机路径',
    test: (line) => {
      const cleaned = line.replace(PUBLIC_URL, '');
      const hits = [];
      for (const [label, re] of PERSON_RULES) {
        if (re.test(cleaned) && !hits.includes(label)) hits.push(label);
      }
      return hits.length ? hits.join(',') : null;
    },
  },
  {
    name: '密钥/凭据',
    test: (line) => {
      if (/\bsk-[A-Za-z0-9_-]{16,}/.test(line)) return 'sk- 密钥';
      if (/\bghp_[A-Za-z0-9]{20,}/.test(line)) return 'GitHub token';
      if (/\bAKIA[0-9A-Z]{16}\b/.test(line)) return 'AWS key';
      if (/-----BEGIN (?:RSA |OPENSSH |EC |DSA |PKCS8 )?PRIVATE KEY-----[\\n\r ]+[A-Za-z0-9+/=]{16,}/.test(line)) return '私钥块';
      return null;
    },
  },
  {
    name: '私网 IP',
    test: (line) => {
      const m = line.match(/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/);
      return m ? m[0] : null;
    },
  },
];

const REGISTRY_REQUIRED = ['id', 'name', 'scope', 'class', 'carrier', 'severity', 'status', 'trigger', 'action', 'source'];
const TRUNCATED_NAME = /(…|\.\.\.|[，、：,:\-（(])\s*$/;
// 豁免（行级，写明理由）：INS-0003 的 PowerShell 内联转义反例用了占位盘符路径，不是真实本机目录
const EXEMPT_LINES = [
  { file: /^(compiler\/fixtures\/INS-0003\.json|test-check-powershell-inline\.js)$/, line: /D:\\\\+tools\\\\+x\.exe/ },
];
const isExemptLine = (rel, line) => EXEMPT_LINES.some((e) => e.file.test(rel) && e.line.test(line));

function walk(dir, root, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const abs = path.join(dir, ent.name);
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walk(abs, root, out);
    } else if (ent.isFile()) {
      if (SKIP_FILE.test(ent.name) || BINARY_EXT.test(ent.name)) continue;
      out.push(rel);
    }
  }
}

function collectTextFindings(root, files) {
  const findings = [];
  for (const rel of files) {
    let text;
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    if (text.includes('\0')) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (isExemptLine(rel, lines[i])) continue;
      for (const rule of RULES) {
        const hit = rule.test(lines[i]);
        if (hit) findings.push(`${rel}:${i + 1} [${rule.name}] ${hit}`);
      }
    }
  }
  return findings;
}

function checkRegistry(root) {
  const findings = [];
  const regPath = path.join(root, 'compiler', 'registry.json');
  if (!fs.existsSync(regPath)) return findings;
  let reg;
  try {
    reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  } catch (e) {
    findings.push(`compiler/registry.json [registry] JSON 解析失败：${e.message}`);
    return findings;
  }
  const list = Array.isArray(reg.institutions) ? reg.institutions : [];
  if (!list.length) findings.push('compiler/registry.json [registry] 缺少 institutions 数组');
  const seen = new Set();
  for (const inst of list) {
    const id = String((inst && inst.id) || '(无 id)');
    for (const key of REGISTRY_REQUIRED) {
      const v = inst && inst[key];
      if (typeof v !== 'string' || !v.trim()) findings.push(`compiler/registry.json [registry] ${id} 缺非空字段 ${key}`);
    }
    if (inst && typeof inst.name === 'string' && TRUNCATED_NAME.test(inst.name)) {
      findings.push(`compiler/registry.json [registry] ${id} name 疑似截断：${inst.name}`);
    }
    if (inst && inst.id) {
      if (seen.has(inst.id)) findings.push(`compiler/registry.json [registry] id 重复：${inst.id}`);
      seen.add(inst.id);
    }
    if (inst && typeof inst.source === 'string' && inst.source.trim()) {
      const [srcFile, anchor] = inst.source.split('#');
      const abs = path.resolve(root, 'compiler', srcFile);
      if (!fs.existsSync(abs)) {
        findings.push(`compiler/registry.json [registry] ${id} source 文件不存在：${srcFile}`);
      } else if (anchor && srcFile.endsWith('.md')) {
        const srcText = fs.readFileSync(abs, 'utf8');
        if (!new RegExp(`^##\\s+${anchor}\\b`, 'm').test(srcText)) {
          findings.push(`compiler/registry.json [registry] ${id} source 锚点不存在：${inst.source}`);
        }
      }
    }
    if (inst && inst.fixtures) {
      const fx = path.resolve(root, 'compiler', inst.fixtures);
      if (!fs.existsSync(fx)) findings.push(`compiler/registry.json [registry] ${id} fixtures 不存在：${inst.fixtures}`);
    }
  }
  return findings;
}

function checkTrackedState(root) {
  const findings = [];
  if (!fs.existsSync(path.join(root, '.git'))) return findings;
  let tracked = '';
  try {
    tracked = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return findings;
  }
  const bad = /(^|\/)\.state\/|\.jcompile-last-test|^\.tmp\/|^state\/|jcompile-bak-|\.jcompile-state\/|^node_modules\//;
  for (const f of tracked.split(/\r?\n/).filter(Boolean)) {
    if (bad.test(f)) findings.push(`${f} [运行态文件] 不应被 git 跟踪`);
  }
  return findings;
}

function checkPublicExport(root) {
  const files = [];
  walk(root, root, files);
  return [...collectTextFindings(root, files), ...checkRegistry(root), ...checkTrackedState(root)];
}

function parseArgs(argv) {
  const opts = { root: path.resolve(__dirname, '..') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') {
      const v = argv[++i];
      if (!v) return { error: '--root 缺目录参数' };
      opts.root = path.resolve(v);
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      return { error: `未知参数：${a}` };
    }
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { console.error(opts.error); process.exit(2); }
  if (opts.help) {
    console.log('用法：node scripts/check-public-export.js [--root <dir>]');
    process.exit(0);
  }
  if (!fs.existsSync(opts.root) || !fs.statSync(opts.root).isDirectory()) {
    console.error(`目录不存在：${opts.root}`);
    process.exit(2);
  }
  const findings = checkPublicExport(opts.root);
  if (findings.length) {
    console.error(`公开导出检查发现 ${findings.length} 处问题：`);
    for (const f of findings) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`公开导出检查通过：${opts.root}`);
  process.exit(0);
}

module.exports = { checkPublicExport, collectTextFindings, checkRegistry, parseArgs };

if (require.main === module) main(process.argv.slice(2));

'use strict';

const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..').split(path.sep).join('/');
const jcompilePath = `${repoRoot}/compiler/jcompile.js`;
const fixturesPath = `${repoRoot}/compiler/fixtures/`;

function jcompileCommand(args = '') {
  return `node "${jcompilePath}"${args ? ` ${args}` : ''}`;
}

// 管理命令（doctor/test/ledger 等对账类）：DSH 在 WSL 里用 Linux node 直接跑会因
// Windows 路径语义误报，改用主仓的官方 WSL 入口（调用 Windows node）。
// mistake 等依赖 cwd 计算 project_key 的写入命令不能用它，继续走 jcompileCommand。
function jcompileAdminCommand(args = '') {
  if (process.platform === 'win32') return jcompileCommand(args);
  const wrapper = `${repoRoot}/scripts/jcompile-wsl.sh`;
  return `bash "${wrapper}"${args ? ` ${args}` : ''}`;
}

module.exports = { repoRoot, jcompilePath, jcompileCommand, jcompileAdminCommand, fixturesPath };

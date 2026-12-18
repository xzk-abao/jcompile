#!/usr/bin/env node
'use strict';

// node compiler/hooks-render.js --target dsh [--out PATH] [--hooks-root DIR] [--check]
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadManifest, wslPath } = require('./hooks-doctor');

function renderDsh(root) {
  const hooks = Object.create(null);
  for (const { event, script, timeout, targets } of loadManifest().hooks) {
    const dsh = targets.dsh;
    if (!dsh) continue;
    const file = path.posix.join(root, script);
    const handler = {
      type: 'command',
      command: `${dsh.env_prefix || ''}node "${file}"`,
      timeout: dsh.timeout ?? timeout,
    };
    const group = { hooks: [handler] };
    if (dsh.matcher != null) group.matcher = dsh.matcher;
    (hooks[event] ??= []).push(group);
  }
  return { hooks };
}

function main() {
  const { values } = parseArgs({ options: {
    target: { type: 'string' },
    out: { type: 'string' },
    check: { type: 'boolean', default: false },
    'hooks-root': { type: 'string', default: path.resolve(__dirname, '..') },
  } });
  if (values.target !== 'dsh') throw Error('仅生成 --target dsh 配置。Claude/Codex 请用 hooks-doctor 只读检查');

  // Windows 上也要保留显式传入的 /mnt/... 绝对路径。
  const dir = values['hooks-root'];
  if (/^[a-z]:(?![\\/])/i.test(dir) || /^\\(?!\\)/.test(dir)) throw Error('--hooks-root 需要明确的盘符绝对路径');
  const root = wslPath(path.isAbsolute(dir) || path.win32.isAbsolute(dir) ? dir : path.resolve(dir));
  if (!dir.trim() || root.startsWith('//') || !root.startsWith('/') || /["$\x60\r\n]/.test(root)) {
    throw Error('--hooks-root 请使用 WSL 路径、WSL UNC 或 Windows 盘符路径，普通网络共享请传入挂载点');
  }
  const rendered = renderDsh(root);
  const json = JSON.stringify(rendered, null, 2) + '\n';
  if (values.check) {
    const target = values.out || path.join(require('node:os').homedir(), '.config', 'jcompile', 'dsh-hooks.json');
    let current;
    try { current = JSON.parse(fs.readFileSync(target, 'utf8')); } catch (err) {
      throw Error(`--check 读取 ${target} 失败：${err.message}`);
    }
    if (JSON.stringify(current) === JSON.stringify(rendered)) {
      console.log(`OK ${target} 与渲染结果一致`);
      return;
    }
    console.error(`DIFF ${target} 与渲染结果不一致`);
    process.exitCode = 1;
    return;
  }
  if (values.out === undefined) process.stdout.write(json);
  else {
    try {
      fs.writeFileSync(values.out, json, { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') throw Error('--out 文件已存在，未覆盖。请指定新路径，比较差异后再手动替换');
      throw err;
    }
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('hooks-render:', err.message);
    process.exitCode = 2;
  }
}

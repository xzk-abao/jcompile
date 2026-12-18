#!/usr/bin/env node
'use strict';

/**
 * 拦截事件日志：每条 deny / block 落一行，供误报标注与 doctor 统计。
 *
 * 状态目录可用 JCOMPILE_STATE_DIR 覆盖（jcompile 测试沙箱靠它隔离，
 * 避免回归测试污染真实拦截记录）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { redact } = require('./redact');
const { STATE_DIR } = require('./state-dir');
const EVENTS_PATH = path.join(STATE_DIR, 'block-events.jsonl');

function newEventId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function logBlock(info) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const rec = {
      id: newEventId(),
      ts: new Date().toISOString(),
      rule: String((info && info.rule) || ''),
      hook: String((info && info.hook) || ''),
      event: String((info && info.event) || ''),
      agent: String((info && info.agent) || 'claude'),
      session: String((info && info.session) || 'default').slice(0, 80),
      detail: redact(String((info && info.detail) || '')).slice(0, 200),
      excerpt: redact(String((info && info.excerpt) || '')).replace(/\s+/g, ' ').slice(0, 300),
    };
    fs.appendFileSync(EVENTS_PATH, JSON.stringify(rec) + '\n', 'utf8');
    return rec.id;
  } catch {
    return null;
  }
}

module.exports = { logBlock, STATE_DIR, EVENTS_PATH };

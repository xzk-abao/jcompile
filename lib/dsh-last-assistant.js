'use strict';

// DSH 桥的 Stop payload 没有 last_assistant_message / transcript_path（桥的已知限制）。
// 三项回复校验（时效性、完成声明、平台结论）在 Codex 路径上支持「最后回复 + activity
// 时间线」；DSH 同样可以从会话日志取最后一条 assistant 文本，补齐后三项校验就能在
// DSH 运行，而不再只能标 UNSUPPORTED。
//
// 会话日志：~/.dsh/sessions/<项目目录>/<session-id>/session.v4.jsonl.zstd（多帧 zstd），
// 用 python3 + zstandard 流式读取；读不到/解析失败返回空字符串（调用方按无回复降级）。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PY = [
  'import sys, json, zstandard as zstd',
  'p = sys.argv[1]',
  'd = zstd.ZstdDecompressor().stream_reader(open(p, "rb"), read_across_frames=True).read().decode("utf-8", "replace")',
  'last = ""',
  'for l in d.splitlines():',
  '    try: o = json.loads(l)',
  '    except Exception: continue',
  '    if o.get("type") != "assistant/message": continue',
  '    m = o.get("data", {}).get("message", {})',
  '    parts = [c.get("text", "") for c in m.get("content", []) if isinstance(c, dict) and c.get("type") == "text"]',
  '    t = "\\n".join(x for x in parts if x).strip()',
  '    if t: last = t',
  'sys.stdout.buffer.write(last.encode("utf-8"))',
].join('\n');

function findSessionFile(sessionId) {
  if (!sessionId || !/^[A-Za-z0-9._-]+$/.test(String(sessionId))) return '';
  const base = path.join(os.homedir(), '.dsh', 'sessions');
  let dirs = [];
  try { dirs = fs.readdirSync(base); } catch { return ''; }
  for (const d of dirs) {
    const f = path.join(base, d, String(sessionId), 'session.v4.jsonl.zstd');
    if (fs.existsSync(f)) return f;
  }
  return '';
}

function lastAssistantMessage(sessionId, opts = {}) {
  try {
    const file = opts.file || findSessionFile(sessionId);
    if (!file || !fs.existsSync(file)) return '';
    const r = spawnSync('python3', ['-c', PY, file], {
      encoding: 'utf8',
      timeout: opts.timeoutMs || 8000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return r.status === 0 ? String(r.stdout || '').trim() : '';
  } catch {
    return '';
  }
}

module.exports = { lastAssistantMessage, findSessionFile };

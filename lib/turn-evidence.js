'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { STATE_DIR } = require('./state-dir');
const { projectKey, sessionOf } = require('./task-context');
const { SHELL_TOOL, shellCommand } = require('./shell-tool');
const { cleanPrompt, isSystemEchoPrompt } = require('./system-echo');

const LIMIT = 4 * 1024 * 1024;
const DAY = 86400000;
const WEB = /^(?:WebSearch$|WebFetch$|web_search$|web_fetch$|(?:mcp__)?(?:magpie__)?magpie[_-]web[_-](?:search|fetch)(?:$|__[^\s]*(?:search|fetch|scrape|extract|crawl)$)|(?:mcp__(?:magpie__)?)?(?:tavily|firecrawl|EnhancedSearch|VerticalSearch|WebFetch)__(?:[^\s]*(?:search(?:_pro)?|scrape|fetch|extract|crawl|library_read)$)|(?:mcp__(?:magpie__)?)?github__(?:[^\s]*search[^\s]*$|get_file_contents$|get_latest_release$|get_release_by_tag$|list_releases$|get_commit$|list_commits$|get_tag$|list_tags$|issue_read$|pull_request_read$))/i;
const WEB_CMD = /(?:\bcurl(?:\.exe)?\b|\bwget\b|\bfetch\(|\bbsk(?:\.exe)?\s+(?:navigate|evaluate|get-html|snapshot|open|read|extract)\b|\bnpm\s+(?:view|search)\b|\bgh\s+(?:api|search)\b|\bwinget\s+search\b)/i;
const LOCAL_CMD = /\bgit\s+(?:(?:-C|-c)\s+(?:"[^"]*"|'[^']*'|\S+)\s+)*(?:log|show|status|diff|stat|ls-files|rev-parse)\b|Get-Content|Get-Item|Get-ChildItem|Test-Path|Select-String|status\.ps1\b|manage\.cmd\s+status\b|\b(?:cat|head|tail|sed|awk|grep|rg|ls|type)\s+/i;
const PROBE_CMD = /\bmagpie(?:\.(?:cmd|exe))?\s+(?:provider\s+(?:test|show|list)\b|providers\b|groups\b|group\s+show\b|quota\b|usage\b|library\b|ls\b|status\b)/i;
const RULE = /规则|规范|公告|禁售|违禁|处罚|治理|条例|policy|rule|community|限权|闲气值/i;
const TEST = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\b(?:pytest|vitest|jest|mocha)\b|\b(?:go|cargo|dotnet)\s+test\b|\b(?:mvnw?|gradlew?|node)\b[^;&|\n]*\btest\b|\b(?:python(?:3(?:\.\d+)?)?|py)\s+(?:-\S+\s+)*(?:unittest\b|(?:[^\s]+[\\/])?test[_-][^\s]+\.py\b)/i;
const BUILD = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|typecheck|lint)\b|\btsc\b|\bmvnw?\b[^;&|\n]*\b(?:package|install|compile)\b|\bgradlew?\b[^;&|\n]*\b(?:build|assemble)\b/i;
const DIFF = /\bgit\s+(?:(?:-C|-c)\s+(?:"[^"]*"|'[^']*'|\S+)\s+)*diff\b/i;

// 文件名中的项目和会话必须可区分，不能让两个含特殊字符的会话共用一份状态。
function scope(input) {
  const id = sessionOf(input);
  if (id === 'default' || input.isSidechain || input.agent_id || input.agent_type) return null;
  const project = projectKey(input.cwd);
  if (input.cwd && !project) return null;
  const key = !project && /^[\w-]{1,80}$/.test(id) ? id
    : crypto.createHash('sha256').update(JSON.stringify([project,id])).digest('hex');
  return { key, prompt: path.join(STATE_DIR, `prompt-${key}.json`), activity: path.join(STATE_DIR, `activity-${key}.jsonl`) };
}

function promptState(input, files = scope(input)) {
  if (!files) return null;
  try {
    const s = JSON.parse(fs.readFileSync(files.prompt,'utf8'));
    const age = Date.now() - s.ts;
    if (s.turn && age >= 0 && age < DAY && (!s.hostTurn || !input.turn_id || s.hostTurn === input.turn_id)) return s;
  } catch { /* 未记录起点时拒用历史活动。 */ }
  return null;
}

// 记录能力标签即可回放，无需保存命令、查询词、目标路径和返回正文。
function classify(tool, args) {
  const shell = SHELL_TOOL.test(tool);
  const cmd = shell ? shellCommand({tool_input:args}) : '';
  const read = /^(?:Read|Grep|Glob|mcp__magpie__codegraph__codegraph_explore)$/i.test(tool);
  const web = WEB.test(tool) || WEB_CMD.test(cmd);
  const probe = PROBE_CMD.test(cmd);
  const target = [cmd, args?.query, args?.q, args?.url, args?.urls, args?.search, args?.queries,
    args?.file_path, args?.path, args?.pattern].join(' ');
  return { web, local: read || LOCAL_CMD.test(cmd) || probe, probe, policy: (web || read) && RULE.test(target),
    test: TEST.test(cmd), build: BUILD.test(cmd), diff: DIFF.test(cmd) };
}

function failed(x) {
  return !!(x && typeof x === 'object' && (x.is_error || x.isError || x.error || x.interrupted ||
    x.success === false || x.ok === false || x.statusCode >= 400 || x.status >= 400 ||
    /^(?:failed|cancelled|canceled|error|timeout|timed_out)$/i.test(x.status) ||
    [x.exitCode,x.exit_code].some(n => n != null && n !== 0)));
}

function hasBody(v, depth = 0) {
  if (depth > 10 || v == null || failed(v)) return false;
  if (Array.isArray(v)) return v.some(x => hasBody(x, depth+1));
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s || /^(?:null|undefined|no (?:search )?(?:results?|matches|files|hits?)(?: found| available| for\b.*| matching\b.*)?[.!]?|(?:未|没有|无)(?:搜索|查询)?(?:任何)?(?:结果|内容|匹配项)|没有找到(?:搜索)?结果|未找到(?:相关)?(?:结果|内容)|HTTP\/\S+ \d{3}(?: [^\n]*)?)$/i.test(s)) return false;
    if (/^[\[{]/.test(s)) {
      try { return hasBody(JSON.parse(s),depth+1); } catch { /* 普通文本也可能始于方括号。 */ }
    }
    return !/^(?:Error:|Error calling tool|Exit code [1-9]|HTTP(?:\/\S+)? [45]\d\d\b|<tool_use_error>)/i.test(s);
  }
  if (typeof v !== 'object') return false;
  const fields = ['content','text','stdout','output','result','results','records','data','markdown','html','body','web','items','answer','file','matches','files','structuredContent'];
  const present = fields.filter(k => Object.hasOwn(v,k));
  if (present.length) return present.some(k => hasBody(v[k],depth+1));
  return ['title','description','snippet','version','tag_name','name'].some(k => hasBody(v[k],depth+1));
}

function taskNotification(row) {
  if (!row || typeof row !== 'object') return null;
  let text = '';
  if (row.type === 'attachment' && row.attachment && typeof row.attachment.prompt === 'string'
    && row.attachment.prompt.includes('<task-notification>')) {
    text = row.attachment.prompt;
  } else if (row.type === 'queue-operation' && row.operation === 'enqueue' && typeof row.content === 'string'
    && row.content.includes('<task-notification>')) {
    text = row.content;
  } else return null;
  const pick = (tag) => {
    const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return m ? m[1].trim() : '';
  };
  const summary = pick('summary');
  const exit = summary.match(/\bexit code (-?\d+)\b/i);
  return {
    taskId: pick('task-id') || null,
    toolUseId: pick('tool-use-id') || null,
    outputFile: pick('output-file') || null,
    status: pick('status').toLowerCase(),
    exitCode: exit ? Number(exit[1]) : null,
    summary,
  };
}

function outputHasBody(file, cwd) {
  if (!file) return false;
  try {
    const full = path.resolve(cwd || process.cwd(), file);
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size === 0) return false;
    const fd = fs.openSync(full, 'r');
    try {
      const n = Math.min(stat.size, 256 * 1024);
      const b = Buffer.alloc(n);
      const got = fs.readSync(fd, b, 0, n, 0);
      return b.toString('utf8', 0, got).trim().length > 0;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function applyTaskNotification(note, calls, cwd) {
  let call = note.toolUseId ? calls.get(note.toolUseId) : null;
  if (!call && note.taskId) {
    for (const c of calls.values()) {
      if (c.background && c.taskId === note.taskId) { call = c; break; }
    }
  }
  if (!call || !call.background) return null;
  if (note.status === 'completed' && note.exitCode === 0) {
    call.result = outputHasBody(note.outputFile, cwd) ? 'success' : 'empty';
  } else if (note.status === 'failed' || (note.exitCode != null && note.exitCode !== 0)) {
    call.result = 'error';
  } else if (/time(?:d)?\s*out|timeout/i.test(note.summary)) {
    call.result = 'timeout';
  } else {
    call.result = 'unknown';
  }
  return call;
}

function outcome(envelope, response, transcript = false) {
  if ([envelope,response].some(x => x?.timed_out || x?.timedOut)) return 'timeout';
  if (failed(envelope) || failed(response)) return 'error';
  if (response?.backgroundTaskId || envelope?.tool_input?.run_in_background || /^(?:running|pending|started)$/i.test(response?.status)) return 'pending';
  const confirmed = transcript || [response,envelope].some(x => x && (x.exit_code === 0 || x.exitCode === 0 || x.success === true || x.ok === true ||
    ['completed','success'].includes(x.status)));
  if (!confirmed) return 'unknown';
  return hasBody(response) ? 'success' : 'empty';
}

function readRows(file) {
  const fd = fs.openSync(file,'r');
  try {
    const n = fs.fstatSync(fd).size, start = Math.max(0,n-LIMIT);
    const b = Buffer.alloc(n-start);
    const lines = b.toString('utf8',0,fs.readSync(fd,b,0,b.length,start)).split('\n');
    if (start) lines.shift();
    const rows = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { const v = JSON.parse(line); if (v && typeof v === 'object') rows.push(v); } catch { /* 跳过半行。 */ }
    }
    return rows;
  } finally { fs.closeSync(fd); }
}

function blocks(row) {
  const c = row.message?.content;
  return Array.isArray(c) ? c.filter(Boolean) : typeof c === 'string' ? [{type:'text',text:c}] : [];
}

function codexMessageText(payload) {
  const c = payload?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map(b => typeof b === 'string' ? b : (b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
}

function codexArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  const s = raw.trim();
  if (!/^[{[]/.test(s)) return raw;
  try { return JSON.parse(s); } catch { return raw; }
}

function codexToolName(name) {
  const s = String(name || '');
  if (/^(?:tavily|firecrawl|EnhancedSearch|VerticalSearch|WebFetch|github|magpie[_-]web[_-](?:search|fetch))__/i.test(s)) return 'mcp__magpie__' + s;
  if (/^codegraph__codegraph_explore$/i.test(s)) return 'mcp__magpie__codegraph__codegraph_explore';
  return s;
}

function unwrapCodexText(v) {
  const s = String(v ?? '');
  const m = s.match(/^Wall time:[^\n]*\n(?:Original token count:[^\n]*\n)?Output:\n?([\s\S]*)$/);
  return m ? m[1] : s;
}

function unwrapCodexDeep(v, depth = 0) {
  if (depth > 10) return v;
  if (typeof v === 'string') return unwrapCodexText(v);
  if (Array.isArray(v)) return v.map(x => unwrapCodexDeep(x, depth + 1));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = k === 'text' || k === 'content' ? unwrapCodexDeep(val, depth + 1) : val;
    return out;
  }
  return v;
}

const OUTCOME_FIELDS = ['content','text','stdout','output','result','results','records','data','markdown','html','body','web','items','answer','file','matches','files','structuredContent','title','description','snippet','version','tag_name','name'];

function combineCodexOutcomes(kinds) {
  for (const kind of ['error','timeout','pending','success','empty']) if (kinds.includes(kind)) return kind;
  return 'unknown';
}

function codexTextOutcome(s, depth = 0) {
  if (depth > 10) return 'unknown';
  const raw = String(s ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return 'empty';
  const marker = raw.match(/(?:^|\n)Output:\n?/);
  const header = marker ? raw.slice(0, marker.index) : raw;
  const exited = header.match(/(?:^|\n)\s*Process exited with code (-?\d+)\b/);
  if (exited) {
    if (Number(exited[1]) !== 0) return 'error';
    const body = marker ? raw.slice(marker.index + marker[0].length) : header.slice(exited.index + exited[0].length).replace(/^[^\n]*\n?/, '');
    return hasBody(body) ? 'success' : 'empty';
  }
  const legacy = header.match(/(?:^|\n)\s*Exit code (-?\d+)\b/i);
  if (legacy) {
    if (Number(legacy[1]) !== 0) return 'error';
    const after = marker ? raw.slice(marker.index + marker[0].length) : header.slice(legacy.index + legacy[0].length).replace(/^[^\n]*\n?/, '');
    return hasBody(after) ? 'success' : 'empty';
  }
  if (/Process running with session ID|\bProcess still running\b/i.test(header)) return 'pending';
  if (/(?:^|\n)\s*(?:command\s+)?timed out(?:\s+after\b|\s*$)/i.test(header)) return 'timeout';
  if (/^(?:Error:|Error calling tool|<tool_use_error>)/i.test(trimmed)) return 'error';
  if (marker) return codexTextOutcome(raw.slice(marker.index + marker[0].length), depth + 1);
  if (/^[\[{]/.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') return codexParsedOutcome(parsed, depth + 1);
    } catch { /* 普通文本也可能始于方括号。 */ }
  }
  return hasBody(trimmed) ? 'success' : 'empty';
}

function codexParsedOutcome(v, depth = 0) {
  if (depth > 10 || v == null) return 'unknown';
  if (typeof v === 'string') return codexTextOutcome(v, depth);
  if (Array.isArray(v)) {
    const kinds = v.map(x => codexParsedOutcome(x, depth + 1)).filter(k => k !== 'unknown');
    return combineCodexOutcomes(kinds);
  }
  if (typeof v !== 'object') return hasBody(v) ? 'success' : 'empty';
  if (v.timed_out === true || v.timedOut === true) return 'timeout';
  const code = v.exit_code ?? v.exitCode ?? v.metadata?.exit_code ?? v.metadata?.exitCode;
  if (code != null && Number(code) !== 0) return 'error';
  if (failed(v)) return 'error';
  if (v.backgroundTaskId || /^(running|pending|started)$/i.test(v.status || '')) return 'pending';
  const present = OUTCOME_FIELDS.filter(k => Object.hasOwn(v, k));
  if (present.length) {
    const kinds = present.map(k => codexParsedOutcome(v[k], depth + 1)).filter(k => k !== 'unknown');
    const combined = combineCodexOutcomes(kinds);
    if (combined !== 'unknown') return combined;
  }
  return hasBody(unwrapCodexDeep(v)) ? 'success' : 'empty';
}

function codexOutputOutcome(output) {
  return output == null ? 'unknown' : codexParsedOutcome(output);
}

function codexSessionId(output) {
  const m = JSON.stringify(output)?.match(/Process running with session ID (\d+)/);
  return m ? m[1] : null;
}

function codexTranscriptTurn(rows) {
  let start = -1, userText = '', userTs = 0;
  for (let i = rows.length - 1; i >= 0; --i) {
    const r = rows[i], p = r && r.payload;
    if (!r || r.type !== 'response_item' || !p || p.type !== 'message' || p.role !== 'user') continue;
    const text = codexMessageText(p);
    if (isSystemEchoPrompt(text) ||
      /^\s*(?:# AGENTS\.md instructions\b|<environment_context\b|<subagent_notification\b|<user_instructions\b)/i.test(text)) continue;
    start = i;
    userText = cleanPrompt(text);
    const ts = Date.parse(r.timestamp || '');
    userTs = Number.isFinite(ts) ? ts : 0;
    break;
  }
  if (start < 0) return null;
  const calls = new Map(), texts = [];
  let seq = 0;
  for (const r of rows.slice(start + 1)) {
    const p = r && r.type === 'response_item' && r.payload;
    if (!p) continue;
    if (p.type === 'message' && p.role === 'assistant') {
      ++seq;
      const text = codexMessageText(p);
      if (text) texts.push({ seq, text });
      continue;
    }
    if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      ++seq;
      const id = p.call_id || p.id;
      if (id) {
        const rawName = String(p.name || '');
        const args = codexArgs(p.arguments ?? p.input);
        const target = /^write_stdin$/i.test(rawName) && args && typeof args === 'object'
          ? args.session_id ?? args.sessionId : null;
        calls.set(id, {
          ...classify(codexToolName(rawName), args),
          background: false, result: 'unknown',
          targetSession: target == null ? null : String(target),
        });
      }
      continue;
    }
    if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      ++seq;
      const c = calls.get(p.call_id);
      if (!c) continue;
      c.seq = seq;
      c.result = codexOutputOutcome(p.output);
      if (c.result === 'pending') {
        c.background = true;
        const session = codexSessionId(p.output);
        if (session) c.sessionId = session;
      } else if (c.targetSession) {
        for (const prev of calls.values()) {
          if (prev !== c && prev.result === 'pending' && prev.sessionId === c.targetSession) {
            prev.result = c.result;
            prev.seq = seq;
          }
        }
      }
    }
  }
  return { source: 'transcript', userText, userTs, texts, calls: [...calls.values()] };
}

function transcriptTurn(rows, cwd) {
  if (rows.some(r => r && r.type === 'response_item' && r.payload && typeof r.payload === 'object')) return codexTranscriptTurn(rows);
  let start = -1, userText = '', userTs = 0;
  for (let i = rows.length-1; i >= 0; --i) {
    const row = rows[i];
    if (row.type !== 'user' || row.isMeta) continue;
    const parts = blocks(row);
    if (parts.some(b=>b.type === 'tool_result')) continue;
    const text = parts.filter(b=>b.type==='text').map(b=>b.text).join('\n');
    if (isSystemEchoPrompt(text)) continue;
    start = i;
    userText = cleanPrompt(text);
    const ts = Date.parse(row.timestamp || '');
    userTs = Number.isFinite(ts) ? ts : 0;
    break;
  }
  if (start < 0) return null;
  const calls = new Map(), texts = [];
  let seq = 0;
  for (const row of rows.slice(start+1)) {
    const note = taskNotification(row);
    if (note) {
      const matched = applyTaskNotification(note, calls, cwd);
      if (matched) {
        ++seq;
        matched.seq = seq;
      }
      continue;
    }
    if (!['assistant','user'].includes(row.type)) continue;
    for (const b of blocks(row)) {
      ++seq;
      if (row.type === 'assistant') {
        if (b.type === 'text' && b.text) texts.push({seq, text:b.text});
        if (b.type === 'tool_use' && b.id) calls.set(b.id, {...classify(b.name,b.input), background:!!b.input?.run_in_background, result:'unknown'});
      } else if (b.type === 'tool_result') {
        const c = calls.get(b.tool_use_id);
        if (!c) continue;
        c.seq = seq;
        if (c.background) {
          c.result = 'pending';
          const text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '');
          const m = text.match(/background with ID:\s*([^\s.,;]+)/i);
          if (m) c.taskId = m[1];
        } else {
          c.result = outcome(b,b.content,true);
        }
      }
    }
  }
  return {source:'transcript', userText, userTs, texts, calls:[...calls.values()]};
}

function readTurn(input) {
  let turn;
  if (input.transcript_path) {
    try { turn = transcriptTurn(readRows(input.transcript_path), input.cwd); }
    catch { console.error('[Stop] transcript 不可读，回退本轮活动记录'); }
  }
  if (!turn) {
    const files = scope(input), state = promptState(input,files);
    let calls = [];
    if (state && fs.existsSync(files.activity)) {
      try {
        calls = readRows(files.activity).filter(a=>a.turn === state.turn && a.ts >= state.ts && a.ts <= Date.now()).map(a=>({...a,seq:0}));
      } catch { console.error('[Stop] 本轮活动记录不可读'); }
    }
    turn = {source:state ? 'activity' : 'unavailable', userText:state?.prompt || '', userTs:Number(state?.ts) || 0, calls, texts:[]};
  }
  const last = String(input.last_assistant_message || '');
  if (last && last !== turn.texts.at(-1)?.text) turn.texts.push({text:last,seq:Infinity});
  const final = turn.texts.at(-1);
  turn.reply = final?.text || '';
  turn.beforeReply = turn.calls.filter(c => c.seq < final?.seq);
  return turn;
}

module.exports = { scope, promptState, classify, outcome, readTurn };

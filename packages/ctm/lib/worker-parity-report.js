'use strict';

// The per-transcript half of the
// routed-worker census, so the comparison is
// reproducible from the repo instead of an ad-hoc scratch script. This module is PURE ANALYSIS:
// it opens ONE transcript (a Codex rollout JSONL or a Claude Code transcript JSONL), streams
// it with createReadStream + readline (no sync fs on the main thread), and returns the
// methodology's counters. The DB join, corpus assembly and TSV/aggregate output of the original
// analysis are deliberately NOT ported — bin/worker-parity-report.js only reports what a caller hands it.
//
// A real edit is an apply_patch tool call, tools.apply_patch( inside a code-mode exec body, or
// Claude Edit/Write/MultiEdit. A shell edit is an exec/Bash command matching the shell-edit
// patterns; writes to scratch/temp paths are excluded. Truncation is the marker regexes.
// Narration-only: the turn's final model item has no tool call, is under 200 chars, and either
// opens with Now / Let me / Next / I'll or ends with ':'. Reasoning items are Codex `reasoning`
// response items, or Claude `thinking` blocks. Permission denials are Claude tool_result errors
// that report a denied permission (the reference denial regex, first 400 characters).
//
// Harness is detected from content, not the filename: a Codex rollout carries a `payload` object
// per record; a Claude transcript carries a `message` object.

const fs = require('node:fs');
const readline = require('node:readline');

// The methodology's regexes, verbatim.
const CODEX_TRUNC = /Warning: truncated output \(original token count: \d+\)|…\d+ (?:chars|tokens) truncated…/;
const CLAUDE_TRUNC = /<persisted-output>|Output too large/;
const NARR_START = /^\W*(?:\w+[!.,]\s+)?(now|let me|let's|next|i'll|i will|i need to|then|first)\b/i;
const PATCH_BODY = /\*\*\* Begin Patch[\s\S]*?(\*\*\* End Patch|$)/g;
const SHELL_EDIT = [
  ['apply_patch', /\bapply_patch\b/],
  ['cat>', /\bcat\s+(?:<<-?\s*['"]?\w+['"]?\s*)?>{1,2}\s*(?!\/dev\/null)[\w./~$"']/],
  ['heredoc>', /<<-?\s*['"]?\w+['"]?\s*>{1,2}\s*(?!\/dev\/null)[\w./~$"']|>{1,2}\s*(?!\/dev\/null)[\w./~$"'][^\s|;&]*\s*<</],
  ['tee', /\|\s*tee\s+(?!-a\s+\/dev\/null)(?:-a\s+)?[\w./~$"']/],
  ['sed-i', /\bsed\s+(?:-\w+\s+)*-i|\bperl\s+-p?i/],
  ['script-write', /\b(?:python3?|node)\s+(?:-\w\s+)*(?:-c|-e|-\s*<<|<<)[\s\S]*?(?:write_text\(|open\([^)]*,\s*['"][wa]\+?['"]|writeFileSync\(|fs\.writeFile|appendFileSync\()/],
];
const TMP_MARK = /\/tmp\/|\/private\/tmp|scratchpad|mktemp|TMPDIR|\/var\/folders|\/dev\/shm/;
const TOOLS_CALL_RE = /tools\.(\w+)\(/g;
const TOOLS_APPLY_PATCH_RE = /tools\.apply_patch\(/g;

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'bash']);
const CODEX_SHELL_TOOL_NAMES = new Set(['exec_command', 'shell', 'local_shell_call', 'container.exec', 'shell_command']);
// The DEN regex: the phrases Claude Code emits for a refused permission.
const DENIAL = /(requested permissions|permission to use|haven't granted|not allowed|was blocked|denied|No such tool available)/i;

// 'apply_patch' wins outright; a command whose only write target is a scratch/temp path is
// not a code edit. Mirrors the reference shell-edit classification.
function shellEditKind(cmd) {
  if (!cmd) return null;
  if (SHELL_EDIT[0][1].test(cmd)) return 'apply_patch';
  if (TMP_MARK.test(cmd)) return null;
  for (const [kind, re] of SHELL_EDIT) {
    if (re.test(cmd)) return kind;
  }
  return null;
}

// A narration-only turn end: no tool call, under 200 chars, and either opens with a planning
// word or ends with a colon.
function narrationOnly(text, hasTool) {
  if (hasTool) return false;
  const t = String(text == null ? '' : text).trim();
  if (!t || t.length >= 200) return false;
  return NARR_START.test(t) || t.endsWith(':');
}

// A genuine user turn, not a tool result, meta record,
// slash-command echo or system reminder.
function isRealPrompt(d) {
  if (!d || d.type !== 'user' || d.isMeta || d.isCompactSummary) return false;
  const c = (d.message || {}).content;
  if (typeof c === 'string') {
    const s = c.replace(/^\s+/, '');
    return !(/^(<command-|<local-command|Caveat:|<system-reminder>)/.test(s));
  }
  if (Array.isArray(c)) {
    if (c.some((b) => b && typeof b === 'object' && b.type === 'tool_result')) return false;
    return c.some((b) => b && typeof b === 'object' && b.type === 'text');
  }
  return false;
}

function asString(value) {
  if (typeof value === 'string') return value;
  return JSON.stringify(value == null ? null : value);
}

function bump(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

// Stream one JSONL transcript, yielding only records that parse to an object.
async function* readRecords(file) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue; /* expected: a partial/garbled line is skipped, exactly as the reference parser does */
      }
      if (record && typeof record === 'object') yield record;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

// Content-based harness detection: a Codex rollout has a `payload` object per record; a Claude
// transcript has a `message` object on its assistant/user/system records.
function detectHarness(record) {
  if (record.type === 'session_meta') return 'codex-cli';
  const payload = record.payload;
  if (payload && typeof payload === 'object' && typeof payload.type === 'string') return 'codex-cli';
  if (record.type === 'assistant' || record.type === 'user' || record.type === 'system') {
    if (record.message && typeof record.message === 'object') return 'claude-code';
  }
  return null;
}

// Codex analysis: turns split at task_started / task_complete / turn_aborted, tool
// calls counted per response item, code-mode `exec` bodies statically scanned for tools.X(.
async function analyzeCodex(records) {
  const calls = new Map();
  const inner = new Map();
  const shellKinds = new Map();
  let realEdits = 0;
  let shellEdits = 0;
  let outputs = 0;
  let trunc = 0;
  let reasoning = 0;
  let aborted = 0;
  let model = null;
  let provider = null;
  let source = null;
  const turns = [];
  let cur = null;

  const close = (kind, lastMsg) => {
    if (cur === null) return;
    cur.end = kind;
    if (lastMsg !== undefined && lastMsg !== null && !cur.final_text) cur.final_text = lastMsg;
    cur.out_tokens = cur.last_out;
    turns.push(cur);
    cur = null;
  };

  for await (const d of records) {
    const t = d.type;
    const p = d.payload || {};
    if (t === 'session_meta') {
      provider = p.model_provider;
      source = p.source && typeof p.source === 'object' ? 'subagent' : p.source;
    } else if (t === 'turn_context') {
      model = model || p.model;
    } else if (t === 'event_msg') {
      const et = p.type;
      if (et === 'task_started') {
        close('no_complete');
        cur = { items: [], final_text: '', last_kind: null, last_out: null };
      } else if (et === 'task_complete') {
        close('complete', p.last_agent_message);
      } else if (et === 'turn_aborted') {
        aborted += 1;
        close('aborted');
      } else if (et === 'token_count') {
        const info = p.info || {};
        const ltu = info.last_token_usage || {};
        if (cur !== null && Object.keys(ltu).length > 0) cur.last_out = ltu.output_tokens;
      }
    } else if (t === 'response_item') {
      const it = p.type;
      if (it === 'reasoning') {
        reasoning += 1;
      } else if (it === 'function_call' || it === 'custom_tool_call' || it === 'local_shell_call') {
        const name = p.name || it;
        bump(calls, name);
        if (cur !== null) cur.last_kind = 'tool';
        if (name === 'apply_patch') {
          realEdits += 1;
        } else if (name === 'exec' && it === 'custom_tool_call') {
          const inp = p.input || '';
          TOOLS_CALL_RE.lastIndex = 0;
          let m;
          while ((m = TOOLS_CALL_RE.exec(inp))) bump(inner, m[1]);
          const nAp = (inp.match(TOOLS_APPLY_PATCH_RE) || []).length;
          realEdits += nAp;
          if (inp.includes('tools.exec_command(')) {
            const k = shellEditKind(inp.replace(PATCH_BODY, ''));
            if (k) { shellEdits += 1; bump(shellKinds, k); }
          }
        } else {
          let cmd = '';
          if (it === 'local_shell_call') {
            cmd = ((p.action || {}).command || []).join(' ');
          } else {
            try {
              const a = JSON.parse(p.arguments || '{}');
              cmd = a.cmd || a.command || '';
              if (Array.isArray(cmd)) cmd = cmd.join(' ');
            } catch {
              cmd = p.arguments || p.input || ''; /* expected: a non-JSON arguments blob is treated as its raw text */
            }
          }
          if (CODEX_SHELL_TOOL_NAMES.has(name)) {
            const k = shellEditKind(cmd);
            if (k) { shellEdits += 1; bump(shellKinds, k); }
          }
        }
      } else if (it === 'function_call_output' || it === 'custom_tool_call_output' || it === 'local_shell_call_output') {
        const o = asString(p.output);
        outputs += 1;
        if (CODEX_TRUNC.test(o.slice(0, 600))) trunc += 1;
      } else if (it === 'message' && p.role === 'assistant') {
        const txt = (p.content || []).filter((b) => b && typeof b === 'object').map((b) => b.text || '').join('');
        if (cur !== null) { cur.final_text = txt; cur.last_kind = 'text'; }
      }
    }
  }
  if (cur !== null) close('eof');

  const outTurns = turns.map((tr) => {
    const hasTool = tr.last_kind === 'tool';
    return {
      end: tr.end,
      has_tool: hasTool,
      out: tr.out_tokens,
      narr: narrationOnly(tr.final_text, hasTool),
      text: (tr.final_text || '').slice(0, 120),
    };
  });
  return {
    harness: 'codex-cli',
    model: model || null,
    provider,
    source,
    tool_calls_by_name: Object.fromEntries(calls),
    inner_calls_by_name: Object.fromEntries(inner),
    real_edits: realEdits,
    shell_edits: shellEdits,
    shell_edits_by_kind: Object.fromEntries(shellKinds),
    truncations: trunc,
    outputs,
    turns: outTurns,
    narration_only_turns: outTurns.reduce((n, tr) => n + (tr.narr ? 1 : 0), 0),
    reasoning_items: reasoning,
    permission_denials: 0,
    aborted,
  };
}

// Claude analysis: assistant entries de-duplicated by message id, tool calls
// de-duplicated by tool_use id, one turn per real prompt. `models` keeps the report's model
// attribution (most-frequent wins) rather than a caller-supplied route.
async function analyzeClaude(records) {
  const calls = new Map();
  const shellKinds = new Map();
  const models = new Map();
  let realEdits = 0;
  let shellEdits = 0;
  let outputs = 0;
  let trunc = 0;
  let reasoning = 0;
  let denials = 0;
  const messages = [];
  const byId = new Map();

  for await (const d of records) {
    if (isRealPrompt(d)) { messages.push(['prompt']); continue; }
    const m = d.message;
    if (!m || typeof m !== 'object') continue;
    if (d.type === 'assistant') {
      const mid = m.id || d.uuid;
      const last = messages[messages.length - 1];
      let ent = (mid != null && byId.has(mid) && last === byId.get(mid)) ? byId.get(mid) : null;
      if (!ent) {
        ent = ['asst', mid, [], {}];
        byId.set(mid, ent);
        messages.push(ent);
      }
      if (m.model && m.model !== '<synthetic>') bump(models, m.model);
      for (const b of m.content || []) {
        if (b && typeof b === 'object') ent[2].push(b);
      }
      if (m.usage) ent[3] = m.usage;
    } else if (d.type === 'user' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && typeof b === 'object' && b.type === 'tool_result') {
          outputs += 1;
          const c = asString(b.content);
          if (CLAUDE_TRUNC.test(c.slice(0, 300))) trunc += 1;
          if (b.is_error && DENIAL.test(c.slice(0, 400))) denials += 1;
        }
      }
      messages.push(['tool_results']);
    }
  }

  const seen = new Set();
  for (const e of messages) {
    if (e[0] !== 'asst') continue;
    for (const b of e[2]) {
      const bt = b.type;
      if (bt === 'thinking' || bt === 'redacted_thinking') {
        reasoning += 1;
      } else if (bt === 'tool_use') {
        const key = b.id;
        if (seen.has(key)) continue;
        seen.add(key);
        const n = b.name;
        bump(calls, n);
        if (EDIT_TOOLS.has(n)) {
          realEdits += 1;
        } else if (SHELL_TOOLS.has(n)) {
          const k = shellEditKind((b.input || {}).command || '');
          if (k) { shellEdits += 1; bump(shellKinds, k); }
        }
      }
    }
  }

  const turns = [];
  let turn = null;
  for (const e of [...messages, ['prompt']]) {
    if (e[0] === 'prompt') {
      if (turn !== null) {
        const last = turn.last;
        if (!last) {
          turns.push({ end: 'no_reply', has_tool: false, out: null, narr: false, text: '' });
        } else {
          const hasTool = last[2].some((b) => b.type === 'tool_use');
          const txt = last[2].filter((b) => b.type === 'text').map((b) => b.text || '').join('\n');
          turns.push({
            end: 'complete',
            has_tool: hasTool,
            out: (last[3] || {}).output_tokens,
            narr: narrationOnly(txt, hasTool),
            text: txt.slice(0, 120),
          });
        }
      }
      turn = {};
    } else if (e[0] === 'asst' && turn !== null) {
      turn.last = e;
    }
  }

  let model = null;
  let best = -1;
  for (const [name, n] of models) {
    if (n > best) { best = n; model = name; }
  }
  return {
    harness: 'claude-code',
    model: model || '?',
    tool_calls_by_name: Object.fromEntries(calls),
    shell_edits_by_kind: Object.fromEntries(shellKinds),
    real_edits: realEdits,
    shell_edits: shellEdits,
    truncations: trunc,
    outputs,
    turns,
    narration_only_turns: turns.reduce((n, tr) => n + (tr.narr ? 1 : 0), 0),
    reasoning_items: reasoning,
    permission_denials: denials,
    aborted: 0,
  };
}

// Analyze one transcript file. Harness is detected from the first record that identifies itself;
// the already-consumed records are replayed into the matching analyzer so the file is read once.
// Records are pulled with next() rather than `for await … break`, because breaking a for-await
// closes the underlying iterator (running readRecords' finally, which destroys the stream) — the
// remaining records would then be unreachable.
async function analyzeTranscript(file) {
  const iterator = readRecords(file);
  const prefix = [];
  let harness = null;
  let sawAny = false;
  while (true) {
    const { value, done } = await iterator.next();
    if (done) break;
    sawAny = true;
    prefix.push(value);
    harness = detectHarness(value);
    if (harness) break;
  }
  if (!sawAny) throw Object.assign(new Error(`empty transcript: ${file}`), { code: 'EMPTY_TRANSCRIPT' });
  if (!harness) {
    // Content fallback: a record carrying a `payload` object is a Codex rollout record.
    if (prefix.some((r) => r.payload && typeof r.payload === 'object')) harness = 'codex-cli';
    else throw Object.assign(new Error(`unrecognized transcript shape: ${file}`), { code: 'UNKNOWN_HARNESS' });
  }
  const records = replay(prefix, iterator);
  try {
    return harness === 'codex-cli' ? await analyzeCodex(records) : await analyzeClaude(records);
  } finally {
    if (typeof iterator.return === 'function') await iterator.return();
  }
}

async function* replay(prefix, rest) {
  for (const record of prefix) yield record;
  for await (const record of rest) yield record;
}

module.exports = {
  analyzeTranscript,
  // Exported for callers that already hold a record stream and for the test file.
  analyzeCodexRecords: analyzeCodex,
  analyzeClaudeRecords: analyzeClaude,
  analyzeClaude,
  analyzeCodex,
  shellEditKind,
  narrationOnly,
  isRealPrompt,
  detectHarness,
};

'use strict';

// Per-turn action digest.
//
// A pure, streaming pass over one transcript file. The caller feeds it every line in byte order (the
// archiver's compress pass through compressToFrames' `onLine` hook, or a plain read stream) and takes the
// rows from finish(). It extracts tool calls in order, pairs each with its result by id, attributes each
// call to the most recent human prompt before it, and folds them into one row per turn: counts by kind,
// errors, edited paths, failed commands, the last test-like command, subagent labels. It stores actions,
// never payloads. Nothing here touches the filesystem, a database, the clock or the environment.
//
// Turn ids are the store's ids: a human prompt mints humanTurnIdForMessage(provider, sessionId, message),
// fed the same message objects the importer builds (messagesFromEntry + boundParsedMessage), so a digest row
// joins conversation_turn_index_v2. Calls before the first human prompt belong to the turn 'setup'.
//
// A streaming digest over one transcript file; the row shapes are the store's own.

const { humanTurnIdForMessage } = require('./conversation-provider-adapters');

const SETUP_TURN = 'setup';
const DIGEST_MAX_BYTES = 4096; // the table's CHECK constraint
const TARGET_CAP = 240;
const EDIT_PATH_CAP = 160;
const CMD_CAP = 120;
const AGENT_LABEL_CAP = 80;
const MAX_EDITED = 20;
const MAX_FAILED = 3;
const MAX_AGENTS = 5;
const SCAN_HEAD = 20000; // result ids / error flags are read from the head of a line
const KINDS = Object.freeze(['shell', 'read', 'edit', 'search', 'web', 'mcp', 'agent', 'other']);

const TEST_RE = /\b(npm (run )?test|node --test|pytest|cargo test|go test|jest|vitest|playwright|test-gate|run-test-suite)\b/;
const TOOL_USE_ID_RE = /"tool_use_id":"([^"]+)"/g;
const IS_ERROR_RE = /"is_error":true/;
const EXIT_TEXT_RE = /Exit code (-?\d+)/;
const CALL_ID_RE = /"call_id":"([^"]+)"/;
const EXIT_CODE_RE = /"exit_code":(-?\d+)/;

// The tool-name classifier is a leaf of its own (lib/tool-kind.js) so lib/agent-doc-writes.js can use it
// without loading this module's transcript-store edges.
const { kindOf } = require('./tool-kind');

function _parseInput(inp) {
  if (typeof inp !== 'string') return inp;
  try {
    return JSON.parse(inp);
  } catch (err) {
    if (err instanceof SyntaxError) return inp; // expected: a raw string input (a patch body, a shell line) is used as is
    throw err;
  }
}

function _oneLine(value) {
  return String(value).trim().replace(/\n/g, ' ⏎ ');
}

const TARGET_KEYS = ['file_path', 'notebook_path', 'path', 'command', 'cmd', 'url', 'query', 'pattern', 'skill', 'description', 'task_name', 'input', 'prompt'];

function targetOf(inputValue) {
  const inp = _parseInput(inputValue);
  if (typeof inp === 'string') return _oneLine(inp).slice(0, TARGET_CAP);
  if (!inp || typeof inp !== 'object' || Array.isArray(inp)) return String(inp == null ? '' : inp).slice(0, TARGET_CAP);
  for (const key of TARGET_KEYS) {
    let value = inp[key];
    if (!value) continue;
    if (Array.isArray(value)) value = value.map(String).join(' ');
    let text = _oneLine(value);
    if (key === 'pattern' && inp.path) text += `  in ${inp.path}`;
    return text.slice(0, TARGET_CAP);
  }
  return JSON.stringify(inp).slice(0, TARGET_CAP);
}

const _lines = (text) => (text === '' ? 0 : text.split('\n').length);

// apply_patch: the patch body names its files on `*** Update|Add|Delete File:` lines; +/- lines count per file.
function patchFiles(inputValue) {
  let inp = _parseInput(inputValue);
  if (inp && typeof inp === 'object' && !Array.isArray(inp)) inp = inp.input || inp.patch || inp.command || '';
  if (Array.isArray(inp)) inp = inp.map(String).join('\n');
  if (typeof inp !== 'string' || !inp.includes('*** Begin Patch')) return [];
  const files = [];
  let current = null;
  for (const line of inp.split('\n')) {
    const header = /^\*\*\* (?:Update|Add|Delete) File: (.+?)\s*$/.exec(line);
    if (header) {
      current = { path: header[1], add: 0, rem: 0 };
      files.push(current);
    } else if (current && line.startsWith('+') && !line.startsWith('+++')) current.add += 1;
    else if (current && line.startsWith('-') && !line.startsWith('---')) current.rem += 1;
  }
  return files;
}

// One edit call -> [{ path, add, rem }] (a patch may name several files).
function editsOf(name, inputValue, target) {
  const patched = patchFiles(inputValue);
  if (patched.length) return patched;
  const inp = _parseInput(inputValue);
  if (!inp || typeof inp !== 'object' || Array.isArray(inp)) return [{ path: target, add: 0, rem: 0 }];
  const file = String(inp.file_path || inp.notebook_path || inp.path || target); // the whole path, not the 240-character target
  let add = 0;
  let rem = 0;
  const parts = Array.isArray(inp.edits) ? inp.edits : [inp];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.new_string === 'string') add += _lines(part.new_string);
    if (typeof part.old_string === 'string') rem += _lines(part.old_string);
    if (typeof part.content === 'string') add += _lines(part.content);
  }
  return [{ path: file, add, rem }];
}

// Stored path: at most EDIT_PATH_CAP characters; a longer one keeps its tail (the file name) behind '…'.
const capPath = (p) => (p.length > EDIT_PATH_CAP ? `…${p.slice(p.length - (EDIT_PATH_CAP - 1))}` : p);

function _tsMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function _newTurn(turnId) {
  return {
    turnId, startedAt: 0, endedAt: 0, calls: Object.fromEntries(KINDS.map((k) => [k, 0])), total: 0, outBytes: 0,
    edited: new Map(), errors: new Set(), lastTest: null, agents: [],
  };
}

function _json(d) { return JSON.stringify(d); }
const _bytes = (text) => Buffer.byteLength(text, 'utf8');

// digest_json must stay at most DIGEST_MAX_BYTES. The caps alone can reach ~5 KB, so when the
// document is too big the less valuable parts shrink first: subagent labels, commands, then edited paths.
function fitDigest(doc) {
  const d = { ...doc, edited: doc.edited.map((e) => ({ ...e })), failed: doc.failed.map((f) => ({ ...f })), agents: [...doc.agents] };
  if (_bytes(_json(d)) <= DIGEST_MAX_BYTES) return _json(d);
  const steps = [
    () => { d.agents = d.agents.slice(0, 2).map((a) => a.slice(0, 40)); },
    () => { d.failed = d.failed.map((f) => ({ ...f, cmd: f.cmd.slice(0, 60) })); if (d.lastTest) d.lastTest = { ...d.lastTest, cmd: d.lastTest.cmd.slice(0, 60) }; },
    () => { d.agents = []; },
    () => { d.failed = d.failed.slice(0, 1).map((f) => ({ ...f, cmd: f.cmd.slice(0, 40) })); },
  ];
  for (const step of steps) {
    step();
    if (_bytes(_json(d)) <= DIGEST_MAX_BYTES) return _json(d);
  }
  while (d.edited.length > 1 && _bytes(_json(d)) > DIGEST_MAX_BYTES) d.edited.pop();
  if (_bytes(_json(d)) > DIGEST_MAX_BYTES && d.edited.length) d.edited[0].path = d.edited[0].path.slice(-60);
  return _json(d);
}

function _rowOf(turn, ctx) {
  const failed = [...turn.errors].sort((a, b) => a.seq - b.seq).slice(0, MAX_FAILED)
    .map((r) => ({ cmd: r.target.slice(0, CMD_CAP), exit: r.exit == null ? null : r.exit }));
  const doc = {
    calls: turn.calls,
    edited: [...turn.edited.entries()].map(([p, v]) => ({ path: p, n: v.n, add: v.add, rem: v.rem })),
    failed,
    lastTest: turn.lastTest ? { cmd: turn.lastTest.target.slice(0, CMD_CAP), status: turn.lastTest.status } : null,
    agents: turn.agents,
  };
  return {
    session_id: ctx.sessionId,
    turn_id: turn.turnId,
    source_path: ctx.sourcePath,
    source_size: ctx.sourceSize,
    started_at_ms: turn.startedAt,
    ended_at_ms: turn.endedAt,
    calls_total: turn.total,
    errors_total: turn.errors.size,
    output_bytes: turn.outBytes,
    digest_json: fitDigest(doc),
  };
}

function _defaultProjection() {
  // Lazy: the importer's own projection functions; the heavy module is only loaded by a pass that runs.
  const store = require('./transcript-store');
  return { messagesFromEntry: store.messagesFromEntry, boundMessage: store.boundParsedMessage };
}

/**
 * @param {{ provider: 'claude'|'codex', sessionId: string, sourcePath: string, sourceSize: number,
 *   messagesFromEntry?: Function, boundMessage?: Function }} opts  the last two are test seams; by default the importer's.
 * @returns {{ onLine(line: Buffer, byteStart: number): void, finish(): object[] }}
 */
function createDigestPass(opts = {}) {
  const provider = String(opts.provider || '');
  if (provider !== 'claude' && provider !== 'codex') return { onLine() {}, finish: () => [] }; // Memda and others: no digest
  const sessionId = String(opts.sessionId || '').trim();
  if (!sessionId) throw new TypeError('createDigestPass: sessionId is required');
  const ctx = { sessionId, sourcePath: String(opts.sourcePath || ''), sourceSize: Number(opts.sourceSize) || 0 };
  const projection = opts.messagesFromEntry && opts.boundMessage ? null : _defaultProjection();
  const messagesFromEntry = opts.messagesFromEntry || projection.messagesFromEntry;
  const boundMessage = opts.boundMessage || projection.boundMessage;
  const state = {
    sourceFile: ctx.sourcePath, sourceKind: '', omitToolRows: true,
  };

  const turns = new Map();
  const pending = new Map(); // call id -> call record
  let current = _newTurn(SETUP_TURN);
  turns.set(SETUP_TURN, current);
  let seq = 0;

  const enterTurn = (turnId) => {
    if (!turns.has(turnId)) turns.set(turnId, _newTurn(turnId));
    current = turns.get(turnId);
  };

  const noteTime = (turn, ts) => {
    if (!ts) return;
    if (!turn.startedAt || ts < turn.startedAt) turn.startedAt = ts;
    if (ts > turn.endedAt) turn.endedAt = ts;
  };

  const addCall = (id, name, input, timestamp) => {
    const kind = kindOf(name);
    const target = targetOf(input);
    const rec = { turn: current, kind, target, status: 'pending', exit: null, seq: seq += 1, outBytes: 0 };
    current.calls[kind] += 1;
    current.total += 1;
    noteTime(current, _tsMs(timestamp));
    if (kind === 'edit') {
      for (const e of editsOf(name, input, target)) {
        const key = capPath(e.path);
        let entry = current.edited.get(key);
        if (!entry && current.edited.size < MAX_EDITED) { entry = { n: 0, add: 0, rem: 0 }; current.edited.set(key, entry); }
        if (entry) { entry.n += 1; entry.add += e.add; entry.rem += e.rem; }
      }
    }
    if (kind === 'agent' && current.agents.length < MAX_AGENTS) current.agents.push(target.slice(0, AGENT_LABEL_CAP));
    if (kind === 'shell' && TEST_RE.test(target)) current.lastTest = rec;
    pending.set(String(id), rec);
  };

  const setStatus = (rec, status) => {
    rec.status = status;
    if (status === 'error') rec.turn.errors.add(rec);
    else rec.turn.errors.delete(rec);
  };

  // A result whose call is unknown is counted under `other` with no target.
  const unknownResult = (bytes, failed) => {
    current.calls.other += 1;
    current.total += 1;
    current.outBytes += bytes;
    if (failed) current.errors.add({ seq: seq += 1, target: '', exit: null });
  };

  const claudeResult = (line) => {
    const head = line.subarray(0, SCAN_HEAD).toString('latin1');
    const failed = IS_ERROR_RE.test(head);
    const exit = failed ? EXIT_TEXT_RE.exec(head) : null;
    for (const m of head.matchAll(TOOL_USE_ID_RE)) {
      const rec = pending.get(m[1]);
      if (!rec) { unknownResult(line.length + 1, failed); continue; }
      if (rec.status !== 'pending') continue;
      rec.outBytes = line.length + 1;
      rec.turn.outBytes += rec.outBytes;
      if (exit) rec.exit = Number(exit[1]);
      setStatus(rec, failed ? 'error' : 'ok');
    }
  };

  const claudeLine = (line, byteStart) => {
    const head = line.subarray(0, 4000);
    if (head.includes('"tool_result"') || head.includes('"tool_use_id"')) { claudeResult(line); return; }
    const isAssistant = line.includes('"type":"assistant"');
    if (isAssistant && line.includes('"tool_use"')) {
      const o = _parseLine(line);
      const blocks = o && o.message && Array.isArray(o.message.content) ? o.message.content : [];
      for (const b of blocks) {
        if (b && b.type === 'tool_use') addCall(b.id || `claude-${byteStart}`, b.name || '', b.input, o.timestamp);
      }
      return;
    }
    if (!isAssistant && line.includes('"type":"user"')) humanLine(line, byteStart);
  };

  function humanLine(line, byteStart) {
    const entry = _parseLine(line);
    if (!entry) return;
    const lineInfo = { byteStart, byteEnd: byteStart + line.length + 1 };
    for (const message of messagesFromEntry(entry, provider, state)) {
      if (!message || !message.text) continue;
      const turnId = humanTurnIdForMessage(provider, sessionId, boundMessage(message, ctx.sourcePath, lineInfo));
      if (turnId) enterTurn(turnId);
    }
  }

  const codexLine = (line, byteStart) => {
    const head = line.subarray(0, 400).toString('latin1');
    if (head.includes('"type":"compacted"') || head.includes('"type":"world_state"')) return;
    if (head.slice(0, 200).includes('"type":"response_item"')) {
      if (head.includes('_call_output"')) {
        const m = CALL_ID_RE.exec(line.subarray(0, 3000).toString('latin1'));
        const rec = m && pending.get(m[1]);
        if (!m) return;
        if (!rec) { unknownResult(line.length + 1, false); return; }
        rec.outBytes = line.length + 1;
        rec.turn.outBytes += rec.outBytes;
        if (rec.status === 'pending') setStatus(rec, 'ok');
        return;
      }
      if (/_call"|"type":"function_call"|"type":"custom_tool_call"/.test(head)) {
        const o = _parseLine(line);
        const p = (o && o.payload) || {};
        let name = p.name || String(p.type || '').replace(/^local_shell_call$/, 'local_shell');
        if (/^mcp__/.test(String(p.namespace || ''))) name = `${p.namespace}${name}`;
        const input = 'arguments' in p ? p.arguments : 'input' in p ? p.input : p.action;
        addCall(p.call_id || p.id || `codex-${byteStart}`, name, input === undefined ? '' : input, o && o.timestamp);
        return;
      }
      if (head.includes('"role":"user"')) humanLine(line, byteStart);
      return;
    }
    if (head.slice(0, 200).includes('"type":"event_msg"')) {
      if (head.includes('exec_command_end') || head.includes('patch_apply_end') || head.includes('mcp_tool_call_end')) {
        const text = line.subarray(0, 6000).toString('latin1');
        const m = CALL_ID_RE.exec(text);
        const rec = m && pending.get(m[1]);
        if (!rec) return;
        const code = EXIT_CODE_RE.exec(line.toString('latin1'));
        if (code) { rec.exit = Number(code[1]); setStatus(rec, rec.exit === 0 ? 'ok' : 'error'); }
        if (text.includes('"success":false')) setStatus(rec, 'error');
        return;
      }
      if (head.includes('"user_message"')) humanLine(line, byteStart);
    }
  };

  return {
    onLine(line, byteStart) {
      if (!line.length) return;
      if (provider === 'claude') claudeLine(line, byteStart);
      else codexLine(line, byteStart);
    },
    finish() {
      const rows = [];
      for (const turn of turns.values()) if (turn.total > 0) rows.push(_rowOf(turn, ctx));
      // A file with no tool calls still leaves one (zero-call) row, so "digested at this size" is recorded.
      if (!rows.length) rows.push(_rowOf(turns.get(SETUP_TURN), ctx));
      return rows;
    },
  };
}

function _parseLine(line) {
  try {
    return JSON.parse(line.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return null; // expected: a torn or oversized line carries no digestible record
    throw err;
  }
}

// The store owner id the importer keys a unit under: the CTM session, else the provider's own id.
const digestSessionId = (unit) => String((unit && (unit.ctmSessionId || unit.unitId)) || '').trim();

/** A pass for one archive member, or null when the member is not a main / .bak transcript of a digested provider. */
function digestPassForMember(unit, member, size) {
  if (!unit || (unit.provider !== 'claude' && unit.provider !== 'codex')) return null;
  if (member.memberKind !== 'main' && member.memberKind !== 'bak') return null;
  const sessionId = digestSessionId(unit);
  if (!sessionId) return null;
  return createDigestPass({ provider: unit.provider, sessionId, sourcePath: member.sourcePath, sourceSize: size });
}

module.exports = {
  createDigestPass, digestPassForMember, digestSessionId, fitDigest, kindOf, targetOf, SETUP_TURN, DIGEST_MAX_BYTES, KINDS,
};

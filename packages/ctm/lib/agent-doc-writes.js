'use strict';

// the agent-document-write pass.
//
// An agent can copy a promotion packet an EARLIER agent wrote into an external document
// and read its register back as the owner's own voice. A document register
// closes that hole: a paragraph of the owner's own document is voice evidence
// only when it does not overlap text an agent produced. The corpus that rule names is "CTM assistant
// finals PLUS agent tool-call payloads that wrote Docs" — and tool-call payloads exist only in the
// provider transcript files, which only CTM may read (scripts/check-single-transcript-ingestor.js).
//
// So this is a SECOND pure pass beside lib/session-action-digest.js, fed the SAME lines in the SAME
// read (the archiver's compress pass, or the idle-file read in lib/transcript-digest-runner.js): the
// digest keeps storing actions and never payloads, and this pass keeps the payloads — the document
// text an agent wrote — which is exactly what rule needs. Nothing here touches the filesystem, a
// database, the clock or the environment.
//
// A call is a doc write when it is a shell call whose command drives Docs/Drive through the `gws`
// CLI or the REST endpoints, or an MCP call whose tool name reads as a Docs/Drive mutation. The
// payload is the text the call would put INTO the document: every `"text"` value of its JSON
// argument, every heredoc body, and (for `gws drive files create --upload <path>`) the content of
// the Write that produced that file earlier in the same transcript. These are tool-shape
// (provenance) tests, never style rules.

const { kindOf } = require('./tool-kind');

// The scan row's version. Bump it whenever the extraction rules below change: lib/transcript-manifest-store
// #docWriteScanSizes only reports scans recorded at the CURRENT version, so a bump makes every source a
// candidate again and the whole history is re-scanned once.
// v2: two rule changes — a write whose
// command is an argv LIST (`'gws','docs','documents','batchUpdate'`) is now recognized (the raw and the
// normalized command are both tested), and the pass now also records doc SNAPSHOTS (the tool_result text of
// every call that names a doc id, from the write and from a later read-back). Both are extraction rules, so
// version 2 re-scans the whole history exactly once to backfill the snapshots.
const DOC_WRITE_PASS_VERSION = 2;

const MIN_PAYLOAD = 200; // shorter payloads are prose fragments, not a document
const SNAPSHOT_MIN_CHARS = 200; // a tool_result shorter than this is an ack/error line, not a document body
const MAX_PAYLOAD = 200000; // the table's CHECK constraint
const MCP_MIN_STRING = 80; // an MCP argument shorter than this is an id/flag, not document text
// Per-source bound on kept payload text: a transcript that wrote thousands of Docs keeps its first 20 MB of
// payloads (newest-first order does not exist inside one file), so one pathological file cannot exhaust the worker.
const MAX_SOURCE_PAYLOAD_CHARS = 20 * 1000 * 1000;

// Shell: the `gws` CLI's Docs/Drive writers, or a direct Docs/Drive REST call.
const DOC_WRITE_CMD_RE = /\bgws\b[^\n]*\b(?:docs\s+documents\s+(?:create|batchUpdate)|drive\s+files\s+(?:create|update))\b|docs\.googleapis\.com\/v1\/documents|googleapis\.com\/upload\/drive/;
// MCP: a Docs/Drive tool (`docs?`/`drive` anywhere in the name, so both `insert_text` on the
// `google_docs` server and a bare `google_drive_update` match) that MUTATES.
const MCP_DOC_RE = /(?:docs?|drive)/i;
const MCP_ACTION_RE = /(?:create|update|insert|write|append|replace|batch)/i;
// The document identity inside the call input (a `gws --params` JSON, a REST body, an MCP argument).
const DOC_ID_RE = /(?:documentId|fileId|document_id|file_id)["'=:\s]+([A-Za-z0-9_-]{25,})|\/document\/d\/([A-Za-z0-9_-]{25,})|\/v1\/documents\/([A-Za-z0-9_-]{25,})/;
// the id a call carries when no `documentId` field exists — `DOC='<id>'` (the argv list may name the
// variable rather than the id), then, only inside something that is
// about Docs at all, the first bare quoted 40-50 character token.
const DOC_VAR_RE = /\b\w*(?:DOC|doc)\w*\s*=\s*['"]([A-Za-z0-9_-]{25,})['"]/;
const DOCS_HINT_RE = /docs\.google|documents|\bdocs\b/;
const QUOTED_DOC_ID_RE = /['"]([A-Za-z0-9_-]{40,50})['"]/;
// a Docs/Drive MUTATION verb, tested on the NORMALIZED input (see _normalizeCommand). A call that
// names a doc but matches no verb here is a read snapshot.
const DOC_WRITE_VERB_RE = /\b(?:batchUpdate|insertText|replaceAllText|documents\s+create|documents\.create|files\s+create|files\s+update)\b/;
// Fallback for a JSON argument the shell quoting broke: pull the raw `"text"` strings out.
const TEXT_IN_JSON_RE = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const UPLOAD_RE = /(?:^|\s)--upload[=\s]+(?:"([^"]*)"|'([^']*)'|(\S+))/;
const JSON_ARG_RE = /(?:^|\s)(?:--json|--params|-d)[=\s]+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/g;
const HEREDOC_OPEN_RE = /<<-?\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))/g;

function _parseInput(inp) {
  if (typeof inp !== 'string') return inp;
  try {
    return JSON.parse(inp);
  } catch (err) {
    if (err instanceof SyntaxError) return inp; // expected: a raw shell line / patch body is used as is
    throw err;
  }
}

function _parseLine(line) {
  try {
    return JSON.parse(line.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) return null; // expected: a torn or oversized line carries no call
    throw err;
  }
}

function _tsMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

// The shell line a call would run: a string input as is, an object's command/cmd (an argv array joined by
// spaces, as `local_shell` records it).
function _shellCommand(inputValue) {
  const inp = _parseInput(inputValue);
  if (typeof inp === 'string') return inp;
  if (Array.isArray(inp)) return inp.map(String).join(' ');
  if (!inp || typeof inp !== 'object') return '';
  const parts = [];
  for (const key of ['command', 'cmd']) {
    const value = inp[key];
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) parts.push(value.map(String).join(' '));
  }
  return parts.join('\n');
}

// Every string value of a `text` key anywhere in a parsed JSON argument (batchUpdate's
// requests[].insertText.text, a files.create body,...).
function _jsonTextValues(value, out) {
  if (Array.isArray(value)) {
    for (const item of value) _jsonTextValues(item, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'text' && typeof item === 'string') out.push(item);
    else _jsonTextValues(item, out);
  }
}

// A raw JSON string body -> its unescaped value; an unparseable escape sequence keeps the raw text.
function _unescapeJsonString(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch (err) {
    if (err instanceof SyntaxError) return raw; // expected: a shell-truncated argument keeps its literal text
    throw err;
  }
}

function _regexTextValues(text, out) {
  TEXT_IN_JSON_RE.lastIndex = 0;
  for (const m of text.matchAll(TEXT_IN_JSON_RE)) out.push(_unescapeJsonString(m[1]));
}

// The `--json` / `--params` / `-d` arguments of a command: parsed when they parse, mined by regex otherwise.
function _jsonArgTexts(command, out) {
  JSON_ARG_RE.lastIndex = 0;
  for (const m of command.matchAll(JSON_ARG_RE)) {
    const raw = m[1] !== undefined ? _unescapeJsonString(m[1]) : (m[2] !== undefined ? m[2] : m[3]);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      _regexTextValues(raw, out); // expected: shell quoting broke the JSON — the raw "text" strings still carry the document
      continue;
    }
    _jsonTextValues(parsed, out);
  }
}

// Every heredoc body in a command (`<<EOF`... a line equal to `EOF`).
function _heredocBodies(command) {
  const bodies = [];
  HEREDOC_OPEN_RE.lastIndex = 0;
  let match;
  while ((match = HEREDOC_OPEN_RE.exec(command))) {
    const delim = match[1] || match[2] || match[3];
    const nl = command.indexOf('\n', HEREDOC_OPEN_RE.lastIndex);
    if (nl < 0) break;
    const lines = command.slice(nl + 1).split('\n');
    const body = [];
    let closed = false;
    for (const line of lines) {
      if (line.trim() === delim) { closed = true; break; }
      body.push(line);
    }
    if (closed && body.length) bodies.push(body.join('\n'));
    HEREDOC_OPEN_RE.lastIndex = nl;
  }
  return bodies;
}

const _unquote = (value) => String(value || '').replace(/^["']|["']$/g, '');

// The path a `--upload <path>` names, or '' when the command has none.
function _uploadPath(command) {
  const m = UPLOAD_RE.exec(command);
  if (!m) return '';
  return _unquote(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
}

// The tool name after its `mcp__<server>__` prefix (`mcp__google_docs__insert_text` -> `insert_text`).
function _strippedToolName(name) {
  return String(name || '').replace(/^mcp__/, '').replace(/^.*?__/, '');
}

function _join(parts) {
  const seen = new Set();
  const kept = [];
  for (const part of parts) {
    const text = String(part == null ? '' : part);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    kept.push(text);
  }
  return kept.join('\n\n');
}

function _docId(inputText) {
  const text = String(inputText || '');
  const m = DOC_ID_RE.exec(text);
  if (m) return m[1] || m[2] || m[3] || null;
  const v = DOC_VAR_RE.exec(text); // `DOC='<id>'` — the id a variable holds, not a `documentId` field
  if (v) return v[1];
  if (!DOCS_HINT_RE.test(text)) return null; // a bare long token is only an id inside a Docs-shaped call
  const quoted = QUOTED_DOC_ID_RE.exec(text);
  return quoted ? quoted[1] : null;
}

// a command recorded as an argv list (`["gws","docs",...]`, or a wrapper call naming the same argv)
// loses the whitespace DOC_WRITE_CMD_RE expects. Collapsing every run of quotes/commas to one space turns both
// back into `gws docs documents batchUpdate`; the RAW command is still tested beside it, so nothing that
// matched before stops matching.
function _normalizeCommand(command) {
  return String(command || '').replace(/['",]+/g, ' ');
}

// The text a tool_result carries: a plain string, or the join of its `{ type: 'text' }` items.
function _resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n');
}

// A Codex `*_call_output` payload's text: the string itself, or the `output` / `text` / `content` it wraps.
function _callOutputText(output) {
  if (typeof output === 'string') return output;
  if (!output || typeof output !== 'object') return '';
  if (typeof output.output === 'string') return output.output;
  if (typeof output.text === 'string') return output.text;
  if (typeof output.content === 'string') return output.content;
  return _resultText(output.content);
}

/**
 * @param {{ provider: 'claude'|'codex'|string, sessionId: string, sourcePath: string, sourceSize: number }} opts
 * @returns {{ onLine(line: Buffer, byteStart: number): void, finish(): object[], snapshots(): object[] }}
 */
function createDocWritePass(opts = {}) {
  const provider = String(opts.provider || '');
  if (provider !== 'claude' && provider !== 'codex') {
    return { onLine() {}, finish: () => [], snapshots: () => [] }; // Memda and others: no doc-write rows
  }
  const sessionId = String(opts.sessionId || '').trim();
  if (!sessionId) throw new TypeError('createDocWritePass: sessionId is required');
  const sourceSize = Number(opts.sourceSize) || 0;

  const writes = new Map(); // file_path -> content of the latest Write-kind call (last write wins)
  const rows = [];
  // callKey -> { docId, kind } for every shell / MCP call whose input names a doc id. The call's
  // tool_result (a `tool_result` block, a `*_call_output` payload) becomes a snapshot row.
  const tracked = new Map();
  const snapshots = [];
  let keptChars = 0;

  const noteRow = (callKey, toolKind, inputText, payload, timestamp) => {
    const text = payload.length > MAX_PAYLOAD ? payload.slice(0, MAX_PAYLOAD) : payload;
    if (text.length < MIN_PAYLOAD) return false;
    if (keptChars + text.length > MAX_SOURCE_PAYLOAD_CHARS) return false;
    keptChars += text.length;
    rows.push({
      session_id: sessionId,
      call_key: String(callKey || ''),
      provider,
      tool_kind: toolKind,
      doc_id: _docId(inputText),
      text,
      source_size: sourceSize,
      created_at_ms: _tsMs(timestamp),
    });
    return true;
  };

  // The same per-source budget as the payload rows, shared across both kinds of row (keptChars).
  const noteSnapshot = (callKey, track, text, timestamp) => {
    const raw = String(text || '');
    if (raw.length < SNAPSHOT_MIN_CHARS) return; // a result shorter than a document body is not a snapshot
    const bounded = raw.length > MAX_PAYLOAD ? raw.slice(0, MAX_PAYLOAD) : raw;
    if (keptChars + bounded.length > MAX_SOURCE_PAYLOAD_CHARS) return;
    keptChars += bounded.length;
    snapshots.push({
      session_id: sessionId,
      call_key: String(callKey || ''),
      provider,
      doc_id: track.docId,
      kind: track.kind,
      text: bounded,
      source_size: sourceSize,
      at_ms: _tsMs(timestamp),
    });
  };

  // Every call that names a doc is tracked, whether or not it also produced a payload row: a write and the
  // later read-back of the same doc are the two halves an edit pair is built from. `writes` is the pass's own
  // "this call mutates a Doc" verdict (a shell command DOC_WRITE_CMD_RE matched — the call a payload row was
  // recorded for — or a mutating MCP Docs tool, whose payload may still be under the row floor).
  const trackCall = (callKey, normalizedInput, docId, writes) => {
    if (!docId) return;
    const kind = writes || DOC_WRITE_VERB_RE.test(normalizedInput) ? 'write' : 'read';
    tracked.set(callKey, { docId, kind });
  };

  const addCall = (id, name, inputValue, byteStart, timestamp) => {
    const kind = kindOf(name);
    const input = _parseInput(inputValue);
    // The Write registry every `--upload <path>` looks into (a Claude `Write`, a Codex `apply_patch`
    // names its files inside the patch body, so only a plain file_path/content pair is tracked).
    if (kind === 'edit' && input && typeof input === 'object' && !Array.isArray(input)
      && typeof input.file_path === 'string' && typeof input.content === 'string') {
      writes.set(input.file_path, input.content);
    }
    const callKey = id || `L${byteStart}`;
    if (kind === 'shell') {
      const command = _shellCommand(input);
      if (!command) return;
      const normalized = _normalizeCommand(command);
      const docId = _docId(command) || _docId(normalized);
      if (!DOC_WRITE_CMD_RE.test(command) && !DOC_WRITE_CMD_RE.test(normalized)) {
        trackCall(callKey, normalized, docId, false); // a read-back: no payload row, still a snapshot source
        return;
      }
      const texts = [];
      _jsonArgTexts(command, texts);
      _regexTextValues(command, texts); // a `"text"` key outside a --json/--params/-d argument still counts
      const upload = _uploadPath(command);
      const payload = _join([...texts, ..._heredocBodies(command), upload ? (writes.get(upload) || '') : '']);
      noteRow(callKey, 'shell', command, payload, timestamp);
      trackCall(callKey, normalized, docId, true);
      return;
    }
    if (kind !== 'mcp') return;
    const toolName = String(name || '');
    const args = JSON.stringify(input == null ? '' : input);
    const normalized = _normalizeCommand(args);
    const mcpDocId = _docId(args) || _docId(normalized);
    // "the tool name (after the mcp__<server>__ prefix, or the whole name)": `google_docs__insert_text`
    // names its server, so the whole name carries the `docs` half while the stripped one carries `insert`.
    const names = [toolName, _strippedToolName(toolName)];
    const isDoc = names.some((n) => MCP_DOC_RE.test(n));
    const mutates = names.some((n) => MCP_ACTION_RE.test(n));
    if (!isDoc || !mutates) {
      trackCall(callKey, normalized, mcpDocId, false); // a Docs read tool: a snapshot source, never a write
      return;
    }
    const strings = [];
    const collect = (value) => {
      if (typeof value === 'string') {
        if (value.length >= MCP_MIN_STRING) strings.push(value);
        return;
      }
      if (Array.isArray(value)) { for (const item of value) collect(item); return; }
      if (value && typeof value === 'object') { for (const item of Object.values(value)) collect(item); }
    };
    collect(input);
    noteRow(callKey, 'mcp', args, _join(strings), timestamp);
    trackCall(callKey, normalized, mcpDocId, true);
  };

  const claudeResults = (line) => {
    const o = _parseLine(line);
    const blocks = o && o.message && Array.isArray(o.message.content) ? o.message.content : [];
    for (const b of blocks) {
      if (!b || b.type !== 'tool_result') continue;
      const callKey = String(b.tool_use_id || '');
      const track = tracked.get(callKey);
      if (!track) continue;
      noteSnapshot(callKey, track, _resultText(b.content), o.timestamp);
    }
  };

  const claudeLine = (line, byteStart) => {
    const head = line.subarray(0, 4000);
    // a result line IS a snapshot when its call was tracked (the old "a result carries no call" skip).
    if (head.includes('"tool_result"') || head.includes('"tool_use_id"')) { claudeResults(line); return; }
    if (!line.includes('"type":"assistant"') || !line.includes('"tool_use"')) return;
    const o = _parseLine(line);
    const blocks = o && o.message && Array.isArray(o.message.content) ? o.message.content : [];
    for (const b of blocks) {
      if (b && b.type === 'tool_use') addCall(b.id || '', b.name || '', b.input, byteStart, o.timestamp);
    }
  };

  const codexResults = (line) => {
    const o = _parseLine(line);
    const p = (o && o.payload) || {};
    const callKey = String(p.call_id || p.id || '');
    const track = tracked.get(callKey);
    if (!track) return;
    noteSnapshot(callKey, track, _callOutputText(p.output), o && o.timestamp);
  };

  const codexLine = (line, byteStart) => {
    const head = line.subarray(0, 400).toString('latin1');
    if (head.includes('"type":"compacted"') || head.includes('"type":"world_state"')) return;
    if (!head.slice(0, 200).includes('"type":"response_item"')) return;
    if (head.includes('_call_output"')) { codexResults(line); return; } // the result IS the snapshot
    if (!/_call"|"type":"function_call"|"type":"custom_tool_call"/.test(head)) return;
    const o = _parseLine(line);
    const p = (o && o.payload) || {};
    let name = p.name || String(p.type || '').replace(/^local_shell_call$/, 'local_shell');
    if (/^mcp__/.test(String(p.namespace || ''))) name = `${p.namespace}${name}`;
    const input = 'arguments' in p ? p.arguments : 'input' in p ? p.input : p.action;
    addCall(p.call_id || p.id || '', name, input === undefined ? '' : input, byteStart, o && o.timestamp);
  };

  return {
    onLine(line, byteStart) {
      if (!line.length) return;
      if (provider === 'claude') claudeLine(line, byteStart);
      else codexLine(line, byteStart);
    },
    finish() {
      return rows.slice();
    },
    snapshots() {
      return snapshots.slice();
    },
  };
}

/** A pass for one archive member, or null when the member is not a main /.bak transcript of a digested provider. */
function docWritePassForMember(unit, member, size) {
  if (!unit || (unit.provider !== 'claude' && unit.provider !== 'codex')) return null;
  if (member.memberKind !== 'main' && member.memberKind !== 'bak') return null;
  const sessionId = String((unit && (unit.ctmSessionId || unit.unitId)) || '').trim();
  if (!sessionId) return null;
  return createDocWritePass({ provider: unit.provider, sessionId, sourcePath: member.sourcePath, sourceSize: size });
}

// ── the three
// readers the publish gate (packages/shared/owner-sinks.js) needs, exported HERE so there is exactly ONE gws
// matcher in the tree. They are the same rules `addCall` above runs — the raw command and its
// argv-normalized form (`_normalizeCommand`), the same `"text"` / `--json` / `--params` / heredoc
// extraction — lifted into named functions instead of a second parser living in packages/shared.

/** The gws Gmail writers the gate treats as an email publish: `messages send` / `drafts create`. */
const GMAIL_SEND_CMD_RE = /\bgws\b[^\n]*\bgmail\s+users\s+(?:messages\s+send|drafts\s+create)\b/;

/** The shell command a tool_input describes (string as is; command/cmd/argv joined), or ''. */
function shellCommandOf(inputValue) {
  return _shellCommand(inputValue);
}

/** The argv-normalized spelling of a command (quotes/commas collapsed) — the form an argv list keeps. */
function normalizeCommandForDocs(command) {
  return _normalizeCommand(command);
}

/** True when the command drives a Google Docs/Drive WRITE (batchUpdate/create/update), by the same
 * rule `addCall` applies: the RAW command or its argv-normalized form.
 */
function isDocWriteCommand(command) {
  const raw = String(command || '');
  if (!raw) return false;
  return DOC_WRITE_CMD_RE.test(raw) || DOC_WRITE_CMD_RE.test(_normalizeCommand(raw));
}

/** True when the command sends mail through gws (`gws gmail users messages send` / `drafts create`). */
function isGmailSendCommand(command) {
  const raw = String(command || '');
  if (!raw) return false;
  return GMAIL_SEND_CMD_RE.test(raw) || GMAIL_SEND_CMD_RE.test(_normalizeCommand(raw));
}

/**
 * The document text a command would publish: every `"text"` value of its JSON arguments, every
 * heredoc body. The same sources `addCall`'s payload join uses (`--upload <path>` file content is
 * NOT included — that needs the transcript's Write registry, which a hook does not have).
 * @returns {string[]}
 */
function docWriteTexts(command) {
  const text = String(command || '');
  if (!text) return [];
  const out = [];
  _jsonArgTexts(text, out);
  _regexTextValues(text, out); // a `"text"` key outside a --json/--params/-d argument still counts
  out.push(..._heredocBodies(text));
  return out.filter((value) => typeof value === 'string' && value.length > 0);
}

module.exports = {
  createDocWritePass,
  docWritePassForMember,
  DOC_WRITE_PASS_VERSION,
  MIN_PAYLOAD,
  MAX_PAYLOAD,
  MAX_SOURCE_PAYLOAD_CHARS,
  MCP_MIN_STRING,
  DOC_WRITE_CMD_RE,
  // the named readers the publish gate reuses (never a second gws parser).
  GMAIL_SEND_CMD_RE,
  shellCommandOf,
  normalizeCommandForDocs,
  isDocWriteCommand,
  isGmailSendCommand,
  docWriteTexts,
};

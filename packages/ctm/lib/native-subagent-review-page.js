'use strict';

// Reader.
//
// readNativeSubagentReviewPage reads ONE bounded page of a single native child's conversation
// transcript. Its input is a CLOSED, server-internal target object (never a client path): the
// runtime already resolved authority, so this module opens nothing it was not handed. It is
// read-only: no provider fs open outside the injected `fileOps`, no db init, no PTY, no mutation.
//
// Invariants enforced here (each has a regression in native-subagent-tree.test.js):
//   * ONE bounded body read (<= BODY_READ_CAP), plus stat/edge fences bounded to <= 1024 bytes total;
//   * descriptors are always closed in a finally; the default fileOps is a request-scoped bounded
//     createTranscriptFileOps({db, ...DEFAULT_BUDGET});
//   * only COMPLETE JSONL records are decoded, and the reader NEVER publishes raw provider text: a
//     record that is not a conversation row (bookkeeping the parser emits nothing for, an
//     unrecoverable/truncated original, or a record larger than the publishable budget) is skipped
//     and COUNTED in coverage.skippedRecords/malformedRecords;
//   * a signed, scope-bound cursor (native-review-v1 HMAC-SHA256) carries byte offset + emission
//     index + a skip-mode flag (raw:true = "the cursor sits inside a record that is not published;
//     consume to its newline"); identity, pinned EOF and edge hashes are verified BEFORE and
//     AFTER the body, and the LOGICAL PATH is re-opened after the body, so a same-size replacement is
//     detected rather than trusted;
//   * cooperative shouldCancel/deadline are checked before every read/parse/stat/open.

const crypto = require('node:crypto');
const transcriptSource = require('./transcript-source');
const { _parseJsonlIntoMessages } = require('./jsonl-conversation-parser');
const { parseCodexJsonlIntoMessages } = require('./session-history');

const CURSOR_VERSION = 'native-review-v1';
const MAX_WIRE_BYTES = 768 * 1024;
const MAX_ITEMS = 100;
const BODY_READ_CAP = 128 * 1024;
const PROBE_BYTES = 128; // prefix/tail fence size; 2 probes => 256 fence bytes per verification
const FENCE_BUDGET_BYTES = 1024;
// A record whose own bytes exceed this budget is never decoded and never published: it is one counted
// skip. 96 KiB is chosen for the OLD raw budget (worst-case JSON escaping is 6 bytes/byte, so 576 KiB
// sat inside MAX_WIRE_BYTES); as a skip threshold it only has to be generous enough that a real
// conversation row is never mistaken for bookkeeping.
const SAFE_RECORD_TEXT_BYTES = 96 * 1024;
// A single NORMALIZED item whose text is larger than this cannot be published as one semantic row
// inside MAX_WIRE_BYTES, so the record it came from is skipped and counted instead.
const SAFE_ITEM_TEXT_BYTES = 96 * 1024;
const SCALAR_TEXT_CAP = 8192;
const MAX_DEPTH = 8;
const ID_MAX = 256;
const LABEL_MAX = 512;
const PATH_MAX = 4096;
const CURSOR_MAX = 4096;
const SECRET_MIN_BYTES = 32;
const PROVIDERS = new Set(['claude', 'codex']);

// The default bounded fileOps: request-scoped ledger + descriptor ownership. `db` is threaded through
// so an archived (virtual) source can be admitted under the same request budget.
const DEFAULT_BUDGET = Object.freeze({
  maxDecodeFrameBytes: 4 * 1024 * 1024,
  maxDecodedBytesTotal: 4 * 1024 * 1024,
  maxCompressedBytesTotal: 4 * 1024 * 1024,
  allowUnknownFrameSize: false,
});

// Benign render fields only — the exact whitelist. Anything else a parser attached is dropped,
// so a future parser field cannot leak private source text or an unbounded blob into the wire.
const METADATA_KEEP = new Set([
  'v', 'kind', 'tool', 'callId', 'argsPreview', 'command', 'query', 'isError', 'exitCode',
  'durationMs', 'encrypted', 'provider', 'sourceKind', 'promptKind', 'provenance', 'originalRole',
  'subagent', 'type', 'label', 'usage', 'truncated', 'originalBytes',
  'roleLabel', 'agentLabel', 'provenanceReason', 'provenanceFrom',
]);
// Metadata names the sanitizer cannot render but which may carry ORIGINAL content: if present, the
// record is skipped and counted rather than published with the field silently dropped.
const METADATA_ORIGINAL_CONTENT = new Set([
  'structuredPatch', 'files', 'filePath', 'providerError', 'raw', 'partType', 'type', 'code',
]);
const SUBAGENT_KEEP = ['id', 'agentType', 'description', 'parentToolUseId', 'slug'];
const USAGE_NUMERIC = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

const _codeError = (code, message) => Object.assign(new Error(message), { code });

// ---------------------------------------------------------------------------------------------
// Input validation. Every field is bounded and every structural mismatch is refused BEFORE any I/O.

function _str(value, max, name) {
  if (typeof value !== 'string') throw _codeError('review_unavailable', `${name} must be a string`);
  if (value.length > max) throw _codeError('review_unavailable', `${name} exceeds ${max} characters`);
  return value;
}

function _validateTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw _codeError('review_unavailable', 'target must be an object');
  }
  const provider = _str(target.provider, 32, 'provider');
  if (!PROVIDERS.has(provider)) throw _codeError('review_unavailable', 'unknown provider');
  const leadId = _str(target.leadId, ID_MAX, 'leadId');
  const providerRoot = _str(target.providerRoot, ID_MAX, 'providerRoot');
  const key = _str(target.key, ID_MAX + 32, 'key');
  const transcriptPath = _str(target.transcriptPath, PATH_MAX, 'transcriptPath');
  if (!transcriptPath) throw _codeError('child_not_found', 'no source for this child');
  const item = target.item;
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw _codeError('review_unavailable', 'item must be an object');
  }
  const id = _str(item.id, ID_MAX, 'item.id');
  if (!id) throw _codeError('child_not_found', 'item has no id');
  if (typeof item.label === 'string' && item.label.length > LABEL_MAX) {
    throw _codeError('review_unavailable', 'item.label exceeds its bound');
  }
  // Identity is closed: the key must name this provider+id, and the item provider must EXACTLY match.
  if (key !== `${provider}:${id}`) throw _codeError('child_not_found', 'key does not name this child');
  if (item.provider !== provider) throw _codeError('child_not_found', 'item provider does not match target provider');
  // A ROUTED WORKER target is its own provider root -- the worker id names the lead, the
  // provider root AND the item, so there is no ancestry to walk. Native targets keep their own checks.
  const mode = target.mode === 'worker' ? 'worker' : 'native';
  if (mode === 'worker' && (providerRoot !== leadId || leadId !== id)) {
    throw _codeError('child_not_found', 'worker target identity is not the worker itself');
  }
  return { leadId, providerRoot, key, provider, transcriptPath, item, mode };
}

function _assertSecret(secret) {
  // The server hands a >=32-byte secret (crypto.randomBytes); a Buffer is accepted as well as a string.
  const bytes = Buffer.isBuffer(secret) ? secret : (typeof secret === 'string' ? Buffer.from(secret, 'utf8') : null);
  if (!bytes || bytes.length < SECRET_MIN_BYTES) {
    throw _codeError('review_unavailable', 'cursorSecret must contain at least 32 bytes');
  }
  return bytes;
}

// ---------------------------------------------------------------------------------------------
// Cooperative cancellation + deadline (checked before every read/parse/stat/open).

function _guard(options) {
  if (typeof options.shouldCancel === 'function' && options.shouldCancel()) {
    throw _codeError('review_unavailable', 'cancelled');
  }
  const deadline = Number(options.deadline);
  if (Number.isFinite(deadline) && deadline > 0 && Date.now() > deadline) {
    throw _codeError('review_unavailable', 'deadline exceeded');
  }
}

// ---------------------------------------------------------------------------------------------
// Cursor: native-review-v1 HMAC-SHA256 over a scope-bound body. The token never contains a path.

const _sign = (body, secret) => crypto.createHmac('sha256', secret).update(body).digest('base64url');
const _pathDigest = (p) => crypto.createHash('sha256').update(String(p)).digest('base64url').slice(0, 32);

function _encodeCursor(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${_sign(body, secret)}`;
}

function _decodeCursor(token, secret) {
  if (typeof token !== 'string' || !token) return null;
  if (token.length > CURSOR_MAX) throw _codeError('cursor_expired', 'cursor is too long');
  const dot = token.lastIndexOf('.');
  if (dot <= 0) throw _codeError('cursor_expired', 'cursor is malformed');
  const body = token.slice(0, dot);
  const a = Buffer.from(token.slice(dot + 1));
  const b = Buffer.from(_sign(body, secret));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw _codeError('cursor_expired', 'cursor signature does not match');
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw _codeError('cursor_expired', 'cursor payload is not decodable');
  }
  if (!payload || typeof payload !== 'object' || payload.v !== CURSOR_VERSION) {
    throw _codeError('cursor_expired', 'cursor version is not supported');
  }
  if (!Number.isSafeInteger(payload.off) || payload.off < 0
    || !Number.isSafeInteger(payload.em) || payload.em < 0
    || !Number.isSafeInteger(payload.eof) || payload.eof < 0
    || typeof payload.raw !== 'boolean') {
    throw _codeError('cursor_expired', 'cursor fields are unsafe');
  }
  return payload;
}

// ---------------------------------------------------------------------------------------------
// Metadata sanitisation: whitelist benign render fields; bound every scalar.

function _boundedScalar(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > SCALAR_TEXT_CAP ? value.slice(0, SCALAR_TEXT_CAP) : value;
  return undefined;
}

// Would sanitisation DROP original content? If so the record is SKIPPED rather than published with a
// silently-cut field (command/query/argsPreview and friends).
function _metadataWouldLose(metadata) {
  if (!metadata || typeof metadata !== 'object') return false;
  for (const [name, value] of Object.entries(metadata)) {
    if (value === undefined || value === null) continue;
    if (!METADATA_KEEP.has(name)) {
      // Known original content the whitelist would DISCARD: skip the record instead of publishing a
      // silently-stripped row (no new render controls are added — the record is counted, not shown).
      if (METADATA_ORIGINAL_CONTENT.has(name)) return true;
      continue;
    }
    if (typeof value === 'string' && value.length > SCALAR_TEXT_CAP) return true;
  }
  return false;
}

function _sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const out = {};
  for (const name of USAGE_NUMERIC) {
    const value = Number(usage[name]);
    if (Number.isFinite(value) && value >= 0) out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function _sanitizeSubagent(subagent) {
  if (!subagent || typeof subagent !== 'object') return undefined;
  const out = {};
  for (const name of SUBAGENT_KEEP) {
    const value = subagent[name];
    if (typeof value !== 'string' || !value) continue;
    out[name] = name === 'description' ? value.slice(0, LABEL_MAX) : value.slice(0, ID_MAX);
  }
  return Object.keys(out).length ? out : undefined;
}

function _sanitizeMetadata(metadata) {
  const out = {};
  if (!metadata || typeof metadata !== 'object') return out;
  for (const [name, value] of Object.entries(metadata)) {
    if (!METADATA_KEEP.has(name)) continue;
    if (name === 'subagent') {
      const sub = _sanitizeSubagent(value);
      if (sub) out.subagent = sub;
      continue;
    }
    if (name === 'usage') {
      const usage = _sanitizeUsage(value);
      if (usage) out.usage = usage;
      continue;
    }
    const scalar = _boundedScalar(value);
    if (scalar !== undefined) out[name] = scalar;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Ownership checks (before any source open).

function _getRow(db, id) {
  if (!db || typeof db.prepare !== 'function') {
    throw _codeError('review_unavailable', 'no database handle for codex ownership');
  }
  let row;
  try {
    row = db.prepare(
      'SELECT agent_session_id, ctm_session_id, provider, parent_agent_session_id, thread_source, jsonl_path '
      + 'FROM agent_sessions WHERE agent_session_id = ?',
    ).get(String(id));
  } catch {
    throw _codeError('review_unavailable', 'codex ownership lookup failed');
  }
  return row || null;
}

function _assertCodexRow(row, label) {
  if (!row) throw _codeError('child_not_found', `${label} is not a listed codex child`);
  if (String(row.provider || '') !== 'codex') throw _codeError('child_not_found', `${label} is not a codex row`);
  if (String(row.thread_source || '') !== 'subagent') throw _codeError('child_not_found', `${label} is not a subagent`);
  // A row promoted to a top-level CTM session is detached, never a reviewable child.
  if (row.ctm_session_id !== undefined && row.ctm_session_id !== null && String(row.ctm_session_id) !== '') {
    throw _codeError('child_not_found', `${label} is detached`);
  }
}

// Walk the exact parent chain to providerRoot. MAX_DEPTH bounds the TOTAL point queries, INCLUDING the
// selected row, so an over-deep or cyclic ancestry is refused rather than walked.
function _validateCodex(db, target, opts) {
  _guard(opts);
  const selected = _getRow(db, target.item.id);
  let queries = 1;
  _assertCodexRow(selected, 'selected child');
  if (String(selected.jsonl_path || '') !== target.transcriptPath) {
    throw _codeError('child_not_found', 'selected child source no longer matches');
  }
  const seen = new Set([String(target.item.id)]);
  let current = String(selected.parent_agent_session_id || '');
  while (current) {
    if (current === target.providerRoot) return;
    if (seen.has(current)) throw _codeError('child_not_found', 'codex ancestry has a cycle');
    seen.add(current);
    queries += 1;
    if (queries > MAX_DEPTH) throw _codeError('child_not_found', 'codex ancestry is too deep');
    _guard(opts);
    const row = _getRow(db, current);
    _assertCodexRow(row, 'codex ancestor');
    current = String(row.parent_agent_session_id || '');
  }
  throw _codeError('child_not_found', 'codex ancestry never reaches the provider root');
}

// Worker ownership, proven from the SAME read-only handle the read runs on. There is no
// ancestry: the worker id IS the provider root, so the proof is `worker_sessions` says this id is a
// worker of this provider AND exactly ONE `agent_sessions` row carries this worker's provider and a
// non-empty transcript path, and that path is the one the target already resolved. Anything else --
// unknown id, a provider mismatch, zero rows, two real rows, or a path that moved between resolution
// and read -- is `child_not_found`, refused BEFORE any source open.
function _validateWorker(db, target, opts) {
  _guard(opts);
  if (!db || typeof db.prepare !== 'function') {
    throw _codeError('review_unavailable', 'no database handle for worker ownership');
  }
  const workerId = String(target.leadId);
  let workerRow;
  try {
    workerRow = db.prepare('SELECT agent FROM worker_sessions WHERE ctm_session_id = ?').get(workerId);
  } catch {
    throw _codeError('review_unavailable', 'worker ownership lookup failed');
  }
  if (!workerRow) throw _codeError('child_not_found', 'selected worker is not a listed worker');
  if (String(workerRow.agent || '') !== target.provider) {
    throw _codeError('child_not_found', 'worker provider does not match');
  }
  _guard(opts);
  let rows;
  try {
    rows = db.prepare(
      "SELECT agent_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id = ? AND provider = ? AND jsonl_path <> ''",
    ).all(workerId, target.provider);
  } catch {
    throw _codeError('review_unavailable', 'worker transcript lookup failed');
  }
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw _codeError('child_not_found', 'worker has no single provider transcript');
  }
  if (String(rows[0].jsonl_path || '') !== target.transcriptPath) {
    throw _codeError('child_not_found', 'worker transcript source no longer matches');
  }
  _guard(opts);
}

// ---------------------------------------------------------------------------------------------
// Bounded descriptor I/O.

// Close one descriptor. A close failure must NEVER mask the primary read error, so it is swallowed
// after a FIXED, path-free warning (no error object, text, or path is emitted).
function _closeDescriptor(fileOps, fd) {
  try {
    fileOps.closeSync(fd);
  } catch {
    console.warn('[native-subagent-review] descriptor close failed');
  }
}

function _isMissing(err) {
  const code = err && err.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'MISSING_TRANSCRIPT';
}

function _mapIoError(err) {
  if (err && (err.code === 'cursor_expired' || err.code === 'child_not_found'
    || err.code === 'review_unavailable' || err.code === 'archive_budget_exceeded')) {
    return err;
  }
  if (err && err.code === 'ARCHIVE_BUDGET_EXCEEDED') {
    return _codeError('archive_budget_exceeded', 'source exceeds the archive budget');
  }
  // The read pool signals cancellation/expiry with its own codes. Preserve the CODE (the worker API
  // maps it to 504) but re-emit a FIXED, path-free message instead of the original provider text.
  if (err && err.code === 'CTM_READ_POOL_REQUEST_CANCELLED') {
    return _codeError('CTM_READ_POOL_REQUEST_CANCELLED', 'read pool request was cancelled');
  }
  if (err && err.code === 'CTM_READ_POOL_REQUEST_EXPIRED') {
    return _codeError('CTM_READ_POOL_REQUEST_EXPIRED', 'read pool request expired');
  }
  return _codeError('review_unavailable', 'source could not be read');
}

// ONE bounded read at an absolute position (5-arg readSync). Never more than BODY_READ_CAP bytes.
function _readBounded(fileOps, fd, position, length, cap, opts) {
  _guard(opts);
  const size = Math.max(0, Math.min(length, cap));
  if (size === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(size);
  const got = fileOps.readSync(fd, buf, 0, size, position);
  const n = Number.isFinite(got) && got >= 0 ? Math.min(got, size) : size;
  return buf.subarray(0, n);
}

// sha256 of [0,128) and of the last 128 bytes at `eof` — an edge fence a same-size rewrite of the
// first/last bytes cannot preserve. At most 2 * 128 bytes, within FENCE_BUDGET_BYTES.
function _edgeHashes(fileOps, fd, eof, opts) {
  const head = _readBounded(fileOps, fd, 0, Math.min(PROBE_BYTES, eof), PROBE_BYTES, opts);
  const tailStart = Math.max(0, eof - PROBE_BYTES);
  const tail = eof > PROBE_BYTES ? _readBounded(fileOps, fd, tailStart, PROBE_BYTES, PROBE_BYTES, opts) : head;
  return {
    pre: crypto.createHash('sha256').update(head).digest('base64url').slice(0, 24),
    post: crypto.createHash('sha256').update(tail).digest('base64url').slice(0, 24),
  };
}

function _identityOf(stat) {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    mtimeMs: Number(stat.mtimeMs) || 0,
    ctimeMs: Number(stat.ctimeMs) || 0,
    size: Number(stat.size) || 0,
  };
}

function _sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

// Verify the descriptor identity + pinned EOF, then re-open the LOGICAL PATH so a replacement (new
// inode) is caught even though the held descriptor still points at the old inode.
function _verifySnapshot(fileOps, fd, t, opts, identity, pinnedEof, edges) {
  _guard(opts);
  const stat = fileOps.fstatSync(fd);
  const now = _identityOf(stat);
  if (!_sameIdentity(now, identity)) throw _codeError('cursor_expired', 'source was replaced');
  if (now.size < pinnedEof) throw _codeError('cursor_expired', 'source was truncated');
  if (now.size === pinnedEof && (now.mtimeMs !== identity.mtimeMs || now.ctimeMs !== identity.ctimeMs)) {
    throw _codeError('cursor_expired', 'source was modified in place');
  }
  let vfd = null;
  try {
    _guard(opts);
    vfd = fileOps.openSync(t.transcriptPath);
    const vstat = fileOps.fstatSync(vfd);
    if (String(vstat.dev) !== identity.dev || String(vstat.ino) !== identity.ino) {
      throw _codeError('cursor_expired', 'source was replaced on disk');
    }
  } finally {
    if (vfd !== null) {
      _closeDescriptor(fileOps, vfd);
    }
  }
  const nowEdges = _edgeHashes(fileOps, fd, pinnedEof, opts);
  if (edges && (nowEdges.pre !== edges.pre || nowEdges.post !== edges.post)) {
    throw _codeError('cursor_expired', 'source edge bytes changed');
  }
  return nowEdges;
}

// ---------------------------------------------------------------------------------------------
// Record decoding within one bounded window.

function _parseRecord(provider, line, sourceFile, subagentInfo) {
  const messages = [];
  if (provider === 'codex') {
    parseCodexJsonlIntoMessages(line, messages, {});
  } else {
    // Passing `subagentInfo` explicitly (even null/empty) is the caller's provenance assertion: the
    // parser takes it as-is and must NOT read the `agent-*.meta.json` sidecar.
    _parseJsonlIntoMessages(line, messages, { sourceFile, subagentInfo });
  }
  return messages;
}

function _stripInternal(message) {
  const { _sourceFile, _sourceLine, _entrySessionId, ...rest } = message;
  return rest;
}

// A record must be SKIPPED when the parser capped or dropped original data: a truncated/original-bytes
// flag, or a normalized web-search row (whose query cap carries no truncated flag).
function _recordEmitsUnrecoverable(messages) {
  for (const message of messages) {
    const metadata = message && message.metadata;
    if (!metadata) continue;
    if (metadata.truncated === true || Number.isFinite(metadata.originalBytes)) return true;
    if (metadata.kind === 'web_search') return true;
    // A field the sanitizer would have to cut is original content: skip the record instead.
    if (_metadataWouldLose(metadata)) return true;
  }
  // A single normalized item too large to publish as one semantic row is skipped too.
  for (const message of messages) {
    if (typeof message.text === 'string' && Buffer.byteLength(message.text, 'utf8') > SAFE_ITEM_TEXT_BYTES) return true;
  }
  return false;
}

// JSON.parse-based validation. A record that is not valid JSON, or whose parser throws or emits
// nothing, is reported as NOT ok so it is counted as a malformed record (the parser swallows some bad
// input silently).
function _tryDecodeRecord(t, lineBuf, subagentInfo, opts) {
  _guard(opts);
  const line = lineBuf.toString('utf8');
  if (!line.trim()) return { ok: true, messages: [], empty: true };
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false };
  try {
    _guard(opts);
    return { ok: true, messages: _parseRecord(t.provider, line, t.transcriptPath, subagentInfo) };
  } catch (err) {
    // A cancellation/expiry must propagate, never be reclassified as a malformed record.
    if (err && (err.code === 'review_unavailable'
      || err.code === 'CTM_READ_POOL_REQUEST_CANCELLED'
      || err.code === 'CTM_READ_POOL_REQUEST_EXPIRED')) throw err;
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------------------------
// Page assembly

const _snapshotId = (identity, eof) => crypto.createHash('sha256')
  .update(`${identity.dev}:${identity.ino}:${eof}`).digest('base64url').slice(0, 16);

// The conversation renderer needs the row's provenance and, for a non-prompt user row, a
// context-note marker. `subagent` deliberately stays a PROMPT row: a routed worker's brief carries
// provenance 'subagent' and must open the turn, so the store's
// own rule (packages/shared/conversation-provenance.js userRowKind) is NOT used here.
function _toWireMessage(message, snapshotId, recordStart, emissionIndex) {
  const wire = {
    id: `${snapshotId}:${recordStart}:${emissionIndex}`,
    role: typeof message.role === 'string' && message.role ? message.role : 'system',
    text: typeof message.text === 'string' ? message.text : '',
    timestamp: message.timestamp === undefined || message.timestamp === null ? null : message.timestamp,
    metadata: _sanitizeMetadata(message.metadata || {}),
  };
  const provenance = _boundedScalar(message.provenance);
  if (typeof provenance === 'string' && provenance) wire.provenance = provenance;
  if (wire.role === 'user' && !(message.metadata && message.metadata.kind)
    && provenance !== 'human' && provenance !== 'subagent') {
    wire.kind = 'context_note';
  }
  return wire;
}

function _wireBytes(page) {
  try {
    return Buffer.byteLength(JSON.stringify(page), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function _validateOutputFitOptions(options) {
  const measureOutputBytes = options.measureOutputBytes;
  if (measureOutputBytes !== undefined && typeof measureOutputBytes !== 'function') {
    throw _codeError('review_unavailable', 'output measurement callback is invalid');
  }
  const maxOutputBytes = options.maxOutputBytes === undefined ? MAX_WIRE_BYTES : options.maxOutputBytes;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > MAX_WIRE_BYTES) {
    throw _codeError('review_unavailable', 'output byte limit is invalid');
  }
  return { measureOutputBytes: measureOutputBytes || null, maxOutputBytes };
}

// Emit the messages of ONE record, or count it as a skip. `skip` drops the first `skip` emissions (a
// resume inside a record that emits more than a page can carry). Returns
// { emitted, nextIndex, complete, skipped, malformed }: `skipped`/`malformed` are 0 or 1 and describe
// a record that published NOTHING.
function _emitRecord({ parsed, items, snapshotId, recordStart, skip }) {
  // A resume index is only ever produced mid-record (index < emitted count). A skip at or past the
  // record's emission count -- including any skip on a record that publishes nothing, whose emission
  // space is empty -- is a stale or forged cursor: refuse it rather than silently dropping a record.
  const count = parsed && parsed.ok === true ? parsed.messages.length : 0;
  if (skip > 0 && skip >= count) throw _codeError('cursor_expired', 'cursor emission index is out of range');
  // Every path below publishes NOTHING and is counted instead.
  const skipOnly = { emitted: 0, nextIndex: 0, complete: true, skipped: 0, malformed: 0 };
  if (!parsed || parsed.ok !== true) return { ...skipOnly, malformed: 1 };
  if (parsed.messages.length === 0) return { ...skipOnly, skipped: 1 };
  if (_recordEmitsUnrecoverable(parsed.messages)) return { ...skipOnly, skipped: 1 };
  let emitted = 0;
  let index = skip;
  for (; index < parsed.messages.length && items.length < MAX_ITEMS; index += 1) {
    items.push({
      wire: _toWireMessage(_stripInternal(parsed.messages[index]), snapshotId, recordStart, index),
      recordStart,
      index,
    });
    emitted += 1;
  }
  return { emitted, nextIndex: index, complete: index >= parsed.messages.length, skipped: 0, malformed: 0 };
}

function _childDto(t) {
  const item = t.item || {};
  const label = typeof item.label === 'string' ? item.label.slice(0, LABEL_MAX)
    : (typeof item.id === 'string' ? item.id.slice(0, 64) : '');
  return {
    leadId: t.leadId,
    key: t.key,
    id: String(item.id || ''),
    provider: t.provider,
    label,
    model: typeof item.model === 'string' ? item.model.slice(0, ID_MAX) : '',
    status: typeof item.status === 'string' ? item.status.slice(0, 64) : '',
  };
}

function _emptyResult(t, state) {
  return {
    version: 1,
    readOnly: true,
    child: _childDto(t),
    state,
    messages: [],
    nextCursor: null,
    range: { startByte: 0, endByte: 0, snapshotBytes: 0 },
    coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true },
  };
}

function _claudeSubagentInfo(t) {
  const item = t.item || {};
  return {
    id: String(item.id || ''),
    agentType: typeof item.kind === 'string' ? item.kind : '',
    description: typeof item.label === 'string' ? item.label.slice(0, LABEL_MAX) : '',
    parentToolUseId: '',
  };
}

// Assemble the page, fit the wire by a bounded prefix, and sign the cursor. `resume` is the position in
// the FILE where the next page continues; it always reflects the FIRST unreturned record/emission.
function _assemblePage({ t, opts, identity, items, skips, partialTail, snapshotBytes, startByte, endByte, resume, edges }) {
  // Coverage counts come from the reader's own skip log, never from `items`: a skipped record has no
  // item. A skip is attributed to the page whose byte range contains the offset of its terminating
  // newline, so a record split across pages is counted once, on the page where its skip completes.
  // The wire-fit drop loop moves `rangeEnd` back to the first unreturned record, which excludes every
  // skip lying after it; those are counted on the page that resumes there (never twice).
  const build = (count, rangeEnd, atEnd, next) => ({
    version: 1,
    readOnly: true,
    child: _childDto(t),
    state: 'ready',
    messages: items.slice(0, count).map((entry) => entry.wire),
    nextCursor: next ? _encodeCursor(_payload(t, identity, snapshotBytes, edges, next), opts.cursorSecret) : null,
    range: { startByte, endByte: rangeEnd, snapshotBytes },
    coverage: {
      skippedRecords: skips.filter((entry) => entry.malformed !== true && entry.off < rangeEnd).length,
      malformedRecords: skips.filter((entry) => entry.malformed === true && entry.off < rangeEnd).length,
      // partialTail is a property of the PINNED SNAPSHOT (its last record has no newline), so only a
      // page that actually reads to the snapshot end reports it.
      partialTail: atEnd && partialTail === true,
      atSnapshotEnd: atEnd,
    },
  });

  let fitted = items.length;
  let wireResume = null;
  let page = build(fitted, endByte, !resume && fitted === items.length && endByte >= snapshotBytes, resume);
  const fits = (candidate) => {
    _guard(opts);
    if (_wireBytes(candidate) > MAX_WIRE_BYTES) return false;
    const { measureOutputBytes, maxOutputBytes } = opts.outputFit;
    if (!measureOutputBytes) return true;
    let measured;
    try { measured = measureOutputBytes(candidate); }
    catch { throw _codeError('review_unavailable', 'output measurement failed'); }
    if (!Number.isSafeInteger(measured) || measured < 0) {
      throw _codeError('review_unavailable', 'output measurement is invalid');
    }
    return measured <= maxOutputBytes;
  };
  // Fit the complete candidate, including its signed cursor, under the JSON and producer-measured
  // transfer caps. Dropping the suffix sets the cursor at the first omitted emission.
  while (fitted > 1 && !fits(page)) {
    fitted -= 1;
    const dropped = items[fitted];
    wireResume = { off: dropped.recordStart, em: dropped.index };
    page = build(fitted, dropped.recordStart, false, wireResume);
  }
  // The FIRST unreturned position wins. A wire-truncation drop is always earlier than a body resume
  // (which sits at/after the window end), so wireResume takes precedence when items were dropped.
  const next = wireResume || resume;
  if (next && !wireResume) {
    page.nextCursor = _encodeCursor(_payload(t, identity, snapshotBytes, edges, next), opts.cursorSecret);
  }
  if (next) page.coverage.atSnapshotEnd = false;
  // FINAL signed-page check: even ONE item plus the envelope and token must fit. A record whose bytes
  // would not fit is skipped and counted (SAFE_RECORD_TEXT_BYTES), so this fires only for a genuinely
  // unshrinkable semantic row.
  if (!fits(page)) {
    throw _codeError('review_unavailable', 'a single record is too large to publish');
  }
  return page;
}

function _payload(t, identity, snapshotBytes, edges, next) {
  return {
    v: CURSOR_VERSION,
    lead: t.leadId,
    root: t.providerRoot,
    key: t.key,
    provider: t.provider,
    p: _pathDigest(t.transcriptPath),
    d: identity.dev,
    i: identity.ino,
    m: identity.mtimeMs,
    c: identity.ctimeMs,
    eof: snapshotBytes,
    pre: edges.pre,
    post: edges.post,
    off: next.off,
    em: next.em,
    raw: next.raw === true,
  };
}

// ---------------------------------------------------------------------------------------------
// Page body: ONE bounded read, then process the buffer.

function _readPage({ opts, fileOps, fd, t, identity, snapshotBytes, startByte, startEmission, startRaw, edges }) {
  const snapshotId = _snapshotId(identity, snapshotBytes);
  const subagentInfo = t.provider === 'claude' ? _claudeSubagentInfo(t) : null;
  const items = [];
  const skips = [];
  let partialTail = false;
  let resume = null;
  let ended = false;

  const first = Math.min(startByte, snapshotBytes);
  const window = _readBounded(fileOps, fd, first, snapshotBytes - first, BODY_READ_CAP, opts);
  if (window.length === 0) {
    return _assemblePage({
      t, opts, identity, items, skips, partialTail: false, snapshotBytes,
      startByte: first, endByte: first, resume: null, edges,
    });
  }
  const windowStart = first;
  const atPinnedEnd = windowStart + window.length >= snapshotBytes;
  const ctx = { window, windowStart, atPinnedEnd, snapshotBytes, items, skips, snapshotId, t, subagentInfo, opts };

  if (startRaw) {
    // raw:true in a cursor payload means SKIP MODE — the cursor sits INSIDE a record whose bytes
    // are not published, so consume to its newline (counting it once) or to the window end.
    const r = _consumeSkipMode(ctx);
    partialTail = r.partialTail;
    resume = r.resume;
    ended = r.ended;
  } else {
    const r = _consumeNormal({ ...ctx, startByte, startEmission });
    partialTail = r.partialTail;
    resume = r.resume;
    ended = r.ended;
  }

  const ranToEnd = !resume && (ended || windowStart + window.length >= snapshotBytes);
  if (!resume && !ended && windowStart + window.length < snapshotBytes) {
    // The window ended exactly at a record boundary but more file remains: continue normally.
    resume = { off: windowStart + window.length, em: 0 };
  }
  const endByte = ranToEnd ? snapshotBytes : (resume ? resume.off : windowStart + window.length);
  return _assemblePage({
    t, opts, identity, items, skips, partialTail, snapshotBytes, startByte: first, endByte, resume, edges,
  });
}

// SKIP MODE: nothing is published. Consume to the next newline — counting
// ONE skipped record there, because that newline seals the record — then normalize the rest of the
// window. With no newline in the window, advance to the window end and stay in skip mode. At the
// pinned EOF with no newline the snapshot ends mid-record: nothing is counted and partialTail is
// reported instead, so the tail is never published and never claimed as a complete record.
function _consumeSkipMode({ window, windowStart, atPinnedEnd, snapshotBytes, items, skips, snapshotId, t, subagentInfo, opts }) {
  const nl = window.indexOf(0x0a);
  if (nl === -1) {
    if (atPinnedEnd) return { partialTail: true, resume: null, ended: true };
    return { partialTail: false, resume: { off: windowStart + window.length, em: 0, raw: true }, ended: false };
  }
  skips.push({ off: windowStart + nl, malformed: false });
  const r = _consumeNormal({
    window: window.subarray(nl + 1), windowStart: windowStart + nl + 1, atPinnedEnd, snapshotBytes,
    items, skips, snapshotId, t, subagentInfo,
    // The rest of this window is a normal record boundary, not a resume: -1 can never equal a record
    // start, so no emission index is skipped here.
    startByte: -1, startEmission: 0, opts,
  });
  return { partialTail: r.partialTail, resume: r.resume, ended: r.ended };
}

// Normal parsing of a buffer that begins at a record boundary. Every record that is not published is
// logged in `skips` as { off, malformed }, where `off` is the absolute offset of its TERMINATING
// NEWLINE: the page whose byte range contains that newline is the page that counts the record, so a
// record split across pages is counted exactly once.
function _consumeNormal({ window, windowStart, atPinnedEnd, snapshotBytes, items, skips, snapshotId, t, subagentInfo, startByte, startEmission, opts }) {
  let resume = null;
  let ended = false;
  let partialTail = false;
  let lineStart = 0;
  while (lineStart < window.length) {
    if (items.length >= MAX_ITEMS) { resume = { off: windowStart + lineStart, em: 0 }; break; }
    const nl = window.indexOf(0x0a, lineStart);
    if (nl === -1) {
      if (atPinnedEnd) {
        // A record is sealed for display ONLY by a newline inside the pinned snapshot. ANY
        // unterminated final line -- including valid assistant JSON -- is never shown: partialTail says
        // the snapshot ends mid-record, and a later Refresh after the newline parses it normally.
        if (window.subarray(lineStart).toString('utf8').trim()) partialTail = true;
        ended = true;
      } else {
        // The record continues past this window: skip mode consumes the rest of its bytes without
        // publishing anything, and the resume offset advances by exactly the bytes this page read.
        resume = { off: windowStart + window.length, em: 0, raw: true };
      }
      break;
    }
    const recordStart = windowStart + lineStart;
    const recordNl = windowStart + nl;
    const body = window.subarray(lineStart, nl);
    if (body.toString('utf8').trim()) {
      if (nl - lineStart + 1 > SAFE_RECORD_TEXT_BYTES) {
        // Oversized: the record's own bytes could never be published inside the page envelope, so it is
        // not decoded at all -- one counted skip (its newline is right here, so the skip completes now).
        skips.push({ off: recordNl, malformed: false });
      } else {
        const skip = recordStart === startByte ? startEmission : 0;
        const emitted = _emitRecord({
          parsed: _tryDecodeRecord(t, body, subagentInfo, opts), items, snapshotId, recordStart, skip,
        });
        if (emitted.malformed) skips.push({ off: recordNl, malformed: true });
        else if (emitted.skipped) skips.push({ off: recordNl, malformed: false });
        if (!emitted.complete) {
          // The item cap ended the page mid-record: resume at the record's next unreturned emission.
          resume = { off: recordStart, em: emitted.nextIndex };
          break;
        }
      }
    }
    lineStart = nl + 1;
  }
  return { resume, ended, partialTail };
}

// ---------------------------------------------------------------------------------------------

async function readNativeSubagentReviewPage(target, options = {}) {
  const suppliedOptions = options || {};
  const opts = { ...suppliedOptions };
  opts.outputFit = _validateOutputFitOptions(suppliedOptions);
  const secret = _assertSecret(opts.cursorSecret);
  const cursorToken = opts.cursor === undefined || opts.cursor === null ? '' : String(opts.cursor);
  if (cursorToken.length > CURSOR_MAX) throw _codeError('cursor_expired', 'cursor is too long');
  const t = _validateTarget(target);
  const fileOps = opts.fileOps || transcriptSource.createTranscriptFileOps({ db: opts.db, ...DEFAULT_BUDGET });
  _guard(opts);

  // Ownership is proven BEFORE the source is opened. A worker target proves itself
  // against worker_sessions + one agent_sessions row; native Codex targets keep their ancestry walk.
  if (t.mode === 'worker') _validateWorker(opts.db, t, opts);
  else if (t.provider === 'codex') _validateCodex(opts.db, t, opts);

  const payload = cursorToken ? _decodeCursor(cursorToken, secret) : null;
  if (payload) {
    if (payload.lead !== t.leadId || payload.root !== t.providerRoot || payload.key !== t.key
      || payload.provider !== t.provider || payload.p !== _pathDigest(t.transcriptPath)) {
      throw _codeError('cursor_expired', 'cursor does not match this child');
    }
  }

  let fd = null;
  try {
    _guard(opts);
    try {
      fd = fileOps.openSync(t.transcriptPath);
    } catch (err) {
      if (_isMissing(err)) return _emptyResult(t, 'source_missing');
      throw _mapIoError(err);
    }
    _guard(opts);
    const identity = _identityOf(fileOps.fstatSync(fd));
    const eof = identity.size;

    let pinnedEof;
    let edges;
    if (payload) {
      if (identity.dev !== payload.d || identity.ino !== payload.i) throw _codeError('cursor_expired', 'source was replaced');
      if (eof < payload.eof) throw _codeError('cursor_expired', 'source was truncated');
      if (eof === payload.eof && (identity.mtimeMs !== payload.m || identity.ctimeMs !== payload.c)) {
        throw _codeError('cursor_expired', 'source was modified in place');
      }
      edges = _edgeHashes(fileOps, fd, payload.eof, opts);
      if (edges.pre !== payload.pre || edges.post !== payload.post) throw _codeError('cursor_expired', 'source edge bytes changed');
      pinnedEof = payload.eof;
    } else {
      pinnedEof = eof;
      edges = _edgeHashes(fileOps, fd, pinnedEof, opts);
    }

    if (eof === 0) return _emptyResult(t, 'empty');

    const startByte = payload ? payload.off : 0;
    const startEmission = payload ? payload.em : 0;
    const startRaw = payload ? payload.raw === true : false;
    // A stolen/forged offset must be refused, not read blindly.
    if (startByte > pinnedEof) throw _codeError('cursor_expired', 'cursor offset is past the snapshot');

    // Capture-before: verify the source is still the same one we just pinned, then re-open the LOGICAL
    // PATH so a same-size replacement is caught even for the FIRST request.
    _verifySnapshot(fileOps, fd, t, opts, identity, pinnedEof, edges);

    const page = _readPage({ opts, fileOps, fd, t, identity, snapshotBytes: pinnedEof, startByte, startEmission, startRaw, edges });

    // Verify-after: if the source changed during the body read, the page is not trustworthy.
    _verifySnapshot(fileOps, fd, t, opts, identity, pinnedEof, edges);
    return page;
  } catch (err) {
    throw _mapIoError(err);
  } finally {
    if (fd !== null) {
      _closeDescriptor(fileOps, fd);
    }
  }
}

module.exports = {
  readNativeSubagentReviewPage,
  ERROR_CODES: Object.freeze(['cursor_expired', 'child_not_found', 'archive_budget_exceeded', 'review_unavailable']),
  MAX_WIRE_BYTES,
  MAX_ITEMS,
  BODY_READ_CAP,
  FENCE_BUDGET_BYTES,
  MAX_DEPTH,
};

'use strict';

// Claude's transcript segment, served straight from the session's JSONL file(s).
//
// WHY THIS EXISTS
// The table lane in lib/transcript-history-window.js assumed a `transcript_events` row existed per
// claude message; verified on a real install it has ZERO rows, so Claude's segment is rendered here
// straight from the JSONL, the way lib/raw-codex-history-window.js serves a Codex rollout.
//
// REWRITE
// The first version rendered the newest 128 MiB whole and refused everything older with a gap row.
// This lane now pages BACKWARDS in turn-aligned chunks, with no byte budget:
//   * The logical stream is [`<jsonl>.bak` when it exists and is NOT a byte-prefix copy of main] followed by `<jsonl>` (Claude rotates
//     `<id>.jsonl` -> `<id>.jsonl.bak` on compaction; lib/compact-stitch.js:107-121). Offsets are
//     stream offsets, bak bytes first.
//   * A chunk is a byte range [o, e) of that stream that starts at a TURN START record (a
//     `type:'user'` record with a string / text-block `message.content`, no `tool_result` block, not
//     `isMeta`, not `isCompactSummary`) or at 0. Chunk starts are found by scanning BACKWARDS from a
//     nominal offset to the nearest turn-start record; the tail chunk ends at the last complete '\n'
//     (a partial trailing record is picked up whole next time). One record larger than CHUNK_BYTES
//     makes one oversize chunk. Each chunk is parsed + rendered on its own; the seam between two
//     chunks is one blank row (the renderer's own block separator), owned by the NEWER chunk.
//   * A request renders the tail chunk (or the cursor's chunk), then keeps adding neighbouring chunks
//     (<= MAX_CHUNKS_PER_REQUEST) until it has `maxRows` rows, and slices exactly `maxRows` (capped at
//     PAGE_ROW_BYTES_CAP bytes of row text so a page never trips the read pool's 768 KiB output cap).
//   * Cursor family `claude-file-v2` {s,p,d,c,t,o,e,i}: session, path digest, stream identity
//     (dev:ino of bak+main and the bak size), cols, tz, chunk [o,e), row index within that chunk's
//     render. Never bound to size or mtime: it is stale only on an identity change, a shrink below `e`
//     or a session/cols/tz mismatch. `claude-file-v1` cursors route here and decode as stale.
//   * Per-process LRU of rendered chunks keyed (path, identity, o, e, cols, tz), bounded by SOURCE
//     bytes (CACHE_BYTES_LIMIT). The tail chunk's key carries its `e`, so it re-renders when the
//     stream grows past it.
//
// TEST SEAM: `_internal._setChunkBytes(n)` overrides CHUNK_BYTES (module constant, no env flag) so a
// test can use 1 MiB chunks on a 40 MiB fixture. Everything else is constant.
//
// CONTRACT: pure function of (sources, options, fileOps) except for the LRU. All file I/O runs
// wherever the caller runs (the read-pool worker in production; see workers/read-pool-worker.js's
// 'readTranscriptHistoryWindow' case), never on the main loop. `options.shouldCancel` is polled
// before EVERY read (scans and chunk reads alike).

const crypto = require('node:crypto');
const os = require('node:os');
const transcriptSource = require('./transcript-source');
const { parseClaudeTranscript, renderClaudeTranscriptAnsi } = require('./claude-transcript-terminal-renderer');
const { historyPromptText } = require('./history-prompt-marks');
// Provenance literal comes from the shared module (conversation-provenance-lint forbids the raw tag).
const { LOCAL_COMMAND_STDOUT_RE } = require('@memda/shared/conversation-provenance');

const VERSION = 2;
const FAMILY = 'claude-file-v2';
const LEGACY_FAMILY = 'claude-file-v1';
const MAX_ROWS = 500;
const MAX_CURSOR_BYTES = 16 * 1024;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_CHUNKS_PER_REQUEST = 8;
const CACHE_BYTES_LIMIT = 64 * 1024 * 1024;
const PAGE_ROW_BYTES_CAP = 512 * 1024;
const BLOCK_BYTES = 64 * 1024;
const MAX_BLOCKS_CACHED = 6;
let chunkBytes = DEFAULT_CHUNK_BYTES;

// The kind of a history row: which renderer turn drew it. Only prompt
// and text rows are evidence for the reader's seam join; an unknown turn kind is 'tool' (transparent), never 'text'.
const KIND_OF_TURN = Object.freeze({
  prompt: 'prompt',
  assistant: 'text',
  tools: 'tool',
  command: 'tool', local_stdout: 'tool', bash: 'tool', detached_result: 'tool', task_notification: 'tool',
  compact: 'chrome', turn_end: 'chrome', interrupt: 'chrome',
});
const SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// A row whose visible text (SGR stripped, whitespace trimmed) is empty is 'blank': the renderer's own block
// separator between two turns, or the lead seam row of a chunk that does not start the stream. Blank rows are
// never evidence, whatever turn the renderer pinned them to.
// A SKILL-invocation `command` turn (renderer `skill: true`) IS the owner's prompt band, so its
// rows join as 'prompt' -- the marks put on its first row and the row kinds a client walks must agree. A
// builtin echo (`/compact`, ...) carries no `skill` bit and keeps `command: 'tool'`; `turn` is optional so the
// kind-only callers (and the tests that probe an unknown turn kind) are unchanged.
function historyRowKindOfTurn(turnKind, rowText, turn = null) {
  if (String(rowText).replace(SGR_RE, '').trim() === '') return 'blank';
  const kind = turn && turn.kind === 'command' && turn.skill === true ? 'prompt' : turnKind;
  return KIND_OF_TURN[kind] || 'tool';
}

function _digest(value, len = 20) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, len);
}
function _sign(body, secret) {
  if (!secret || Buffer.byteLength(secret) < 32) throw new TypeError('cursorSecret must contain at least 32 bytes');
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}
function encodeClaudeFileCursor(value, secret) {
  const body = Buffer.from(JSON.stringify({ v: VERSION, k: FAMILY, ...value })).toString('base64url');
  return `${body}.${_sign(body, secret)}`;
}
function decodeClaudeFileCursor(raw, secret) {
  raw = String(raw || '');
  if (!raw || raw.length > MAX_CURSOR_BYTES) return null;
  const pivot = raw.lastIndexOf('.');
  if (pivot < 1) return null;
  const actual = Buffer.from(raw.slice(pivot + 1));
  const expected = Buffer.from(_sign(raw.slice(0, pivot), secret));
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const v = JSON.parse(Buffer.from(raw.slice(0, pivot), 'base64url').toString('utf8'));
    if (!v || v.v !== VERSION || v.k !== FAMILY || !v.s || !v.p || !v.d || !Number.isInteger(v.c)
        || !Number.isInteger(v.o) || !Number.isInteger(v.e) || !Number.isInteger(v.i)
        || v.o < 0 || v.e <= v.o || v.i < 0) return null;
    return v;
  } catch { return null; }
}
// Both families route here: a v1 cursor is answered as stale (newest page, cursorStale:true).
function isClaudeFileCursor(raw) {
  raw = String(raw || '');
  if (!raw || raw.length > MAX_CURSOR_BYTES) return false;
  const body = raw.split('.', 1)[0];
  try {
    const k = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))?.k;
    return k === FAMILY || k === LEGACY_FAMILY;
  } catch { return false; }
}

// The Claude file lane's own "main transcript" predicate -- never a
// subagent transcript (`/subagents/`), never a rotated `.bak` copy. lib/transcript-history-window.js's
// selectMainClaudeTranscript SQL must agree with it (parity test in
// tests-integration/transcript-history-window.test.js). The lane appends the `.bak` ITSELF, below.
function isMainTranscriptPath(filePath) {
  const p = String(filePath || '').replace(/\\/g, '/');
  return !!p && !p.includes('/subagents/') && !p.toLowerCase().endsWith('.bak');
}

function _selectSource(sources) {
  if (sources && !Array.isArray(sources)) return sources;
  if (!sources) return null;
  const claude = sources
    .filter((row) => row && String(row.provider || '').toLowerCase() === 'claude')
    .filter((row) => isMainTranscriptPath(row.jsonl_path));
  if (!claude.length) return null;
  claude.sort((a, b) => Number(b.mtime_ms || 0) - Number(a.mtime_ms || 0));
  return claude[0];
}

function _cancelled() {
  const error = new Error('transcript history read cancelled');
  error.code = 'CTM_READ_POOL_REQUEST_CANCELLED';
  return error;
}

// ---------------------------------------------------------------- byte stream

// One reusable buffer for whole-chunk reads (grown on demand, never shrunk below the chunk size).
let _scratch = null;
function _scratchBuffer(len) {
  if (!_scratch || _scratch.length < len) _scratch = Buffer.allocUnsafe(Math.max(len, chunkBytes));
  return _scratch.subarray(0, len);
}

// A logical stream over 1..2 open files. `limit` is the end of the last COMPLETE record (the tail
// chunk's end); bytes past it (a partial trailing record) are never interpreted.
function _makeStream(segs, fileOps, { shouldCancel, limit } = {}) {
  const total = segs.reduce((n, seg) => n + seg.size, 0);
  const blocks = new Map();
  const stream = { segs, total, limit: limit == null ? total : limit, bytesRead: 0, fileOps, shouldCancel };
  stream.rawRead = (o, len, scratch = false) => {
    if (shouldCancel && shouldCancel()) throw _cancelled();
    len = Math.max(0, Math.min(len, total - o));
    const out = scratch ? _scratchBuffer(len) : Buffer.allocUnsafe(len);
    let filled = 0;
    while (filled < len) {
      const at = o + filled;
      let base = 0;
      let seg = null;
      for (const s of segs) { if (at < base + s.size) { seg = s; break; } base += s.size; }
      if (!seg) break;
      const want = Math.min(len - filled, base + seg.size - at);
      const got = fileOps.readSync(seg.fd, out, filled, want, at - base);
      if (!got) break; // the file shrank under us: return what exists; the caller sees a short buffer
      filled += got;
      stream.bytesRead += got;
    }
    return filled === len ? out : out.subarray(0, filled);
  };
  stream.block = (k) => {
    let blk = blocks.get(k);
    if (blk) { blocks.delete(k); blocks.set(k, blk); return blk; }
    blk = stream.rawRead(k * BLOCK_BYTES, BLOCK_BYTES);
    blocks.set(k, blk);
    if (blocks.size > MAX_BLOCKS_CACHED) blocks.delete(blocks.keys().next().value);
    return blk;
  };
  // Small reads go through the block cache (a backward scan touches the same blocks repeatedly).
  // `scratch` reads land in the shared chunk buffer (valid until the next scratch read: the caller
  // must finish with it synchronously) so a 4 MiB read per chunk does not malloc/free 4 MiB each time.
  stream.read = (o, len, scratch = false) => {
    if (len > 2 * BLOCK_BYTES) return stream.rawRead(o, len, scratch);
    const parts = [];
    let at = o;
    const end = Math.min(o + len, total);
    while (at < end) {
      const k = Math.floor(at / BLOCK_BYTES);
      const blk = stream.block(k);
      const from = at - k * BLOCK_BYTES;
      if (from >= blk.length) break;
      const to = Math.min(blk.length, end - k * BLOCK_BYTES);
      parts.push(blk.subarray(from, to));
      at = k * BLOCK_BYTES + to;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  };
  return stream;
}

// Greatest s <= pos with s === 0 or byte[s-1] === '\n' (the start of the line containing byte `pos`).
function _lineStart(stream, pos) {
  let hi = pos;
  while (hi > 0) {
    const k = Math.floor((hi - 1) / BLOCK_BYTES);
    const lo = k * BLOCK_BYTES;
    const blk = stream.block(k);
    const idx = blk.lastIndexOf(0x0a, hi - lo - 1);
    if (idx >= 0) return lo + idx + 1;
    hi = lo;
  }
  return 0;
}
// End (exclusive, past the '\n') of the line that starts at `s`, clamped to stream.limit.
function _lineEnd(stream, s) {
  const limit = stream.limit;
  let p = s;
  while (p < limit) {
    const k = Math.floor(p / BLOCK_BYTES);
    const lo = k * BLOCK_BYTES;
    const blk = stream.block(k);
    if (!blk.length) break;
    const idx = blk.indexOf(0x0a, p - lo);
    if (idx >= 0) return Math.min(limit, lo + idx + 1);
    p = lo + blk.length;
  }
  return limit;
}

// A turn-start record (see header). Cheap textual prefilter first: most lines are tool results /
// assistant records and never get parsed.
const USER_TYPE_RE = /"type"\s*:\s*"user"/;
const TOOL_RESULT_RE = /"tool_result"/;
function _isTurnStartRecord(rec) {
  if (!rec || rec.type !== 'user' || !rec.message || rec.message.role !== 'user') return false;
  if (rec.isMeta === true || rec.isCompactSummary) return false;
  const content = rec.message.content;
  if (typeof content === 'string') return !LOCAL_COMMAND_STDOUT_RE.test(content);
  if (!Array.isArray(content) || content.some((b) => b && b.type === 'tool_result')) return false;
  const text = content.find((b) => b && b.type === 'text');
  // A local-command stdout record pairs with the command envelope just above it: never split them.
  return !!text && !LOCAL_COMMAND_STDOUT_RE.test(String(text.text || ''));
}
function _isTurnStartLine(stream, s, e) {
  const len = e - s;
  if (len < 2 || len > chunkBytes) return false; // an over-chunk line is never a boundary (it is still rendered whole)
  const text = stream.read(s, len).toString('utf8');
  if (!USER_TYPE_RE.test(text) || TOOL_RESULT_RE.test(text)) return false;
  try { return _isTurnStartRecord(JSON.parse(text)); } catch { return false; /* expected: a malformed line is never a boundary */ }
}

// Start offset of the nearest turn-start record whose start is <= `offset`, else 0.
function _findTurnStartBefore(fdOrStream, offset, fileOps = transcriptSource.fileOps) {
  const stream = _asStream(fdOrStream, fileOps);
  let s = _lineStart(stream, Math.min(offset, stream.limit));
  let e = _lineEnd(stream, s);
  for (;;) {
    if (s <= 0) return 0;
    if (_isTurnStartLine(stream, s, e)) return s;
    e = s;
    s = _lineStart(stream, s - 1);
  }
}
// Start offset of the first turn-start record at/after `from`, or null.
function _findTurnStartAfter(stream, from) {
  let s = from === 0 || stream.read(from - 1, 1)[0] === 0x0a ? from : _lineEnd(stream, from);
  while (s < stream.limit) {
    const e = _lineEnd(stream, s);
    if (_isTurnStartLine(stream, s, e)) return s;
    s = e;
  }
  return null;
}
function _asStream(fdOrStream, fileOps) {
  if (fdOrStream && typeof fdOrStream === 'object') return fdOrStream;
  const size = fileOps.fstatSync(fdOrStream).size;
  return _makeStream([{ fd: fdOrStream, size }], fileOps, {});
}

// Chunk geometry -----------------------------------------------------------------------------
function _prevChunkStart(stream, o) {
  return o <= chunkBytes ? 0 : _findTurnStartBefore(stream, o - chunkBytes);
}
// The end of the chunk that starts at `o` when walking FORWARD (a newer-direction request, or a
// cursor chunk that used to be the tail).
function _nextChunkEnd(stream, o) {
  const nominal = o + chunkBytes;
  if (nominal >= stream.limit) return stream.limit;
  const back = _findTurnStartBefore(stream, nominal);
  if (back > o) return back;
  const after = _findTurnStartAfter(stream, nominal);
  return after == null ? stream.limit : after;
}
function _isBoundary(stream, e) {
  if (e >= stream.limit) return true;
  if (e <= 0 || stream.read(e - 1, 1)[0] !== 0x0a) return false;
  return _isTurnStartLine(stream, e, _lineEnd(stream, e));
}

// ---------------------------------------------------------------- chunk render + cache

const _cache = new Map();
function _cacheKey(streamKey, o, e, cols, tz) { return [streamKey.path, streamKey.d, o, e, cols, tz].join('\0'); }
function _cacheBytes() {
  let n = 0;
  for (const entry of _cache.values()) n += entry.bytes;
  return n;
}
function _cacheSet(key, entry) {
  _cache.delete(key);
  _cache.set(key, entry);
  // Evict oldest-first; never the entry just inserted (one chunk over the limit is still served).
  while (_cache.size > 1 && _cacheBytes() > CACHE_BYTES_LIMIT) _cache.delete(_cache.keys().next().value);
}

// Whole records only: the chunk range always ends at a '\n', so every line is complete.
function _parseRecords(buf) {
  const records = [];
  // Line by line off the buffer: never one 4 MiB string plus a split() copy of it alongside the records.
  for (let s = 0; s < buf.length;) {
    let nl = buf.indexOf(0x0a, s);
    if (nl < 0) nl = buf.length;
    if (nl > s) {
      const line = buf.toString('utf8', s, nl);
      if (line.trim()) {
        try { records.push(JSON.parse(line)); } catch { /* expected: a truncated/malformed line is skipped, never fails the window */ }
      }
    }
    s = nl + 1;
  }
  return records;
}

// The row index just past the LAST compact turn's RULE row (its summary body is Claude's own content,
// same side of the seam as the app-view rows above it). Looked up by turn ARRAY INDEX (the renderer's
// `__turnIndex*${i}` anchors), not uuid.
function _compactAnchor(turns, anchors) {
  let lastIdx = -1;
  for (let i = 0; i < turns.length; i++) if (turns[i].kind === 'compact') lastIdx = i;
  if (lastIdx === -1) return null;
  const end = anchors.get(`__turnIndexRuleEnd${lastIdx}`);
  if (end == null) return null;
  const turn = turns[lastIdx];
  return { rowIndex: end, itemId: turn.uuid != null ? String(turn.uuid) : `turn-${lastIdx}` };
}

function _ownString(row) { return row.length > 12 ? Buffer.from(row, 'utf8').toString('utf8') : row; }

// Render the chunk [o, e) of `stream`. Row 0 of every chunk after the first is the blank separator
// that sits between the previous chunk's last block and this chunk's first block (rowTurns -1).
function _renderChunk(fdOrStream, o, e, cols, tz, fileOps = transcriptSource.fileOps) {
  const stream = _asStream(fdOrStream, fileOps);
  const records = _parseRecords(stream.read(o, e - o, true));
  const turns = parseClaudeTranscript(records);
  // This chunk is the JSONL Claude wrote on THIS host, so the re-draw paints this host's own
  // bullet. `process.platform` is constant per
  // process, so the chunk cache key needs no platform field.
  // Same rule for the home directory a diff path outside the record's cwd is shown under
  // (`~/…`); `os.homedir()` is constant per process, so the cache key needs no home field either.
  const { rows, anchors, rowTurns, rowChrome } = renderClaudeTranscriptAnsi(turns, { cols, tzOffsetMinutes: tz, platform: process.platform, home: os.homedir() });
  const lead = o > 0 ? 1 : 0;
  const compact = _compactAnchor(turns, anchors);
  // Cached rows must not pin the parsed records: a row cut out of a 20 KB tool_result is a V8 SLICED
  // string that keeps its whole parent alive. A utf8 round trip copies each row into its own string.
  let outRows = rows.map(_ownString);
  let outTurns = rowTurns;
  let outChrome = rowChrome;
  if (lead) {
    outRows = [''].concat(outRows);
    outTurns = new Int32Array(rowTurns.length + 1);
    outTurns[0] = -1;
    outTurns.set(rowTurns, 1);
    // The prepended lead seam row is chrome-free (0) and every renderer row shifts by one, exactly
    // as `outTurns` does, so the two arrays stay index-aligned.
    outChrome = new Uint8Array(rowChrome.length + 1);
    outChrome[0] = 0;
    outChrome.set(rowChrome, 1);
  }
  // Which renderer turn drew each row, resolved once at render time (same length as `outRows`, lead seam row
  // included). The client's seam join reads this instead of diffing row text. A renderer-marked chrome row
  // (a prompt's own image gutter rows) is 'chrome' whatever turn kind it rides on; everything else maps
  // by the turn itself (a skill-command turn is 'prompt'; everything else by its kind as before -- a blank
  // row is still 'blank', historyRowKindOfTurn tests blank first).
  const rowKinds = outRows.map((row, ri) => {
    const turn = turns[outTurns[ri]];
    return outChrome[ri] ? 'chrome' : historyRowKindOfTurn(turn?.kind, row, turn);
  });
  // turn index -> prompt text for every turn the renderer prints as a prompt band (kind 'prompt'); a turn
  // whose text cleans to nothing is not a mark. Row-to-turn lookups use `rowTurns`. A SKILL
  // invocation is a prompt band too (`❯ /design-doc args`) even though its turn kind is 'command' -- a builtin
  // (no `skill` bit) is not, so `/compact` never governs the Term header.
  const promptTurns = new Map();
  turns.forEach((turn, index) => {
    if (!turn) return;
    if (turn.kind === 'command') {
      if (turn.skill !== true) return;
      const text = historyPromptText(`/${turn.name}${turn.args ? ' ' + turn.args : ''}`);
      if (text !== null) promptTurns.set(index, text);
      return;
    }
    if (turn.kind !== 'prompt') return;
    let text = historyPromptText(turn.text, { images: turn.images });
    // A relayed <agent-message ...> prompt is drawn as a prompt row but the cleaner strips hyphenated-tag
    // envelopes whole: keep its body by dropping only the tags.
    if (text === null) text = historyPromptText(String(turn.text || '').replace(/<\/?[a-zA-Z][\w-]*(?:\s[^>]*)?>/g, ' '), { images: turn.images });
    if (text !== null) promptTurns.set(index, text);
  });
  return {
    o, e, rows: outRows, rowTurns: outTurns, rowKinds, promptTurns, bytes: e - o,
    compact: compact ? { rowIndex: compact.rowIndex + lead, itemId: compact.itemId } : null,
  };
}

function _loadChunk(ctx, o, e) {
  const key = _cacheKey(ctx, o, e, ctx.cols, ctx.tz);
  const hit = _cache.get(key);
  if (hit) { _cache.delete(key); _cache.set(key, hit); return hit; }
  const entry = _renderChunk(ctx.stream, o, e, ctx.cols, ctx.tz);
  // The tail chunk grows with the file: drop its superseded smaller-`e` renders of the same start.
  for (const [k, v] of _cache) if (v.o === o && v.e < e && k.startsWith(`${ctx.path}\0${ctx.d}\0${o}\0`)) _cache.delete(k);
  _cacheSet(key, entry);
  return entry;
}

// ---------------------------------------------------------------- page assembly

// Keep [from, to) rows within `cap` bytes (row text + '\n'), dropping from the `drop` side; always >= 1 row.
function _capRowsByBytes(rows, cap, drop, from = 0, to = rows.length) {
  let bytes = 0;
  for (let i = from; i < to; i++) bytes += Buffer.byteLength(rows[i], 'utf8') + 1;
  while (bytes > cap && to - from > 1) {
    if (drop === 'oldest') { bytes -= Buffer.byteLength(rows[from], 'utf8') + 1; from += 1; }
    else { bytes -= Buffer.byteLength(rows[to - 1], 'utf8') + 1; to -= 1; }
  }
  return { from, to };
}

function _emptyResponse(state, reason, extra = {}) {
  return {
    ok: state !== 'source-missing', version: VERSION, source: 'transcript', rows: [], items: [],
    olderCursor: null, newerCursor: null, anchor: null, anchors: { compactBoundary: null },
    prompts: [], leadPrompt: null, leadPromptState: 'none',
    snapshot: extra.snapshot || null, state, reachedStart: true, reachedSnapshotTail: true,
    // Hoisted to the top level so a client-side refusal toast can read `body.reason` directly.
    reason,
    coverage: { totalRows: extra.totalRows === undefined ? 0 : extra.totalRows, complete: true, reason },
    meta: { actualBytesRead: 0, returnedBytes: 0, reason },
  };
}

function _openSegment(fileOps, file, { optional }) {
  let fd;
  try { fd = fileOps.openSync(file, 'r'); } catch (error) {
    if (optional && error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
  try {
    const stat = fileOps.fstatSync(fd);
    return { fd, path: file, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs), dev: String(stat.dev), ino: String(stat.ino) };
  } catch (error) { fileOps.closeSync(fd); throw error; }
}

// End of the last complete record of the MAIN file, as a stream offset (bakSize when it has none).
function _completeEnd(stream, mainStart) {
  let hi = stream.total;
  while (hi > mainStart) {
    const k = Math.floor((hi - 1) / BLOCK_BYTES);
    const lo = k * BLOCK_BYTES;
    const blk = stream.block(k);
    const idx = blk.lastIndexOf(0x0a, hi - lo - 1);
    if (idx >= 0) return Math.max(mainStart, lo + idx + 1);
    hi = lo;
  }
  return mainStart;
}

function getClaudeTranscriptFileWindow(sources, options = {}, fileOps = transcriptSource.fileOps) {
  if (options.shouldCancel?.()) throw _cancelled();
  const sessionId = String(options.sessionId || '').trim();
  if (!sessionId) throw new TypeError('sessionId is required');
  const source = _selectSource(sources);
  if (!source) return _emptyResponse('source-missing', 'no-main-transcript');
  const cols = Math.max(1, Math.min(1000, Math.floor(Number(options.cols) || 120)));
  const maxRows = Math.max(1, Math.min(MAX_ROWS, Math.floor(Number(options.maxRows) || 50)));
  const filePath = String(source.jsonl_path);
  const tz = Number.isInteger(options.tzOffsetMinutes) ? options.tzOffsetMinutes : -new Date().getTimezoneOffset();

  const segs = [];
  try {
    let main;
    try { main = _openSegment(fileOps, filePath, { optional: false }); } catch (error) {
      if (error && error.code === 'ENOENT') return _emptyResponse('source-missing', 'source-missing');
      throw error;
    }
    // The bak is the OLDER half of the stream: opened after main only so a missing main never leaks an fd.
    segs.push(main);
    if (isMainTranscriptPath(filePath)) {
      const bak = _openSegment(fileOps, `${filePath}.bak`, { optional: true });
      if (bak && _isPrefixCopy(fileOps, bak, main)) fileOps.closeSync(bak.fd); // same bytes as main's head: chaining would render it twice
      else if (bak) segs.unshift(bak);
    }
    return _serve(segs, fileOps, { sessionId, filePath, cols, maxRows, tz, options });
  } finally {
    for (const seg of segs) {
      try { fileOps.closeSync(seg.fd); } catch (error) { if (!error || error.code !== 'EBADF') throw error; }
    }
  }
}

// Claude sometimes BACKS UP the file and keeps appending to main: the `.bak` is then a byte-prefix
// copy of main and chaining it would render the whole pre-backup history twice. (After a compaction
// that rewrites main, the bak differs and IS chained.) Prefix test: bak fits inside main and its first
// and last min(4096, size) bytes equal main's bytes at the same offsets.
function _isPrefixCopy(fileOps, bak, main) {
  if (bak.size > main.size) return false;
  const n = Math.min(4096, bak.size);
  if (n === 0) return true;
  const same = (pos) => {
    const a = Buffer.alloc(n); const b = Buffer.alloc(n);
    return fileOps.readSync(bak.fd, a, 0, n, pos) === n && fileOps.readSync(main.fd, b, 0, n, pos) === n && a.equals(b);
  };
  return same(0) && same(bak.size - n);
}

// Text of the prompt-band turn (a plain `prompt`, or a skill-invocation `command`) whose FIRST row is row
// `ri` of `chunk`, else null.
function _promptMarkAt(chunk, ri) {
  const t = chunk.rowTurns[ri];
  if (t < 0 || !chunk.promptTurns.has(t)) return null;
  if (ri > 0 && chunk.rowTurns[ri - 1] === t) return null; // not the turn's first row
  return chunk.promptTurns.get(t);
}

// Prompt marks for the page [gs, ge) of the flat row list addressed by `where[g] = [chunkIndex, rowInChunk]`.
// A mark is the FIRST row of a rendered prompt-band turn (a plain prompt, or a skill-invocation command).
// `leadPrompt` is the nearest such first row above gs, searched
// through ALL composed chunks. A chunk starts at a turn-start record, but that record is not always a prompt turn
// and a page can begin on the chunk's seam row or on its first prompt row, so the governing prompt can lie in an
// OLDER chunk: `loadOlder()` (bounded by the request's chunk budget) supplies those, newest first, or null.
// Nothing found and the stream start reached: 'none'; the budget ran out first: 'unknown'.
function _promptMarks(chunks, where, gs, ge, loadOlder) {
  const prompts = [];
  for (let g = gs; g < ge; g++) {
    const [ci, ri] = where[g];
    const text = _promptMarkAt(chunks[ci], ri);
    if (text !== null) prompts.push({ row: g - gs, text });
  }
  for (let g = gs - 1; g >= 0; g--) {
    const [ci, ri] = where[g];
    const text = _promptMarkAt(chunks[ci], ri);
    if (text !== null) return { prompts, leadPrompt: { text, rowsAbove: gs - g }, leadPromptState: 'found' };
  }
  let reachedStart = chunks[0].o === 0;
  let offset = 0; // rows held by the older chunks examined so far
  while (!reachedStart) {
    const older = loadOlder();
    if (!older) return { prompts, leadPrompt: null, leadPromptState: 'unknown' };
    offset += older.rows.length;
    for (let ri = older.rows.length - 1; ri >= 0; ri--) {
      const text = _promptMarkAt(older, ri);
      if (text !== null) return { prompts, leadPrompt: { text, rowsAbove: gs + offset - ri }, leadPromptState: 'found' };
    }
    reachedStart = older.o === 0;
  }
  return { prompts, leadPrompt: null, leadPromptState: 'none' };
}

function _serve(segs, fileOps, { sessionId, filePath, cols, maxRows, tz, options }) {
  const main = segs[segs.length - 1];
  const bakSize = segs.length > 1 ? segs[0].size : 0;
  const stream = _makeStream(segs, fileOps, { shouldCancel: options.shouldCancel });
  const total = stream.total;
  const snapshot = { size: total, mtimeMs: main.mtimeMs };
  const E = _completeEnd(stream, bakSize);
  stream.limit = E;
  if (E === 0) return _emptyResponse('ready', '', { snapshot, totalRows: null });

  const pathDigest = _digest(filePath);
  const identity = _digest(`${segs.length > 1 ? `${segs[0].dev}:${segs[0].ino}:${bakSize}` : '-'}|${main.dev}:${main.ino}`, 12);
  const ctx = { stream, path: pathDigest, d: identity, cols, tz };
  const decoded = options.cursor ? decodeClaudeFileCursor(options.cursor, options.cursorSecret) : null;
  const cursorStale = !!(options.cursor && (!decoded || decoded.s !== sessionId || decoded.p !== pathDigest
    || decoded.c !== cols || decoded.d !== identity || decoded.t !== tz || decoded.e > E));
  const useCursor = !!decoded && !cursorStale;
  const direction = useCursor && options.direction === 'newer' ? 'newer' : 'older';

  let chunks = []; // contiguous, oldest first
  let loaded = 0;
  const load = (o, e) => { loaded += 1; return _loadChunk(ctx, o, e); };
  let gs; let ge; // global row indexes into the concatenation of `chunks`
  const rowsBefore = () => chunks.reduce((n, c) => n + c.rows.length, 0);

  if (!useCursor) {
    const tailStart = E <= chunkBytes ? 0 : _findTurnStartBefore(stream, E - chunkBytes);
    chunks = [load(tailStart, E)];
    while (rowsBefore() < maxRows && chunks[0].o > 0 && loaded < MAX_CHUNKS_PER_REQUEST) {
      chunks.unshift(load(_prevChunkStart(stream, chunks[0].o), chunks[0].o));
    }
    ge = rowsBefore();
    gs = Math.max(0, ge - maxRows);
  } else {
    // The cursor's chunk keeps its start; its end is re-derived only when it is no longer a boundary
    // (it was the tail when issued and the file has grown since).
    const e0 = _isBoundary(stream, decoded.e) ? decoded.e : _nextChunkEnd(stream, decoded.o);
    const first = load(decoded.o, e0);
    const at = Math.min(decoded.i, first.rows.length);
    chunks = [first];
    if (direction === 'older') {
      let avail = at;
      while (avail < maxRows && chunks[0].o > 0 && loaded < MAX_CHUNKS_PER_REQUEST) {
        const prev = load(_prevChunkStart(stream, chunks[0].o), chunks[0].o);
        chunks.unshift(prev);
        avail += prev.rows.length;
      }
      ge = rowsBefore() - (first.rows.length - at);
      gs = Math.max(0, ge - maxRows);
    } else {
      let avail = first.rows.length - at;
      while (avail < maxRows && chunks[chunks.length - 1].e < E && loaded < MAX_CHUNKS_PER_REQUEST) {
        const last = chunks[chunks.length - 1];
        const next = load(last.e, _nextChunkEnd(stream, last.e));
        chunks.push(next);
        avail += next.rows.length;
      }
      gs = at;
      ge = Math.min(rowsBefore(), gs + maxRows);
    }
  }

  // Flatten and byte-cap the slice (oldest side for older/newest requests, newest side for 'newer').
  const flat = [];
  const where = []; // per flat row: [chunkIndex, rowIndexInChunk]
  chunks.forEach((c, ci) => c.rows.forEach((row, ri) => { flat.push(row); where.push([ci, ri]); }));
  ({ from: gs, to: ge } = _capRowsByBytes(flat, PAGE_ROW_BYTES_CAP, direction === 'newer' ? 'newest' : 'oldest', gs, ge));

  const rows = flat.slice(gs, ge);
  // Position -> cursor: a position at the very end of a chunk that has a gathered successor is that
  // successor's row 0; a position at the end of the last gathered chunk stays (chunk, rows.length).
  const cursorAt = (g) => {
    let ci; let ri;
    if (g >= flat.length) { ci = chunks.length - 1; ri = chunks[ci].rows.length; }
    else { [ci, ri] = where[g]; }
    const c = chunks[ci];
    return { s: sessionId, p: pathDigest, d: identity, c: cols, t: tz, o: c.o, e: c.e, i: ri };
  };
  const reachedStart = gs === 0 && chunks[0].o === 0;
  const lastChunk = chunks[chunks.length - 1];
  const reachedSnapshotTail = ge >= flat.length && lastChunk.e >= E;
  const olderCursor = reachedStart ? null : encodeClaudeFileCursor(cursorAt(gs), options.cursorSecret);
  const newerCursor = reachedSnapshotTail ? null : encodeClaudeFileCursor(cursorAt(ge), options.cursorSecret);

  // Turn metadata: ordinals are 0-based within THIS response; a blank seam row (rowTurns -1) continues
  // the turn above it (a leading one is its own ordinal 0, not a turn start).
  const pathTag = pathDigest;
  const items = [];
  let ord = -1; let prevKey = null;
  for (let g = gs; g < ge; g++) {
    const [ci, ri] = where[g];
    const chunk = chunks[ci];
    const t = chunk.rowTurns[ri];
    let turnStart = false;
    if (t === -1) {
      if (prevKey === null) { ord = 0; prevKey = 'seam'; }
    } else {
      const key = `${ci}:${t}`;
      if (key !== prevKey) { ord += 1; turnStart = true; prevKey = key; }
    }
    items.push({ id: `${pathTag}:${chunk.o}:${ri}`, content: flat[g], turn: ord, turnStart, kind: chunk.rowKinds[ri] });
  }

  let oldest = chunks[0];
  const loadOlder = () => {
    if (oldest.o <= 0 || loaded >= MAX_CHUNKS_PER_REQUEST) return null;
    oldest = load(_prevChunkStart(stream, oldest.o), oldest.o);
    return oldest;
  };
  const { prompts, leadPrompt, leadPromptState } = _promptMarks(chunks, where, gs, ge, loadOlder);

  const tailChunk = lastChunk.e >= E ? lastChunk : null; // anchors come from the tail chunk only
  const compact = tailChunk ? tailChunk.compact : null;
  const compactCursor = compact
    ? encodeClaudeFileCursor({ s: sessionId, p: pathDigest, d: identity, c: cols, t: tz, o: tailChunk.o, e: tailChunk.e, i: compact.rowIndex }, options.cursorSecret)
    : null;

  const first = rows.length ? where[gs][0] : 0;
  const last = rows.length ? where[ge - 1][0] : chunks.length - 1;
  return {
    ok: true, version: VERSION, source: 'transcript', rows, items,
    olderCursor, newerCursor,
    prompts, leadPrompt, leadPromptState,
    anchor: rows.length ? { itemId: items[0].id, fragmentOffset: 0, cursor: olderCursor } : null,
    anchors: { compactBoundary: compact ? { cursor: compactCursor, itemId: compact.itemId } : null },
    snapshot,
    state: 'ready', reachedStart, reachedSnapshotTail,
    ...(cursorStale ? { cursorStale: true } : {}),
    coverage: { totalRows: null, sourcePosition: { kind: 'bytes', total, start: chunks[first].o, end: chunks[last].e, above: rows.length ? where[gs][1] : 0 }, complete: false, reason: '' },
    meta: { actualBytesRead: stream.bytesRead, returnedBytes: Buffer.byteLength(rows.join('\n'), 'utf8'), reason: '', cols },
  };
}

module.exports = {
  VERSION,
  isClaudeFileCursor,
  encodeClaudeFileCursor,
  decodeClaudeFileCursor,
  getClaudeTranscriptFileWindow,
  isMainTranscriptPath,
  _internal: {
    _selectSource, _findTurnStartBefore, _renderChunk, _capRowsByBytes, _cache, _cacheKey, _cacheSet,
    get CHUNK_BYTES() { return chunkBytes; },
    MAX_CHUNKS_PER_REQUEST, CACHE_BYTES_LIMIT, PAGE_ROW_BYTES_CAP,
    KIND_OF_TURN, historyRowKindOfTurn,
    // Test-only: shrink CHUNK_BYTES so a small fixture spans many chunks. Also empties the cache.
    _setChunkBytes(n) { chunkBytes = Math.max(256, Math.floor(Number(n)) || DEFAULT_CHUNK_BYTES); _cache.clear(); },
  },
};

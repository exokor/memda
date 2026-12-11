'use strict';

// Bounded, descriptor-fenced fallback for a Codex rollout that has not yet been
// projected into transcript_events.  Keep this separate from the legacy SQLite
// pager: its cursor is deliberately a different, signed family.
const crypto = require('node:crypto');
const transcriptSource = require('./transcript-source');
const { readRawHistoryBlock, readCodexSessionHeader } = require('./raw-history-block');
const { _internal: { charWidth } } = require('./codex-history-terminal-renderer');

const VERSION = 2;
// Semantic projection changes the meaning of unit/fragment offsets. Old raw
// envelope cursors must expire, even when the underlying source bytes match.
// raw-v3: fragment offsets index the TUI-parity rendered text of
// a unit, which depends on the column count, so the cursor also pins `c` (cols).
// raw-v4: rendered offsets change with the display lane, so raw-v3 expires.
const FAMILY = 'raw-v4';
const LEGACY_FAMILIES = new Set(['raw-v2', 'raw-v3']);
const BLOCK_BYTES = 32_768;
const MAX_ROWS = 500;
const MAX_BYTES = 256 * 1024;
const MAX_CURSOR_BYTES = 16 * 1024;
// A request keeps consuming blocks until it holds maxRows rows or has read maxBytes; this bounds
// the work when many consecutive blocks hold only hidden record kinds.
const MAX_FILL_BLOCKS = 16;
const MAX_EMPTY_RUN_BLOCKS = 256; // While no row is collected a fill keeps consuming up to 256 × BLOCK_BYTES = 8 MiB of hidden records before answering an empty page
// leadPrompt: when no loaded unit before the page holds a prompt, scan this many EARLIER blocks (2 MiB) for one.
const LEAD_SCAN_MAX_BLOCKS = 64;
// Per-process LRU of scan answers. A page inside one long turn would otherwise re-scan the same blocks on every
// request. Key: source fences + block; value: the nearest prompt at or before the END of that block ({state:'found',text}
// or {state:'none'}). 'unknown' is never stored. A changed fence changes the key, so an entry is never reused for other bytes.
const LEAD_MEMO_MAX_ENTRIES = 512;
const leadMemo = new Map();
function leadMemoGet(key) {
  const hit = leadMemo.get(key);
  if (hit) { leadMemo.delete(key); leadMemo.set(key, hit); }
  return hit;
}
function leadMemoSet(key, value) {
  leadMemo.delete(key);
  leadMemo.set(key, value);
  while (leadMemo.size > LEAD_MEMO_MAX_ENTRIES) leadMemo.delete(leadMemo.keys().next().value);
}
const SGR_OR_CODEPOINT_RE = /\u001b\[[0-9;]*m|[\s\S]/gu;

function digest(value, length = 20) { return crypto.createHash('sha256').update(Buffer.isBuffer(value) ? value : String(value)).digest('hex').slice(0, length); }
function sign(body, secret) {
  if (!secret || Buffer.byteLength(secret) < 32) throw new TypeError('cursorSecret must contain at least 32 bytes');
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}
function encodeRawCodexHistoryCursor(value, secret) {
  const body = Buffer.from(JSON.stringify({ v: VERSION, k: FAMILY, ...value })).toString('base64url');
  return `${body}.${sign(body, secret)}`;
}
function decodeRawCodexHistoryCursor(raw, secret) {
  raw = String(raw || '');
  if (!raw || raw.length > MAX_CURSOR_BYTES) return null;
  const pivot = raw.lastIndexOf('.'); if (pivot < 1) return null;
  const actual = Buffer.from(raw.slice(pivot + 1)); const expected = Buffer.from(sign(raw.slice(0, pivot), secret));
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const v = JSON.parse(Buffer.from(raw.slice(0, pivot), 'base64url').toString('utf8'));
    if (!v || v.v !== VERSION || v.k !== FAMILY || !v.s || !Array.isArray(v.q)
      || !Number.isInteger(v.x) || !Number.isInteger(v.b) || !Number.isInteger(v.u) || !Number.isInteger(v.f) || !Number.isInteger(v.c)) return null;
    return v;
  } catch { return null; }
}
function isRawCodexHistoryCursor(raw) {
  raw = String(raw || ''); if (!raw || raw.length > MAX_CURSOR_BYTES) return false;
  const body = raw.split('.', 1)[0];
  try { const k = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))?.k; return k === FAMILY || LEGACY_FAMILIES.has(k); } catch { return false; }
}

function sourceFence(row, fileOps) {
  let fd;
  try {
    fd = fileOps.openSync(String(row.jsonl_path), 'r');
    const stat = fileOps.fstatSync(fd);
    if (!stat.isFile()) return null;
    const end = stat.size;
    const n = Math.min(128, end); const tail = Buffer.alloc(n);
    if (n) fileOps.readSync(fd, tail, 0, n, end - n);
    return { p: digest(row.jsonl_path), d: String(stat.dev), i: String(stat.ino), e: end,
      m: Math.floor(stat.mtimeMs), c: Math.floor(stat.ctimeMs), t: digest(tail) };
  } catch { return null; } finally { if (fd !== undefined) fileOps.closeSync(fd); }
}
function sameFence(fd, fence, fileOps) {
  try {
    const s = fileOps.fstatSync(fd); if (!s.isFile() || String(s.dev) !== fence.d || String(s.ino) !== fence.i || s.size < fence.e) return false;
    // An append is harmless, but same-size rewrite / replacement is not.
    if (s.size === fence.e && (Math.floor(s.mtimeMs) !== fence.m || Math.floor(s.ctimeMs) !== fence.c)) return false;
    const n = Math.min(128, fence.e); const tail = Buffer.alloc(n);
    if (n) fileOps.readSync(fd, tail, 0, n, fence.e - n);
    return digest(tail) === fence.t;
  } catch { return false; }
}
function normalizeSources(sources) {
  if (!Array.isArray(sources) || sources.length > 16 || sources.some(row => !row || !String(row.jsonl_path || '') || String(row.provider || '').toLowerCase() !== 'codex')) throw new TypeError('raw Codex sources must be 1..16 trusted Codex files');
  return sources;
}
function base(state, generation, reason = '') {
  return { ok: state === 'ready' || state === 'empty', version: VERSION, source: 'transcript', rows: [], items: [],
    prompts: [], leadPrompt: null, leadPromptState: 'unknown',
    olderCursor: null, newerCursor: null, anchor: null, snapshot: { generation }, state,
    reachedStart: state === 'empty', reachedSnapshotTail: state === 'empty',
    coverage: { sourceId: generation, generation, indexedStart: null, indexedEnd: null, totalRows: null, complete: state === 'ready' || state === 'empty', reason },
    meta: { actualBytesRead: 0, returnedBytes: 0, reason } };
}
// The kind of a history row for the raw Codex lane. A COPY of
// lib/transcript-history-window.js's `historyRowKindOfRole` (the table lane's): that module requires this one, so
// requiring it back would be a cycle. Keep the two in step -- tests/transcript-history-api.test.js asserts they
// agree. `role` here is the unit's raw role, BEFORE this file's `|| 'system'` display default, so a role-less
// unit is 'text' (verbatim provider text), never 'tool'.
function historyRowKindOfRole(role, content) {
  if (content === '') return 'blank';
  const value = String(role || '');
  if (value === 'user') return 'prompt';
  if (value === 'assistant' || value === '') return 'text';
  return 'tool';
}
// Only a `text`/`prompt` row is evidence -- a twin member that also owes
// coverage. The Codex TUI's own compact-boundary and turn-separator cells are content the transcript holds
// (the re-draw of the rollout's own events), so they are evidence, not tool chrome. Classified NARROWLY by
// `metadata.kind`: every other `system` cell (a tool call, reasoning, a placeholder) stays `tool` and
// transparent, so this never promotes a tool row. Everywhere else a role of '' already maps to `text`.
const EVIDENCE_CELL_KINDS = new Set(['compact_boundary', 'turn_separator']);
function rowOf(unit, sourceDigest, blockIndex, unitIndex, start, end, content, terminator) {
  // `kind` survives every later item reshaping in this file as a plain spread field (the `_unit`/`_seg`
  // destructuring at `_getRawCodexHistoryWindow` and the `cleanItems` map both carry the rest object).
  const evidence = EVIDENCE_CELL_KINDS.has(unit.metadata?.kind);
  const kind = historyRowKindOfRole(evidence ? '' : unit.role, content);
  return { id: `${sourceDigest}:${blockIndex}:${unit.start}:${unit.ordinal}`, revision: `${unit.end}:${unit.representation}`,
    fragmentStart: start, fragmentEnd: end, content, terminator, kind,
    provenance: { provider: 'codex', role: unit.role || 'system',
      representation: unit.representation === 'rendered' ? 'semantic' : (unit.representation || 'raw-provider-record'),
      fidelity: unit.representation === 'semantic' || unit.representation === 'rendered' ? 'full' : 'raw-record' }, _unit: unitIndex };
}
// A rendered unit is already TUI-parity rows that fit `cols`: one row per '\n'. Only a row longer than
// maxRowBytes (a zero-width run, a very wide terminal) is cut, at SGR / codepoint boundaries.
function wrapRendered(unit, sourceDigest, blockIndex, unitIndex, bytes, from, to, maxRowBytes) {
  const out = []; let offset = from;
  const lines = bytes.subarray(from, to).toString('utf8').split('\n');
  lines.forEach((line, index) => {
    const terminated = index < lines.length - 1;
    if (!terminated && line === '') return;
    let chunk = ''; let chunkBytes = 0; let chunkStart = offset;
    const flush = (terminator) => {
      const end = chunkStart + chunkBytes + (terminator ? 1 : 0);
      out.push(rowOf(unit, sourceDigest, blockIndex, unitIndex, chunkStart, end, chunk, terminator));
      chunkStart = end; chunk = ''; chunkBytes = 0;
    };
    for (const token of line.match(SGR_OR_CODEPOINT_RE) || []) {
      const size = Buffer.byteLength(token);
      if (chunk && chunkBytes + size > maxRowBytes) flush('');
      chunk += token; chunkBytes += size;
    }
    flush(terminated ? '\n' : '');
    offset = chunkStart;
  });
  return out;
}
function wrap(unit, sourceDigest, blockIndex, unitIndex, cols, from = 0, to = Infinity, maxRowBytes = 512) {
  const bytes = Buffer.from(String(unit.text || ''));
  from = Math.max(0, from);
  to = Math.min(bytes.length, to);
  if (from >= to || (from < bytes.length && (bytes[from] & 0xc0) === 0x80)
      || (to < bytes.length && (bytes[to] & 0xc0) === 0x80)) return [];
  if (unit.representation === 'rendered') return wrapRendered(unit, sourceDigest, blockIndex, unitIndex, bytes, from, to, maxRowBytes);
  let offset = from; const out = [];
  let line = ''; let width = 0; let start = offset; let lineBytes = 0;
  const flush = (terminator = '') => { out.push(rowOf(unit, sourceDigest, blockIndex, unitIndex, start, offset, line, terminator)); line = ''; width = 0; lineBytes = 0; start = offset; };
  for (const ch of bytes.subarray(from, to).toString('utf8')) {
    const size = Buffer.byteLength(ch); const code = ch.codePointAt(0);
    const safe = ch === '\t' ? '    ' : ((code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) ? '�' : ch);
    const cw = ch === '\t' ? 4 : Math.max(0, charWidth(safe.codePointAt(0)));
    if (ch === '\n') { offset += size; flush('\n'); continue; }
    const safeBytes = Buffer.byteLength(safe);
    if (line && (width + cw > cols || lineBytes + safeBytes > maxRowBytes)) flush();
    line += safe; width += cw; lineBytes += safeBytes; offset += size;
  }
  if (line || !out.length) flush();
  return out;
}
function expired(generation, reason) { return { ...base('cursor-expired', generation, reason), ok: false, reachedStart: false, reachedSnapshotTail: false, coverage: { ...base('cursor-expired', generation, reason).coverage, complete: false } }; }

function getRawCodexHistoryWindow(sources, options = {}, fileOps = transcriptSource.fileOps) {
  if (options.shouldCancel?.()) { const error = new Error('transcript history read cancelled'); error.code = 'CTM_READ_POOL_REQUEST_CANCELLED'; throw error; }
  const originalFileOps = fileOps;
  let totalBytesRead = 0;
  fileOps = { ...fileOps, readSync(...args) { const count = originalFileOps.readSync(...args); totalBytesRead += Math.max(0, Number(count) || 0); return count; } };
  const rows = normalizeSources(sources); const sessionId = String(options.sessionId || '');
  if (!sessionId) throw new TypeError('sessionId is required');
  const seekRequested = Object.prototype.hasOwnProperty.call(options, 'seekRatio');
  const anchorRequested = options.anchorItemId !== undefined || options.anchorFragmentOffset !== undefined;
  const maxRows = Math.max(1, Math.min(MAX_ROWS, Number(options.maxRows) || 50)); const maxBytes = Math.max(4096, Math.min(MAX_BYTES, Number(options.maxBytes) || 65536)); const cols = Math.max(1, Math.min(1000, Number(options.cols) || 120));
  const maxRowBytes = Math.max(64, Math.floor(maxBytes / 8));
  const cliVersion = String(options.cliVersion || '');
  const tzOffsetMinutes = Number.isFinite(options.tzOffsetMinutes) ? options.tzOffsetMinutes : 0; // minutes east of UTC; only the turn separator reads it
  const decoded = options.cursor ? decodeRawCodexHistoryCursor(options.cursor, options.cursorSecret) : null;
  if (options.cursor && !decoded) return expired('none', 'invalid-cursor');
  if (seekRequested && (typeof options.seekRatio !== 'number' || !Number.isFinite(options.seekRatio)
      || options.seekRatio < 0 || options.seekRatio > 1 || options.direction !== 'around'
      || !decoded || anchorRequested || decoded.s !== sessionId
      || String(decoded.p || '') !== String(options.provider || ''))) return expired('none', 'seek-invalid');
  let fences;
  if (decoded) {
    if (decoded.s !== sessionId || String(decoded.p || '') !== String(options.provider || '')) return expired('none', 'cursor-scope-invalid');
    fences = decoded.q;
    if (fences.length !== rows.length || fences.some((f, i) => f.p !== digest(rows[i].jsonl_path))) return expired('none', 'source-rewritten');
  } else fences = rows.map(row => sourceFence(row, fileOps));
  if (!rows.length) return base('source-missing', 'missing', 'no-source');
  if (fences.some(f => !f)) return base('source-missing', 'missing', 'source-unreadable');
  const generation = digest(FAMILY + '|' + fences.map(f => `${f.p}:${f.d}:${f.i}:${f.e}`).join('|'));
  const sourceStarts = fences.reduce((starts, fence) => { starts.push((starts.at(-1) || 0) + fence.e); return starts; }, [0]);
  const sourceTotal = sourceStarts.at(-1);
  const lastNonemptySource = fences.reduce((last, fence, index) => fence.e > 0 ? index : last, -1);
  const seekCursor = encodeRawCodexHistoryCursor({ s: sessionId, p: String(options.provider || ''), q: fences, c: cols, x: 0, b: 0, u: 0, f: 0 }, options.cursorSecret);
  const mtimeMs = Math.max(0, ...fences.map(f => f.m)); // the newest source file's mtime: the client's join proof dates painted rows against it
  const withSourcePosition = (response, start = 0, end = start) => ({ ...response, seekCursor, snapshot: { ...response.snapshot, mtimeMs },
    coverage: { ...response.coverage, // `above` 0: `start` is the first returned row's own mapped byte offset (inside its unit, in proportion to the
    // fragment), so no unread rows remain inside the chunk `start` names; the byte ratio already covers the rest.
    sourcePosition: { kind: 'bytes', total: sourceTotal, start, end, above: 0 } } });
  if (fences.every((fence) => fence.e === 0)) {
    const response = withSourcePosition(base('empty', generation));
    return Buffer.byteLength(JSON.stringify(response)) <= maxBytes ? response
      : { ...base('retryable-error', generation, 'response-budget-too-small'), ok: false,
        reachedStart: false, reachedSnapshotTail: false,
        coverage: { ...base('retryable-error', generation, 'response-budget-too-small').coverage, complete: false } };
  }
  // Cheap fence probes: no content scan and no path comes from the cursor.
  for (let i = 0; i < rows.length; i += 1) {
    let fd;
    try {
      fd = fileOps.openSync(rows[i].jsonl_path, 'r');
      if (!sameFence(fd, fences[i], fileOps)) return expired(generation, 'source-rewritten');
    } catch {
      return expired(generation, 'source-rewritten');
    } finally {
      if (fd !== undefined) fileOps.closeSync(fd);
    }
  }
  let direction = ['older', 'newer', 'around'].includes(options.direction) ? options.direction : 'older';
  if (direction === 'around' && !decoded && options.anchorItemId == null) direction = 'older';
  let sourceIndex = decoded ? decoded.x : (direction === 'older' ? lastNonemptySource : 0);
  let blockIndex = decoded ? decoded.b : (direction === 'older' ? Math.max(0, Math.ceil(fences[sourceIndex].e / BLOCK_BYTES) - 1) : 0);
  let unitIndex = decoded ? decoded.u : (direction === 'older' ? Number.MAX_SAFE_INTEGER : 0); let offset = decoded ? decoded.f : (direction === 'older' ? Number.MAX_SAFE_INTEGER : 0);
  if (seekRequested) {
    const target = Math.floor(sourceTotal * options.seekRatio);
    sourceIndex = options.seekRatio === 1 ? lastNonemptySource : sourceStarts.findIndex((end) => end > target) - 1;
    const sourceStart = sourceStarts[sourceIndex];
    const local = options.seekRatio === 1 ? fences[sourceIndex].e : target - sourceStart;
    blockIndex = options.seekRatio === 1 ? Math.max(0, Math.ceil(local / BLOCK_BYTES) - 1) : Math.floor(local / BLOCK_BYTES);
    unitIndex = options.seekRatio === 1 ? Number.MAX_SAFE_INTEGER : 0;
    offset = options.seekRatio === 1 ? Number.MAX_SAFE_INTEGER : 0;
    direction = options.seekRatio === 1 ? 'older' : 'newer';
  }
  if (direction === 'around') { if (!decoded || options.anchorItemId == null || !Number.isSafeInteger(Number(options.anchorFragmentOffset))) return expired(generation, 'anchor-invalid'); sourceIndex = decoded.x; blockIndex = decoded.b; unitIndex = decoded.u; offset = Number(options.anchorFragmentOffset); }
  if (sourceIndex < 0 || sourceIndex >= rows.length || blockIndex < 0) return expired(generation, 'cursor-position-invalid');

  // ---- block navigation over the pinned source list (empty sources are skipped) ----
  const lastBlockOf = (source) => Math.max(0, Math.ceil(fences[source].e / BLOCK_BYTES) - 1);
  const prevBlockOf = (seg) => {
    if (seg.blockIndex > 0) return { x: seg.sourceIndex, b: seg.blockIndex - 1 };
    for (let x = seg.sourceIndex - 1; x >= 0; x -= 1) if (fences[x].e > 0) return { x, b: lastBlockOf(x) };
    return null;
  };
  // `item` (optional) is the last returned row: a record that crosses the seam is owned by its start
  // block, so the block after the visible end is the next one to read.
  const nextBlockOf = (seg, item) => {
    const visibleEnd = Math.max(seg.block.end, item ? Number(segments[item._seg].block.units[item._unit]?.end || 0) : 0);
    if (visibleEnd < fences[seg.sourceIndex].e) return { x: seg.sourceIndex, b: seg.blockIndex + 1 };
    for (let x = seg.sourceIndex + 1; x < rows.length; x += 1) if (fences[x].e > 0) return { x, b: 0 };
    return null;
  };
  const headers = new Map(); // source index -> { lane: 'items' | 'legacy', cwd }, read once per request
  const loadBlock = (x, b) => {
    let fd;
    try {
      if (options.shouldCancel?.()) {
        const error = new Error('transcript history read cancelled');
        error.code = 'CTM_READ_POOL_REQUEST_CANCELLED'; throw error;
      }
      fd = fileOps.openSync(rows[x].jsonl_path, 'r');
      if (!sameFence(fd, fences[x], fileOps)) return null;
      if (!headers.has(x)) headers.set(x, readCodexSessionHeader(fd, { snapshotEnd: fences[x].e, fileOps, shouldCancel: options.shouldCancel }));
      const block = readRawHistoryBlock(fd, {
        blockIndex: b, snapshotEnd: fences[x].e, blockBytes: BLOCK_BYTES, fileOps, shouldCancel: options.shouldCancel,
        render: { cols, cliVersion, cwd: headers.get(x).cwd, tzOffsetMinutes }, lane: headers.get(x).lane,
      });
      if (!sameFence(fd, fences[x], fileOps)) return null;
      return { sourceIndex: x, blockIndex: b, block, sourceDigest: fences[x].p };
    } catch (error) {
      if (error?.code === 'CTM_HISTORY_SOURCE_CHANGED') return null;
      throw error;
    } finally { if (fd !== undefined) fileOps.closeSync(fd); }
  };

  // ---- fill: consume blocks in the requested direction until maxRows rows / maxBytes read / the edge ----
  const forward = direction !== 'older';
  const segments = []; let all = [];
  const tag = (rowsOf, seg) => rowsOf.map((row) => { row._seg = segments.indexOf(seg); return row; });
  let seg = loadBlock(sourceIndex, blockIndex);
  if (!seg) return expired(generation, 'source-rewritten');
  segments.push(seg);
  // A rendered unit's fragment offsets index text laid out at the cursor's cols; a partial offset cannot
  // be honoured at other cols (around re-anchors at the unit's start, older/newer expire).
  const colsChanged = !!decoded && decoded.c !== cols && !seekRequested;
  const renderedAt = (index) => seg.block.units[Math.min(index, seg.block.units.length - 1)]?.representation === 'rendered';
  if (colsChanged && direction !== 'around' && renderedAt(unitIndex) && offset !== 0 && offset !== Number.MAX_SAFE_INTEGER) return expired(generation, 'cols-changed');
  if (direction === 'older') {
    for (let i = 0; i <= Math.min(unitIndex, seg.block.units.length - 1); i += 1) {
      // Reflow can move visual line breaks across the signed byte boundary. Render
      // its exact prefix, including a short last line, rather than dropping it.
      all.push(...tag(wrap(seg.block.units[i], seg.sourceDigest, seg.blockIndex, i, cols, 0,
        i === unitIndex ? offset : Infinity, maxRowBytes), seg));
    }
  } else if (direction === 'around') {
    const anchorUnit = seg.block.units.findIndex(unit => `${seg.sourceDigest}:${seg.blockIndex}:${unit.start}:${unit.ordinal}` === options.anchorItemId);
    if (anchorUnit < 0) return expired(generation, 'anchor-invalid');
    unitIndex = anchorUnit;
    offset = colsChanged && seg.block.units[anchorUnit].representation === 'rendered' ? 0 : Number(options.anchorFragmentOffset);
    for (let i = unitIndex; i < seg.block.units.length; i += 1) all.push(...tag(wrap(seg.block.units[i], seg.sourceDigest, seg.blockIndex, i, cols, i === unitIndex ? offset : 0, Infinity, maxRowBytes), seg));
    if (!all.some(item => item.id === options.anchorItemId && item.fragmentStart === offset)) return expired(generation, 'anchor-invalid');
  } else {
    for (let i = Math.max(0, unitIndex); i < seg.block.units.length; i += 1) {
      const from = i === unitIndex ? offset : 0;
      if (from >= Buffer.byteLength(seg.block.units[i].text || '')) continue;
      all.push(...tag(wrap(seg.block.units[i], seg.sourceDigest, seg.blockIndex, i, cols, from, Infinity, maxRowBytes), seg));
    }
  }
  // maxBytes budgets the source bytes CONSUMED (the logical blocks); readRawHistoryBlock also reads a
  // block of look-around each side to resolve record ownership, so counting raw reads would stop at ~3 blocks.
  const consumedBytes = () => segments.reduce((sum, one) => sum + (one.block.end - one.block.start), 0);
  while (all.length < maxRows && !(all.length && consumedBytes() >= maxBytes) && segments.length < (all.length ? MAX_FILL_BLOCKS : MAX_EMPTY_RUN_BLOCKS)) {
    const at = forward ? nextBlockOf(seg, all.at(-1)) : prevBlockOf(seg);
    if (!at) break;
    seg = loadBlock(at.x, at.b);
    if (!seg) return expired(generation, 'source-rewritten');
    segments.push(seg);
    const more = [];
    seg.block.units.forEach((unit, i) => more.push(...tag(wrap(unit, seg.sourceDigest, seg.blockIndex, i, cols, 0, Infinity, maxRowBytes), seg)));
    all = forward ? all.concat(more) : more.concat(all);
  }
  const chosen = direction === 'older' ? all.slice(-maxRows) : all.slice(0, maxRows);
  // Budget the complete response incrementally; buildResponse's exact check below is the backstop.
  const items = [];
  const baseBytes = Buffer.byteLength(JSON.stringify({ ...base('ready', generation), rows: [], items: [] })) + 96;
  let projected = baseBytes;
  for (const item of (direction === 'older' ? [...chosen].reverse() : chosen)) {
    const { _unit, _seg, ...wire } = item;
    projected += Buffer.byteLength(JSON.stringify(wire)) + Buffer.byteLength(JSON.stringify(item.content)) + 64;
    if (projected > maxBytes) break;
    items.push(item);
  }
  if (direction === 'older') items.reverse();
  const at = (item) => segments[item._seg];
  const position = (item, edge) => {
    if (!item) return null;
    const owner = at(item);
    if (edge === 'older' && item.fragmentStart === 0 && item._unit === 0) {
      const previous = prevBlockOf(owner);
      if (previous) return { x: previous.x, b: previous.b, u: Number.MAX_SAFE_INTEGER, f: Number.MAX_SAFE_INTEGER };
    }
    if (edge === 'newer' && item._unit === owner.block.units.length - 1 && item.fragmentEnd >= Buffer.byteLength(owner.block.units[item._unit]?.text || '')) {
      const following = nextBlockOf(owner, null);
      if (following) return { x: following.x, b: following.b, u: 0, f: 0 };
    }
    return { x: owner.sourceIndex, b: owner.blockIndex, u: item._unit, f: edge === 'older' ? item.fragmentStart : item.fragmentEnd };
  };
  const cursorAt = (pos) => pos && encodeRawCodexHistoryCursor({ s: sessionId, p: String(options.provider || ''), q: fences, c: cols, ...pos }, options.cursorSecret);
  const next = (item, edge) => cursorAt(position(item, edge));
  // ---- leadPrompt: the prompt governing items[0] (first row above it). Loaded units first, then a bounded scan ----
  const streamOrder = () => segments.slice().sort((a, b) => a.sourceIndex - b.sourceIndex || a.blockIndex - b.blockIndex);
  const lastPromptIn = (units) => { for (let i = units.length - 1; i >= 0; i -= 1) if (units[i].promptText) return units[i]; return null; };
  // Nearest prompt unit among every unit this request already loaded that starts before `first` (the unit holding
  // `first` counts only when `first` is one of its later rows). rowsAbove: rendered rows between the prompt's first
  // row and `first`; null when the prompt's first row was never materialized (it lies before this request's rows).
  const loadedLead = (first) => {
    const owner = at(first);
    let found = null;
    outer: for (const one of streamOrder()) {
      for (let i = 0; i < one.block.units.length; i += 1) {
        if (one === owner && i === first._unit) {
          if (first.fragmentStart > 0 && one.block.units[i].promptText) found = { one, i };
          break outer;
        }
        if (one.block.units[i].promptText) found = { one, i };
      }
    }
    if (!found) return null;
    const unit = found.one.block.units[found.i];
    const segIndex = segments.indexOf(found.one);
    const promptRow = all.findIndex(row => row._seg === segIndex && row._unit === found.i && row.fragmentStart === 0);
    const firstRow = all.indexOf(first);
    return { text: unit.promptText, rowsAbove: promptRow >= 0 && firstRow >= promptRow ? firstRow - promptRow : null };
  };
  const fenceKey = digest(JSON.stringify(fences), 32);
  const memoKey = (step) => `${fenceKey}\0${step.x}\0${step.b}`;
  let scanResult = null; // the scan starts below the earliest loaded block whatever items[0] is: computed once
  const scanLead = () => {
    if (scanResult) return scanResult;
    const visited = []; // keys of the blocks this call walked: they all share the answer once it is known
    const done = (result) => { for (const key of visited) leadMemoSet(key, result); return (scanResult = result); };
    let step = prevBlockOf(streamOrder()[0]);
    for (let scanned = 0; ; scanned += 1) {
      if (!step) return done({ state: 'none' }); // the stream start: no prompt precedes
      const hit = leadMemoGet(memoKey(step));
      if (hit) return done(hit);
      if (scanned >= LEAD_SCAN_MAX_BLOCKS) return (scanResult = { state: 'unknown' });
      const one = loadBlock(step.x, step.b); // polls shouldCancel before the block
      if (!one) return (scanResult = { state: 'unknown' });
      visited.push(memoKey(step));
      const found = lastPromptIn(one.block.units);
      if (found) return done({ state: 'found', text: found.promptText });
      step = prevBlockOf(one);
    }
  };
  const leadOf = (first) => {
    if (!first) return { leadPrompt: null, leadPromptState: 'unknown' };
    const loaded = loadedLead(first);
    if (loaded) return { leadPrompt: loaded, leadPromptState: 'found' };
    const scan = scanLead();
    return scan.state === 'found'
      ? { leadPrompt: { text: scan.text, rowsAbove: null }, leadPromptState: 'found' }
      : { leadPrompt: null, leadPromptState: scan.state };
  };
  // `marks`: 0 = rows only (the pre-existing response, byte for byte), 1 = + prompts, 2 = + leadPrompt. The prompt text is
  // presentation garnish: it must never cost a row or fail a request, so it is added only after the rows fit (below).
  const buildResponse = (marks = 0) => {
    const first = items[0]; const last = items.at(-1);
    const remainingOlder = !!first && (first.fragmentStart > 0 || first._unit > 0 || !!prevBlockOf(at(first)));
    const remainingNewer = !!last && (last.fragmentEnd < Buffer.byteLength(at(last).block.units[last._unit]?.text || '')
      || last._unit < at(last).block.units.length - 1 || !!nextBlockOf(at(last), last));
    // Turn ordinals are 0-based within this response. Rows ahead of the first user prompt are turn 0
    // (not a turn start); the first prompt after them opens turn 1.
    let turn = -1; let turnStart = false;
    let lastUnit = null;
    const prompts = [];
    const cleanItems = items.map(({ _unit, _seg, ...item }, index) => {
      const owner = segments[items[index]._seg];
      const unit = owner.block.units[_unit]; const textBytes = Buffer.byteLength(unit?.text || '');
      const unitStart = sourceStarts[owner.sourceIndex] + Number(unit?.start || 0);
      const unitBytes = Math.max(0, Number(unit?.end || 0) - Number(unit?.start || 0));
      const mapOffset = (fragment, round) => textBytes ? unitStart + Math[round](unitBytes * fragment / textBytes) : unitStart;
      if (unit !== lastUnit) {
        lastUnit = unit;
        turnStart = unit?.role === 'user' && unit?.metadata?.kind !== 'tool_result' && item.fragmentStart === 0;
        if (turnStart) turn += 1; else if (turn < 0) turn = 0;
      } else turnStart = false;
      if (turnStart && unit.promptText) prompts.push({ row: index, text: unit.promptText });
      return { ...item, turn, turnStart, sourceOffset: mapOffset(item.fragmentStart, 'floor'), sourceEndOffset: mapOffset(item.fragmentEnd, 'ceil') };
    });
    const anchorCursor = first && cursorAt({ x: at(first).sourceIndex, b: at(first).blockIndex, u: first._unit, f: first.fragmentStart });
    const sourceStart = cleanItems.length ? Math.min(...cleanItems.map(item => item.sourceOffset)) : sourceStarts[segments[0].sourceIndex] + segments[0].block.start;
    const sourceEnd = cleanItems.length ? Math.max(...cleanItems.map(item => item.sourceEndOffset)) : sourceStarts[segments[0].sourceIndex] + segments[0].block.end;
    return withSourcePosition({ ...base('ready', generation), rows: cleanItems.map(x => x.content), items: cleanItems,
      ...(marks >= 1 ? { prompts } : {}), ...(marks >= 2 ? leadOf(first) : {}),
      olderCursor: remainingOlder ? next(first, 'older') : null, newerCursor: remainingNewer ? next(last, 'newer') : null,
      anchor: first ? { itemId: first.id, fragmentOffset: first.fragmentStart, cursor: anchorCursor } : null,
      reachedStart: !remainingOlder, reachedSnapshotTail: !remainingNewer,
      meta: { actualBytesRead: totalBytesRead, returnedBytes: items.reduce((n, item) => n + Buffer.byteLength(item.content), 0), reason: '' } }, sourceStart, sourceEnd);
  };
  let response = buildResponse();
  for (let size = Buffer.byteLength(JSON.stringify(response)); items.length > 1 && size > maxBytes; size = Buffer.byteLength(JSON.stringify(response))) {
    const drop = Math.max(1, Math.min(items.length - 1, Math.ceil((size - maxBytes) / Math.max(1, size / items.length))));
    if (direction === 'older') items.splice(0, drop); else items.length -= drop;
    response = buildResponse();
  }
  if (Buffer.byteLength(JSON.stringify(response)) > maxBytes) {
    return { ...base('retryable-error', generation, 'response-budget-too-small'), ok: false,
      reachedStart: false, reachedSnapshotTail: false,
      coverage: { ...base('retryable-error', generation, 'response-budget-too-small').coverage, complete: false } };
  }
  // A block with only non-display records must still advance rather than claim an edge.
  if (!items.length && all.length) return base('retryable-error', generation, 'response-budget-too-small');
  if (!items.length) {
    // Every block consumed (up to MAX_EMPTY_RUN_BLOCKS while no row was collected) was hidden-only: hand back
    // cursors just past the oldest/newest one read, so the next request resumes after the hidden run it walked.
    const oldest = forward ? segments[0] : segments.at(-1); const newest = forward ? segments.at(-1) : segments[0];
    const older = prevBlockOf(oldest); const newer = nextBlockOf(newest, null);
    response.olderCursor = cursorAt(older && { ...older, u: Number.MAX_SAFE_INTEGER, f: Number.MAX_SAFE_INTEGER });
    response.newerCursor = cursorAt(newer && { ...newer, u: 0, f: 0 });
    response.reachedStart = !response.olderCursor; response.reachedSnapshotTail = !response.newerCursor;
  } else {
    // The rows fit: add the prompt marks only if they fit as well (prompts + lead, else prompts alone, else the
    // 'unknown' defaults the rows-only response already carries), so the text can never shrink a page or fail it.
    for (const marks of [2, 1]) {
      const marked = buildResponse(marks);
      if (Buffer.byteLength(JSON.stringify(marked)) <= maxBytes) { response = marked; break; }
    }
  }
  if (Buffer.byteLength(JSON.stringify(response)) > maxBytes) return base('retryable-error', generation, 'response-budget-too-small');
  return response;
}

module.exports = { FAMILY, BLOCK_BYTES, MAX_EMPTY_RUN_BLOCKS, encodeRawCodexHistoryCursor, decodeRawCodexHistoryCursor, isRawCodexHistoryCursor, getRawCodexHistoryWindow, historyRowKindOfRole };

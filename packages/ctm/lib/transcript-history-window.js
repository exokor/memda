'use strict';

// File-backed, snapshot-fenced transcript paging. This module deliberately has no server or
// worker-pool dependency: the same bounded query/fragment logic can run in a read-pool worker
// and in an isolated unit fixture. transcript_events is an index; source JSONL is consulted only
// for rows whose indexed content is an overflow preview.

const crypto = require('node:crypto');
const transcriptSource = require('./transcript-source');
const { _internal: { charWidth } } = require('./codex-history-terminal-renderer');
const RawCodexHistory = require('./raw-codex-history-window');
const ClaudeFileWindow = require('./claude-transcript-file-window');

const VERSION = 2;
const MAX_ROWS = 500;
const MAX_BYTES = 256 * 1024;
const MAX_COLS = 1000;
// Sixteen signed file fences exceed 4 KiB after base64 encoding. Keep a finite
// envelope large enough for the supported source count (matched by the API leaf).
const MAX_CURSOR_BYTES = 16 * 1024;
const MAX_SOURCES = 16;
const MAX_ANCHOR_ITEM_ID_BYTES = 1024;

function _hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function _provider(value) {
  return String(value || '').trim().toLowerCase().replace(/[_ ]+/g, '-');
}

// The table lane's (Codex/Memda) MAX_SOURCES-bounded row set. The Claude file lane never
// calls this -- it has exactly one source, found by selectMainClaudeTranscript below.
function _sourceRows(db, sessionId, provider) {
  if (!_hasTable(db, 'transcript_files')) return [];
  const rows = db.prepare(`SELECT jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,
      offset,status,last_error,parser_version,cursor_guard,mtime_ms
    FROM transcript_files
    WHERE (ctm_session_id=? OR agent_session_id=?) AND (?='' OR lower(provider)=?)
    ORDER BY jsonl_path LIMIT ?`).all(sessionId, sessionId, provider, provider, MAX_SOURCES + 1);
  if (rows.length > MAX_SOURCES) {
    const error = new Error(`transcript history source count exceeds ${MAX_SOURCES}`);
    error.code = 'CTM_HISTORY_TOO_MANY_SOURCES';
    throw error;
  }
  return rows.filter((row) => String(row.jsonl_path || '').trim());
}

// The Claude file lane renders exactly ONE row --
// never MAX_SOURCES-bounded like the table lane -- because a Claude session registers one
// transcript_files row per subagent transcript plus a `.jsonl.bak`; a real session can carry
// many such rows and _sourceRows above would throw CTM_HISTORY_TOO_MANY_SOURCES on all of
// them. Never throws on count; returns null when nothing matches (checked by the caller).
function selectMainClaudeTranscript(db, sessionId) {
  if (!_hasTable(db, 'transcript_files')) return null;
  return db.prepare(`SELECT jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size,
      offset, status, last_error, parser_version, cursor_guard, mtime_ms
    FROM transcript_files
    WHERE (ctm_session_id = ? OR agent_session_id = ?)
      AND lower(provider) = 'claude'
      AND jsonl_path NOT LIKE '%/subagents/%'
      AND lower(jsonl_path) NOT LIKE '%.bak'
    ORDER BY mtime_ms DESC, jsonl_path ASC
    LIMIT 1`).get(sessionId, sessionId) || null;
}

function _sourceIds(db, sessionId, sourceRows) {
  const ids = new Set([String(sessionId)]);
  for (const row of sourceRows) {
    if (row.agent_session_id) ids.add(String(row.agent_session_id));
    if (row.ctm_session_id) ids.add(String(row.ctm_session_id));
  }
  return [...ids].filter(Boolean);
}

function _digest(value, chars = 32) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, chars);
}

function _cursorTailGuardFd(fd, offset, fileOps) {
  const end = Math.max(0, Number(offset || 0));
  const length = Math.min(256, end);
  if (!length) return 'empty';
  const buffer = Buffer.alloc(length);
  const bytesRead = fileOps.readSync(fd, buffer, 0, length, end - length);
  return crypto.createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
}

function _sameFenceRevision(stat, fence) {
  const sameSizedRevision = stat.size === Number(fence.z)
    && (Math.floor(stat.mtimeMs) !== Number(fence.m) || Math.floor(stat.ctimeMs) !== Number(fence.n));
  return stat.isFile() && !sameSizedRevision
    && String(stat.dev) === String(fence.d) && String(stat.ino) === String(fence.i)
    && stat.size >= Number(fence.o || 0);
}

function _sourceSnapshot(sourceRows, fileOps) {
  let state = sourceRows.length ? 'ready' : 'source-missing';
  let reason = sourceRows.length ? '' : 'no-source';
  const fences = [];
  for (const row of sourceRows) {
    const filePath = String(row.jsonl_path || '');
    let fd;
    let stat;
    let guard = '';
    try {
      fd = fileOps.openSync(filePath, 'r');
      stat = fileOps.fstatSync(fd);
      const offset = Math.max(0, Number(row.offset || 0));
      if (offset <= stat.size && offset > 0) guard = _cursorTailGuardFd(fd, offset, fileOps);
    }
    catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return { state: 'source-missing', reason: 'source-missing', fences: [], generation: 'missing' };
    }
    finally { if (fd !== undefined) fileOps.closeSync(fd); }
    if (!stat.isFile()) return { state: 'source-missing', reason: 'source-missing', fences: [], generation: 'missing' };
    const offset = Math.max(0, Number(row.offset || 0));
    if (offset > stat.size || (row.dev && row.ino
        && (String(row.dev) !== String(stat.dev) || String(row.ino) !== String(stat.ino)))) {
      state = 'retryable-error'; reason = 'source-replaced-pending-index';
    } else if (offset > 0) {
      if (row.cursor_guard && guard !== String(row.cursor_guard)) {
        state = 'retryable-error'; reason = 'source-rewritten';
      }
    }
    const status = String(row.status || 'ok').toLowerCase();
    if (status === 'error' || row.last_error) { state = 'retryable-error'; reason = 'index-error'; }
    else if (state === 'ready' && (status === 'pending' || offset < stat.size)) {
      state = 'indexing'; reason = 'index-pending';
    }
    fences.push({ p: _digest(filePath, 20), o: offset, z: stat.size,
      d: String(stat.dev), i: String(stat.ino), m: Math.floor(stat.mtimeMs),
      n: Math.floor(stat.ctimeMs), x: guard, r: Number(row.parser_version || 0) });
  }
  const generation = _digest(fences.map(({ p, d, i, r }) => `${p}:${d}:${i}:${r}`).join('|'));
  return { state, reason, fences, generation };
}

function _verifyFences(value, sources, fileOps) {
  if (!Array.isArray(value) || value.length !== sources.length) return false;
  const byPath = new Map(sources.map((row) => [_digest(row.jsonl_path, 20), row]));
  return value.every((fence) => {
    const row = byPath.get(String(fence.p || ''));
    if (!row) return false;
    let fd;
    try {
      fd = fileOps.openSync(String(row.jsonl_path), 'r');
      const stat = fileOps.fstatSync(fd);
      return _sameFenceRevision(stat, fence)
        && (Number(fence.o || 0) === 0
          || _cursorTailGuardFd(fd, Number(fence.o), fileOps) === String(fence.x || ''));
    } catch { return false; }
    finally { if (fd !== undefined) fileOps.closeSync(fd); }
  });
}

function _sign(value, secret) {
  if (!secret || Buffer.byteLength(secret) < 32) throw new TypeError('cursorSecret must contain at least 32 bytes');
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function encodeTranscriptHistoryCursor(value, secret) {
  const body = Buffer.from(JSON.stringify({ v: VERSION, ...value }), 'utf8').toString('base64url');
  return `${body}.${_sign(body, secret)}`;
}

function decodeTranscriptHistoryCursor(encoded, secret) {
  const raw = String(encoded || '');
  if (!raw || raw.length > MAX_CURSOR_BYTES) return null;
  const split = raw.lastIndexOf('.');
  if (split <= 0) return null;
  const actual = Buffer.from(raw.slice(split + 1));
  const expected = Buffer.from(_sign(raw.slice(0, split), secret));
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(raw.slice(0, split), 'base64url').toString('utf8'));
    if (!value || value.v !== VERSION || !value.s || !value.g || !Number.isInteger(value.h)) return null;
    if (!value.k || !Number.isInteger(value.f) || value.f < 0 || !Array.isArray(value.q)
        || typeof value.r !== 'string' || !value.r) return null;
    return {
      sessionId: String(value.s), sourceGeneration: String(value.g), snapshotHwm: value.h,
      snapshotTotal: Number.isInteger(value.t) ? value.t : null,
      key: String(value.k), fragmentOffset: value.f, cols: Number(value.c) || 0, sourceFences: value.q,
      boundaryRevision: value.r,
    };
  } catch { return null; }
}

function _key(row) {
  return [String(row.timestamp || ''), String(row.agent_session_id || ''),
    String(Number(row.seq || 0)).padStart(12, '0'), String(Number(row.id || 0)).padStart(16, '0')].join('\0');
}

function _itemId(row, generation) {
  return `${generation}:${row.agent_session_id || 'source'}:${row.event_hash || 'event'}:${row.id}`;
}

// The kind of a history row for the Codex TABLE lane: the row's role
// decides, and only prompt/text rows are evidence for the reader's seam join. An empty row is the lane's own
// separator. lib/raw-codex-history-window.js carries a copy of this (it cannot require this module: this module
// requires it) -- keep the two in step.
function historyRowKindOfRole(role, content) {
  if (content === '') return 'blank';
  const value = String(role || '');
  if (value === 'user') return 'prompt';
  if (value === 'assistant' || value === '') return 'text';
  return 'tool';
}

function _cursorBoundaryRevision(row) {
  const representation = row.overflow === 1 ? 'raw-provider-record' : 'semantic';
  return `${row.event_hash || row.id}\0${representation}`;
}

function _rowIdFromItemId(itemId) {
  const value = String(itemId || '');
  const separator = value.lastIndexOf(':');
  const suffix = separator >= 0 ? value.slice(separator + 1) : '';
  if (!/^[1-9][0-9]*$/.test(suffix)) return null;
  const id = Number(suffix);
  return Number.isSafeInteger(id) ? id : null;
}

function _assertLive(shouldCancel) {
  if (!shouldCancel?.()) return;
  const error = new Error('transcript history read cancelled');
  error.code = 'CTM_READ_POOL_REQUEST_CANCELLED';
  throw error;
}

function _completeUtf8(buffer, absoluteStart, sourceStart) {
  let start = 0;
  if (absoluteStart > sourceStart) while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  let end = start;
  while (end < buffer.length) {
    const byte = buffer[end];
    const width = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    if (end + width > buffer.length) break;
    end += width;
  }
  return { buffer: buffer.subarray(start, end), start: absoluteStart + start, end: absoluteStart + end };
}

function _sourceChanged(reason) {
  const error = new Error(reason);
  error.code = 'CTM_HISTORY_SOURCE_CHANGED';
  error.reason = reason;
  return error;
}

function _assertDescriptorFence(fd, fence, fileOps) {
  const stat = fileOps.fstatSync(fd);
  if (!_sameFenceRevision(stat, fence)) throw _sourceChanged('source-replaced-during-read');
  if (Number(fence.o || 0) > 0
      && _cursorTailGuardFd(fd, Number(fence.o), fileOps) !== String(fence.x || '')) {
    throw _sourceChanged('source-rewritten-during-read');
  }
}

function _rowUnitTotal(row) { return row.overflow ? Math.max(0, Number(row.byte_end) - Number(row.byte_start)) : Number(row.content_bytes || 0); }

function _readFragment(db, row, direction, start, end, maxBytes, shouldCancel, fence, fileOps) {
  _assertLive(shouldCancel);
  const raw = row.overflow === 1;
  const wantedStart = direction === 'older' ? Math.max(start, end - maxBytes) : start;
  const wantedEnd = direction === 'older' ? end : Math.min(end, start + maxBytes);
  let buffer;
  if (raw) {
    if (!fence) throw _sourceChanged('source-not-in-snapshot');
    const rowStart = Number(row.byte_start);
    const rowEnd = Number(row.byte_end);
    const physicalStart = rowStart + wantedStart;
    const physicalEnd = rowStart + wantedEnd;
    if (![rowStart, rowEnd, physicalStart, physicalEnd].every(Number.isSafeInteger)
        || rowStart < 0 || rowEnd < rowStart || rowEnd > Number(fence.o || 0)
        || physicalStart < rowStart || physicalEnd < physicalStart || physicalEnd > rowEnd) {
      throw _sourceChanged('row-outside-source-offset');
    }
    let fd;
    try {
      fd = fileOps.openSync(String(row.jsonl_path), 'r');
      _assertDescriptorFence(fd, fence, fileOps);
      buffer = Buffer.alloc(Math.max(0, wantedEnd - wantedStart));
      const count = fileOps.readSync(fd, buffer, 0, buffer.length, physicalStart);
      if (count !== buffer.length) throw _sourceChanged('source-truncated-during-read');
      buffer = buffer.subarray(0, count);
      _assertDescriptorFence(fd, fence, fileOps);
    } catch (error) {
      if (error?.code === 'ENOENT') throw _sourceChanged('source-replaced-during-read');
      throw error;
    } finally { if (fd !== undefined) fileOps.closeSync(fd); }
  } else {
    const value = db.prepare('SELECT substr(CAST(content AS BLOB),?,?) chunk FROM transcript_events WHERE id=?')
      .get(wantedStart + 1, wantedEnd - wantedStart, row.id)?.chunk;
    buffer = Buffer.isBuffer(value) ? value : Buffer.from(value || '');
  }
  const valid = _completeUtf8(buffer, wantedStart, 0);
  return {
    ...valid,
    bytesRead: buffer.length,
    representation: raw ? 'raw-provider-record' : 'semantic',
    fidelity: raw ? 'raw-record' : 'full',
  };
}

function _physicalRows(fragment, row, generation, cols, limit, direction) {
  const items = [];
  let stopped = false;
  let content = '';
  let cells = 0;
  let position = fragment.start;
  let fragmentStart = position;
  const flush = (terminator = '') => {
    const fragmentEnd = position;
    const item = {
      id: _itemId(row, generation),
      revision: String(row.event_hash || row.id), fragmentStart, fragmentEnd, content, terminator,
      kind: historyRowKindOfRole(row.role, content),
      provenance: {
        provider: _provider(row.provider), role: String(row.role || ''),
        representation: fragment.representation, fidelity: fragment.fidelity,
        ...(fragment.representation === 'raw-provider-record' ? {
          sourceByteStart: Number(row.byte_start || 0) + fragmentStart,
          sourceByteEnd: Number(row.byte_start || 0) + fragmentEnd,
        } : {}),
      },
    };
    if (direction === 'older') {
      if (items.length >= limit) items.shift();
      items.push(item);
    } else if (items.length < limit) {
      items.push(item);
    } else {
      stopped = true;
    }
    content = ''; cells = 0; fragmentStart = position;
  };
  for (const sourceChar of fragment.buffer.toString('utf8')) {
    if (stopped) break;
    const bytes = Buffer.byteLength(sourceChar, 'utf8');
    if (sourceChar === '\n') { position += bytes; flush('\n'); continue; }
    const sourceCode = sourceChar.codePointAt(0);
    const safeChar = sourceChar === '\t' ? '    '
      : (sourceCode < 0x20 || sourceCode === 0x7f || (sourceCode >= 0x80 && sourceCode <= 0x9f))
        ? '�' : sourceChar;
    const width = [...safeChar].reduce((sum, char) => sum + Math.max(0, charWidth(char.codePointAt(0))), 0);
    if (content && cells + width > cols) flush('');
    content += safeChar; cells += width; position += bytes;
  }
  if (content || items.length === 0) flush('');
  return items;
}

function _rowQuery(db, ids, provider, hwm, bounds = {}) {
  const placeholders = ids.map(() => '?').join(',');
  const providerClause = provider ? ' AND lower(provider)=?' : '';
  const order = bounds.desc ? 'DESC' : 'ASC';
  const query = (column, indexName, excludeOwned = false) => {
    const args = [...ids, ...(provider ? [provider] : []), hwm];
    let extra = '';
    if (bounds.beforeKey) {
      extra = " AND (COALESCE(timestamp,'') < ? OR (COALESCE(timestamp,'')=? AND (agent_session_id < ? OR (agent_session_id=? AND (seq < ? OR (seq=? AND id < ?))))))";
      args.push(..._keyParts(bounds.beforeKey));
    }
    if (bounds.afterKey) {
      extra = " AND (COALESCE(timestamp,'') > ? OR (COALESCE(timestamp,'')=? AND (agent_session_id > ? OR (agent_session_id=? AND (seq > ? OR (seq=? AND id > ?))))))";
      args.push(..._keyParts(bounds.afterKey));
    }
    const excludeCtm = excludeOwned
      ? ` AND (ctm_session_id IS NULL OR ctm_session_id NOT IN (${placeholders}))`
      : '';
    if (excludeOwned) args.push(...ids);
    args.push(bounds.limit);
    return db.prepare(`SELECT id,agent_session_id,COALESCE(timestamp,'') timestamp,seq
      FROM transcript_events INDEXED BY ${indexName}
      WHERE ${column} IN (${placeholders})${providerClause} AND id<=?${extra}${excludeCtm}
      ORDER BY COALESCE(timestamp,'') ${order}, agent_session_id ${order}, seq ${order}, id ${order}
      LIMIT ?`).all(...args);
  };
  const combined = [...query('ctm_session_id', 'idx_transcript_events_ctm_history'),
    ...query('agent_session_id', 'idx_transcript_events_agent_history', true)];
  const keys = [...new Map(combined.map((row) => [Number(row.id), row])).values()]
    // SQLite's default BINARY collation is UTF-8 byte order, not locale order.
    .sort((left, right) => (bounds.desc ? -1 : 1) * Buffer.compare(Buffer.from(_key(left)), Buffer.from(_key(right))))
    .slice(0, bounds.limit);
  return keys.map((row) => _rowById(db, ids, provider, hwm, row.id)).filter(Boolean);
}

function _rowById(db, ids, provider, hwm, id) {
  const placeholders = ids.map(() => '?').join(',');
  const providerClause = provider ? ' AND lower(provider)=?' : '';
  return db.prepare(`SELECT id,ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,
      COALESCE(timestamp,'') timestamp,byte_start,byte_end,event_hash,
      length(CAST(content AS BLOB)) content_bytes,
      CASE WHEN instr(metadata_json,'"ctmOverflow"') > 0 THEN 1 ELSE 0 END overflow
    FROM transcript_events WHERE
      (ctm_session_id IN (${placeholders}) OR agent_session_id IN (${placeholders}))
      ${providerClause} AND id<=? AND id=?`)
    .get(...ids, ...ids, ...(provider ? [provider] : []), hwm, id);
}

function _scopeMaxId(db, ids, provider) {
  const placeholders = ids.map(() => '?').join(',');
  const providerClause = provider ? ' AND lower(provider)=?' : '';
  const args = [...ids, ...(provider ? [provider] : [])];
  const byCtm = Number(db.prepare(`SELECT COALESCE(MAX(id),0) h FROM transcript_events
    WHERE ctm_session_id IN (${placeholders})${providerClause}`).get(...args)?.h || 0);
  const byAgent = Number(db.prepare(`SELECT COALESCE(MAX(id),0) h FROM transcript_events
    WHERE agent_session_id IN (${placeholders})${providerClause}`).get(...args)?.h || 0);
  return Math.max(byCtm, byAgent);
}

function _scopeCount(db, ids, provider, hwm) {
  const placeholders = ids.map(() => '?').join(',');
  const providerClause = provider ? ' AND lower(provider)=?' : '';
  const byCtm = Number(db.prepare(`SELECT COUNT(*) n FROM transcript_events
    WHERE ctm_session_id IN (${placeholders})${providerClause} AND id<=?`)
    .get(...ids, ...(provider ? [provider] : []), hwm)?.n || 0);
  const byAgent = Number(db.prepare(`SELECT COUNT(*) n FROM transcript_events
    WHERE agent_session_id IN (${placeholders})${providerClause} AND id<=?
      AND (ctm_session_id IS NULL OR ctm_session_id NOT IN (${placeholders}))`)
    .get(...ids, ...(provider ? [provider] : []), hwm, ...ids)?.n || 0);
  return byCtm + byAgent;
}

function _hasPendingPrefix(db, sessionId) {
  if (!_hasTable(db, 'transcript_byte_backfill_ranges')) return false;
  return !!db.prepare(`SELECT 1 FROM transcript_byte_backfill_ranges
    WHERE ctm_session_id=? AND status='pending' AND start_offset<end_offset LIMIT 1`).get(sessionId);
}

function _keyParts(key) {
  const parts = String(key || '').split('\0');
  return [parts[0] || '', parts[0] || '', parts[1] || '', parts[1] || '', Number(parts[2] || 0), Number(parts[2] || 0), Number(parts[3] || 0)];
}

function _fencesByPath(sources, fences) {
  const byDigest = new Map(fences.map((fence) => [String(fence.p || ''), fence]));
  return new Map(sources.map((source) => [
    String(source.jsonl_path || ''), byDigest.get(_digest(source.jsonl_path, 20)),
  ]));
}

function _rowWithinFence(row, fence) {
  if (!fence) return false;
  const start = Number(row.byte_start);
  const end = Number(row.byte_end);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && end >= start && end <= Number(fence.o || 0);
}

function _baseResponse({ state, sourceGeneration, snapshotHwm, totalRows, reason, sourceId }) {
  return {
    ok: !['source-missing', 'retryable-error', 'cursor-expired'].includes(state),
    version: VERSION, source: 'transcript', rows: [], items: [],
    // Table lane: no prompt marks are derived here (the reader header stays hidden: 'unknown').
    prompts: [], leadPrompt: null, leadPromptState: 'unknown',
    olderCursor: null, newerCursor: null, anchor: null,
    anchors: { compactBoundary: null },
    snapshot: { generation: sourceGeneration, highWaterMark: snapshotHwm }, state,
    reachedStart: state === 'empty', reachedSnapshotTail: state === 'empty',
    coverage: { sourceId, generation: sourceGeneration, indexedStart: totalRows ? 0 : null,
      indexedEnd: totalRows ? totalRows - 1 : null, totalRows, complete: state === 'ready' || state === 'empty', reason: reason || '' },
    meta: { actualBytesRead: 0, returnedBytes: 0, reason: reason || '' },
  };
}


function _incompleteResponse(base, state, reason) {
  return {
    ...base,
    ok: state === 'indexing',
    state,
    reachedStart: false,
    reachedSnapshotTail: false,
    coverage: { ...base.coverage, complete: false, reason },
    meta: { ...base.meta, reason },
  };
}

function _invalidAnchorResponse(base, reason) {
  return _incompleteResponse(base, 'cursor-expired', reason);
}

function _getTranscriptHistoryWindow(db, options = {}) {
  const sessionId = String(options.sessionId || '').trim();
  if (!sessionId) throw new TypeError('sessionId is required');
  const fileOps = options.fileOps || transcriptSource.fileOps;
  const provider = _provider(options.provider);
  // transcript_events has zero claude rows in production. Dispatch the ONE
  // main-transcript row (never the MAX_SOURCES-bounded set _sourceRows returns for the table
  // lane below), so a Claude session with dozens of subagent/`.bak` transcript_files rows
  // still renders instead of throwing CTM_HISTORY_TOO_MANY_SOURCES.
  if (provider === 'claude' || ClaudeFileWindow.isClaudeFileCursor(options.cursor)) {
    return ClaudeFileWindow.getClaudeTranscriptFileWindow(selectMainClaudeTranscript(db, sessionId), options, fileOps);
  }
  if (!_hasTable(db, 'transcript_events')) return _baseResponse({ state: 'source-missing',
    sourceGeneration: 'none', snapshotHwm: 0, totalRows: 0, reason: 'no-index', sourceId: '' });
  const sources = _sourceRows(db, sessionId, provider);
  const ids = _sourceIds(db, sessionId, sources);
  const source = _sourceSnapshot(sources, fileOps);
  const generation = source.generation;
  const sourceId = _digest(ids.slice().sort().join('\0'), 20);
  const currentHwm = _scopeMaxId(db, ids, provider);
  const awaitingRawPrefix = currentHwm === 0 && source.state === 'ready' && _hasPendingPrefix(db, sessionId);
  // A current raw-family cursor remains authoritative even if the asynchronous importer
  // creates rows between pages.  For a fresh request, take this lane only when
  // the trusted source set is wholly Codex and there is no projection at all.
  const rawCursor = RawCodexHistory.isRawCodexHistoryCursor(options.cursor);
  // A pending historical backfill only blocks an empty source.  A nonempty
  // raw rollout is independently readable and must not wait for projection.
  const rawEligible = rawCursor || (sources.length > 0 && currentHwm === 0
    && (!awaitingRawPrefix || sources.some((row) => Number(row.size || row.offset || 0) > 0))
    && sources.every((row) => _provider(row.provider) === 'codex'));
  if (rawEligible) return RawCodexHistory.getRawCodexHistoryWindow(sources, options, fileOps);
  if (Object.prototype.hasOwnProperty.call(options, 'seekRatio')) {
    return _incompleteResponse(_baseResponse({ state: 'cursor-expired', sourceGeneration: generation,
      snapshotHwm: currentHwm, totalRows: 0, reason: 'seek-unsupported', sourceId }),
    'cursor-expired', 'seek-unsupported');
  }
  const maxRows = Math.max(1, Math.min(MAX_ROWS, Math.floor(Number(options.maxRows) || 50)));
  const maxBytes = Math.max(4096, Math.min(MAX_BYTES, Math.floor(Number(options.maxBytes) || 64 * 1024)));
  const cols = Math.max(1, Math.min(MAX_COLS, Math.floor(Number(options.cols) || 120)));
  const requestedDirection = ['older', 'newer', 'around'].includes(options.direction) ? options.direction : 'older';
  const anchorRequested = options.anchorItemId !== undefined
    || options.anchorFragmentOffset !== undefined;
  const decoded = options.cursor ? decodeTranscriptHistoryCursor(options.cursor, options.cursorSecret) : null;
  const expired = options.cursor && (!decoded || decoded.sessionId !== sessionId
    || decoded.sourceGeneration !== generation
    || (decoded.cols !== cols && requestedDirection !== 'around')
    || !_verifyFences(decoded.sourceFences, sources, fileOps));
  const hwm = decoded?.snapshotHwm || currentHwm;
  const totalRows = decoded?.snapshotTotal ?? _scopeCount(db, ids, provider, hwm);
  if (!sources.length && totalRows > 0) {
    return _baseResponse({ state: 'source-missing', sourceGeneration: 'missing', snapshotHwm: hwm,
      totalRows, reason: 'no-source', sourceId });
  }
  const awaitingPrefix = totalRows === 0 && source.state === 'ready' && _hasPendingPrefix(db, sessionId);
  const effectiveState = awaitingPrefix ? 'indexing'
    : sources.length && totalRows === 0 && source.state === 'ready' ? 'empty' : source.state;
  const base = _baseResponse({ state: effectiveState, sourceGeneration: generation, snapshotHwm: hwm,
    totalRows, reason: awaitingPrefix ? 'prefix-indexing' : source.reason, sourceId });
  base.snapshot.mtimeMs = Math.max(0, ...source.fences.map((f) => f.m)); // the newest source file's mtime: the client's join proof dates painted rows against it
  if (expired) return { ...base, state: 'cursor-expired', ok: false,
    coverage: { ...base.coverage, complete: false, reason: 'source-rewritten' } };
  if (source.state === 'retryable-error' || source.state === 'source-missing') return base;

  let cursorBoundary = null;
  if (decoded) {
    const boundaryId = Number(decoded.key.split('\0').at(-1));
    cursorBoundary = Number.isSafeInteger(boundaryId) && boundaryId > 0
      ? _rowById(db, ids, provider, hwm, boundaryId)
      : null;
    if (!cursorBoundary || Number(cursorBoundary.id) !== boundaryId
        || _key(cursorBoundary) !== decoded.key
        || _cursorBoundaryRevision(cursorBoundary) !== decoded.boundaryRevision) {
      return _incompleteResponse(base, 'cursor-expired', 'cursor-boundary-invalid');
    }
  }

  let exactAnchor = null;
  if (anchorRequested) {
    const anchorItemId = typeof options.anchorItemId === 'string' ? options.anchorItemId : '';
    if (requestedDirection !== 'around' || !options.cursor || !decoded
        || !anchorItemId || Buffer.byteLength(anchorItemId, 'utf8') > MAX_ANCHOR_ITEM_ID_BYTES
        || options.anchorFragmentOffset === undefined) {
      return _invalidAnchorResponse(base, 'anchor-invalid-request');
    }
    const rowId = _rowIdFromItemId(anchorItemId);
    const row = rowId == null ? null : _rowById(db, ids, provider, hwm, rowId);
    if (!row || _itemId(row, generation) !== anchorItemId) {
      return _invalidAnchorResponse(base, 'anchor-invalid');
    }
    const fragmentOffset = Number(options.anchorFragmentOffset);
    const recordBytes = _rowUnitTotal(row);
    if (!Number.isSafeInteger(fragmentOffset) || fragmentOffset < 0 || fragmentOffset > recordBytes) {
      return _invalidAnchorResponse(base, 'anchor-offset-out-of-range');
    }
    exactAnchor = { row, fragmentOffset };
  }
  if (totalRows === 0) return base;
  const pinnedFences = decoded?.sourceFences || source.fences;
  const sourceFences = _fencesByPath(sources, pinnedFences);

  const direction = requestedDirection === 'around' ? (decoded ? 'newer' : 'older') : requestedDirection;
  let rows;
  const selected = exactAnchor?.row || cursorBoundary;
  const selectedFragmentOffset = exactAnchor?.fragmentOffset ?? decoded?.fragmentOffset ?? 0;
  const selectedBytes = selected ? _rowUnitTotal(selected) : 0;
  if (selected && exactAnchor) {
    rows = [selected, ..._rowQuery(db, ids, provider, hwm,
      { desc: false, limit: maxRows, afterKey: _key(selected) })];
  } else if (selected && ((direction === 'older' && selectedFragmentOffset > 0)
      || (direction === 'newer' && selectedFragmentOffset < selectedBytes))) {
    rows = [selected];
  } else if (direction === 'older') {
    rows = _rowQuery(db, ids, provider, hwm, { desc: true, limit: maxRows + 1,
      ...(decoded ? { beforeKey: decoded.key } : {}) });
  } else if (direction === 'newer') {
    rows = _rowQuery(db, ids, provider, hwm, { desc: false, limit: maxRows + 1,
      ...(decoded ? { afterKey: decoded.key } : {}) });
  }
  if (rows.some((row) => !_rowWithinFence(row, sourceFences.get(String(row.jsonl_path || ''))))) {
    return _incompleteResponse(base, 'indexing', 'row-outside-source-offset');
  }
  const output = [];
  let actualBytesRead = 0;
  const contentBudget = Math.max(64, Math.min(maxBytes - 4096, Math.floor((maxBytes - 2048) / 3)));
  try {
    for (const row of rows) {
      if (output.length >= maxRows || actualBytesRead >= contentBudget) break;
      const key = _key(row);
      const itemBytes = _rowUnitTotal(row);
      const same = selected && Number(row.id) === Number(selected.id);
      const start = same && direction === 'newer' ? selectedFragmentOffset : 0;
      const end = same && direction === 'older' ? selectedFragmentOffset : itemBytes;
      const fragment = _readFragment(db, row, direction, start, end,
        contentBudget - actualBytesRead, options.shouldCancel,
        sourceFences.get(String(row.jsonl_path || '')), fileOps);
      actualBytesRead += fragment.bytesRead;
      let physical = _physicalRows(fragment, row, generation, cols, maxRows - output.length, direction)
        .map((item) => ({ ...item, _key: key, _total: itemBytes,
          _boundaryRevision: _cursorBoundaryRevision(row) }));
      const remaining = maxRows - output.length;
      physical = direction === 'older' ? physical.slice(-remaining) : physical.slice(0, remaining);
      if (direction === 'older') output.unshift(...physical);
      else output.push(...physical);
    }
  } catch (error) {
    if (error?.code === 'CTM_HISTORY_SOURCE_CHANGED') {
      return _incompleteResponse(base, 'retryable-error', error.reason || 'source-replaced-during-read');
    }
    throw error;
  }
  const cursorFor = (item, offset) => item && encodeTranscriptHistoryCursor({
    s: sessionId, g: generation, h: hwm, t: totalRows,
    k: item._key, f: offset, c: cols, q: pinnedFences, r: item._boundaryRevision,
  }, options.cursorSecret);
  const responseFor = (selected) => {
    const first = selected[0]; const last = selected.at(-1);
    const hasOlderRow = first ? _rowQuery(db, ids, provider, hwm,
      { desc: true, limit: 1, beforeKey: first._key }).length > 0 : false;
    const hasNewerRow = last ? _rowQuery(db, ids, provider, hwm,
      { desc: false, limit: 1, afterKey: last._key }).length > 0 : false;
    const remainingOlder = !!first && (first.fragmentStart > 0 || hasOlderRow);
    const remainingNewer = !!last && (last.fragmentEnd < last._total || hasNewerRow);
    const pendingPrefix = !remainingOlder && _hasPendingPrefix(db, sessionId);
    const items = selected.map(({
      _key: ignoredKey, _total: ignoredTotal, _boundaryRevision: ignoredRevision, ...item
    }) => item);
    const renderedRows = items.map((item) => item.content);
    return {
      ...base, rows: renderedRows, items,
      olderCursor: remainingOlder ? cursorFor(first, first.fragmentStart) : null,
      newerCursor: remainingNewer ? cursorFor(last, last.fragmentEnd) : null,
      state: pendingPrefix ? 'indexing' : base.state,
      anchor: first ? { itemId: first.id, fragmentOffset: first.fragmentStart,
        cursor: cursorFor(first, first.fragmentStart) } : null,
      reachedStart: !remainingOlder && !pendingPrefix, reachedSnapshotTail: !remainingNewer,
      coverage: pendingPrefix
        ? { ...base.coverage, complete: false, reason: 'prefix-indexing' }
        : base.coverage,
      meta: { actualBytesRead, returnedBytes: Buffer.byteLength(renderedRows.join('\n'), 'utf8'),
        renderedRows: renderedRows.length, reason: '' },
    };
  };
  let response = responseFor(output);
  if (Buffer.byteLength(JSON.stringify(response), 'utf8') > maxBytes && output.length > 1) {
    let low = 1;
    let high = output.length;
    let best = [];
    while (low <= high) {
      const count = Math.floor((low + high) / 2);
      const candidate = direction === 'older' ? output.slice(-count) : output.slice(0, count);
      const candidateResponse = responseFor(candidate);
      if (Buffer.byteLength(JSON.stringify(candidateResponse), 'utf8') <= maxBytes) {
        best = candidate;
        low = count + 1;
      } else high = count - 1;
    }
    response = responseFor(best.length
      ? best
      : (direction === 'older' ? output.slice(-1) : output.slice(0, 1)));
  }
  if (Buffer.byteLength(JSON.stringify(response), 'utf8') > maxBytes) {
    return { ...base, ok: false, state: 'retryable-error', rows: [], items: [],
      coverage: { ...base.coverage, complete: false, reason: 'response-budget-too-small' },
      meta: { ...base.meta, reason: 'response-budget-too-small' } };
  }
  return response;
}

function getTranscriptHistoryWindow(db, options = {}) {
  if (!db || typeof db.transaction !== 'function') {
    throw new TypeError('transcript history requires a transactional SQLite handle');
  }
  return db.transaction(() => _getTranscriptHistoryWindow(db, options))();
}

module.exports = {
  VERSION,
  MAX_ROWS,
  MAX_BYTES,
  encodeTranscriptHistoryCursor,
  decodeTranscriptHistoryCursor,
  getTranscriptHistoryWindow,
  selectMainClaudeTranscript,
  historyRowKindOfRole,
};

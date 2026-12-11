'use strict';

// The one transcript resolver. This is the ONLY module
// that opens a provider transcript: callers ask for a logical path (`.../<id>.jsonl`) and get its bytes
// whether the file is still plain, was archived into frames, sits in the
// trash, or is a Codex `.jsonl.zst` sibling. Sizes are always LOGICAL (uncompressed) sizes.
//
// Codex `.zst` sibling strategy: when `<path>.zst` exists and no manifest row does, the archive is
// treated as ONE frame. The frame index is built from the zstd frame header's content-size field
// (18 bytes read, no decode). If the header carries no content size, the file is decoded once (streamed)
// into the frame cache and that decoded length becomes the frame's length. Either way reads then go
// through the same bounded frame cache as manifest archives; nothing else is materialized.
//
// Every async form is primary. The `*Sync` twins serve the callers that are synchronous by construction
// (per-entry parsers, the sync read-pool ops, module-level caches).

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { finished } = require('node:stream/promises');
const { decodeFrame, waitForDecodedFrameClose } = require('./transcript-archive-codec');
// The archive frame cache, its decode-budget ledger and the Codex `.zst` sibling index live in
// lib/transcript-archive-cache.js (hand-split out of this file); every name below was defined here
// before and is re-exported unchanged, so no caller moved.
const {
  DEFAULT_CACHE_MAX_BYTES, LEDGER, cacheTempPath, CACHE_TEMP_RE, CACHE_TEMP_STALE_MS,
  CACHE_TEMP_SWEEP_INTERVAL_MS, sweepStaleCacheTempsAsync, removeCacheTempsForThreadAsync,
  zstdContentSize, acquireDecodedFrame, _codeError, _sha, _withDecoder, _abortError, _withBudget,
  _ledgerOf, _normalizeDecodeBudget, _readFileRangeSync, _statFileSync, _decodeFrameSync,
  _siblingAsync, _siblingSync,
} = require('./transcript-archive-cache');

const MAX_RANGE_BYTES = 64 * 1024 * 1024;
const ARCHIVED_STATES = new Set(['archived', 'original_trashed', 'cold']);

function _missingError(p) {
  const err = new Error(`ENOENT: transcript not found: ${p}`);
  err.code = 'ENOENT';
  return err;
}

const ZST_SUFFIX_RE = /\.jsonl\.zst$/i;

/** `.../rollout-x.jsonl.zst` -> `.../rollout-x.jsonl`; any other path is returned unchanged. */
function logicalTranscriptPath(p) {
  const s = String(p || '');
  return ZST_SUFFIX_RE.test(s) ? s.slice(0, -4) : s;
}

function isZstSiblingName(name) {
  return ZST_SUFFIX_RE.test(String(name || ''));
}

// ---------------------------------------------------------------------------------------------
// Manifest lookup (the db handle sees the base database; guarded like the identity guard).

function _tableExists(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_archive_manifest'").get());
}

const _rowStatements = new WeakMap(); // db handle -> prepared point lookup (cached only once the table exists)

function _manifestRow(db, sourcePath) {
  if (!db) return null;
  let stmt = _rowStatements.get(db);
  if (!stmt) {
    if (!_tableExists(db)) return null;
    stmt = db.prepare('SELECT * FROM source_archive_manifest WHERE source_path = ?');
    _rowStatements.set(db, stmt);
  }
  return stmt.get(sourcePath) || null;
}

// Process-wide default manifest source, so a caller that has no database handle (a helper deep in a
// reader) still sees archived and trashed files. Every process that reads transcripts registers the
// read handle it already holds (the main thread, the read pool, the db-owner worker); a function is called
// on each lookup so a handle that is not open yet at registration time still works. An explicit `opts.db`
// always wins. Manifest reads are primary-key lookups, cheap enough for the sync forms.
const _defaultManifest = { db: null };
function setDefaultManifestSource({ db = null } = {}) {
  _defaultManifest.db = db;
}

function _defaultDb() {
  const d = _defaultManifest.db;
  if (typeof d !== 'function') return d;
  try {
    return d() || null;
  } catch {
    return null; // expected: the database is not open yet (early boot) or already closed (shutdown); no manifest means a plain-file view
  }
}

const _manifestHolders = new WeakSet(); // handles known to hold source_archive_manifest (only positives are cached)

// `opts.db` wins when it holds the manifest table; a handle that does not (a core or telemetry domain
// file passed along for its own tables) falls back to the registered default instead of hiding archives.
function _manifestDb(opts) {
  const explicit = opts && opts.db;
  if (explicit) {
    if (_manifestHolders.has(explicit)) return explicit;
    if (_tableExists(explicit)) { _manifestHolders.add(explicit); return explicit; }
  }
  return _defaultDb();
}

function _manifestRowSync(opts, sourcePath) {
  const db = _manifestDb(opts);
  if (opts && opts.db && db === opts.db) return _manifestRow(db, sourcePath);
  try {
    return _manifestRow(db, sourcePath);
  } catch {
    return null; // expected: the registered default handle is closing or locked; a plain-file view beats failing a stat
  }
}

const LISTABLE_STATES = ARCHIVED_STATES;

// Manifest rows whose file sits directly in `dirPath` and is not a plain file there (archived, trashed
// original, cold): the files a directory scan cannot see.
function _dirRows(db, dirPath) {
  if (!db || !_tableExists(db)) return [];
  const prefix = `${String(dirPath).replace(/\/+$/, '')}/`;
  const like = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return db.prepare("SELECT * FROM source_archive_manifest WHERE source_path LIKE ? ESCAPE '\\'").all(like)
    .filter((r) => LISTABLE_STATES.has(r.state) && !r.source_path.slice(prefix.length).includes('/'));
}

function _dirEntries(rows) {
  return rows.map((r) => ({ sourcePath: r.source_path, name: path.basename(r.source_path), state: r.state, size: Number(r.size_bytes) || 0 }));
}

/** Files of a directory that the manifest knows but a plain readdir cannot list (union these with the scan). */
function listTranscriptMembersInDir(dirPath, opts = {}) {
  return _dirEntries(_dirRows(_manifestDb(opts), dirPath));
}

function _parseFrames(row) {
  let frames;
  try {
    frames = JSON.parse(row.frames_json || '[]');
  } catch (err) {
    throw _codeError('ARCHIVE_INDEX_INVALID', `frames_json for ${row.source_path} is not JSON: ${err.message}`);
  }
  if (!Array.isArray(frames) || frames.some((f) => !Array.isArray(f) || f.length < 4)) {
    throw _codeError('ARCHIVE_INDEX_INVALID', `frames_json for ${row.source_path} is not a frame list`);
  }
  return frames;
}

// What a manifest row asks the resolver to do, without touching the disk.
function _rowPlan(row) {
  if (!row) return null;
  if (ARCHIVED_STATES.has(row.state) && row.archive_path) {
    return {
      kind: 'archive',
      state: 'archived',
      archive: { path: row.archive_path, frames: _parseFrames(row), cacheKey: _sha(row.archive_path) },
      size: Number(row.size_bytes) || 0,
      mtimeMs: Number(row.source_mtime_ms) || 0,
      sha256: row.sha256 || null,
    };
  }
  if (row.state === 'original_trashed' && row.trash_path) return { kind: 'file', state: 'trashed', filePath: row.trash_path, sha256: row.sha256 || null };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Async resolution.

async function _statFile(p) {
  try {
    const st = await fs.promises.stat(p);
    return st.isFile() ? st : null;
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

const _MISSING = () => ({ state: 'missing', plainPath: null, archive: null, size: 0, mtimeMs: 0, birthtimeMs: 0, dev: 0, ino: 0, sha256: null });

async function resolveTranscriptSource(p, opts = {}) {
  const logical = logicalTranscriptPath(p);
  const plain = await _statFile(logical);
  if (plain) return { state: 'plain', plainPath: logical, archive: null, size: plain.size, mtimeMs: plain.mtimeMs, birthtimeMs: plain.birthtimeMs, dev: plain.dev, ino: plain.ino, sha256: null };
  const plan = _rowPlan(_manifestRowSync(opts, logical));
  if (plan && plan.kind === 'archive') {
    return { state: plan.state, plainPath: null, archive: plan.archive, size: plan.size, mtimeMs: plan.mtimeMs, birthtimeMs: plan.mtimeMs, dev: 0, ino: 0, sha256: plan.sha256 };
  }
  if (plan) {
    const st = await _statFile(plan.filePath);
    if (st) return { state: plan.state, plainPath: plan.filePath, archive: null, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, dev: st.dev, ino: st.ino, sha256: plan.sha256 };
  }
  return (await _siblingAsync(logical, opts)) || _MISSING();
}

async function statTranscript(p, opts = {}) {
  const src = await resolveTranscriptSource(p, opts);
  return _statView(src);
}

// `dev` / `ino` of a view ARE the identity fence, so every cursor and fingerprint that stores the pair
// keeps working: a plain file (and a trash file with no recorded hash) carries its real dev/ino; a file
// served from a manifest row that records a sha256 carries ('content', '<sha256>:<size>') instead.
function _fenceDevIno(src) {
  const fence = fenceFromStat(src);
  return fence && fence.kind === 'content' ? { dev: 'content', ino: fence.value } : { dev: src.dev, ino: src.ino };
}

function _statView(src) {
  return { exists: src.state !== 'missing', state: src.state, size: src.size, mtimeMs: src.mtimeMs, birthtimeMs: src.birthtimeMs, ..._fenceDevIno(src) };
}

// fs.Stats rounds its Date fields to the nearest millisecond (Node's dateFromMs); so does this.
function _dateFromMs(ms) {
  return new Date(Math.round(Number(ms)));
}

function _statLike(src) {
  return {
    size: src.size, mtimeMs: src.mtimeMs, mtime: _dateFromMs(src.mtimeMs), ctimeMs: src.mtimeMs, ctime: _dateFromMs(src.mtimeMs), atimeMs: src.mtimeMs,
    birthtimeMs: src.birthtimeMs, birthtime: _dateFromMs(src.birthtimeMs),
    ..._fenceDevIno(src), state: src.state, isFile: () => true, isDirectory: () => false,
  };
}

/** Like fs.promises.stat on the logical path: an fs.Stats-shaped object with LOGICAL size, or an ENOENT error. */
async function statTranscriptOrThrow(p, opts = {}) {
  const src = await resolveTranscriptSource(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  return _statLike(src);
}

/**
 * The guard for code that rewrites, truncates or renames a transcript in place ("Write, copy,
 * rename"): a file that is archived or trashed is not the file the caller means to change, so the
 * caller is refused with code `restore_first`. A plain or absent file passes; returns the resolved source.
 */
async function requirePlainForWrite(p, opts = {}) {
  const src = await resolveTranscriptSource(p, { ...opts, learnSiblingLength: false });
  if (src.state !== 'plain' && src.state !== 'missing') {
    throw _codeError('restore_first', `transcript ${p} is ${src.state}; restore it before modifying it`);
  }
  return src;
}

/** Sync twin of statTranscriptOrThrow. */
function statTranscriptOrThrowSync(p, opts = {}) {
  const src = resolveTranscriptSourceSync(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  return _statLike(src);
}

/**
 * The identity fence of a resolved source, i.e. a resolveTranscriptSource result: a plain file is
 * fenced by `dev:ino` (a rename or replacement is a new file); any other state (archived, trashed)
 * has no stable inode, so the fence is `sha256:size` from the manifest. null for a missing file.
 */
function fenceFromStat(view) {
  // `view` = resolveTranscriptSource result (carries sha256); a statTranscript view already holds its fence in dev/ino.
  if (!view || view.state === 'missing' || view.exists === false) return null;
  if (view.state === 'plain' || !view.sha256) return { kind: 'inode', value: `${view.dev}:${view.ino}` };
  return { kind: 'content', value: `${view.sha256}:${view.size}` };
}

async function identityFenceFor(p, opts = {}) {
  return fenceFromStat(await resolveTranscriptSource(p, opts));
}

/** The first `n` bytes (fewer for a shorter file); decodes only the first frame of an archive. */
async function readTranscriptHead(p, n, opts = {}) {
  return readTranscriptRange(p, 0, Math.max(0, Math.floor(n)), opts);
}

/** The last `n` bytes plus the logical size and start offset they came from; decodes only the last frame. */
async function readTranscriptTail(p, n, opts = {}) {
  const src = await resolveTranscriptSource(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  const start = Math.max(0, src.size - Math.max(0, Math.floor(n)));
  const buffer = await readTranscriptRange(p, start, src.size, opts);
  return { buffer, start, size: src.size };
}

function _checkRange(start, endExclusive) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(endExclusive) || start < 0 || endExclusive < start) {
    throw _codeError('RANGE_INVALID', `invalid range [${start}, ${endExclusive})`);
  }
  if (endExclusive - start > MAX_RANGE_BYTES) {
    throw _codeError('RANGE_TOO_LARGE', `range of ${endExclusive - start} bytes exceeds ${MAX_RANGE_BYTES}`);
  }
}

/**
 * A ledgered read must be exactly covered by the frames it resolved to. `_frameSlices` silently skips a
 * gap, which would return short data; an overlap would read a frame twice. Both are index errors, and
 * they are reported here — before the first compressed read.
 */
function _assertFrameCoverage(frames, start, endExclusive, slices) {
  let at = start;
  for (const slice of slices) {
    if (Number(frames[slice.index][0]) + slice.from !== at) {
      throw _codeError('ARCHIVE_INDEX_INVALID', `frames do not cover [${start}, ${endExclusive}) contiguously at ${at}`);
    }
    at += slice.to - slice.from;
  }
  if (at !== endExclusive) throw _codeError('ARCHIVE_INDEX_INVALID', `frames do not cover [${start}, ${endExclusive}) (stopped at ${at})`);
}

// [{ index, from, to }]: the part of each overlapping frame that [start, endExclusive) covers.
function _frameSlices(frames, start, endExclusive) {
  const out = [];
  frames.forEach((f, index) => {
    const uOff = Number(f[0]);
    const uEnd = uOff + Number(f[1]);
    const lo = Math.max(start, uOff);
    const hi = Math.min(endExclusive, uEnd);
    if (hi > lo) out.push({ index, from: lo - uOff, to: hi - uOff });
  });
  return out;
}

async function _readHandleRange(handle, from, to, signal) {
  const buf = Buffer.alloc(to - from);
  let got = 0;
  while (got < buf.length) {
    _throwIfAborted(signal);
    const { bytesRead } = await handle.read(buf, got, buf.length - got, from + got);
    _throwIfAborted(signal);
    if (bytesRead <= 0) break;
    got += bytesRead;
  }
  return got === buf.length ? buf : buf.subarray(0, got);
}

async function _readFileRange(file, from, to) {
  const fh = await fs.promises.open(file, 'r');
  try { return await _readHandleRange(fh, from, to); }
  finally { await fh.close(); }
}

async function readTranscriptRange(p, start, endExclusive, opts = {}) {
  _checkRange(start, endExclusive);
  if (endExclusive === start) return Buffer.alloc(0);
  const src = opts.source || await resolveTranscriptSource(p, opts); // opts.source: a result the caller already resolved
  if (src.state === 'missing') throw _missingError(p);
  if (src.plainPath) return _readFileRange(src.plainPath, start, Math.min(endExclusive, src.size));
  const parts = [];
  for (const slice of _frameSlices(src.archive.frames, start, Math.min(endExclusive, src.size))) {
    const lease = await acquireDecodedFrame(src.archive, slice.index, opts);
    try { parts.push(await _readHandleRange(lease.handle, slice.from, slice.to, opts.signal)); }
    finally { await lease.close(); }
  }
  return Buffer.concat(parts);
}

/**
 * ONE positional reader over the logical transcript: a plain file opens exactly ONE FileHandle and every read seeks by position
 * (`filehandle.read(..., position)` leaves the file position unchanged), so a caller walking the file
 * in many blocks pays one open instead of one per block. Any other source (an archived manifest member,
 * a trashed original, a `.zst` sibling) keeps its own per-read path: each `read` delegates to
 * {@link readTranscriptRange}, which decodes only the frames it touches, and `close` is a no-op — the
 * archive frame cache owns its own handles.
 *
 * Resolution is the caller's first step; pass its result as `opts.source` so this opens the file the
 * caller stat'ed. `read(start, endExclusive)` never returns bytes past the logical end of the file
 * (`Math.min(endExclusive, size)`), exactly like readTranscriptRange. `opts.signal` cancels a read.
 */
async function openTranscriptReader(p, opts = {}) {
  const src = opts.source || await resolveTranscriptSource(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  const size = Math.max(0, Number(src.size) || 0);
  if (src.plainPath) {
    const handle = await fs.promises.open(src.plainPath, 'r');
    let closed = false;
    return {
      size,
      state: src.state,
      async read(start, endExclusive) {
        _checkRange(start, endExclusive);
        const to = Math.min(endExclusive, size);
        if (to <= start) return Buffer.alloc(0);
        return _readHandleRange(handle, start, to, opts.signal);
      },
      async close() {
        if (closed) return; // idempotent: a caller's `finally` may run after an explicit close
        closed = true;
        await handle.close();
      },
    };
  }
  return {
    size,
    state: src.state,
    async read(start, endExclusive) {
      _checkRange(start, endExclusive);
      const to = Math.min(endExclusive, size);
      if (to <= start) return Buffer.alloc(0);
      return readTranscriptRange(p, start, to, { ...opts, source: src });
    },
    async close() {},
  };
}

// ---------------------------------------------------------------------------------------------
// Composer transcript isolation: bounded async prefix.
//
// A prefix read returns only the first `maxBytes` logical bytes and NEVER creates a full-frame
// cache .bin/temp file. It does not require a sibling's decoded length: a manifest frame's bounds
// come from its index, a sibling's compressed extent from the physical stat. Unknown-length
// manifest frames are trusted only through their indexed uncompressed length; an unknown-length
// sibling simply ends when its decompressor does (a short prefix is honest, not an error).

function _prefixBounds(maxBytes) {
  if (!Number.isSafeInteger(maxBytes)) throw _codeError('RANGE_INVALID', `invalid prefix length ${maxBytes}`);
  if (maxBytes < 0) throw _codeError('RANGE_INVALID', `invalid prefix length ${maxBytes}`);
  if (maxBytes > MAX_RANGE_BYTES) throw _codeError('RANGE_TOO_LARGE', `prefix of ${maxBytes} bytes exceeds ${MAX_RANGE_BYTES}`);
  return maxBytes;
}

function _throwIfAborted(signal) {
  if (signal && signal.aborted) throw _abortError();
}

// The SINGLE lifecycle owner for one decoder. One decoder, one owner, one stop path.
//
// The consumer outcome (bounded bytes retained, or a decode/abort/verify error) and the decoder's
// closure are two separate promises:
//   * `outcome` settles the moment the prefix is complete, the decoder errors, the caller aborts, or
//     the decoder closes before finishing;
//   * `closed` settles on the decoder's REAL 'close' event.
//
// `settle(error, ended)` is the ONE stop path, and it stops upstream SYNCHRONOUSLY -- pause() then
// destroy() happen inside settle, before any await -- so a producer that would keep pushing past the
// prefix is not drained. A sticky 'error' listener and the 'close' listener are installed before any
// data can flow, so a late error (after the prefix is done) is observed and never surfaces as an
// unhandled 'error' event.
//
// CLOSURE is the 'close' event, never the error and never `decoder.closed`: with a withheld `_destroy`
// callback, `destroy()` sets `destroyed` true while `closed` stays FALSE until the callback releases,
// and the 'close' event fires only after that. (`decoder.destroy()` is idempotent, so no try/catch is
// used or needed around it.)
//
// `frameLen >= 0` (known length): a full frame must reach its natural 'end' having decoded exactly
// `frameLen` bytes, else ARCHIVE_VERIFY_FAILED. `frameLen < 0` (unknown length, e.g. a headerless
// sibling): an early stop at `budget` is a valid partial prefix and no length is verified.
async function _readPrefixFrame(decoder, { budget, frameLen, requireFrameEnd, frameIndex, signal }) {
  const chunks = [];
  let held = 0;
  let frameTotal = 0;
  let done = false;

  let settleOwner;
  const outcome = new Promise((resolve, reject) => { settleOwner = { resolve, reject }; });
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  const onError = (err) => settle(err, false);
  const onClose = () => {
    // A close before the consumer finished is a premature close, not a successful partial prefix.
    if (!done) settle(_codeError('ARCHIVE_VERIFY_FAILED', `frame ${frameIndex} closed before the prefix completed`), false);
    resolveClosed();
  };
  function onData(piece) {
    if (done) return;
    const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
    frameTotal += buf.length;
    if (frameLen >= 0 && frameTotal > frameLen) { settle(_codeError('ARCHIVE_VERIFY_FAILED', `frame ${frameIndex} decoded past its indexed length`), false); return; }
    const room = budget - held;
    if (room > 0) {
      if (buf.length <= room) { chunks.push(buf); held += buf.length; }
      else { chunks.push(buf.subarray(0, room)); held += room; }
    }
    if (!requireFrameEnd && held >= budget) settle(null, false);
  }
  function onEnd() {
    if (done) return;
    if (frameLen >= 0 && frameTotal !== frameLen) { settle(_codeError('ARCHIVE_VERIFY_FAILED', `frame ${frameIndex} decoded to ${frameTotal} bytes, expected ${frameLen}`), false); return; }
    settle(null, true);
  }
  let onAbort = null;
  // `settle` is the single stop path: idempotent (a late 'error' after completion is ignored), stops
  // upstream synchronously, detaches the data/end/abort listeners, and settles the consumer outcome
  // exactly once. Node's `destroy()` is idempotent, so it is called unconditionally.
  function settle(error, ended) {
    if (done) return;
    done = true;
    decoder.pause();
    decoder.destroy();
    decoder.removeListener('data', onData);
    decoder.removeListener('end', onEnd);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    if (error) settleOwner.reject(error);
    else settleOwner.resolve({ part: Buffer.concat(chunks, held), ended });
  }

  try {
    // Install the lifecycle observers FIRST, before consulting any terminal state, so an error that
    // arrives around now is never missed.
    decoder.on('error', onError); // sticky: stays until the real close, so a late error is observed
    decoder.on('close', onClose);
    // `closed`: the stream is already done, so its own 'close' may have fired before our listener was
    // attached -- and `decoder.closed === true` does NOT prove that event (or a pending 'error') has
    // already been delivered: Node defers that notification (an already-closed stream's terminal
    // notification runs on a later microtask/tick). Awaiting the public terminal notification keeps
    // this lifecycle's sticky 'error' listener installed until then, so a pending error is delivered to
    // `onError` instead of surfacing as an uncaught 'error' event. `cleanup: true` is what removes the
    // listeners `finished` itself adds.
    if (decoder.closed) {
      finished(decoder, { cleanup: true }).then(resolveClosed, resolveClosed);
      settle(decoder.errored || _codeError('ARCHIVE_VERIFY_FAILED', `frame ${frameIndex} decoder was already closed`), false);
      return await outcome;
    }
    // `errored`: a failure is already recorded, but 'close' has NOT fired yet (a withheld `_destroy`
    // callback can hold it), and no further 'error' will necessarily be emitted. Surface the recorded
    // error now, but do NOT resolve closure here -- the `finally` below still awaits the real 'close'.
    if (decoder.errored) {
      settle(decoder.errored, false);
      return await outcome;
    }
    // Consumer listeners are installed only once the decoder is known-live and un-errored.
    decoder.on('data', onData);
    decoder.on('end', onEnd);
    if (signal) {
      if (signal.aborted) { settle(_abortError(), false); return await outcome; }
      onAbort = () => settle(_abortError(), false);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    return await outcome;
  } finally {
    // Await the decoder's own close, then its codec pipeline's completion: 'close' on the decoder alone
    // does NOT prove the archive input reader is closed, and admission must not be released before the
    // whole decode (input + decoder) has finished. A custom-factory decoder resolves immediately.
    await closed;
    await waitForDecodedFrameClose(decoder);
    decoder.removeListener('error', onError);
    decoder.removeListener('close', onClose);
  }
}

async function _readTranscriptPrefixPlain(plainPath, maxBytes, src, opts, signal) {
  const want = Math.min(maxBytes, Math.max(0, Number(src.size) || 0));
  if (want <= 0) return Buffer.alloc(0);
  _throwIfAborted(signal);
  const fh = await fs.promises.open(plainPath, 'r');
  try {
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      _throwIfAborted(signal);
      const { bytesRead } = await fh.read(buf, got, want - got, got);
      // Recheck AFTER the awaited read: an abort during a pending read must still surface, not a
      // silent success that ignores the caller's cancellation.
      _throwIfAborted(signal);
      if (bytesRead <= 0) break;
      got += bytesRead;
    }
    _throwIfAborted(signal);
    return got === want ? buf : buf.subarray(0, got);
  } finally {
    await fh.close();
  }
}

/**
 * The first `maxBytes` logical bytes of a transcript (fewer for a shorter file). `maxBytes` 0 returns
 * an empty buffer without any IO. Reads only the frames it needs and retains only the prefix; no
 * full-frame cache entry is created. `opts.signal` (AbortSignal) cancels a queued or in-flight read.
 */
async function readTranscriptPrefix(p, maxBytes, opts = {}) {
  const limit = _prefixBounds(maxBytes);
  if (limit === 0) return Buffer.alloc(0);
  const signal = opts.signal;
  _throwIfAborted(signal);
  // `learnSiblingLength: false` keeps an unknown-length sibling unknown (no total-size decode).
  const src = opts.source || await resolveTranscriptSource(p, { ...opts, learnSiblingLength: false });
  // Re-check the signal after resolution: an abort that lands during resolution must surface as
  // AbortError, not as a successful read or an ENOENT for an empty/missing source.
  _throwIfAborted(signal);
  if (src.state === 'missing') throw _missingError(p);
  if (src.plainPath) return _readTranscriptPrefixPlain(src.plainPath, limit, src, opts, signal);
  const frames = src.archive.frames;
  const size = Number(src.size);
  const knownSize = Number.isFinite(size) && size >= 0;
  const want = knownSize ? Math.min(limit, size) : limit;
  const chunks = [];
  let at = 0; // logical offset consumed
  let held = 0; // bytes retained (equals `at` while whole frames are consumed)
  for (let index = 0; index < frames.length && held < want; index++) {
    _throwIfAborted(signal);
    const frame = frames[index];
    const uOff = Number(frame[0]);
    const uLen = Number(frame[1]);
    if (uOff > at) break; // a gap in the index: never invent bytes to bridge it
    if (uLen < 0) {
      // Unknown-length frame (a headerless sibling): stream until its decoder ends or the prefix
      // is satisfied. A short result is honest; there is no indexed length to verify against, and no
      // later frame to advance to.
      const part = await _withDecoder(async () => {
        _throwIfAborted(signal);
        const decoder = ((opts && opts.decoderFactory) || decodeFrame)(src.archive.path, frame);
        const { part: got } = await _readPrefixFrame(decoder, { budget: want - held, frameLen: -1, requireFrameEnd: false, frameIndex: index, signal });
        return got;
      }, signal);
      chunks.push(part);
      held += part.length;
      at = uOff + part.length;
      break;
    }
    // Frames before this one were awaited to close, so a fully-behind frame needs no decoder.
    if (uOff + uLen <= at) continue;
    // A frame is only "fully exhausted" (and its length verified) when the caller still needs bytes
    // BEYOND it. When the prefix ends inside this frame, stop early and skip verification.
    const needBeyond = want - held > uLen;
    const budget = needBeyond ? uLen : want - held;
    const part = await _withDecoder(async () => {
      _throwIfAborted(signal);
      const decoder = ((opts && opts.decoderFactory) || decodeFrame)(src.archive.path, frame);
      const { part: got } = await _readPrefixFrame(decoder, { budget, frameLen: uLen, requireFrameEnd: needBeyond, frameIndex: index, signal });
      return got;
    }, signal);
    chunks.push(part);
    held += part.length;
    at = uOff + uLen;
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, held);
}

/** Like fs.createReadStream: `end` is INCLUSIVE; omitted `end` reads to the end of the file. */
function createTranscriptReadStream(p, opts = {}) {
  const highWaterMark = Number(opts.highWaterMark) > 0 ? Number(opts.highWaterMark) : 1 << 20;
  const start = Math.max(0, Number(opts.start) || 0);
  async function* chunks() {
    const src = await resolveTranscriptSource(p, opts);
    if (src.state === 'missing') throw _missingError(p);
    if (src.plainPath) {
      yield* fs.createReadStream(src.plainPath, { start, end: opts.end === undefined ? undefined : opts.end, highWaterMark });
      return;
    }
    const endExclusive = Math.min(src.size, opts.end === undefined ? src.size : Number(opts.end) + 1);
    for (const slice of _frameSlices(src.archive.frames, start, endExclusive)) {
      const lease = await acquireDecodedFrame(src.archive, slice.index, opts);
      try {
        // FileHandle.createReadStream(autoClose:false) still closes its handle on explicit destroy
        // in Node 25.2.1. Positional reads keep each consumer's stop path independent of other leases.
        for (let at = slice.from; at < slice.to;) {
          const chunk = await _readHandleRange(lease.handle, at, Math.min(slice.to, at + highWaterMark), opts.signal);
          if (!chunk.length) break;
          at += chunk.length;
          yield chunk;
        }
      } finally {
        await lease.close(); // the pending positional read has settled before generator finalization
      }
    }
  }
  return Readable.from(chunks(), { objectMode: false, highWaterMark, signal: opts.signal });
}

/**
 * [start, endExclusive) of the logical file assembled from <=32 MiB range reads, so a span larger than
 * MAX_RANGE_BYTES works (`opts.maxBytes` caps it, default 1 GiB). Fewer bytes come back when the file is shorter.
 */
async function readTranscriptSpan(p, start, endExclusive, opts = {}) {
  const src = opts.source || await resolveTranscriptSource(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  const end = Math.min(endExclusive, src.size);
  const max = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 1024 * 1024 * 1024;
  if (end - start > max) throw _codeError('RANGE_TOO_LARGE', `span of ${end - start} bytes exceeds ${max}`);
  const parts = [];
  for (let at = start; at < end; at += WHOLE_READ_PIECE) parts.push(await readTranscriptRange(p, at, Math.min(end, at + WHOLE_READ_PIECE), { ...opts, source: src }));
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

/** The whole logical file as a Buffer (streamed, so an archive decodes frame by frame). `opts.maxBytes` caps it (default MAX_RANGE_BYTES). */
async function readTranscriptBuffer(p, opts = {}) {
  const max = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_RANGE_BYTES;
  const chunks = [];
  let total = 0;
  for await (const chunk of createTranscriptReadStream(p, opts)) {
    total += chunk.length;
    if (total > max) throw _codeError('RANGE_TOO_LARGE', `transcript exceeds ${max} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readTranscriptText(p, opts = {}) {
  return (await readTranscriptBuffer(p, opts)).toString('utf8');
}

async function listTranscriptMembers(unitId, opts = {}) {
  const db = _manifestDb(opts);
  if (!db || !_tableExists(db)) return [];
  return db.prepare('SELECT source_path, member_kind, state, size_bytes FROM source_archive_manifest WHERE unit_id = ? ORDER BY source_path')
    .all(String(unitId))
    .map((r) => ({ sourcePath: r.source_path, memberKind: r.member_kind, state: r.state, size: Number(r.size_bytes) || 0 }));
}

// ---------------------------------------------------------------------------------------------
// The `.bak` -> live copy sites must not run when the manifest owns the
// live path: an archived, trashed, cold or corrupt member is brought back by the restore ladder
// (restoreUnit), which restamps the import cursors; a blind copy would create a second inode the cursors
// do not know. `planned`, `hot` and no row at all keep today's behaviour.
const BAK_COPY_BLOCKED_STATES = new Set(['archived', 'original_trashed', 'cold', 'corrupt']);

/** The manifest row for `sourcePath`, or null (also when no manifest handle is registered). */
function manifestRowSync(sourcePath, opts = {}) {
  return _manifestRowSync(opts, sourcePath);
}

/** True when the manifest row for `livePath` forbids copying a `.bak` over it. */
function manifestBlocksBakCopy(livePath, opts = {}) {
  const row = _manifestRowSync(opts, livePath);
  return Boolean(row) && BAK_COPY_BLOCKED_STATES.has(row.state);
}

/**
 * Copy `<id>.jsonl.bak` to `<id>.jsonl` when the live file is missing and the manifest does not own it.
 * Never overwrites. Returns { copied, reason }.
 */
async function copyBakToMissingLive(bakPath, opts = {}) {
  const livePath = String(bakPath).replace(/\.bak$/, '');
  if (manifestBlocksBakCopy(livePath, opts)) return { copied: false, reason: 'manifest_owned' };
  if (await _statFile(livePath)) return { copied: false, reason: 'live_exists' };
  try {
    await fs.promises.copyFile(bakPath, livePath, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if (err && err.code === 'EEXIST') return { copied: false, reason: 'live_exists' }; // expected: the live file appeared since the check
    throw err;
  }
  return { copied: true, reason: 'copied' };
}

/**
 * Copy a content `<X>.jsonl.bak` twin onto an EXPLICIT plain name (`livePath`), never overwriting
 * anything -- the boot guard's restore (`memda-transcript.js`'s `restoreBakTwinForSession`).
 *
 * Why this is not {@link copyBakToMissingLive}: that one derives its destination from the twin's own name
 * (`<X>.jsonl.bak` -> `<X>.jsonl`), which is the session's name only when the two spellings agree -- and
 * they need not: the migrator never rewrites a carried session id (`packages/shared/session-id.js`), so a hub home
 * holds `<bare uuid>.jsonl.bak` while the boot opens `<carried prefix><uuid>.jsonl`. Here the destination
 * is nameable, and everything else is the same: EXCL (a plain log that appeared since the caller's probe is
 * never replaced) and the manifest block that leaves an archived/trashed/cold member to the restore ladder.
 * The twin is KEPT (a copy, never a move), so the operation stays reversible. Returns { copied, reason }.
 */
async function copyBakTwinToSession(livePath, bakPath, opts = {}) {
  if (manifestBlocksBakCopy(livePath, opts)) return { copied: false, reason: 'manifest_owned' };
  try {
    await fs.promises.copyFile(bakPath, livePath, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    // expected: the plain log appeared between the caller's probe and this copy -> not ours to touch
    if (error && error.code === 'EEXIST') return { copied: false, reason: 'live_exists' };
    throw error; // RETHROW: any other copy failure must not be read as "restored"; the caller refuses and reports
  }
  return { copied: true, reason: 'copied' };
}

/** Directory entries of a provider transcript root (Dirent objects, directories only). */
async function listTranscriptProjectDirs(root) {
  return (await fs.promises.readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory());
}

/**
 * Raw entry names of a provider transcript root directory, in filesystem order. A named passthrough of
 * fs.readdirSync for callers that enumerate the root's children themselves (lib/resume-preflight.js's
 * stale-DB recovery scan of ~/.claude/projects). Deliberately identical to the plain directory read: the
 * same order, the same thrown error (ENOENT/ENOTDIR reach the caller), no filtering and no sorting, so
 * a caller's candidate order and its missing-directory handling do not change.
 */
function listTranscriptRootEntriesSync(root) {
  return fs.readdirSync(root);
}

// ---------------------------------------------------------------------------------------------
// Sync twins. Callers are being burned down: lib/session-history.js (`_codexReadablePath`, the Codex
// rollout readers and metadata memo) and lib/jsonl-conversation-parser.js (parseSessionFiles).


function resolveTranscriptSourceSync(p, opts = {}) {
  opts = _withBudget(opts);
  const logical = logicalTranscriptPath(p);
  const plain = _statFileSync(logical);
  if (plain) return { state: 'plain', plainPath: logical, archive: null, size: plain.size, mtimeMs: plain.mtimeMs, birthtimeMs: plain.birthtimeMs, dev: plain.dev, ino: plain.ino, sha256: null };
  const plan = _rowPlan(_manifestRowSync(opts, logical));
  if (plan && plan.kind === 'archive') {
    return { state: plan.state, plainPath: null, archive: plan.archive, size: plan.size, mtimeMs: plan.mtimeMs, birthtimeMs: plan.mtimeMs, dev: 0, ino: 0, sha256: plan.sha256 };
  }
  if (plan) {
    const st = _statFileSync(plan.filePath);
    if (st) return { state: plan.state, plainPath: plan.filePath, archive: null, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, dev: st.dev, ino: st.ino, sha256: plan.sha256 };
  }
  return _siblingSync(logical, opts) || _MISSING();
}

function statTranscriptSync(p, opts = {}) {
  return _statView(resolveTranscriptSourceSync(p, opts));
}

function readTranscriptRangeSync(p, start, endExclusive, opts = {}) {
  opts = _withBudget(opts);
  _checkRange(start, endExclusive);
  if (endExclusive === start) return Buffer.alloc(0);
  const src = opts.source || resolveTranscriptSourceSync(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  if (src.plainPath) return _readFileRangeSync(src.plainPath, start, Math.min(endExclusive, src.size));
  const upper = Math.min(endExclusive, src.size);
  if (start >= upper) return Buffer.alloc(0); // at or past the end of the logical file
  const slices = _frameSlices(src.archive.frames, start, upper);
  if (_ledgerOf(opts)) _assertFrameCoverage(src.archive.frames, start, upper, slices);
  const parts = [];
  for (const slice of slices) {
    parts.push(_readFileRangeSync(_decodeFrameSync(src.archive, slice.index, opts, false), slice.from, slice.to));
  }
  return Buffer.concat(parts);
}

/**
 * Sequential `chunkSize` pieces of the logical file from `from` to the size at the time of the call
 * (resolved once). Throws ENOENT when the transcript is missing, like the fs.openSync it replaces.
 */
function* readTranscriptChunksSync(p, chunkSize, opts = {}) {
  opts = _withBudget(opts);
  const source = resolveTranscriptSourceSync(p, opts);
  if (source.state === 'missing') throw _missingError(p);
  const size = Math.max(1, Math.floor(Number(chunkSize) || 1 << 20));
  for (let pos = Math.max(0, Math.floor(Number(opts.from) || 0)); pos < source.size;) {
    const chunk = readTranscriptRangeSync(p, pos, Math.min(source.size, pos + size), { ...opts, source });
    if (chunk.length === 0) return;
    pos += chunk.length;
    yield chunk;
  }
}

/**
 * A positional reader over the logical file, for code that loops over fixed windows (`readSync(buf, off, len, pos)`).
 * The source is resolved once; each read is one range read, so an archive decodes only the frames it touches.
 */
function openTranscriptReaderSync(p, opts = {}) {
  opts = _withBudget(opts);
  const source = resolveTranscriptSourceSync(p, opts);
  if (source.state === 'missing') throw _missingError(p);
  return {
    size: source.size,
    state: source.state,
    readSync(buffer, offset, length, position) {
      const at = Math.max(0, Math.floor(Number(position) || 0));
      const chunk = readTranscriptRangeSync(p, at, at + Math.max(0, length), { ...opts, source });
      chunk.copy(buffer, offset);
      return chunk.length;
    },
  };
}

/**
 * An fs-shaped subset (`openSync`, `fstatSync`, `readSync`, `closeSync`) for the descriptor-based history windows
 * (lib/transcript-history-window.js and its Claude / Codex readers). A file that is on disk under its own name
 * gets a REAL descriptor, so fstat and reads behave exactly as before; an archived file gets a virtual
 * (negative) descriptor whose fstat carries the content fence and whose reads decode only the frames they touch.
 */
const _virtualFds = new Map();
let _nextVirtualFd = -1000;

/** The virtual entry for `fd`, or EBADF when it is unknown. */
function _virtualFd(fd) {
  const entry = _virtualFds.get(fd);
  if (!entry) throw Object.assign(new Error('EBADF: bad file descriptor'), { code: 'EBADF' });
  return entry;
}

function _fdOpen(p, opts) {
  // The historical second argument is a read-mode string, not an options object.
  const scoped = _withBudget(opts !== null && typeof opts === 'object' ? opts : undefined);
  const source = resolveTranscriptSourceSync(p, scoped);
  if (source.state === 'missing') throw _missingError(p);
  if (source.plainPath) return fs.openSync(source.plainPath, 'r');
  const fd = _nextVirtualFd;
  _nextVirtualFd -= 1;
  _virtualFds.set(fd, { p, source, view: _statLike(source), opts: scoped });
  return fd;
}

function _fdStat(fd) {
  return fd >= 0 ? fs.fstatSync(fd) : _virtualFd(fd).view;
}

function _fdRead(fd, buffer, offset, length, position) {
  if (fd >= 0) return fs.readSync(fd, buffer, offset, length, position);
  const { p, source, opts } = _virtualFd(fd);
  const at = Math.max(0, Math.floor(Number(position) || 0));
  const chunk = readTranscriptRangeSync(p, at, at + Math.max(0, length), { ...opts, source });
  chunk.copy(buffer, offset);
  return chunk.length;
}

function _fdClose(fd) {
  if (fd >= 0) return fs.closeSync(fd);
  _virtualFd(fd);
  _virtualFds.delete(fd);
  return undefined;
}

const fileOps = { openSync: _fdOpen, fstatSync: _fdStat, readSync: _fdRead, closeSync: _fdClose };

/**
 * The same four-method descriptor interface as `fileOps`, closed over ONE validated budget and ONE
 * request-scoped ledger. Repeat reads of a frame — a prefix then a tail, an open then many readSyncs —
 * are charged once, and a frame the budget cannot admit is refused before any compressed read or decode.
 * With no bounded option supplied this is exactly `fileOps`: no ledger, no validation, no extra I/O.
 */
function createTranscriptFileOps(options = {}) {
  const budget = _normalizeDecodeBudget(options);
  const scoped = budget ? { ...options, [LEDGER]: { budget, frames: new Set(), learnedDecoded: new Set(), decoded: 0, compressed: 0 } } : options;
  // This instance owns the descriptors it opens: the shared global helpers stay exactly as they are, and
  // ownership is asserted here, so one request's budget cannot be spent through another instance's handle.
  const owned = new Set();
  const assertOwned = (fd) => {
    if (!owned.has(fd)) throw Object.assign(new Error(`EBADF: bad file descriptor ${fd}`), { code: 'EBADF' });
  };
  return {
    openSync: (p) => { const fd = _fdOpen(p, scoped); owned.add(fd); return fd; },
    fstatSync: (fd) => { assertOwned(fd); return _fdStat(fd); },
    // The virtual descriptor captured at open time already carries this instance's ledger.
    readSync: (fd, buffer, offset, length, position) => { assertOwned(fd); return _fdRead(fd, buffer, offset, length, position); },
    closeSync: (fd) => { assertOwned(fd); try { return _fdClose(fd); } finally { owned.delete(fd); } },
  };
}

const WHOLE_READ_PIECE = 32 * 1024 * 1024;

/**
 * [start, endExclusive) of the logical file, assembled from <=32 MiB range reads so a span larger than
 * MAX_RANGE_BYTES works (`opts.maxBytes` caps it, default 1 GiB). Fewer bytes come back when the file is shorter.
 */
function readTranscriptSpanSync(p, start, endExclusive, opts = {}) {
  opts = _withBudget(opts);
  const src = opts.source || resolveTranscriptSourceSync(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  const end = Math.min(endExclusive, src.size);
  const max = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 1024 * 1024 * 1024;
  if (end - start > max) throw _codeError('RANGE_TOO_LARGE', `span of ${end - start} bytes exceeds ${max}`);
  const parts = [];
  for (let at = start; at < end; at += WHOLE_READ_PIECE) parts.push(readTranscriptRangeSync(p, at, Math.min(end, at + WHOLE_READ_PIECE), { ...opts, source: src }));
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

/** Sync twin of readTranscriptBuffer: the whole logical file (`opts.maxBytes`, default 512 MiB). */
function readTranscriptBufferSync(p, opts = {}) {
  opts = _withBudget(opts);
  const src = resolveTranscriptSourceSync(p, opts);
  if (src.state === 'missing') throw _missingError(p);
  return readTranscriptSpanSync(p, 0, src.size, { maxBytes: 512 * 1024 * 1024, ...opts, source: src });
}

module.exports = {
  resolveTranscriptSource,
  statTranscript,
  statTranscriptOrThrow,
  statTranscriptOrThrowSync,
  requirePlainForWrite,
  readTranscriptRange,
  openTranscriptReader,
  createTranscriptReadStream,
  readTranscriptBuffer,
  readTranscriptSpan,
  readTranscriptText,
  listTranscriptMembers,
  listTranscriptMembersInDir,
  manifestRowSync,
  manifestBlocksBakCopy,
  copyBakToMissingLive,
  copyBakTwinToSession,
  listTranscriptProjectDirs,
  listTranscriptRootEntriesSync,
    setDefaultManifestSource,
  identityFenceFor,
  fenceFromStat,
  readTranscriptHead,
  readTranscriptTail,
  readTranscriptPrefix,
  resolveTranscriptSourceSync,
  statTranscriptSync,
  readTranscriptRangeSync,
  readTranscriptChunksSync,
  openTranscriptReaderSync,
  fileOps,
  createTranscriptFileOps,
  readTranscriptSpanSync,
  readTranscriptBufferSync,
  logicalTranscriptPath,
  isZstSiblingName,
  zstdContentSize,
  MAX_RANGE_BYTES,
  DEFAULT_CACHE_MAX_BYTES,
  cacheTempPath,
  CACHE_TEMP_RE,
  CACHE_TEMP_STALE_MS,
  CACHE_TEMP_SWEEP_INTERVAL_MS,
  sweepStaleCacheTempsAsync,
  removeCacheTempsForThreadAsync,
};

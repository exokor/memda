'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const { scanArchiveRows, ArchiveReadBudgetError } = require('./bounded-archive-reader');
const { createArchiveByteBudget, globalArchiveWriterBacklog } = require('./bounded-archive-budget');
const { DEFAULT_BLOCK_BYTES, DEFAULT_BLOCK_ROWS } = require('./scrollback-block-store');
const { createArchiveBlockReader } = require('./scrollback-archive-block-reader');
const { mergeGapsWithQuarantine, _lockPath: _quarantineLockPath } = require('./scrollback-archive-quarantine');

// Append-only, per-session terminal history. Legacy hourly JSONL/gzip remains the
// durable authority; bounded derived blocks make deep reads seekable. All filesystem
// work is async, gaps are explicit, and retention removes oldest sealed shards first.

const ARCHIVE_ENABLED = process.env.CTM_SCROLLBACK_ARCHIVE !== '0'; // default ON
const ARCHIVE_SHARD_MS = Number(process.env.CTM_ARCHIVE_SHARD_MS) || 3_600_000;
const ARCHIVE_MAX_BYTES_PER_SESSION = Number(process.env.CTM_ARCHIVE_MAX_BYTES) || 256 * 1024 * 1024;
const ARCHIVE_MAX_AGE_MS = Number(process.env.CTM_ARCHIVE_MAX_AGE_MS) || 14 * 86_400_000;
const ARCHIVE_FLUSH_MS = Number(process.env.CTM_ARCHIVE_FLUSH_MS) || 250;
// Bounds the in-memory `pending` buffer append feeds and only the 250ms(-ish)
// timer drains -- a flush stall (blocked disk, a pathological session flooding rows) used to
// let `pending` grow without limit. `'0'` is deliberately NOT "unlimited": the `||` short-
// circuits a falsy env value straight to the 200000 default below, same idiom as every other
// numeric guard in this file, and the outer `Math.max(1000, ...)` stops an operator-supplied
// value from disabling the cap entirely by setting it absurdly low.
// Sized as WEDGE protection, not throughput management: 200k rows is a bounded ceiling for a
// genuinely stalled writer, but far above any legitimate burst (a large legitimate capture
// burst must never trip it -- dropping rows there is a lossy archive, the standing anti-goal). The chained
// drain in append's.finally keeps sustained overruns converging without the 250ms timer.
const ARCHIVE_PENDING_MAX_ROWS = Math.max(1000, Number(process.env.CTM_ARCHIVE_PENDING_MAX_ROWS) || 200000);
// Sized above the existing 200k-row wedge cap so a legitimate 100k-row capture burst
// remains lossless; callers with tighter memory envelopes can pass pendingMaxBytes.
const ARCHIVE_PENDING_MAX_BYTES = 32 * 1024 * 1024;

function _defaultDir() {
  return path.join(require('./data-dir').getDataDir(), 'scrollback-archive');
}

// Session ids are uuids/slugs, but guard against path traversal regardless
// (same convention as scrollback-snapshot-store.js's `_safeName`).
function _safeName(sessionId) {
  return String(sessionId || '').replace(/[^A-Za-z0-9._-]/g, '_');
}

function _pad2(n) { return String(n).padStart(2, '0'); }

function _bucketStart(t, shardMs) {
  return Math.floor(t / shardMs) * shardMs;
}

// Default (shardMs >= 1h) shard names are exactly "<YYYYMMDDTHH>" per the
// on-disk format. Finer-grained shardMs (used only by tests, to exercise
// multi-shard/sealing behavior quickly) need extra precision to stay unique:
// minutes+seconds for shardMs >= 1s, plus milliseconds for sub-second
// shardMs -- without the ms digits, two different buckets inside the same
// second would collide on one filename and a due-for-seal shard would never
// look different from the current one. The format is otherwise identical
// (UTC, zero-padded).
function _shardBaseName(bucketStartMs, shardMs) {
  const d = new Date(bucketStartMs);
  const Y = d.getUTCFullYear();
  const Mo = _pad2(d.getUTCMonth() + 1);
  const D = _pad2(d.getUTCDate());
  const H = _pad2(d.getUTCHours());
  if (shardMs >= 3_600_000) return `${Y}${Mo}${D}T${H}`;
  const Mi = _pad2(d.getUTCMinutes());
  const S = _pad2(d.getUTCSeconds());
  if (shardMs >= 1000) return `${Y}${Mo}${D}T${H}${Mi}${S}`;
  const Ms = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${Y}${Mo}${D}T${H}${Mi}${S}${Ms}`;
}

function _parseShardBase(base) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2,9})$/.exec(base);
  if (!m) return null;
  const [, Y, Mo, D, rest] = m;
  const H = rest.slice(0, 2);
  const Mi = rest.length >= 4 ? rest.slice(2, 4) : '00';
  const S = rest.length >= 6 ? rest.slice(4, 6) : '00';
  const Ms = rest.length >= 9 ? rest.slice(6, 9) : '000';
  return Date.UTC(Number(Y), Number(Mo) - 1, Number(D), Number(H), Number(Mi), Number(S), Number(Ms));
}

function createScrollbackArchive(options = {}) {
  const dir = options.dir ? path.resolve(String(options.dir)) : _defaultDir();
  const fsx = options.fs || fs;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const shardMs = Number(options.shardMs) || ARCHIVE_SHARD_MS;
  const maxBytesPerSession = Number(options.maxBytesPerSession) || ARCHIVE_MAX_BYTES_PER_SESSION;
  const maxAgeMs = Number(options.maxAgeMs) || ARCHIVE_MAX_AGE_MS;
  // `Number(options.flushMs) || ARCHIVE_FLUSH_MS` treated an explicit `flushMs: 0`
  // (honest "no default interval, flush deterministically instead" -- every test in this
  // suite passes it) the same as "not provided", silently substituting 250ms back in. The
  // minimal semantically-honest fix is to only fall back to the default when `flushMs` was
  // never supplied at all; an explicit 0 (or any other finite non-negative number) is taken
  // literally. `_scheduleTimer` already treats `flushMs <= 0` as "no background timer" --
  // that part was always correct -- so this fix makes the module-level `flushMs` variable
  // stop lying to that check.
  const flushMs = options.flushMs !== undefined && Number.isFinite(Number(options.flushMs))
    ? Number(options.flushMs)
    : ARCHIVE_FLUSH_MS;
  // Test seam, like `now`: a test drives ticks itself instead of waiting on the wall clock.
  const scheduleInterval = typeof options.setInterval === 'function' ? options.setInterval : setInterval;
  const pendingMaxRows = Math.max(1, Number(options.pendingMaxRows) || ARCHIVE_PENDING_MAX_ROWS);
  const pendingMaxBytes = Math.max(1, Number(options.pendingMaxBytes) || ARCHIVE_PENDING_MAX_BYTES);
  const blockBytes = Math.max(1, Number(options.blockBytes) || DEFAULT_BLOCK_BYTES);
  const blockRows = Math.max(1, Math.floor(Number(options.blockRows) || DEFAULT_BLOCK_ROWS));
  const archiveBudget = options.archiveBudget || createArchiveByteBudget({
    maxBytes: options.maxWorkingBytes,
    maxJobs: options.maxWorkingJobs,
    maxQueue: options.maxQueue,
  });
  const writerBacklog = options.writerBacklog || globalArchiveWriterBacklog;
  const enabled = options.enabled !== undefined
    ? !!options.enabled
    : process.env.CTM_SCROLLBACK_ARCHIVE !== '0';

  const sessions = new Map(); // sessionId -> { pending: [{r,t,c,a}], droppedRows }
  let rootEnsured = false;
  let timer = null;
  let tickInFlight = false; // re-entrancy guard -- see _scheduleTimer
  let sealCursor = 0; // round-robin pointer for throttled background sealing
  let _writeIndexSeq = 0; // disambiguates concurrent _writeIndex tmp-file names (see _writeIndex)

  function _state(sessionId, create = true) {
    let s = sessions.get(sessionId);
    if (!s && create) { s = { pending: [], pendingBytes: 0, pendingReservations: [], inFlightBytes: 0, droppedRows: 0, persistTail: Promise.resolve() }; sessions.set(sessionId, s); }
    return s;
  }

  function _queuePersistence(state, operation) {
    const task = state.persistTail.then(operation, operation);
    state.persistTail = task;
    return task;
  }

  // A rough byte estimate of one session's still-buffered pending rows, for report()
  // only -- never on the append() hot path. Mirrors the NDJSON line shape _writeRowsToShard
  // serializes, so it tracks the real on-disk cost closely enough to be useful as a gauge.
  function _rowBytes(row) {
    return Buffer.byteLength(JSON.stringify({ r: row.r, t: row.t, c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) }), 'utf8') + 1;
  }

  function _pendingBytes(pending) {
    let total = 0;
    for (const row of pending) total += _rowBytes(row);
    return total;
  }

  function _acceptPendingRows(state, rows) {
    if (rows.length === 0) return false;
    let bytes = 0;
    for (const row of rows) bytes += _rowBytes(row);
    const reservation = writerBacklog.tryReserve(bytes);
    if (!reservation) return false;
    state.pending.push(...rows);
    state.pendingBytes += bytes;
    state.pendingReservations.push(reservation);
    return true;
  }

  async function _ensureRootDir() {
    if (rootEnsured) return;
    await fsx.promises.mkdir(dir, { recursive: true });
    try { await fsx.promises.chmod(dir, 0o700); } catch (_e) { /* expected: chmod is defense-in-depth on top of mkdir's own mode; a failure (e.g. read-only parent) must not block the write path */ }
    rootEnsured = true;
  }

  function _sessionDir(sessionId) {
    return path.join(dir, _safeName(sessionId));
  }

  async function _ensureSessionDir(sdir) {
    await _ensureRootDir();
    await fsx.promises.mkdir(sdir, { recursive: true });
    try { await fsx.promises.chmod(sdir, 0o700); } catch (_e) { /* expected: same rationale as the root dir chmod above */ }
  }

  function _shardPaths(sdir, base) {
    return {
      plain: path.join(sdir, `${base}.rows.jsonl`),
      gz: path.join(sdir, `${base}.rows.jsonl.gz`),
    };
  }

  function _indexPath(sdir) { return path.join(sdir, 'index.json'); }

  // Existence-only check, used where we need a yes/no (not immediately followed by a
  // read of the SAME path -- that pattern belongs to the try/read-and-catch-ENOENT
  // idiom used elsewhere in this file instead, which is one syscall, not two, and has
  // no TOCTOU gap).
  async function _statOrNull(p) {
    try { return await fsx.promises.stat(p); } catch (_e) { return null; }
  }

  const indexedReader = createArchiveBlockReader({
    fs: fsx, budget: archiveBudget, blockBytes, blockRows,
    shardPaths: _shardPaths, statOrNull: _statOrNull,
    maxStores: options.maxBlockStores,
  });

  // index.json is small (shard count is bounded by retention, typically low hundreds
  // at most), but stays off the sync path like everything else in this module -- tmp
  // + rename is still atomic (POSIX rename), just via fs.promises instead of
  // lib/atomic-write.js's sync helper, which is a fine tool for CLI/startup contexts
  // but not for a module that runs in a shared PTY-multiplexing process.
  async function _writeIndex(sdir, idx) {
    await _ensureSessionDir(sdir);
    const p = _indexPath(sdir);
    const data = JSON.stringify(idx);
    // `Date.now()` alone was fine when this write was synchronous (atomicWriteFileSync):
    // a whole write+rename ran to completion before the next one could start, so two
    // calls computing the identical millisecond-granularity tmp name never actually
    // overlapped. Now that this is async, two `_writeIndex` calls for the SAME session
    // (an explicit flush() racing the background timer, in practice) CAN interleave --
    // call B's writeFile can land on call A's still-in-flight tmp path, and whichever
    // renames second then fails with ENOENT (the file it named was already moved by the
    // other call). `_writeIndexSeq` makes every call's tmp path unique regardless of
    // timing, closing that race.
    _writeIndexSeq += 1;
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}.${_writeIndexSeq}`;
    await fsx.promises.writeFile(tmp, data, { mode: 0o600 });
    await fsx.promises.rename(tmp, p);
    try { await fsx.promises.chmod(p, 0o600); } catch (_e) { /* expected: index.json was already written and renamed into place; a chmod failure must not turn a successful write into a thrown error */ }
  }

  // Streaming variant used by range reads and index recovery. It intentionally returns
  // only counters/errors; the caller owns any bounded row map needed for its page.
  async function _scanShard(sdir, base, options = {}) {
    const { plain, gz } = _shardPaths(sdir, base);
    let readAny = false;
    const errors = [];
    const stats = { rowsSeen: 0, malformedRows: 0, bytesRead: 0 };
    for (const file of [{ path: plain, gzip: false }, { path: gz, gzip: true }]) {
      try {
        // eslint-disable-next-line no-await-in-loop -- union order is deterministic
        const result = await scanArchiveRows(file.path, {
          fsModule: fsx, gzip: file.gzip, chunkBytes: options.chunkBytes,
          maxRecordBytes: options.maxRecordBytes, maxReadBytes: options.maxReadBytes,
          signal: options.signal, budget: archiveBudget, priority: options.priority,
          onRow: options.onRow,
        });
        readAny = true;
        stats.rowsSeen += result.rowsSeen;
        stats.malformedRows += result.malformedRows;
        stats.bytesRead += result.bytesRead;
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        if (error && (error.code === 'CTM_ARCHIVE_READ_BUDGET_EXCEEDED'
          || error.code === 'CTM_ARCHIVE_RECORD_TOO_LARGE'
          || error.code === 'CTM_ARCHIVE_BUDGET_EXHAUSTED'
          || error.code === 'ABORT_ERR')) throw error;
        errors.push(error);
      }
    }
    return { readAny, errors, stats };
  }

  async function _rebuildIndex(sdir) {
    let entries = [];
    try { entries = await fsx.promises.readdir(sdir); } catch (_e) { return { shards: {} }; }
    const bases = new Set();
    for (const f of entries) {
      const m = /^(.+)\.rows\.jsonl(\.gz)?$/.exec(f);
      if (m) bases.add(m[1]);
    }
    const shards = {};
    for (const base of Array.from(bases).sort()) {
      let firstRow = Infinity;
      let lastRow = -Infinity;
      // Rebuilding a lost derived index may scan the source, but never retains a whole
      // shard in memory.
      // eslint-disable-next-line no-await-in-loop -- deterministic shard order
      const scanned = await _scanShard(sdir, base, { onRow: (row) => {
        if (row.r < firstRow) firstRow = row.r;
        if (row.r > lastRow) lastRow = row.r;
      } });
      if (!scanned.readAny || firstRow === Infinity) {
        if (scanned.errors.length > 0) throw scanned.errors[0];
        continue;
      }
      const { plain, gz } = _shardPaths(sdir, base);
      // Stat both once (not existsSync-then-statSync, which is redundant syscalls with
      // a TOCTOU gap between them) and derive both `sealed` and `bytes` from the same
      // two results.
      // eslint-disable-next-line no-await-in-loop -- one shard's stats at a time, matching the read above
      const [gzStat, plainStat] = await Promise.all([_statOrNull(gz), _statOrNull(plain)]);
      const sealed = !!gzStat && !plainStat;
      // A base can carry BOTH parts (rows appended after that bucket sealed).
      // Retention accounting must count what is actually on disk, which is the sum --
      // charging only the plain part would under-report a shard that still holds a
      // full sealed half.
      const bytes = ((gzStat && !sealed) ? gzStat.size : 0) + ((sealed ? gzStat : plainStat)?.size || 0);
      shards[base] = { firstRow, lastRow, bytes, sealed };
    }
    const idx = { shards };
    await _writeIndex(sdir, idx);
    return idx;
  }

  async function _loadIndex(sdir) {
    try {
      const raw = await fsx.promises.readFile(_indexPath(sdir), 'utf8');
      const obj = JSON.parse(raw);
      if (obj && obj.shards && typeof obj.shards === 'object') return obj;
    } catch (_e) {
      /* expected: index.json missing or corrupt -- fall through to rebuild from shards on disk, which is the documented recovery path (invariant 2) */
    }
    return _rebuildIndex(sdir);
  }

  async function _writeRowsToShard(sdir, base, rows) {
    await _ensureSessionDir(sdir);
    const { plain } = _shardPaths(sdir, base);
    const data = `${rows.map((r) => JSON.stringify({ r: r.r, t: r.t, c: r.c, a: r.a, ...(typeof r.w === 'boolean' ? { w: r.w } : {}) })).join('\n')}\n`;
    await fsx.promises.appendFile(plain, data, { mode: 0o600 });
    try { await fsx.promises.chmod(plain, 0o600); } catch (_e) { /* expected: the shard content was already appended; a chmod failure must not turn a successful write into a thrown error */ }
    return Buffer.byteLength(data, 'utf8');
  }

  // Gzip a shard's plain file and drop the plain copy. Source and destination are
  // streamed so a multi-gigabyte shard never becomes one Buffer. If an old gzip is
  // present, decompress it as the first segment, then append the late plain segment.
  async function _sealShard(sdir, base) {
    const { plain, gz } = _shardPaths(sdir, base);
    try { await fsx.promises.stat(plain); } catch (_e) { return null; }

    // Atomic replace (tmp + rename), not a bare writeFile. Now that the gz can carry
    // content that exists NOWHERE else once the plain part is unlinked, a crash partway
    // through overwriting it in place would lose the whole shard rather than one row.
    _writeIndexSeq += 1;
    const tmp = `${gz}.tmp.${process.pid}.${Date.now()}.${_writeIndexSeq}`;
    const output = fsx.createWriteStream(tmp, { mode: 0o600 });
    const source = Readable.from((async function* streamSegments() {
      const oldStat = await _statOrNull(gz);
      let lastByte = 10;
      if (oldStat) {
        const oldInput = fsx.createReadStream(gz, { highWaterMark: 64 * 1024 });
        const old = oldInput.pipe(zlib.createGunzip());
        oldInput.once('error', (error) => {
          if (!old.destroyed) old.destroy(error);
        });
        try {
          for await (const chunk of old) {
            if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
            yield chunk;
          }
          // A hand-written/previously torn shard may not end in a newline. Keep the
          // late segment as a distinct NDJSON record rather than joining two objects.
          // The final byte is only a scalar, never the old payload.
        } finally {
          if (!old.destroyed) old.destroy();
          if (!oldInput.destroyed) oldInput.destroy();
        }
      }
      const current = fsx.createReadStream(plain, { highWaterMark: 64 * 1024 });
      if (lastByte !== 10) yield Buffer.from('\n');
      for await (const chunk of current) yield chunk;
    })());
    try {
      await pipeline(source, zlib.createGzip(), output);
    } catch (error) {
      // Never replace a valid sealed source after a read/decode/write failure. The
      // temp file is disposable; both originals remain the recovery authority.
      try { await fsx.promises.unlink(tmp); } catch (_cleanupError) { /* expected: a failed pipeline may not have created a temp file */ }
      throw error;
    }
    await fsx.promises.rename(tmp, gz);
    try { await fsx.promises.chmod(gz, 0o600); } catch (_e) { /* expected: the sealed shard was already written and renamed into place; a chmod failure must not turn a successful seal into a thrown error */ }
    // Only now is the plain part redundant -- the rename above has already published a
    // gz containing it. A failed unlink is harmless: _readShardRows returns the UNION of
    // the two parts, so the leftover plain re-reads as duplicate indices, which callers
    // dedupe, rather than as a shadow.
    try { await fsx.promises.unlink(plain); } catch (_e) { /* expected: the plain copy is now redundant (gz has the content); a failed cleanup just leaves it on disk until the next seal/retention pass */ }
    const stat = await fsx.promises.stat(gz);
    return stat.size;
  }

  async function _deleteShard(sdir, base) {
    const { plain, gz } = _shardPaths(sdir, base);
    try { await fsx.promises.unlink(gz); } catch (_e) { /* expected: the shard may only exist as plain (never sealed) or already be gone */ }
    try { await fsx.promises.unlink(plain); } catch (_e) { /* expected: the shard may only exist as gz (already sealed) or already be gone */ }
    try { await fsx.promises.rm(path.join(sdir, 'blocks-v1', base), { recursive: true, force: true }); } catch (_e) { /* expected: derived blocks may never have been built */ }
  }

  // Enforce byte cap (delete oldest SEALED shards first, current shard
  // always survives) then age cap (any sealed shard older than maxAgeMs).
  // Mutates + persists idx. Returns bytes reclaimed. Deletes are O(1)
  // metadata syscalls regardless of shard size, but still go through
  // fs.promises like everything else in this module (see the module-level
  // ASYNC-BY-DEFAULT note).
  async function _enforceRetention(sdir, idx) {
    // Skip while a quarantine --apply pass (bin/scrollback-archive-quarantine.js) holds this lock and rewrites sealed shards.
    if (await _statOrNull(_quarantineLockPath(sdir))) return 0;
    let reclaimed = 0;
    let changed = false;
    const bases = () => Object.keys(idx.shards).sort();

    let total = bases().reduce((sum, b) => sum + (idx.shards[b].bytes || 0), 0);
    if (total > maxBytesPerSession) {
      for (const b of bases()) {
        if (total <= maxBytesPerSession) break;
        const entry = idx.shards[b];
        if (!entry.sealed) continue; // current/open shard always survives
        // eslint-disable-next-line no-await-in-loop -- deletes must apply in oldest-first order to stop as soon as the cap is met
        await _deleteShard(sdir, b);
        total -= entry.bytes || 0;
        reclaimed += entry.bytes || 0;
        delete idx.shards[b];
        changed = true;
      }
    }

    const nowMs = now();
    for (const b of bases()) {
      const entry = idx.shards[b];
      if (!entry.sealed) continue;
      const bucketStart = _parseShardBase(b);
      if (bucketStart == null) continue;
      const age = nowMs - (bucketStart + shardMs);
      if (age > maxAgeMs) {
        // eslint-disable-next-line no-await-in-loop -- age sweep is a direct caller-initiated request, expected to complete fully
        await _deleteShard(sdir, b);
        reclaimed += entry.bytes || 0;
        delete idx.shards[b];
        changed = true;
      }
    }

    if (changed) await _writeIndex(sdir, idx);
    return reclaimed;
  }

  // Write buffered pending rows for one session to their current-bucket
  // shard(s). Does NOT seal -- sealing is handled separately (see
  // `_sealDueShards` / the throttled background tick) so a burst of pending
  // writes never implies a burst of gzip work on the same call.
  async function _writePending(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return;
    if (state.pending.length === 0) return state.persistTail;
    const rows = state.pending;
    const reservations = state.pendingReservations;
    const batchBytes = state.pendingBytes;
    state.pending = [];
    state.pendingBytes = 0;
    state.pendingReservations = [];
    state.inFlightBytes += batchBytes;
    return _queuePersistence(state, async () => {
      const sdir = _sessionDir(sessionId);
      try {
        await _ensureSessionDir(sdir);
        const idx = await _loadIndex(sdir);

        const groups = new Map(); // base -> rows[]
        for (const row of rows) {
          const t = typeof row.t === 'number' ? row.t : now();
          const bucketStart = _bucketStart(t, shardMs);
          const base = _shardBaseName(bucketStart, shardMs);
          if (!groups.has(base)) groups.set(base, []);
          groups.get(base).push(row);
        }

        for (const [base, groupRows] of groups) {
          groupRows.sort((a, b) => a.r - b.r);
          // eslint-disable-next-line no-await-in-loop -- shards must be written in order, one appendFile per bucket
          const bytesWritten = await _writeRowsToShard(sdir, base, groupRows);
          const entry = idx.shards[base] || { firstRow: null, lastRow: null, bytes: 0, sealed: false };
          for (const r of groupRows) {
            if (entry.firstRow === null || r.r < entry.firstRow) entry.firstRow = r.r;
            if (entry.lastRow === null || r.r > entry.lastRow) entry.lastRow = r.r;
          }
          entry.bytes = (entry.bytes || 0) + bytesWritten;
          entry.sealed = false;
          idx.shards[base] = entry;
        }

        await _writeIndex(sdir, idx);
      } finally {
        state.inFlightBytes = Math.max(0, state.inFlightBytes - batchBytes);
        for (const reservation of reservations) writerBacklog.release(reservation);
      }
    });
  }

  // Seal one specific shard within an already-loaded idx, persist, enforce
  // retention. Shared by the throttled background path (one shard/tick) and
  // the full unthrottled path (`_sealDueShards`, all due shards in one go).
  async function _sealOneShardAndPersist(sdir, idx, base) {
    const compressedSize = await _sealShard(sdir, base);
    if (compressedSize != null) {
      idx.shards[base].bytes = compressedSize;
      idx.shards[base].sealed = true;
    }
    await _writeIndex(sdir, idx);
    await _enforceRetention(sdir, idx);
  }

  // Full/unthrottled: seal every shard for `sessionId` that is no longer the
  // current bucket. Used by explicit flush(sessionId)/flush()/sweep() -- a
  // direct caller-initiated request should complete fully, not be spread
  // across ticks (throttling only matters for the *background* timer, which
  // covers every session at once and could otherwise seal N shards back to
  // back on a single tick).
  async function _sealDueShards(sessionId) {
    const state = _state(sessionId);
    return _queuePersistence(state, async () => {
      const sdir = _sessionDir(sessionId);
      const idx = await _loadIndex(sdir);
      const currentBase = _shardBaseName(_bucketStart(now(), shardMs), shardMs);
      const dueBases = Object.keys(idx.shards).filter((b) => !idx.shards[b].sealed && b !== currentBase);
      for (const base of dueBases) {
        // eslint-disable-next-line no-await-in-loop -- sealing must be sequential, not parallel gzip bursts
        await _sealOneShardAndPersist(sdir, idx, base);
      }
    });
  }

  async function _flushOne(sessionId) {
    await _writePending(sessionId);
    await _sealDueShards(sessionId);
  }

  function _scheduleTimer() {
    if (timer || flushMs <= 0) return;
    const tick = () => {
      // A slow async tick skips re-entry; the next tick resumes round-robin order.
      if (tickInFlight) return null;
      tickInFlight = true;
      const ids = Array.from(sessions.keys());
      return (async () => {
        // 1) Write buffered appends for every session -- cheap, one appendFile
        //    per session's active bucket, no gzip involved.
        for (const id of ids) {
          try { await _writePending(id); } catch (_e) { /* expected: the background timer tick must not throw for one session's failure -- the next tick retries */ }
        }
        if (ids.length === 0) return;
        // 2) Seal AT MOST ONE due shard this tick, round-robin across
        //    sessions, so N sessions rolling their hour at the same
        //    wall-clock boundary don't seal back-to-back on one tick.
        for (let i = 0; i < ids.length; i++) {
          const id = ids[(sealCursor + i) % ids.length];
          try {
            const sdir = _sessionDir(id);
            // eslint-disable-next-line no-await-in-loop -- scanning sessions for the next due seal, one at a time
            const idx = await _loadIndex(sdir);
            const currentBase = _shardBaseName(_bucketStart(now(), shardMs), shardMs);
            const dueBase = Object.keys(idx.shards).find((b) => !idx.shards[b].sealed && b !== currentBase);
            if (dueBase) {
              // eslint-disable-next-line no-await-in-loop -- exactly one seal per tick, intentionally sequential
              await _sealOneShardAndPersist(sdir, idx, dueBase);
              sealCursor = (sealCursor + i + 1) % ids.length;
              break;
            }
          } catch (_e) {
            /* expected: background seal scan for one session must not abort the round-robin for the rest -- next tick retries */
          }
        }
      })()
        .catch(() => { /* expected: the background timer tick itself must never throw -- every step inside already catches its own failures; this is the final backstop */ })
        .finally(() => { tickInFlight = false; });
    };
    timer = scheduleInterval(tick, flushMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  // Drain pending synchronously before queuing disk work; refusal remains bounded and counted.
  function append(sessionId, rows) {
    if (!enabled) return;
    if (!sessionId || !Array.isArray(rows) || rows.length === 0) return;
    try {
      const state = _state(sessionId);
      const incomingValid = rows.filter((row) => row && typeof row.r === 'number');
      let incomingBytes = 0;
      for (const row of incomingValid) incomingBytes += _rowBytes({ r: row.r, t: typeof row.t === 'number' ? row.t : now(), c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) });
      const overLimit = state.pending.length + incomingValid.length > pendingMaxRows
        || state.pendingBytes + incomingBytes > pendingMaxBytes;
      if (overLimit && !state.flushKickInFlight) {
        // Fire-and-forget keeps the terminal hot path non-blocking; single-flight bounds stalls.
        state.flushKickInFlight = true;
        _writePending(sessionId)
          .catch(() => { /* expected: a failed/stalled flush must not throw into append() -- the background timer or the next flush() retries; rows already synchronously evicted from `pending` by the swap are the accepted cost of never blocking the hot path */ })
          .finally(() => {
            state.flushKickInFlight = false;
            // Chained drain: while the producer keeps the buffer saturated, run writes
            // back-to-back instead of dropping to the 250ms timer between them -- a
            // healthy-but-slower-than-producer writer then converges instead of shedding
            // rows at the cap. A wedged writer never reaches this .finally, so the cap
            // still bounds memory in the failure mode it exists for.
            if (state.pending.length >= pendingMaxRows || state.pendingBytes >= pendingMaxBytes) {
              state.flushKickInFlight = true;
              _writePending(sessionId)
                .catch(() => { /* expected: same disposition as the kick above */ })
                .finally(() => { state.flushKickInFlight = false; });
            }
          });
      }
      if (overLimit) {
        const room = Math.max(0, pendingMaxRows - state.pending.length);
        const acceptedRows = [];
        let acceptedBytes = 0;
        for (const row of rows) {
          if (acceptedRows.length >= room) break;
          if (!row || typeof row.r !== 'number') continue;
          const normalized = { r: row.r, t: typeof row.t === 'number' ? row.t : now(), c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) };
          const bytes = _rowBytes(normalized);
          if (state.pendingBytes + acceptedBytes + bytes > pendingMaxBytes) break;
          acceptedRows.push(normalized);
          acceptedBytes += bytes;
        }
        if (!_acceptPendingRows(state, acceptedRows)) acceptedRows.length = 0;
        state.droppedRows = (state.droppedRows || 0) + (rows.length - acceptedRows.length);
        _scheduleTimer();
        return;
      }
      const normalizedRows = incomingValid.map((row) => ({ r: row.r, t: typeof row.t === 'number' ? row.t : now(), c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) }));
      if (!_acceptPendingRows(state, normalizedRows)) state.droppedRows = (state.droppedRows || 0) + normalizedRows.length;
      _scheduleTimer();
    } catch (_e) {
      /* expected: append() must never throw -- it runs on the terminal hot path (invariant 4) */
    }
  }

  // The store's stats surface -- extends the existing per-session bounds/read
  // gauges to the pools the ledger needs. Summed across
  // every session currently tracked in memory; never touches disk.
  function report() {
    let pendingRows = 0;
    let pendingBytes = 0;
    let droppedRows = 0;
    let inFlightBytes = 0;
    for (const state of sessions.values()) {
      pendingRows += state.pending.length;
      pendingBytes += state.pendingBytes;
      droppedRows += state.droppedRows || 0;
      inFlightBytes += state.inFlightBytes || 0;
    }
    if (!enabled) return { sessions: 0, pendingRows: 0, pendingBytes: 0, droppedRows: 0, pendingMaxRows };
    return {
      sessions: sessions.size, pendingRows, pendingBytes, droppedRows, pendingMaxRows,
      pendingMaxBytes, archiveBudget: archiveBudget.snapshot(),
      inFlightBytes, writerBacklog: writerBacklog.snapshot(), blockReader: indexedReader.report(),
    };
  }

  async function flush(sessionId) {
    if (!enabled) return;
    if (sessionId !== undefined) {
      await _flushOne(sessionId);
      return;
    }
    for (const id of Array.from(sessions.keys())) {
      // eslint-disable-next-line no-await-in-loop -- an explicit flush() is expected to complete fully, in order
      await _flushOne(id);
    }
  }

  // `options.metadataOnly` is explicit for callers documenting the probe contract;
  // bounds is metadata-only by construction whenever the derived index is valid.
  async function bounds(sessionId, options = {}) {
    void options;
    if (!enabled) return { firstRow: null, lastRow: null, bytes: 0 };
    const sdir = _sessionDir(sessionId);
    const idx = await _loadIndex(sdir);
    let firstRow = null;
    let lastRow = null;
    let bytes = 0;
    for (const base of Object.keys(idx.shards)) {
      const e = idx.shards[base];
      bytes += e.bytes || 0;
      if (e.firstRow == null) continue;
      if (firstRow === null || e.firstRow < firstRow) firstRow = e.firstRow;
      if (lastRow === null || e.lastRow > lastRow) lastRow = e.lastRow;
    }
    const state = sessions.get(sessionId);
    if (state) {
      for (const r of state.pending) {
        if (firstRow === null || r.r < firstRow) firstRow = r.r;
        if (lastRow === null || r.r > lastRow) lastRow = r.r;
      }
    }
    return { firstRow, lastRow, bytes };
  }

  async function read(sessionId, options = {}) {
    const { fromRow, count, maxBytes, maxReadBytes, maxRecordBytes, chunkBytes, signal, shouldCancel } = options;
    if (!enabled || typeof fromRow !== 'number' || !Number.isFinite(count) || count <= 0) {
      return { rows: [], firstRow: null, lastRow: null, complete: true, gaps: [] };
    }
    const reqStart = fromRow;
    const reqEnd = fromRow + count - 1;
    const sdir = _sessionDir(sessionId);
    const idx = await _loadIndex(sdir);

    const overlapping = Object.keys(idx.shards)
      .filter((b) => {
        const e = idx.shards[b];
        return e.firstRow != null && e.lastRow >= reqStart && e.firstRow <= reqEnd;
      })
      .sort();

    const rowsMap = new Map();
    const rowBytes = new Map();
    let returnedBytes = 2;
    const maxOutputBytes = maxBytes === undefined ? Infinity : Math.max(1, Number(maxBytes) || 1);
    const gaps = [];
    let bytesRead = 0;
    const abortIfCancelled = () => {
      if (typeof shouldCancel === 'function' && shouldCancel()) {
        const error = new Error('archive read aborted');
        error.name = 'AbortError';
        error.code = 'ABORT_ERR';
        throw error;
      }
    };
    for (const base of overlapping) {
      abortIfCancelled();
      // eslint-disable-next-line no-await-in-loop -- shards are merged in chronological order
      const scanned = await indexedReader.read(sdir, base, {
        fromRow: reqStart,
        count,
        maxBytes: Math.max(1, maxOutputBytes - returnedBytes),
        maxReadBytes,
      maxRecordBytes,
      chunkBytes,
      signal,
      shouldCancel,
      onMigrationProgress: options.onMigrationProgress,
      });
      for (const row of scanned.rows) {
          abortIfCancelled();
          if (row.r >= reqStart && row.r <= reqEnd) {
            const normalized = { r: row.r, c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) };
            const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8') + 1;
            const prior = rowBytes.get(row.r) || 0;
            if (returnedBytes - prior + bytes > maxOutputBytes) {
              throw new ArchiveReadBudgetError(returnedBytes - prior + bytes, maxOutputBytes);
            }
            returnedBytes = returnedBytes - prior + bytes;
            rowBytes.set(row.r, bytes);
            rowsMap.set(row.r, normalized);
          }
      }
      bytesRead += scanned.bytesRead;
      if (scanned.errors.length > 0) throw scanned.errors[0];
      if (!scanned.readAny) {
        const e = idx.shards[base];
        gaps.push({ from: Math.max(e.firstRow, reqStart), to: Math.min(e.lastRow, reqEnd) });
      }
    }

    const state = sessions.get(sessionId);
    if (state) {
      for (const row of state.pending) {
        if (row.r >= reqStart && row.r <= reqEnd) {
          const normalized = { r: row.r, c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) };
          const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8') + 1;
          const prior = rowBytes.get(row.r) || 0;
          if (returnedBytes - prior + bytes > maxOutputBytes) {
            throw new ArchiveReadBudgetError(returnedBytes - prior + bytes, maxOutputBytes);
          }
          returnedBytes = returnedBytes - prior + bytes;
          rowBytes.set(row.r, bytes);
          rowsMap.set(row.r, normalized);
        }
      }
    }

    const b = await bounds(sessionId);
    if (b.firstRow != null && reqStart < b.firstRow) {
      gaps.push({ from: reqStart, to: Math.min(b.firstRow - 1, reqEnd) });
    }

    const sortedRows = Array.from(rowsMap.values()).sort((a, c) => a.r - c.r);

    // Within retained bounds every missing absolute row is an explicit gap.
    if (b.firstRow != null && b.lastRow != null) {
      const scanStart = Math.max(reqStart, b.firstRow);
      const scanEnd = Math.min(reqEnd, b.lastRow);
      let expected = scanStart;
      for (const row of sortedRows) {
        if (row.r < scanStart) continue;
        if (row.r > scanEnd) break;
        if (row.r > expected) gaps.push({ from: expected, to: row.r - 1 });
        expected = row.r + 1;
      }
      if (expected <= scanEnd) gaps.push({ from: expected, to: scanEnd });
    }

    // Merge in any quarantined ranges
    // as reasoned gaps; a gap with no known cause stays reasonless ('missing' is never
    // synthesized -- absent means missing.
    const mergedGaps = mergeGapsWithQuarantine(gaps, idx, reqStart, reqEnd);

    return {
      rows: sortedRows,
      firstRow: sortedRows.length ? sortedRows[0].r : null,
      lastRow: sortedRows.length ? sortedRows[sortedRows.length - 1].r : null,
      complete: mergedGaps.length === 0,
      gaps: mergedGaps,
      bytesRead,
      bytesReturned: returnedBytes,
    };
  }

  async function drop(sessionId) {
    const state = _state(sessionId, false);
    if (state) {
      for (const reservation of state.pendingReservations) writerBacklog.release(reservation);
    }
    sessions.delete(sessionId);
    if (!enabled) return;
    const sdir = _sessionDir(sessionId);
    try { await fsx.promises.rm(sdir, { recursive: true, force: true }); } catch (_e) { /* expected: drop() is a best-effort cleanup on session delete; a failure leaves the directory for the next sweep() to reconcile */ }
  }

  async function sweep() {
    if (!enabled) return { sessionsSwept: 0, bytesReclaimed: 0 };
    // Flush pending buffers (writes + full seal) first so retention
    // accounting below sees current bytes.
    for (const id of Array.from(sessions.keys())) {
      // eslint-disable-next-line no-await-in-loop -- explicit sweep is expected to complete fully
      try { await _flushOne(id); } catch (_e) { /* expected: an explicit sweep() must still cover every OTHER session even if one fails to flush */ }
    }
    let entries = [];
    try { entries = await fsx.promises.readdir(dir, { withFileTypes: true }); } catch (_e) { return { sessionsSwept: 0, bytesReclaimed: 0 }; }
    let sessionsSwept = 0;
    let bytesReclaimed = 0;
    for (const ent of entries) {
      const isDir = typeof ent.isDirectory === 'function' ? ent.isDirectory() : true;
      if (!isDir) continue;
      const sdir = path.join(dir, ent.name);
      // eslint-disable-next-line no-await-in-loop -- one session directory at a time
      const idx = await _loadIndex(sdir);
      // eslint-disable-next-line no-await-in-loop -- retention enforcement per session, same ordering as the load above
      const reclaimed = await _enforceRetention(sdir, idx);
      if (reclaimed > 0) {
        sessionsSwept += 1;
        bytesReclaimed += reclaimed;
      }
    }
    return { sessionsSwept, bytesReclaimed };
  }

  return {
    append, flush, read, bounds, drop, sweep, report,
    _pendingBlockMigration: (sessionId, base) => indexedReader._pendingMigration(_sessionDir(sessionId), base),
  };
}

module.exports = {
  createScrollbackArchive,
  ARCHIVE_ENABLED,
  ARCHIVE_SHARD_MS,
  ARCHIVE_MAX_BYTES_PER_SESSION,
  ARCHIVE_MAX_AGE_MS,
  ARCHIVE_FLUSH_MS,
  ARCHIVE_PENDING_MAX_ROWS,
};

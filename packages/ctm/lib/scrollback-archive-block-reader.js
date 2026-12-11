'use strict';

const path = require('path');
const { createScrollbackBlockStore, DEFAULT_BLOCK_ROWS } = require('./scrollback-block-store');
const { scanArchiveRows, ArchiveReadBudgetError } = require('./bounded-archive-reader');

// Returning rows to a reader cannot wait for a shard's first
// conversion: publishBlock + markMigrationComplete for a multi-megabyte legacy
// shard is 0.17-1.8 s of work against an interactive request whose declared
// budget is 250 ms. An unconverted ('cold') shard is therefore served straight
// from its legacy source and the conversion is fired off behind the request.
//
// scanArchiveRows has no "stop" option and offers its byte counters only from a
// completed scan, so the window-filling stop below unwinds it with this sentinel
// (the same shape migrateLegacy uses for shouldCancel, one layer up).
class LegacyWindowFilled extends Error {
  constructor() {
    super('legacy archive window filled');
    this.name = 'LegacyWindowFilled';
  }
}

// The exact projection lib/scrollback-block-store.js publishes (`rowLine`) and
// parses back out of a block, so a cold legacy read and a post-migration block
// read return byte-identical rows for the same window -- including the byte
// accounting the caller's maxBytes check is built on.
function projectRow(row) {
  return { r: row.r, t: row.t, c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) };
}

function createArchiveBlockReader(options) {
  const stores = new Map();
  const maxStores = Math.max(1, Number(options.maxStores) || 32);
  const defaultRows = Math.max(1, Math.floor(Number(options.blockRows) || DEFAULT_BLOCK_ROWS));
  // Deferred conversions run ONE AT A TIME for the whole reader. The job is
  // unbudgeted (scanBudget: null in the store) precisely because this chain is
  // its bound: without it, a burst of cold reads across many shards would start
  // up to `maxStores` full legacy conversions at once. `deferredJobs` is the
  // per-store dedup (a shard already queued or converting is not queued again)
  // and the test seam's source of truth.
  let deferredTail = Promise.resolve();
  const deferredJobs = new Map();

  function storeKey(sdir, base) { return `${sdir}\0${base}`; }

  function queueDeferredMigration(key, store, source) {
    if (deferredJobs.has(key)) return;
    // `run` is both handlers, so a job that somehow rejects still releases the
    // queue; the failure itself is already logged and swallowed by the store.
    const run = () => store.scheduleMigration(source);
    const job = deferredTail.then(run, run);
    deferredTail = job;
    deferredJobs.set(key, job);
    const forget = () => { if (deferredJobs.get(key) === job) deferredJobs.delete(key); };
    job.then(forget, forget);
  }

  function storeFor(sdir, base) {
    const key = storeKey(sdir, base);
    let store = stores.get(key);
    if (store) {
      stores.delete(key);
      stores.set(key, store);
      return store;
    }
    store = createScrollbackBlockStore({
      dir: path.join(sdir, 'blocks-v1', base),
      fs: options.fs,
      maxBlockBytes: options.blockBytes,
      maxBlockRows: options.blockRows,
      budget: options.budget,
    });
    stores.set(key, store);
    if (stores.size > maxStores) stores.delete(stores.keys().next().value);
    return store;
  }

  // Serves one window of a shard that has no blocks yet, from the legacy source
  // itself. Rows arrive gz-first then plain, the order migrateLegacy appends
  // them, and are deduplicated by row number (later wins) and sorted -- the same
  // contract store.read() gives for the same window.
  async function readLegacyWindow({ plainPath, gzipPath, readOptions }) {
    const fromRow = Number.isFinite(Number(readOptions.fromRow)) ? Math.trunc(Number(readOptions.fromRow)) : 0;
    const requested = Number(readOptions.count);
    const count = Number.isFinite(requested) ? Math.max(0, Math.trunc(requested)) : defaultRows;
    const maxBytes = readOptions.maxBytes === undefined ? Infinity : Number(readOptions.maxBytes);
    if (count <= 0) return { readAny: true, errors: [], rows: [], bytesRead: 0 };
    const endRow = fromRow + count - 1;
    const rows = new Map();
    const rowBytes = new Map();
    let bytesReturned = 2;
    let bytesRead = 0;
    // A shard is append-ordered (migration itself relies on that when it appends
    // scan order), so the window can stop the scan early. A file that is not
    // (a torn/rotated pair) disables the early stop instead of losing rows.
    let previousRow = null;
    let ordered = true;
    const collect = (row) => {
      if (previousRow != null && row.r < previousRow) ordered = false;
      previousRow = row.r;
      if (typeof readOptions.shouldCancel === 'function' && readOptions.shouldCancel()) {
        const error = new Error('legacy archive read aborted');
        error.name = 'AbortError';
        error.code = 'ABORT_ERR';
        throw error;
      }
      if (row.r < fromRow) return;
      if (ordered && row.r > endRow) throw new LegacyWindowFilled();
      if (row.r > endRow) return;
      const projected = projectRow(row);
      const bytes = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1;
      const prior = rowBytes.get(projected.r) || 0;
      if (bytesReturned - prior + bytes > maxBytes) {
        throw new ArchiveReadBudgetError(bytesReturned - prior + bytes, maxBytes);
      }
      rows.set(projected.r, projected);
      rowBytes.set(projected.r, bytes);
      bytesReturned += bytes - prior;
      if (ordered && rows.size >= count) throw new LegacyWindowFilled();
    };
    for (const file of [{ path: gzipPath, gzip: true }, { path: plainPath, gzip: false }]) {
      if (!file.path) continue;
      try {
        // eslint-disable-next-line no-await-in-loop -- union order is deterministic (gzip then plain)
        const scanned = await scanArchiveRows(file.path, {
          fsModule: options.fs,
          gzip: file.gzip,
          budget: options.budget,
          chunkBytes: readOptions.chunkBytes,
          maxRecordBytes: readOptions.maxRecordBytes,
          maxReadBytes: readOptions.maxReadBytes,
          signal: readOptions.signal,
          onRow: async (row) => { collect(row); },
        });
        bytesRead += scanned.bytesRead;
      } catch (error) {
        if (!(error instanceof LegacyWindowFilled)) throw error;
        // The window filled mid-file. scanArchiveRows only reports its byte
        // counter from a completed scan, and bytesRead is a diagnostic gauge
        // (never a correctness input), so this file contributes nothing.
      }
    }
    return {
      readAny: true,
      errors: [],
      rows: Array.from(rows.values()).sort((a, b) => a.r - b.r),
      bytesRead,
    };
  }

  async function read(sdir, base, readOptions = {}) {
    const { plain, gz } = options.shardPaths(sdir, base);
    const [plainStat, gzipStat] = await Promise.all([options.statOrNull(plain), options.statOrNull(gz)]);
    if (!plainStat && !gzipStat) return { readAny: false, errors: [], rows: [], bytesRead: 0 };
    const store = storeFor(sdir, base);
    const source = { plainPath: plainStat ? plain : undefined, gzipPath: gzipStat ? gz : undefined };
    if (await store.migrationState(source) === 'cold') {
      const result = await readLegacyWindow({ ...source, readOptions });
      // Queued behind the reader's single-conversion chain and never awaited:
      // the request above is already served.
      queueDeferredMigration(storeKey(sdir, base), store, source);
      return result;
    }
    await store.migrateLegacy({
      ...source,
      signal: readOptions.signal,
      onProgress: readOptions.onMigrationProgress,
      chunkBytes: readOptions.chunkBytes,
      maxRecordBytes: readOptions.maxRecordBytes,
      maxReadBytes: readOptions.maxReadBytes,
      shouldCancel: readOptions.shouldCancel,
    });
    const result = await store.read({
      fromRow: readOptions.fromRow,
      count: readOptions.count,
      maxBytes: readOptions.maxBytes,
      signal: readOptions.signal,
      shouldCancel: readOptions.shouldCancel,
    });
    return { readAny: true, errors: [], rows: result.rows, bytesRead: result.bytesRead };
  }

  return {
    read,
    // Test seam: the deferred conversion queued or running for this
    // shard, or null when none is outstanding. Resolves when THAT shard's job is
    // done, whether it has started yet or is still waiting its turn.
    _pendingMigration: (sdir, base) => deferredJobs.get(storeKey(sdir, base)) || null,
    report: () => ({ cachedStores: stores.size, maxStores }),
  };
}

module.exports = { createArchiveBlockReader };

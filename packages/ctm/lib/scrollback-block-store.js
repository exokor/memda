'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { scanArchiveRows, ArchiveReadBudgetError } = require('./bounded-archive-reader');

const BLOCK_FORMAT_VERSION = 2;
const DEFAULT_BLOCK_BYTES = 1 * 1024 * 1024;
const DEFAULT_BLOCK_ROWS = 2000;
const WRITE_LOCK_TIMEOUT_MS = 5000;
const processWriteQueues = new Map();
let temporarySequence = 0;

class ArchiveBlockTooLargeError extends Error {
  constructor(bytes, maxBytes) {
    super(`archive block exceeds ${maxBytes} bytes`);
    this.name = 'ArchiveBlockTooLargeError';
    this.code = 'CTM_ARCHIVE_BLOCK_TOO_LARGE';
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

function rowLine(row) {
  return `${JSON.stringify({ r: row.r, t: row.t, c: row.c, a: row.a, ...(typeof row.w === 'boolean' ? { w: row.w } : {}) })}\n`;
}

async function readExact(handle, buffer, position, code) {
  let offset = 0;
  while (offset < buffer.length) {
    // eslint-disable-next-line no-await-in-loop -- descriptor reads must prove the full published length
    const result = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (!result || result.bytesRead <= 0) {
      const error = new Error('archive file ended before its published length');
      error.code = code;
      throw error;
    }
    offset += result.bytesRead;
  }
}

function emptyRoot(blockRows, blockBytes) {
  return { version: BLOCK_FORMAT_VERSION, blockRows, blockBytes, nextSequence: 0, blockCount: 0, firstRow: null, lastRow: null, migration: null };
}

function queueWrite(dir, operation) {
  const prior = processWriteQueues.get(dir) || Promise.resolve();
  const current = prior.then(operation, operation);
  processWriteQueues.set(dir, current);
  return current.finally(() => {
    if (processWriteQueues.get(dir) === current) processWriteQueues.delete(dir);
  });
}

function createScrollbackBlockStore(options = {}) {
  const dir = path.resolve(String(options.dir));
  const fsx = options.fs || fs;
  const maxBlockBytes = Math.max(1, Number(options.maxBlockBytes) || DEFAULT_BLOCK_BYTES);
  const maxBlockRows = Math.max(1, Math.floor(Number(options.maxBlockRows) || DEFAULT_BLOCK_ROWS));
  const budget = options.budget || null;
  let pending = [];
  let pendingBytes = 0;
  let pendingMigration = null;

  function manifestPath() { return path.join(dir, 'manifest.json'); }
  function indexesDir() { return path.join(dir, 'indexes'); }
  function blockPath(sequence) { return path.join(dir, `block-${String(sequence).padStart(8, '0')}.rows.jsonl`); }
  function blockMetaPath(sequence) { return path.join(dir, `block-${String(sequence).padStart(8, '0')}.meta.json`); }
  function bucketForRow(row, width = maxBlockRows) { return Math.floor(row / width); }
  function bucketName(bucket) { return bucket < 0 ? `n${String(-bucket).padStart(12, '0')}` : `p${String(bucket).padStart(12, '0')}`; }
  function bucketPath(bucket) { return path.join(indexesDir(), `${bucketName(bucket)}.json`); }

  async function ensureDir() {
    await fsx.promises.mkdir(indexesDir(), { recursive: true, mode: 0o700 });
  }

  async function readJson(file, fallback) {
    try { return JSON.parse(await fsx.promises.readFile(file, 'utf8')); }
    catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      throw error;
    }
  }

  async function writeJsonAtomic(file, value) {
    temporarySequence += 1;
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${temporarySequence}`;
    await fsx.promises.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
    await fsx.promises.rename(tmp, file);
  }

  async function loadRoot() {
    try {
      const root = await readJson(manifestPath(), null);
      if (root && root.version === BLOCK_FORMAT_VERSION) return root;
    } catch (_error) { /* expected: a corrupt derived root is rebuilt from block metadata */ }
    const root = emptyRoot(maxBlockRows, maxBlockBytes);
    let directory;
    try { directory = await fsx.promises.opendir(dir); }
    catch (error) { if (error?.code === 'ENOENT') return root; throw error; }
    for await (const entry of directory) {
      if (!/^block-\d+\.meta\.json$/.test(entry.name)) continue;
      let metadata = null;
      try {
        // eslint-disable-next-line no-await-in-loop -- exceptional recovery retains only scalar aggregate metadata
        metadata = await readJson(path.join(dir, entry.name), null);
      } catch (_error) { /* expected: torn/unpublished derived metadata is ignored */ }
      const block = metadata?.entry;
      if (!block) continue;
      root.nextSequence = Math.max(root.nextSequence, Number(block.sequence) + 1);
      root.blockCount += 1;
      root.firstRow = root.firstRow == null ? block.firstRow : Math.min(root.firstRow, block.firstRow);
      root.lastRow = root.lastRow == null ? block.lastRow : Math.max(root.lastRow, block.lastRow);
    }
    return root;
  }

  async function loadBucket(bucket) {
    try {
      const value = await readJson(bucketPath(bucket), null);
      if (value && Array.isArray(value.blocks)) return value;
    } catch (_error) { /* expected: a corrupt derived bucket index is rebuilt from bounded block metadata */ }
    const blocks = [];
    let directory;
    try { directory = await fsx.promises.opendir(dir); }
    catch (error) { if (error?.code === 'ENOENT') return { version: BLOCK_FORMAT_VERSION, bucket, blocks }; throw error; }
    for await (const entry of directory) {
      if (!/^block-\d+\.meta\.json$/.test(entry.name)) continue;
      let metadata = null;
      try {
        // eslint-disable-next-line no-await-in-loop -- recovery streams metadata and retains only one bounded row bucket
        metadata = await readJson(path.join(dir, entry.name), null);
      } catch (_error) { /* expected: unpublished/torn derived metadata is ignored */ }
      if (metadata?.bucket === bucket && metadata.entry) blocks.push(metadata.entry);
    }
    blocks.sort((a, b) => a.sequence - b.sequence);
    return { version: BLOCK_FORMAT_VERSION, bucket, blocks };
  }

  async function acquireDiskLock() {
    await ensureDir();
    const lockPath = path.join(dir, '.writer.lock');
    const deadline = Date.now() + WRITE_LOCK_TIMEOUT_MS;
    while (Date.now() <= deadline) {
      let handle;
      try {
        handle = await fsx.promises.open(lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }));
        await handle.sync();
        return async () => {
          try { await handle.close(); } catch (_error) { /* expected: already closed during cleanup */ }
          try { await fsx.promises.unlink(lockPath); } catch (_error) { /* expected: lock was already recovered */ }
        };
      } catch (error) {
        try { if (handle) await handle.close(); } catch (_error) { /* expected: failed lock acquisition */ }
        if (error?.code !== 'EEXIST') throw error;
        const owner = await readJson(lockPath, null);
        let alive = true;
        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0); } catch (probe) { alive = probe?.code === 'EPERM'; }
        }
        if (!alive) {
          try { await fsx.promises.unlink(lockPath); } catch (_error) { /* expected: another contender recovered it */ }
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const error = new Error('archive block writer is busy');
    error.code = 'CTM_ARCHIVE_BLOCK_WRITER_BUSY';
    throw error;
  }

  async function withWriteLock(operation) {
    return queueWrite(dir, async () => {
      const release = await acquireDiskLock();
      try { return await operation(); } finally { await release(); }
    });
  }

  async function publishBlock(rows, data, migration) {
    return withWriteLock(async () => {
      const root = await loadRoot();
      const bucket = bucketForRow(rows[0].r, Math.max(1, Number(root.blockRows) || maxBlockRows));
      const index = await loadBucket(bucket);
      let sequence = Math.max(0, Number(root.nextSequence) || 0);
      let handle;
      let target;
      for (;;) {
        target = blockPath(sequence);
        try { handle = await fsx.promises.open(target, 'wx', 0o600); break; }
        catch (error) { if (error?.code !== 'EEXIST') throw error; sequence += 1; }
      }
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally { await handle.close(); }
      const entry = {
        sequence,
        firstRow: rows[0].r,
        lastRow: rows[rows.length - 1].r,
        rows: rows.length,
        bytes: Buffer.byteLength(data, 'utf8'),
        checksum: crypto.createHash('sha256').update(data).digest('hex'),
        ...(migration ? { migration: { ...migration } } : {}),
      };
      await writeJsonAtomic(blockMetaPath(sequence), { version: BLOCK_FORMAT_VERSION, bucket, entry });
      await writeJsonAtomic(bucketPath(bucket), {
        ...index,
        blocks: [...index.blocks.filter((block) => block.sequence !== sequence), entry]
          .sort((a, b) => a.sequence - b.sequence),
      });
      await writeJsonAtomic(manifestPath(), {
        ...root,
        nextSequence: sequence + 1,
        blockCount: (Number(root.blockCount) || 0) + 1,
        firstRow: root.firstRow == null ? entry.firstRow : Math.min(root.firstRow, entry.firstRow),
        lastRow: root.lastRow == null ? entry.lastRow : Math.max(root.lastRow, entry.lastRow),
        migration: migration ? { ...root.migration, ...migration, complete: false } : root.migration,
      });
      return entry;
    });
  }

  async function flush() {
    if (pending.length === 0) return null;
    await ensureDir();
    const rows = pending;
    const data = rows.map(rowLine).join('');
    const migration = pendingMigration && { ...pendingMigration };
    pending = [];
    pendingBytes = 0;
    pendingMigration = null;
    try { return await publishBlock(rows, data, migration); }
    catch (error) {
      pending = rows.concat(pending);
      pendingBytes += Buffer.byteLength(data, 'utf8');
      if (!pendingMigration) pendingMigration = migration;
      throw error;
    }
  }

  async function append(rows) {
    if (!Array.isArray(rows)) return { accepted: 0, blocks: [] };
    const root = await loadRoot();
    const bucketRows = Math.max(1, Number(root.blockRows) || maxBlockRows);
    const blocks = [];
    let accepted = 0;
    for (const row of rows) {
      if (!row || typeof row.r !== 'number' || !Number.isFinite(row.r)) continue;
      const bytes = Buffer.byteLength(rowLine(row), 'utf8');
      if (bytes > maxBlockBytes) throw new ArchiveBlockTooLargeError(bytes, maxBlockBytes);
      const changesBucket = pending.length > 0
        && bucketForRow(pending[0].r, bucketRows) !== bucketForRow(row.r, bucketRows);
      if (pending.length > 0 && (changesBucket || pending.length >= maxBlockRows || pendingBytes + bytes > maxBlockBytes)) {
        // eslint-disable-next-line no-await-in-loop -- publication order defines duplicate precedence
        blocks.push(await flush());
      }
      pending.push(row);
      pendingBytes += bytes;
      accepted += 1;
    }
    return { accepted, blocks: blocks.filter(Boolean), pendingBytes };
  }

  async function read({ fromRow = 0, count = maxBlockRows, maxBytes = Infinity, signal, shouldCancel } = {}) {
    const root = await loadRoot();
    const endRow = fromRow + count - 1;
    const rows = new Map();
    const rowBytes = new Map();
    let bytesReturned = 2;
    let bytesRead = 0;
    const bucketRows = Math.max(1, Number(root.blockRows) || maxBlockRows);
    const blockByteLimit = Math.max(1, Number(root.blockBytes) || maxBlockBytes);
    const abortIfCancelled = () => {
      if ((signal && signal.aborted) || (typeof shouldCancel === 'function' && shouldCancel())) {
        const error = signal?.reason instanceof Error ? signal.reason : new Error('archive block read aborted');
        error.name = 'AbortError';
        error.code = 'ABORT_ERR';
        throw error;
      }
    };
    const firstBucket = bucketForRow(fromRow, bucketRows);
    const lastBucket = bucketForRow(endRow, bucketRows);
    for (let bucket = firstBucket; bucket <= lastBucket; bucket += 1) {
      abortIfCancelled();
      // eslint-disable-next-line no-await-in-loop -- requested bucket indexes are intentionally bounded and ordered
      const index = await loadBucket(bucket);
      for (const block of index.blocks) {
        if (root.activeEpoch && block.migration && block.migration.epoch !== root.activeEpoch) continue;
        if (block.lastRow < fromRow || block.firstRow > endRow) continue;
        const file = blockPath(block.sequence);
        // eslint-disable-next-line no-await-in-loop -- a block is independently bounded and verified before parsing
        let handle;
        try { handle = await fsx.promises.open(file, 'r'); }
        catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
        let stat;
        try { stat = await handle.stat(); } catch (error) { await handle.close(); throw error; }
        if (block.bytes > blockByteLimit || stat.size !== block.bytes) {
          await handle.close();
          const error = new Error('archive block integrity check failed');
          error.code = 'CTM_ARCHIVE_BLOCK_INTEGRITY';
          throw error;
        }
        // eslint-disable-next-line no-await-in-loop -- stable duplicate precedence follows block sequence
        const reservation = budget ? budget.tryReserve(Math.min(blockByteLimit * 4, Math.max(stat.size * 4, 4096)), { priority: 'demand' }) : null;
        if (budget && !reservation) {
          await handle.close();
          const error = new Error('archive block read working budget exhausted');
          error.code = 'CTM_ARCHIVE_BUDGET_EXHAUSTED';
          throw error;
        }
        try {
          abortIfCancelled();
          const data = Buffer.allocUnsafe(block.bytes);
          await readExact(handle, data, 0, 'CTM_ARCHIVE_BLOCK_INTEGRITY');
          bytesRead += data.length;
          if (crypto.createHash('sha256').update(data).digest('hex') !== block.checksum) {
            const error = new Error('archive block checksum mismatch');
            error.code = 'CTM_ARCHIVE_BLOCK_CHECKSUM';
            throw error;
          }
          let offset = 0;
          let rowCount = 0;
          while (offset < data.length) {
            abortIfCancelled();
            const newline = data.indexOf(10, offset);
            const end = newline < 0 ? data.length : newline;
            if (end === offset) { offset = end + 1; continue; }
            const row = JSON.parse(data.subarray(offset, end).toString('utf8'));
            offset = end + 1;
            rowCount += 1;
            if (rowCount > block.rows || rowCount > bucketRows) {
              const error = new Error('archive block row count exceeds its published bounds');
              error.code = 'CTM_ARCHIVE_BLOCK_INTEGRITY';
              throw error;
            }
            if (row.r < fromRow || row.r > endRow) continue;
            const bytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
            const prior = rowBytes.get(row.r) || 0;
            if (bytesReturned - prior + bytes > maxBytes) throw new ArchiveReadBudgetError(bytesReturned - prior + bytes, maxBytes);
            rows.set(row.r, row);
            rowBytes.set(row.r, bytes);
            bytesReturned += bytes - prior;
          }
        } finally {
          await handle.close();
          if (reservation) budget.release(reservation);
        }
      }
    }
    const ordered = Array.from(rows.values()).sort((a, b) => a.r - b.r);
    const gaps = [];
    if (root.firstRow != null && root.lastRow != null) {
      const scanStart = Math.max(fromRow, root.firstRow);
      const scanEnd = Math.min(endRow, root.lastRow);
      let expected = scanStart;
      for (const row of ordered) {
        if (row.r < scanStart) continue;
        if (row.r > expected) gaps.push({ from: expected, to: row.r - 1 });
        expected = row.r + 1;
      }
      if (expected <= scanEnd) gaps.push({ from: expected, to: scanEnd });
    }
    return {
      rows: ordered, firstRow: ordered[0]?.r ?? null, lastRow: ordered.at(-1)?.r ?? null,
      complete: gaps.length === 0, gaps, bytesReturned, bytesRead,
    };
  }

  async function sourceIdentity(plainPath, gzipPath) {
    const source = {};
    for (const [kind, file] of [['gzip', gzipPath], ['plain', plainPath]]) {
      if (!file) continue;
      // eslint-disable-next-line no-await-in-loop -- source identity order is deterministic
      const stat = await fsx.promises.stat(file);
      source[kind] = { path: path.resolve(file), dev: String(stat.dev), ino: String(stat.ino), size: stat.size, mtimeMs: stat.mtimeMs };
    }
    const lineage = {
      gzip: source.gzip || null,
      plain: source.plain ? { path: source.plain.path, dev: source.plain.dev, ino: source.plain.ino } : null,
    };
    return { generation: crypto.createHash('sha256').update(JSON.stringify(lineage)).digest('hex'), source };
  }

  async function prefixGuard(file, size) {
    if (!file || size <= 0) return null;
    const width = Math.min(4096, size);
    const head = Buffer.alloc(width);
    const tail = Buffer.alloc(width);
    const handle = await fsx.promises.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (stat.size < size) {
        const error = new Error('archive source truncated during prefix validation');
        error.code = 'CTM_ARCHIVE_SOURCE_GUARD_SHORT_READ';
        throw error;
      }
      await readExact(handle, head, 0, 'CTM_ARCHIVE_SOURCE_GUARD_SHORT_READ');
      await readExact(handle, tail, size - width, 'CTM_ARCHIVE_SOURCE_GUARD_SHORT_READ');
    } finally { await handle.close(); }
    return crypto.createHash('sha256').update(head).update(tail).digest('hex');
  }

  function isActiveBlock(block, epoch) {
    return !block.migration || block.migration.epoch === epoch;
  }

  async function summarizeEpoch(epoch) {
    const summary = { blockCount: 0, firstRow: null, lastRow: null };
    let directory;
    try { directory = await fsx.promises.opendir(indexesDir()); }
    catch (error) { if (error?.code === 'ENOENT') return summary; throw error; }
    for await (const entry of directory) {
      if (!entry.name.endsWith('.json')) continue;
      // eslint-disable-next-line no-await-in-loop -- summary retains only scalar active-epoch metadata
      const index = await readJson(path.join(indexesDir(), entry.name), null);
      for (const block of index?.blocks || []) {
        if (!isActiveBlock(block, epoch)) continue;
        summary.blockCount += 1;
        summary.firstRow = summary.firstRow == null ? block.firstRow : Math.min(summary.firstRow, block.firstRow);
        summary.lastRow = summary.lastRow == null ? block.lastRow : Math.max(summary.lastRow, block.lastRow);
      }
    }
    return summary;
  }

  async function compactEpochUnlocked(epoch) {
    let directory;
    try { directory = await fsx.promises.opendir(indexesDir()); }
    catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for await (const entry of directory) {
      if (!entry.name.endsWith('.json')) continue;
      const file = path.join(indexesDir(), entry.name);
      // eslint-disable-next-line no-await-in-loop -- publish and cleanup each bounded bucket atomically
      const index = await readJson(file, null);
      if (!index || !Array.isArray(index.blocks)) continue;
      const keep = index.blocks.filter((block) => isActiveBlock(block, epoch));
      if (keep.length === index.blocks.length) continue;
      // eslint-disable-next-line no-await-in-loop -- index publication precedes disposal of superseded derived bytes
      await writeJsonAtomic(file, { ...index, blocks: keep });
      for (const block of index.blocks) {
        if (isActiveBlock(block, epoch)) continue;
        // eslint-disable-next-line no-await-in-loop -- derived files are disposed only after their index entry is gone
        try { await fsx.promises.unlink(blockPath(block.sequence)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
        // eslint-disable-next-line no-await-in-loop -- metadata is derived and follows its block
        try { await fsx.promises.unlink(blockMetaPath(block.sequence)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      }
    }
    let metadataDir;
    try { metadataDir = await fsx.promises.opendir(dir); }
    catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for await (const entry of metadataDir) {
      if (!/^block-\d+\.meta\.json$/.test(entry.name)) continue;
      // eslint-disable-next-line no-await-in-loop -- recovery streams one sidecar at a time
      const metadata = await readJson(path.join(dir, entry.name), null);
      const block = metadata?.entry;
      if (!block?.migration || block.migration.epoch === epoch) continue;
      // eslint-disable-next-line no-await-in-loop -- orphan cleanup is derived-only and retryable
      try { await fsx.promises.unlink(blockPath(block.sequence)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      // eslint-disable-next-line no-await-in-loop -- remove sidecar last so a failed cleanup self-heals later
      try { await fsx.promises.unlink(blockMetaPath(block.sequence)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
  }

  async function compactEpoch(epoch) {
    return withWriteLock(async () => {
      const root = await loadRoot();
      if (root.activeEpoch !== epoch || !root.cleanupPending) return false;
      await compactEpochUnlocked(epoch);
      await writeJsonAtomic(manifestPath(), { ...root, cleanupPending: false });
      return true;
    });
  }

  async function markMigrationComplete(generation, epoch, rowsMigrated, source) {
    await withWriteLock(async () => {
      const root = await loadRoot();
      const summary = await summarizeEpoch(epoch);
      const published = {
        ...root, ...summary, activeEpoch: epoch,
        cleanupPending: true,
        migration: { generation, epoch, rowsMigrated, source, complete: true },
      };
      await writeJsonAtomic(manifestPath(), published);
      await compactEpochUnlocked(epoch);
      await writeJsonAtomic(manifestPath(), { ...published, cleanupPending: false });
    });
  }

  // The ONE place the migration decision is made. `migrateLegacy`
  // and the cheap, side-effect-free `migrationState` both read this, so the
  // interactive reader can never disagree with the migration about whether a
  // shard still needs a full legacy scan:
  //   'cached'      -- complete and the source identity is unchanged (nothing to do)
  //   'incremental' -- complete, gzip unchanged, plain grew by an appended tail
  //   'cold'        -- never migrated, or the source changed/replaced
  async function migrationDecision({ plainPath, gzipPath } = {}) {
    const identity = await sourceIdentity(plainPath, gzipPath);
    const { generation, source } = identity;
    if (source.plain) source.plain.guard = await prefixGuard(plainPath, source.plain.size);
    const root = await loadRoot();
    if (root.migration?.generation === generation && root.migration.complete === true
      && JSON.stringify(root.migration.source) === JSON.stringify(source)) {
      return { state: 'cached', root, generation, source, incremental: false, previousSource: null };
    }
    const previousSource = root.migration?.generation === generation ? root.migration.source : null;
    const gzipUnchanged = JSON.stringify(previousSource?.gzip || null) === JSON.stringify(source.gzip || null);
    let incremental = !!(root.migration?.complete && gzipUnchanged && previousSource?.plain && source.plain
      && previousSource.plain.dev === source.plain.dev && previousSource.plain.ino === source.plain.ino
      && source.plain.size > previousSource.plain.size
      && previousSource.plain.guard === await prefixGuard(plainPath, previousSource.plain.size));
    if (incremental && previousSource.plain.size > 0) {
      const handle = await fsx.promises.open(plainPath, 'r');
      const byte = Buffer.allocUnsafe(1);
      try { await handle.read(byte, 0, 1, previousSource.plain.size - 1); } finally { await handle.close(); }
      if (byte[0] !== 10) incremental = false;
    }
    return { state: incremental ? 'incremental' : 'cold', root, generation, source, incremental, previousSource };
  }

  // Cheap predicate for callers that must decide BEFORE paying for a migration.
  // Same rules, no writes, no epoch compaction -- nothing but stats and two
  // bounded 4 KiB identity reads.
  async function migrationState(options = {}) {
    return (await migrationDecision(options)).state;
  }

  async function migrateLegacy({
    plainPath, gzipPath, checkpointPath, signal, onProgress,
    chunkBytes, maxRecordBytes, maxReadBytes, shouldCancel, scanBudget,
  } = {}) {
    const checkpointFile = checkpointPath || path.join(dir, 'migration.checkpoint.json');
    const decision = await migrationDecision({ plainPath, gzipPath });
    const { generation, source, root } = decision;
    const { incremental, previousSource } = decision;
    if (decision.state === 'cached') {
      if (root.cleanupPending) await compactEpoch(root.migration.epoch);
      return { rowsMigrated: Number(root.migration.rowsMigrated) || 0, complete: true, cached: true };
    }
    const checkpoint = root.migration?.generation === generation && !root.migration?.complete && !incremental
      ? Number(root.migration.rowsMigrated) || 0 : 0;
    let rowsSeen = incremental ? Number(root.migration.rowsMigrated) || 0 : 0;
    const epoch = incremental ? root.migration.epoch
      : crypto.createHash('sha256').update(JSON.stringify(source)).digest('hex');
    let remainingReadBytes = maxReadBytes == null ? Infinity : Math.max(1, Number(maxReadBytes) || 1);
    const consume = async (filePath, gzip, startByte = 0, endByte = null) => {
      if (!filePath) return;
      if (endByte != null && startByte > endByte) return;
      const scanned = await scanArchiveRows(filePath, {
        fsModule: fsx, gzip, signal, budget: scanBudget === undefined ? budget : scanBudget,
        chunkBytes, maxRecordBytes, startByte, endByte,
        maxReadBytes: remainingReadBytes,
        onRow: async (row) => {
        if (typeof shouldCancel === 'function' && shouldCancel()) {
          const error = new Error('legacy archive migration aborted');
          error.name = 'AbortError';
          error.code = 'ABORT_ERR';
          throw error;
        }
        rowsSeen += 1;
        if (rowsSeen <= checkpoint) return;
        await append([row]);
        pendingMigration = { generation, epoch, rowsMigrated: rowsSeen };
        if (pending.length >= maxBlockRows || pendingBytes >= maxBlockBytes) await flush();
        if (typeof onProgress === 'function') onProgress({ rowsSeen, rowsMigrated: rowsSeen - checkpoint });
        },
      });
      if (remainingReadBytes !== Infinity) remainingReadBytes -= scanned.bytesRead;
    };
    try {
      if (!incremental) await consume(gzipPath, true, 0, source.gzip ? source.gzip.size - 1 : null);
      await consume(plainPath, false, incremental ? previousSource.plain.size : 0,
        source.plain ? source.plain.size - 1 : null);
      await flush();
      const completed = await sourceIdentity(plainPath, gzipPath);
      const plainValid = !source.plain || (completed.source.plain.dev === source.plain.dev
        && completed.source.plain.ino === source.plain.ino && completed.source.plain.size >= source.plain.size
        && await prefixGuard(plainPath, source.plain.size) === source.plain.guard);
      const gzipValid = JSON.stringify(completed.source.gzip || null) === JSON.stringify(source.gzip || null);
      if (!plainValid || !gzipValid) {
        const error = new Error('legacy archive changed during migration');
        error.code = 'CTM_ARCHIVE_SOURCE_CHANGED';
        throw error;
      }
      await markMigrationComplete(generation, epoch, rowsSeen, source);
    } catch (error) {
      pending = [];
      pendingBytes = 0;
      pendingMigration = null;
      throw error;
    }
    await ensureDir();
    await writeJsonAtomic(checkpointFile, { generation, rowsMigrated: rowsSeen, complete: true });
    return { rowsMigrated: rowsSeen, complete: true };
  }

  // The deferred conversion an interactive read fires after it has
  // already served a cold shard straight from the legacy source. At most one job
  // per store (the latch is the store entry itself); the job is never awaited by
  // the caller that scheduled it, never inherits the request's signal, and a
  // failure is logged once and swallowed -- the next cold read simply retries.
  // The store owns no close/dispose path (it is a process-lifetime singleton
  // behind lib/scrollback-archive-store.js), so the job cannot outlive its store.
  let deferredMigrationJob = null;

  function scheduleMigration(migrationOptions = {}) {
    if (deferredMigrationJob) return deferredMigrationJob;
    const job = (async () => {
      try {
        // scanBudget: null -- the conversion must not charge the archive working
        // budget the interactive reads answer to. Two concurrent reservations of
        // ~4 MiB exhaust the default 16 MiB / 2-job budget, and a background job
        // that starves a read is exactly the regression this rule removes. The
        // conversion stays bounded by one job per shard store (the latch above)
        // and by the per-directory writer lock that serializes publication.
        return await migrateLegacy({ ...migrationOptions, scanBudget: null });
      } catch (error) {
        console.warn(`[archive-migrate] deferred legacy migration failed for ${dir}: ${error?.message || String(error)}`);
        return null;
      }
    })().finally(() => { deferredMigrationJob = null; });
    deferredMigrationJob = job;
    return job;
  }

  async function loadManifest() {
    const root = await loadRoot();
    const blocks = [];
    let directory;
    try { directory = await fsx.promises.opendir(indexesDir()); }
    catch (error) { if (error?.code === 'ENOENT') return { ...root, blocks }; throw error; }
    for await (const entry of directory) {
      if (!entry.name.endsWith('.json')) continue;
      // eslint-disable-next-line no-await-in-loop -- diagnostic compatibility API; normal reads never enumerate all indexes
      const index = await readJson(path.join(indexesDir(), entry.name), null);
      if (index && Array.isArray(index.blocks)) blocks.push(...index.blocks);
    }
    blocks.sort((a, b) => a.sequence - b.sequence);
    return { ...root, blocks };
  }

  return {
    append, flush, read, migrateLegacy, migrationState, scheduleMigration, loadManifest,
    report: () => ({ pendingRows: pending.length, pendingBytes, maxBlockBytes, maxBlockRows }),
  };
}

module.exports = {
  createScrollbackBlockStore,
  ArchiveBlockTooLargeError,
  BLOCK_FORMAT_VERSION,
  DEFAULT_BLOCK_BYTES,
  DEFAULT_BLOCK_ROWS,
};

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

async function syncDirectory(dirPath) {
  let handle;
  try {
    handle = await fs.promises.open(dirPath, 'r');
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error?.code)) throw error;
  } finally {
    if (handle) await handle.close();
  }
}

async function atomicWrite(filePath, content) {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.promises.open(tempPath, 'wx', 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(tempPath, filePath);
  await syncDirectory(path.dirname(filePath));
}

async function readCursor(journalPath) {
  try {
    const raw = await fs.promises.readFile(`${journalPath}.cursor`, 'utf8');
    return Math.max(0, Number(raw) || 0);
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
}

// I/O working set only: neither the record size nor the recovered records array is capped.
const JOURNAL_READ_WINDOW_BYTES = 64 * 1024;

async function closeAfterJournalFailure(handle, error) {
  try { await handle.close(); }
  catch (closeError) {
    throw new AggregateError([error, closeError], 'Media journal operation and owned handle cleanup failed', { cause: error });
  }
}

async function readJournalWindow(handle, journalPath, position, length) {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  // Fill one window even when the filesystem returns tiny short reads. Retaining a new 64KiB
  // buffer for each few bytes of progress would amplify a long line's working set needlessly.
  while (filled < length) {
    const remaining = length - filled;
    const { bytesRead } = await handle.read(buffer, filled, remaining, position + filled);
    if (bytesRead === 0) {
      throw Object.assign(new Error(`Media journal ${path.basename(journalPath)} ended before its captured length; recovery is required`),
        { code: 'CTM_MEDIA_JOURNAL_TRUNCATED' });
    }
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > remaining) {
      throw Object.assign(new Error('Media journal read returned invalid byte progress'),
        { code: 'CTM_MEDIA_JOURNAL_READ_INVALID' });
    }
    filled += bytesRead;
  }
  return buffer;
}

async function frameJournalRecords(handle, journalPath, absoluteStart, size) {
  const records = [];
  let pieces = [];
  let lineBytes = 0;
  let lineStart = absoluteStart;
  let position = absoluteStart;
  while (position < size) {
    const buffer = await readJournalWindow(handle, journalPath, position,
      Math.min(JOURNAL_READ_WINDOW_BYTES, size - position));
    let pieceStart = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      pieces.push(buffer.subarray(pieceStart, index));
      lineBytes += index - pieceStart;
      const endOffset = position + index + 1;
      const line = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, lineBytes);
      // Decode only after newline framing: split UTF-8 sequences survive read/window boundaries.
      const raw = line.toString('utf8').trim();
      if (raw) records.push({ entry: JSON.parse(raw), startOffset: lineStart, endOffset });
      pieces = [];
      lineBytes = 0;
      lineStart = endOffset;
      pieceStart = index + 1;
    }
    if (pieceStart < buffer.length) {
      pieces.push(buffer.subarray(pieceStart));
      lineBytes += buffer.length - pieceStart;
    }
    position += buffer.length;
  }
  return { records, size, partialOffset: lineStart };
}

async function readRecords(journalPath, startOffset = 0) {
  const handle = await fs.promises.open(journalPath, 'r');
  let parsed;
  try {
    const size = (await handle.stat()).size;
    const absoluteStart = Math.min(size, Math.max(0, Number(startOffset) || 0));
    parsed = await frameJournalRecords(handle, journalPath, absoluteStart, size);
  } catch (error) {
    await closeAfterJournalFailure(handle, error);
    throw error;
  }
  await handle.close();
  return parsed;
}

async function createMediaJournal(options = {}) {
  const root = path.resolve(options.dir || path.join(process.cwd(), 'media-journal'));
  const bootId = String(options.bootId || `${process.pid}-${crypto.randomUUID()}`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const hooks = options.hooks || {};
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(root, 0o700).catch(() => {});
  const journalPath = path.join(root, `journal-${bootId}.jsonl`);
  const handle = await fs.promises.open(journalPath, 'a', 0o600);
  await fs.promises.chmod(journalPath, 0o600).catch(() => {});

  const files = new Map();
  let op = Promise.resolve();
  let reconcileOp = null;
  let cursorWrite = null;
  let closed = false;
  let appendError = null;

  function assertJournalAvailable() {
    if (appendError) throw appendError;
  }

  function poisonAppend(cause, stage) {
    appendError ||= Object.assign(
      new Error('Media journal append durability is uncertain; recovery is required', { cause }),
      { code: 'CTM_MEDIA_JOURNAL_UNCERTAIN', stage },
    );
    return appendError;
  }

  function freezeJson(value) {
    // Parsed JSON is acyclic. Avoid a call-stack depth limit on valid legacy records.
    const pending = [value];
    while (pending.length) {
      const item = pending.pop();
      if (!item || typeof item !== 'object') continue;
      for (const child of Object.values(item)) pending.push(child);
      Object.freeze(item);
    }
    return value;
  }

  async function refresh() {
    const names = (await fs.promises.readdir(root))
      .filter(name => /^journal-.*\.jsonl$/.test(name))
      .sort();
    for (const name of names) {
      const filePath = path.join(root, name);
      const offset = await readCursor(filePath);
      const parsed = await readRecords(filePath, offset);
      for (const record of parsed.records) freezeJson(record.entry);
      files.set(filePath, { cursor: offset, records: parsed.records, size: parsed.size });
    }
  }
  try {
    await syncDirectory(root);
    await refresh();
  } catch (error) {
    // A failed constructor returns no journal whose close() the caller could invoke.
    await closeAfterJournalFailure(handle, error);
    throw error;
  }

  function serialize(fn) {
    const next = op.then(fn, fn);
    op = next.catch(() => {});
    return next;
  }

  async function append(entry) {
    if (closed) throw new Error('Media journal is closed');
    assertJournalAvailable();
    return serialize(async () => {
      // Already admitted before close: drain unless an earlier write became uncertain.
      assertJournalAvailable();
      const normalized = {
        ...entry,
        v: Number(entry?.v || 1),
        journalId: String(entry?.journalId || crypto.randomUUID()),
        tsMs: Number(entry?.tsMs || now()),
      };
      const bytes = Buffer.from(`${JSON.stringify(normalized)}\n`, 'utf8');
      const snapshot = freezeJson(JSON.parse(bytes.toString('utf8')));
      if (!snapshot || Array.isArray(snapshot) || typeof snapshot !== 'object'
        || typeof snapshot.journalId !== 'string' || !snapshot.journalId) {
        throw new TypeError('Media journal serialization lost its record identity');
      }
      const before = (await handle.stat()).size;
      const after = before + bytes.length;
      if (!Number.isSafeInteger(before) || before < 0 || !Number.isSafeInteger(after)) {
        throw new RangeError('Media journal byte offset is not a safe integer');
      }
      const state = files.get(journalPath) || { cursor: await readCursor(journalPath), records: [], size: before };
      let stage = 'write';
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const remaining = bytes.length - offset;
          const result = await handle.write(bytes, offset, remaining, null);
          const progress = result?.bytesWritten;
          if (!Number.isSafeInteger(progress) || progress <= 0 || progress > remaining) {
            throw new Error('Media journal write made invalid byte progress');
          }
          offset += progress;
        }
        stage = 'sync';
        await handle.sync();
      } catch (cause) { throw poisonAppend(cause, stage); }
      state.records.push({ entry: snapshot, startOffset: before, endOffset: after });
      state.size = after;
      files.set(journalPath, state);
      return { durable: true, journalPath, journalId: snapshot.journalId, entry: snapshot };
    });
  }

  async function reconcile(projectEntry, options = {}) {
    assertJournalAvailable();
    if (typeof projectEntry !== 'function') throw new TypeError('Media journal reconcile requires a projector');
    const limit = Math.max(1, Number(options.limit) || 100);
    if (reconcileOp) return reconcileOp;
    reconcileOp = (async () => {
      // Snapshot every append committed before this drain, then release the
      // append chain. A wedged SQLite projector must never block a later durable
      // journal append from an upload or draft state transition.
      await op;
      assertJournalAvailable();
      // Full refresh() only runs at init (this process is the only writer and
      // append() already keeps `files` current) -- CTM_MEDIA_JOURNAL_RESCAN=1 is
      // an escape hatch back to the old per-pass O(all boots ever) re-read.
      if (process.env.CTM_MEDIA_JOURNAL_RESCAN === '1') {
        await serialize(async () => {
          assertJournalAvailable();
          await refresh();
          assertJournalAvailable();
        });
      }
      let applied = 0;
      while (applied < limit) {
        const candidates = [...files.entries()]
          .filter(([, state]) => state.records.length > 0)
          .map(([filePath, state]) => ({ filePath, state, record: state.records[0] }))
          .sort((a, b) => Number(a.record.entry.tsMs || 0) - Number(b.record.entry.tsMs || 0)
            || a.filePath.localeCompare(b.filePath)
            || a.record.startOffset - b.record.startOffset);
        if (!candidates.length) break;
        let deferredError = null;
        let madeProgress = false;
        for (const { filePath, state, record } of candidates) {
          assertJournalAvailable();
          try {
            await projectEntry(record.entry);
          } catch (error) {
            if (error?.code === 'CTM_MEDIA_PROJECTION_TARGET_MISSING'
              || error?.code === 'CTM_MEDIA_PROJECTION_OUT_OF_ORDER') {
              deferredError ||= error;
              continue;
            }
            throw error;
          }
          assertJournalAvailable();
          // A closed journal writes nothing more into its directory: the caller may remove it as soon
          // as close() resolves (session-image-refs-route teardown lost `rm -r` to this cursor write
          // with ENOTEMPTY). The entry stays pending and replays on the next open (at-least-once).
          if (closed) return { applied, remaining: getStatus().backlog };
          cursorWrite = atomicWrite(`${filePath}.cursor`, String(record.endOffset));
          try {
            await cursorWrite;
          } finally {
            cursorWrite = null;
          }
          assertJournalAvailable();
          state.cursor = record.endOffset;
          state.records.shift();
          applied += 1;
          madeProgress = true;
          break;
        }
        if (!madeProgress) throw deferredError || new Error('Media journal made no reconciliation progress');
      }
      if (applied === 0 && typeof hooks.beforeEmptyDrainCompletes === 'function') {
        await hooks.beforeEmptyDrainCompletes();
        assertJournalAvailable();
      }
      return { applied, remaining: getStatus().backlog };
    })().finally(() => { reconcileOp = null; });
    return reconcileOp;
  }

  async function gcConsumedFiles(options = {}) {
    assertJournalAvailable();
    const keep = Math.max(0, Number(options.keep ?? process.env.CTM_MEDIA_JOURNAL_GC_KEEP) || 8);
    const names = (await fs.promises.readdir(root))
      .filter(name => /^journal-.*\.jsonl$/.test(name) && path.join(root, name) !== journalPath);
    assertJournalAvailable();
    const consumed = [];
    let skippedPending = 0;
    for (const name of names) {
      const filePath = path.join(root, name);
      let stat;
      try {
        stat = await fs.promises.stat(filePath);
        assertJournalAvailable();
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      const cursor = await readCursor(filePath);
      assertJournalAvailable();
      if (cursor < stat.size) { skippedPending += 1; continue; }
      consumed.push({ filePath, mtimeMs: stat.mtimeMs });
    }
    consumed.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const toDelete = consumed.slice(keep);
    for (const { filePath } of toDelete) {
      assertJournalAvailable();
      await fs.promises.unlink(filePath).catch(error => { if (error?.code !== 'ENOENT') throw error; });
      assertJournalAvailable();
      await fs.promises.unlink(`${filePath}.cursor`).catch(error => { if (error?.code !== 'ENOENT') throw error; });
      assertJournalAvailable();
      files.delete(filePath);
    }
    assertJournalAvailable();
    return { deleted: toDelete.length, kept: Math.min(keep, consumed.length), skippedPending };
  }

  function pendingEntries() {
    assertJournalAvailable();
    return [...files.entries()]
      .flatMap(([filePath, state]) => state.records.map(record => ({ filePath, record })))
      .sort((a, b) => Number(a.record.entry.tsMs || 0) - Number(b.record.entry.tsMs || 0)
        || a.filePath.localeCompare(b.filePath)
        || a.record.startOffset - b.record.startOffset)
      .map(item => item.record.entry);
  }

  function getStatus() {
    if (appendError) return {
      directory: root, backlog: null, oldestLagMs: null, journalFiles: files.size,
      appendAvailable: false,
      appendError: { code: appendError.code, stage: appendError.stage, message: appendError.message },
    };
    const pending = pendingEntries();
    const oldestTs = pending.reduce((value, entry) => Math.min(value, Number(entry.tsMs || now())), Infinity);
    return {
      directory: root,
      backlog: pending.length,
      oldestLagMs: Number.isFinite(oldestTs) ? Math.max(0, now() - oldestTs) : 0,
      journalFiles: files.size,
      appendAvailable: !closed,
      appendError: null,
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    await op;
    // The barrier for a cursor write a drain had already issued before `closed` was set (a drain
    // checks `closed` before each write, never mid-write). Only that write is awaited -- never the
    // projection, which a wedged SQLite projector may hold indefinitely.
    if (cursorWrite) {
      try {
        await cursorWrite;
      } catch (error) {
        // HANDLE: the drain that issued this write receives the same rejection and reports it;
        // close() must still release the journal handle.
        void error;
      }
    }
    await handle.close();
  }

  return { append, reconcile, gcConsumedFiles, pendingEntries, getStatus, close, journalPath };
}

// ---------------------------------------------------------------------------
// the ONE canonical draft lifecycle contract, shared by every lane that writes or projects a
// terminal draft:
//   * db.js's SQL projector (applyMediaJournalEntry) and its legacy SQL setters, and
//   * lib/media-store.js's in-process registry/merge.
// Two lanes comparing "the same record" against two different field lists is exactly what let an
// equal-version, different-content record be silently ignored, so the field map, the comparator
// and the version reader live here and are imported, never re-declared.
//
// Both representations must be comparable: the snake_case `terminal_draft_images` row and the
// camelCase projected draft item, so the map names each canonical field in both shapes. Fields
// that exist in only one shape are deliberately NOT canonical (`currentPath` is derived through
// `current_image_id` -> images.file_path; `etag` is derived from attachmentId+revision).
const { DRAFT_CANONICAL_FIELDS, DRAFT_STATE_VERSION_MAX, canonicalDraftProjection, canonicalDraftDiff, canonicalDraftEqual, readDraftStateVersion, legacyDraftStateVersion, nextDraftStateVersion } = require('./terminal-draft-lifecycle');

module.exports = {
  createMediaJournal,
  JOURNAL_READ_WINDOW_BYTES,
  readCursor,
  readJournalWindow,
  DRAFT_CANONICAL_FIELDS,
  DRAFT_STATE_VERSION_MAX,
  canonicalDraftProjection,
  canonicalDraftDiff,
  canonicalDraftEqual,
  readDraftStateVersion,
  legacyDraftStateVersion,
  nextDraftStateVersion,
};

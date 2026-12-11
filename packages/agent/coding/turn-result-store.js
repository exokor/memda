'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
// The one atomic-write implementation lives in the platform seam.
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');
const { strFlag } = require('../lib/env-flags');
const { getDataDir } = require('../lib/ctm-data-dir.js');

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const JOURNAL_DIRNAME = 'coding-turn-results';
const SAFE_CODING_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const JOURNAL_FILE = /^[a-f0-9]{64}\.json$/;

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function isSafeCodingRunId(value) {
  return SAFE_CODING_RUN_ID.test(String(value || ''));
}

function defaultDataDir() {
  // MEMDA_DATA_DIR first (memda's own override, the data dir brain.js resolves
  // for itself), then the canonical resolver for the HOME-based default.
  return strFlag('MEMDA_DATA_DIR', '') || getDataDir();
}

function journalKey(codingRunId) {
  return crypto.createHash('sha256').update(codingRunId).digest('hex');
}

function createTurnResultStore({
  enabled = process.env.MEMDA_TURN_RESULT_REFETCH !== '0',
  maxEntries = positiveNumber(process.env.MEMDA_TURN_RESULT_MAX_ENTRIES, DEFAULT_MAX_ENTRIES),
  maxBytes = positiveNumber(process.env.MEMDA_TURN_RESULT_MAX_BYTES, DEFAULT_MAX_BYTES),
  ttlMs = positiveNumber(process.env.MEMDA_TURN_RESULT_TTL_MS, DEFAULT_TTL_MS),
  dataDir = defaultDataDir(),
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const journalDir = path.join(path.resolve(dataDir), JOURNAL_DIRNAME);
  const entries = new Map();
  let aggregateBytes = 0;
  let expiryTimer = null;
  let ioChain = Promise.resolve();

  function serializeIo(operation) {
    const result = ioChain.then(operation, operation);
    ioChain = result.catch((error) => { void error; });
    return result;
  }

  function cancelExpiryTimer() {
    if (!expiryTimer) return;
    clearTimeoutFn(expiryTimer);
    expiryTimer = null;
  }

  async function ensureJournalDir() {
    await fsp.mkdir(journalDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(journalDir, 0o700);
  }

  function filePathForKey(key) {
    return path.join(journalDir, `${key}.json`);
  }

  async function unlinkEntry(key) {
    const entry = entries.get(key);
    if (entry) aggregateBytes -= entry.resultBytes;
    entries.delete(key);
    try { await fsp.unlink(filePathForKey(key)); } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  async function readJournal() {
    entries.clear();
    aggregateBytes = 0;
    if (!enabled) return;
    await ensureJournalDir();
    for (const name of await fsp.readdir(journalDir)) {
      const filePath = path.join(journalDir, name);
      if (name.endsWith('.tmp')) {
        try { await fsp.unlink(filePath); } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        continue;
      }
      if (!JOURNAL_FILE.test(name)) continue;
      try {
        const stat = await fsp.lstat(filePath);
        if (!stat.isFile()) continue;
        const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
        if (parsed?.version !== 1
          || typeof parsed.serialized !== 'string'
          || !Number.isFinite(parsed.storedAt)
          || !Number.isInteger(parsed.order)
          || !Number.isInteger(parsed.resultBytes)
          || parsed.resultBytes !== Buffer.byteLength(parsed.serialized)) {
          await fsp.unlink(filePath);
          continue;
        }
        await fsp.chmod(filePath, 0o600);
        const key = name.slice(0, -'.json'.length);
        entries.set(key, {
          serialized: parsed.serialized,
          resultBytes: parsed.resultBytes,
          storedAt: parsed.storedAt,
          order: parsed.order,
        });
        aggregateBytes += parsed.resultBytes;
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          try { await fsp.unlink(filePath); } catch (cleanupError) {
            if (cleanupError?.code !== 'ENOENT') throw cleanupError;
          }
        }
      }
    }
  }

  async function pruneBounds() {
    const cutoff = now() - ttlMs;
    const ordered = [...entries.entries()].sort((left, right) => (
      left[1].storedAt - right[1].storedAt
      || left[1].order - right[1].order
      || left[0].localeCompare(right[0])
    ));
    for (const [key, entry] of ordered) {
      if (entry.storedAt <= cutoff) await unlinkEntry(key);
    }
    for (const [key] of ordered) {
      if (entries.size <= maxEntries && aggregateBytes <= maxBytes) break;
      if (entries.has(key)) await unlinkEntry(key);
    }
  }

  async function refreshAndPrune() {
    await readJournal();
    await pruneBounds();
  }

  function scheduleExpiry() {
    cancelExpiryTimer();
    let oldest = null;
    for (const entry of entries.values()) {
      if (!oldest || entry.storedAt < oldest.storedAt) oldest = entry;
    }
    if (!oldest) return;
    const delay = Math.max(0, oldest.storedAt + ttlMs - now());
    expiryTimer = setTimeoutFn(() => {
      expiryTimer = null;
      serializeIo(refreshAndPrune).then(scheduleExpiry, scheduleExpiry);
    }, delay);
    expiryTimer?.unref?.();
  }

  async function atomicWrite(key, contents) {
    await ensureJournalDir();
    const target = filePathForKey(key);
    await writeFileAtomic(target, contents, { mode: 0o600 });
    // open(2) masks the mode with the process umask; this store's own 0600 is exact.
    await fsp.chmod(target, 0o600);
  }

  async function put(codingRunId, result) {
    const id = String(codingRunId || '');
    if (!isSafeCodingRunId(id)) throw new Error('Invalid coding run id');
    if (!enabled) return { serialized: null, resultBytes: 0, stored: false };
    let serialized = null;
    try {
      serialized = JSON.stringify(result);
    } catch (_error) {
      return { serialized: null, resultBytes: 0, stored: false };
    }
    if (typeof serialized !== 'string') {
      return { serialized: null, resultBytes: 0, stored: false };
    }
    const resultBytes = Buffer.byteLength(serialized);
    const output = { serialized, resultBytes, stored: false };
    const key = journalKey(id);
    return serializeIo(async () => {
      try {
        await refreshAndPrune();
        if (entries.has(key)) await unlinkEntry(key);
        if (resultBytes > maxBytes) {
          scheduleExpiry();
          return output;
        }
        const storedAt = now();
        const order = Math.max(0, ...[...entries.values()].map((entry) => entry.order)) + 1;
        await atomicWrite(key, JSON.stringify({ version: 1, storedAt, order, resultBytes, serialized }));
        entries.set(key, { serialized, resultBytes, storedAt, order });
        aggregateBytes += resultBytes;
        await pruneBounds();
        output.stored = entries.has(key);
        scheduleExpiry();
      } catch (_error) {
        entries.delete(key);
        try { await refreshAndPrune(); } catch (refreshError) { void refreshError; }
        scheduleExpiry();
      }
      return output;
    });
  }

  async function getSerialized(codingRunId) {
    const id = String(codingRunId || '');
    if (!enabled || !isSafeCodingRunId(id)) return null;
    return serializeIo(async () => {
      try {
        await refreshAndPrune();
        scheduleExpiry();
        return entries.get(journalKey(id))?.serialized || null;
      } catch (_error) {
        return null;
      }
    });
  }

  function clear() {
    cancelExpiryTimer();
    entries.clear();
    aggregateBytes = 0;
  }

  return {
    put,
    getSerialized,
    clear,
    isAvailable: () => enabled,
    async stats() {
      if (enabled) {
        try { await serializeIo(refreshAndPrune); } catch (refreshError) { void refreshError; }
        scheduleExpiry();
      }
      return { entries: entries.size, bytes: aggregateBytes };
    },
  };
}

let turnResultStore = createTurnResultStore();

function storeTurnResult(codingRunId, result) {
  return turnResultStore.put(codingRunId, result);
}

function getSerializedTurnResult(codingRunId) {
  return turnResultStore.getSerialized(codingRunId);
}

function isTurnResultStoreAvailable() {
  return turnResultStore.isAvailable();
}

function _resetForTest(options = {}) {
  turnResultStore.clear();
  turnResultStore = createTurnResultStore(options);
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_BYTES,
  DEFAULT_TTL_MS,
  JOURNAL_DIRNAME,
  isSafeCodingRunId,
  createTurnResultStore,
  storeTurnResult,
  getSerializedTurnResult,
  isTurnResultStoreAvailable,
  _resetForTest,
};

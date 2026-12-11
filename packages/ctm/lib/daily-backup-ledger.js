'use strict';

// Persistent per-UTC-day ledger for the daily online backup.
//
// WHY: the scheduler kept `attempts`/`maxAttempts` in PROCESS memory only,
// so every crash or restart began a brand-new ~2 h run and the cap never bound; a run killed mid
// `VACUUM INTO` left `<kind>-<ts><tag>.db` plus its `-journal` behind; and `startDailyBackup()` ticked
// immediately at boot, re-arming the whole ~2 h retry on every respawn. This file makes the day's
// attempts and the MEASURED throughput durable, so the policy survives a restart.
//
// Async by construction (`node:fs/promises`): the file is a few KB written once per attempt, and both
// callers run on the main thread — a sync fs call there is exactly what bin/main-thread-lint.js
// rejects (its scanned roots include `lib/`). The fs, the path, the clock and the log are injected so a
// test drives a temp dir with no real ~/.memda.
//
// A missing or unreadable ledger reads as EMPTY and is logged ONCE. Nothing here throws into the
// backup path: every method resolves to a value, never rejects.
//
// Shape: `{ schema:1, day:'YYYY-MM-DD', attempts:[{ ts, tag, label, pid, startedAt, deadlineAt,
// budgetMs, sourceSetBytes, status, endedAt?, recoveredAt?, reason? }], measured:{ bytesPerSec, at,
// sourceSetBytes, durationMs } | null }`. `measured` survives the change of day; `attempts` resets
// each UTC day. `recoveredAt` marks a boot-recovery pass that already cleaned the row's partial set,
// so a later boot never repeats the work.

const nodePath = require('node:path');
const nodeFs = require('node:fs');
const { callbackify } = require('node:util');
const { renameReplace } = require('@memda/shared/platform/fs-replace');

const SCHEMA = 1;
const STATUSES = new Set(['running', 'complete', 'timeout', 'failed', 'killed', 'abandoned', 'skipped']);

function utcDayOf(value) {
  const d = value instanceof Date ? value : new Date(Number(value));
  if (!Number.isFinite(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function nextUtcDay(day) {
  const d = new Date(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(d.getTime())) return day;
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function emptyState(day) {
  return { schema: SCHEMA, day, attempts: [], measured: null };
}

// `v == null` is checked FIRST: `Number(null)` is 0, so normalizing an ALREADY-normalized row (which
// `patchAttempt` does on every settle) would otherwise turn a missing number into 0 — a fabricated
// reading, not "unknown".
function _finiteOrNull(v) {
  if (v == null) return null;
  return Number.isFinite(Number(v)) ? Number(v) : null;
}

function _normalizeAttempt(a) {
  if (!a || typeof a !== 'object') return null;
  const status = STATUSES.has(a.status) ? a.status : 'running';
  const out = {
    ts: a.ts == null ? null : String(a.ts),
    tag: a.tag == null ? null : String(a.tag),
    label: a.label == null ? '' : String(a.label),
    pid: Number.isFinite(Number(a.pid)) ? Number(a.pid) : null,
    startedAt: Number.isFinite(Number(a.startedAt)) ? Number(a.startedAt) : null,
    deadlineAt: Number.isFinite(Number(a.deadlineAt)) ? Number(a.deadlineAt) : null,
    budgetMs: Number.isFinite(Number(a.budgetMs)) ? Number(a.budgetMs) : null,
    sourceSetBytes: Number.isFinite(Number(a.sourceSetBytes)) ? Number(a.sourceSetBytes) : null,
    status,
    // A `skipped` row carries the free-space
    // floor numbers the banner names. Kept as finite numbers or null, and a missing value stays null
    // across a re-normalize (see _finiteOrNull) so the banner never prints a fabricated "0 GB".
    freeBytes: _finiteOrNull(a.freeBytes),
    threshold: _finiteOrNull(a.threshold),
  };
  if (Number.isFinite(Number(a.endedAt))) out.endedAt = Number(a.endedAt);
  if (Number.isFinite(Number(a.recoveredAt))) out.recoveredAt = Number(a.recoveredAt);
  if (a.reason != null) out.reason = String(a.reason);
  return out;
}

function _normalizeMeasured(m) {
  if (!m || typeof m !== 'object') return null;
  const bytesPerSec = Number(m.bytesPerSec);
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return null;
  return {
    bytesPerSec,
    at: Number.isFinite(Number(m.at)) ? Number(m.at) : null,
    sourceSetBytes: Number.isFinite(Number(m.sourceSetBytes)) ? Number(m.sourceSetBytes) : null,
    durationMs: Number.isFinite(Number(m.durationMs)) ? Number(m.durationMs) : null,
  };
}

// Normalize a stored blob for `day`, WITH the day-reset rule: another day's `attempts` are dropped,
// `measured` is carried forward.
function normalizeState(raw, day) {
  if (!raw || typeof raw !== 'object' || raw.schema !== SCHEMA) return emptyState(day);
  const stored = emptyState(typeof raw.day === 'string' ? raw.day : day);
  stored.measured = _normalizeMeasured(raw.measured);
  stored.attempts = Array.isArray(raw.attempts)
    ? raw.attempts.map(_normalizeAttempt).filter(Boolean)
    : [];
  if (stored.day !== day) { stored.day = day; stored.attempts = []; }
  return stored;
}

// Normalize a stored blob WITHOUT the day-reset: boot recovery needs yesterday's `running` row to
// clean up a set killed across the midnight boundary.
function normalizeStored(raw) {
  if (!raw || typeof raw !== 'object' || raw.schema !== SCHEMA) return null;
  const stored = emptyState(typeof raw.day === 'string' ? raw.day : '');
  stored.measured = _normalizeMeasured(raw.measured);
  stored.attempts = Array.isArray(raw.attempts)
    ? raw.attempts.map(_normalizeAttempt).filter(Boolean)
    : [];
  return stored;
}

function ledgerPathForDbPath(dbPath) {
  const p = String(dbPath || '').trim();
  return p ? nodePath.join(nodePath.dirname(p), 'daily-backup-ledger.json') : '';
}

function createDailyBackupLedger({ getPath, getDbPath, fs = nodeFs.promises, log = console.error } = {}) {
  let warnedUnreadable = false;
  let writeFailed = false;
  let cache = null;
  let queue = Promise.resolve();

  const resolvePath = () => {
    try {
      if (typeof getPath === 'function') return String(getPath() || '').trim();
      if (getPath != null) return String(getPath).trim();
      if (typeof getDbPath === 'function') return ledgerPathForDbPath(getDbPath());
    } catch { /* expected: a path provider that throws degrades to "no ledger", never to a throw */ }
    return '';
  };

  async function load(day) {
    const p = resolvePath();
    if (!p) return emptyState(day);
    let raw = null;
    try {
      raw = JSON.parse(await fs.readFile(p, 'utf8'));
    } catch (e) {
      if (e && e.code !== 'ENOENT' && !warnedUnreadable) {
        warnedUnreadable = true;
        log(`[backup] ledger unreadable at ${p}: ${e.message}; treating as empty`);
      }
      raw = null;
    }
    cache = normalizeState(raw, day);
    return cache;
  }

  async function loadStored() {
    const p = resolvePath();
    if (!p) return null;
    try {
      return normalizeStored(JSON.parse(await fs.readFile(p, 'utf8')));
    } catch { return null; }
  }

  async function save(state) {
    cache = state;
    const p = resolvePath();
    if (!p) return false;
    try {
      const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(state, null, 2));
      // Through the platform seam (win32 retries a sharing-violation replace); the injected fs is
      // promise-style, so adapt it to the callback shape renameReplace calls.
      await renameReplace(tmp, p, { fs: { rename: callbackify(fs.rename.bind(fs)) } });
      return true;
    } catch (e) {
      if (!writeFailed) { writeFailed = true; log(`[backup] ledger write failed: ${e.message}`); }
      return false;
    }
  }

  // Serialize every read-modify-write so the scheduler (policy/boot recovery) and the runner (attempt
  // open/settle) can share one file without a lost update.
  function serial(task) {
    const next = queue.then(task, task).catch(() => undefined); // never rejects into the backup path
    queue = next;
    return next;
  }

  // Every mutation works on the STORED state (day preserved) so a run that spans the UTC midnight
  // boundary can never wipe the new day's attempt list by writing a day-normalized copy.
  function mutate(fn) {
    return serial(async () => {
      const state = (await loadStored()) || emptyState(utcDayOf(Date.now()));
      const out = (await fn(state)) || state;
      await save(out);
      return out;
    });
  }

  const api = {
    // The day-normalized state the policy reads.
    read: (day) => serial(() => load(day)),
    // The state AS STORED (day preserved) — boot recovery's view.
    readStored: () => serial(() => loadStored()),
    // The last throughput measurement, read from the in-memory cache the reads/writes keep warm.
    measuredRate() {
      const v = cache && cache.measured ? Number(cache.measured.bytesPerSec) : NaN;
      return Number.isFinite(v) && v > 0 ? v : undefined;
    },
    startAttempt(attempt) {
      const day = utcDayOf(attempt?.startedAt);
      return mutate((state) => {
        // A first attempt in a NEW day starts that day's list from scratch (`measured` is kept).
        if (state.day !== day) { state.day = day; state.attempts = []; }
        state.attempts.push(_normalizeAttempt({ ...attempt, status: 'running' }));
        return state;
      });
    },
    // Patch the row keyed by `startedAt` (the runner's own run key). No-op when absent.
    patchAttempt(startedAt, patch) {
      return serial(async () => {
        const state = await loadStored();
        if (!state) return null;
        const row = state.attempts.find((a) => a.startedAt === Number(startedAt));
        if (row) {
          Object.assign(row, _normalizeAttempt({ ...row, ...patch, status: patch?.status || row.status }));
          cache = state;
          await save(state);
        }
        return state;
      });
    },
    settleAttempt(startedAt, patch) {
      return api.patchAttempt(startedAt, patch);
    },
    setMeasured(measured) {
      return mutate((state) => {
        const m = _normalizeMeasured(measured);
        if (m) state.measured = m;
        return state;
      });
    },
    // Boot recovery: find the attempts a PREVIOUS process left dirty, once, and return them so the
    // scheduler can clean up their partial sets. Two shapes are recoverable:
    //   * a `running` row under another pid — the process died mid-run — which is marked `killed`;
    //   * an `abandoned` row with no `recoveredAt` yet — the restart guard recorded it `abandoned`
    //     before teardown, and the old recovery pass (which looked only at `running`) never cleaned it.
    // Every row processed is stamped `recoveredAt`, so a second boot finds nothing to do.
    recoverAttempts({ pid, endedAt, reason = 'killed mid-run' }) {
      return serial(async () => {
        const stored = (await loadStored()) || emptyState(utcDayOf(endedAt));
        const recovered = [];
        for (const row of stored.attempts) {
          if (row.pid === Number(pid)) continue;
          const running = row.status === 'running';
          const abandoned = row.status === 'abandoned' && row.recoveredAt == null;
          if (!running && !abandoned) continue;
          if (running) {
            row.status = 'killed';
            row.endedAt = endedAt;
            row.reason = reason;
          }
          row.recoveredAt = endedAt;
          recovered.push(row);
        }
        cache = stored;
        if (recovered.length) await save(stored);
        return recovered;
      });
    },
  };
  return api;
}

// One ledger per process, keyed by the CALLER's path provider — production has exactly one data dir,
// and the scheduler (db/parts/16-create-backup.js) and the runner (server/init/05.js) must share the
// one write queue. Tests build their own with createDailyBackupLedger().
let _singleton = null;
function getDailyBackupLedger(opts = {}) {
  if (!_singleton) _singleton = createDailyBackupLedger(opts);
  return _singleton;
}
function _resetDailyBackupLedgerForTests() {
  _singleton = null;
}

module.exports = {
  SCHEMA,
  createDailyBackupLedger,
  getDailyBackupLedger,
  _resetDailyBackupLedgerForTests,
  ledgerPathForDbPath,
  utcDayOf,
  nextUtcDay,
  emptyState,
  normalizeState,
  normalizeStored,
};

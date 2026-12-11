'use strict';

const {
  ensurePeerHostHistorySchema, PEER_HOST_HISTORY_WINDOW_MS, PEER_HOST_HISTORY_MAX_SAMPLES,
} = require('../migrations/peer-host-history');

const UPSERT_SAMPLE = `INSERT INTO peer_host_samples (machine_id, at, sample_json) VALUES (?, ?, ?)
  ON CONFLICT(machine_id, at) DO UPDATE SET sample_json = excluded.sample_json
  WHERE peer_host_samples.sample_json IS NOT excluded.sample_json`;
const UPSERT_CHECKED_AT = `INSERT INTO peer_host_history (machine_id, checked_at) VALUES (?, ?)
  ON CONFLICT(machine_id) DO UPDATE SET checked_at = MAX(peer_host_history.checked_at, excluded.checked_at)`;
const TRIM_MACHINE = `DELETE FROM peer_host_samples WHERE machine_id = ?
  AND at < (SELECT at FROM peer_host_samples WHERE machine_id = ? ORDER BY at DESC LIMIT 1 OFFSET ?)`;
const PURGE_ORPHAN_META = `DELETE FROM peer_host_history WHERE checked_at < ?
  AND NOT EXISTS (SELECT 1 FROM peer_host_samples WHERE peer_host_samples.machine_id = peer_host_history.machine_id)`;
const SELECT_SAMPLES = `SELECT at, sample_json FROM peer_host_samples
  WHERE machine_id = ? AND at >= ? AND at <= ? ORDER BY at DESC LIMIT ?`;
const SELECT_CHECKED_AT = 'SELECT checked_at FROM peer_host_history WHERE machine_id = ?';

function requireMachineId(value) {
  if (typeof value !== 'string' || !value.length || value.trim() !== value || value.length > 160) {
    throw new TypeError('peer-host-history: machineId must be a nonempty minted id of at most 160 characters');
  }
  return value;
}

function requireMs(value, label, { allowZero = false } = {}) {
  if (value === null || value === undefined || typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) {
    throw new TypeError(`peer-host-history: ${label} must be a millisecond number`);
  }
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < (allowZero ? 0 : 1)) {
    throw new TypeError(`peer-host-history: ${label} must be a positive safe integer millisecond value`);
  }
  return numeric;
}

function normalizeSamples(samples, now) {
  const byAt = new Map();
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) continue;
    const raw = sample.at;
    if (raw == null || typeof raw === 'boolean' || (typeof raw === 'string' && !raw.trim())) continue;
    const at = Number(raw);
    if (!Number.isSafeInteger(at) || at <= 0 || at > now || at < now - PEER_HOST_HISTORY_WINDOW_MS) continue;
    byAt.set(at, { ...sample, at });
  }
  return [...byAt.values()].sort((a, b) => a.at - b.at).slice(-PEER_HOST_HISTORY_MAX_SAMPLES);
}

function decodeRow(row) {
  const at = Number(row.at);
  if (!Number.isSafeInteger(at) || at <= 0) return null;
  let parsed;
  try { parsed = JSON.parse(row.sample_json); } catch {
    return null; // HANDLE: corrupt retained rows are omitted; a timestamp alone is not a sample.
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed, at } : null;
}

function createPeerHostHistoryStore({ getTelemetryDb } = {}) {
  if (typeof getTelemetryDb !== 'function') throw new TypeError('getTelemetryDb must be a function');
  function handle() {
    const db = getTelemetryDb();
    if (!db || typeof db.prepare !== 'function') throw new Error('peer-host-history: no telemetry handle');
    return db;
  }

  function recordPeerHostSamples({ machineId, samples, checkedAt, now } = {}) {
    const id = requireMachineId(machineId);
    const nowMs = requireMs(now, 'now');
    const checkedAtMs = checkedAt === undefined ? nowMs : requireMs(checkedAt, 'checkedAt', { allowZero: true });
    if (checkedAtMs > nowMs) throw new RangeError('checkedAt must not be in the future');
    const db = handle();
    ensurePeerHostHistorySchema({ getDb: () => db });
    const kept = normalizeSamples(samples, nowMs);
    return db.transaction(() => {
      const upsert = db.prepare(UPSERT_SAMPLE);
      for (const sample of kept) upsert.run(id, sample.at, JSON.stringify(sample));
      db.prepare(UPSERT_CHECKED_AT).run(id, checkedAtMs);
      db.prepare('DELETE FROM peer_host_samples WHERE at < ?').run(nowMs - PEER_HOST_HISTORY_WINDOW_MS);
      db.prepare(TRIM_MACHINE).run(id, id, PEER_HOST_HISTORY_MAX_SAMPLES - 1);
      db.prepare(PURGE_ORPHAN_META).run(nowMs - PEER_HOST_HISTORY_WINDOW_MS);
      return { samples: kept, checkedAt: Number(db.prepare(SELECT_CHECKED_AT).get(id)?.checked_at || 0) };
    })();
  }

  function readPeerHostHistory({ machineId, sinceMs = 0, untilMs = Date.now(), limit = PEER_HOST_HISTORY_MAX_SAMPLES } = {}) {
    const id = requireMachineId(machineId);
    const db = handle();
    const until = requireMs(untilMs, 'untilMs');
    const since = requireMs(sinceMs, 'sinceMs', { allowZero: true });
    const bounded = Math.min(PEER_HOST_HISTORY_MAX_SAMPLES, requireMs(limit, 'limit'));
    const floor = Math.max(since, until - PEER_HOST_HISTORY_WINDOW_MS);
    try {
      const samples = db.prepare(SELECT_SAMPLES).all(id, floor, until, bounded).reverse().map(decodeRow).filter(Boolean);
      const checkedAt = Number(db.prepare(SELECT_CHECKED_AT).get(id)?.checked_at || 0);
      return { samples, checkedAt };
    } catch (error) {
      if (error.code === 'SQLITE_ERROR' && /^no such table: (?:main\.)?peer_host_(?:samples|history)$/.test(error.message)) {
        return { samples: [], checkedAt: 0 }; // HANDLE: only this feature's not-yet-created schema is empty.
      }
      throw error; // RETHROW: an unavailable/broken handle is not an empty history.
    }
  }
  return { recordPeerHostSamples, readPeerHostHistory };
}

module.exports = { createPeerHostHistoryStore, PEER_HOST_HISTORY_WINDOW_MS, PEER_HOST_HISTORY_MAX_SAMPLES };

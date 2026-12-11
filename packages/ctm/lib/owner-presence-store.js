'use strict';

// The owner-presence store — the
// ONE writer, reader and retention sweep of the owner-presence persistence tables
// (lib/migrations/v82-owner-presence.js) — the durable half of the in-memory model.
//
// WHERE THIS RUNS. It is reached ONLY through the typed db-owner operations (lib/db-owner-op-registry.js)
// 'persistOwnerPresence' / 'loadOwnerPresence' / 'pruneOwnerPresence', dispatched from
// lib/agent-memory-bootstrap.js — i.e. on the CORE owner worker, never on the main thread and never per
// keystroke. The runtime throttles how often it ASKS (PERSIST_MS, and always on `gone`).
//
// IT IS ALSO THE WORKER'S FOLDED DISPATCH TARGET (`runCoreControlOp`) for the four control
// ops. That dispatcher (workers/db-owner-worker/parts/02-run-op.js#_runOp) is AT its function-size
// ratchet (lint/function-size-baseline.json: 1005 lines), so its next feature may not add a `case`
// line; the two prompt-provenance ops it already routed are therefore re-delegated VERBATIM here to
// their one implementation (lib/prompt-origin-stamp.js), and this module is the single static require
// that the fold names.
//
// NO PROMPT TEXT, URL, TITLE OR IP. The persisted columns are the pool's own instance ids and
// display names, the surface's opaque ws clientId and its closed-vocabulary kind/door/state — nothing
// else. `COLUMN_LISTS` is exported so a test can assert that list mechanically.

const { ensureOwnerPresenceSchema } = require('./migrations/v82-owner-presence');
const stamp = require('./prompt-origin-stamp');

// retention: rows untouched for 30 days are pruned on the EXISTING hourly housekeeping
// tick (server/init/06.js) that already prunes ctm_prompt_provenance — no new timer.
const PRUNE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const KINDS = Object.freeze(['web', 'phone', 'tablet']);
const DOORS = Object.freeze(['loopback', 'owner-session', 'device-token']);
const STATES = Object.freeze(['active', 'idle', 'away', 'gone']);

// The exact persisted column sets (the "only what ... need" + the exclusion). Kept here, not
// derived from the DDL, so the test that asserts "no forbidden field" reads a reviewable list.
const SURFACE_COLUMNS = Object.freeze([
  'surface_id', 'machine_instance_id', 'machine_display_name', 'kind', 'door', 'state',
  'last_input_at_ms', 'updated_at_ms',
]);
const ORIGIN_COLUMNS = Object.freeze([
  'origin_instance_id', 'surface_id', 'machine_display_name', 'kind', 'door', 'state',
  'last_input_at_ms', 'last_heard_at_ms', 'updated_at_ms',
]);
const COLUMN_LISTS = Object.freeze({ owner_presence_surfaces: SURFACE_COLUMNS, owner_presence_origins: ORIGIN_COLUMNS });

function _requireHandle(db) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('a database handle is required');
  return db;
}

function _intOrNull(value) {
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

/**
 * Persist a batch of owner-presence rows. Idempotent per row: a surface's identity is
 * `surface_id` and an origin's is `(origin_instance_id, surface_id)`, so a re-send overwrites the
 * same row. The schema is ensured first, so this is safe on a handle that has not yet run the boot
 * ensures catalog.
 *
 * `upsertedAtMs` stamps `updated_at_ms` on EVERY row in the batch (one wall clock per persist call).
 * A row whose closed-vocabulary fields are unusable is SKIPPED, never thrown on (presence is
 * advisory and may never break the writer).
 *
 * @returns {{ surfaces:number, origins:number, skipped:number }}
 */
function persistOwnerPresence(db, payload = {}) {
  _requireHandle(db);
  ensureOwnerPresenceSchema({ getDb: () => db });
  const updatedAtMs = Number.isFinite(payload.updatedAtMs) ? Math.trunc(payload.updatedAtMs) : Date.now();
  const surfaces = Array.isArray(payload.surfaces) ? payload.surfaces : [];
  const origins = Array.isArray(payload.origins) ? payload.origins : [];

  const upsertSurface = db.prepare(`
    INSERT INTO owner_presence_surfaces (
      surface_id, machine_instance_id, machine_display_name, kind, door, state,
      last_input_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(surface_id) DO UPDATE SET
      machine_instance_id = excluded.machine_instance_id,
      machine_display_name = excluded.machine_display_name,
      kind = excluded.kind,
      door = excluded.door,
      state = excluded.state,
      last_input_at_ms = excluded.last_input_at_ms,
      updated_at_ms = excluded.updated_at_ms
  `);
  const upsertOrigin = db.prepare(`
    INSERT INTO owner_presence_origins (
      origin_instance_id, surface_id, machine_display_name, kind, door, state,
      last_input_at_ms, last_heard_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(origin_instance_id, surface_id) DO UPDATE SET
      machine_display_name = excluded.machine_display_name,
      kind = excluded.kind,
      door = excluded.door,
      state = excluded.state,
      last_input_at_ms = excluded.last_input_at_ms,
      last_heard_at_ms = excluded.last_heard_at_ms,
      updated_at_ms = excluded.updated_at_ms
  `);

  let surfaceCount = 0;
  let originCount = 0;
  let skipped = 0;
  db.transaction(() => {
    for (const row of surfaces) {
      if (!row || typeof row.surfaceId !== 'string' || !row.surfaceId) { skipped += 1; continue; }
      if (!KINDS.includes(row.kind) || !DOORS.includes(row.door) || !STATES.includes(row.state)) { skipped += 1; continue; }
      upsertSurface.run(
        row.surfaceId,
        row.machineInstanceId == null ? null : String(row.machineInstanceId),
        row.machineDisplayName == null ? null : String(row.machineDisplayName),
        row.kind, row.door, row.state,
        _intOrNull(row.lastInputAtMs), updatedAtMs,
      );
      surfaceCount += 1;
    }
    for (const row of origins) {
      if (!row || typeof row.originInstanceId !== 'string' || !row.originInstanceId) { skipped += 1; continue; }
      if (typeof row.surfaceId !== 'string' || !row.surfaceId) { skipped += 1; continue; }
      if (!KINDS.includes(row.kind) || !DOORS.includes(row.door) || !STATES.includes(row.state)) { skipped += 1; continue; }
      upsertOrigin.run(
        row.originInstanceId, row.surfaceId,
        row.machineDisplayName == null ? null : String(row.machineDisplayName),
        row.kind, row.door, row.state,
        _intOrNull(row.lastInputAtMs), _intOrNull(row.lastHeardAtMs), updatedAtMs,
      );
      originCount += 1;
    }
  })();
  return { surfaces: surfaceCount, origins: originCount, skipped };
}

/**
 * The read half the runtime calls ONCE when it is configured, so a restart's first `view()`
 * lists the last known surfaces. A column allowlist (never SELECT *) keeps the restored shape stable.
 *
 * The returned rows are the CAMEL-CASE `restore()`-input shape (lib/owner-presence.js#restore), not
 * the raw snake_case columns — the read half exists to feed the model, and mapping here is what keeps
 * the model free of any SQL naming knowledge. (`persistOwnerPresence`'s payload is the same shape, so
 * a persist -> load round trip is the identity on every field these tables carry.)
 *
 * @returns {{ surfaces:Array<object>, origins:Array<object> }}
 */
function loadOwnerPresenceRows(db) {
  _requireHandle(db);
  // A handle that never ran the boot ensures catalog (a test's bare db) reads nothing rather than
  // throwing: the read is advisory.
  const has = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('owner_presence_surfaces','owner_presence_origins')").all();
  const present = new Set(has.map((r) => r.name));
  const surfaceRows = present.has('owner_presence_surfaces')
    ? db.prepare(`SELECT ${SURFACE_COLUMNS.join(', ')} FROM owner_presence_surfaces`).all()
    : [];
  const originRows = present.has('owner_presence_origins')
    ? db.prepare(`SELECT ${ORIGIN_COLUMNS.join(', ')} FROM owner_presence_origins`).all()
    : [];
  return {
    surfaces: surfaceRows.map((r) => ({
      surfaceId: r.surface_id,
      machineInstanceId: r.machine_instance_id,
      machineDisplayName: r.machine_display_name,
      kind: r.kind,
      door: r.door,
      state: r.state,
      lastInputAtMs: r.last_input_at_ms,
      updatedAtMs: r.updated_at_ms,
    })),
    origins: originRows.map((r) => ({
      originInstanceId: r.origin_instance_id,
      surfaceId: r.surface_id,
      machineDisplayName: r.machine_display_name,
      kind: r.kind,
      door: r.door,
      state: r.state,
      lastInputAtMs: r.last_input_at_ms,
      lastHeardAtMs: r.last_heard_at_ms,
      updatedAtMs: r.updated_at_ms,
    })),
  };
}

/**
 * retention: delete rows whose `updated_at_ms` is older than `maxAgeMs`. Runs on the CORE
 * owner from the EXISTING hourly housekeeping tick — this function owns no timer. The bound clamps to
 * the 30-day default on a bad argument, so a caller cannot turn it into an unbounded delete.
 * Idempotent: a second call with the same bound deletes nothing more.
 *
 * @returns {{ expired:number }}
 */
function pruneOwnerPresence(db, { nowMs, maxAgeMs } = {}) {
  _requireHandle(db);
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_presence_surfaces'").get()) {
    return { expired: 0 };
  }
  ensureOwnerPresenceSchema({ getDb: () => db });
  const now = Number.isSafeInteger(nowMs) ? nowMs : Date.now();
  const age = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? Math.floor(maxAgeMs) : PRUNE_MAX_AGE_MS;
  const cutoff = now - age;
  let expired = 0;
  db.transaction(() => {
    expired += db.prepare('DELETE FROM owner_presence_surfaces WHERE updated_at_ms < ?').run(cutoff).changes;
    expired += db.prepare('DELETE FROM owner_presence_origins WHERE updated_at_ms < ?').run(cutoff).changes;
  })();
  return { expired };
}

/**
 * The worker's folded core-owner dispatch (workers/db-owner-worker/parts/02-run-op.js#_runOp). ONE
 * static require target for the four control-table ops, because that dispatcher is at its
 * function-size ratchet and its next feature may not add a `case` line. The two provenance ops are
 * delegated VERBATIM to their one implementation (lib/prompt-origin-stamp.js) — this fold changes no
 * behaviour, it only names one module instead of two.
 */
function runCoreControlOp(op, db, payload = {}) {
  if (op === 'recordPromptProvenance' || op === 'prunePromptProvenance') return stamp[op](db, payload);
  if (op === 'persistOwnerPresence') return persistOwnerPresence(db, payload);
  if (op === 'loadOwnerPresence') return loadOwnerPresenceRows(db);
  if (op === 'pruneOwnerPresence') return pruneOwnerPresence(db, payload);
  throw new Error(`unknown folded core-owner op: ${op}`);
}

module.exports = {
  persistOwnerPresence,
  loadOwnerPresenceRows,
  pruneOwnerPresence,
  runCoreControlOp,
  PRUNE_MAX_AGE_MS,
  SURFACE_COLUMNS,
  ORIGIN_COLUMNS,
  COLUMN_LISTS,
  KINDS,
  DOORS,
  STATES,
};

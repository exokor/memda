'use strict';

// The DURABLE COORDINATOR SWITCH operation, split out of lib/storage/hub-role-store.js by the
// Lead review so `createHubRoleStore` stays inside its frozen function-size budget. Nothing
// about the contract moved: this is the same closed operation, the same DDL in
// lib/migrations/hub-role.js, and the same single owner action `db.hubRoleStoreMutate` — only the
// file the implementation lives in is different.
//
// WHAT IT IS. One table (`coordinator_switch`), identical on every machine, whose rows are three
// different facts keyed by (switch_id, role): `orchestrator` is the row the owner's CTM drives
// (phase, ids, revisions, progress samples, per-member apply status), `target` is the new
// coordinator's claim ("I am being made coordinator by switch S from orchestrator O") and `source` is
// the old coordinator's fence. START is idempotent on the composite key — a retry after a restart or
// a lost reply returns the STORED row, never a second one — and "at most one switch per pool" is
// enforced per role at start, with `source` deliberately exempt (a superseded fence may coexist; the
// newest active row is the effective fence a reader resolves to).
//
// WHAT IT DELIBERATELY DOES NOT DO. No election, no quorum, no signing and no clock of its own: the
// caller's `at` is what a row records. Transition legality is the planner's OWN table
// (lib/coordinator-switch.js `canAdvance`), REQUIRED here rather than copied, so this store and the
// future reconciler can never disagree about which phase change is legal.
//
// INJECTION, NOT A SECOND OWNER. The factory takes the pieces the host store already owns — the db
// `handle()`, its `storeError(code, message, status, extra)` error factory, its `flushWal()` and its
// two scalar readers (`toInt`, `parseIds`) — so the row view, the error shape and the WAL flush are
// the host store's, not a near-copy of them.

const { canAdvance } = require('../coordinator-switch');

// The switch row's three closed sets. They mirror the DDL's CHECK constraints (lib/migrations/
// hub-role.js) and lib/coordinator-switch.js's KINDS/PHASES — a caller that names a fourth value is
// refused by validation instead of reaching SQLite's CHECK.
const SWITCH_ROLES = Object.freeze(['orchestrator', 'target', 'source']);
const SWITCH_KINDS = Object.freeze(['switch', 'takeover', 'initial', 'backup']);
const SWITCH_PHASES = Object.freeze(['preparing', 'copying', 'ready', 'fenced', 'done', 'cancelled']);
// A row is ACTIVE until it is 'done' or 'cancelled'; only these two are terminal.
const SWITCH_TERMINAL_PHASES = Object.freeze(['done', 'cancelled']);
// The switch id / instance ids are the same shape as a responsibility assignee (1..200 chars here,
// no whitespace): an id is an opaque identity, never trimmed into a different one.
const SWITCH_ID_MAX = 200;
const SWITCH_ID_RE = /^\S{1,200}$/;
// The default phase a start lands in, per role and kind.
const SWITCH_START_PHASES = Object.freeze({
  orchestrator: 'preparing', // ... or 'copying' when kind === 'backup'
  target: 'preparing',
  source: 'fenced',
});
// The details payload is a small progress/status blob, not a data channel: 64 KiB serialised.
const SWITCH_DETAILS_MAX_BYTES = 64 * 1024;

/**
 * Build the three switch ops over a host store's connection.
 *
 * deps.handle      returns the CURRENT core db handle (the host store's own)
 * deps.storeError  the host store's storeError(code, message, status, extra)
 * deps.flushWal    the host store's WAL flush, called AFTER a committed write
 * deps.toInt       (value, fallback) — the host store's one integer coercion
 * deps.parseIds    (json, limit) — the host store's one JSON id-list reader
 */
function createSwitchOps({
  handle,
  storeError,
  flushWal = () => {},
  toInt = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback),
  parseIds = (json, limit = 2) => {
    try {
      const parsed = JSON.parse(String(json || '[]'));
      if (!Array.isArray(parsed)) return [];
      return parsed.map((id) => String(id)).filter(Boolean).slice(0, limit);
    } catch {
      return []; // expected: a corrupt column reads as "no prior ids", never as a guessed list
    }
  },
} = {}) {
  if (typeof handle !== 'function') throw new TypeError('handle is required');
  if (typeof storeError !== 'function') throw new TypeError('storeError is required');

  // --- validation -------------------------------------------------------------------------------
  //
  // Validation is on the ORIGINAL value — an id is never trimmed into a different identity — and the
  // three closed sets are refused here so a typo never reaches SQLite's CHECK constraint.

  function switchInvalidError(message, field) {
    return storeError('switch_invalid', message, 400, field ? { field } : {});
  }

  function requireSwitchId(value, field) {
    if (typeof value !== 'string' || !SWITCH_ID_RE.test(value)) {
      throw switchInvalidError(
        `${field} must be a non-empty string of at most ${SWITCH_ID_MAX} chars with no whitespace`,
        field,
      );
    }
    return value;
  }

  function requireSwitchEnum(value, set, field) {
    if (typeof value !== 'string' || !set.includes(value)) {
      throw switchInvalidError(`${field} must be one of ${set.join(', ')}`, field);
    }
    return value;
  }

  function requireSafeIntAtLeast(value, field, min) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
      throw switchInvalidError(`${field} must be a safe integer >= ${min}`, field);
    }
    return value;
  }

  // `details` is an OPTIONAL small object. A non-object payload is ignored (never merged as a string or
  // an array), and the SERIALISED size of what is stored is what the 64 KiB cap bounds.
  function normalizeDetails(value) {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) return {}; // expected: a non-object payload carries no fields
    return value;
  }

  function requireDetailsSize(json) {
    if (Buffer.byteLength(json, 'utf8') > SWITCH_DETAILS_MAX_BYTES) {
      throw switchInvalidError(`details exceeds ${SWITCH_DETAILS_MAX_BYTES} bytes`, 'details');
    }
    return json;
  }

  function parseDetailsJson(json) {
    try {
      const parsed = JSON.parse(String(json || '{}'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {}; // expected: a corrupt details column reads as "no details"
    }
  }

  function sameIdList(a, b) {
    return a.length === b.length && a.every((id, index) => id === b[index]);
  }

  // --- the row view and the one-row readers ------------------------------------------------------

  /**
   * The switch view: exactly the row's fields, `priorIds` as an array and `details` as an
   * object. `oldPrimaryId` is `null` for an `initial` op (the DDL leaves the column nullable) and
   * `finalRevision` is `null` for an orchestrator row — both are honest nulls, never '' or 0.
   */
  function switchRowToView(row) {
    if (!row) return null;
    return {
      switchId: String(row.switch_id),
      role: String(row.role),
      kind: String(row.kind),
      poolId: String(row.pool_id),
      orchestratorId: String(row.orchestrator_id || ''),
      oldPrimaryId: row.old_primary_id === null || row.old_primary_id === undefined ? null : String(row.old_primary_id),
      targetId: String(row.target_id || ''),
      priorIds: parseIds(row.prior_ids_json, 2),
      baseRevision: toInt(row.base_revision, 0),
      finalRevision: row.final_revision === null || row.final_revision === undefined ? null : toInt(row.final_revision, 0),
      phase: String(row.phase),
      reason: String(row.reason || ''),
      details: parseDetailsJson(row.details_json),
      createdAt: toInt(row.created_at, 0),
      updatedAt: toInt(row.updated_at, 0),
    };
  }

  // ONE switch row by its composite key — the caller names the whole key, so this cannot enumerate
  // another machine's roles or another switch's rows.
  function readSwitchRow(db, switchId, role) {
    return switchRowToView(db.prepare(
      'SELECT * FROM coordinator_switch WHERE switch_id = ? AND role = ?',
    ).get(String(switchId), String(role)));
  }

  /**
   * The ACTIVE row for one role: the newest non-terminal row, which is what makes "at
   * most one switch per pool" enforceable at start. For `source` the caller never consults this — a
   * superseded fence may legitimately coexist with a new one, and the newest active row is simply the
   * effective fence a reader resolves to.
   */
  function readActiveSwitchRow(db, role) {
    return switchRowToView(db.prepare(
      `SELECT * FROM coordinator_switch WHERE role = ? AND phase NOT IN ('done','cancelled')
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(String(role)));
  }

  // --- ops --------------------------------------------------------------------------------------

  /**
   * Start ONE switch row, as ONE IMMEDIATE transaction.
   *
   * Idempotency is keyed on (switch_id, role) with the IDENTICAL identity: a retry of a start this
   * machine already recorded — after a restart, or after a lost reply — returns the STORED row with
   * `replayed: true` and writes nothing; the same switch id with a different identity is
   * `switch_identity_conflict` (409), never a silent overwrite of a running operation.
   *
   * "At most one switch per pool" is enforced HERE for the two roles that own a machine's
   * participation: a second, DIFFERENT switch id in role `orchestrator` or `target` whose row is still
   * active is `switch_in_progress` (409) carrying the incumbent's id and orchestrator so the caller can
   * name it. `source` rows are exempt on purpose: a machine may hold a superseded fence beside the new
   * one, and the newest active row is the effective fence a reader resolves to.
   */
  function switchStart(args = {}) {
    const db = handle();
    const switchId = requireSwitchId(args.switchId, 'switchId');
    const role = requireSwitchEnum(args.role, SWITCH_ROLES, 'role');
    const kind = requireSwitchEnum(args.kind, SWITCH_KINDS, 'kind');
    const poolId = requireSwitchId(args.poolId, 'poolId');
    const orchestratorId = requireSwitchId(args.orchestratorId, 'orchestratorId');
    const targetId = requireSwitchId(args.targetId, 'targetId');
    // `initial` has no old primary; the column is nullable for exactly that case.
    const oldPrimaryId = args.oldPrimaryId === undefined || args.oldPrimaryId === null
      ? null
      : requireSwitchId(args.oldPrimaryId, 'oldPrimaryId');
    let prior = [];
    if (args.priorIds !== undefined && args.priorIds !== null) {
      if (!Array.isArray(args.priorIds) || args.priorIds.length > 2) {
        throw switchInvalidError('priorIds must be an array of at most 2 ids', 'priorIds');
      }
      prior = args.priorIds.map((id, index) => requireSwitchId(id, `priorIds[${index}]`));
    }
    const baseRevision = requireSafeIntAtLeast(args.baseRevision, 'baseRevision', 0);
    const finalRevision = args.finalRevision === undefined || args.finalRevision === null
      ? null
      : requireSafeIntAtLeast(args.finalRevision, 'finalRevision', 1);
    // The default phase a start lands in: an orchestrator prepares (a BACKUP op starts copying, since
    // its first step is the copy), a target claims while preparing, a source row IS a fence.
    const defaultPhase = role === 'orchestrator' && kind === 'backup' ? 'copying' : SWITCH_START_PHASES[role];
    const phase = args.phase === undefined || args.phase === null
      ? defaultPhase
      : requireSwitchEnum(args.phase, SWITCH_PHASES, 'phase');
    const reason = args.reason === undefined || args.reason === null ? '' : String(args.reason);
    const detailsJson = requireDetailsSize(JSON.stringify(normalizeDetails(args.details)));
    const at = toInt(args.at, Date.now());

    const txn = db.transaction(() => {
      const existing = readSwitchRow(db, switchId, role);
      if (existing) {
        const identical = existing.kind === kind
          && existing.poolId === poolId
          && existing.oldPrimaryId === oldPrimaryId
          && existing.targetId === targetId
          && sameIdList(existing.priorIds, prior)
          && existing.baseRevision === baseRevision
          && existing.finalRevision === finalRevision;
        if (identical) return { row: existing, replayed: true };
        throw storeError('switch_identity_conflict', `switch ${switchId} role ${role} was already started with a different identity`, 409, {
          switchId, role,
        });
      }
      if (role !== 'source') {
        const active = readActiveSwitchRow(db, role);
        if (active && active.switchId !== switchId) {
          throw storeError('switch_in_progress', `switch ${active.switchId} is already active in role ${role}`, 409, {
            switchId: active.switchId,
            orchestratorInstanceId: active.orchestratorId,
          });
        }
      }
      db.prepare(`INSERT INTO coordinator_switch
          (switch_id, role, kind, pool_id, orchestrator_id, old_primary_id, target_id, prior_ids_json,
           base_revision, final_revision, phase, reason, details_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        switchId, role, kind, poolId, orchestratorId, oldPrimaryId, targetId, JSON.stringify(prior),
        baseRevision, finalRevision, phase, reason, detailsJson, at, at,
      );
      return { row: readSwitchRow(db, switchId, role), replayed: false };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  /**
   * Move ONE switch row's phase, CAS-checked on `fromPhase` and legality-checked on the planner's table.
   *
   * The stored phase must equal `fromPhase` (`switch_phase_conflict` 409 with the phase actually
   * stored), and the change must be legal for the row's KIND — for an orchestrator row that is the
   * planner's own `canAdvance`, while a target claim or a source fence may only be CLOSED
   * (`done`) or abandoned (`cancelled`); anything else is `switch_transition_invalid` (409).
   *
   * `details` is shallow-MERGED into the stored blob (progress samples, per-member apply status, the
   * last error), bounded at 64 KiB serialised. A same-phase call is legal and merges details only —
   * that is how a reconciler records a progress sample without inventing a transition.
   */
  function switchAdvance(args = {}) {
    const db = handle();
    const switchId = String(args.switchId || '');
    const role = String(args.role || '');
    const fromPhase = String(args.fromPhase || '');
    const toPhase = String(args.toPhase || '');
    const details = normalizeDetails(args.details);
    const at = toInt(args.at, Date.now());

    const txn = db.transaction(() => {
      const existing = readSwitchRow(db, switchId, role);
      if (!existing) throw storeError('switch_not_found', `no ${role} row for switch ${switchId}`, 404, { switchId, role });
      if (existing.phase !== fromPhase) {
        throw storeError('switch_phase_conflict', `switch ${switchId} role ${role} is in phase ${existing.phase}, expected ${fromPhase}`, 409, {
          switchId, role, phase: existing.phase,
        });
      }
      if (fromPhase !== toPhase) {
        const legal = role === 'orchestrator'
          ? canAdvance({ kind: existing.kind, phase: fromPhase }, toPhase)
          : (toPhase === 'done' || toPhase === 'cancelled');
        if (!legal) {
          throw storeError('switch_transition_invalid', `${role} row ${switchId} may not go ${fromPhase} -> ${toPhase}`, 409, {
            switchId, role, from: fromPhase, to: toPhase,
          });
        }
      }
      const detailsJson = requireDetailsSize(JSON.stringify({ ...existing.details, ...details }));
      db.prepare('UPDATE coordinator_switch SET phase = ?, details_json = ?, updated_at = ? WHERE switch_id = ? AND role = ?')
        .run(toPhase, detailsJson, at, switchId, role);
      return { row: readSwitchRow(db, switchId, role) };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  /**
   * Read the switch rows, filtered by any of `switchId` / `role` / `active`, newest first. `active:
   * true` is the "not done and not cancelled" predicate — the same one the index
   * `coordinator_switch_active` serves. A read is a read: it never creates a row and never refuses.
   */
  function switchRead(args = {}) {
    const db = handle();
    const clauses = [];
    const params = [];
    if (args.switchId !== undefined && args.switchId !== null && args.switchId !== '') {
      clauses.push('switch_id = ?');
      params.push(String(args.switchId));
    }
    if (args.role !== undefined && args.role !== null && args.role !== '') {
      clauses.push('role = ?');
      params.push(String(args.role));
    }
    if (args.active === true) clauses.push("phase NOT IN ('done','cancelled')");
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM coordinator_switch${where} ORDER BY created_at DESC, rowid DESC`).all(...params);
    return { rows: rows.map(switchRowToView) };
  }

  /**
   * The monotonic assignment write CLOSES the switch rows it satisfies. A
   * target claim or a source fence is over once the machine applies the assignment the switch was
   * moving to, so a write at revision `heldRevision` marks every non-terminal target/source row whose
   * `final_revision` is at or below it 'done' — in the SAME transaction, so the assignment and its
   * closing effect can never be observed apart. Rows with a HIGHER final_revision (a later switch on the
   * same machine) stay active.
   *
   * Called by the HOST store's `populationSet`, which is why it is exported here.
   */
  function closeSwitchRows(db, heldRevision, at) {
    return db.prepare(`UPDATE coordinator_switch SET phase = 'done', updated_at = ?
        WHERE role IN ('target','source') AND phase NOT IN ('done','cancelled')
          AND final_revision IS NOT NULL AND final_revision <= ?`).run(at, heldRevision).changes;
  }

  return {
    switchStart,
    switchAdvance,
    switchRead,
    closeSwitchRows,
    SWITCH_ROLES,
    SWITCH_KINDS,
    SWITCH_PHASES,
  };
}

module.exports = {
  createSwitchOps,
  SWITCH_ROLES,
  SWITCH_KINDS,
  SWITCH_PHASES,
  SWITCH_TERMINAL_PHASES,
};

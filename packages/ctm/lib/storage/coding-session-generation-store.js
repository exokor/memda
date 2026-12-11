'use strict';

/*
 * Durable coding-session launch generations.
 *
 * Why this exists: CTM's "process generation" used to be an ordinary in-memory
 * coordinator counter. A CTM restart resets it, so a SURVIVING provider process
 * (whose CTM_MODEL_PROCESS_GENERATION is a small counter value) was numerically
 * lower than a historical model-state value written from a timestamp-scale
 * generation, and coding-session-model-store's numerical stale rejection dropped
 * the live owner's observation — the UI then kept showing the wrong model for a
 * live session. Storage must allocate monotonically
 * ACROSS lifetimes; the counter can never be recomputed from a process-local value.
 *
 * Table (STRICT, deliberately NO foreign key — an id is reserved BEFORE its
 * ctm_sessions row exists, and the reservation must survive a failed spawn):
 *
 *   generation                 highest floor this database has ever seen.
 *   retired_through_generation adoption fence; owners at/below it are retired.
 *   last_reserved_generation   the latest ACTUAL reservation (0 = none). A seeded
 *                              floor is NOT an authorization: only reserve() writes
 *                              this, so a migration seed can never mint authority
 *                              for an owner that no launch ever allocates.
 *
 * Restrictions: no Date.now(), no environment/wall-clock
 * generation, no provider inference, no primary I/O, and no transaction may span an
 * await — every read/allocate/upsert here is one synchronous IMMEDIATE transaction on
 * the caller's core handle (better-sqlite3), which is what makes the allocation
 * atomic against a concurrent co-process writer.
 */

const LAUNCH_GENERATION_TABLE = 'coding_session_launch_generations';

// Every persisted generation source in the core domain. reserve() reads the max of
// the persisted counter AND these rows, so a floor written by a path that never
// reserved (migration seed, token/route/transition owner, subagent launch owner) is
// still respected as a lower bound.
const GENERATION_FLOOR_SOURCES = Object.freeze([
  Object.freeze(['coding_session_model_state', 'process_generation']),
  Object.freeze(['session_lead_route', 'process_generation']),
  Object.freeze(['session_lead_token', 'process_generation']),
  Object.freeze(['session_lead_token_staging', 'process_generation']),
  Object.freeze(['session_subagent_pick_launch', 'process_generation']),
  Object.freeze(['coding_model_transitions', 'source_generation']),
  Object.freeze(['coding_model_transitions', 'target_generation']),
]);

// Typed failure contract: a bad id/minimum/overflow is INVALID; a missing
// table or any other DB failure is UNAVAILABLE. Callers must never fall back to a
// timestamp or to process-local state — a failed reservation blocks the launch.
const INVALID_GENERATION_CODE = 'coding_model_generation_invalid';
const UNAVAILABLE_GENERATION_CODE = 'coding_model_generation_unavailable';

function generationError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function invalidGeneration(message) {
  return generationError(INVALID_GENERATION_CODE, message);
}

function unavailableGeneration(message, cause) {
  return generationError(UNAVAILABLE_GENERATION_CODE, message, cause);
}

function isGenerationError(error) {
  const code = error && error.code;
  return code === INVALID_GENERATION_CODE || code === UNAVAILABLE_GENERATION_CODE;
}

function tableExistsOn(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}

function columnExists(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

// Fail closed on anything that is not an exact non-negative safe integer. A NULL/absent
// value means "no floor from this source" (the nullable token/route/transition columns),
// which is not a malformed value. Everything else (negative, fractional, unsafe, NaN,
// non-numeric text) is rejected rather than silently reset to 0: resetting a floor is
// exactly how a retired owner would become admissible again.
function assertSafeGenerationValue(value, label) {
  if (value == null) return 0;
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    throw invalidGeneration(`malformed generation floor (${label})`);
  }
  if (typeof value === 'bigint') {
    if (value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
    throw invalidGeneration(`malformed generation floor (${label})`);
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw invalidGeneration(`malformed generation floor (${label})`);
}

function normalizeSessionId(value) {
  if (typeof value !== 'string') throw invalidGeneration('ctmSessionId must be a string');
  const id = value.trim();
  if (!id) throw invalidGeneration('ctmSessionId must not be empty');
  if (Buffer.byteLength(id, 'utf8') > 256) throw invalidGeneration('ctmSessionId exceeds 256 bytes');
  return id;
}

function normalizeMinimum(value) {
  const minimum = value === undefined ? 0 : value;
  if (!Number.isSafeInteger(minimum) || minimum < 0) throw invalidGeneration('minimumGeneration must be a non-negative safe integer');
  return minimum;
}

/** Read one session's launch-generation row, or null when the table/row is absent. */
function readLaunchGenerationRow(db, tableExists, ctmSessionId) {
  const exists = typeof tableExists === 'function' ? tableExists : tableExistsOn;
  if (!db || !ctmSessionId || !exists(db, LAUNCH_GENERATION_TABLE)) return null;
  const row = db.prepare(`
    SELECT generation, retired_through_generation, last_reserved_generation
    FROM ${LAUNCH_GENERATION_TABLE} WHERE ctm_session_id = ?
  `).get(ctmSessionId);
  if (!row) return null;
  const generation = assertSafeGenerationValue(row.generation, `${LAUNCH_GENERATION_TABLE}.generation`);
  const retiredThroughGeneration = assertSafeGenerationValue(row.retired_through_generation, `${LAUNCH_GENERATION_TABLE}.retired_through_generation`);
  const lastReservedGeneration = assertSafeGenerationValue(row.last_reserved_generation, `${LAUNCH_GENERATION_TABLE}.last_reserved_generation`);
  // Relational invariants, not just per-column ones: a watermark or reservation above the
  // row's own counter is malformed (e.g. retired 99 on a floor of 10). Reading it as a floor
  // would hand out 11 for a row whose fence is 99 — a generation that can never bind — so it
  // fails closed with the typed invalid error instead. No caller may mutate past this point.
  if (retiredThroughGeneration > generation || lastReservedGeneration > generation) {
    throw invalidGeneration(`malformed ${LAUNCH_GENERATION_TABLE} row (watermark/reservation above the counter)`);
  }
  return { generation, retiredThroughGeneration, lastReservedGeneration };
}

/** Max persisted generation across every known source for one session (missing tables/columns skipped). */
function maxKnownGenerationFloor(db, tableExists, ctmSessionId) {
  const exists = typeof tableExists === 'function' ? tableExists : tableExistsOn;
  let floor = 0;
  for (const [table, column] of GENERATION_FLOOR_SOURCES) {
    if (!exists(db, table)) continue;
    if (!columnExists(db, table, column)) continue;
    const row = db.prepare(`SELECT MAX(${column}) AS value FROM ${table} WHERE ctm_session_id = ?`).get(ctmSessionId);
    const value = assertSafeGenerationValue(row ? row.value : null, `${table}.${column}`);
    if (value > floor) floor = value;
  }
  return floor;
}

function writeLaunchGenerationRow(db, ctmSessionId, generation, retiredThroughGeneration, lastReservedGeneration) {
  db.prepare(`
    INSERT INTO ${LAUNCH_GENERATION_TABLE}
      (ctm_session_id, generation, retired_through_generation, last_reserved_generation)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ctm_session_id) DO UPDATE SET generation = excluded.generation,
      retired_through_generation = excluded.retired_through_generation,
      last_reserved_generation = excluded.last_reserved_generation
  `).run(ctmSessionId, generation, retiredThroughGeneration, lastReservedGeneration);
}

/*
 * Adoption bookkeeping (the adoptCodingSessionModelOwner half — the model-state
 * write itself lives in coding-session-model-store.js, in the SAME transaction).
 *
 * retain all known floors, advance the fence only through the replaced model-state
 * generation (or the previous watermark), and NEVER touch last_reserved_generation.
 * Advancing the counter to the replaced high value is what keeps monotonicity; advancing
 * the fence only to the REPLACED generation (not to the counter) is what keeps a newer
 * pending launch reservation admissible, and not touching last_reserved is what keeps
 * "seeded floor" and "authorized reservation" distinguishable.
 */
function applyGenerationAdoption(db, tableExists, ctmSessionId, replacedGeneration) {
  const exists = typeof tableExists === 'function' ? tableExists : tableExistsOn;
  const replaced = assertSafeGenerationValue(replacedGeneration, 'replaced model-state generation');
  const existing = readLaunchGenerationRow(db, exists, ctmSessionId);
  const nextGeneration = Math.max(existing ? existing.generation : 0, maxKnownGenerationFloor(db, exists, ctmSessionId), replaced);
  const nextRetired = Math.max(existing ? existing.retiredThroughGeneration : 0, replaced);
  assertSafeGenerationValue(nextGeneration, 'adopted generation counter');
  assertSafeGenerationValue(nextRetired, 'adopted retired watermark');
  writeLaunchGenerationRow(db, ctmSessionId, nextGeneration, nextRetired, existing ? existing.lastReservedGeneration : 0);
  return {
    generation: nextGeneration,
    retiredThroughGeneration: nextRetired,
    lastReservedGeneration: existing ? existing.lastReservedGeneration : 0,
  };
}

function createCodingSessionGenerationStore({ getCoreDb, tableExists } = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');
  const exists = typeof tableExists === 'function' ? tableExists : tableExistsOn;
  const coreDb = () => {
    let db;
    try {
      db = getCoreDb();
    } catch (error) {
      throw unavailableGeneration(`coding-session generation store unavailable (${LAUNCH_GENERATION_TABLE})`, error);
    }
    if (!db) throw unavailableGeneration(`coding-session generation store unavailable (${LAUNCH_GENERATION_TABLE})`);
    return db;
  };
  // One allocation per new provider lifetime. Atomic IMMEDIATE transaction: the
  // read-modify-write must take the write lock up front (a deferred txn would acquire it
  // after the reads and let a co-process writer interleave two identical generations).
  function reserve(ctmSessionId, minimumGeneration = 0) {
    const id = normalizeSessionId(ctmSessionId);
    const minimum = normalizeMinimum(minimumGeneration);
    try {
      const db = coreDb();
      // The existence probe is INSIDE the typed mapping: a probe that throws (closed handle,
      // unreadable schema, injected failure) must surface as coding_model_generation_unavailable
      // too, exactly like a missing table — never as a bare driver error the caller might treat
      // as "no floor" and proceed past.
      if (!exists(db, LAUNCH_GENERATION_TABLE)) throw unavailableGeneration(`missing ${LAUNCH_GENERATION_TABLE} table`);
      return db.transaction(() => {
        const current = readLaunchGenerationRow(db, exists, id);
        const floor = Math.max(current ? current.generation : 0, maxKnownGenerationFloor(db, exists, id), minimum);
        assertSafeGenerationValue(floor, 'reservation floor');
        const generation = floor + 1;
        if (!Number.isSafeInteger(generation)) throw invalidGeneration('generation overflow');
        writeLaunchGenerationRow(db, id, generation, current ? current.retiredThroughGeneration : 0, generation);
        return { generation };
      }).immediate();
    } catch (error) {
      if (isGenerationError(error)) throw error;
      throw unavailableGeneration('coding-session generation reservation failed', error);
    }
  }
  // Read-only introspection (tests/diagnostics). Never allocates.
  function read(ctmSessionId) {
    return readLaunchGenerationRow(coreDb(), exists, normalizeSessionId(ctmSessionId));
  }
  // Read-only floor for one session (the max a reservation would start from).
  function floorFor(ctmSessionId) {
    const id = normalizeSessionId(ctmSessionId);
    const db = coreDb();
    const current = readLaunchGenerationRow(db, exists, id);
    return Math.max(current ? current.generation : 0, maxKnownGenerationFloor(db, exists, id));
  }
  return { reserve, read, floorFor };
}

module.exports = {
  createCodingSessionGenerationStore,
  readLaunchGenerationRow,
  maxKnownGenerationFloor,
  applyGenerationAdoption,
  assertSafeGenerationValue,
  LAUNCH_GENERATION_TABLE,
  GENERATION_FLOOR_SOURCES,
  INVALID_GENERATION_CODE,
  UNAVAILABLE_GENERATION_CODE,
};

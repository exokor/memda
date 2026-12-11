'use strict';

// The hub-role store's writer. Lives in lib/storage/ (an approved owner-execution zone) because
// every statement runs INSIDE the DB-owner worker: db.js binds `mutate` as the single
// DB_OWNER_MUTATION_ACTIONS entry `hubRoleStoreMutate`, so the serving process (lib/api/hub-role.js
// through lib/hub-role.js) calls `dbModule.hubRoleStoreMutate(op, args)` and never holds a write
// handle — the exact shape lib/storage/program-store.js already uses.
//
// ONE ACTION, TWENTY OPS. The closed switch below is the ENTIRE vocabulary of this store; a caller
// cannot smuggle SQL or a table name through it. The tables are ensure-only
// (lib/migrations/hub-role.js, no ladder step), created the first time a role read or write touches a
// handle.
//
// MUTATIONS ARE IMMEDIATE TRANSACTIONS. `commit`, `advance`, `responsibilitySet` and the
// `switchStart` / `switchAdvance` / `responsibilityMove` each run inside one
// `db.transaction(...).immediate()` — the whole read-compare-write is a single writer step, so two
// concurrent writers cannot both win the same expected revision.
//
// `populationRead` / `populationSet` are the owner-pinned POPULATION
// ASSIGNMENT — a singleton, constant-size configuration read by the later runtime instead of every
// hub polling the whole roster. It is deliberately part of THIS action (no new db.js action) and its
// validation is the shared pure contract (lib/population-contract.js); this store never requires the
// mutable cache facade (lib/population-configuration.js), so there is no cycle and the store stays
// usable on its own.
// ABSENT is not CORRUPT: a singleton with no row is the legitimate
// unconfigured state and reads `{population: null}`, while a row that exists but cannot be read into a
// valid view is the coded `population_invalid` (409) — never the same `null`, which would license the
// legacy path on a broken stored configuration.
//
// `originRead` / `originBind` are the durable ORIGIN IDENTITY binding — the
// fixed (pool, domain, source CTM instance) -> ONE origin root the own-origin upload reads instead of
// guessing one. Both sides are validated on their ORIGINAL values (nothing is trimmed or truncated
// into a different identity) and the write is ONE `immediate()` transaction, so the exact same pair is
// an idempotent retry while either half changing is a coded 409 — never an overwrite, never a silent
// migration of another box's data, and never a delete (a binding is a durable identity fact, so no
// configuration change above this store removes one).
//
// THE TWO ORIGIN NAMESPACES. The origin rule is DOMAIN-SCOPED.
// `brain` keeps the OPAQUE native Memda home id (unpadded, internal spaces legal) — a different
// identity from the source, and never forced to equal it. `conversation` is CTM-namespace data whose
// origin IS its source CTM machine id: it must be a strict CTM id AND equal the source, refused before
// any write when it is not, and a PERSISTED row that violates that invariant is refused by the read
// under the same named conflict (never trusted, never rewritten, never deleted).

const { ensureHubRoleSchema } = require('../migrations/hub-role');
const { ensurePopulationAuthorityIdsSchema } = require('../migrations/v98-population-authority-ids');
const { validateAssignment, assignmentDigest, storedCoordinatorIds } = require('../population-contract');
// The three switch ops live in their own module (the lead review
// split them out so this factory stays inside its frozen function-size budget). They are merged into
// the ONE OPS map below, so the closed vocabulary of the owner action `hubRoleStoreMutate` is
// unchanged — and the transition legality inside them is still the planner's own table.
const { createSwitchOps, SWITCH_ROLES, SWITCH_KINDS, SWITCH_PHASES } = require('./coordinator-switch-store');
// The LAST backstop that stops a malformed successor (a base64 member key, from the empty-keyid sender
// bug) reaching `machine_id_aliases.successor_id`. The SAME rule as lib/instance-id-shape.js
// `looksLikeMemberKey` (keep the two in step), inlined rather than
// required so this db-reachable store gains no import edge (test-reach ratchet).
function _successorLooksLikeMemberKey(id) {
  const text = String(id == null ? '' : id).trim();
  const prefix = 'MCowBQYDK2VwAyEA'; // the Ed25519 SPKI DER prefix, base64
  return text.startsWith(prefix) || text.replace(/-/g, '+').replace(/_/g, '/').startsWith(prefix) || /[+/=]/.test(text);
}

const HUB_ROLE_OPS = Object.freeze([
  'read',
  'preflight',
  'commit',
  'operation',
  'advance',
  'responsibilityRead',
  'responsibilitySet',
  'responsibilityMove',
  'populationRead',
  'populationSet',
  'originRead',
  'originBind',
  'switchStart',
  'switchAdvance',
  'switchRead',
  // The durable machine-id alias, its bounded read, the lineage self-read the heal uses and
  // the current-owner re-key.
  'aliasRecord',
  'aliasList',
  'aliasDrop',
  'lineageSelfPrior',
  'successorRekey',
]);

// The CLOSED domain set of an origin binding. A typo is a refusal, never a second namespace.
const BINDING_DOMAINS = Object.freeze(['brain', 'conversation']);
const BINDING_ID_MAX = 160;
// pool_id / source_instance_id: non-empty, at most 160 chars, NO whitespace anywhere.
const BINDING_ID_NO_WHITESPACE_RE = /^\S{1,160}$/;

// The two independent fleet responsibilities. The set is closed on purpose.
const RESPONSIBILITY_NAMES = Object.freeze(['memory-home', 'fleet-updates']);

// The switch constants and helpers now live in ./coordinator-switch-store.js (the lead-review
// split). Only the memory home is sticky: its holder may not be replaced by a plain edit.
const STICKY_RESPONSIBILITIES = Object.freeze(['memory-home']);
const HISTORY_MODES = Object.freeze(['existing', 'on-demand', 'offline']);
// The operation lifecycle. `promoting`/`draining` are the only states a COMMIT may create — a
// saved configuration is never advertised as ready, and no runtime reconciler exists here yet (the
// transitions are driven elsewhere).
const OPERATION_STATES = Object.freeze(['promoting', 'ready', 'degraded', 'draining', 'box', 'failed']);
const ADVANCE_TRANSITIONS = Object.freeze({
  promoting: Object.freeze(['ready', 'degraded', 'failed']),
  degraded: Object.freeze(['ready', 'failed']),
  draining: Object.freeze(['box', 'failed']),
  ready: Object.freeze([]),
  box: Object.freeze([]),
  failed: Object.freeze([]),
});

function storeError(code, message, status, extra = {}) {
  const error = new Error(message);
  error.name = 'HubRoleStoreError';
  error.code = code;
  error.status = status;
  Object.assign(error, extra);
  return error;
}

function toInt(value, fallback = 0) {
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
}

function parseIds(json, limit = 2) {
  try {
    const parsed = JSON.parse(String(json || '[]'));
    if (!Array.isArray(parsed)) return [];
    return parsed.map((id) => String(id)).filter(Boolean).slice(0, limit);
  } catch {
    return []; // expected: a corrupt column reads as "no assignment", never as a guessed one
  }
}

// --- The durable machine-id alias and the successor RE-KEY -------------------------------
//
// THESE ARE NOT A TRANSFER. A machine that RE-MINTED its instance id (a data-dir move changed the host
// fingerprint) is the SAME machine under a new id, and the fact is PROVEN before either op runs (the
// alias row carries the proof kind). A current-owner pointer that still names the dead id must follow
// it, so the columns below are re-keyed in place — no rehome, no Memda call, no data movement, no
// revision ceremony the owner would have to authorise. The plain responsibilitySet / populationSet
// paths (stickiness, CAS, monotonic revisions) are untouched: this is a SEPARATE closed op with its own
// narrower contract.

// The four proofs a successor can carry. A CLOSED set, mirroring the machine_id_aliases CHECK.
const ALIAS_PROOFS = Object.freeze(['probe', 'receive', 'self', 'owner']);
// Bounded walk for the lineage self-heal read (a cycle cannot spin, and depth is not caller-unbounded).
const LINEAGE_MAX_DEPTH = 32;

// machine_id_aliases rows name CTM instance ids, so they use the same strict shape every sibling op uses.
function requireMachineId(value, field) {
  if (typeof value !== 'string' || !BINDING_ID_NO_WHITESPACE_RE.test(value)) {
    throw storeError('alias_invalid', `${field} must be a non-empty string of at most ${BINDING_ID_MAX} chars with no whitespace`, 400, { field });
  }
  return value;
}

function aliasRowToView(row) {
  if (!row) return null;
  return {
    priorId: String(row.prior_id),
    successorId: String(row.successor_id),
    proof: String(row.proof),
    provenAt: toInt(row.proven_at, 0),
  };
}

/**
 * Rewrite one `coordinator_ids_json` column value: replace every element equal to `priorId` with
 * `successorId` and DEDUPLICATE while keeping order (so `[A,X] -> [B,X]`, and `[A,B]` under A->B
 * collapses to `[B]`). PURE. A corrupt/non-array column is reported UNCHANGED — a repair is an explicit
 * act, never a guessed rewrite here.
 */
function rekeyIdsJson(raw, priorId, successorId) {
  let ids;
  try {
    ids = JSON.parse(String(raw || '[]'));
  } catch {
    return { changed: false, json: null }; // expected: a corrupt ids column is left for the explicit repair path
  }
  if (!Array.isArray(ids)) return { changed: false, json: null };
  const out = [];
  let changed = false;
  for (const value of ids) {
    const id = String(value);
    const next = id === priorId ? successorId : id;
    if (next !== id) changed = true;
    if (!out.includes(next)) out.push(next);
  }
  if (out.length !== ids.length) changed = true;
  return changed ? { changed: true, json: JSON.stringify(out) } : { changed: false, json: null };
}

/**
 * The ONE coordinator-list re-key, for a singleton table with `(id, coordinator_ids_json, revision,
 * updated_at)`. `table` is a CLOSED internal constant (never caller input). Returns whether the array
 * changed; the row's local revision is bumped ONLY then, so an id list that does not name the prior id
 * is left byte-for-byte (and its revision is not churned). The assignment's own `authority_revision` is
 * deliberately NOT touched: a re-key is the same owner intent under a new machine id, not a new
 * assignment.
 */
function rekeyCoordinatorIds(db, table, priorId, successorId, at) {
  const row = db.prepare(`SELECT coordinator_ids_json AS json, revision AS revision FROM ${table} WHERE id = 1`).get();
  if (!row) return false;
  const next = rekeyIdsJson(row.json, priorId, successorId);
  if (!next.changed) return false;
  db.prepare(`UPDATE ${table} SET coordinator_ids_json = ?, revision = ?, updated_at = ? WHERE id = 1`)
    .run(next.json, toInt(row.revision, 0) + 1, at);
  return true;
}

// The EXACT set of instance-id-namespace current-owner pointer columns `successorRekey` rewrites.
// Exported so the manifest gate can prove the store's reach over that namespace equals the manifest's
// `live-peer-owner` classification — no silent drift between "what the manifest says follows a proven
// successor" and "what the op touches" (tests-integration/instance-id-ownership-manifest.test.js).
// The program-owned machine pointers below ride the SAME transaction but live OUTSIDE this namespace
// (see PROGRAM_MACHINE_POINTER_COLUMNS), so they are deliberately not listed here.
const LIVE_PEER_OWNER_COLUMNS = Object.freeze([
  Object.freeze(['machine_responsibilities', 'assignee_instance_id']),
  Object.freeze(['population_assignment', 'coordinator_ids_json']),
  Object.freeze(['hub_role', 'coordinator_ids_json']),
]);

// The PROGRAM-owned machine pointers `successorRekey` ALSO rewrites, in the SAME transaction — a lane a
// re-minted box owns must not be left naming the dead id, or it reads as a remote lane and is
// never resumed.
//
// WHY THESE ARE NOT IN `LIVE_PEER_OWNER_COLUMNS`. That exported set is exactly the schema census's
// `live-peer-owner` classification, and the census enumerates only `%instance_id%` / `%_ids_json%`
// columns — a `machine_id` column is outside its namespace, so listing it there would break the gate's
// promised equality without adding any coverage. The program tables are ALSO ensure-only
// (lib/migrations/v64-program-store.js): a database that never ran a program has no `program_lanes` at
// all, so every rewrite below is guarded and a missing table/column is a no-op, never an error.
const PROGRAM_MACHINE_POINTER_COLUMNS = Object.freeze([
  Object.freeze(['program_lanes', 'machine_id']),
  Object.freeze(['program_members', 'machine_id']),
]);

/** Whether `table` exists on this handle (its ensure-only DDL may never have run). */
function tableExists(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(String(table)));
  } catch {
    return false; // expected: a handle without sqlite_master has no program table to re-key
  }
}

/** Whether `table` has `column` (an ensure-only column may not have been added yet). */
function columnExists(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => String(row.name) === String(column));
  } catch {
    return false; // expected: no such table -> the column is absent
  }
}

/**
 * Rewrite `machine_id` old -> successor on every program pointer in
 * `PROGRAM_MACHINE_POINTER_COLUMNS`, REUSING the caller's transaction. The program tables live on the
 * SAME core handle this store already holds (both stores are built with
 * `writeLock.getDomainDb('core')`, whose handle is cached per process — see
 * packages/ctm/db/parts/03-write-lock.js), so ONE transaction spans them: no second connection, no
 * second write, no window where a lane still names the dead id. Idempotent — a second call updates 0
 * rows. A table/column this database never grew is skipped, never an error (the program schema is
 * ensure-only).
 *
 * @returns {Object<string, number>} rows re-keyed per table (0 when the table/column is absent).
 */
function rekeyProgramMachines(db, priorId, successorId) {
  const changed = {};
  for (const [table, column] of PROGRAM_MACHINE_POINTER_COLUMNS) {
    if (!tableExists(db, table) || !columnExists(db, table, column)) {
      changed[table] = 0;
      continue;
    }
    const result = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(successorId, priorId);
    changed[table] = Number(result.changes || 0);
  }
  return changed;
}

// --- Origin-binding validation ------------------------------------------------------------------
//
// Every field is validated on its ORIGINAL value, never on a normalized copy: a padded or truncated
// id would otherwise pass as a DIFFERENT identity than the caller wrote (the same authority bug
// lib/population-contract.js and the memory-home claim guard already refuse), and the two UNIQUE
// sides would then hold a claim nobody made.

function bindingInvalidError(message, field) {
  return storeError('population_origin_invalid', message, 400, field ? { field } : {});
}

// pool_id and the source CTM instance id: non-empty, at most 160 chars, no whitespace at all.
function requireBindingId(value, field) {
  if (typeof value !== 'string' || !BINDING_ID_NO_WHITESPACE_RE.test(value)) {
    throw bindingInvalidError(
      `${field} must be a non-empty string of at most ${BINDING_ID_MAX} chars with no whitespace`,
      field,
    );
  }
  return value;
}

function requireBindingDomain(value) {
  if (typeof value !== 'string' || !BINDING_DOMAINS.includes(value)) {
    throw bindingInvalidError(`domain must be one of ${BINDING_DOMAINS.join(', ')}`, 'domain');
  }
  return value;
}

// The ORIGIN identity: 1..160 chars, UNPADDED (surrounding whitespace is refused, never trimmed),
// with INNER spaces legal — an origin is an opaque identity the owner already recorded, not a token.
function requireOriginId(value, field) {
  if (typeof value !== 'string' || value === '' || value.length > BINDING_ID_MAX || value !== value.trim()) {
    throw bindingInvalidError(
      `${field} must be a non-empty unpadded string of at most ${BINDING_ID_MAX} chars`,
      field,
    );
  }
  return value;
}

function bindingConflictError(message, detail) {
  return storeError('population_origin_binding_conflict', message, 409, detail);
}

/**
 * The DOMAIN-SCOPED origin rule (this worker's brief, criterion 3), applied to the ORIGINAL values
 * BEFORE any read, INSERT or UPDATE — so a malformed or foreign conversation origin can never reach
 * the table and never burns a `total_changes()` unit.
 *
 *   * `brain` — the OPAQUE native Memda home id (`requireOriginId`: 1..160 chars, unpadded, INTERNAL
 *     spaces legal). Its rule is deliberately LOOSER and is unchanged: it is a different namespace
 *     from the CTM machine identity, so it is never forced to equal the source.
 *   * `conversation` — CTM-namespace data, where the origin is NOT a second identity: it IS the
 *     source CTM machine id. It must therefore be a strict CTM id (`/^\S{1,160}$/`) AND equal the
 *     source. A malformed one is the field-level `population_origin_invalid` (400); a well-formed but
 *     FOREIGN one is the named identity conflict `population_origin_binding_conflict` (409) — the same
 *     verdict the policy reaches for a conversation origin that is not the authenticated CTM caller.
 */
function requireOriginForDomain({ poolId, domain, sourceInstanceId, originInstanceId }) {
  const origin = requireOriginId(originInstanceId, 'originInstanceId');
  if (domain !== 'conversation') return origin;
  if (!BINDING_ID_NO_WHITESPACE_RE.test(origin)) {
    throw bindingInvalidError(
      `originInstanceId must be a CTM machine id (1..${BINDING_ID_MAX} chars, no whitespace) in the conversation domain`,
      'originInstanceId',
    );
  }
  if (origin !== sourceInstanceId) {
    throw bindingConflictError(
      `conversation origin ${origin} is not the source CTM identity ${sourceInstanceId} in ${poolId}/${domain}`,
      { poolId, domain, sourceInstanceId, originInstanceId: origin },
    );
  }
  return origin;
}

/**
 * The PERSISTED-row half of the same rule (originRead has no origin input, so it validates what it
 * READ). A stored `conversation` row must satisfy the domain's own invariant — its origin IS its
 * source CTM identity. A row that does not is an earlier bad binding: it is reported as the named
 * conflict and is NEVER rewritten, deleted or silently migrated here, and the bind path refuses the
 * same row rather than overwriting it.
 */
function requireStoredRowForDomain({ poolId, domain, sourceInstanceId }, row) {
  if (!row || domain !== 'conversation') return row;
  if (row.originInstanceId !== sourceInstanceId) {
    throw bindingConflictError(
      `stored conversation binding for source ${sourceInstanceId} in ${poolId}/${domain} does not hold the source CTM identity as its origin`,
      { poolId, domain, sourceInstanceId, originInstanceId: row.originInstanceId },
    );
  }
  return row;
}

// The process-wide ensure memory, keyed by the HANDLE OBJECT (like the program store): a re-opened
// handle is ensured again, and a burst of role writes costs one DDL exec per handle.
const _ensured = new WeakSet();

function ensureHubRole(db) {
  if (!db || _ensured.has(db)) return db;
  ensureHubRoleSchema({ getDb: () => db });
  // The ensure-only authority-id
  // column, on the SAME handle and immediately after the hub-role DDL that creates
  // `population_assignment`, so a store-only caller (a test, a worker) that never boots still grows the
  // column before the first read or write. PRAGMA-guarded, so this is a byte-for-byte no-op after the
  // first call (and on a fresh database the CREATE TABLE + this ALTER land in the same ensure).
  ensurePopulationAuthorityIdsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

function roleRowToView(row) {
  if (!row) return null;
  return {
    enabled: row.enabled === null || row.enabled === undefined ? null : Number(row.enabled) === 1,
    revision: toInt(row.revision, 0),
    historyMode: HISTORY_MODES.includes(String(row.history_mode)) ? String(row.history_mode) : 'existing',
    coordinatorIds: parseIds(row.coordinator_ids_json),
    state: String(row.state || 'unconfigured'),
    updatedAt: toInt(row.updated_at, 0),
  };
}

function operationRowToView(row) {
  if (!row) return null;
  return {
    requestId: String(row.request_id),
    actorPrincipalId: String(row.actor_principal_id || ''),
    requestSha256: String(row.request_sha256 || ''),
    preflightId: String(row.preflight_id || ''),
    targetInstanceId: String(row.target_instance_id || ''),
    expectedRevision: toInt(row.expected_revision, 0),
    resultingRevision: toInt(row.resulting_revision, 0),
    desiredEnabled: Number(row.desired_enabled) === 1,
    desiredHistoryMode: String(row.desired_history_mode || 'existing'),
    coordinatorIds: parseIds(row.coordinator_ids_json),
    state: String(row.state || ''),
    details: (() => {
      try {
        const parsed = JSON.parse(String(row.details_json || '{}'));
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        return {}; // expected: a corrupt details column reads as "no details"
      }
    })(),
    createdAt: toInt(row.created_at, 0),
    updatedAt: toInt(row.updated_at, 0),
  };
}

function responsibilityRowToView(row) {
  if (!row) return null;
  return {
    name: String(row.name),
    assigneeInstanceId: String(row.assignee_instance_id || ''),
    revision: toInt(row.revision, 0),
    updatedAt: toInt(row.updated_at, 0),
  };
}

/**
 * The singleton population-assignment view, validated by the SHARED contract (never a local
 * re-implementation):
 * `{revision, assignment:{poolId, authorityId, revision, coordinatorIds}, authorityCoordinatorIds, digest, updatedAt}`.
 * `null` means "this ROW could not be read into a valid view" — a corrupt column is never guessed into
 * an assignment, and the local revision it might have carried is not published either. This function
 * only SHAPES; what an unreadable-but-present row MEANS is `readPopulationRow`'s decision, and it is
 * not the same thing as an absent row.
 *
 * `assignment.coordinatorIds`
 * is the WORKING (re-keyed) list, unchanged in meaning; `authorityCoordinatorIds` is the list the
 * AUTHORITY wrote. The shared contract reads both (a NULL authority column is a legacy row whose
 * authority list IS its working list) and `digest` is over the AUTHORITY ids, so a local re-key
 * cannot move it.
 */
function populationRowToView(row) {
  if (!row) return null;
  const storedIds = storedCoordinatorIds(row);
  if (!storedIds) return null; // expected: a corrupt ids column reads as no assignment
  let assignment;
  try {
    assignment = validateAssignment({
      poolId: row.pool_id,
      authorityId: row.authority_id,
      revision: Number(row.authority_revision),
      coordinatorIds: storedIds.working,
    });
  } catch {
    return null; // expected: a row that is not a valid assignment is not published as one
  }
  const revision = toInt(row.revision, 0);
  if (revision < 1) return null;
  return {
    revision,
    assignment,
    authorityCoordinatorIds: [...storedIds.authority],
    digest: assignmentDigest({ ...assignment, coordinatorIds: storedIds.authority }),
    updatedAt: toInt(row.updated_at, 0),
  };
}

/**
 * The constant-size origin-binding view — exactly `{poolId, domain, sourceInstanceId,
 * originInstanceId}` (four TEXT columns, no derived count, no joined roster), for every op that
 * reports one. `null` for "no row", never a partially-filled object.
 */
function bindingRowToView(row) {
  if (!row) return null;
  return {
    poolId: String(row.pool_id),
    domain: String(row.domain),
    sourceInstanceId: String(row.source_instance_id),
    originInstanceId: String(row.origin_instance_id),
  };
}


// --- The durable machine-id alias, and the successor RE-KEY (module-scope factory) ------
//
// Hoisted out of `createHubRoleStore` (with their doc comments, byte for byte) so that factory stays
// inside its function-size budget (tools/function-size-lint.js) — the same seam as
// ./coordinator-switch-store.js. The store injects its connection and WAL flush; the pure helpers
// (`requireMachineId`, `aliasRowToView`, `rekeyCoordinatorIds`, `ALIAS_PROOFS`, `LINEAGE_MAX_DEPTH`)
// stay at module scope above.
function createAliasOps({ handle, flushWal }) {
  // --- The durable machine-id alias, and the successor RE-KEY --------------------------
  //
  // The alias row is DURABLE IDENTITY EVIDENCE ("this id WAS this other id, proven by <proof>"), and
  // the re-key is what makes the current-owner pointers follow it. Both are reached ONLY through the
  // existing closed owner action `hubRoleStoreMutate` — no new action, no ladder step, no SQL on the
  // serving thread.

  /**
   * Record the proven `priorId -> successorId` link. Idempotent on `prior_id`: the SAME successor is a
   * no-op re-read (an at-least-once caller is safe), a DIFFERENT successor OVERWRITES with the newer
   * proof (a machine can be re-minted more than once, and the newest proof is the live one). Refuses
   * blanks and `priorId === successorId` — a self-alias names no succession and would corrupt the walk.
   */
  function aliasRecord(args = {}) {
    const db = handle();
    const priorId = requireMachineId(args.priorId, 'priorId');
    const successorId = requireMachineId(args.successorId, 'successorId');
    if (priorId === successorId) {
      throw storeError('alias_invalid', 'priorId and successorId must differ', 400, { field: 'successorId' });
    }
    // The LAST backstop. A successor that is not a plausible instance id — the base64 member
    // key the empty-keyid sender bug put in `keyid` — is refused here, so the durable alias can never
    // name a public key as a machine.
    if (_successorLooksLikeMemberKey(successorId)) {
      throw storeError('alias_invalid', 'successorId must be a well-formed instance id', 400, { field: 'successorId' });
    }
    const proof = String(args.proof || '');
    if (!ALIAS_PROOFS.includes(proof)) {
      throw storeError('alias_invalid', `proof must be one of ${ALIAS_PROOFS.join(', ')}`, 400, { field: 'proof' });
    }
    const at = toInt(args.at, Date.now());

    const txn = db.transaction(() => {
      // ID-FLAP: a machine's id can flap
      // X -> Y -> X (a data-dir move and back), so `instance_lineage` can hold BOTH X->Y and Y->X with
      // cross_host 0. Recording Y->X proves X is CURRENT, so X is no longer anyone's PRIOR id: drop any
      // row whose prior_id is this successor, in the SAME transaction. That keeps the table a functional
      // graph (no 2-cycle) and makes canonicalMachineId frame-independent instead of edge-time-dependent.
      db.prepare('DELETE FROM machine_id_aliases WHERE prior_id = ?').run(successorId);
      const existing = aliasRowToView(db.prepare('SELECT * FROM machine_id_aliases WHERE prior_id = ?').get(priorId));
      if (existing && existing.successorId === successorId) return { alias: existing, replayed: true };
      if (existing) {
        db.prepare('UPDATE machine_id_aliases SET successor_id = ?, proof = ?, proven_at = ? WHERE prior_id = ?')
          .run(successorId, proof, at, priorId);
      } else {
        db.prepare('INSERT INTO machine_id_aliases (prior_id, successor_id, proof, proven_at) VALUES (?, ?, ?, ?)')
          .run(priorId, successorId, proof, at);
      }
      return { alias: aliasRowToView(db.prepare('SELECT * FROM machine_id_aliases WHERE prior_id = ?').get(priorId)), replayed: false };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  /**
   * Every alias row, oldest proof first. The set is bounded by the machines that ever re-minted (a
   * live-cardinality table), so this is a bounded read, not a scan of user data. Used to build the
   * in-memory canonical-id mirror; a caller never writes through it.
   */
  function aliasList() {
    const db = handle();
    const rows = db.prepare('SELECT * FROM machine_id_aliases ORDER BY proven_at ASC, prior_id ASC').all();
    return { aliases: rows.map(aliasRowToView) };
  }

  /**
   * Delete EXACTLY the alias row `(priorId, successorId)`. Used only by the malformed-successor
   * repair (lib/machine-successor.js `repairMalformedSuccessors`) to drop the durable evidence of a re-key
   * that wrote a member key as a machine id. Idempotent: a row that is already gone is `{dropped: 0}`.
   * Deliberately NOT shape-checked on `successorId` — this op exists precisely to remove a malformed one,
   * so requiring a well-formed successor here would make the repair impossible; it deletes ONE exact row.
   */
  function aliasDrop(args = {}) {
    const db = handle();
    const priorId = requireMachineId(args.priorId, 'priorId');
    const successorId = requireMachineId(args.successorId, 'successorId');
    const dropped = db.prepare('DELETE FROM machine_id_aliases WHERE prior_id = ? AND successor_id = ?')
      .run(priorId, successorId).changes || 0;
    flushWal();
    return { ok: true, dropped };
  }

  /**
   * The lineage SELF-READ for `healSelfFromLineage`: every prior id `selfId` is transitively the
   * successor of, over `instance_lineage` edges whose `cross_host` is 0 or NULL (a local re-mint).
   * DIRECTIONAL on purpose — `isSameOwnerLineage` deliberately throws direction away, and the heal
   * needs the edges that point AT this machine, never the ones it points away from. A missing
   * `instance_lineage` (a handle that never reached the boot migration) is `[]`, not a failure.
   */
  function lineageSelfPrior(args = {}) {
    const db = handle();
    const selfId = requireMachineId(args.selfId, 'selfId');
    const maxDepth = Number.isSafeInteger(args.maxDepth) && args.maxDepth > 0
      ? Math.min(args.maxDepth, LINEAGE_MAX_DEPTH)
      : 8;
    let rows;
    try {
      rows = db.prepare(`
        WITH RECURSIVE chain(id, depth) AS (
          SELECT prior_instance_id, 1 FROM instance_lineage
            WHERE new_instance_id = ? AND (cross_host IS NULL OR cross_host = 0)
          UNION
          SELECT l.prior_instance_id, chain.depth + 1
            FROM instance_lineage l JOIN chain ON l.new_instance_id = chain.id
            WHERE (l.cross_host IS NULL OR l.cross_host = 0) AND chain.depth < ?
        )
        SELECT id, MIN(depth) AS depth FROM chain GROUP BY id ORDER BY depth ASC, id ASC
      `).all(selfId, maxDepth);
    } catch (error) {
      // expected: instance_lineage is created by the boot migration; a handle that never reached it
      // has no prior ids to heal, which is not an error.
      if (/no such table/i.test(String((error && error.message) || ''))) return { priorIds: [] };
      throw error;
    }
    return { priorIds: rows.map((row) => String(row.id)) };
  }

  /**
   * re-key the CURRENT-OWNER pointers that still name `priorId` to `successorId`,
   * in ONE IMMEDIATE transaction — the machine the id belonged to is the same machine, so this is not
   * a transfer and needs no owner ceremony. Three reachable columns (the exported
   * `LIVE_PEER_OWNER_COLUMNS`):
   *
   *   * `machine_responsibilities.assignee_instance_id` — every row still naming priorId (bump revision);
   *   * `population_assignment.coordinator_ids_json` and `hub_role.coordinator_ids_json` — replace the
   *     element and dedupe, bumping the row's LOCAL revision ONLY when the array changed.
   *
   * No row is created, deleted, rehomed or moved; no Memda/brain call of any kind. A second call with
   * the same arguments changes nothing (`changed` reports the empty set), so an at-least-once caller is
   * safe.
   *
   * The SAME transaction also re-keys the program-owned machine pointers
   * (`PROGRAM_MACHINE_POINTER_COLUMNS` — `program_lanes.machine_id`, `program_members.machine_id`),
   * so a lane the re-minted box owns is never left naming the dead id. That reach is reported as the
   * top-level `program` key, BESIDE the pinned three-key `changed` shape.
   *
   * Returns `{ok:true, changed:{responsibilities:[names], coordinator:bool, hubRole:bool},
   * program:{<table>: <rows re-keyed>}}`.
   */
  function successorRekey(args = {}) {
    const db = handle();
    const priorId = requireMachineId(args.priorId, 'priorId');
    const successorId = requireMachineId(args.successorId, 'successorId');
    if (priorId === successorId) {
      throw storeError('alias_invalid', 'priorId and successorId must differ', 400, { field: 'successorId' });
    }
    const at = toInt(args.at, Date.now());

    const txn = db.transaction(() => {
      const names = db.prepare('SELECT name FROM machine_responsibilities WHERE assignee_instance_id = ? ORDER BY name')
        .all(priorId).map((row) => String(row.name));
      for (const name of names) {
        db.prepare('UPDATE machine_responsibilities SET assignee_instance_id = ?, revision = revision + 1, updated_at = ? WHERE name = ?')
          .run(successorId, at, name);
      }
      const coordinator = rekeyCoordinatorIds(db, 'population_assignment', priorId, successorId, at);
      const hubRole = rekeyCoordinatorIds(db, 'hub_role', priorId, successorId, at);
      // The program-owned machine pointers ride the SAME transaction, so a
      // re-mint can never leave a lane naming the dead id (it would read as remote and never be
      // resumed). Ensure-only tables/columns are skipped. Reported as a SIBLING of `changed`, whose
      // three-key shape is pinned by existing tests (tests/machine-identity-continuity.test.js,
      // tests-integration/successor-pointer-rekey.test.js) and by lib/hub-role.js#successorRekey.
      const program = rekeyProgramMachines(db, priorId, successorId);
      return { ok: true, changed: { responsibilities: names, coordinator, hubRole }, program };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }
  return { aliasRecord, aliasList, aliasDrop, lineageSelfPrior, successorRekey };
}

function createHubRoleStore({ getCoreDb, flushWal = () => {} } = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');

  function handle() {
    const db = getCoreDb();
    if (!db || typeof db.prepare !== 'function') throw storeError('no_core_handle', 'the core database handle is not open', 503);
    ensureHubRole(db);
    return db;
  }

  function readRoleRow(db) {
    return roleRowToView(db.prepare('SELECT * FROM hub_role WHERE id = 1').get());
  }

  function readOperationRow(db, requestId) {
    return operationRowToView(db.prepare('SELECT * FROM hub_role_operations WHERE request_id = ?').get(String(requestId)));
  }

  /**
   * Restart recovery (this worker's brief, criterion 1): the operation the ROLE is currently
   * sitting on — the row whose `resulting_revision` is the role's revision — so a process that
   * restarted mid-lifecycle resumes the CURRENT operation instead of an arbitrary older pending one.
   * `resulting_revision` is unique per commit and the role's revision only moves forward, so at most
   * one row can match; `ORDER BY updated_at DESC` with LIMIT 1 also survives a legacy/imported tree
   * that still carries duplicate revisions. A role at revision 0 (or no row at all) has no operation.
   */
  function readCurrentOperationRow(db, role) {
    if (!role) return null;
    const revision = toInt(role.revision, 0);
    if (revision < 1) return null;
    return operationRowToView(db.prepare(
      'SELECT * FROM hub_role_operations WHERE resulting_revision = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1',
    ).get(revision));
  }

  function readResponsibilityRow(db, name) {
    return responsibilityRowToView(db.prepare('SELECT * FROM machine_responsibilities WHERE name = ?').get(String(name)));
  }

  /**
   * The singleton assignment, and the ONE place "absent" is told apart from "present but unreadable"
   * (this worker's brief, correction). `null` means ONLY that the singleton has no row at all: that is
   * the legitimate unconfigured state, and `populationRead` publishes it as `{population: null}`.
   *
   * A row that EXISTS but cannot be read into a valid view — `coordinator_ids_json` that is not JSON,
   * an assignment the shared contract refuses, or a local `revision < 1` — is a stored-configuration
   * fault, and it is refused through the store's normal error helper with the coded `population_invalid`
   * (409). It is deliberately NEVER flattened into the same `null` as "absent": that would let a
   * corrupt stored assignment read as "nothing configured", i.e. exactly the owner-declared absence a
   * permissive legacy path (and the configuration facade's `known` flag) trusts.
   *
   * Nothing is rewritten, deleted, defaulted or revision-reset here and no CAS token is consumed: the
   * row stays byte-for-byte as stored until an explicit repair. `populationSet` reads through THIS
   * function, so an owner write over an unreadable row is refused by the normal CAS path too, rather
   * than silently replacing it.
   */
  function readPopulationRow(db) {
    const raw = db.prepare('SELECT * FROM population_assignment WHERE id = 1').get() || null;
    if (!raw) return null;
    const view = populationRowToView(raw);
    if (!view) {
      throw storeError(
        'population_invalid',
        'the stored population assignment is unreadable and must be repaired explicitly',
        409,
        { field: 'population' },
      );
    }
    return view;
  }

  // ONE row by its composite key — never a scan, never a list. The caller names the whole
  // key, so this cannot enumerate the bindings or report somebody else's.
  function readBindingRow(db, poolId, domain, sourceInstanceId) {
    return bindingRowToView(db.prepare(
      'SELECT * FROM population_origin_bindings WHERE pool_id = ? AND domain = ? AND source_instance_id = ?',
    ).get(poolId, domain, sourceInstanceId));
  }

  // The INVERSE side: is this origin already bound to some (possibly different) source? Read for the
  // coded refusal; the UNIQUE constraint remains the structural backstop that catches a racing writer.
  function readBindingByOrigin(db, poolId, domain, originInstanceId) {
    return bindingRowToView(db.prepare(
      'SELECT * FROM population_origin_bindings WHERE pool_id = ? AND domain = ? AND origin_instance_id = ?',
    ).get(poolId, domain, originInstanceId));
  }

  /**
   * The two closed responsibility rows BOTH travel with the role read, keyed by the closed name
   * (absent until the owner assigns it) — so the facade's boot read is ONE owner round trip and the
   * serving thread never runs a second statement per name. No new owner action is added for this.
   */
  function readResponsibilityMap(db) {
    const map = {};
    for (const name of RESPONSIBILITY_NAMES) map[name] = readResponsibilityRow(db, name);
    return map;
  }

  // --- ops --------------------------------------------------------------------------------------

  function read() {
    const db = handle();
    const role = readRoleRow(db);
    // No new owner op, no new statement shape: the SAME one-row reads this op already performed, plus
    // the CURRENT operation the role revision names.
    return { role, responsibilities: readResponsibilityMap(db), operation: readCurrentOperationRow(db, role) };
  }

  // The preflight READ: the same one-row read, named separately so the preflight path never takes a
  // different route to the same state (and so a future persisted assignment has one place to live).
  function preflight() {
    const db = handle();
    return { role: readRoleRow(db), responsibilities: readResponsibilityMap(db) };
  }

  function operation(args = {}) {
    const db = handle();
    const requestId = String(args.requestId || '');
    if (!requestId) return { operation: null };
    return { operation: readOperationRow(db, requestId) };
  }

  function commit(args = {}) {
    const db = handle();
    const requestId = String(args.requestId || '');
    const actorPrincipalId = String(args.actorPrincipalId || '');
    const preflightId = String(args.preflightId || '');
    const expectedRevision = toInt(args.expectedRevision, 0);
    const at = toInt(args.at, Date.now());
    const enabled = args.enabled === true;
    const historyMode = HISTORY_MODES.includes(String(args.historyMode)) ? String(args.historyMode) : 'existing';
    const coordinatorIds = Array.isArray(args.coordinatorIds) ? args.coordinatorIds.map((id) => String(id)).filter(Boolean).slice(0, 2) : [];
    const state = enabled ? 'promoting' : 'draining';

    const txn = db.transaction(() => {
      // (1) The idempotency check comes FIRST, before any live-preflight requirement: a retry of an
      // operation this target already recorded — after a restart, or after the preflight expired —
      // returns the ORIGINAL operation, and only when actor + preflight id + expected revision all
      // agree. Anything else is a conflict, never a second effect.
      const existing = readOperationRow(db, requestId);
      if (existing) {
        if (existing.actorPrincipalId !== actorPrincipalId) {
          throw storeError('request_id_reused', 'this request id belongs to another actor', 400, { requestId });
        }
        if (existing.preflightId !== preflightId || existing.expectedRevision !== expectedRevision) {
          throw storeError('role_revision_conflict', 'this request id was recorded with different intent', 409, { requestId });
        }
        return { operation: existing, role: readRoleRow(db), replayed: true };
      }
      // (2) The revision CAS: exactly one winner per expected revision.
      const current = readRoleRow(db);
      const currentRevision = current ? current.revision : 0;
      if (currentRevision !== expectedRevision) {
        throw storeError('role_revision_conflict', `role revision is ${currentRevision}, expected ${expectedRevision}`, 409, {
          expectedRevision, currentRevision,
        });
      }
      const resultingRevision = currentRevision + 1;
      const idsJson = JSON.stringify(coordinatorIds);
      if (!current) {
        db.prepare(`INSERT INTO hub_role (id, enabled, revision, history_mode, coordinator_ids_json, state, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?)`).run(enabled ? 1 : 0, resultingRevision, historyMode, idsJson, state, at);
      } else {
        db.prepare(`UPDATE hub_role SET enabled = ?, revision = ?, history_mode = ?, coordinator_ids_json = ?, state = ?, updated_at = ?
            WHERE id = 1`).run(enabled ? 1 : 0, resultingRevision, historyMode, idsJson, state, at);
      }
      db.prepare(`INSERT INTO hub_role_operations
          (request_id, actor_principal_id, request_sha256, preflight_id, target_instance_id, expected_revision,
           resulting_revision, desired_enabled, desired_history_mode, coordinator_ids_json, state, details_json,
           created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        requestId,
        actorPrincipalId,
        String(args.requestSha256 || ''),
        preflightId,
        String(args.targetInstanceId || ''),
        expectedRevision,
        resultingRevision,
        enabled ? 1 : 0,
        historyMode,
        idsJson,
        state,
        JSON.stringify(args.details && typeof args.details === 'object' ? args.details : {}),
        at, at,
      );
      return { operation: readOperationRow(db, requestId), role: readRoleRow(db), replayed: false };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  function advance(args = {}) {
    const db = handle();
    const requestId = String(args.requestId || '');
    const expectedRevision = toInt(args.expectedRevision, 0);
    const nextState = String(args.state || '');
    const at = toInt(args.at, Date.now());
    if (!OPERATION_STATES.includes(nextState)) {
      throw storeError('role_invalid', `unknown operation state: ${nextState}`, 400, { field: 'state' });
    }

    const txn = db.transaction(() => {
      const existing = readOperationRow(db, requestId);
      if (!existing) throw storeError('operation_not_found', `no operation ${requestId}`, 404, { requestId });
      const current = readRoleRow(db);
      // The operation must still be the CURRENT one: the role may not have moved past it.
      if (existing.resultingRevision !== expectedRevision
        || (current ? current.revision : 0) !== existing.resultingRevision) {
        throw storeError('role_revision_conflict', 'the operation is no longer current', 409, { requestId, expectedRevision });
      }
      const allowed = ADVANCE_TRANSITIONS[existing.state] || [];
      if (!allowed.includes(nextState)) {
        throw storeError('role_invalid', `${existing.state} -> ${nextState} is not a legal transition`, 400, {
          field: 'state', from: existing.state, to: nextState,
        });
      }
      db.prepare('UPDATE hub_role_operations SET state = ?, details_json = ?, updated_at = ? WHERE request_id = ?').run(
        nextState,
        JSON.stringify(args.details && typeof args.details === 'object' ? args.details : {}),
        at, requestId,
      );
      if (current) {
        db.prepare('UPDATE hub_role SET state = ?, updated_at = ? WHERE id = 1').run(nextState, at);
      }
      return { operation: readOperationRow(db, requestId), role: readRoleRow(db) };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  function responsibilityRead(args = {}) {
    const db = handle();
    const name = String(args.name || '');
    if (!RESPONSIBILITY_NAMES.includes(name)) {
      throw storeError('role_invalid', `unknown responsibility: ${name}`, 400, { field: 'name' });
    }
    return { responsibility: readResponsibilityRow(db, name) };
  }

  function responsibilitySet(args = {}) {
    const db = handle();
    const name = String(args.name || '');
    if (!RESPONSIBILITY_NAMES.includes(name)) {
      throw storeError('role_invalid', `unknown responsibility: ${name}`, 400, { field: 'name' });
    }
    // The assignee is validated on its ORIGINAL value and never trimmed — a padded id would
    // otherwise be silently normalized into a different identity than the caller wrote (and than the
    // authenticated peer id the fences compare it with).
    const assignee = args.assigneeInstanceId;
    if (typeof assignee !== 'string' || !/^\S{1,160}$/.test(assignee)) {
      throw storeError('role_invalid', 'assigneeInstanceId must be a non-empty string of at most 160 chars with no whitespace', 400, { field: 'assigneeInstanceId' });
    }
    const expectedRevision = toInt(args.expectedRevision, 0);
    const at = toInt(args.at, Date.now());

    const txn = db.transaction(() => {
      const row = readResponsibilityRow(db, name);
      if (!row) {
        if (expectedRevision !== 0) {
          throw storeError('role_revision_conflict', `responsibility ${name} has no row at revision ${expectedRevision}`, 409, { name });
        }
        db.prepare('INSERT INTO machine_responsibilities (name, assignee_instance_id, revision, updated_at) VALUES (?, ?, 1, ?)')
          .run(name, assignee, at);
        return { responsibility: readResponsibilityRow(db, name) };
      }
      // The same assignee again is idempotent — a re-pin is not a migration and never churns a revision.
      if (row.assigneeInstanceId === assignee) return { responsibility: row };
      // The MEMORY HOME is sticky — changing a non-empty home is a migration, not an edit.
      // The UPDATE coordinator is a different thing: an explicit, CAS-checked reassignment of
      // fleet-updates is a normal owner act (a stale expected revision still conflicts below), so the
      // fleet can move its update writer without a migration ceremony.
      if (STICKY_RESPONSIBILITIES.includes(name) && row.assigneeInstanceId) {
        throw storeError('migration_required', `${name} is already assigned to ${row.assigneeInstanceId}`, 409, {
          name, current: row.assigneeInstanceId,
        });
      }
      if (row.revision !== expectedRevision) {
        throw storeError('role_revision_conflict', `${name} is at revision ${row.revision}`, 409, { name });
      }
      db.prepare('UPDATE machine_responsibilities SET assignee_instance_id = ?, revision = ?, updated_at = ? WHERE name = ?')
        .run(assignee, row.revision + 1, at, name);
      return { responsibility: readResponsibilityRow(db, name) };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  /**
   * The SWITCH-DRIVEN responsibility move. Unlike `responsibilitySet`, this op
   * is what a member's own machine runs when a switch has converged: it deliberately BYPASSES the
   * sticky memory-home rule, because the home follows the APPLIED primary — and it is exactly
   * that invariant, not a caller's say-so, that authorises it. The assignee must BE the
   * `coordinatorIds[0]` of the assignment currently stored on this machine, at an assignment revision
   * no higher than the one the caller names. Anything else is the coded `responsibility_move_refused`
   * (409) with the facts the caller needs (`appliedPrimary`, `heldRevision`), and nothing is
   * written. The plain `responsibilitySet` path keeps its sticky refusal unchanged.
   *
   * Idempotent by construction: a move to the assignee the row already names returns the row untouched
   * (no revision churn), so an at-least-once reconciler step is safe.
   */
  function responsibilityMove(args = {}) {
    const db = handle();
    const name = String(args.name || '');
    if (!RESPONSIBILITY_NAMES.includes(name)) {
      throw storeError('role_invalid', `unknown responsibility: ${name}`, 400, { field: 'name' });
    }
    const assignee = args.assigneeInstanceId;
    if (typeof assignee !== 'string' || !/^\S{1,160}$/.test(assignee)) {
      throw storeError('role_invalid', 'assigneeInstanceId must be a non-empty string of at most 160 chars with no whitespace', 400, { field: 'assigneeInstanceId' });
    }
    const assignmentRevision = args.assignmentRevision;
    if (typeof assignmentRevision !== 'number' || !Number.isSafeInteger(assignmentRevision) || assignmentRevision < 0) {
      throw storeError('role_invalid', 'assignmentRevision must be a non-negative safe integer', 400, { field: 'assignmentRevision' });
    }
    const at = toInt(args.at, Date.now());

    const txn = db.transaction(() => {
      const population = readPopulationRow(db);
      const appliedPrimary = population ? population.assignment.coordinatorIds[0] : '';
      const heldRevision = population ? population.assignment.revision : 0;
      if (!population || appliedPrimary !== assignee || heldRevision < assignmentRevision) {
        throw storeError(
          'responsibility_move_refused',
          `${name} may only move to the applied primary ${appliedPrimary || '(none)'} at revision ${heldRevision}`,
          409,
          { name, appliedPrimary, heldRevision },
        );
      }
      const row = readResponsibilityRow(db, name);
      // The same assignee again is idempotent — a reconciler re-run is not a migration.
      if (row && row.assigneeInstanceId === assignee) return { responsibility: row };
      if (!row) {
        db.prepare('INSERT INTO machine_responsibilities (name, assignee_instance_id, revision, updated_at) VALUES (?, ?, 1, ?)')
          .run(name, assignee, at);
      } else {
        db.prepare('UPDATE machine_responsibilities SET assignee_instance_id = ?, revision = ?, updated_at = ? WHERE name = ?')
          .run(assignee, row.revision + 1, at, name);
      }
      return { responsibility: readResponsibilityRow(db, name) };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }


  // --- The owner-pinned population assignment -----------------------------------------------

  /** The singleton read: `{population: view|null}` — never a throw for an absent or corrupt row. */
  function populationRead() {
    const db = handle();
    return { population: readPopulationRow(db) };
  }

  /**
   * The owner's configuration write, run as ONE IMMEDIATE transaction so the read-compare-write is a
   * single writer step and two concurrent sets cannot both win the same expected revision.
   *
   * Idempotency comes FIRST and is keyed on the ASSIGNMENT, not on the caller's token: re-sending the
   * same pool-wide assignment — whatever `expectedRevision` the caller named — is a retry that returns
   * the stored row and never churns the local revision, which is what makes an at-least-once owner
   * write safe. A DIFFERENT intent must win the local CAS (`expectedRevision`), or it is refused
   * `population_revision_conflict` and changes nothing at all.
   */
  function populationSet(args = {}) {
    const db = handle();
    const assignment = validateAssignment(args.assignment);
    const expectedRevision = args.expectedRevision;
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw storeError('population_invalid', 'expectedRevision must be a non-negative safe integer', 400, { field: 'expectedRevision' });
    }
    const at = toInt(args.at, Date.now());
    const digest = assignmentDigest(assignment);

    const txn = db.transaction(() => {
      const current = readPopulationRow(db);
      if (current) {
        // The replay is compared on the AUTHORITY digest (`current.digest`), so an authority
        // re-sending the same assignment after a local re-key is a replay, never a conflict — the
        // working column may differ, the identity may not.
        if (current.digest === digest) return { population: current, replayed: true };
        // The store is MONOTONIC in the assignment revision — WITHIN ONE POOL. The
        // digest replay above already returned for an identical assignment, so a difference here is a
        // real one, and a write that would move this pool's revision backwards (stale) or sideways (a
        // different assignment at the same revision) is refused with the number the caller must catch
        // up to.
        //
        // SCOPED TO THE SAME POOL ON PURPOSE. Revision numbers are only comparable
        // inside the pool that issued them; a machine that LEFT one pool and joined another arrives with
        // an assignment whose revision belongs to a different history, so comparing the two numbers
        // would refuse a legitimate join. A different poolId therefore skips BOTH checks and falls
        // through to the local CAS below — which is unchanged, and still decides between two writers at
        // the same intent within a pool.
        if (assignment.poolId === current.assignment.poolId) {
          if (assignment.revision < current.assignment.revision) {
            throw storeError(
              'population_assignment_stale',
              `assignment revision ${assignment.revision} is behind the stored revision ${current.assignment.revision}`,
              409,
              { storedRevision: current.assignment.revision },
            );
          }
          if (assignment.revision === current.assignment.revision) {
            throw storeError(
              'population_assignment_conflict',
              `assignment revision ${assignment.revision} is already stored with a different assignment`,
              409,
              { storedRevision: current.assignment.revision },
            );
          }
        }
        if (current.revision !== expectedRevision) {
          throw storeError('population_revision_conflict', `population revision is ${current.revision}, expected ${expectedRevision}`, 409, {
            expectedRevision, currentRevision: current.revision,
          });
        }
        db.prepare(`UPDATE population_assignment
            SET revision = ?, pool_id = ?, authority_id = ?, authority_revision = ?, coordinator_ids_json = ?, authority_coordinator_ids_json = ?, updated_at = ?
            WHERE id = 1`).run(
          current.revision + 1, assignment.poolId, assignment.authorityId, assignment.revision,
          JSON.stringify(assignment.coordinatorIds), JSON.stringify(assignment.coordinatorIds), at,
        );
        closeSwitchRows(db, assignment.revision, at);
        return { population: readPopulationRow(db), replayed: false };
      }
      if (expectedRevision !== 0) {
        throw storeError('population_revision_conflict', `population revision is 0, expected ${expectedRevision}`, 409, {
          expectedRevision, currentRevision: 0,
        });
      }
      db.prepare(`INSERT INTO population_assignment
          (id, revision, pool_id, authority_id, authority_revision, coordinator_ids_json, authority_coordinator_ids_json, updated_at)
          VALUES (1, 1, ?, ?, ?, ?, ?, ?)`).run(
        assignment.poolId, assignment.authorityId, assignment.revision,
        JSON.stringify(assignment.coordinatorIds), JSON.stringify(assignment.coordinatorIds), at,
      );
      closeSwitchRows(db, assignment.revision, at);
      return { population: readPopulationRow(db), replayed: false };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  // --- The durable population origin binding -------------------------------------------------------

  /**
   * The fixed-root READ: the one binding this (pool, domain, source CTM instance) holds, or
   * `{ binding: null }` when it holds none. A read of a pair that was never bound is NORMAL — an
   * unbound source is a valid state (this box has not uploaded an origin yet), never a refusal and
   * never a guessed default. Constant work: one indexed row, no enumeration.
   */
  function originRead(args = {}) {
    const db = handle();
    const poolId = requireBindingId(args.poolId, 'poolId');
    const domain = requireBindingDomain(args.domain);
    const sourceInstanceId = requireBindingId(args.sourceInstanceId, 'sourceInstanceId');
    const row = readBindingRow(db, poolId, domain, sourceInstanceId);
    return { binding: requireStoredRowForDomain({ poolId, domain, sourceInstanceId }, row) };
  }

  /**
   * The fixed-root WRITE, as ONE IMMEDIATE transaction:
   *
   *   * no row for this pair            -> INSERT it (the first upload claims the origin);
   *   * the row already names the SAME  -> idempotent retry: the stored row is returned and nothing
   *     origin                            is written (an at-least-once upload is safe);
   *   * a DIFFERENT origin for this      -> `population_origin_binding_conflict` (409), no write;
   *     source
   *   * this origin already bound to a   -> the same coded 409. This is the "clone" case: a second
   *     DIFFERENT source                    box claiming an origin another box already owns must be
   *                                           refused, never served the other box's identity.
   *
   * The pre-checks are the coded refusals; `UNIQUE(pool_id, domain, origin_instance_id)` is the
   * structural backstop, so two writers racing the same origin can never both insert — the loser gets
   * the same coded conflict rather than a second row. Nothing here is ever deleted or rewritten: the
   * only mutation that exists is the first INSERT.
   */
  function originBind(args = {}) {
    const db = handle();
    const poolId = requireBindingId(args.poolId, 'poolId');
    const domain = requireBindingDomain(args.domain);
    const sourceInstanceId = requireBindingId(args.sourceInstanceId, 'sourceInstanceId');
    const originInstanceId = requireOriginForDomain({
      poolId, domain, sourceInstanceId, originInstanceId: args.originInstanceId,
    });

    const txn = db.transaction(() => {
      const current = readBindingRow(db, poolId, domain, sourceInstanceId);
      if (current) {
        if (current.originInstanceId === originInstanceId) return { binding: current, replayed: true };
        throw bindingConflictError(
          `source ${sourceInstanceId} is already bound to origin ${current.originInstanceId} in ${poolId}/${domain}`,
          { poolId, domain, sourceInstanceId, originInstanceId: current.originInstanceId },
        );
      }
      const inverse = readBindingByOrigin(db, poolId, domain, originInstanceId);
      if (inverse) {
        throw bindingConflictError(
          `origin ${originInstanceId} is already bound to source ${inverse.sourceInstanceId} in ${poolId}/${domain}`,
          { poolId, domain, sourceInstanceId: inverse.sourceInstanceId, originInstanceId },
        );
      }
      try {
        db.prepare(`INSERT INTO population_origin_bindings
            (pool_id, domain, source_instance_id, origin_instance_id)
            VALUES (?, ?, ?, ?)`).run(poolId, domain, sourceInstanceId, originInstanceId);
      } catch (error) {
        // The atomic backstop: a writer that raced us past the pre-checks lands here, and gets the
        // same coded conflict instead of a raw driver error (or, worse, a second row).
        if (/UNIQUE constraint failed/i.test(String((error && error.message) || ''))) {
          throw bindingConflictError(
            `origin ${originInstanceId} or source ${sourceInstanceId} was bound concurrently in ${poolId}/${domain}`,
            { poolId, domain, sourceInstanceId, originInstanceId },
          );
        }
        throw error;
      }
      return { binding: readBindingRow(db, poolId, domain, sourceInstanceId), replayed: false };
    });
    const result = txn.immediate();
    flushWal();
    return result;
  }

  // --- The durable coordinator switch operation -----------------------
  //
  // The three ops plus `closeSwitchRows` are built by ./coordinator-switch-store.js over THIS store's
  // connection, error factory, WAL flush and scalar readers — one owner action, one OPS map, one
  // closed vocabulary. The module split is a file-size seam, not a second owner.

  const {
    switchStart, switchAdvance, switchRead, closeSwitchRows,
  } = createSwitchOps({ handle, storeError, flushWal, toInt, parseIds });

  // The durable machine-id alias and the successor RE-KEY, hoisted to `createAliasOps` at
  // module scope so this factory stays inside its function-size budget; built over THIS store's own
  // connection and WAL flush, exactly like `createSwitchOps` above.
  const { aliasRecord, aliasList, aliasDrop, lineageSelfPrior, successorRekey } = createAliasOps({ handle, flushWal });
  const OPS = {
    read, preflight, commit, operation, advance, responsibilityRead, responsibilitySet, responsibilityMove,
    populationRead, populationSet, originRead, originBind,
    switchStart, switchAdvance, switchRead,
    aliasRecord, aliasList, aliasDrop, lineageSelfPrior, successorRekey,
  };

  function mutate(op, args = {}) {
    const fn = OPS[String(op || '')];
    if (!fn) throw storeError('unknown_op', `unknown hub-role store op: ${op}`, 400, { op: String(op || '') });
    return fn(args);
  }

  return { mutate, ops: HUB_ROLE_OPS };
}

module.exports = {
  createHubRoleStore,
  ensureHubRole,
  HUB_ROLE_OPS,
  ALIAS_PROOFS,
  LIVE_PEER_OWNER_COLUMNS,
  PROGRAM_MACHINE_POINTER_COLUMNS,
  RESPONSIBILITY_NAMES,
  STICKY_RESPONSIBILITIES,
  HISTORY_MODES,
  OPERATION_STATES,
  ADVANCE_TRANSITIONS,
  BINDING_DOMAINS,
  SWITCH_ROLES,
  SWITCH_KINDS,
  SWITCH_PHASES,
};

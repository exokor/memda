'use strict';

// OWNER HALF: the linear CTM history journal.
// ONE ACTION, TEN OPS. db.js binds this store as the single DB_OWNER_MUTATION_ACTIONS /
// exported action `populationHistoryMutate(op, args)`, so the serving process never holds a write
// handle and can never smuggle SQL, a table name or a method name through the surface. The ops are:
//
//   status         — the constant-size scalars (own cursor + an OPTIONAL single peer cursor read-back,
//                    a point lookup, never a per-origin vector/roster).
//   seed           — ONE bounded keyset page of the local bootstrap.
//   captureOwn     — append ONE locally-owned entry to this box's own source sequence.
//   ownPage        — this box's own journal page (`entry.seq` IS the new source seq).
//   fanoutPage     — the PRIMARY's one pool-wide fanout page (join index, no payload copy).
//   applyUpload    — a primary receiving ONE foreign source's page.
//   applyReplica   — a standby/offline replica receiving the primary's fanout page.
//   nextFileSeed   — the next bounded raw-file job (one session per call).
//   finishFileSeed — record that job's named outcome (ok|fault).
//
// THE TWO SEQUENCES. `source_seq` is per (pool, source instance) and allocated as (last_seq + 1)
// inside the writer's transaction — dense by construction, and a REPLAY of an already-journaled
// operation id is an idempotent no-op rather than a hole or a second row. `fanout_seq` is the ONE
// pool-wide order, allocated as MAX(fanout_seq) + 1 inside the primary's IMMEDIATE transaction; only
// the primary ever writes it, so the standby cannot mint a competing order and no leaf ever
// re-emits a foreign row (no foreign re-emission cycles).
// WHAT THIS MODULE IS NOT. No election, no promotion, no root import, no auth decision: the caller
// (the API/transport companion) authenticates the wire and hands over ONE already-authorized source.
// Nothing here starts work on its own, reads a clock for a verdict, or talks to the network.
// CROSS-HANDLE HONESTY. The journal rows, the cursor rows and the native `applySyncEntries` call all
// run in ONE SQLite transaction, so a refusal rolls the journal AND the native cursors back together.
// The native apply ALSO writes real files (transcript chunks), which no SQLite transaction can roll
// back: this store never claims otherwise. What it promises instead is honest at-least-once: a
// withheld ACK means the sender retries, and every retry is idempotent on both halves.

const crypto = require('node:crypto');
const {
  ensurePopulationHistorySchema,
  POPULATION_HISTORY_TABLES,
} = require('../migrations/population-history');
const { readSeedPage, nextPhaseOf, SEED_PHASES, SEED_PAGE_LIMIT } = require('./population-history-seed');
const gaps = require('./population-history-gaps');
const { validateAssignment, assignmentDigest, storedCoordinatorIds } = require('../population-contract');

const POPULATION_HISTORY_OPS = Object.freeze([
  'status',
  'seed',
  'captureOwn',
  'ownPage',
  'fanoutPage',
  'applyUpload',
  'applyReplica',
  'nextFileSeed',
  'finishFileSeed', 'rearmTranscriptFiles',
]);

const HISTORY_ID_RE = /^\S{1,160}$/;
const MAX_PAGE = 100;
const DEFAULT_PAGE = 50;
const { REARM_DEFAULT_LIMIT, REARM_MAX_LIMIT, REARM_TRANSCRIPT_ENTITY_TYPES } = require('./population-history-rearm');
// The CLOSED entity vocabulary the journal may carry. An unknown type is refused BEFORE any effect,
// never half-applied and never silently dropped.
const SUPPORTED_ENTITY_TYPES = Object.freeze([
  'folder', 'prompt', 'folder_order', 'prompt_order', 'setting', 'ctm_session', 'transcript_file',
  // One small manifest row per transcript
  // VERSION (a list of per-chunk sha256), replacing the 1 MiB base64 chunk rows once every pool member
  // advertises `transcript_manifest_v1`. No bytes travel in this entry.
  'transcript_manifest',
]);
const SUPPORTED_OPS = Object.freeze(['upsert', 'complete', 'delete']);
const FILE_SEED_STATES = Object.freeze(['pending', 'ok', 'fault']);
// The hard upper bound on the `status.replicas` vector. A pool is a handful of machines; the
// cap keeps ONE indexed, ORDER BY-able read constant-size even if rows linger from long-gone peers.
const REPLICA_VECTOR_CAP = 64;
// The hub-role states that admit a primary APPLY:
// `box`/`draining`/`failed`/`unconfigured` may not receive foreign uploads.
const APPLY_ROLE_STATES = Object.freeze(['promoting', 'ready', 'degraded']);

const BUSINESS_STATUS = Object.freeze({
  history_invalid: 400,
  history_unknown_op: 400,
  history_not_configured: 409,
  population_assignment_mismatch: 409,
  history_not_primary: 409,
  history_replica_refused: 409,
  history_primary_mismatch: 409,
  history_role_not_enabled: 409,
  history_role_state: 409,
  history_self_upload: 409,
  history_mixed_source: 409,
  history_sequence_gap: 409,
  // The page echoed an `afterSeq` that is NOT this reader's cursor, so it cannot
  // tell a pruned row from a missed page (distinct from a `history_sequence_gap` INSIDE a placed page).
  history_page_mismatch: 409,
  history_entry_conflict: 409,
  history_identity_conflict: 409,
  history_apply_refused: 409,
  history_unsupported_entity: 409,
  history_page_too_large: 413,
  history_file_sources_unavailable: 503, history_transcripts_disabled: 409, // re-arm refused: this box's `transcripts` switch is OFF; nothing written
  no_core_handle: 503,
});

function historyError(code, message, extra = {}) {
  const error = new Error(message);
  error.name = 'PopulationHistoryError';
  error.code = code;
  error.status = BUSINESS_STATUS[code] || 500;
  Object.assign(error, extra);
  return error;
}

// The CLOSED, BOUNDED identity of
// the entry a conflict/gap refused — ids and safe integers only, never an entry payload.
const HISTORY_DETAIL_KEYS = Object.freeze([
  'check', 'sourceInstanceId', 'sourceSeq', 'fanoutSeq', 'expectedSeq', 'actualSeq',
]);
// The ONE trailing marker a refusal's message carries. WHY IN THE MESSAGE: this store runs inside the
// DB-owner WORKER, and the IPC back to lib/api/population-history.js's `callOwner` rebuilds a rejection
// from `{message, code}` alone — the worker's `_serializeError` keeps only message/code/stack/retryAfterMs
// (workers/db-owner-worker/parts/01-sample-ingest.js) and the client's `requestError` builds a FRESH Error
// carrying just the message and `code` (lib/db-owner-request-error.js). So a detail that lived only in the
// error's own extra properties would be dropped before the refusal is ever formed. The message is the only
// string channel that survives; ` detail=<json>` is parsed back out by the API (never a payload, and the
// store's own extra properties still carry the same facts for in-process callers).
const HISTORY_DETAIL_MARKER = ' detail=';

function boundedHistoryDetail(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of HISTORY_DETAIL_KEYS) {
    const value = raw[key];
    if (typeof value === 'string') {
      if (value.length > 0 && value.length <= 160) out[key] = value;
    } else if (Number.isSafeInteger(value) && value >= 0) {
      out[key] = value;
    }
  }
  return out;
}

/** A conflict/gap refusal: the SAME error as `historyError`, with the bounded detail on BOTH channels. */
function historyDetailError(code, message, extra = {}) {
  const detail = boundedHistoryDetail(extra);
  return historyError(code, `${message}${HISTORY_DETAIL_MARKER}${JSON.stringify(detail)}`, { ...extra, detail });
}

function toInt(value, fallback = 0) {
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
}

/** Non-empty, <= 160 chars, no whitespace at all — validated on the RAW value, never a trimmed copy. */
function requireHistoryId(value, field) {
  if (typeof value !== 'string' || !HISTORY_ID_RE.test(value)) {
    throw historyError('history_invalid', `${field} must be a non-empty string of at most 160 chars with no whitespace`, { field });
  }
  return value;
}

function requirePageLimit(value) {
  if (value === undefined || value === null) return DEFAULT_PAGE;
  const limit = toInt(value, 0);
  if (limit < 1 || limit > MAX_PAGE) {
    throw historyError('history_page_too_large', `limit must be 1..${MAX_PAGE}`, { limit });
  }
  return limit;
}

/**
 * Read one logical value that may arrive under either its camelCase or its snake_case alias. The SAME
 * value under both names is fine; two DIFFERENT values is a caller bug, not an ambiguity to resolve —
 * it is refused (a wire shape that says two things is never silently resolved to one spelling).
 */
function readAlias(source, camel, snake, field) {
  const hasCamel = source[camel] !== undefined && source[camel] !== null;
  const hasSnake = source[snake] !== undefined && source[snake] !== null;
  if (hasCamel && hasSnake && source[camel] !== source[snake]) {
    throw historyError('history_invalid', `${field} is present as both ${camel} and ${snake} with different values`, { field });
  }
  if (hasCamel) return source[camel];
  if (hasSnake) return source[snake];
  return undefined;
}

/**
 * A sequence number validated on its ORIGINAL value: a NUMBER that is a positive safe integer. A
 * numeric string ('3'), a float (2.5), NaN/Infinity or a non-positive value is refused — never
 * coerced by `Number(...)`/`Math.trunc` into a different sequence than the sender wrote (a coerced
 * float would otherwise land BETWEEN two allocated sequences and silently create a hole).
 */
function requirePositiveSeqInt(value, field) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw historyError('history_invalid', `${field} must be a positive safe integer`, { field });
  }
  return value;
}

/**
 * ONE file-seed descriptor as the RAW-FILE job hands it to the driver: provenance METADATA only — the
 * exact paths, the provider, and the session/generation/origin identity the writer must preserve. Never
 * a payload, a chunk index or any bytes: the driver reads the file itself and the store never forwards
 * structure it did not vet. The session id is pinned to the job's own session.
 */
function fileSeedDescriptor(descriptor, sessionId, index) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw historyError('history_file_sources_unavailable', `file descriptor ${index} must be an object`, { sessionId, index });
  }
  const jsonlPath = String(descriptor.jsonlPath || descriptor.jsonl_path || '').trim();
  const agentSessionId = String(descriptor.agentSessionId || descriptor.agent_session_id || '').trim();
  if (!jsonlPath || !agentSessionId) {
    throw historyError('history_file_sources_unavailable', `file descriptor ${index} has no path or agent session id`, { sessionId, index });
  }
  return {
    ctmSessionId: sessionId,
    agentSessionId,
    provider: String(descriptor.provider || '').trim().toLowerCase(),
    providerResumeId: String(descriptor.providerResumeId || descriptor.provider_resume_id || ''),
    originCwd: String(descriptor.originCwd || descriptor.origin_cwd || ''),
    jsonlPath,
    originInstanceId: String(descriptor.originInstanceId || descriptor.origin_instance_id || ''),
    currentOwnerInstanceId: String(descriptor.currentOwnerInstanceId || descriptor.current_owner_instance_id || ''),
    contentGeneration: Math.max(0, toInt(descriptor.contentGeneration ?? descriptor.content_generation, 0)),
  };
}

/**
 * The canonical stored form of one journal entry: a FIXED field order, `seq` MIRRORING the new
 * protocol's `sourceSeq` (never the legacy global outbox seq), and the original operation id /
 * payload / origin / owner / generation preserved verbatim.
 */
function canonicalEntry(sourceInstanceId, sourceSeq, raw = {}) {
  const payload = raw.payload && typeof raw.payload === 'object' ? raw.payload : {};
  const contentGeneration = Math.max(0, toInt(raw.contentGeneration ?? raw.content_generation, 0));
  return {
    sourceInstanceId,
    sourceSeq,
    seq: sourceSeq,
    operationId: String(raw.operationId || raw.operation_id || ''),
    entityType: String(raw.entityType || raw.entity_type || ''),
    entityId: String(raw.entityId || raw.entity_id || ''),
    op: String(raw.op || raw.operation || 'upsert'),
    payload,
    originInstanceId: String(raw.originInstanceId || raw.origin_instance_id
      || payload.originInstanceId || payload.origin_instance_id || sourceInstanceId),
    currentOwnerInstanceId: String(raw.currentOwnerInstanceId || raw.current_owner_instance_id
      || payload.currentOwnerInstanceId || payload.current_owner_instance_id || sourceInstanceId),
    contentGeneration,
  };
}

function entrySha(entry) {
  return crypto.createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

/** The deterministic seed operation id: sha256 over (pool, source, entity type, entity id, payload). */
function seedOperationId(poolId, sourceInstanceId, entry) {
  const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
  return crypto.createHash('sha256').update([
    poolId, sourceInstanceId, String(entry.entityType || ''), String(entry.entityId || ''),
    JSON.stringify(payload),
  ].join('\u0000')).digest('hex');
}

function parseEntryJson(text) {
  try {
    const parsed = JSON.parse(String(text || ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------------------------------------
 * PURE HELPERS OVER ONE OPEN HANDLE. Every one of these takes the handle `db` (plus its own
 * arguments) and reads NOTHING from the factory closure — no injected dependency, no live cursor, no
 * ensure-memory — so they live at module scope, shared by every store instance, and behave exactly as
 * they did as factory-local declarations. Their SQL text, transaction nesting and flush order are
 * unchanged: this is a hoist, not a rewrite.
 * -------------------------------------------------------------------------------------------- */

// --- configuration (the ACTUAL owner-pinned assignment row; never a caller-supplied copy) --------

/**
 * The local assignment, validated by the SHARED contract. A missing table, a corrupt ids column or
 * a row the contract refuses reads as NO configuration — never as a guessed one.
 */
function readConfig(db) {
  let row;
  try {
    row = db.prepare('SELECT * FROM population_assignment WHERE id = 1').get();
  } catch {
    return null; // expected: the hub-role DDL has not run — no configuration, no guess
  }
  if (!row) return null;
  // Both id lists come
  // from the shared contract, and the digest is over the AUTHORITY ids the row was WRITTEN with — a
  // local machine-id re-key (which only rewrites `coordinator_ids_json`) cannot move it.
  const storedIds = storedCoordinatorIds(row);
  if (!storedIds) return null;
  let assignment;
  try {
    assignment = validateAssignment({
      poolId: row.pool_id,
      authorityId: row.authority_id,
      revision: Number(row.authority_revision),
      coordinatorIds: storedIds.working,
    });
  } catch {
    return null;
  }
  return {
    assignment,
    revision: toInt(row.revision, 0),
    digest: assignmentDigest({ ...assignment, coordinatorIds: storedIds.authority }),
    primaryInstanceId: assignment.coordinatorIds[0],
    standbyInstanceId: assignment.coordinatorIds[1] || '',
  };
}

function readHubRole(db) {
  try {
    return db.prepare('SELECT * FROM hub_role WHERE id = 1').get() || null;
  } catch {
    return null; // expected: no hub-role table yet — an unconfigured box
  }
}

/** `{config, hubRole}` for one pool, or a coded refusal. `poolId` is validated on the raw value. */
function requireConfig(db, poolId, options = {}) {
  const pool = requireHistoryId(poolId, 'poolId');
  const config = readConfig(db);
  if (!config || config.assignment.poolId !== pool) {
    throw historyError('history_not_configured', `no owner-pinned population assignment for pool ${pool}`, { poolId: pool });
  }
  if (options.digest !== undefined && options.digest !== null && String(options.digest) !== config.digest) {
    throw historyError('population_assignment_mismatch', 'the presented assignment digest is not this machine\'s current one', {
      poolId: pool, expectedDigest: config.digest,
    });
  }
  return { config, hubRole: readHubRole(db) };
}

/**
 * Is THIS box a configured member of the pool? The OWNER-PINNED LOCAL ASSIGNMENT is the consent:
 * the owner pinned this box into the population, so the box journals its OWN history even when it is
 * an ordinary leaf — a leaf's `hub_role.enabled` is 0/NULL and it is not in `coordinatorIds`, and
 * neither fact makes its own local rows foreign. Membership is therefore "a valid local assignment
 * exists and this process knows its own instance id", and nothing else.
 *
 * The hub role's `enabled` flag is NOT membership: it gates only whether this box serves a role's
 * RECEIVING surface (see `assertApplyRole`, which applyUpload still enforces in full).
 */
function isPoolMember(box) {
  return !!box;
}

function assertPrimary(box, config) {
  if (box !== config.primaryInstanceId) {
    throw historyError('history_not_primary', `this box (${box}) is not the pool primary (${config.primaryInstanceId})`, {
      primaryInstanceId: config.primaryInstanceId,
    });
  }
}

/** The primary may receive foreign uploads only while its own role row says so. */
function assertApplyRole(hubRole) {
  if (!hubRole || Number(hubRole.enabled) !== 1) {
    throw historyError('history_role_not_enabled', 'this box is not an enabled hub role', { state: String(hubRole?.state || '') });
  }
  const state = String(hubRole.state || '');
  if (!APPLY_ROLE_STATES.includes(state)) {
    throw historyError('history_role_state', `hub role state ${state || 'unknown'} does not admit a population upload`, { state });
  }
}

// --- cursor rows -------------------------------------------------------------------------------

function readSourceRow(db, poolId, sourceInstanceId) {
  const row = db.prepare(
    'SELECT * FROM population_history_sources WHERE pool_id = ? AND source_instance_id = ?',
  ).get(poolId, sourceInstanceId);
  return row ? {
    lastSeq: toInt(row.last_seq, 0),
    seedPhase: String(row.seed_phase || ''),
    seedCursor: String(row.seed_cursor || ''),
    seedDone: Number(row.seed_done) === 1,
    storedBytes: toInt(row.stored_bytes, 0),
  } : null;
}

function writeSourceCursor(db, poolId, sourceInstanceId, patch = {}) {
  const current = readSourceRow(db, poolId, sourceInstanceId) || {
    lastSeq: 0, seedPhase: SEED_PHASES[0], seedCursor: '', seedDone: false, storedBytes: 0,
  };
  const next = { ...current, ...patch };
  db.prepare(`
    INSERT INTO population_history_sources (
      pool_id, source_instance_id, last_seq, seed_phase, seed_cursor, seed_done, stored_bytes, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pool_id, source_instance_id) DO UPDATE SET
      last_seq = excluded.last_seq,
      seed_phase = excluded.seed_phase,
      seed_cursor = excluded.seed_cursor,
      seed_done = excluded.seed_done,
      stored_bytes = excluded.stored_bytes,
      updated_at = excluded.updated_at
  `).run(
    poolId, sourceInstanceId, toInt(next.lastSeq, 0), String(next.seedPhase || SEED_PHASES[0]),
    String(next.seedCursor || ''), next.seedDone ? 1 : 0, Math.max(0, toInt(next.storedBytes, 0)), Date.now(),
  );
  return readSourceRow(db, poolId, sourceInstanceId);
}

function nextFanoutSeq(db, poolId) {
  const row = db.prepare(
    'SELECT COALESCE(MAX(fanout_seq), 0) AS seq FROM population_history_fanout WHERE pool_id = ?',
  ).get(poolId);
  return toInt(row?.seq, 0) + 1;
}

/** Coverage = the two indexed facts in `population-history-gaps.js`; no `MIN(source_seq) == 1`. */
function fanoutCoversJournal(db, poolId) {
  return gaps.journalIsCovered(db, poolId);
}

/**
 * Repair the fanout log from the JOURNAL in ONE write transaction: a box that captured its own rows
 * while it was NOT the primary minted no fanout mapping, so a freshly promoted primary's log starts
 * mid-journal and a receiver that holds nothing from it is refused `history_sequence_gap` forever.
 *
 * It runs ONLY when coverage GENUINELY fails (rows with no mapping) and only on the `afterSeq === 0`
 * first page of a receiver that holds nothing, so a cursor already mid-feed is never renumbered. The
 * rebuild is ORDER-PRESERVING — `(source_instance_id, source_seq)` ascending, which for one source is
 * exactly 1, 2, 3 … — because gaps are allowed but NEVER reordering (an older row must not follow a
 * newer one). A compaction that deletes a prefix together with its mappings stays COVERED, so it never
 * reaches here. Returns true when it rebuilt.
 */
function completeFanoutLog(db, poolId) {
  if (fanoutCoversJournal(db, poolId)) return false;
  inWriteTransaction(db, () => {
    db.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(poolId);
    db.prepare(`
      INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at)
        SELECT pool_id, ROW_NUMBER() OVER (ORDER BY source_instance_id, source_seq), source_instance_id, source_seq, ?
        FROM population_history_entries WHERE pool_id = ? ORDER BY source_instance_id, source_seq
    `).run(Date.now(), poolId);
  });
  return true;
}

// --- retention -----------------------------------------------------------------
//
// THE JOURNAL IS UNBOUNDED AND NO SAFE PRUNE COULD BE PROVEN FOR IT, so the escape
// hatch applies: the sweep below is scheduled on the same boot + 24 h path as `pruneSyncOutbox`,
// evaluates the retention rule, and REFUSES with its evidence. The three code facts behind that:
//
//  1. NO LOCAL CONSUMER CURSOR. The rule is "an entry may go only when every consumer's fanout has
//     passed it", and a primary cannot know that: `fanoutTo()` (lib/population-history.js) fetches
//     each recipient's position LIVE with `op:'cursor'` per dispatch and keeps it only in memory. The
//     one durable cursor table, `population_history_replicas`, is written by the RECEIVER
//     (`applyReplica`) and keyed by the primary it pulled FROM — on a primary it never holds a row
//     for the feed that primary produces.
//  2. THE RENUMBERING HAZARD IS GONE FROM THE SYMMETRIC CASE. Deleting a row and its mapping
//     TOGETHER keeps per-source counts equal, so `fanoutCoversJournal()` (no `MIN(source_seq) == 1`)
//     reports COVERED and the order-preserving `completeFanoutLog()` is never invoked. Unproven is the
//     ASYMMETRY a real sweep creates in TIME (a receiver mid-page, a mapping pruned before its entry) —
//     the durable per-recipient watermark that is still missing.
//  3. A FRESH CONSUMER STILL STARTS FROM `afterSeq: 0`, so a compacted prefix is served without a stall;
//     but no reader can prove a DELETED row was never needed by an unheard-from recipient, so the sweep
//     still refuses.
//
// The rule the sweep evaluates (older than the window AND beyond the newest N),
// expressed per (pool, source): `source_seq` is per source, so a pool-wide "newest N" would mix them.
const POPULATION_HISTORY_RETENTION_WINDOW_DAYS = 3;
const POPULATION_HISTORY_RETENTION_KEEP_PER_SOURCE = 20000;

/** An option value that may legitimately be 0 (the count cap), unlike `toInt`'s `|| default` idiom. */
function retentionIntOption(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  return Math.max(0, toInt(raw, fallback));
}

/** The window + the count cap, resolved once (options win over the constants; no env read here). */
function retentionWindowOf(options = {}) {
  const days = Math.max(1, retentionIntOption(options.retentionDays ?? options.retention_days, POPULATION_HISTORY_RETENTION_WINDOW_DAYS));
  const keepPerSource = retentionIntOption(options.keepPerSource ?? options.keep_per_source, POPULATION_HISTORY_RETENTION_KEEP_PER_SOURCE);
  return { days, keepPerSource, cutoff: Date.now() - days * 24 * 60 * 60 * 1000 };
}

/**
 * The retention rule as a PER-ROW predicate, so it stays testable while the sweep refuses to act on it:
 * an entry is a candidate for deletion when it is OLDER than the window (its own `created_at` — never
 * `delivered_at`, which this protocol does not use) AND BEYOND the newest `keepPerSource` rows of its
 * own source. `created_at = 0` means "age unknown" and is never a candidate. Read-only.
 */
function populationHistoryEntryDeletable(db, row = {}, options = {}) {
  const { keepPerSource, cutoff } = retentionWindowOf(options);
  const poolId = String(row.poolId ?? row.pool_id ?? '');
  const sourceInstanceId = String(row.sourceInstanceId ?? row.source_instance_id ?? '');
  const sourceSeq = toInt(row.sourceSeq ?? row.source_seq, 0);
  if (!poolId || !sourceInstanceId || sourceSeq <= 0) return false;
  const inlineCreatedAt = row.createdAt ?? row.created_at;
  const createdAt = inlineCreatedAt === undefined
    ? toInt(db.prepare(
      'SELECT created_at FROM population_history_entries WHERE pool_id = ? AND source_instance_id = ? AND source_seq = ?',
    ).get(poolId, sourceInstanceId, sourceSeq)?.created_at, 0)
    : toInt(inlineCreatedAt, 0);
  if (!(createdAt > 0) || !(createdAt < cutoff)) return false;
  const lastSeq = toInt(db.prepare(
    'SELECT last_seq FROM population_history_sources WHERE pool_id = ? AND source_instance_id = ?',
  ).get(poolId, sourceInstanceId)?.last_seq, 0);
  return sourceSeq <= lastSeq - keepPerSource;
}

/**
 * The scheduled sweep. It reads only the (tiny) per-source cursor table — never the payload table — and
 * returns the refusal with the numbers behind it. `pruned` is always 0: see the module comment above
 * for the three code facts. Flip this to a real DELETE only alongside a protocol change (a durable
 * per-recipient cursor, or a fanout log that tolerates a suffix).
 */
function prunePopulationHistoryRetention(db, options = {}) {
  const { days, keepPerSource, cutoff } = retentionWindowOf(options);
  ensurePopulationHistorySchema({ getDb: () => db });
  const overCap = db.prepare(`
    SELECT pool_id, source_instance_id, last_seq FROM population_history_sources
    WHERE last_seq > ? ORDER BY pool_id, source_instance_id
  `).all(keepPerSource).reduce((total, row) => total + Math.max(0, toInt(row.last_seq, 0) - keepPerSource), 0);
  return {
    ok: true,
    pruned: 0,
    skipped: 'journal_prefix_prune_unsafe',
    reason: 'a per-source journal cannot lose a prefix safely until a durable per-recipient watermark exists',
    retentionDays: days,
    retention_days: days,
    keepPerSource,
    keep_per_source: keepPerSource,
    cutoff,
    overCapSeqs: overCap,
    over_cap_seqs: overCap,
    proof: [
      'no_local_consumer_cursor: the primary fetches each recipient position live (op:cursor) and persists none; population_history_replicas is written by the receiver, keyed by the primary it pulled from',
      'pruned_prefix_is_asymmetric_in_time: MIN(fanout.source_seq)==1 was dropped from fanoutCoversJournal, so a symmetric prefix prune (row and mapping deleted together) is COVERED and never renumbers; what stays unproven is a receiver mid-page or a fanout row whose entry was pruned first (a durable per-recipient watermark)',
      'deleted_row_may_be_unclaimed: a row deleted below every heard-from cursor could still be needed by a recipient that has never been heard from, so the sweep must not delete until the marks are recorded',
    ],
  };
}

function readEntryByOperation(db, poolId, sourceInstanceId, operationId) {
  return db.prepare(`
    SELECT source_seq, entry_sha256, entry_json FROM population_history_entries
    WHERE pool_id = ? AND source_instance_id = ? AND operation_id = ?
  `).get(poolId, sourceInstanceId, String(operationId)) || null;
}

function readEntryBySeq(db, poolId, sourceInstanceId, sourceSeq) {
  return db.prepare(`
    SELECT source_seq, entry_sha256, entry_json FROM population_history_entries
    WHERE pool_id = ? AND source_instance_id = ? AND source_seq = ?
  `).get(poolId, sourceInstanceId, Number(sourceSeq)) || null;
}

/**
 * The ONE append used by every writer: source_seq allocation (`lastSeq + 1`, or a gap page's
 * sender-named seq) + the idempotency check on the operation id + (for a primary) the
 * same-transaction fanout mapping. Must be called inside a
 * transaction; a coded `history_identity_conflict` when the same operation id arrives with a
 * DIFFERENT body (a divergence that must never be silently absorbed).
 */
function appendEntry(db, poolId, sourceInstanceId, rawEntry, options = {}) {
  const entry = canonicalEntry(sourceInstanceId, 0, rawEntry);
  if (!entry.operationId) throw historyError('history_invalid', 'operationId is required', { field: 'operationId' });
  const existing = readEntryByOperation(db, poolId, sourceInstanceId, entry.operationId);
  if (existing) {
    const sourceSeq = toInt(existing.source_seq, 0);
    const stored = canonicalEntry(sourceInstanceId, sourceSeq, rawEntry);
    if (String(existing.entry_sha256) !== entrySha(stored)) {
      throw historyError('history_identity_conflict', `operation id ${entry.operationId} was already journaled with a different body`, {
        operationId: entry.operationId, sourceSeq,
      });
    }
    return { entry: parseEntryJson(existing.entry_json), sourceSeq, duplicate: true, fanoutSeq: null };
  }
  const source = readSourceRow(db, poolId, sourceInstanceId);
  const cursor = source ? source.lastSeq : 0;
  // `options.sourceSeq` is the seq the SENDER named (an inbound page may sit ABOVE a hole);
  // a box journaling its OWN capture passes nothing and allocates `lastSeq + 1` as before. Invariant: a
  // new row is never written at or below the cursor, so the cursor never moves backwards.
  const sourceSeq = options.sourceSeq === undefined ? cursor + 1 : requirePositiveSeqInt(options.sourceSeq, 'sourceSeq');
  if (sourceSeq <= cursor) {
    throw historyError('history_invalid', `source seq ${sourceSeq} is at or below this source's cursor ${cursor}`, { sourceInstanceId, sourceSeq });
  }
  const stored = canonicalEntry(sourceInstanceId, sourceSeq, rawEntry);
  const json = JSON.stringify(stored);
  db.prepare(`
    INSERT INTO population_history_entries (
      pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_sha256, entry_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(poolId, sourceInstanceId, sourceSeq, stored.operationId, stored.entityType, entrySha(stored), json, Date.now());
  writeSourceCursor(db, poolId, sourceInstanceId, {
    lastSeq: Math.max(cursor, sourceSeq),
    storedBytes: (source ? source.storedBytes : 0) + Buffer.byteLength(json, 'utf8'),
  });
  let fanoutSeq = null;
  if (options.fanout === true) {
    fanoutSeq = nextFanoutSeq(db, poolId);
    db.prepare(`
      INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(poolId, fanoutSeq, sourceInstanceId, sourceSeq, Date.now());
  }
  return { entry: stored, sourceSeq, duplicate: false, fanoutSeq };
}

/** Run `fn` as ONE IMMEDIATE transaction, or inline when the caller already owns one. */
function inWriteTransaction(db, fn) {
  if (db.inTransaction) return fn();
  return db.transaction(fn).immediate();
}

function createPopulationHistoryStore(deps = {}) {
  const {
    getCoreDb,
    getDomainDb = null,
    getTableDb = null,
    selfInstanceId = null,
    applySyncEntries = null,
    projectStartupTask = null,
    sessionContentGeneration = null,
    readFileSeedSources = null,
    featureEnabled = () => true,
    flushWal = () => {},
  } = deps;
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');

  // The process-wide ensure memory, keyed by the HANDLE OBJECT (like the hub-role and program
  // stores): a re-opened handle is ensured again, a burst of captures costs one DDL exec per handle.
  const _ensured = new WeakSet();

  function ensureHistory(db) {
    if (!db || _ensured.has(db)) return db;
    ensurePopulationHistorySchema({ getDb: () => db });
    _ensured.add(db);
    return db;
  }

  function handle() {
    const db = getCoreDb();
    if (!db || typeof db.prepare !== 'function') {
      throw historyError('no_core_handle', 'the core database handle is not open');
    }
    return ensureHistory(db);
  }

  function selfId() {
    const value = typeof selfInstanceId === 'function' ? selfInstanceId() : selfInstanceId;
    return String(value || '').trim();
  }

  const rearmTranscriptFiles = require('./population-history-rearm').createRearmTranscriptFiles({ handle, requireConfig, selfId, isPoolMember, historyError, inWriteTransaction, readSourceRow, writeSourceCursor, pendingFileCount, featureEnabled, flushWal, getTableDb, toInt });

  // --- ops: reads ---------------------------------------------------------------------------------

  /**
   * The STATUS: scalars plus a BOUNDED `replicas` vector of the cursors this box HOLDS per source.
   * A box with no assignment answers honestly with zeros and empty ids — a status read is never a
   * refusal, and it never starts work.
   *
   * `ownThrough` is ALWAYS this box's own local cursor. An OPTIONAL `sourceInstanceId` additionally
   * reports ONE other source's cursor as `sourceThrough` (0 when that source has no row yet): the
   * primary's receiver passes the id of the peer whose upload it just authenticated, to read back the
   * cursor it must ACK. That is a single POINT lookup — never a capture, never a scan.
   *
   * `replicas` is every `population_history_replicas` row this box holds for the pool:
   * `{ primaryInstanceId, lastSeq }`, ordered by `primary_instance_id`, from ONE indexed read bounded
   * by `REPLICA_VECTOR_CAP`. It is INDEPENDENT of the current assignment — a box that replicated an
   * old primary still holds that row after the assignment moves, and the switch's drain check reads
   * this vector to see that held cursor. `replicaThrough` stays the CURRENT primary's row, exactly as
   * before (a caller that wants only the current feed keeps its scalar).
   *
   * `retainedBytes` is the POOL TOTAL summed from the source-cursor rows (the primary holds foreign
   * sources too, so the local row alone would under-report). Its basis is stated explicitly:
   * `'encoded-journal'` — the logical UTF-8 length of the journaled entry payloads, NOT the operating
   * system's allocated file bytes and not a claim about the wire.
   */
  function status(args = {}) {
    const db = handle();
    const pool = requireHistoryId(args.poolId, 'poolId');
    // Validated on the RAW value, before any SQL: a malformed id is a refusal, never a query.
    const requested = readAlias(args, 'sourceInstanceId', 'source_instance_id', 'sourceInstanceId');
    const otherSourceId = requested === undefined ? null : requireHistoryId(requested, 'sourceInstanceId');
    const self = selfId();
    // The read-back DEFAULTS TO SELF, so `sourceInstanceId`/`sourceThrough` are always a matched pair
    // describing ONE source (this box when the caller names none).
    const resolvedSourceId = otherSourceId || self;
    const config = readConfig(db);
    const configured = !!config && config.assignment.poolId === pool;
    const source = configured && self ? readSourceRow(db, pool, self) : null;
    const other = configured && resolvedSourceId ? readSourceRow(db, pool, resolvedSourceId) : null;
    const replica = configured && config.primaryInstanceId
      ? db.prepare(
        'SELECT last_seq FROM population_history_replicas WHERE pool_id = ? AND primary_instance_id = ?',
      ).get(pool, config.primaryInstanceId)
      : null;
    // EVERY replica cursor this box holds for the pool, not only the current assignment's
    // primary. ONE indexed read (PRIMARY KEY (pool_id, primary_instance_id)), ordered, hard-capped.
    const replicas = configured
      ? db.prepare(`
        SELECT primary_instance_id, last_seq FROM population_history_replicas
        WHERE pool_id = ? ORDER BY primary_instance_id LIMIT ?
      `).all(pool, REPLICA_VECTOR_CAP).map((row) => ({
        primaryInstanceId: String(row.primary_instance_id),
        lastSeq: toInt(row.last_seq, 0),
      }))
      : [];
    const pending = configured && self
      ? toInt(db.prepare(`
        SELECT COUNT(*) AS n FROM population_history_file_seed
        WHERE pool_id = ? AND source_instance_id = ? AND state != 'ok'
      `).get(pool, self)?.n, 0)
      : 0;
    const retained = configured
      ? toInt(db.prepare(
        'SELECT COALESCE(SUM(stored_bytes), 0) AS n FROM population_history_sources WHERE pool_id = ?',
      ).get(pool)?.n, 0)
      : 0;
    return {
      ok: true,
      selfInstanceId: self,
      primaryInstanceId: configured ? config.primaryInstanceId : '',
      sourceInstanceId: resolvedSourceId,
      seedDone: source ? source.seedDone : false,
      seedPhase: source ? source.seedPhase : '',
      ownThrough: source ? source.lastSeq : 0,
      sourceThrough: other ? other.lastSeq : 0,
      replicaThrough: toInt(replica?.last_seq, 0),
      replicas,
      retainedBytes: retained,
      retainedBytesBasis: 'encoded-journal',
      pendingFiles: pending,
    };
  }

  function ownPage(args = {}) {
    const db = handle();
    const { config } = requireConfig(db, args.poolId);
    const self = selfId();
    if (!isPoolMember(self)) {
      throw historyError('history_not_configured', `this box (${self}) is not a member of pool ${config.assignment.poolId}`);
    }
    const afterSeq = Math.max(0, toInt(args.afterSeq ?? args.after_seq, 0));
    const limit = requirePageLimit(args.limit);
    const rows = db.prepare(`
      SELECT source_seq, entry_json FROM population_history_entries
      WHERE pool_id = ? AND source_instance_id = ? AND source_seq > ?
      ORDER BY source_seq LIMIT ?
    `).all(config.assignment.poolId, self, afterSeq, limit + 1);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const source = readSourceRow(db, config.assignment.poolId, self);
    return {
      ok: true,
      sourceInstanceId: self,
      // The echo the receiver checks against its own cursor. `entries` are strictly
      // increasing and each > afterSeq BY CONSTRUCTION (`source_seq > afterSeq ORDER BY source_seq`).
      afterSeq,
      entries: page.map((row) => ({
        sourceInstanceId: self,
        sourceSeq: toInt(row.source_seq, 0),
        entry: parseEntryJson(row.entry_json),
      })),
      more,
      seedDone: source ? source.seedDone : false,
      throughSeq: page.length ? toInt(page[page.length - 1].source_seq, 0) : afterSeq,
    };
  }

  /** The PRIMARY-only fanout page: ONE index-ordered join, a fixed <= limit row count, no scan. */
  function fanoutPage(args = {}) {
    const db = handle();
    const { config } = requireConfig(db, args.poolId);
    const self = selfId();
    assertPrimary(self, config);
    if (!isPoolMember(self)) {
      throw historyError('history_not_configured', `this box (${self}) is not a member of pool ${config.assignment.poolId}`);
    }
    const afterSeq = Math.max(0, toInt(args.afterSeq ?? args.after_seq, 0));
    const limit = requirePageLimit(args.limit);
    // OPTION C (the afterSeq === 0 first page of a receiver that holds NOTHING from this primary): if
    // this primary's fanout log does not cover its journal — the exact state a coordinator switch leaves
    // behind, because only `self === primary` mints a mapping — complete it from the journal BEFORE
    // serving. A receiver whose cursor is above 0 never takes this path, so no cursor already mid-feed
    // is ever renumbered. `fanoutPage` is one op of the single `populationHistoryMutate` OWNER action
    // (db/init/02.js; OP_META classifies it `kind: 'write'`, domain 'core'), which runs on the writable
    // core handle — so the rebuild belongs here and needs no separate mutating op.
    if (afterSeq === 0) completeFanoutLog(db, config.assignment.poolId);
    const rows = db.prepare(`
      SELECT f.fanout_seq, f.source_instance_id, f.source_seq, e.entry_json
      FROM population_history_fanout f
      JOIN population_history_entries e
        ON e.pool_id = f.pool_id
       AND e.source_instance_id = f.source_instance_id
       AND e.source_seq = f.source_seq
      WHERE f.pool_id = ? AND f.fanout_seq > ?
      ORDER BY f.fanout_seq LIMIT ?
    `).all(config.assignment.poolId, afterSeq, limit + 1);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const source = readSourceRow(db, config.assignment.poolId, self);
    return {
      ok: true,
      primaryInstanceId: self,
      // The echo (see `ownPage`); `fanout_seq > afterSeq ORDER BY fanout_seq` makes the
      // page strictly increasing, even after `completeFanoutLog` rebuilt the log in journal order.
      afterSeq,
      entries: page.map((row) => ({
        fanoutSeq: toInt(row.fanout_seq, 0),
        sourceInstanceId: String(row.source_instance_id),
        sourceSeq: toInt(row.source_seq, 0),
        entry: parseEntryJson(row.entry_json),
      })),
      more,
      seedDone: source ? source.seedDone : false,
      throughSeq: page.length ? toInt(page[page.length - 1].fanout_seq, 0) : afterSeq,
    };
  }

  // --- ops: capture -------------------------------------------------------------------------------

  /**
   * Append ONE locally-owned entry to this box's own source sequence. Called from
   * db.js's outbox hook INSIDE the producer's transaction, so it must be a NO-OP — never a throw —
   * for every non-capturable case: no owner-pinned assignment, a foreign source, a foreign owner, an
   * entity type the journal does not carry. The one thing it does refuse is a REAL divergence: the
   * same operation id arriving with a different body.
   */
  function captureOwn(args = {}) {
    const raw = args.entry && typeof args.entry === 'object' ? args.entry : null;
    if (!raw) return { ok: true, skipped: 'entry_missing', captured: false };
    const sourceInstanceId = String(raw.sourceInstanceId || raw.source_instance_id || '').trim();
    const ownerInstanceId = String(raw.currentOwnerInstanceId || raw.current_owner_instance_id || '').trim();
    const entityType = String(raw.entityType || raw.entity_type || '').trim();
    const self = selfId();
    if (!self) return { ok: true, skipped: 'self_unknown', captured: false };
    // ONLY this box's own local rows: a relayed foreign row is never re-emitted (no capture cycles).
    if (sourceInstanceId !== self) return { ok: true, skipped: 'foreign_source', captured: false };
    if (ownerInstanceId && ownerInstanceId !== self) return { ok: true, skipped: 'foreign_owner', captured: false };
    if (!SUPPORTED_ENTITY_TYPES.includes(entityType)) return { ok: true, skipped: 'unsupported_entity', captured: false };
    if (!String(raw.operationId || raw.operation_id || '')) return { ok: true, skipped: 'operation_id_missing', captured: false };
    const db = handle();
    const config = readConfig(db);
    if (!config) return { ok: true, skipped: 'not_configured', captured: false };
    if (args.poolId !== undefined && args.poolId !== null && String(args.poolId) !== config.assignment.poolId) {
      return { ok: true, skipped: 'pool_mismatch', captured: false };
    }
    if (!isPoolMember(self)) return { ok: true, skipped: 'not_population_node', captured: false };
    const pool = config.assignment.poolId;
    const result = inWriteTransaction(db, () => appendEntry(db, pool, self, raw, {
      // The SAME transaction also mints the pool-wide fanout order — but only where this box IS the
      // primary; a leaf/standby captures its own rows and nothing else.
      fanout: self === config.primaryInstanceId,
    }));
    flushWal();
    return {
      ok: true,
      captured: !result.duplicate,
      duplicate: result.duplicate,
      poolId: pool,
      sourceInstanceId: self,
      sourceSeq: result.sourceSeq,
      fanoutSeq: result.fanoutSeq,
    };
  }

  // --- ops: upload (primary receives ONE foreign source) -------------------------------------------

  /**
   * Validate ONE upload page WHOLE, before any effect. Returns the parsed plan.
   *
   * `afterSeq` is the cursor the SENDER paged from. When present the page is GAP-TOLERANT
   * — items only need be STRICTLY INCREASING and (> cursor, or a verified replay at or below it), since
   * a hole ABOVE the cursor is a pruned row the sender's echo vouches for. Without `afterSeq` (an old
   * sender) the exact `cursor + 1` rule stands.
   */
  function planUploadPage(db, config, sourceInstanceId, entries, afterSeq) {
    if (!Array.isArray(entries)) throw historyError('history_invalid', 'entries must be an array', { field: 'entries' });
    if (entries.length > MAX_PAGE) {
      throw historyError('history_page_too_large', `a page carries at most ${MAX_PAGE} entries`, { count: entries.length });
    }
    const pool = config.assignment.poolId;
    const cursor = (readSourceRow(db, pool, sourceInstanceId) || { lastSeq: 0 }).lastSeq;
    const gapMode = afterSeq !== undefined && afterSeq !== null;
    if (gapMode) {
      // The echo must name the cursor THIS reader answered with, else we cannot tell a pruned
      // row from a page we missed — refused whole-page, nothing written.
      gaps.checkEcho(afterSeq, cursor, 'upload_after_seq', `this reader's cursor for ${sourceInstanceId} is ${cursor}`, historyDetailError, historyError);
    }
    // Ids and sequence numbers are validated on their ORIGINAL values — no `String(...)`/`Number(...)`
    // coercion — and a value given twice under different aliases is refused (see readAlias). The whole
    // page is validated before ANY effect, so a page with one bad entry writes nothing at all.
    const prepared = entries.map((wrapper, index) => {
      const at = `entries[${index}]`;
      if (!wrapper || typeof wrapper !== 'object' || Array.isArray(wrapper)) {
        throw historyError('history_invalid', `entry ${index} must be an object`, { index });
      }
      const wrapperSource = requireHistoryId(
        readAlias(wrapper, 'sourceInstanceId', 'source_instance_id', `${at}.sourceInstanceId`), `${at}.sourceInstanceId`,
      );
      if (wrapperSource !== sourceInstanceId) {
        throw historyError('history_mixed_source', `entry ${index} names source ${wrapperSource}, not ${sourceInstanceId}`, { index });
      }
      const sourceSeq = requirePositiveSeqInt(readAlias(wrapper, 'sourceSeq', 'source_seq', `${at}.sourceSeq`), `${at}.sourceSeq`);
      const inner = wrapper.entry && typeof wrapper.entry === 'object' && !Array.isArray(wrapper.entry) ? wrapper.entry : null;
      if (!inner) throw historyError('history_invalid', `entry ${index} is missing its payload`, { index });
      const innerSource = requireHistoryId(
        readAlias(inner, 'sourceInstanceId', 'source_instance_id', `${at}.entry.sourceInstanceId`), `${at}.entry.sourceInstanceId`,
      );
      if (innerSource !== sourceInstanceId) {
        throw historyError('history_mixed_source', `entry ${index} payload names source ${innerSource}, not ${sourceInstanceId}`, { index });
      }
      const innerSeq = readAlias(inner, 'sourceSeq', 'seq', `${at}.entry.seq`);
      if (innerSeq !== undefined && requirePositiveSeqInt(innerSeq, `${at}.entry.seq`) !== sourceSeq) {
        throw historyError('history_invalid', `entry ${index} payload seq ${innerSeq} disagrees with its wrapper ${sourceSeq}`, { index });
      }
      const innerOwner = readAlias(inner, 'currentOwnerInstanceId', 'current_owner_instance_id', `${at}.entry.currentOwnerInstanceId`);
      if (innerOwner !== undefined && requireHistoryId(innerOwner, `${at}.entry.currentOwnerInstanceId`) !== sourceInstanceId) {
        throw historyError('history_self_upload', `entry ${index} is owned by ${innerOwner}, not its source ${sourceInstanceId}`, { index });
      }
      const entityType = readAlias(inner, 'entityType', 'entity_type', `${at}.entry.entityType`);
      if (typeof entityType !== 'string' || !SUPPORTED_ENTITY_TYPES.includes(entityType)) {
        throw historyError('history_unsupported_entity', `entry ${index} carries unsupported entity type ${String(entityType || '(none)')}`, { index, entityType: String(entityType || '') });
      }
      const rawOp = readAlias(inner, 'op', 'operation', `${at}.entry.op`);
      const op = rawOp === undefined ? 'upsert' : rawOp;
      if (typeof op !== 'string' || !SUPPORTED_OPS.includes(op)) {
        throw historyError('history_unsupported_entity', `entry ${index} carries unsupported op ${String(op)}`, { index, op: String(op) });
      }
      const operationId = requireHistoryId(
        readAlias(inner, 'operationId', 'operation_id', `${at}.entry.operationId`), `${at}.entry.operationId`,
      );
      const stored = canonicalEntry(sourceInstanceId, sourceSeq, { ...inner, op, entityType, operationId });
      return { sourceSeq, entry: stored, sha256: entrySha(stored) };
    });

    // Per-source continuity: a replay at or below the cursor must MATCH the journaled bytes; the gap
    // rule and its refusals live in the module. Neither mode tolerates a reordering.
    if (gapMode) {
      gaps.planGapUploadPage(prepared, sourceInstanceId, cursor, (seq) => readEntryBySeq(db, pool, sourceInstanceId, seq), historyError, historyDetailError);
      return { prepared, cursor };
    }
    prepared.sort((a, b) => a.sourceSeq - b.sourceSeq);
    let expected = cursor + 1;
    for (const item of prepared) {
      if (item.sourceSeq <= cursor) {
        const existing = readEntryBySeq(db, pool, sourceInstanceId, item.sourceSeq);
        if (!existing || String(existing.entry_sha256) !== item.sha256) {
          throw historyDetailError('history_entry_conflict', `replayed seq ${item.sourceSeq} does not match the journaled entry`, {
            check: existing ? 'upload_duplicate' : 'upload_duplicate_missing', sourceInstanceId, sourceSeq: item.sourceSeq,
          });
        }
        item.duplicate = true;
        continue;
      }
      if (item.sourceSeq !== expected) {
        throw historyDetailError('history_sequence_gap', `expected source seq ${expected}, got ${item.sourceSeq}`, {
          check: 'upload_gap', sourceInstanceId, sourceSeq: item.sourceSeq, expectedSeq: expected, actualSeq: item.sourceSeq,
        });
      }
      item.duplicate = false;
      expected = item.sourceSeq + 1;
    }
    return { prepared, cursor };
  }

  /**
   * The native apply: the whole group in ONE call, with the new source seq as the entry's `seq`.
   * `enforceContinuity:false` is deliberate — the new protocol already owns continuity (validated
   * against the journal cursor), and the legacy global outbox seq must not be reinterpreted as this
   * feed's namespace.
   */
  function nativeApply(sourceInstanceId, prepared) {
    if (typeof applySyncEntries !== 'function') {
      throw historyError('history_apply_refused', 'the native sync applier is not wired', { reason: 'apply_unavailable' });
    }
    const result = applySyncEntries({
      sourceInstanceId,
      enforceContinuity: false,
      entries: prepared.map((item) => ({ ...item.entry, sourceInstanceId, seq: item.sourceSeq })),
    });
    if (!result || result.ok !== true) {
      throw historyError('history_apply_refused', 'the native applier refused the page', {
        reason: String(result?.conflict?.reason || 'apply_refused'),
        upstream: result || null,
      });
    }
    return result;
  }

  function applyUpload(args = {}) {
    const db = handle();
    const { config, hubRole } = requireConfig(db, args.poolId, { digest: args.assignmentDigest ?? args.assignment_digest });
    const self = selfId();
    assertPrimary(self, config);
    assertApplyRole(hubRole);
    const sourceInstanceId = requireHistoryId(args.sourceInstanceId ?? args.source_instance_id, 'sourceInstanceId');
    if (sourceInstanceId === self) {
      throw historyError('history_self_upload', 'this box is the primary; its own rows are captured locally', { sourceInstanceId });
    }
    const pool = config.assignment.poolId;
    const { prepared, cursor } = planUploadPage(db, config, sourceInstanceId, args.entries, args.afterSeq ?? args.after_seq);
    let nativeResult = null;
    const committed = inWriteTransaction(db, () => {
      nativeResult = nativeApply(sourceInstanceId, prepared);
      for (const item of prepared) {
        if (item.duplicate) continue;
        // Append-only: the accepted entry is journaled ONCE, and the primary's fanout order gets its
        // mapping in this SAME transaction, so the standby can never see an entry the fanout missed.
        appendEntry(db, pool, sourceInstanceId, item.entry, { fanout: false, sourceSeq: item.sourceSeq });
        const fanoutSeq = nextFanoutSeq(db, pool);
        db.prepare(`
          INSERT INTO population_history_fanout (pool_id, fanout_seq, source_instance_id, source_seq, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(pool, fanoutSeq, sourceInstanceId, item.sourceSeq, Date.now());
      }
      return true;
    });
    flushWal();
    const applied = prepared.filter((item) => !item.duplicate).length;
    const throughSeq = prepared.length ? prepared[prepared.length - 1].sourceSeq : cursor;
    return {
      ok: true,
      poolId: pool,
      sourceInstanceId,
      throughSeq,
      applied,
      duplicate: prepared.length - applied,
      committed,
      native: nativeResult ? { applied: toInt(nativeResult.applied, 0) } : null,
    };
  }

  // --- ops: replica (standby / explicit offline reader) ---------------------------------------------

  function assertReplicaRole(self, config, hubRole) {
    if (self && self === config.standbyInstanceId) return;
    // An EXPLICIT offline replica reads the feed regardless of the hub role's `enabled` flag: choosing
    // `history_mode = 'offline'` IS the owner's decision to keep a read-only copy here, and `enabled`
    // only ever governed the role's serving surface. The local-assignment membership rule is the same
    // (requireConfig already refused a box with no owner-pinned assignment).
    if (hubRole && String(hubRole.history_mode || '') === 'offline') return;
    throw historyError('history_replica_refused', `this box (${self}) is neither the pool standby nor an explicit offline replica`, {
      standbyInstanceId: config.standbyInstanceId,
    });
  }

  function applyReplica(args = {}) {
    const db = handle();
    const { config, hubRole } = requireConfig(db, args.poolId, { digest: args.assignmentDigest ?? args.assignment_digest });
    const self = selfId();
    assertReplicaRole(self, config, hubRole);
    const primaryInstanceId = requireHistoryId(args.primaryInstanceId ?? args.primary_instance_id, 'primaryInstanceId');
    if (primaryInstanceId !== config.primaryInstanceId) {
      throw historyError('history_primary_mismatch', `this pool's primary is ${config.primaryInstanceId}, not ${primaryInstanceId}`, {
        primaryInstanceId: config.primaryInstanceId,
      });
    }
    const pool = config.assignment.poolId;
    const entries = Array.isArray(args.entries) ? args.entries : null;
    if (!entries) throw historyError('history_invalid', 'entries must be an array', { field: 'entries' });
    if (entries.length > MAX_PAGE) {
      throw historyError('history_page_too_large', `a page carries at most ${MAX_PAGE} entries`, { count: entries.length });
    }
    const replicaRow = db.prepare(
      'SELECT last_seq FROM population_history_replicas WHERE pool_id = ? AND primary_instance_id = ?',
    ).get(pool, primaryInstanceId);
    const replicaCursor = toInt(replicaRow?.last_seq, 0);
    // `afterSeq` present => GAP-TOLERANT — a HOLE above the cursor is a pruned mapping,
    // not a missed page, because the sender's echo vouches it paged from exactly our cursor. The page
    // must still be STRICTLY INCREASING in fanout_seq, and per source increasing above that cursor.
    const afterSeqRaw = args.afterSeq ?? args.after_seq;
    const gapMode = afterSeqRaw !== undefined && afterSeqRaw !== null;
    if (gapMode) {
      gaps.checkEcho(afterSeqRaw, replicaCursor, 'replica_after_seq', `this replica's cursor for ${primaryInstanceId} is ${replicaCursor}`, historyDetailError, historyError);
    }
    let expectedFanout = replicaCursor + 1;
    // WHOLE-page validation first: shape, ids, order and the closed type vocabulary; a page may legally
    // REPLAY entries at or below the cursor (verified duplicates, never blind ACKs). Nothing is applied
    // until every entry has been checked.
    let previousFanout = 0;
    const ordered = entries.map((wrapper, index) => {
      const at = `entries[${index}]`;
      if (!wrapper || typeof wrapper !== 'object' || Array.isArray(wrapper)) {
        throw historyError('history_invalid', `entry ${index} must be an object`, { index });
      }
      const fanoutSeq = requirePositiveSeqInt(readAlias(wrapper, 'fanoutSeq', 'fanout_seq', `${at}.fanoutSeq`), `${at}.fanoutSeq`);
      if (fanoutSeq <= previousFanout) {
        throw historyError('history_invalid', `entry ${index} is out of fanout order`, { index, fanoutSeq });
      }
      previousFanout = fanoutSeq;
      if (!gapMode && fanoutSeq >= expectedFanout && fanoutSeq !== expectedFanout) {
        throw historyDetailError('history_sequence_gap', `expected fanout seq ${expectedFanout}, got ${fanoutSeq}`, {
          check: 'replica_fanout_gap', fanoutSeq, expectedSeq: expectedFanout, actualSeq: fanoutSeq,
        });
      }
      if (fanoutSeq === expectedFanout) expectedFanout += 1;
      const sourceInstanceId = requireHistoryId(
        readAlias(wrapper, 'sourceInstanceId', 'source_instance_id', `${at}.sourceInstanceId`), `${at}.sourceInstanceId`,
      );
      const sourceSeq = requirePositiveSeqInt(readAlias(wrapper, 'sourceSeq', 'source_seq', `${at}.sourceSeq`), `${at}.sourceSeq`);
      const inner = wrapper.entry && typeof wrapper.entry === 'object' && !Array.isArray(wrapper.entry) ? wrapper.entry : null;
      if (!inner) throw historyError('history_invalid', `entry ${index} is missing its payload`, { index });
      // The closed vocabulary is checked BEFORE any effect: an entity type or an op this replica does
      // not know is refused whole-page, never journaled and never handed to the native applier.
      const entityType = readAlias(inner, 'entityType', 'entity_type', `${at}.entry.entityType`);
      if (typeof entityType !== 'string' || !SUPPORTED_ENTITY_TYPES.includes(entityType)) {
        throw historyError('history_unsupported_entity', `entry ${index} carries unsupported entity type ${String(entityType || '(none)')}`, { index, entityType: String(entityType || '') });
      }
      const rawOp = readAlias(inner, 'op', 'operation', `${at}.entry.op`);
      const op = rawOp === undefined ? 'upsert' : rawOp;
      if (typeof op !== 'string' || !SUPPORTED_OPS.includes(op)) {
        throw historyError('history_unsupported_entity', `entry ${index} carries unsupported op ${String(op)}`, { index, op: String(op) });
      }
      // A replica row whose payload names a DIFFERENT owner than its source is the same self-upload
      // shape the primary refuses: it is rejected here, before the native apply, not absorbed.
      const innerOwner = readAlias(inner, 'currentOwnerInstanceId', 'current_owner_instance_id', `${at}.entry.currentOwnerInstanceId`);
      if (innerOwner !== undefined && requireHistoryId(innerOwner, `${at}.entry.currentOwnerInstanceId`) !== sourceInstanceId) {
        throw historyError('history_self_upload', `entry ${index} is owned by ${innerOwner}, not its source ${sourceInstanceId}`, { index });
      }
      const innerSeq = readAlias(inner, 'sourceSeq', 'seq', `${at}.entry.seq`);
      if (innerSeq !== undefined && requirePositiveSeqInt(innerSeq, `${at}.entry.seq`) !== sourceSeq) {
        throw historyError('history_invalid', `entry ${index} payload seq ${innerSeq} disagrees with its wrapper ${sourceSeq}`, { index });
      }
      const stored = canonicalEntry(sourceInstanceId, sourceSeq, { ...inner, op, entityType });
      return { fanoutSeq, sourceInstanceId, sourceSeq, entry: stored, sha256: entrySha(stored) };
    });
    // Per-source continuity. OLD MODE: the exact `cursor + 1` frontier, `seen` holding it. GAP MODE
    // per source strictly increasing and above that cursor — a hole above the cursor is a pruned
    // row the echo vouched for, but a repeat or a reordering is refused, so an older version of a key
    // can never be applied over a newer one.
    if (gapMode) {
      const flags = gaps.planGapReplicaPage(
        ordered,
        (sourceId) => (readSourceRow(db, pool, sourceId) || { lastSeq: 0 }).lastSeq,
        (sourceId, seq) => readEntryBySeq(db, pool, sourceId, seq),
        historyError, historyDetailError,
      );
      for (const item of ordered) item.duplicate = flags.get(item.fanoutSeq) === true;
    } else {
      const seen = new Map();
      for (const item of ordered) {
        const cursor = seen.has(item.sourceInstanceId)
          ? seen.get(item.sourceInstanceId)
          : ((readSourceRow(db, pool, item.sourceInstanceId) || { lastSeq: 0 }).lastSeq);
        if (item.sourceSeq <= cursor) {
          const existing = readEntryBySeq(db, pool, item.sourceInstanceId, item.sourceSeq);
          if (!existing || String(existing.entry_sha256) !== item.sha256) {
            throw historyDetailError('history_entry_conflict', `replayed ${item.sourceInstanceId}#${item.sourceSeq} does not match the journaled entry`, {
              check: existing ? 'replica_duplicate' : 'replica_duplicate_missing', fanoutSeq: item.fanoutSeq, sourceSeq: item.sourceSeq, sourceInstanceId: item.sourceInstanceId,
            });
          }
          item.duplicate = true;
          continue;
        }
        if (item.sourceSeq !== cursor + 1) {
          throw historyDetailError('history_sequence_gap', `expected ${item.sourceInstanceId} seq ${cursor + 1}, got ${item.sourceSeq}`, {
            check: 'replica_source_gap', fanoutSeq: item.fanoutSeq,
            expectedSeq: cursor + 1, actualSeq: item.sourceSeq, sourceInstanceId: item.sourceInstanceId,
          });
        }
        item.duplicate = false;
        seen.set(item.sourceInstanceId, item.sourceSeq);
      }
    }
    // The SELF-APPLY comparison: this box's OWN rows are already journaled here. A page
    // that agrees with them is skipped (never re-applied over ourselves); a page that disagrees is a
    // 409 — a foreign copy never overwrites our own captured bytes.
    for (const item of ordered) {
      if (item.sourceInstanceId !== self) continue;
      const own = readEntryBySeq(db, pool, self, item.sourceSeq);
      if (!own || String(own.entry_sha256) !== item.sha256) {
        throw historyDetailError('history_entry_conflict', `the primary's copy of our own seq ${item.sourceSeq} does not match what this box captured`, {
          check: own ? 'replica_self' : 'replica_self_missing', fanoutSeq: item.fanoutSeq, sourceSeq: item.sourceSeq, sourceInstanceId: self,
        });
      }
    }
    const committed = inWriteTransaction(db, () => {
      // The native apply runs in the entries' ORIGINAL FANOUT ORDER — never regrouped per source,
      // which would reorder interleaved sources and change what the native applier observes (its own
      // per-source cursors, conflicts and side effects). Contiguous runs of the SAME source are
      // coalesced into one call and flushed when the source changes; a run of our OWN source is
      // skipped (already native-applied here), and duplicates never reach the applier at all.
      let runSource = null;
      let run = [];
      const flushRun = () => {
        if (run.length && runSource !== self) nativeApply(runSource, run);
        runSource = null;
        run = [];
      };
      for (const item of ordered) {
        if (item.duplicate) continue;
        // Same logical keys as the primary, NO fanout mapping on a replica: a leaf/standby must
        // never mint an order of its own (that is how a re-emission cycle starts).
        appendEntry(db, pool, item.sourceInstanceId, item.entry, { fanout: false, sourceSeq: item.sourceSeq });
        if (item.sourceInstanceId !== runSource) {
          flushRun();
          runSource = item.sourceInstanceId;
        }
        run.push(item);
      }
      flushRun();
      if (ordered.length) {
        db.prepare(`
          INSERT INTO population_history_replicas (pool_id, primary_instance_id, last_seq, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(pool_id, primary_instance_id) DO UPDATE SET
            last_seq = MAX(population_history_replicas.last_seq, excluded.last_seq),
            updated_at = excluded.updated_at
        `).run(pool, primaryInstanceId, ordered[ordered.length - 1].fanoutSeq, Date.now());
      }
      return true;
    });
    flushWal();
    const applied = ordered.filter((item) => !item.duplicate).length;
    return {
      ok: true,
      poolId: pool,
      primaryInstanceId,
      throughSeq: ordered.length ? ordered[ordered.length - 1].fanoutSeq : toInt(replicaRow?.last_seq, 0),
      applied,
      duplicate: ordered.length - applied,
      complete: !!args.complete,
      committed,
    };
  }

  // --- ops: bounded bootstrap -----------------------------------------------------------------------

  function pendingFileCount(db, pool, sourceInstanceId) {
    return toInt(db.prepare(`
      SELECT COUNT(*) AS n FROM population_history_file_seed
      WHERE pool_id = ? AND source_instance_id = ? AND state != 'ok'
    `).get(pool, sourceInstanceId)?.n, 0);
  }

  /** seed_done may only flip once no raw-file job is pending or faulted (criterion 8). */
  function settleSeed(db, pool, sourceInstanceId) {
    const source = readSourceRow(db, pool, sourceInstanceId);
    if (!source) return null;
    const metadataDone = source.seedPhase === 'files' || source.seedDone;
    if (!metadataDone || pendingFileCount(db, pool, sourceInstanceId) !== 0) return source;
    return writeSourceCursor(db, pool, sourceInstanceId, { seedDone: true, seedPhase: 'done' });
  }

  /**
   * ONE bounded keyset page per call (criterion 7): the row read and the capture happen in the SAME
   * owner transaction, so a producer capturing concurrently can never be interleaved with a stale
   * read, and the journal always holds the LATEST payload rather than an old array. Needs no
   * CTM_SYNC_PEERS and no network.
   */
  function seed(args = {}) {
    const db = handle();
    const { config } = requireConfig(db, args.poolId);
    const self = selfId();
    if (!self || !isPoolMember(self)) {
      throw historyError('history_not_configured', `this box (${self}) is not a member of pool ${config.assignment.poolId}`);
    }
    const pool = config.assignment.poolId;
    const limit = args.limit === undefined ? SEED_PAGE_LIMIT : requirePageLimit(args.limit);
    const outcome = inWriteTransaction(db, () => {
      const source = readSourceRow(db, pool, self) || writeSourceCursor(db, pool, self, {});
      if (source.seedDone) return { phase: 'done', cursor: '', captured: 0, duplicate: 0, done: true, pendingFiles: 0 };
      const phase = SEED_PHASES.includes(source.seedPhase) ? source.seedPhase : SEED_PHASES[0];
      if (phase === 'files') {
        const settled = settleSeed(db, pool, self);
        return {
          phase: 'files',
          cursor: '',
          captured: 0,
          duplicate: 0,
          done: !!settled?.seedDone,
          pendingFiles: pendingFileCount(db, pool, self),
        };
      }
      if (!featureEnabled(phase)) {
        // The existing per-kind kill switch still governs the bootstrap: a phase whose producer is
        // switched OFF is SKIPPED — never read, never captured — and the cursor advances past it, so
        // the seed can still reach done instead of stalling forever on data this box was told not to
        // sync. (`transcripts` governs the raw-file work list; see below.)
        const next = nextPhaseOf(phase);
        writeSourceCursor(db, pool, self, { seedPhase: next, seedCursor: '' });
        return {
          phase: next,
          cursor: '',
          captured: 0,
          duplicate: 0,
          skipped: phase,
          done: false,
          pendingFiles: pendingFileCount(db, pool, self),
        };
      }
      const page = readSeedPage({
        getTableDb, getDomainDb, projectStartupTask, sessionContentGeneration,
      }, { phase, cursor: source.seedCursor, limit, selfInstanceId: self });
      let captured = 0;
      let duplicate = 0;
      if (featureEnabled('transcripts')) {
        for (const job of page.fileJobs) {
          db.prepare(`
            INSERT OR IGNORE INTO population_history_file_seed
              (pool_id, source_instance_id, session_id, state, error, attempts, updated_at)
            VALUES (?, ?, ?, 'pending', '', 0, ?)
          `).run(pool, self, job, Date.now());
        }
      }
      for (const row of page.rows) {
        const result = appendEntry(db, pool, self, {
          ...row,
          operationId: seedOperationId(pool, self, row),
        }, { fanout: self === config.primaryInstanceId });
        if (result.duplicate) duplicate += 1;
        else captured += 1;
      }
      writeSourceCursor(db, pool, self, { seedPhase: page.nextPhase, seedCursor: page.nextCursor });
      const settled = page.nextPhase === 'files' ? settleSeed(db, pool, self) : null;
      return {
        phase: page.nextPhase,
        cursor: page.nextCursor,
        captured,
        duplicate,
        done: !!settled?.seedDone,
        pendingFiles: pendingFileCount(db, pool, self),
      };
    });
    flushWal();
    const source = readSourceRow(db, pool, self);
    const result = {
      ok: true,
      poolId: pool,
      sourceInstanceId: self,
      phase: outcome.phase,
      cursor: outcome.cursor,
      captured: outcome.captured,
      duplicate: outcome.duplicate,
      pendingFiles: toInt(outcome.pendingFiles, 0),
      done: !!outcome.done,
      seedDone: !!(source && source.seedDone),
    };
    // A truthful diagnostic, present ONLY when this call actually skipped a switched-off phase: the
    // caller can see exactly which entity kind it passed over instead of inferring it from the phase.
    if (outcome.skipped !== undefined) result.skipped = outcome.skipped;
    return result;
  }

  /**
   * ONE raw-file job per call (criterion 8). A job that FAILED is still outstanding: `fault` rows are
   * served too, so a persisted read failure is retried instead of silently parking the session
   * forever. The order is `attempts ASC, session_id ASC` — the least-attempted job first — so a single
   * permanently-failing session cannot starve the others behind it.
   *
   * THE JOB CARRIES ITS OWN DESCRIPTORS. The session's transcript FILES are read here — inside the
   * owner, through the injected `readFileSeedSources` — and returned on the job as plain metadata
   * (`files`), because the driver that runs the copy lives OUTSIDE the owner and cannot run raw SQL
   * against the main thread's tables. No chunk bytes, no payloads: only the exact provenance paths and
   * the session's generation/origin the writer must preserve.
   *
   * A MISSING or THROWING reader is a NAMED refusal — never an empty `files` array reported as a
   * successful job, which would silently mark a session seeded with nothing copied. The pending row is
   * left untouched, so the job stays outstanding and retryable.
   */
  function nextFileSeed(args = {}) {
    const db = handle();
    const { config } = requireConfig(db, args.poolId);
    const self = selfId();
    const row = db.prepare(`
      SELECT session_id, state, attempts FROM population_history_file_seed
      WHERE pool_id = ? AND source_instance_id = ? AND state IN ('pending', 'fault')
      ORDER BY attempts ASC, session_id ASC LIMIT 1
    `).get(config.assignment.poolId, self);
    const sessionId = row ? String(row.session_id) : null;
    let files = [];
    if (sessionId) {
      if (typeof readFileSeedSources !== 'function') {
        throw historyError('history_file_sources_unavailable', 'no owner-side file-seed source reader is wired for this store', {
          sessionId,
        });
      }
      let read;
      try {
        read = readFileSeedSources(sessionId);
      } catch (error) {
        throw historyError('history_file_sources_unavailable', `reading the session's file descriptors failed: ${String(error?.message || error)}`, {
          sessionId, cause: String(error?.code || ''),
        });
      }
      if (!Array.isArray(read)) {
        throw historyError('history_file_sources_unavailable', 'the file-seed source reader did not return an array', { sessionId });
      }
      files = read.map((descriptor, index) => fileSeedDescriptor(descriptor, sessionId, index));
    }
    return {
      ok: true,
      poolId: config.assignment.poolId,
      job: row
        ? {
          sessionId, state: String(row.state), attempts: toInt(row.attempts, 0),
          retry: String(row.state) === 'fault', files,
        }
        : null,
      pendingFiles: pendingFileCount(db, config.assignment.poolId, self),
    };
  }

  /**
   * Record ONE raw-file job's outcome. `fault` persists a REAL failure (its message) so the job
   * stays retryable and the seed cannot report done — a failed read is never silently "complete".
   */
  function finishFileSeed(args = {}) {
    const db = handle();
    const { config } = requireConfig(db, args.poolId);
    const self = selfId();
    const sessionId = String(args.sessionId ?? args.session_id ?? '').trim();
    if (!sessionId) throw historyError('history_invalid', 'sessionId is required', { field: 'sessionId' });
    const state = String(args.state || '');
    if (!FILE_SEED_STATES.includes(state) || state === 'pending') {
      throw historyError('history_invalid', 'state must be ok or fault', { field: 'state', state });
    }
    const error = state === 'fault' ? String(args.error || 'file_seed_failed') : '';
    const pool = config.assignment.poolId;
    const outcome = inWriteTransaction(db, () => {
      const existing = db.prepare(`
        SELECT state FROM population_history_file_seed
        WHERE pool_id = ? AND source_instance_id = ? AND session_id = ?
      `).get(pool, self, sessionId);
      if (!existing) throw historyError('history_invalid', `no file-seed job for session ${sessionId}`, { sessionId });
      db.prepare(`
        UPDATE population_history_file_seed
        SET state = ?, error = ?, attempts = attempts + 1, updated_at = ?
        WHERE pool_id = ? AND source_instance_id = ? AND session_id = ?
      `).run(state, error, Date.now(), pool, self, sessionId);
      return settleSeed(db, pool, self);
    });
    flushWal();
    return {
      ok: true,
      poolId: pool,
      sessionId,
      state,
      error,
      seedDone: !!(outcome && outcome.seedDone),
      pendingFiles: pendingFileCount(db, pool, self),
    };
  }

  const OPS = {
    status,
    seed,
    captureOwn,
    ownPage,
    fanoutPage,
    applyUpload,
    applyReplica,
    nextFileSeed,
    finishFileSeed, rearmTranscriptFiles,
  };

  function mutate(op, args = {}) {
    const fn = OPS[String(op || '')];
    if (!fn) {
      throw historyError('history_unknown_op', `unknown population-history op: ${op}`, { op: String(op || '') });
    }
    return fn(args || {});
  }

  /** The cheap configuration probe db.js's producer feature condition needs (one point-read). */
  function assignmentPresent() {
    try {
      return !!readConfig(handle());
    } catch {
      return false;
    }
  }

  return { mutate, ops: POPULATION_HISTORY_OPS, ensureOnce: ensureHistory, assignmentPresent, selfInstanceId: selfId };
}

module.exports = {
  createPopulationHistoryStore,
  POPULATION_HISTORY_OPS,
  POPULATION_HISTORY_TABLES,
  SUPPORTED_ENTITY_TYPES,
  SEED_PHASES,
  SEED_PAGE_LIMIT, REARM_DEFAULT_LIMIT, REARM_MAX_LIMIT, REARM_TRANSCRIPT_ENTITY_TYPES,
  FILE_SEED_STATES,
  APPLY_ROLE_STATES,
  BUSINESS_STATUS,
  POPULATION_HISTORY_RETENTION_WINDOW_DAYS,
  POPULATION_HISTORY_RETENTION_KEEP_PER_SOURCE,
  populationHistoryEntryDeletable,
  prunePopulationHistoryRetention,
  canonicalEntry, entrySha, completeFanoutLog, // the store's own hashing/fanout, reused by lib/core-db-shrink.js
};

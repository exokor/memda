'use strict';

// LATEST-PER-KEY compaction of the population-history journal.
//
// WHY THIS IS A SEPARATE MODULE. The store (`population-history-store.js`) owns the protocol ops and
// is at its size budget; the compaction rule is self-contained and has its own read shape. The store
// routes the three owner ops (`compactionStatus`, `compactionCandidates`, `compactBatch`) through
// `populationHistoryMutate` and calls the async DRIVER `runCompactionSweep` with its own `callOwner`
// bridge; the caller (`server/parts/47-refresh-session.js`) invokes the driver on the refresh timer.
//
// THE PRODUCTION LESSON THIS SHAPE OBEYS. A retention sweep that ran its whole batch
// loop inside ONE db-owner mutation held the core writer for minutes and every other core write
// timed out. Therefore EVERY unit of work here is ONE SHORT owner call — and "short" is a hard bound,
// not a hope: `compactionCandidates` scans at most `maxScanRows` (default 2000) of ONE descending
// seq window and returns a cursor, so its cost does NOT grow with the source even on a journal of
// millions of rows per source:
//   * `compactionCandidates` scans ≤ `maxScanRows` rows of one `source_seq < beforeSourceSeq` window
//     (PRIMARY-KEY index, bounded PREFIX of `entry_json`) and returns `{ rows, nextBeforeSeq,
//     exhausted, seen }`;
//   * `compactBatch` deletes at most `rows.length` rows in ONE transaction;
//   * `runCompactionSweep` carries `{ beforeSourceSeq, seen }` per source across calls, yields
//     (`setImmediate`) between calls, and stops at `budgetMs`.
// No predicate here walks the 1.3 MB overflow payloads (`entry_json`): the scan is driven by the
// entries PRIMARY KEY `(pool_id, source_instance_id, source_seq)` and reads only a bounded PREFIX of
// the payload to recover the compaction key (see `KEY_PREFIX_BYTES`). `EXPLAIN QUERY PLAN` on
// `SCAN_SQL` proves the index.
//
// THE NEWEST-SEQ-PER-KEY MAP IS THE DRIVER'S (`seen`). Scanning DESCENDING guarantees a key's NEWEST
// row is met before any of its older rows, so the accumulator the rule needs (the facts about rows
// already met, which are all strictly newer) can be carried across calls as plain JSON — it will cross
// the db-owner message port with the op. `seen` is a serialisable object `{ [key]: { seq, manifest,
// shas } }`: `seq` is the newest seq met for the key, `manifest` whether a `transcript_manifest` was
// met, `shas` the distinct `transcript_file` versions met.
//
// WHAT A CANDIDATE IS. A row is deletable iff a NEWER row (higher `source_seq`) exists in the
// same `(pool_id, source_instance_id, entity_type, compaction_key)` AND the row is older than
// `MIN_COMPACTION_LAG_MS = 24 h`. `compaction_key` is the entry's `entityId`, EXCEPT transcript rows,
// whose key is the SESSION (`agentSessionId`) and which are superseded by any newer `transcript_file`
// VERSION (a different `payload.sha256`) or by any `transcript_manifest` for that session. The LATEST
// row per key is NEVER a candidate (a fresh consumer reading from 0 still needs it).

const { retentionReleased } = require('../core-db-retention');
// The capability NAME has ONE definition, imported here so the gate and this build's
// advertised set can never drift. That definition lives in a require-free leaf
// (lib/storage/population-history-capabilities.js), NOT lib/population-history.js — importing from
// there closed the cycle db/init/02.js -> this file -> population-history.js ->
// instance-identity-access.js -> db.js -> db/init/02.js that dependency-lint refuses.
const { GAPS_CAPABILITY } = require('./population-history-capabilities');

/** Superseded rows younger than this are kept, whatever their key — the tombstone horizon
 *  Kafka keeps for a consumer that lagged past a delete. */
const MIN_COMPACTION_LAG_MS = 24 * 60 * 60 * 1000;

/** Every roster member must advertise this before compaction may run (the reader seam). */
// GAPS_CAPABILITY is imported above — never a second literal.

// The CARRIED `seen` map (newest seq per key) is an object the driver sends to the
// db-owner op on EVERY batch, and it grows with every distinct key in a source. On a multi-GB
// production journal that is a large object to serialize, send and re-parse while the writer is held, and
// the cost grows across the sweep. Capping it is SAFE because `seen` is only a KEEP list: a row whose
// key is ABSENT from `seen` is never superseded (see `compactionCandidates` — `if (!prev) superseded =
// false // the newest row for this key`), so dropping keys can only make a batch delete LESS, never
// delete a row it should keep. 20k keys is far above a normal pool's sugar; the cap only bites on a
// pathological source, where a periodic reset costs one re-scan of the keys it drops, not correctness.
const MAX_SEEN_KEYS = 20000;

/** The two epoch columns a caller may pass instead of `released`/`released:false` options. */
const TRANSCRIPT_FILE = 'transcript_file';
const TRANSCRIPT_MANIFEST = 'transcript_manifest';

/**
 * How many bytes of `entry_json` the scan materializes per row. The compaction key (`entityId`,
 * top-level) is written BEFORE `payload`, and the transcript fields the rule needs
 * (`payload.agentSessionId`, `payload.sha256`) are written before the ~1 MiB inline `payload.chunk.b64`,
 * so the head holds every field this module reads. A head the field scan cannot resolve (a value cut
 * off by the bound, or an unexpected field order) falls back to the single row's full payload — the
 * fallback keeps the read CORRECT, the bound keeps it CHEAP. Measured on a 4,000-row fixture with 40
 * × 1.3 MB rows: prefix read 50 ms vs full-payload read 128 ms (`substr` never touches overflow pages).
 */
const KEY_PREFIX_BYTES = 4096;

// The HARD bound on a single candidate call's read. One owner call scans at most
// this many rows of one descending `source_seq` window — its cost is O(maxScanRows), independent of
// the source size. 2000 rows × a 4 KiB prefix is ~8 MiB of principal reads, tens of ms.
const DEFAULT_MAX_SCAN_ROWS = 2000;
const MAX_SCAN_ROWS = 10000;

const MAX_CANDIDATE_LIMIT = 10000;

const ID_RE = /^\S{1,160}$/;

function toInt(value, fallback = 0) {
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
}

function boundedId(value) {
  const id = String(value === undefined || value === null ? '' : value);
  return ID_RE.test(id) ? id : '';
}

function positiveSafeInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * The FIRST JSON string value under `"<name>":"…"` in a text fragment. A PREFIX of `entry_json` is
 * not valid JSON, so `JSON.parse` cannot read it; this tolerant scan finds the field the canonical
 * writer puts EARLY (top-level `entityId`, and the leading `payload` strings). Ids and sha256 digests
 * carry no quotes or escapes, so the simple pattern is exact for every value this module asks for.
 * Returns null when the name is absent or its value was cut off by the prefix bound.
 */
function firstJsonString(text, name) {
  const source = String(text || '');
  const needle = `"${name}":"`;
  const start = source.indexOf(needle);
  if (start < 0) return null;
  const from = start + needle.length;
  const end = source.indexOf('"', from);
  return end < 0 ? null : source.slice(from, end);
}

/** The compaction group a row belongs to. Transcript rows group by SESSION; all others by the
 *  `(entity_type, entity_id)` pair. `\u0000` cannot appear in a validated id, so the join is exact. */
function groupKeyOf(type, entityId, sessionId) {
  if (type === TRANSCRIPT_FILE || type === TRANSCRIPT_MANIFEST) {
    return `tx\u0000${sessionId || entityId}`;
  }
  return `${type}\u0000${entityId}`;
}

function isTranscriptRow(type) {
  return type === TRANSCRIPT_FILE || type === TRANSCRIPT_MANIFEST;
}

/**
 * The scan. Driven by the entries PRIMARY KEY via `source_seq < ? ORDER BY source_seq DESC LIMIT ?` —
 * `EXPLAIN QUERY PLAN` reports `SEARCH population_history_entries USING INDEX
 * sqlite_autoindex_population_history_entries_1 (pool_id=? AND source_instance_id=? AND source_seq<?)`,
 * never a full table SCAN. `LIMIT maxScanRows` caps one call's read; DESCENDING means a
 * key's newest row is always met before its older rows, so the carried `seen` map is exact.
 * `substr(entry_json, 1, KEY_PREFIX_BYTES)` bounds the payload read so a 1.3 MB inline chunk is never
 * materialized for a key that sits before it.
 */
const SCAN_SQL = `
  SELECT source_seq AS seq, entity_type AS type, created_at AS at,
         substr(entry_json, 1, ${KEY_PREFIX_BYTES}) AS head
  FROM population_history_entries
  WHERE pool_id = ? AND source_instance_id = ? AND source_seq < ?
  ORDER BY source_seq DESC
  LIMIT ?
`;

const FULL_ROW_SQL = `
  SELECT entry_json FROM population_history_entries
  WHERE pool_id = ? AND source_instance_id = ? AND source_seq = ?
`;

/**
 * The compaction key fields of ONE scanned row: `{ entityId, sessionId, sha256 }`. Read from the
 * bounded head; only when the head cannot resolve a field this rule needs does the row's FULL payload
 * get parsed (once). `db` is the open core handle (needed only for the fallback read).
 */
function keyFieldsOf(db, poolId, sourceInstanceId, row) {
  const head = String(row.head || '');
  const type = String(row.type || '');
  let entityId = firstJsonString(head, 'entityId');
  let sessionId = isTranscriptRow(type) ? firstJsonString(head, 'agentSessionId') : null;
  let sha256 = isTranscriptRow(type) ? firstJsonString(head, 'sha256') : null;
  const needsFull = entityId === null || (isTranscriptRow(type) && (sessionId === null || sha256 === null));
  if (needsFull) {
    const full = db.prepare(FULL_ROW_SQL).get(poolId, sourceInstanceId, Number(row.seq));
    let parsed = null;
    try {
      parsed = JSON.parse(String((full && full.entry_json) || ''));
    } catch {
      parsed = null; // expected: a corrupt payload is "no key", never a throw inside a sweep
    }
    if (parsed && typeof parsed === 'object') {
      const payload = parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : {};
      if (entityId === null) entityId = String(parsed.entityId || '');
      if (isTranscriptRow(type)) {
        if (sessionId === null) sessionId = String(payload.agentSessionId || '');
        if (sha256 === null) sha256 = String(payload.sha256 || '');
      }
    }
  }
  return { entityId: entityId || '', sessionId: sessionId || '', sha256: sha256 || '' };
}

/**
 * Normalise a `seen` map off the wire (a plain JSON object) into the shape this rule appends to:
 * `{ [key]: { seq, manifest, shas: [] } }`. A malformed entry is dropped rather than trusted.
 */
function normalizeSeen(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(raw)) {
    const entry = raw[key];
    if (!entry || typeof entry !== 'object') continue;
    out[key] = {
      seq: toInt(entry.seq, 0),
      manifest: entry.manifest ? 1 : 0,
      shas: Array.isArray(entry.shas) ? entry.shas.filter((sha) => typeof sha === 'string') : [],
    };
  }
  return out;
}

/**
 * ONE bounded window of candidates for ONE source — ≤ `maxScanRows` rows read, ≤ `limit` candidates
 * returned. Scans `source_seq < beforeSourceSeq ORDER BY source_seq DESC LIMIT maxScanRows` (PK index;
 * bounded `entry_json` prefix), so the cost of a call does NOT grow with the source.
 *
 * The newest-seq-per-key map (`seen`) is carried ACROSS calls by the driver: descending order meets a
 * key's newest row before its older rows, so a row is superseded iff its group is already in `seen`.
 * `seen` is a plain, JSON-serialisable object — it is passed through the db-owner port.
 *
 * Returns `{ ok, poolId, sourceInstanceId, rows, nextBeforeSeq, exhausted, seen, scanned }`:
 *   * `rows` — superseded, older-than-lag rows (ascending by seq), at most `limit`;
 *   * `nextBeforeSeq` — pass back as `beforeSourceSeq` to continue strictly below this window;
 *   * `exhausted` — true once the window was not full (no more rows remain below);
 *   * `scanned` — rows read this call (the bound the test counts).
 *
 * Options: `{ poolId, sourceInstanceId, beforeSourceSeq = +∞, maxScanRows = 2000, limit = maxScanRows,
 * now = Date.now(), minLagMs = MIN_COMPACTION_LAG_MS, seen = {} }`.
 */
function compactionCandidates(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db handle is required');
  const poolId = boundedId(options.poolId);
  const sourceInstanceId = boundedId(options.sourceInstanceId);
  if (!poolId) throw new TypeError('poolId is required');
  if (!sourceInstanceId) throw new TypeError('sourceInstanceId is required');
  const beforeSourceSeq = positiveSafeInt(options.beforeSourceSeq, Number.MAX_SAFE_INTEGER);
  const maxScanRows = Math.min(MAX_SCAN_ROWS, positiveSafeInt(options.maxScanRows, DEFAULT_MAX_SCAN_ROWS));
  const limit = Math.min(maxScanRows, MAX_CANDIDATE_LIMIT, positiveSafeInt(options.limit, maxScanRows));
  const now = Number.isSafeInteger(options.now) ? options.now : Date.now();
  const minLagMs = Number.isSafeInteger(options.minLagMs) && options.minLagMs >= 0 ? options.minLagMs : MIN_COMPACTION_LAG_MS;
  const cutoff = now - minLagMs;
  const seen = normalizeSeen(options.seen);

  const window = db.prepare(SCAN_SQL).all(poolId, sourceInstanceId, beforeSourceSeq, maxScanRows);

  const candidates = [];
  let consumed = 0;
  let nextBeforeSeq = beforeSourceSeq;
  for (const row of window) {
    const type = String(row.type || '');
    const fields = keyFieldsOf(db, poolId, sourceInstanceId, row);
    const key = groupKeyOf(type, fields.entityId, fields.sessionId);
    const prev = seen[key];
    let superseded;
    if (!prev) {
      superseded = false; // the newest row for this key — kept
    } else if (isTranscriptRow(type)) {
      // Superseded by any newer transcript VERSION (a different sha) or any newer manifest.
      superseded = prev.manifest === 1 || prev.shas.some((sha) => sha !== fields.sha256);
    } else {
      superseded = true; // a newer row with the same (entity_type, entity_id) exists
    }
    // Record this row as a "newer fact" for the older rows that follow (descending scan).
    const acc = prev || { seq: toInt(row.seq, 0), manifest: 0, shas: [] };
    if (type === TRANSCRIPT_MANIFEST) acc.manifest = 1;
    else if (type === TRANSCRIPT_FILE && fields.sha256 && !acc.shas.includes(fields.sha256)) acc.shas.push(fields.sha256);
    seen[key] = acc;
    const createdAt = toInt(row.at, 0);
    if (superseded && createdAt > 0 && createdAt < cutoff) {
      candidates.push({ sourceSeq: toInt(row.seq, 0), entityType: type });
    }
    consumed += 1;
    nextBeforeSeq = toInt(row.seq, nextBeforeSeq);
    if (candidates.length >= limit) break; // stop early; `seen` already carries this row
  }
  candidates.sort((a, b) => a.sourceSeq - b.sourceSeq);
  return {
    ok: true,
    poolId,
    sourceInstanceId,
    rows: candidates,
    nextBeforeSeq,
    exhausted: consumed === window.length && window.length < maxScanRows,
    seen,
    scanned: consumed,
  };
}

const DELETE_ENTRY_SQL = `
  DELETE FROM population_history_entries
  WHERE pool_id = ? AND source_instance_id = ? AND source_seq = ?
`;
const DELETE_FANOUT_SQL = `
  DELETE FROM population_history_fanout
  WHERE pool_id = ? AND source_instance_id = ? AND source_seq = ?
`;

/**
 * Delete the given entries AND their fanout rows in ONE transaction. Each delete is a
 * primary-key point delete (composite PK / UNIQUE), so the transaction is O(rows) short statements —
 * no scan, no unindexed predicate. The fanout row is deleted FIRST because it carries the FK to the
 * entry (deleting the entry first would trip `foreign_keys` when it is on).
 *
 * The ONE release switch gates every deletion. With the hold set this returns
 * `{ deleted: 0, skipped: 'retention_not_released' }` and touches nothing.
 *
 * Options: `{ poolId, sourceInstanceId, rows: [{ sourceSeq }], released }`. Returns
 * `{ ok, deleted, fanoutDeleted }` or `{ ok, deleted: 0, skipped: 'retention_not_released' }`.
 */
function compactBatch(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db handle is required');
  const poolId = boundedId(options.poolId);
  const sourceInstanceId = boundedId(options.sourceInstanceId);
  if (!poolId) throw new TypeError('poolId is required');
  if (!sourceInstanceId) throw new TypeError('sourceInstanceId is required');
  if (!retentionReleased({ released: options.released })) {
    return { ok: true, deleted: 0, fanoutDeleted: 0, skipped: 'retention_not_released' };
  }
  const rows = Array.isArray(options.rows) ? options.rows : [];
  const seqs = [];
  for (const row of rows) {
    const seq = toInt(row && (row.sourceSeq ?? row.source_seq), 0);
    if (seq > 0) seqs.push(seq);
  }
  if (!seqs.length) return { ok: true, deleted: 0, fanoutDeleted: 0 };
  const delEntry = db.prepare(DELETE_ENTRY_SQL);
  const delFanout = db.prepare(DELETE_FANOUT_SQL);
  let deleted = 0;
  let fanoutDeleted = 0;
  db.transaction(() => {
    for (const seq of seqs) {
      fanoutDeleted += delFanout.run(poolId, sourceInstanceId, seq).changes || 0;
      deleted += delEntry.run(poolId, sourceInstanceId, seq).changes || 0;
    }
  })();
  return { ok: true, deleted, fanoutDeleted };
}

/**
 * Incident rule: ONE bounded batch of the sweep as ONE db-owner call — the
 * transport shape the outbox drain uses. It scans at most `maxScanRows` rows of ONE descending
 * `source_seq` window, deletes the ≤ `limit` superseded rows it found, and returns the NEXT cursor
 * (`nextBeforeSeq`, `seen`) so the caller (the server scheduler) resumes exactly where this call
 * stopped. It REUSES `compactionCandidates` + `compactBatch` verbatim — this only composes them into
 * a single round trip, so the caller never holds the core writer across two owner calls per window.
 *
 * `seen` is the newest-seq-per-key map the rule carries (see `compactionCandidates`); it arrives and
 * leaves as a plain JSON object, which is what crosses the db-owner message port.
 *
 * With the release hold unset this deletes nothing and reports `skipped:'retention_not_released'`
 * WITHOUT advancing the cursor (the caller must not skip a window it never scanned).
 *
 * Options: `{ poolId, sourceInstanceId, beforeSourceSeq = +∞, maxScanRows = 2000, limit = maxScanRows,
 * now = Date.now(), minLagMs = MIN_COMPACTION_LAG_MS, seen = {}, released }`. Returns
 * `{ ok, poolId, sourceInstanceId, deleted, fanoutDeleted, nextBeforeSeq, exhausted, seen, scanned }`
 * (or `{ ok, deleted: 0, skipped:'retention_not_released', nextBeforeSeq, exhausted:true }`).
 */
function compactionBatchCall(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db handle is required');
  const poolId = boundedId(options.poolId);
  const sourceInstanceId = boundedId(options.sourceInstanceId);
  if (!poolId) throw new TypeError('poolId is required');
  if (!sourceInstanceId) throw new TypeError('sourceInstanceId is required');
  const beforeSourceSeq = positiveSafeInt(options.beforeSourceSeq, Number.MAX_SAFE_INTEGER);
  if (!retentionReleased({ released: options.released })) {
    // Do NOT advance the cursor: nothing was scanned, so a later (released) call must retry this window.
    return { ok: true, poolId, sourceInstanceId, deleted: 0, fanoutDeleted: 0, nextBeforeSeq: beforeSourceSeq, exhausted: true, seen: normalizeSeen(options.seen), scanned: 0, skipped: 'retention_not_released' };
  }
  const found = compactionCandidates(db, options);
  let deleted = 0;
  let fanoutDeleted = 0;
  if (found.rows.length) {
    const outcome = compactBatch(db, { poolId, sourceInstanceId, rows: found.rows, released: true });
    deleted = toInt(outcome.deleted, 0);
    fanoutDeleted = toInt(outcome.fanoutDeleted, 0);
  }
  return {
    ok: true,
    poolId,
    sourceInstanceId,
    deleted,
    fanoutDeleted,
    nextBeforeSeq: found.nextBeforeSeq,
    exhausted: found.exhausted,
    seen: found.seen,
    scanned: found.scanned,
  };
}

/**
 * Capability gate. `capabilities` is the EFFECTIVE pool set (the intersection already
 * persisted under `population_pool_capabilities`); `roster` is this pool's coordinator id list and
 * `self` the local id. Returns `{ capable: true }` when the whole roster advertises `history_gaps_v1`,
 * else `{ capable: false, member }` naming a roster member whose capability cannot be proven — the
 * first peer in the roster, because a persisted INTERSECTION that lacks the capability does not record
 * WHICH member dropped it. The caller wires the real set (see the report); this keeps the decision
 * pure and unit-testable.
 */
function compactionGate(options = {}) {
  const capabilities = Array.isArray(options.capabilities) ? options.capabilities : [];
  if (capabilities.includes(GAPS_CAPABILITY)) return { capable: true, member: null };
  const roster = Array.isArray(options.roster) ? options.roster.map((id) => String(id)) : [];
  const self = String(options.self || '');
  const member = roster.find((id) => id !== self) || roster[0] || null;
  return { capable: false, member };
}

/** `setImmediate` as a promise — the yield the driver takes between owner calls. */
function yieldToLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * The DRIVER. The caller (`server/parts/47-refresh-session.js`) invokes this on the pending-refresh
 * timer with its `callOwner` bridge; it is pure async and starts nothing on its own.
 *
 *   1. With the release hold unset, return `{ skipped: 'retention_not_released' }`, delete 0.
 *   2. Unless every roster member advertises `history_gaps_v1`, return
 *      `{ skipped: 'member_without_capability', member }`. `capabilities` (and `roster`/`self`) are
 *      option overrides; when absent they are read from the `compactionStatus` owner op.
 *   3. Per source, loop `compactionCandidates` → `compactBatch` (ONE owner call per batch of
 *      `batchRows`), `await setImmediate` between calls, stop at `budgetMs`. The per-source cursor
 *      `{ beforeSourceSeq, seen }` is carried ACROSS calls, so a budget-stopped sweep resumes exactly
 *      where it stopped — no call ever re-scans the whole source.
 *
 * Returns `{ ok, deleted, batches, done, resumeFrom }` (plus `skipped`/`member` on a gate), where
 * `resumeFrom` is `{ sourceInstanceId, beforeSourceSeq, seen }` for a budget-limited partial sweep and
 * `null` when `done`.
 *
 * Options: `{ callOwner, poolId, budgetMs = 60000, batchRows = 50, maxScanRows = 2000, released,
 * capabilities, roster, self, sources, now }`.
 */
async function runCompactionSweep(options = {}) {
  const callOwner = options.callOwner;
  if (typeof callOwner !== 'function') throw new TypeError('callOwner is required');
  const poolId = boundedId(options.poolId);
  if (!poolId) throw new TypeError('poolId is required');
  const budgetMs = positiveSafeInt(options.budgetMs, 60000);
  const batchRows = Math.min(MAX_CANDIDATE_LIMIT, positiveSafeInt(options.batchRows, 50));
  const maxScanRows = Math.min(MAX_SCAN_ROWS, positiveSafeInt(options.maxScanRows, DEFAULT_MAX_SCAN_ROWS));
  const now = Number.isSafeInteger(options.now) ? options.now : Date.now();
  const started = Date.now();

  if (!retentionReleased({ released: options.released })) {
    return { ok: true, deleted: 0, batches: 0, done: false, resumeFrom: null, skipped: 'retention_not_released' };
  }

  let capabilities = options.capabilities;
  let roster = options.roster;
  let self = options.self;
  let sources = Array.isArray(options.sources) ? options.sources.map((id) => String(id)) : null;
  if (capabilities === undefined || sources === null) {
    const status = await callOwner('compactionStatus', { poolId });
    if (!status || status.ok !== true) {
      return { ok: false, deleted: 0, batches: 0, done: false, resumeFrom: null, code: (status && status.code) || 'population_history_owner_unavailable' };
    }
    if (capabilities === undefined) capabilities = status.capabilities;
    if (roster === undefined) roster = status.roster;
    if (self === undefined) self = status.self;
    if (sources === null) sources = Array.isArray(status.sources) ? status.sources : [];
  }
  const gate = compactionGate({ capabilities, roster, self });
  if (!gate.capable) {
    return { ok: true, deleted: 0, batches: 0, done: false, resumeFrom: null, skipped: 'member_without_capability', member: gate.member };
  }

  let deleted = 0;
  let batches = 0;
  let resumeFrom = null;
  for (let index = 0; index < sources.length; index += 1) {
    const sourceInstanceId = sources[index];
    // The per-source cursor. The driver carries it; the op is stateless between calls.
    let beforeSourceSeq = Number.MAX_SAFE_INTEGER;
    let seen = {};
    for (;;) {
      if (Date.now() - started >= budgetMs) {
        return { ok: true, deleted, batches, done: false, resumeFrom: { sourceInstanceId, beforeSourceSeq, seen } };
      }
      const found = await callOwner('compactionCandidates', {
        poolId, sourceInstanceId, beforeSourceSeq, maxScanRows, limit: batchRows, now, seen,
      });
      if (!found || found.ok !== true) {
        return {
          ok: false, deleted, batches, done: false, code: (found && found.code) || 'population_history_owner_unavailable',
          resumeFrom: { sourceInstanceId, beforeSourceSeq, seen },
        };
      }
      beforeSourceSeq = positiveSafeInt(found.nextBeforeSeq, beforeSourceSeq);
      seen = normalizeSeen(found.seen);
      const rows = Array.isArray(found.rows) ? found.rows : [];
      if (rows.length) {
        const outcome = await callOwner('compactBatch', { poolId, sourceInstanceId, rows, released: true });
        if (!outcome || outcome.ok !== true) {
          return {
            ok: false, deleted, batches, done: false, code: (outcome && outcome.code) || 'population_history_owner_unavailable',
            resumeFrom: { sourceInstanceId, beforeSourceSeq, seen },
          };
        }
        deleted += toInt(outcome.deleted, 0);
        batches += 1;
      }
      if (found.exhausted) break;
      await yieldToLoop();
    }
  }
  return { ok: true, deleted, batches, done: true, resumeFrom: null };
}

/**
 * The single-op DRIVER. Same cursor rule as `runCompactionSweep`, but the transport is ONE
 * owner call per batch (`dispatch`), which is what the production db-owner worker exposes
 * (`compactPopulationHistoryBatch`): each call scans one bounded window AND deletes what it found, so
 * the core writer is released between calls instead of being held across a scan+delete pair.
 *
 * `dispatch(args)` is `(args) => Promise<{ ok, deleted, nextBeforeSeq, exhausted, seen, scanned }>` —
 * the server scheduler passes the LOW-lane `runDbMutation` bridge. Each `args` carries
 * `released: true` (the gate proof this driver already established), so the op does not re-derive the
 * hold from the bare constant and refuse the batch. `setImmediate` yields between
 * calls; a per-sweep `budgetMs` bounds one pass and the returned `resumeFrom`
 * `{ sourceInstanceId, beforeSourceSeq, seen }` resumes exactly where it stopped.
 *
 * The caller must supply the EFFECTIVE pool capability set, the roster and this box's id
 * (`capabilities`, `roster`, `self`). `compactionGate` is consulted BEFORE any dispatch; when any of
 * the three is missing/unreadable, or the set lacks `history_gaps_v1`, this returns
 * `{ ok:true, deleted:0, batches:0, done:true, skipped:'member_without_capability', member }` and
 * dispatches nothing — a member that cannot read a gapped journal must never have its rows compacted.
 *
 * With the hold unset this returns `{ skipped:'retention_not_released' }` and calls nothing.
 *
 * The carried `seen` map is capped at `maxSeenKeys` (default `MAX_SEEN_KEYS`); every time the
 * returned map exceeds it the driver resets to `{}` and counts it in `seenResets`. A reset can only
 * delete less (see `MAX_SEEN_KEYS`).
 *
 * Returns `{ ok, deleted, batches, done, resumeFrom, seenResets }` (plus `skipped` on a gate, or
 * `code` when an owner call answered `ok:false`).
 */
async function runCompactionBatchSweep(options = {}) {
  const dispatch = options.dispatch;
  if (typeof dispatch !== 'function') throw new TypeError('dispatch is required');
  if (!retentionReleased({ released: options.released })) {
    return { ok: true, deleted: 0, batches: 0, done: false, resumeFrom: null, seenResets: 0, skipped: 'retention_not_released' };
  }
  const poolId = boundedId(options.poolId);
  if (!poolId) throw new TypeError('poolId is required');
  // The gate, BEFORE any dispatch. Missing or unusable inputs fail CLOSED, exactly like a
  // pool that does not advertise the capability: the sweep refuses rather than compacting for a member
  // that may not be able to read a gapped journal.
  const notCapable = { ok: true, deleted: 0, batches: 0, done: true, resumeFrom: null, seenResets: 0, skipped: 'member_without_capability' };
  if (!Array.isArray(options.capabilities) || !Array.isArray(options.roster)) {
    return { ...notCapable, member: null };
  }
  const capabilities = options.capabilities.map((cap) => String(cap));
  const roster = options.roster.map((id) => String(id));
  const self = String(options.self || '');
  if (!self) return { ...notCapable, member: null };
  const gate = compactionGate({ capabilities, roster, self });
  if (!gate.capable) return { ...notCapable, member: gate.member };
  const budgetMs = positiveSafeInt(options.budgetMs, 60000);
  const batchRows = Math.min(MAX_CANDIDATE_LIMIT, positiveSafeInt(options.batchRows, 50));
  const maxScanRows = Math.min(MAX_SCAN_ROWS, positiveSafeInt(options.maxScanRows, DEFAULT_MAX_SCAN_ROWS));
  const maxSeenKeys = positiveSafeInt(options.maxSeenKeys, MAX_SEEN_KEYS);
  const now = Number.isSafeInteger(options.now) ? options.now : Date.now();
  const sources = (Array.isArray(options.sources) ? options.sources : []).map((id) => String(id)).filter(Boolean);
  const started = Date.now();

  let deleted = 0;
  let batches = 0;
  let seenResets = 0;
  let index = 0;
  let beforeSourceSeq = Number.MAX_SAFE_INTEGER;
  let seen = {};
  const resume = options.resumeFrom && typeof options.resumeFrom === 'object' ? options.resumeFrom : null;
  if (resume) {
    const at = sources.indexOf(String(resume.sourceInstanceId || ''));
    if (at >= 0) {
      index = at;
      beforeSourceSeq = positiveSafeInt(resume.beforeSourceSeq, Number.MAX_SAFE_INTEGER);
      seen = normalizeSeen(resume.seen);
    }
  }

  for (; index < sources.length; index += 1) {
    const sourceInstanceId = sources[index];
    for (;;) {
      if (Date.now() - started >= budgetMs) {
        return { ok: true, deleted, batches, done: false, resumeFrom: { sourceInstanceId, beforeSourceSeq, seen }, seenResets };
      }
      // The gate was proved open above, so the proof travels WITH the call — exactly as
      // `runCompactionSweep` hands `released: true` to its `compactBatch` owner call. Without it the
      // op would re-derive the hold from the bare constant and refuse every batch it was asked to run.
      const found = await dispatch({ poolId, sourceInstanceId, beforeSourceSeq, seen, maxScanRows, limit: batchRows, now, released: true });
      if (!found || found.ok !== true) {
        return {
          ok: false, deleted, batches, done: false,
          code: (found && found.code) || 'population_history_owner_unavailable',
          resumeFrom: { sourceInstanceId, beforeSourceSeq, seen }, seenResets,
        };
      }
      deleted += toInt(found.deleted, 0);
      batches += 1;
      beforeSourceSeq = positiveSafeInt(found.nextBeforeSeq, beforeSourceSeq);
      seen = normalizeSeen(found.seen);
      // Cap what the NEXT call carries. Resetting is safe — an absent key is never superseded.
      if (Object.keys(seen).length > maxSeenKeys) {
        seen = {};
        seenResets += 1;
      }
      if (found.exhausted) break;
      await yieldToLoop();
    }
    beforeSourceSeq = Number.MAX_SAFE_INTEGER; // next source starts its own descending window
    seen = {};
  }
  return { ok: true, deleted, batches, done: true, resumeFrom: null, seenResets };
}

module.exports = {
  MIN_COMPACTION_LAG_MS,
  MAX_SEEN_KEYS,
  GAPS_CAPABILITY,
  KEY_PREFIX_BYTES,
  SCAN_SQL,
  compactionCandidates,
  compactBatch,
  compactionBatchCall,
  compactionGate,
  runCompactionSweep,
  runCompactionBatchSweep,
};

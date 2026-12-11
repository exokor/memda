'use strict';

// The
// jsonl-reconciliation batch, shared by its two callers -- the db-owner op body
// (workers/db-owner-worker/parts/02-run-op.js, which resolves the handles and delegates) and the
// scheduler job that dispatches and redrives it (lib/session-jobs.js). Extracted so the op case
// stays a thin resolve-and-delegate and the redrive loop is measurable/testable on its own.
//
// `applyReconciliationBatch` commits ONE TRANSACTION PER UNIT, not one for the whole payload. A unit
// is one metadata entry (its file-metadata UPDATE and its count reconcile commit together), one
// upsert, one child identity, or one orphan payload (bounded to the receiver cap). `reapStubAgentRows`
// runs inside this unit's transaction (it re-checks isTrueGhost INSIDE it --
// lib/session-identity-guard.js:143-158), so a reader never sees a half-applied unit. No statement
// in the body reads another id's just-written state: every read is keyed by the same id
// the write just used, and the count subquery reads
// conversation_text_items_v2/conversation_item_placement_v2 by session_id. Replay is idempotent by
// construction -- every statement is absolute, key-addressed or guarded
// (`COALESCE(user_msg_count,0) != ?`) -- so no cursor is stored and a lost slice is repaired by
// re-sending the unprocessed tail: the count subquery reads the FIREHOSE file, not the
// core file the unit write-locks, so it runs BEFORE the transaction opens; a count a few ms stale
// (another writer touches those rows between the read and the commit) is corrected by the next
// reconcile -- the `COALESCE(user_msg_count,0) != ?` guard makes the delayed correction land.
//
// The count read is a FIREHOSE read, but it still ran INSIDE the op body, and
// the db-owner worker is ONE thread running ONE op at a time
// (workers/db-owner-worker/parts/03-row-cursor.js `_pump()` returns while `S.active`; the sync body
// blocks the worker's message handler), so a cold COUNT delayed every queued urgent op by the whole
// dispatch (warm, the urgent wait is short; logged seconds per unit cold). A caller that resolves
// the count on the READ POOL passes it as `item.counts =
// {total, users}`; the unit then reads no rows at all. The in-worker read survives ONLY as the
// fallback for a caller that supplies no count (and for a pooled read that fails for any reason).
//
// `handle`/`rowsHandle` are the two write handles the caller resolved; `db` is the db module used
// for upsertSession/upsertAgentSessionIdentity; `reapStubAgentRows` is the identity guard's reaper
// (lib/session-identity-guard.js, `this`-free so it may be passed detached); `shouldYield` and
// `sliceMs`/`now` are injected so the yield contract is testable without a live work signal.

const { DB_OWNER_PAYLOAD_LIMITS, boundedPayloadArray } = require('./db-owner-payload-limits');

// The jsonl-reconciliation slice budget, read from the op's own registry declaration (the
// Occupancy contract, same single source of truth as the worker's other slice ops) with the
// CTM_BULK_MIN_SLICE_MS default (200 ms) as the fallback.
function reconSliceMs(declaration) {
  const declared = Number(declaration?.sliceMs);
  return Number.isFinite(declared) && declared >= 0 ? declared : 200;
}

// The count subquery. It is the SAME statement on both sides of the seam -- the read-pool op
// (`reconSessionCounts`, lib/read-pool-extension-ops.js) and this module's in-worker fallback -- so a
// pooled count and a fallback count can never drift apart.
const RECON_COUNTS_SQL = `
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN i.kind='user_prompt' THEN 1 ELSE 0 END) AS users
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND p.visible=1
    `;

// True when the FIREHOSE row store exists on this handle. Cheap: two sqlite_master seeks, no scan.
function reconCountsAvailable(db) {
  return !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_text_items_v2'",
  ).get() && !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_item_placement_v2'",
  ).get();
}

// `{ [sessionId]: {total, users} }` for `sessionIds`, on any handle that reaches the FIREHOSE file (the
// read pool's routed read-only handle, or the op's own write handle). A store that is not there yields
// `{}` -- the caller then leaves the count ALONE, never reconciling a false zero.
function readReconSessionCounts(db, sessionIds = []) {
  if (!reconCountsAvailable(db)) return {};
  const stmt = db.prepare(RECON_COUNTS_SQL);
  const counts = {};
  for (const raw of sessionIds) {
    const id = String(raw || '');
    if (!id || Object.prototype.hasOwnProperty.call(counts, id)) continue;
    counts[id] = stmt.get(id) || { total: 0, users: 0 };
  }
  return counts;
}

// A rejection from the pooled read never fails the file-metadata pass -- a
// count is an OPTIMIZATION of the reconciliation pass, never its correctness. WHICH recovery runs now
// depends on the refusal: a pool that is ABSENT at all (no dbPath, CTM_READ_POOL_INACTIVE,
// CTM_READ_POOL_DISABLED from the CTM_READ_POOL=0 kill switch, CTM_READ_POOL_UNAVAILABLE when no pool
// instance exists) keeps the op's own in-worker read, because there is nothing to defer TO; ANY other
// refusal (QUEUE_FULL incl. "admission is paused", CTM_READ_POOL_BREAKER_OPEN, a slot/wait-budget/
// request timeout, CTM_BULK_TIMEOUT, or a genuine query fault) DEFERS -- the count must never run on the
// serial db-owner worker, so the item is dispatched count-less (`countsDeferred`) and retried on
// the pool by the next reconciliation pass. `readReconSessionCounts` still answers a genuinely ABSENT
// store with `{}` (a legitimate "nothing to count", never an error). `reconSessionCounts` is declared in
// lib/read-pool-op-registry.js and handled in lib/read-pool-extension-ops.js; a pool with no such op
// rejects CTM_READ_POOL_INACTIVE, which is a pool-absent case.

// The read pool's own seam, resolved LAZILY: this module is also loaded by the db-owner worker op body
// (workers/db-owner-worker/parts/02-run-op.js), which never calls attachReconCounts, and by many units;
// pulling the pool client's closure in at module load would cost every one of them. This call sits on
// the main thread only, and `bin/read-pool-caller-lint.js` reads it textually -- hence the literal
// options object with an explicit `timeoutMs`.
function _poolRead(op, payload, options) {
  return require('./read-pool-client').requestOnActiveReadPool(op, payload, options);
}

// Pool error codes that mean "there is no pool to defer TO". These keep today's in-worker
// fallback. Every other refusal is deferred (see the comment above `attachReconCounts`).
const POOL_ABSENT_ERROR_CODES = new Set([
  'CTM_READ_POOL_INACTIVE',   // lib/read-pool-client.js requestOnActiveReadPool: no client registered
  'CTM_READ_POOL_DISABLED',   // server/parts/06-run-ctm.js: kill switch CTM_READ_POOL=0
  'CTM_READ_POOL_UNAVAILABLE', // server/parts/17-schedule-recent.js: no pool instance
]);

function isPoolAbsentError(error) {
  return POOL_ABSENT_ERROR_CODES.has(String(error?.code || ''));
}

// Refusals that describe the POOL's own ADMISSION state (lane full/paused,
// breaker open, slot/wait-budget/request timeout, bulk-op timeout) -- the load refusals the aggregate
// line covers. Mirrors S.READ_POOL_ADMISSION_ERROR_CODES (server/init/05.js:87) plus CTM_BULK_TIMEOUT.
// Anything else that is not pool-absent is a GENUINE fault (e.g. SQLITE_ERROR, a malformed answer): it
// still defers (never the serial worker), but it is logged through its own `console.error` window so a
// real fault cannot hide inside the admission aggregate.
const POOL_ADMISSION_ERROR_CODES = new Set([
  'QUEUE_FULL',
  'CTM_READ_POOL_BREAKER_OPEN',
  'CTM_READ_POOL_SLOT_TIMEOUT',
  'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED',
  'CTM_READ_POOL_REQUEST_EXPIRED',
  'CTM_BULK_TIMEOUT',
]);

function isAdmissionRefusal(error) {
  return POOL_ADMISSION_ERROR_CODES.has(String(error?.code || ''));
}

// Bounded, de-duplicated (by primary session id) queue of count units the pool refused. A
// unit is `{ key, sessionId, ctmSessionId }`; re-inserting an existing key moves it to the newest
// position, so the cap drops the OLDEST refusal. A dropped unit is not lost work: the next full
// reconciliation pass re-discovers the session (refreshExistingMetadata pushes it whenever
// sessionCountTruth is on), which is why the cap can be a hard drop with only a counter.
const DEFERRED_RECON_COUNT_CAP = 500;
const _deferredCountUnits = new Map();
let _deferredCountDropped = 0;

// One AGGREGATED line per burst, never one per batch: the first refusal logs immediately, then at most
// one line per DEFERRED_LOG_INTERVAL_MS, carrying the accumulated per-code counts and the queue depth.
const DEFERRED_LOG_INTERVAL_MS = 30_000;
let _deferredLogAt = 0;
const _deferredLogCodes = new Map();
// A GENUINE fault gets its own window + counter so it stays visible instead of
// being folded into the admission aggregate (which exists for expected load refusals).
let _deferredFaultLogAt = 0;
let _deferredFaultCount = 0;

function _deferCountUnit(sessionId, ctmSessionId) {
  const key = String(sessionId || ctmSessionId || '');
  if (!key) return;
  if (_deferredCountUnits.has(key)) _deferredCountUnits.delete(key); // re-insert as newest
  _deferredCountUnits.set(key, {
    key,
    sessionId: String(sessionId || ''),
    ctmSessionId: String(ctmSessionId || ''),
  });
  while (_deferredCountUnits.size > DEFERRED_RECON_COUNT_CAP) {
    _deferredCountUnits.delete(_deferredCountUnits.keys().next().value); // drop oldest
    _deferredCountDropped += 1;
  }
}

// The queued units a pass must retry ON TOP of its own batch: those the batch does not already carry (a
// re-discovered session's own item resolves it). [] when nothing is queued.
function _deferredRetryUnits(items) {
  if (!_deferredCountUnits.size) return [];
  const covered = new Set();
  for (const it of items) {
    if (it.sessionId) covered.add(String(it.sessionId));
    if (it.ctmSessionId) covered.add(String(it.ctmSessionId));
  }
  const out = [];
  for (const unit of _deferredCountUnits.values()) {
    if (covered.has(unit.sessionId) || (unit.ctmSessionId && covered.has(unit.ctmSessionId))) continue;
    out.push(unit);
  }
  return out;
}

function _logDeferredCounts(error, now) {
  const code = String(error?.code || 'ERR');
  _deferredLogCodes.set(code, (_deferredLogCodes.get(code) || 0) + 1);
  if (_deferredLogAt !== 0 && now - _deferredLogAt < DEFERRED_LOG_INTERVAL_MS) return;
  _deferredLogAt = now;
  const codes = {};
  for (const [name, count] of _deferredLogCodes) codes[name] = count;
  _deferredLogCodes.clear();
  // The payload is never logged: only the depths and the error CODES (a refusal is not data).
  console.warn(`[jsonl-reconciliation] pooled count deferred: deferred=${_deferredCountUnits.size} `
    + `dropped=${_deferredCountDropped} codes=${JSON.stringify(codes)}`);
}

// The genuine-fault window: console.error (not warn), its own 30 s throttle and its own counter, so an
// unexpected query fault is visible on its own rather than buried in the admission aggregate.
function _logDeferredFault(error, now) {
  _deferredFaultCount += 1;
  if (_deferredFaultLogAt !== 0 && now - _deferredFaultLogAt < DEFERRED_LOG_INTERVAL_MS) return;
  _deferredFaultLogAt = now;
  // The payload is never logged: the code and a bounded message only (a fault is not data).
  console.error(`[jsonl-reconciliation] pooled count deferred (fault): deferred=${_deferredCountUnits.size} `
    + `dropped=${_deferredCountDropped} faults=${_deferredFaultCount} `
    + `code=${String(error?.code || 'ERR')} ${String(error?.message || '').slice(0, 200)}`);
}

// Test-only: reset the process-lifetime deferral state between cases (production never resets it).
function _resetDeferredReconCounts() {
  _deferredCountUnits.clear();
  _deferredCountDropped = 0;
  _deferredLogAt = 0;
  _deferredLogCodes.clear();
  _deferredFaultLogAt = 0;
  _deferredFaultCount = 0;
}

function _deferredReconCountsState() {
  return { size: _deferredCountUnits.size, dropped: _deferredCountDropped };
}

// Attach `item.counts = {total, users}` IN PLACE to every
// count-reconciling item of `batch`, resolving the counts in ONE pooled read (the whole batch, never one
// request per item). On an ADMISSION/load refusal the count is DEFERRED -- the item is marked
// `countsDeferred` so the op skips its in-worker read, the session is queued for a later pass, and one
// aggregated line is logged -- rather than re-run on the serial db-owner worker. A genuine fault defers
// the same way but logs through its own `console.error` window. Returns `batch` unchanged when there is
// nothing to resolve, no db path to route on, or the pool is ABSENT at all.
//
// `request`, `now` and `maxMetadataItems` are injectable so the caller-side contract is testable without
// a live pool or real time (the SQL, the batch walk and the precedence rule stay real in such a test).
// `maxMetadataItems` defaults to the receiver's own cap (DB_OWNER_PAYLOAD_LIMITS.reconMetadata = 25, the
// value lib/db-owner-payload-limits.js's boundedPayloadArray THROWS above).
async function attachReconCounts(batch, { dbModule, request = _poolRead, now = Date.now, maxMetadataItems } = {}) {
  const all = Array.isArray(batch) ? batch : [];
  const items = all.filter((it) => it && it.reconcileCountFromRows === true);
  const dbPath = typeof dbModule?.getDbPath === 'function' ? String(dbModule.getDbPath() || '') : '';
  if (!dbPath) return batch;
  // Retry whatever an earlier pass deferred, alongside this batch's own count items
  // -- but ONLY as many as the receiver's array cap has room for. session-jobs.js dispatches batches of 25
  // (`pendingMetadataUpdates.splice(0, 25)`) and the op's `boundedPayloadArray` THROWS
  // CTM_DB_OWNER_PAYLOAD_TOO_LARGE above 25, so a full batch must take ZERO retry units; the untaken units
  // stay queued for a later pass (the queue is drained only for units this read actually resolved).
  const cap = Number.isFinite(Number(maxMetadataItems)) ? Math.max(0, Number(maxMetadataItems))
    : DB_OWNER_PAYLOAD_LIMITS.reconMetadata;
  const retryUnits = _deferredRetryUnits(items).slice(0, Math.max(0, cap - all.length));
  const sessionIds = [...new Set([
    ...items.flatMap((it) => [it.sessionId, it.ctmSessionId]),
    ...retryUnits.flatMap((u) => [u.sessionId, u.ctmSessionId]),
  ].map((value) => String(value || '')).filter(Boolean))];
  if (!sessionIds.length) return batch;
  let result;
  try {
    result = await request('reconSessionCounts', { dbPath, sessionIds },
      { timeoutMs: 30_000, requestClass: 'batch' });
  } catch (error) {
    if (isPoolAbsentError(error)) {
      // REPORT: the pool is ABSENT at all -- the one case that keeps the op's own in-worker read (there
      // is nothing to defer TO). One bounded line per batch; the payload is never logged.
      console.warn('[jsonl-reconciliation] pooled count read failed; falling back to the in-worker count:',
        String(error?.code || '') + ' ' + String(error?.message || '').slice(0, 200));
      return batch;
    }
    // HANDLE: a load/transient refusal -- DEFER, never count on the serial worker. Mark each
    // count item so the op skips its in-worker read, queue the units for the next pass (bounded,
    // de-duplicated), and log one AGGREGATED line per burst (never one per batch). A GENUINE fault takes
    // the same defer path but its own `console.error` window (review fix), so it cannot hide in the
    // aggregate meant for expected load refusals.
    for (const item of items) {
      item.countsDeferred = true;
      _deferCountUnit(item.sessionId, item.ctmSessionId);
    }
    if (isAdmissionRefusal(error)) _logDeferredCounts(error, now());
    else _logDeferredFault(error, now());
    return batch;
  }
  const counts = result?.counts || {};
  // Ids this read actually resolved: the batch's own count items (each of their ids was sent) plus the
  // retry units taken within the cap.
  const resolvedIds = new Set();
  for (const item of items) {
    // The same precedence the in-worker read uses: the session's own id first, then its ctm id.
    // A pool ANSWER is attached even when it is zero: a supplied `{total:0}` tells the op "resolved,
    // nothing to write", so the worker never re-runs the count for an empty session. A deferred item
    // that resolved now drops its marker so the op counts it instead of skipping it.
    if (item.countsDeferred) delete item.countsDeferred;
    let hit = counts[String(item.sessionId || '')];
    if (Number(hit?.total || 0) === 0 && item.ctmSessionId) hit = counts[String(item.ctmSessionId)] || hit;
    item.counts = { total: Math.max(0, Number(hit?.total || 0)), users: Math.max(0, Number(hit?.users || 0)) };
    if (item.sessionId) resolvedIds.add(String(item.sessionId));
    if (item.ctmSessionId) resolvedIds.add(String(item.ctmSessionId));
  }
  // Land each TAKEN queued unit the batch did not already carry as a synthetic count-only item (so the
  // count is not lost when the pass did not re-discover that session).
  for (const unit of retryUnits) {
    let hit = counts[unit.sessionId];
    if (Number(hit?.total || 0) === 0 && unit.ctmSessionId) hit = counts[unit.ctmSessionId] || hit;
    all.push({
      sessionId: unit.sessionId,
      ctmSessionId: unit.ctmSessionId,
      updateFileMetadata: false,
      reconcileCountFromRows: true,
      counts: { total: Math.max(0, Number(hit?.total || 0)), users: Math.max(0, Number(hit?.users || 0)) },
    });
    if (unit.sessionId) resolvedIds.add(unit.sessionId);
    if (unit.ctmSessionId) resolvedIds.add(unit.ctmSessionId);
  }
  // Drop ONLY the units this read resolved (their own item, or a taken retry). Units left over the cap
  // stay queued for the next pass -- the fix for the CTM_DB_OWNER_PAYLOAD_TOO_LARGE overflow.
  for (const [key, unit] of _deferredCountUnits) {
    if ((unit.sessionId && resolvedIds.has(unit.sessionId))
      || (unit.ctmSessionId && resolvedIds.has(unit.ctmSessionId))) {
      _deferredCountUnits.delete(key);
    }
  }
  return batch;
}

// Apply one dispatch of `persistJsonlReconciliationBatch`. Returns the op result shape
// `{ ok, done, remaining, metadataUpdated, countsReconciled, upserted, childIdentities, repairedOrphans }`;
// `done:false` always carries a non-empty `remaining` tail (the yield check runs only when an
// unprocessed item remains), so a caller redrive can never dispatch a unit-less payload.
function applyReconciliationBatch({
  handle,
  rowsHandle,
  payload,
  db,
  reapStubAgentRows,
  shouldYield = () => false,
  sliceMs = 200,
  now = Date.now,
}) {
  const metadataUpdates = boundedPayloadArray(payload, 'metadataUpdates', DB_OWNER_PAYLOAD_LIMITS.reconMetadata);
  const upserts = boundedPayloadArray(payload, 'upserts', DB_OWNER_PAYLOAD_LIMITS.reconUpserts);
  const childIdentities = boundedPayloadArray(payload, 'childIdentities', DB_OWNER_PAYLOAD_LIMITS.reconChildren);
  const orphanBakIds = boundedPayloadArray(payload, 'orphanBakIds', DB_OWNER_PAYLOAD_LIMITS.reconOrphans).map(String);
  const updateMetadata = handle.prepare(
    "UPDATE agent_sessions SET file_size = ?, modified_at = ?, updated_at = datetime('now') WHERE agent_session_id = ?",
  );
  const hasMessageRows = reconCountsAvailable(rowsHandle);
  const countRows = hasMessageRows ? rowsHandle.prepare(RECON_COUNTS_SQL) : null;
  const updateCount = hasMessageRows ? handle.prepare(`
      UPDATE agent_sessions
         SET user_msg_count = ?, updated_at = datetime('now')
       WHERE agent_session_id = ? AND COALESCE(user_msg_count, 0) != ?
    `) : null;
  let countsReconciled = 0;
  // The count subquery reads conversation_text_items_v2 / conversation_item_placement_v2,
  // which live in the FIREHOSE file (`rowsHandle`) — a DIFFERENT SQLite file from the core file this
  // transaction write-locks. Running it INSIDE the core write transaction pinned the core write lock
  // for the whole cold read (hundreds of ms per session on a loaded host; logged one
  // metadata unit holding the lock for seconds). So the read runs FIRST, on
  // `rowsHandle`, with NO core lock held; the transaction below carries only the keyed UPDATE(s). A
  // count read a few ms stale is corrected by the next reconcile — the `COALESCE(user_msg_count, 0)
  // != ?` guard keeps replay idempotent: a re-send only writes when the stored count differs.
  const readReconCounts = (item) => {
    if (item.reconcileCountFromRows !== true || !countRows) return null;
    const sessionId = String(item.sessionId || '');
    let counts = countRows.get(sessionId);
    if (Number(counts?.total || 0) === 0 && item.ctmSessionId) {
      counts = countRows.get(String(item.ctmSessionId));
    }
    return Number(counts?.total || 0) > 0 ? counts : null;
  };
  // A caller that resolved the count on the READ POOL supplies it here, and this op
  // then reads NO rows on the serial db-owner worker. Same gate (`reconcileCountFromRows`) and same
  // "> 0 or nothing" rule as the fallback read, so a supplied count can only ADD a write the fallback
  // would also have made.
  const reconCountsFromItem = (item) => {
    if (item.reconcileCountFromRows !== true) return null;
    const counts = item.counts;
    return Number(counts?.total || 0) > 0 ? counts : null;
  };
  const applyMetadata = handle.transaction((item, counts) => {
    const sessionId = String(item.sessionId || '');
    if (item.updateFileMetadata !== false) {
      updateMetadata.run(Number(item.fileSize || 0), String(item.modifiedAt || ''), sessionId);
    }
    if (counts && updateCount) {
      const users = Math.max(0, Number(counts.users || 0));
      countsReconciled += updateCount.run(users, sessionId, users).changes;
    }
  });
  const applyUpsert = handle.transaction((item) => db.upsertSession(String(item.id || ''), item.data || {}));
  const applyChildIdentity = handle.transaction((item) => db.upsertAgentSessionIdentity(String(item.id || ''), item.data || {}));
  const applyOrphanChunk = handle.transaction((chunk) => reapStubAgentRows(handle, rowsHandle, new Set(chunk), { skipped: [] }));
  // Name the unit kind on any slow write-lock hold so the 1.5-2.7 s unit is
  // identified. The shared write-lock labels EVERY transaction the same ('transaction') and derives
  // `caller=` from the stack (packages/shared/sqlite-write-lock.js's transactionWithWriteLock; db.js's
  // db/parts/03-write-lock.js only PRINTS ev.label/ev.callerHint — a transaction cannot carry its own
  // label). So the kind comes from the calling function's name: each unit kind is dispatched through
  // its own named function, and a slow-hold line reads e.g.
  //   [sqlite-write-lock] slow label=transaction ... caller=reconMetadataUnit@jsonl-reconciliation-batch.js:NN
  const reconMetadataUnit = (item) => {
    // A caller whose pooled count was REFUSED marks the item `countsDeferred`; the count
    // must then never run here on the serial db-owner worker -- it is retried on the pool by the next
    // reconciliation pass. The file-metadata half of the unit still commits.
    if (item.countsDeferred === true) { applyMetadata(item, null); return; }
    applyMetadata(item, item.counts && typeof item.counts === 'object' ? reconCountsFromItem(item) : readReconCounts(item));
  };
  const reconUpsertUnit = (item) => { applyUpsert(item); };
  const reconChildUnit = (item) => { applyChildIdentity(item); };
  const reconOrphanUnit = (chunk) => applyOrphanChunk(chunk);
  // Yield contract: stop after any unit once the urgent/interactive lane is
  // non-empty or this slice has held the writer for `sliceMs`. The check runs AFTER a unit AND only
  // when an unprocessed unit remains, so each dispatch applies >= 1 unit and `done:false` always
  // carries a non-empty `remaining` -- a caller redrive can never dispatch a unit-less payload that
  // makes zero progress.
  //
  // ONE ORDERED UNIT LIST (metadata, then upserts, then child identities, then the
  // orphan payload). A per-list `if (done)` guard let a yield inside an earlier list skip every later
  // list AND return a `remaining` holding only the yielding list's tail -- so the production payload
  // `{ upserts, childIdentities }` (lib/session-jobs.js flushUpserts) dropped the child identities,
  // which the caller then spliced out of its queue as if they had been written. `remaining` is now
  // rebuilt from the unprocessed UNITS, so a yield carries every unprocessed item across all lists.
  const units = [];
  for (const item of metadataUpdates) units.push({ list: 'metadataUpdates', item });
  for (const item of upserts) units.push({ list: 'upserts', item });
  for (const item of childIdentities) units.push({ list: 'childIdentities', item });
  // The orphan reap is ONE unit per payload (the receiver cap), as on HEAD --
  // `reapStubAgentRows` scans all of agent_sessions and walks the trash dir on every call
  // (lib/session-identity-guard.js:143-158), so chunking would pay that cost once per chunk instead
  // of once per payload.
  if (orphanBakIds.length) units.push({ list: 'orphanBakIds', item: orphanBakIds });

  const startedAt = now();
  const spent = () => shouldYield() || (now() - startedAt) >= sliceMs;
  const remaining = { metadataUpdates: [], upserts: [], childIdentities: [], orphanBakIds: [] };
  let metadataUpdated = 0;
  let upserted = 0;
  let childIdentityCount = 0;
  let repairedOrphans = 0;
  let done = true;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit.list === 'metadataUpdates') { reconMetadataUnit(unit.item); metadataUpdated += 1; }
    else if (unit.list === 'upserts') { reconUpsertUnit(unit.item); upserted += 1; }
    else if (unit.list === 'childIdentities') { reconChildUnit(unit.item); childIdentityCount += 1; }
    // Only true ghosts; stored/pinned/archived sessions keep their identity.
    else { repairedOrphans += reconOrphanUnit(unit.item); }
    // Yield only when unprocessed units remain: `done:false` must always carry a non-empty tail, so
    // a caller redrive never dispatches a unit-less payload that makes zero progress.
    if (i + 1 < units.length && spent()) {
      for (const rest of units.slice(i + 1)) {
        if (rest.list === 'orphanBakIds') remaining.orphanBakIds = rest.item;
        else remaining[rest.list].push(rest.item);
      }
      done = false;
      break;
    }
  }
  return {
    ok: true,
    done,
    remaining,
    metadataUpdated,
    countsReconciled,
    upserted,
    childIdentities: childIdentityCount,
    repairedOrphans,
  };
}

// Redrive a sliced
// `persistJsonlReconciliationBatch` dispatch until it reports `done`, re-sending only the op's
// unprocessed `remaining` tail (the op commits one transaction per unit, so a lost slice is
// repaired by re-sending -- no cursor is stored). `onSlice`, when given, is called once per
// dispatch's result (the first included) so a caller can sum per-slice counts. A redrive that does
// not shrink the tail is a bug, never a spin: it throws instead of looping forever.
async function drainReconBatch(runDbOwnerOp, first, onSlice) {
  const remainingItems = (r) => ['metadataUpdates', 'upserts', 'childIdentities', 'orphanBakIds']
    .reduce((n, key) => n + (Array.isArray(r?.[key]) ? r[key].length : 0), 0);
  let result = first;
  if (onSlice) onSlice(result);
  let left = remainingItems(result?.remaining);
  while (result?.done === false) {
    result = await runDbOwnerOp('persistJsonlReconciliationBatch', result.remaining, { priority: 'low' });
    if (onSlice) onSlice(result);
    const next = remainingItems(result?.remaining);
    if (next >= left) throw new Error('[jsonl-reconciliation] persistJsonlReconciliationBatch made no progress redriving remaining items');
    left = next;
  }
  return result;
}

// The single per-run line naming zeroed rows whose file_size was restored; `n` counts all
// rows, the payload lists the first 10 to bound the line. Re-exported by lib/session-jobs.js, which
// is where its caller and its test read it from.
function formatRestoredZeroLine(entries) {
  const rows = Array.isArray(entries) ? entries : [];
  return '[jsonl-reconciliation] restored file_size on ' + rows.length + ' zeroed row(s): ' + JSON.stringify(rows.slice(0, 10));
}

module.exports = {
  reconSliceMs,
  // The count seam. `RECON_COUNTS_SQL`/`readReconSessionCounts` are the shared
  // statement the read-pool op (lib/read-pool-extension-ops.js `reconSessionCounts`) delegates to, so
  // both sides of the seam count identically; `attachReconCounts` is the caller side that runs it on
  // the pool and puts the answer on the payload as `item.counts`.
  RECON_COUNTS_SQL,
  reconCountsAvailable,
  readReconSessionCounts,
  attachReconCounts,
  // The pool-absent classifier, the admission-refusal classifier, the deferral-queue
  // accessors the caller-side tests use, and the receiver cap the retry slice honors.
  isPoolAbsentError,
  isAdmissionRefusal,
  _resetDeferredReconCounts,
  _deferredReconCountsState,
  DEFERRED_RECON_COUNT_CAP,
  applyReconciliationBatch,
  drainReconBatch,
  formatRestoredZeroLine,
};

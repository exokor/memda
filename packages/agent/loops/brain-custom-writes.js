'use strict';

// think.js's insertKnowledge + contradiction
// handling + classification + mark-done used to be one local
// `db.getDb().transaction(...)` — atomic, so a mid-batch throw left NOTHING
// written (no orphaned knowledge row, no memory silently left "pending").
// Once writes route through brainWrite (direct call OR a cross-process
// brainCall to the brain owner), that local transaction can no longer wrap
// them — better-sqlite3's `.transaction()` requires a synchronous function,
// and an owner-routed call is an async IPC round trip.
//
// commitThinkExtraction() restores atomicity by moving the WHOLE batch into
// ONE call that runs entirely inside a single process (whichever process
// executes it — this one directly when RW, or the brain-owner-worker's
// _brainCall when routed) and wraps it in one `db.transaction()`, exactly
// like the code it replaces. Both sides load this same module: packages/agent/lib
// (well, packages/agent/loops)/brain-write.js consults it before `brain[method]` on
// the direct-call path; packages/agent/workers/brain-owner-worker.js's
// CUSTOM_BRAIN_CALLS wires it in for the owner-routed path. Same function,
// same atomicity, either way.

const brain = require('../brain');
// One invalidation helper for every source-mutation
// boundary in the subscriber (this file's bootstrap prune/path-B cleanup and
// memory/conversation-projection-v2.js's own feed deletes).
const { invalidateProjectionArtifacts } = require('../memory/projection-artifacts');

// Extraction state for projection rows lives in
// conversation_projection_extraction_v2, keyed by stable_key; the think loop's batch ids are
// `conversation-v2:<stable_key>`. A 'failed' mark bumps attempts (listUnextractedProjection
// stops selecting a row at maxAttempts). A row deleted since selection is skipped, not an FK error.
const CONVERSATION_MEMORY_ID_PREFIX = 'conversation-v2:';
function _isConversationMemoryId(id) {
  return String(id || '').startsWith(CONVERSATION_MEMORY_ID_PREFIX);
}

function _markConversationExtraction(db, memoryIds, status) {
  const keys = (Array.isArray(memoryIds) ? memoryIds : []).map((id) => String(id).slice(CONVERSATION_MEMORY_ID_PREFIX.length));
  if (!keys.length) return 0;
  const upsert = db.prepare(`INSERT INTO conversation_projection_extraction_v2(stable_key,status,attempts,updated_at_ms)
    SELECT stable_key,?,1,? FROM conversation_projection_v2 WHERE stable_key=?
    ON CONFLICT(stable_key) DO UPDATE SET status=excluded.status,
      attempts=CASE WHEN excluded.status='failed' THEN attempts+1 ELSE attempts END,
      updated_at_ms=excluded.updated_at_ms`);
  const nowMs = Date.now();
  let changes = 0;
  for (const key of keys) changes += upsert.run(status, nowMs, key).changes;
  return changes;
}

// Failure sink for projection rows in a think batch that threw: one immediate transaction.
function failConversationExtraction(memoryIds = []) {
  const run = brain.getDb().transaction(() => _markConversationExtraction(brain.getDb(), memoryIds, 'failed'));
  return run.immediate();
}

// Memories the extraction allowlist excludes stop counting as backlog.
function markMemoriesExtractionSkipped(ids = []) {
  const memoryIds = (Array.isArray(ids) ? ids : []).map(String);
  if (!memoryIds.length) return 0;
  return brain.getDb().prepare(`UPDATE memories SET extraction_status = 'skipped' WHERE extraction_status = 'pending' AND id IN (${memoryIds.map(() => '?').join(',')})`).run(...memoryIds).changes;
}

// batch = {
//   verdicts: [{ entry: { category, subject, predicate, object, confidence, source_memory_ids, metadata },
//                verdict: {kind:'CONFIRM', targetId} | {kind:'SUPERSEDE', oldIds, question?} | {kind:'ADD', question?} }],
//   classifications: [{ memory_id, domain, topic }],
//   agentMemoryOperations: [{ action:'remember'|'correct', id?, expected_revision?, note, evidence, context }],
//   doneMemoryIds: [memoryId, ...],
//   deferredMemoryIds: [memoryId, ...],   // capture sources whose trusted scope was unresolved
// }
// Returns { insertedIds: [{...entry, _id}], confirmedIds, supersededIds, knowledgeExtracted,
//           classificationFailures, agentMemoryResults, agentMemoryCaptured }
// (insertedIds = rows ADDed, inserted-to-supersede, or newly captured/changed ACTIVE notes; the caller
// embeds and entity-links exactly those).
//
// `agentMemoryOperations` is the automatic durable-capture lane's plan
// (brain/agent-memory-capture.js). It runs INSIDE this same transaction, so a note, the generic
// facts, and the extraction done-markers commit or roll back together. The scoped writer
// (brain/agent-memory.js) is the authority on replay/conflict/suppression/revision — this loop only
// aggregates its typed outcomes.
//
// `deferredMemoryIds` are the capture sources whose trusted scope could not
// be resolved on this tick. They are marked FAILED through the EXISTING
// `_markConversationExtraction` ledger (attempts + 1, so `listUnextractedProjection` stops
// reselecting them at its own cap) inside the same transaction, and are removed from the done set
// first — one source is never both done and deferred. A permanent identity refusal never reaches
// this list (the planner rejects it outright), so this cannot turn a worker refusal into a retry.
const MAX_AGENT_MEMORY_OPERATIONS = 60;
// A refusal that says the EVIDENCE moved under us mid-tick is a race, not a policy decision: the
// source row is gone or its content/revision changed after planning. The whole batch throws so the
// caller's existing failConversationExtraction retry path re-runs it with a fresh batch instead of
// marking the source processed against stale evidence.
//
// `stale_revision` belongs here: a `correct` planned against an ACTIVE row (its id + expected
// revision read by the planner) that another writer has since superseded comes back `stale_revision`.
// That is the same "the target moved under the plan" race — if it were merely counted, the source
// would be marked processed and the owner's correction would be lost forever. Throwing makes the
// tick retry, and the replanned correction targets the CURRENT successor.
//
// `resurrection_not_supported` (the target was explicitly retracted/forgotten) is deliberately NOT
// here: owner forget is a durable suppression decision, not a race. Re-running it would only re-refuse.
//
// `source_authority_changed` / `source_scope_changed` are the same race on the SOURCE
// rather than the target: the cited projection was re-proved (a new journal row) or re-scoped to
// another repository between the plan and this write, so the planned note can no longer be verified
// against the proof it was planned from. Counting them would mark the source processed against
// evidence the write door refused and lose the capture forever, so they throw and the tick retries
// with a fresh plan.
//
// `source_authority_unproved` is that SAME source race one step earlier. The resolver
// re-proves the cited row over its CURRENT text and returns this typed reason BEFORE it ever compares
// the caller's revision, so a text that moved under a proof which no longer covers it surfaces HERE
// rather than as `revision_mismatch`. An operation in this batch exists only because the planner
// proved its source when it planned — `brain/agent-memory-capture.js` PASS 1 rejects an unproved
// source outright and emits no operation for it — so a plan that HAD owner proof and lost it before
// its atomic write is a race, never a permanent refusal, and this reason is never the promotion of a
// source that was never admitted. Counting it would mark the source processed with no capture and
// lose the owner's assertion forever, so it throws and the next tick re-plans against the row as it
// now is.
const AGENT_MEMORY_RACE_REASONS = new Set([
  'provenance_failed', 'source_not_found', 'revision_mismatch', 'quote_mismatch', 'stale_revision',
  'source_authority_changed', 'source_scope_changed', 'source_authority_unproved',
]);

function commitThinkExtraction(batch = {}) {
  const verdicts = Array.isArray(batch.verdicts) ? batch.verdicts : [];
  const classifications = Array.isArray(batch.classifications) ? batch.classifications : [];
  const doneMemoryIds = Array.isArray(batch.doneMemoryIds) ? batch.doneMemoryIds : [];
  const deferredMemoryIds = Array.isArray(batch.deferredMemoryIds) ? batch.deferredMemoryIds : [];
  const agentMemoryOperations = Array.isArray(batch.agentMemoryOperations) ? batch.agentMemoryOperations : [];
  if (agentMemoryOperations.length > MAX_AGENT_MEMORY_OPERATIONS) {
    throw new Error(`commitThinkExtraction: ${agentMemoryOperations.length} agent-memory operations exceeds the ${MAX_AGENT_MEMORY_OPERATIONS} bound`);
  }

  const insertedIds = [];
  const confirmedIds = [];
  const supersededIds = [];
  const classificationFailures = [];
  const agentMemoryResults = [];
  let agentMemoryCaptured = 0;

  const run = brain.getDb().transaction(() => {
    // One verdict per entry (decided by extraction/consolidation.js before this call): confirm the
    // existing row, or insert (superseding what the verdict names). A missing old id is skipped, never thrown.
    for (const { entry, verdict } of verdicts) {
      const result = brain.upsertKnowledgeWithVerdict({
        ...entry,
        source_memory_ids: JSON.stringify(entry.source_memory_ids || []),
        ...(entry.metadata ? { metadata_json: JSON.stringify(entry.metadata) } : {}),
      }, verdict);
      if (result.verdict === 'confirmed') confirmedIds.push(result.id);
      else insertedIds.push({ ...entry, _id: result.id });
      supersededIds.push(...result.supersededIds);
      // A conflicting-but-kept-both entry (confidence guard) carries the question to ask the owner.
      if (verdict.question) brain.insertQuestion(verdict.question);
    }

    // The durable-capture operations, in the same transaction. commitAgentMemory opens
    // its OWN immediate transaction (a savepoint inside this one) and is the authority on
    // replay/conflict/suppression/revision. Only a newly written or changed ACTIVE note joins
    // insertedIds, so an idempotent replay or a refusal triggers no embedding and no confirmation.
    for (const operation of agentMemoryOperations) {
      const result = _agentMemory().commitAgentMemory(operation) || {};
      const reason = typeof result.reason === 'string' ? result.reason : null;
      agentMemoryResults.push({
        action: operation && operation.action === 'correct' ? 'correct' : 'remember',
        ok: result.ok === true,
        changed: result.changed === true,
        status: typeof result.status === 'string' ? result.status : null,
        reason,
      });
      if (result.ok !== true) {
        if (reason && AGENT_MEMORY_RACE_REASONS.has(reason)) {
          const raced = new Error(`commitThinkExtraction: agent-memory evidence raced (${reason})`);
          raced.code = 'AGENT_MEMORY_EVIDENCE_RACE';
          throw raced;
        }
        continue;
      }
      // A PROVENANCE-ONLY answer re-used an existing assertion and appended only new source
      // occurrences to it. It is observable as changed (the caller can see the merge happened), but it
      // is NOT a new or corrected assertion: no knowledge row was inserted, no revision advanced and no
      // confirmation was recorded, so it must not be counted as a capture nor pushed onto insertedIds
      // (which is what the caller embeds and entity-links).
      if (result.changed === true && result.status === 'active' && result.provenance_only !== true) {
        agentMemoryCaptured += 1;
        insertedIds.push({
          _id: result.id,
          subject: operation.note.scope.id,
          object: operation.note.summary,
        });
      }
    }

    // Apply domain/topic classifications to memories. A per-row failure here
    // must not abort the whole transaction (classification is best-effort) —
    // same as before, just collected for the caller to report instead of
    // reported from inside the transaction.
    for (const c of classifications) {
      // Projection rows carry no memories row to classify.
      if (_isConversationMemoryId(c.memory_id)) continue;
      try {
        brain.updateMemoryClassification(c.memory_id, c.domain, c.topic);
      } catch (error) {
        classificationFailures.push({ memory_id: c.memory_id, message: error.message });
      }
    }

    // A deferred capture source is never ALSO marked done: the deferred list wins, so the same
    // source cannot be recorded as processed and as retryable in one commit. The DEFERRED pass
    // iterates the deduplicated set, never the raw array: a duplicated id (a caller that repeated a
    // source it saw twice in one batch) must not bump that source's bounded attempt ledger twice for
    // one tick — the ledger counts TICKS, and the caller is never trusted to be duplicate-free.
    const deferredIds = new Set(deferredMemoryIds.map(String));
    const doneProjectionIds = [];
    for (const memoryId of doneMemoryIds) {
      if (deferredIds.has(String(memoryId))) continue;
      if (_isConversationMemoryId(memoryId)) doneProjectionIds.push(memoryId);
      else brain.updateMemoryExtraction(memoryId, 'done');
    }
    _markConversationExtraction(brain.getDb(), doneProjectionIds, 'done');
    // The bounded retry ledger: status 'failed' bumps attempts, so a source that stays unresolvable
    // stops being selected once the existing attempt cap is reached.
    _markConversationExtraction(
      brain.getDb(),
      [...deferredIds].filter((memoryId) => _isConversationMemoryId(memoryId)),
      'failed',
    );
  });
  run.immediate();

  return {
    insertedIds, confirmedIds, supersededIds, knowledgeExtracted: verdicts.length, classificationFailures,
    agentMemoryResults, agentMemoryCaptured,
  };
}

// loops/backfill.js's classify/entity-link passes
// (classifyBatch, entityLinkBatch) each wrapped their own
// per-row loop in a local `db.transaction(...)` for the same reason
// commitThinkExtraction replaced think.js's — once the write can be
// owner-routed (an async IPC round trip), a synchronous local transaction
// can no longer wrap it. Same fix: one call, one process, one transaction.
// `batch`/`classifications` are plain data (never functions) so they cross
// the IPC boundary when owner-routed. classifyBatch's classification policy
// (classifyMemory) stays in loops/backfill.js and runs BEFORE this call —
// requiring backfill.js from here would cycle back through it (backfill.js
// -> brain-write.js -> brain-custom-writes.js), so this takes the already-
// computed {id, domain, topic} rows, same division of labour think.js uses
// for commitThinkExtraction's classifications.
function backfillClassifyBatch(classifications = []) {
  return brain.getDb().transaction(() => {
    let count = 0;
    for (const c of classifications) {
      brain.updateMemoryClassification(c.id, c.domain, c.topic);
      count += 1;
    }
    return count;
  }).immediate();
}

function backfillEntityLinkBatch(batch = [], ownerName) {
  const { linkKnowledgeToEntities } = require('../extraction/entity-normalizer');
  return brain.getDb().transaction(() => {
    let linked = 0;
    for (const k of batch) {
      try {
        const result = linkKnowledgeToEntities(k, ownerName);
        if (result.subjectEntity || result.objectEntity) linked += 1;
      } catch { /* expected: a single row's entity-link failure (bad subject/object shape) must not abort the whole batch — same best-effort contract the inline try/catch had before this became a custom write */ }
    }
    return linked;
  }).immediate();
}

// The job child resolves names read-only (extraction/entity-link-planner.js) and ships
// only decisions; this commits them in ONE short transaction with no entities scan. A `create`
// carries a pendingKey so later mentions in the batch ({ pendingKey }) reuse the inserted id.
// A same-named entity inserted by another writer after the planner's snapshot (think.js, the chat
// tool) is reused via an INDEXED lookup, never a scan. The planner folds ASCII case (SQLite LOWER
// semantics), so the lookup is ASCII-case-insensitive too: COLLATE NOCASE is exactly that fold and
// idx_entities_name_nocase (migration 85) serves it. A planned entityId can come from a resolver cache
// up to 10 minutes old, so it is verified by primary key; a vanished entity leaves that side unlinked.
const ENTITY_BY_NAME_SQL = 'SELECT id FROM entities WHERE canonical_name = ? COLLATE NOCASE ORDER BY rowid LIMIT 1';
const ENTITY_EXISTS_SQL = 'SELECT id FROM entities WHERE id = ?';

function commitEntityLinks(plans = []) {
  return brain.getDb().transaction(() => {
    const byName = brain.getDb().prepare(ENTITY_BY_NAME_SQL);
    const exists = brain.getDb().prepare(ENTITY_EXISTS_SQL);
    const created = new Map();
    const reused = new Map();
    let linked = 0;
    const idOf = (side) => {
      if (!side) return null;
      if (side.entityId) return exists.get(side.entityId) ? side.entityId : null;
      if (side.create && !created.has(side.pendingKey)) {
        const existing = byName.get(side.create.canonical_name);
        if (existing) reused.set(side.pendingKey, existing.id);
        created.set(side.pendingKey, existing ? existing.id : brain.insertEntity(side.create).id);
      }
      return created.get(side.pendingKey) || null;
    };
    for (const plan of plans) {
      const subjectId = idOf(plan.subject);
      const objectId = idOf(plan.object);
      if (!subjectId && !objectId) continue;
      brain.updateKnowledgeEntityLinks(plan.id, subjectId, objectId);
      linked += 1;
    }
    return { linked, created: created.size - reused.size };
  }).immediate();
}

// skills/claude-code-reader.js's _syncOneSkillReference used
// a local `db.transaction()` around a SELECT (dedupe check) + either a raw
// UPDATE or a `brain.insertMemory()` — same atomicity problem, same fix.
function syncSkillReference(payload = {}) {
  const { sourceId, content, metadata } = payload;
  const db = brain.getDb();
  return db.transaction(() => {
    const existing = db.prepare(
      "SELECT id, content FROM memories WHERE source = 'skill_reference' AND source_id = ? LIMIT 1"
    ).get(sourceId);
    if (existing && existing.content === content) return { changed: false };
    if (existing) {
      db.prepare(
        'UPDATE memories SET content = ?, metadata = ?, timestamp = ? WHERE id = ?'
      ).run(content, metadata, new Date().toISOString(), existing.id);
      return { changed: true, updatedId: existing.id };
    }
    brain.insertMemory({
      source: 'skill_reference',
      source_id: sourceId,
      memory_type: 'skill_reference',
      direction: 'observed',
      content,
      timestamp: new Date().toISOString(),
      metadata,
    });
    return { changed: true };
  }).immediate();
}

// The remaining worker-job writes that were raw SQL
// (`db.prepare('UPDATE …').run()`, `db.transaction(…)`, `runChunkedWriteTransaction(…)`)
// instead of a `brain.<verb>()` export — invisible to brainWrite's dispatch until moved
// here as named custom writes, same pattern as commitThinkExtraction above. See
// packages/agent/utils/dedup.js, loops/backfill.js, memory/consolidation.js,
// eval/promoter.js, eval/weekly-eval-loop.js for the callers.

// utils/dedup.js's purgeDuplicates: ONE PURGE_CHUNK-sized chunk of duplicate groups per
// call (the caller loops chunks and awaits this per chunk) — preserves the per-chunk
// commit/lock-release shape the local runChunkedWriteTransaction used to provide. dedup.js's
// comment explains why that shape matters: releasing the
// cross-process write lock between chunks on a multi-GB memories table).
function dedupArchiveGroups(payload = {}) {
  const { randomUUID } = require('node:crypto');
  const { groups, now } = payload;
  const db = brain.getDb();
  let archived = 0;
  const archivedIds = [];
  return db.transaction(() => {
    for (const group of Array.isArray(groups) ? groups : []) {
      const groupId = randomUUID();
      for (const dup of Array.isArray(group?.duplicates) ? group.duplicates : []) {
        const res = db.prepare("UPDATE memories SET archived_at = ?, dedup_group = ? WHERE id = ? AND archived_at IS NULL")
          .run(now, groupId, dup.id);
        if (res.changes) {
          archived += res.changes;
          archivedIds.push(dup.id);
        }
      }
    }
    return { archived, archivedIds };
  }).immediate();
}

// loops/backfill.js's indexBatch() fallback (used only when the brain owner is
// unavailable — i.e. this process already holds the brain read-write, per that
// function's own comment) — converted anyway because the gate's raw-SQL check can't see
// that reachability proof, and the batch is small and easy to route like every sibling
// backfill batch (backfillClassifyBatch et al., above).
function backfillInsertMemoryIndexBatch(entries = []) {
  const errorSink = require('../lib/error-sink');
  let count = 0;
  let failed = 0;
  brain.getDb().transaction(() => {
    for (const entry of Array.isArray(entries) ? entries : []) {
      try {
        brain.insertMemoryIndex(entry);
        count += 1;
      } catch (error) {
        failed += 1;
        errorSink.report('backfill', 'index-write', error, { memory_id: entry.memory_id });
      }
    }
  }).immediate();
  return { inserted: count, failed };
}

// loops/backfill.js's noiseStripBatch(): stripNoise() (pure, no DB) already ran in the
// caller — `changed` is the plain-data { id, cleaned } pairs for rows that actually
// changed, so this custom write is just the UPDATE loop.
function backfillStripNoiseBatch(changed = []) {
  const db = brain.getDb();
  const strippedIds = [];
  db.transaction(() => {
    for (const item of Array.isArray(changed) ? changed : []) {
      db.prepare('UPDATE memories SET content_raw = content, content = ? WHERE id = ?').run(item.cleaned, item.id);
      strippedIds.push(item.id);
    }
  }).immediate();
  return { stripped: strippedIds.length, strippedIds };
}

// loops/backfill.js's markEmbedFailed(): one bounded UPDATE across N ids.
function backfillMarkEmbedFailed(ids = []) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return { updated: 0 };
  const db = brain.getDb();
  const placeholders = list.map(() => '?').join(',');
  const res = db.prepare(
    `UPDATE memories SET embed_failed_count = COALESCE(embed_failed_count,0) + 1 WHERE id IN (${placeholders})`
  ).run(...list);
  return { updated: res.changes || 0 };
}

// memory/consolidation.js's file lease (kv_store-backed): acquire/renew/release are each
// one atomic get-then-decide-then-set-or-delete — moved here whole (like every other
// entry in this file) rather than exposing kv_store get/set/delete as separate calls,
// which would reopen the same race an owner-routed two-step get+set would have.
// `isProcessAlive` is duplicated (not imported from consolidation.js) because this module
// must not require anything under loops/ back into memory/ — see the file header comment
// about lib/ layering; this is a two-line pure function, not worth a shared module.
const CONSOLIDATION_LEASE_KEY = 'coding_memory_consolidation:lease:v1';

function _consolidationProcessIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function _consolidationParseLease(value) {
  try {
    const parsed = JSON.parse(value || 'null');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function _consolidationLeaseSet(db, value) {
  db.prepare(`
    INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(CONSOLIDATION_LEASE_KEY, value);
}

function consolidationLeaseAcquire({ pid, token, ttlMs, nowMs } = {}) {
  const db = brain.getDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(CONSOLIDATION_LEASE_KEY);
    const current = row ? _consolidationParseLease(row.value) : null;
    const expiry = Date.parse(current?.expiresAt || current?.expires || '');
    const expiryGraceMs = current?.renewedAt ? Math.max(0, Number(current.ttlMs) || ttlMs) * 4 : 0;
    const live = current?.token
      && Number.isFinite(expiry)
      && expiry + expiryGraceMs > nowMs
      && _consolidationProcessIsAlive(Number(current.pid));
    if (live) return { acquired: false, owner: current };
    const leaseValue = {
      pid, token, ttlMs,
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    _consolidationLeaseSet(db, JSON.stringify(leaseValue));
    return { acquired: true, reclaimed: Boolean(current?.token), lease: leaseValue };
  }).immediate();
}

function consolidationLeaseRenew({ token, ttlMs, nowMs } = {}) {
  const db = brain.getDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(CONSOLIDATION_LEASE_KEY);
    const current = row ? _consolidationParseLease(row.value) : null;
    if (!current || current.token !== token) return { renewed: false };
    const renewed = { ...current, renewedAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + ttlMs).toISOString() };
    _consolidationLeaseSet(db, JSON.stringify(renewed));
    return { renewed: true };
  }).immediate();
}

function consolidationLeaseRelease({ token } = {}) {
  const db = brain.getDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(CONSOLIDATION_LEASE_KEY);
    const current = row ? _consolidationParseLease(row.value) : null;
    if (!current || current.token !== token) return { released: false };
    db.prepare('DELETE FROM kv_store WHERE key = ?').run(CONSOLIDATION_LEASE_KEY);
    return { released: true };
  }).immediate();
}

// eval/promoter.js / eval/weekly-eval-loop.js: the two small standalone writes each
// module had left after their other writes already routed through brainWrite.
function promoterStampLastPromotionAlert({ model, taskType } = {}) {
  const db = brain.getDb();
  const res = db.prepare('UPDATE model_task_scores SET last_promotion_alert = datetime("now") WHERE model = ? AND task_type = ?')
    .run(model, taskType);
  return { updated: res.changes || 0 };
}

function evalInsertRegressionAlert({ id, benchmarkId, model, provider, baselineAvg, currentScore, dropPct } = {}) {
  const db = brain.getDb();
  db.prepare(`
    INSERT OR IGNORE INTO eval_regression_alerts
      (id, benchmark_id, model, provider, baseline_avg, current_score, drop_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, benchmarkId, model, provider, baselineAvg, currentScore, dropPct);
  return { ok: true };
}

// activityLogAppend/activityLogMarkRead/activityLogPrune moved
// OUT of this file to lib/activity-log.js's own `_commitActivityLogXxx` functions —
// lib/activity-log.js needed a local implementation (not this shared registry) to avoid a
// lib/ -> loops/ dependency-lint edge; see that file's header comment. The owner-routed
// path below now requires lib/activity-log.js directly instead of this file.

// loops/ingest.js's insertMemoryBatch(): reached only when parentBrainOwner is
// unavailable (this process holds the brain read-write, per that function's own header
// comment) — one chunk of memories per call.
function ingestInsertMemoryBatch(memories = []) {
  const db = brain.getDb();
  const results = [];
  db.transaction(() => {
    for (const mem of Array.isArray(memories) ? memories : []) {
      const result = brain.insertMemory(mem);
      results.push(result || null);
    }
  }).immediate();
  return results;
}

// Compatibility only: automatic physical optimization was retired because DDL/FTS/vector
// rebuilds and VACUUM are disruptive in a live owner. Keep the named custom operation so
// direct and owner-routed legacy callers receive the same typed offline-only denial.
function runDbOptimizeMigration() {
  const error = new Error('Offline maintenance required: stop Memda and run scripts/db-optimize/migrate.js --keep-lost-and-found.');
  error.code = 'MEMDA_OFFLINE_MAINTENANCE_REQUIRED';
  throw error;
}

function recordProviderHealthStatus(status) {
  return require('../llm/provider-health-state').recordProviderHealthStatus(status, { brain });
}

// The adapter's reconcile() re-scan calls
// these through loops/ingest.js's brainWrite() -- same single-statement-write
// contract as the rest of this file (no long lock hold). Neither ever DELETEs a
// memory row: an unsend is recorded, not erased, so an already-recalled memory's
// id/provenance survives the source message's own removal.
function ingestTombstoneMemory(source, sourceId) {
  // Review fix: reconcile's window trails last_rescan_at by 3600s while ticks
  // run every ~60s, so an already-tombstoned row is re-selected for up to an
  // hour of ticks. The `content <> '[unsent]'` guard makes every pass after
  // the first a true no-op (0 changes) instead of re-writing an identical row
  // and re-touching metadata on every tick.
  const result = brain.getDb().prepare(`
    UPDATE memories
       SET content = '[unsent]',
           content_raw = NULL,
           importance = 0,
           metadata = json_set(COALESCE(metadata, '{}'), '$.unsent', 1)
     WHERE source = ? AND source_id = ? AND COALESCE(content, '') <> '[unsent]'
  `).run(source, sourceId);
  return { changes: result.changes };
}

function ingestUpdateMemoryContent(source, sourceId, content, metadataPatch) {
  // Review fix: same re-selection-window issue as ingestTombstoneMemory above --
  // guard on the content actually changing so an unchanged re-scan of an
  // already-applied edit doesn't reset extraction_status back to 'pending'
  // (which would otherwise churn the think loop's re-extraction queue once
  // per tick for up to an hour).
  const patch = typeof metadataPatch === 'string' ? metadataPatch : JSON.stringify(metadataPatch || {});
  const result = brain.getDb().prepare(`
    UPDATE memories
       SET content = ?,
           content_raw = NULL,
           extraction_status = 'pending',
           metadata = json_patch(COALESCE(metadata, '{}'), ?)
     WHERE source = ? AND source_id = ? AND COALESCE(content, '') <> ?
  `).run(content, patch, source, sourceId, content);
  return { changes: result.changes };
}

// The conversation subscriber's writes. Each is
// ONE immediate transaction so a page and the cursor that describes it commit together:
// a crash between the two can neither lose a page nor replay one against a moved cursor.
// Same function on the direct-RW path (loops/brain-write.js) and the owner-routed path
// (workers/brain-owner-worker.js CUSTOM_BRAIN_CALLS).
const CONVERSATION_SUBSCRIBER_STATE_KEY = 'conversation_subscriber:v1';

function _writeSubscriberState(db, state) {
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(CONVERSATION_SUBSCRIBER_STATE_KEY, JSON.stringify(state));
}

// Upserts CTM items: skips inadmissible ones (a poison row must not wedge the feed), never
// touches a row whose origin is 'memda', suffixes position collisions, then marks
// every written key origin 'ctm'. Returns { applied, skipped }.
//
// This is ONE of the two CLOSED owner operations the trusted
// subscriber page handoff reaches, so it is also the ONLY place the page's raw SOURCE CUSTODY is split
// off an item body. `originSchema` is the page's own literal-integer-1 flag: it says only HOW to read
// the `authority` strings the page carries (1 = the CTM store had its custody column), never that the
// page is authentic — the trust is this callsite plus the configured client that produced the page.
// `splitTrustedProjectionPage` seals the resulting map inside THIS process, so the seal never crosses an
// IPC boundary, and it removes nothing but `authority`, so every other unknown field still reaches
// admission and is still rejected.
function _upsertCtmItems(db, items, { originSchema } = {}) {
  const projection = require('../memory/conversation-projection-v2');
  const { admitDurableText } = require('@memda/shared/conversation-admission');
  const { splitTrustedProjectionPage } = require('../memory/conversation-projection-custody');
  const originOf = db.prepare('SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key = ?');
  const markCtm = db.prepare(`INSERT INTO conversation_projection_origins_v2(stable_key, origin)
    VALUES (?, 'ctm') ON CONFLICT(stable_key) DO UPDATE SET origin = 'ctm' WHERE origin IS NOT 'ctm'`);
  const page = splitTrustedProjectionPage(items, { originSchema });
  const candidates = [];
  let skipped = 0;
  for (const item of page.candidates) {
    if (admitDurableText(item).action !== 'persist_text') { skipped += 1; continue; }
    const origin = originOf.get(String(item.stableKey));
    if (origin && origin.origin === 'memda') { skipped += 1; continue; }
    candidates.push(item);
  }
  if (!candidates.length) return { applied: 0, skipped, keys: [] };
  const placed = projection.placeCtmItems(db, candidates);
  const committed = projection.commitConversationProjectionV2(db, placed, {
    trustedProjectionBindings: page.bindings,
  });
  for (const item of placed) markCtm.run(String(item.stableKey));
  return {
    applied: Number(committed.inserted || 0) + Number(committed.corrected || 0)
      + Number(committed.placementChanged || 0) + Number(committed.metadataChanged || 0),
    skipped,
    keys: placed.map((item) => String(item.stableKey)),
  };
}

// deletes -> events -> state. An event with item === null removes that one row
// (origin 'ctm' only). Returns { applied, deleted, skipped }.
// The page's own custody flag travels with the page it describes, so a feed page and a
// snapshot page are read the same way. A pre-custody CTM store reports 0 and its items carry no
// authority, which downgrades any stale proof exactly like an explicit unknown.
function applyConversationFeedPage({ deletes = [], events = [], state, originSchema = 0 } = {}) {
  const db = brain.getDb();
  const projection = require('../memory/conversation-projection-v2');
  return db.transaction(() => {
    let deleted = 0;
    for (const entry of Array.isArray(deletes) ? deletes : []) {
      deleted += projection.deleteCtmProjectionRows(db, { sessionId: entry.session_id, stableKey: entry.stable_key ?? null });
    }
    const upserts = [];
    for (const event of Array.isArray(events) ? events : []) {
      if (event.item == null) {
        deleted += projection.deleteCtmProjectionRows(db, { sessionId: event.session_id, stableKey: event.stable_key });
      } else {
        upserts.push(event.item);
      }
    }
    const { applied, skipped } = _upsertCtmItems(db, upserts, { originSchema });
    _writeSubscriberState(db, state);
    return { applied, deleted, skipped };
  }).immediate();
}

// Snapshot page: upsert + origin 'ctm' + desired keys + state, atomically. firstPage starts a
// new walk, so keys left by an interrupted earlier walk are cleared in the same transaction.
// Returns { applied, skipped }.
function applyConversationSnapshotPage({ items = [], state, firstPage = false, originSchema = 0 } = {}) {
  const db = brain.getDb();
  return db.transaction(() => {
    if (firstPage) db.prepare('DELETE FROM conversation_subscriber_desired_v2').run();
    const { applied, skipped } = _upsertCtmItems(db, items, { originSchema });
    const addDesired = db.prepare('INSERT OR IGNORE INTO conversation_subscriber_desired_v2(stable_key) VALUES (?)');
    for (const item of Array.isArray(items) ? items : []) addDesired.run(String(item.stableKey));
    _writeSubscriberState(db, state);
    return { applied, skipped };
  }).immediate();
}

// Bootstrap finish: prune origin='ctm' rows absent from the desired set, then (once, and
// only after that prune is exhausted) path-B rows -- no origins row and a *-jsonl:* session id.
//
// Blocker 5 (the CTM-side first-boot rebuild's twin, tools/conversation-storage-v2-prune-keep.js):
// a rebuild/prune PROJECTS CTM; it is not an authority that may destroy content CTM no longer holds.
// A stale origin='ctm' row is therefore deleted ONLY when an equal-content row (same session_id +
// kind + text, `projectionContentDigest`) survives this function; every other stale row is KEPT in
// place with origin 'ctm' (so a later native backfill cannot silently rewrite it), its notes and
// artifacts untouched. The incident this mirrors: CTM re-keyed a turn (an equal-content row is
// re-projected -> the prune is fine), or CTM deleted/rolled it back (a CTM restore -- then the brain
// row is the last copy and must be kept).
//
// Termination: a kept row stays origin='ctm' and stays out of the desired set, so it is still a
// candidate on the next call. The pass therefore pages by stable_key inside THIS call and runs to the
// end of the candidate range: a batch of nothing but kept rows still reaches `done` (the caller,
// memory/conversation-subscriber.js:220-226, throws if a caller-loop of calls never returns done) and
// the decide-once survivor set means the verdict can never depend on the batch order. A partial call
// (an interrupted transaction) rolls back whole and is safely repeated. The state document is written
// only on the completing call, as before.
function finishConversationBootstrap({ state, batchLimit = 500, log } = {}) {
  const db = brain.getDb();
  const pruneKeep = require('../../../tools/conversation-storage-v2-prune-keep');
  const limit = Math.max(1, Math.min(5000, Number(batchLimit) || 500));
  const result = db.transaction(() => {
    // Decided ONCE, before any delete: the content of the rows this function leaves behind -- the
    // walk's desired keys, rows with a non-'ctm' origin, and legacy unmarked non-path-B rows. The
    // path-B rows this function deletes a few statements below are deliberately NOT in it (see
    // bootstrapSurvivorContentDigests), and neither are the stale candidates themselves.
    const survivors = pruneKeep.bootstrapSurvivorContentDigests(db);
    // `(? = '' OR ...)` so the very first page is not filtered by its own empty cursor: an empty
    // stable_key is refused by every writer, but never silently skipped by the walk either.
    const stale = db.prepare(`SELECT o.stable_key AS stable_key,p.session_id AS session_id,p.kind AS kind,p.text AS text
      FROM conversation_projection_origins_v2 o
      JOIN conversation_projection_v2 p ON p.stable_key = o.stable_key
      LEFT JOIN conversation_subscriber_desired_v2 d ON d.stable_key = o.stable_key
      WHERE o.origin = 'ctm' AND d.stable_key IS NULL AND (? = '' OR o.stable_key > ?)
      ORDER BY o.stable_key LIMIT ?`);
    const removeOrigin = db.prepare("DELETE FROM conversation_projection_origins_v2 WHERE stable_key = ? AND origin = 'ctm'");
    const removeRow = db.prepare('DELETE FROM conversation_projection_v2 WHERE stable_key = ?');
    let pruned = 0;
    let kept = 0;
    let afterKey = '';
    for (;;) {
      const batch = stale.all(afterKey, afterKey, limit);
      if (!batch.length) break;
      const removable = [];
      for (const row of batch) {
        if (survivors.has(pruneKeep.projectionContentDigest(row))) removable.push(row.stable_key);
        else kept += 1; // kept in place: row, origin 'ctm' and its artifacts are untouched below
      }
      // The notes registered against these sources are removed by the SAME helper the feed's own
      // delete path uses, in this transaction, before the source rows go -- and ONLY for pruned keys.
      invalidateProjectionArtifacts(db, removable);
      for (const key of removable) { removeOrigin.run(key); removeRow.run(key); }
      pruned += removable.length;
      if (batch.length < limit) break;
      afterKey = String(batch[batch.length - 1].stable_key);
    }

    let pathbDeleted = 0;
    if (!(state && state.pathb_cleanup_done === true)) {
      const pathB = db.prepare(`SELECT p.stable_key FROM conversation_projection_v2 p
        LEFT JOIN conversation_projection_origins_v2 o ON o.stable_key = p.stable_key
        WHERE o.stable_key IS NULL AND p.session_id GLOB '*-jsonl:*' LIMIT ?`).all(limit).map((row) => row.stable_key);
      // A path-B row is unmarked, so nothing can be registered against it today; running the same
      // helper anyway keeps one deletion path (it is a bounded, indexed lookup and returns nothing).
      invalidateProjectionArtifacts(db, pathB);
      for (const key of pathB) removeRow.run(key);
      pathbDeleted = pathB.length;
      if (pathB.length >= limit) return { pruned, kept, pathb_deleted: pathbDeleted, done: false };
    }
    db.prepare('DELETE FROM conversation_subscriber_desired_v2').run();
    _writeSubscriberState(db, { ...state, pathb_cleanup_done: true });
    return { pruned, kept, pathb_deleted: pathbDeleted, done: true };
  }).immediate();
  // One stderr count line per COMPLETING call, written after the commit (the CTM side's
  // rebuildJournalRecord shape) so a stderr failure can never roll the prune back.
  if (result.done) pruneKeep.bootstrapJournalRecord(result, log ? { log } : undefined);
  return result;
}

// The helper-rules record's four
// writes. lib/helper-rules/store.js owns the SQL and takes the handle; these wrappers are
// what brainWrite resolves — same function on the direct (RW) path and on the owner-routed
// path (workers/brain-owner-worker.js's CUSTOM_BRAIN_CALLS). A fifth
// (helperRulesSetGrade): the spot-check grader's verdict on one explore row; two more below it
// are the close-by-worker and relabel paths.
function helperRulesRecordOutcome(outcome) {
  return require('../lib/helper-rules/store').recordOutcome(brain.getDb(), outcome);
}

function helperRulesCloseOutcome(id, patch) {
  return require('../lib/helper-rules/store').closeOutcome(brain.getDb(), id, patch);
}

// The close path is keyed on the row's worker_id, so a Memda
// restart, an evicted in-memory map or a second process cannot orphan an open row.
function helperRulesCloseOutcomeByWorker(workerId, patch) {
  return require('../lib/helper-rules/store').closeOutcomeByWorker(brain.getDb(), workerId, patch);
}

// The one-time relabel + recovery pass (idempotent — the second
// run changes nothing). The daily tick calls it too.
function helperRulesRelabel(options) {
  return require('../lib/helper-rules/store').relabel(brain.getDb(), options);
}

function helperRulesSetCellState(cellKey, options) {
  return require('../lib/helper-rules/store').setCellState(brain.getDb(), cellKey, options);
}

// The tick, plus the two owner-side ends of the delegate-facts refresh.
// All three run in the brain owner (this module executes there through CUSTOM_BRAIN_CALLS), so:
//   - no phase  = the daily tick's own steps (sweep/relabel/cells) + the CANDIDATE READ;
//   - 'candidates' = just the read, for a caller that runs a different window than the tick;
//   - 'apply'   = the batch write of the CTM answers the (credential-holding) caller fetched.
// The CTM fetch itself is NOT here: the owner's env has no CTM token and its queue runs one op at a
// time, so a fetch in this process both fails 401 and blocks every other brain write. These phases
// are why no second CUSTOM_BRAIN_CALLS key is needed — adding one would also require
// brain/owner-call-whitelist.js, api-memda.js's mirror and lib/brain-owner-op-priority.js.
function helperRulesDailyTick(payload) {
  const store = require('../lib/helper-rules/store');
  const options = payload && typeof payload === 'object' ? payload : {};
  if (options.phase === 'candidates') return store.delegateFactCandidates(brain.getDb(), options);
  if (options.phase === 'apply') return store.applyDelegateFacts(brain.getDb(), options);
  return store.dailyTick(brain.getDb(), options);
}

// One delegate_route_decisions row per routed launch.
function helperRulesRecordRouteDecision(payload) {
  return require('../llm/delegate-router').recordRouteDecision(brain.getDb(), payload);
}

function helperRulesSetGrade(id, gradeJson) {
  return require('../lib/helper-rules/store').setGrade(brain.getDb(), id, gradeJson);
}

// An owner write of one delegate row's deterministic program verdict.
// Like setGrade it is pure DB and fire-and-forget from the hook; unlike setGrade it does NOT
// re-evaluate the cell (a verdict changes no state).
function helperRulesSetProgramVerdict(rowId, verdictJson) {
  return require('../lib/helper-rules/store').setProgramVerdict(brain.getDb(), rowId, verdictJson);
}

// The v2 clock seed walk. One bounded page per call, on the OWNER's connection —
// the walk writes brain_row_clock / brain_local_seq / brain_vv, and its caller (the scheduler
// job, which runs in a worker holding a read-only handle) must not write them itself. Same
// CUSTOM_BRAIN_CALLS seam as the v1 backfill batches above; the walk's own kv cursor makes it
// resumable, and clock writes fire no capture trigger, so it enqueues no outbox row.
function brainSyncClockSeed(options = {}) {
  return require('../brain/brain-sync-store').seedClockPage(brain.getDb(), options);
}

// The join import's ONE bounded page per call. Like the clock seed above, the caller
// is a scheduler job; the page writes the four replicated tables with the connection-scoped
// sentinel on (inside brain/brain-join.js), so it must run on the owner's write connection, not
// the job's read-only handle. The kv cursor makes it resumable after a crash.
function brainSyncV2JoinStep(options = {}) {
  return require('../brain/brain-join').joinImportStep(brain.getDb(), options);
}

// Scoped readable notes (remember/correct/forget).
// The storage core is brain/agent-memory.js — a FACTORY over the existing brain exports (no
// brain.js edit): the knowledge primitives are injected here and the module wraps every mutation
// in ONE immediate transaction. Lazily instantiated so requiring this file never opens the DB.
// `detectRuleHostHygiene` is brain.js's OWN restricted-host rule detector, passed through so a
// note whose prose trips it is refused before any write (never stored redacted, never echoed back);
// the detector's behaviour and policy stay where they already live.
// Same direct-RW/owner-routed seam as commitThinkExtraction: this function is what brainWrite
// resolves on the direct path and what workers/brain-owner-worker.js CUSTOM_BRAIN_CALLS resolves
// when routed to the owner.
let _agentMemoryModule = null;

function _agentMemory() {
  if (!_agentMemoryModule) {
    _agentMemoryModule = require('../brain/agent-memory')({
      getDb: () => brain.getDb(),
      insertKnowledge: (...args) => brain.insertKnowledge(...args),
      getKnowledge: (id) => brain.getKnowledge(id),
      updateKnowledgeStatus: (id, status) => brain.updateKnowledgeStatus(id, status),
      registerPromptArtifactProvenance: (input) => brain.registerPromptArtifactProvenance(input),
      detectRuleHostHygiene: (input) => brain.detectRuleHostHygiene(input),
    });
  }
  return _agentMemoryModule;
}

function commitAgentMemory(options) {
  return _agentMemory().commitAgentMemory(options);
}

// The reversible knowledge audit — one immediate
// transaction that quarantines a manifest's candidates (status `disputed` + a before-state stamp)
// or restores a receipt's rows exactly. Same lazily-instantiated factory seam as commitAgentMemory
// above: brain/agent-memory-audit.js opens/initializes nothing, and this function is what both the
// direct (RW) path and workers/brain-owner-worker.js resolve.
let _agentMemoryAuditModule = null;

function _agentMemoryAudit() {
  if (!_agentMemoryAuditModule) {
    _agentMemoryAuditModule = require('../brain/agent-memory-audit')({ getDb: () => brain.getDb() });
  }
  return _agentMemoryAuditModule;
}

function commitAgentMemoryAudit(options = {}) {
  const action = options && options.action;
  if (action === 'quarantine') return _agentMemoryAudit().applyAuditManifest({ manifest: options.manifest });
  if (action === 'restore') return _agentMemoryAudit().restoreAuditManifest({ receipt: options.receipt });
  return { ok: false, reason: 'invalid_action' };
}

// The two writing-rule STATUS transitions, registered here
// so `brainWrite` can reach them from a process whose brain is not open read-write. They were already
// allow-listed for the owner worker (brain/owner-call-whitelist.js, workers/brain-owner-custom-calls.js
// — `ownerSupersedeInto` / `ownerSetShown`), but a name in the whitelist is not the same thing as an
// entry in this map, which is what brainWrite consults FIRST on its direct path (loops/brain-write.js).
// LAZY require: brain/agent-memory-writing requires ../memory/voice-band, and this module loads at
// brain-init time, so the cycle is broken by resolving it at call time (the same seam the two
// functions above use).
function writingRuleSupersedeInto(payload = {}) {
  return require('../brain/agent-memory-writing').ownerSupersedeInto(brain, payload);
}

function writingRuleSetShown(payload = {}) {
  return require('../brain/agent-memory-writing').ownerSetShown(brain, payload);
}

// The utility pass's ONE write. `memory/claim-utility.js` runs
// as the last step of the daily claim-loop, which runs in the read-only scheduler worker, so its
// confidence write crosses to the owner — and it crosses HERE, next to the writing-rule transitions
// above, because a name in the owner-call whitelist is not the same thing as an entry in this map
// (loops/brain-write.js consults this map FIRST on its direct path). `setKnowledgeConfidence` itself
// refuses a `stated` row (`stated_rule_immutable`): the owner's own words are never re-scored.
function knowledgeSetConfidence(payload = {}) {
  return require('../brain/knowledge-confidence').setKnowledgeConfidence(brain, payload.id, payload.confidence);
}

// The NARROW
// note-maintenance supersede. The daily note-maintenance job (memory/note-dedupe.js) runs in the
// scheduler worker, whose brain handle is read-only, so its one write crosses to the owner — and it
// crosses HERE, not through the generic `supersedeKnowledge` (which is deliberately NOT whitelisted: a
// bare supersede has no scope check). The SAME-SET guard runs INSIDE this operation, on the owner's own
// connection, on the rows as they are at write time (brain/note-set-rows.js `maintenanceGuard`), so a
// cross-set call is refused by the process that holds the write, not only by the caller
// (memory/note-sets.js pre-checks with the same function and then calls this op).
//
// LAZY require of ../brain/note-set-rows: it is a read-only shaper over the same handler, but the
// sibling seam below resolves its dependency at call time and this file loads at brain-init time.
function noteMaintenanceSupersede(payload = {}) {
  const { oldId, newId } = payload || {};
  const guard = require('../brain/note-set-rows').maintenanceGuard(brain.getDb(), oldId, newId);
  if (!guard.ok) return guard;
  brain.supersedeKnowledge(oldId, newId);
  return { ok: true, reason: null, key: guard.key };
}

// The native PROOF STAMP — ONE metadata-only patch on a native knowledge
// row, written by adapters/memory-file-knowledge.js's stampNativeProofs() through brainWrite (so a
// read-only ingest worker reaches it here, on the owner's write connection, like every other
// custom write). The payload is `{ row_id, metadata_json }`; both are required, and a row that has
// gone away is a refusal rather than a silent success.
//
// `last_confirmed = last_confirmed` is deliberate and load-bearing: the v2 capture trigger is
// `AFTER UPDATE OF <watch columns>` and `metadata_json` is NOT one of them
// (brain/brain-sync-v2-schema.js BRAIN_SYNC_WATCH_COLUMNS.knowledge), so a metadata-only UPDATE
// would advance no clock row and the stamp would never leave this machine. Naming an unchanged
// watch column makes the write a replication event without changing any value: the row's clock
// advances and the feed's own live read (`SELECT *`) carries the new metadata_json.
function commitNativeProof(payload = {}) {
  const rowId = payload && typeof payload.row_id === 'string' ? payload.row_id : '';
  const metadataJson = payload && typeof payload.metadata_json === 'string' ? payload.metadata_json : '';
  if (!rowId || !metadataJson) return { ok: false, reason: 'invalid_payload' };
  const result = brain.getDb()
    .prepare('UPDATE knowledge SET metadata_json = ?, last_confirmed = last_confirmed WHERE id = ?')
    .run(metadataJson, rowId);
  return result.changes > 0 ? { ok: true } : { ok: false, reason: 'row_missing' };
}

// The running-fact ROW writes. `brain/running-facts.js` holds the
// fact store and runs in three places that do NOT own a read-write brain: the MCP server process
// (`memda_fact set/resolve` — see memory/writing-rule-tool.js's header for the standalone
// `initReadonlyDb` open) and the scheduler worker that runs `conversation-subscriber`
// (jobs/lib/scheduler-worker-jobs.js 'conversation-subscriber' → memory/conversation-subscriber.js
// → brain/running-facts.js#promotePendingFacts). Both reach this op through
// `brainWrite('commitRunningFactRow', …)`, which resolves HERE on the direct path (loops/brain-write.js
// consults this map first) and in workers/brain-owner-custom-calls.js on the owner-routed path.
//
// WHY NOT commitAgentMemory. That door is the POLICY write for readable agent-memory notes
// (remember/correct/forget, with `context` scope eligibility and a custody re-proof per action,
// brain/agent-memory.js). A fact row is a different animal: its own validity window
// (`valid_from = since`, `valid_to = review_at`) is stamped at insert time, and the lifecycle
// advances it with an ARBITRARY metadata patch (`lifecycle`, `review_at`, `contradiction_at`, …)
// plus a `status` transition. commitAgentMemory has no operation for "replace metadata_json on row
// id and set status/valid_to", so the window and the patch are expressed here instead — ONE op, two
// shapes, both carrying EXACTLY the SQL the store used to run on its own handle.
//
// ATOMIC BY CONSTRUCTION. The insert is `insertKnowledge` (the same primitive every knowledge row
// uses — id minting, the restricted-host hygiene pass and provenance registration included) and
// the valid_from/valid_to stamp that follows it run inside ONE immediate transaction, so a crash can
// never leave a fact row with the knowledge table's default window.
//
// REPLICATION. `metadata_json` is NOT a brain-sync watch column
// (brain/brain-sync-v2-schema.js BRAIN_SYNC_WATCH_COLUMNS.knowledge), so a metadata-only patch names
// an unchanged watch column (`last_confirmed = last_confirmed`) exactly as commitNativeProof does, or
// the row's clock would never advance and the new metadata would never leave this machine.
function commitRunningFactRow(payload = {}) {
  const op = payload && typeof payload.op === 'string' ? payload.op : '';
  const db = brain.getDb();
  if (op === 'insert') {
    const row = payload && payload.row && typeof payload.row === 'object' ? payload.row : null;
    const knowledge = row ? row.knowledge : null;
    const validFrom = row && typeof row.valid_from === 'string' ? row.valid_from : '';
    const validTo = row && typeof row.valid_to === 'string' ? row.valid_to : '';
    if (!knowledge || !validFrom || !validTo) return { ok: false, reason: 'invalid_payload' };
    const run = db.transaction(() => {
      const inserted = brain.insertKnowledge(knowledge);
      if (!inserted || !inserted.id) throw new Error('running-fact row insert returned no id');
      db.prepare('UPDATE knowledge SET valid_from = ?, valid_to = ? WHERE id = ?')
        .run(validFrom, validTo, inserted.id);
      return { ok: true, id: inserted.id };
    });
    return run.immediate();
  }
  if (op === 'patch') {
    const rowId = payload && typeof payload.id === 'string' ? payload.id : '';
    const metadataJson = payload && typeof payload.metadata_json === 'string' ? payload.metadata_json : '';
    if (!rowId || !metadataJson) return { ok: false, reason: 'invalid_payload' };
    const sets = ['metadata_json = ?', 'last_confirmed = last_confirmed'];
    const params = [metadataJson];
    if (typeof payload.status === 'string' && payload.status) { sets.push('status = ?'); params.push(payload.status); }
    if (typeof payload.valid_to === 'string' && payload.valid_to) { sets.push('valid_to = ?'); params.push(payload.valid_to); }
    params.push(rowId);
    // Scoped to running-fact rows: this owner-side op must never rewrite an arbitrary knowledge row
    // by id. The note type literal is brain/running-facts.js FACT_NOTE_TYPE.
    const result = db.prepare(
      `UPDATE knowledge SET ${sets.join(', ')} WHERE id = ? AND json_valid(metadata_json)`
      + " AND json_extract(metadata_json,'$.agent_memory.type') = 'running-fact'",
    ).run(...params);
    return result.changes > 0 ? { ok: true, id: rowId } : { ok: false, reason: 'row_missing' };
  }
  return { ok: false, reason: 'invalid_op' };
}

// The memory
// judge's ONE verdict batch — `memory/memory-judge.js` writes every row of a run through
// `brainWrite('recordMemoryJudgments', { rows, pruneBeforeMs })`, so a read-only scheduler worker
// reaches it here, on the owner's write connection, like every other custom write.
//
// TWO STATEMENTS, ONE TRANSACTION, deliberately: the batch INSERT OR REPLACE and the 365-day
// retention DELETE must commit together, or a crash between them would leave the ledger either
// short of verdicts or holding rows past its retention. `INSERT OR REPLACE` (not a bare INSERT) is
// what makes a re-run idempotent — the table's PRIMARY KEY (receipt_id, note_id, judge) replaces
// the row a previous run wrote for the same injection and note instead of raising.
//
// The payload is `{ rows, pruneBeforeMs }`; `rows` may be empty (a run that judged nothing still
// prunes) and `pruneBeforeMs` may be null (no retention sweep requested). Nothing here mutates the
// caller's objects.
function recordMemoryJudgments(payload = {}) {
  const rows = Array.isArray(payload && payload.rows) ? payload.rows : [];
  const pruneBeforeMs = Number.isFinite(Number(payload && payload.pruneBeforeMs))
    ? Number(payload.pruneBeforeMs) : null;
  if (!rows.length && pruneBeforeMs === null) return { ok: true, written: 0, pruned: 0 };
  const db = brain.getDb();
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO memory_judgments (
      receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
      job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at,
      needed_first, pool_source, judge_method
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const prune = db.prepare('DELETE FROM memory_judgments WHERE injected_at_ms < ?');
  const run = db.transaction((batch) => {
    let written = 0;
    for (const row of batch) {
      const r = row || {};
      upsert.run(
        String(r.receipt_id == null ? '' : r.receipt_id),
        String(r.note_id == null ? '' : r.note_id),
        r.judge === 'owner' ? 'owner' : 'model',
        r.relevance == null ? null : String(r.relevance),
        r.usage == null ? null : String(r.usage),
        r.needed == null ? null : String(r.needed),
        r.owner_correction == null ? null : String(r.owner_correction),
        r.arm === 'shadow' ? 'shadow' : 'inject',
        Number.isFinite(Number(r.rank)) ? Number(r.rank) : null,
        Number.isFinite(Number(r.score)) ? Number(r.score) : null,
        r.job_kind == null || r.job_kind === '' ? null : String(r.job_kind),
        r.judge_model == null || r.judge_model === '' ? null : String(r.judge_model),
        Number.isFinite(Number(r.rubric_version)) ? Number(r.rubric_version) : 1,
        String(r.session_id == null ? '' : r.session_id),
        String(r.prompt_id == null ? '' : r.prompt_id),
        Number.isFinite(Number(r.injected_at_ms)) ? Number(r.injected_at_ms) : 0,
        String(r.judged_at == null ? '' : r.judged_at) || new Date().toISOString(),
        r.needed_first == null ? null : String(r.needed_first),
        r.pool_source == null ? null : String(r.pool_source),
        r.judge_method == null ? null : String(r.judge_method),
      );
      written += 1;
    }
    const pruned = pruneBeforeMs === null ? 0 : prune.run(pruneBeforeMs).changes;
    return { written, pruned };
  });
  return { ok: true, ...run.immediate(rows) };
}

module.exports = {
  failConversationExtraction,
  markMemoriesExtractionSkipped,
  CONVERSATION_SUBSCRIBER_STATE_KEY,
  applyConversationFeedPage,
  applyConversationSnapshotPage,
  finishConversationBootstrap,
  commitThinkExtraction,
  backfillClassifyBatch,
  backfillEntityLinkBatch,
  commitEntityLinks,
  syncSkillReference,
  dedupArchiveGroups,
  backfillInsertMemoryIndexBatch,
  backfillStripNoiseBatch,
  backfillMarkEmbedFailed,
  consolidationLeaseAcquire,
  consolidationLeaseRenew,
  consolidationLeaseRelease,
  promoterStampLastPromotionAlert,
  evalInsertRegressionAlert,
  ingestInsertMemoryBatch,
  ingestTombstoneMemory,
  ingestUpdateMemoryContent,
  runDbOptimizeMigration,
  recordProviderHealthStatus,
  helperRulesRecordOutcome,
  helperRulesCloseOutcome,
  helperRulesSetCellState,
  helperRulesDailyTick,
  helperRulesRecordRouteDecision,
  helperRulesSetGrade,
  helperRulesSetProgramVerdict,
  helperRulesCloseOutcomeByWorker,
  helperRulesRelabel,
  brainSyncClockSeed,
  brainSyncV2JoinStep,
  commitAgentMemory,
  commitAgentMemoryAudit,
  writingRuleSupersedeInto,
  writingRuleSetShown,
  // The utility pass's confidence write — see its own header.
  knowledgeSetConfidence,
  noteMaintenanceSupersede,
  // The native proof stamp's ONE metadata-only patch — see its own header comment.
  commitNativeProof,
  // The running-fact row writes — see its own header comment.
  commitRunningFactRow,
  // The memory judge's verdict batch + its 365-day retention sweep — see its header.
  recordMemoryJudgments,
};

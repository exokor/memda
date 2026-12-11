'use strict';
const S = require('../state');
const sampleIngest = require('./01-sample-ingest');
// The worker-side half
// of the long-reader bridge. The boot probe registers on the MAIN thread; this worker's makeHandle
// checkpoint (db/parts/16-create-backup.js checkpointWalOrThrow) reads ITS OWN registry, so the probe
// publishes its snapshot here via the `setLongReaders` op below.
const longReaderRegistry = require('../../../lib/long-reader-registry');
// The jsonl-reconciliation batch body + its redrive helper + the slice-ms lookup live in one
// lib module so this op case stays a thin resolve-and-delegate (lib/jsonl-reconciliation-batch.js).
const { applyReconciliationBatch, reconSliceMs } = require('../../../lib/jsonl-reconciliation-batch');


// The claiming-owner fold of an orphan ctm row keyed by an agent id. This is the SAME merge rule
// db.js's upsertSession applies in its own `retireClaimedAgentCtmStub` (db.js ~:18921-18995), which
// is a closure inside upsertSession and therefore not callable from here (db.js is not this worker's
// to change): an orphan that carries a USER rename hands its title AND its tier-1 flag over to the
// owner; a renamed owner keeps its own title. Copying only the title text left the owner with
// `user_renamed = 0` and `title_source = 'provider_title'`, so the next scan's upsert of the native
// provider title (tier 2) passed the tier-1 guard and reverted the user's rename.
// Left unfixed, a user rename reverts to the native provider title on the next scan.
function _foldOrphanSessionRowOntoOwner(handle, orphan, ownerId) {
  const owner = handle.prepare(
    'SELECT id, title, user_renamed, starred FROM ctm_sessions WHERE id = ?',
  ).get(ownerId);
  const orphanTitle = String(orphan.title || '').trim();
  const ownerTitle = String(owner?.title || '').trim();
  const orphanUserRenamed = !!orphan.user_renamed;
  const ownerUserRenamed = !!owner?.user_renamed;
  const shouldCopyTitle = !!orphanTitle && (!ownerTitle || (orphanUserRenamed && !ownerUserRenamed));
  const shouldCopyStar = !!orphan.starred && !owner?.starred;
  if (!shouldCopyTitle && !shouldCopyStar) return;
  handle.prepare(`
    UPDATE ctm_sessions SET
      title = CASE WHEN ? THEN ? ELSE title END,
      title_source = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), CASE WHEN ? THEN 'user' ELSE title_source END) ELSE title_source END,
      title_status = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), CASE WHEN ? THEN 'user_renamed' ELSE title_status END) ELSE title_status END,
      title_status_reason = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), title_status_reason) ELSE title_status_reason END,
      title_updated_at = CASE WHEN ? THEN COALESCE(NULLIF(?, ''), datetime('now')) ELSE title_updated_at END,
      user_renamed = CASE WHEN ? THEN 1 ELSE user_renamed END,
      starred = CASE WHEN ? THEN 1 ELSE starred END,
      updated_at = datetime('now')
    WHERE id = ?
  `).run(
    shouldCopyTitle ? 1 : 0, orphanTitle,
    shouldCopyTitle ? 1 : 0, orphan.title_source || '', orphanUserRenamed ? 1 : 0,
    shouldCopyTitle ? 1 : 0, orphan.title_status || '', orphanUserRenamed ? 1 : 0,
    shouldCopyTitle ? 1 : 0, orphan.title_status_reason || '',
    shouldCopyTitle ? 1 : 0, orphan.title_updated_at || '',
    shouldCopyTitle && orphanUserRenamed ? 1 : 0,
    shouldCopyStar ? 1 : 0,
    ownerId,
  );
}


// Crash-redrive containment:
// the page size one `rebuildMemdaProjection` slice walks. Deliberately a constant, not a payload
// knob: every slice of every redrive must be the same bounded unit of writer occupancy, and the
// caller's resume cursor is only meaningful against a fixed page size.
const REBUILD_MEMDA_PAGE_SIZE = 250;

// The yield predicate the rebuild polls at each page boundary: hand the base writer back as soon as
// the owner has urgent work (the low lane's promise never delays an urgent op) or interactive work
// waiting behind this bulk op. Same two signals every other sliced op in this file forwards
// (catchUpTranscriptFiles / runIncrementalConversationImport / drainTranscriptByteBackfill).
//
// `shouldYieldToPending` is installed by the worker's init (`lib/db-owner-work-signal`), so it is
// absent in a bare _runOp harness — exactly like the `S.workSignal` its sibling guards for. A
// missing signal means "nothing pending", never a throw: this predicate is polled on the write path
// of a background op, where an exception would fail the reconcile instead of yielding it.
function _rebuildShouldYield() {
  if (sampleIngest._urgentRequestPending()) return true;
  return typeof S.shouldYieldToPending === 'function' && sampleIngest._interactiveRequestPending();
}

// The slice budget comes from the op's own registry declaration (`sliceMs`, the occupancy
// contract) -- the same single-source-of-truth read workers/db-owner-worker/init/01.js does for
// catchUpTranscriptFiles -- with a conservative fallback if it is ever removed.
function _rebuildSliceMs() {
  const declared = Number(S.DB_OWNER_OPS?.rebuildMemdaProjection?.sliceMs);
  return Number.isFinite(declared) && declared >= 0 ? declared : 1000;
}

// `runBootRepairs` is a cooperative,
// resumable slice chain. It used to be ONE synchronous body running all four repair families
// back-to-back with no yield point, so the caller's 30 s timeout could not stop it: the op stayed the
// base writer's head for a long stretch while each of the boot dispatcher's three retries queued ANOTHER
// uninterruptible full run (every interactive op — including remote auth — waited behind it).
//
// ONE DISPATCH = AT MOST BOOT_REPAIR_SLICE_MS OF WORK PLUS THE ONE UNIT IT WAS ALREADY IN. The caller
// awaits this result and only then schedules the next slice, so a caller-side timeout can never stack
// a second run. `{ done: false }` is PROGRESS, never a verdict.
const BOOT_REPAIR_SLICE_MS = 250;

// The four repair families, in the order the pre-slice-chain body ran them, each tagged with the result field
// the caller's `_applyBootRepairsResult` reads. Each family is ONE unit: none of the helpers exposes a
// row cursor this file can drive, and they are not this worker's files to change:
//   - `repairCodexRolloutAgentIdentities` (db/parts/28-get-session-4.js:594-719) — one LIMIT-ed SELECT
//     page + one transaction over the repairs it found. Its ORDER BY ranks an already-repaired row
//     (provider='codex', agent_session_id='rollout-…') at 0, tying it with the rows still to repair,
//     and the repair rewrites `updated_at` — so a smaller page would re-read the same repaired head
//     forever. There is no id cursor to advance: ONE unit.
//   - `repairCodexSessionMetadataFromConversations` (db/parts/28-get-session-4.js:363-564) — accepts
//     `budgetMs`, but its collection loop `continue`s every candidate whose conversation store holds no
//     visible human prompt (28-get-session-4.js:454), which its own comment says is most of them; so
//     `budgetExhausted` is NOT a "more repairable work" signal and redriving on it can spin for a slice
//     having written nothing. It keeps its pre-slice-chain arguments: ONE unit.
//   - `runMemdaIdentityRekey` (lib/migrations/dc-memda-identity-rekey.js:423-509) — bounded by
//     `maxSessionsPerRun` and reporting `remaining`; that remainder is ALREADY continued by the
//     caller's own loop (`_applyBootRepairsResult` re-dispatches `runMemdaIdentityRekey` while
//     remaining > 0), so the boot pass keeps the one bounded call it always made: ONE unit.
//   - `auditMemdaIdentityPhantoms` (lib/migrations/dc-memda-identity-rekey.js:26-55) — one COUNT per
//     phantom id, read-only, no knobs: ONE unit.
function _bootRepairFamilies() {
  const memdaIdentity = require('../../../lib/migrations/dc-memda-identity-rekey');
  return [
    { key: 'rolloutIdentityRepair', run: () => S.db.repairCodexRolloutAgentIdentities?.() || null },
    { key: 'metadataRepair', run: () => S.db.repairCodexSessionMetadataFromConversations?.() || null },
    {
      key: 'memdaIdentityRekey',
      run: () => memdaIdentity.runMemdaIdentityRekey(S.db.getDb(), {
        coreDb: S.db.getDomainDb('core'),
        maxSessionsPerRun: 32,
      }),
    },
    {
      key: 'memdaIdentityAudit',
      run: () => memdaIdentity.auditMemdaIdentityPhantoms(S.db.getDb(), {
        coreDb: S.db.getDomainDb('core'),
      }),
    },
  ];
}

// A slice whose CALLER has already timed out still FINISHES the unit it
// was in — cancel is only polled between units — so resuming "from the same cursor" would re-run the
// family that just ran. A family can run for a long stretch (each of the four attempts holding the worker), so resuming
// would reproduce the long occupancy, merely serialized. This module-level
// pass state records every family as it completes, whether or not a caller is still waiting, so the next
// slice SKIPS the already-done families and folds their stashed output into its own `result`. The
// caller's `_applyBootRepairsResult` therefore still sees each family's output exactly once. Reset when
// a pass reports `done:true`, so the next pass (next boot) runs all four families again.
function _newBootRepairProgress() {
  return { completedFamilies: new Set(), pendingResult: {}, slice: 0 };
}
let _bootRepairProgress = _newBootRepairProgress();

// One greppable line per family per pass (lead review): names the slow family on the next live boot,
// so a slow family is identified instead of inferred. Same shape as this worker's other per-slice line
// (`[conversation-storage-reconcile] rebuild_slice …` just below).
function _logBootRepairFamily(name, ms, slice) {
  console.log(`[db-owner] boot repair family=${name} ms=${ms} slice=${slice}`);
}

// One dispatch of the chain. `units`/`now`/`sliceMs`/`progress` are injectable so the time budget, the
// yield points and the cross-slice progress are unit-testable without real timers or a real DB
// (see tests/server-listeners.test.js). `progress` defaults to the module-level pass state the worker
// op uses; a test passes its own so passes cannot leak into each other.
function _runBootRepairSlice({
  cursor = null,
  shouldCancel = () => false,
  units = _bootRepairFamilies(),
  now = Date.now,
  sliceMs = BOOT_REPAIR_SLICE_MS,
  progress = _bootRepairProgress,
} = {}) {
  const total = units.length;
  const startIndex = Number.isInteger(cursor?.family)
    ? Math.max(0, Math.min(total, cursor.family))
    : 0;
  progress.slice = Number(progress.slice || 0) + 1;
  const sliceNumber = progress.slice;
  const startedAt = now();
  const result = {};
  let index = startIndex;
  let count = 0;
  while (index < total) {
    const unit = units[index];
    if (progress.completedFamilies.has(unit.key)) {
      // Already finished in an earlier slice of THIS pass (possibly one whose caller stopped waiting):
      // deliver its stashed output and never re-run it. Skipping costs no DB work, so it is not a
      // yield point and does not count against the time budget.
      result[unit.key] = progress.pendingResult[unit.key];
      index += 1;
      continue;
    }
    // Cooperative yield: the caller's timeout/cancel is observed BEFORE each unit, never mid-unit
    // (a unit is one helper call, and no helper here takes a shouldCancel — see _bootRepairFamilies).
    if (shouldCancel()) {
      return { done: false, cancelled: true, cursor: { family: index }, units: count, result };
    }
    // Time budget: stop once BOOT_REPAIR_SLICE_MS is spent AND at least one unit has run, so a
    // dispatch is at most sliceMs plus the one unit it was already in.
    if (count > 0 && now() - startedAt >= sliceMs) break;
    const unitStartedAt = now();
    const value = unit.run();
    const unitMs = Math.max(0, now() - unitStartedAt);
    // Record BEFORE returning: this is what makes a timed-out slice's completed family survive.
    progress.completedFamilies.add(unit.key);
    progress.pendingResult[unit.key] = value;
    result[unit.key] = value;
    _logBootRepairFamily(unit.key, unitMs, sliceNumber);
    index += 1;
    count += 1;
  }
  const done = index >= total;
  if (done) {
    // A completed pass clears the state (in place, so a caller-held reference stays valid): the next
    // pass must run every family again.
    progress.completedFamilies.clear();
    progress.pendingResult = {};
    progress.slice = 0;
  }
  return { done, cursor: { family: index }, units: count, result };
}

// A persistRecentSessionIndex row carries the title's SOURCE and no derived
// flag — upsertSession derives `user_renamed` from it, so a stored user rename survives a rescan.
// A `source:'program'` rename (a slash-command naming) writes rank 40 with user_renamed=0;
// every other rename is the owner's own (rank 50).
async function _runOp(op, payload = {}, task = null) {
  sampleIngest._assertTaskLive(task);
  sampleIngest._ensureReady();
  S.getDbOwnerOpDeclaration(op);
  switch (op) {
    case 'runDbMutation': {
      if (payload.action === 'upsertSessionAnalysis') {
        const pauseMs = process.env.DEV_CTM_PORT
          && process.env.CTM_TEST_ANALYSIS_UPSERT_PAUSE === '1'
          ? Math.max(0, Math.min(1_000, Number(payload.testPauseBeforeAnalysisWriteMs) || 0))
          : 0;
        if (pauseMs > 0) await new Promise(resolve => setTimeout(resolve, pauseMs));
        sampleIngest._assertTaskLive(task);
        return S.db.upsertSessionAnalysis(payload.args?.[0] || {}, {
          shouldCancel: () => {
            sampleIngest._assertTaskLive(task);
            return false;
          },
        });
      }
      return S.db.runDbOwnerMutationAction(payload.action, payload.args || []);
    }
    case 'testHoldWriteLock': {
      if (!process.env.DEV_CTM_PORT || process.env.CTM_TEST_DB_OWNER_WEDGE !== '1') {
        const error = new Error('The DB owner wedge operation is restricted to explicit CTM dev tests');
        error.code = 'CTM_DB_OWNER_TEST_OP_DISABLED';
        throw error;
      }
      const durationMs = Math.max(1, Math.min(30_000, Number(payload.durationMs) || 30_000));
      // Optional test-held gate (same shape as
      // testSyncBusyWait): an Int32Array over a SharedArrayBuffer the
      // TEST owns. The lock is released when the test does Atomics.store(gate, 0, 1) +
      // Atomics.notify(gate, 0); durationMs stays the safety cap. Atomics.waitAsync (not
      // Atomics.wait) keeps this worker's message loop live while the write lock is held,
      // exactly like the setTimeout path.
      const testGate = payload.gate;
      const gated = testGate instanceof Int32Array && testGate.buffer instanceof SharedArrayBuffer;
      const startedAt = gated ? Date.now() : 0;
      const handle = S.db.getDb();
      handle.exec('BEGIN IMMEDIATE');
      try {
        if (gated) {
          // A gate released before this point skips the wait (waitAsync would also
          // report "not-equal" synchronously).
          if (Atomics.load(testGate, 0) === 0) {
            await Atomics.waitAsync(testGate, 0, 0, durationMs).value;
          }
        } else {
          await new Promise(resolve => setTimeout(resolve, durationMs));
        }
        handle.exec('COMMIT');
      } catch (error) {
        try { handle.exec('ROLLBACK'); } catch {}
        throw error;
      }
      return { heldMs: gated ? Date.now() - startedAt : durationMs };
    }
    case 'testSyncBusyWait': {
      // Gated the same way as testHoldWriteLock, plus its OWN explicit flag (not
      // reusing CTM_TEST_DB_OWNER_WEDGE) so this strictly-more-dangerous op
      // (a genuine synchronous event-loop block, not an awaited setTimeout) is
      // never enabled as a side effect of enabling the existing one.
      if (!process.env.DEV_CTM_PORT || process.env.CTM_TEST_DB_OWNER_SYNC_WEDGE !== '1') {
        const error = new Error('The DB owner synchronous busy-wait test operation is restricted to explicit CTM dev tests');
        error.code = 'CTM_DB_OWNER_TEST_OP_DISABLED';
        throw error;
      }
      const durationMs = Math.max(1, Math.min(180_000, Number(payload.durationMs) || 30_000));
      // Optional test-held gate:
      // an Int32Array over a SharedArrayBuffer the TEST owns. The payload crosses
      // by structured clone (lib/db-owner-worker-client.js postMessage), which shares SAB
      // memory, so the test ends the block with Atomics.store(gate, 0, 1) +
      // Atomics.notify(gate, 0) — the op returns only after the test has observed what it
      // needs, not when a clock race says so. durationMs stays the safety cap.
      const testGate = payload.gate;
      if (testGate instanceof Int32Array && testGate.buffer instanceof SharedArrayBuffer) {
        const startedAt = Date.now();
        const deadline = startedAt + durationMs;
        // Atomics.wait returns "not-equal" at once if the gate was already released, so a
        // release that lands before the wait cannot deadlock.
        while (Atomics.load(testGate, 0) === 0 && Date.now() < deadline) {
          Atomics.wait(testGate, 0, 0, Math.max(0, deadline - Date.now()));
        }
        return { heldMs: Date.now() - startedAt };
      }
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + durationMs;
      // Atomics.wait blocks THIS thread synchronously — the whole point. Without a test
      // gate, `gate[0]` is local and never changes, so every wait times out; looping
      // guards against the rare spurious early return. This is the failure mode
      // testHoldWriteLock cannot reproduce (it `await`s a setTimeout, which yields the
      // loop) and the one the parent-side heartbeat watchdog exists to detect.
      while (Date.now() < deadline) {
        Atomics.wait(gate, 0, 0, Math.max(0, deadline - Date.now()));
      }
      return { heldMs: durationMs };
    }
    case 'runBootRepairs': {
      // ONE SLICE PER DISPATCH.
      // `cursor` is `{ family }` — the index of the next repair family to run — and the caller
      // (server/parts/06-run-ctm.js `_runBootRepairSlices`) awaits this result before scheduling the
      // next slice, so a caller-side timeout can never stack a second run.
      return _runBootRepairSlice({
        cursor: payload && typeof payload.cursor === 'object' ? payload.cursor : null,
        shouldCancel: () => sampleIngest._taskCancelled(task),
      });
    }
    case 'runMemdaIdentityRekey': {
      const migration = require('../../../lib/migrations/dc-memda-identity-rekey');
      const rekey = migration.runMemdaIdentityRekey(S.db.getDb(), {
        coreDb: S.db.getDomainDb('core'),
        maxSessionsPerRun: Math.max(1, Math.min(32, Number(payload.limit) || 32)),
      });
      return {
        rekey,
        audit: migration.auditMemdaIdentityPhantoms(S.db.getDb(), {
          coreDb: S.db.getDomainDb('core'),
        }),
      };
    }
    case 'hasTerminalDraftRequestCancellation':
    case 'loadMediaStoreRegistry':
      return S.readMediaStoreRegistryOperation(S.db, op, payload);
    case 'advanceDomainSplitMigration': {
      // Auto-driver: one bounded copy/verify/flip step for the first not-yet-flipped domain,
      // on the base owner-worker (write lock). Returns { done } so the scheduler stops at flip.
      return S.db.advanceDomainSplitMigration({ batchSize: payload.batchSize });
    }
    case 'runConversationSourceMigration': {
      return S.db.runConversationSourceMigration?.({ limit: Number(payload.limit || 250) })
        || { complete: true, phase: 'unavailable' };
    }
    case 'rebuildMemdaProjection': {
      // Redrives a journal `pendingReconcile` request
      // by rebuilding the Memda projection from CTM's canonical rows, then re-verifying.
      // Reuses the exact paths conversation-storage-service-entry-lib resolved at boot
      // (never re-derived) so this op reads/writes the same two files the boot migration
      // does. Cooperative: shouldCancel is threaded into rebuildMemdaFromCtm's batch loop.
      // server.js's _scheduleProjectionReconcile is the SINGLE writer of
      // pendingReconcile.attempts (it records an attempt on both a not-ok result and a
      // dispatch/op rejection) -- this op only ever clears pendingReconcile on success and
      // never records an attempt itself, so a real throw here is counted exactly once by
      // the caller instead of twice (once here, once at the caller).
      //
      // Crash-redrive containment:
      // ONE SLICE per dispatch. The rebuild reports `done`/`cursor`; a `{ ok: true, done: false }`
      // result is progress, not a verdict, so this case returns it (with the cursor the caller
      // persists) without clearing pendingReconcile and without touching the journal. Only the final
      // slice — the one that ran the rebuild's verify phase, this dispatch's ONE CTM<->Memda
      // comparison — decides ok/not-ok, and `_scheduleProjectionReconcile` redrives the next slice.
      const { resolveAutomaticConversationMigrationOptions } = require('../../../bin/conversation-storage-service-entry-lib');
      const { JOURNAL_FILE } = require('../../../bin/conversation-storage-auto-migration-lib');
      const reconcile = require('../../../bin/conversation-storage-reconcile');
      const conversationMigration = require('../../../../../tools/conversation-storage-v2-migration');
      const BetterSqlite3 = require('better-sqlite3');
      const nodePath = require('node:path');
      const options = resolveAutomaticConversationMigrationOptions();
      const journalPath = nodePath.join(options.controlDir, JOURNAL_FILE);
      let ctmDb = null;
      let memdaDb = null;
      try {
        ctmDb = new BetterSqlite3(options.ctmDbPath, { readonly: true, fileMustExist: true });
        memdaDb = new BetterSqlite3(options.memdaDbPath, { fileMustExist: true });
        const rebuilt = conversationMigration.rebuildMemdaFromCtm(ctmDb, memdaDb, {
          batchLimit: REBUILD_MEMDA_PAGE_SIZE,
          shouldCancel: () => sampleIngest._taskCancelled(task),
          shouldYield: _rebuildShouldYield,
          sliceMs: _rebuildSliceMs(),
          cursor: payload?.cursor || null,
          allowCtmLag: true, // The rebuild's verify phase is the one comparison.
        });
        if (rebuilt.cancelled) return { ok: false, cancelled: true, done: false, cursor: rebuilt.cursor };
        if (!rebuilt.done) {
          // One greppable line per slice: the reachability evidence that the rebuild is yielding
          // instead of holding the base writer to completion (the failure mode seen in practice).
          console.log(`[conversation-storage-reconcile] rebuild_slice phase=${rebuilt.cursor?.phase} batches=${rebuilt.batches} sourceCount=${rebuilt.sourceCount}`);
          return { ok: true, done: false, cursor: rebuilt.cursor };
        }
        // The same count line the boot-side rebuild prints, so a background reconcile that
        // pruned or preserved rows is visible in the worker log instead of only in its result.
        // (Counts are this — final — slice's own; the boot path never slices, so its numbers
        // are the whole run's.)
        conversationMigration.rebuildJournalRecord(rebuilt);
        if (rebuilt.ok) { // That comparison's verdict — never a second shadowCtmToMemda here.
          reconcile.clearProjectionReconcile(journalPath);
          return { ok: true, done: true, cursor: null };
        }
        return { ok: false, done: true, cursor: null };
      } finally {
        try { ctmDb?.close(); } catch { /* expected: best-effort handle close; the op's result/thrown error already carries the outcome */ }
        try { memdaDb?.close(); } catch { /* expected: best-effort handle close; the op's result/thrown error already carries the outcome */ }
      }
    }
    case 'verifyMemdaProjection': {
      // The detector -- runs shadowCtmToMemda in the
      // background (never on the boot path) and writes a journal `pendingReconcile` request
      // on a mismatch. Reuses the same boot-resolved paths rebuildMemdaProjection does. The
      // body lives in bin/conversation-storage-reconcile.js so it is unit-testable with
      // injected fixture paths; this case is a short call passing real paths + shouldCancel.
      const { resolveAutomaticConversationMigrationOptions } = require('../../../bin/conversation-storage-service-entry-lib');
      const { JOURNAL_FILE } = require('../../../bin/conversation-storage-auto-migration-lib');
      const reconcile = require('../../../bin/conversation-storage-reconcile');
      const nodePath = require('node:path');
      const options = resolveAutomaticConversationMigrationOptions();
      const journalPath = nodePath.join(options.controlDir, JOURNAL_FILE);
      return reconcile.verifyProjectionAndRequest({
        ctmDbPath: options.ctmDbPath,
        memdaDbPath: options.memdaDbPath,
        journalPath,
        shouldCancel: () => sampleIngest._taskCancelled(task),
      });
    }
    case 'repairMemdaHistoryProjectionManifests': {
      return require('../../../lib/memda-history-projection').repairProjectionManifestsBatch(
        S.db.getDb(),
        {
          coreDb: S.db.getDomainDb('core'),
          sessionId: payload.sessionId,
          limit: Math.max(1, Math.min(10, Number(payload.limit) || 1)),
          force: payload.force === true,
          forceEvidence: payload.forceEvidence === true,
        },
      );
    }
    case 'listMemdaHistoryMigrationJobs': {
      const attached = new Set(
        S.boundedPayloadArray(payload, 'attachedSessionIds', 1_000).map(String),
      );
      return require('../../../lib/memda-history-migration-runtime').listMemdaHistoryMigrationJobs(
        S.db.dbFor('agent_sessions'),
        { isAttached: (sessionId) => attached.has(sessionId) },
      );
    }
    case 'runMemdaHistoryMigrationStep': {
      return sampleIngest._apiPrompts().importSessionFile(
        String(payload.filePath || ''),
        String(payload.projectPath || ''),
        String(payload.projectEntry || ''),
        {
          returnDetails: true,
          memdaSessionId: String(payload.sessionId || ''),
          transcriptMaxBytes: Math.max(
            256 * 1024,
            Math.min(2 * 1024 * 1024, Number(payload.transcriptMaxBytes) || 2 * 1024 * 1024),
          ),
        },
      );
    }
    case 'summarizeMemdaHistoryCutoverV2': {
      return require('../../../lib/memda-history-cutover-v2').summarizeMemdaHistoryCutoverV2(
        S.db.dbFor('conversation_session_cutover_v2'),
      );
    }
    case 'persistMemdaProjectionManifest': {
      return sampleIngest._persistMemdaProjectionManifest(payload.sessionId, payload.manifest);
    }
    case 'getCtmPromptPurgeReadiness': {
      return require('../../../lib/prompt-purge-store').getCtmPromptPurgeReadiness(
        S.db.getDb(), payload.closure || {},
      );
    }
    case 'createPromptPurgeIntent': {
      return require('../../../lib/prompt-purge-store').createPurgeIntent(S.db.getDb(), payload.closure || {});
    }
    case 'startPromptPurgeJob': {
      return require('../../../lib/prompt-purge-store').startPurgeJob(S.db.getDb(), payload.intentId, {
        ifMatch: payload.ifMatch,
        idempotencyKey: payload.idempotencyKey,
      });
    }
    case 'listPendingPromptPurgeJobs': {
      return require('../../../lib/prompt-purge-store').listPendingPurgeJobs(S.db.getDb());
    }
    case 'setPromptPurgeJobPhase': {
      require('../../../lib/prompt-purge-store').setPurgeJobPhase(
        S.db.getDb(), payload.jobId, payload.phase, payload.errorCode,
      );
      return { ok: true };
    }
    case 'fencePromptPurgeJob': {
      return require('../../../lib/prompt-purge-store').fencePurgeJob(S.db.getDb(), payload.jobId);
    }
    case 'purgeCtmPromptFamily': {
      // Pass this worker's OWN db module's dbFor — it's already in scope (`db` at
      // the top of this file), and is the correct flip-aware resolver for whichever
      // domain files THIS worker thread's db.js instance actually opened.
      return require('../../../lib/prompt-purge-store').purgeCtmPromptFamily(S.db.getDb(), payload.jobId, { resolveDb: S.db.dbFor });
    }
    case 'verifyCtmPromptFamilyAbsent': {
      return require('../../../lib/prompt-purge-store').verifyCtmPromptFamilyAbsent(S.db.getDb(), payload.jobId, { resolveDb: S.db.dbFor });
    }
    case 'releasePromptPurgeFence': {
      require('../../../lib/prompt-purge-store').releasePurgeFence(S.db.getDb(), payload.sessionIds || []);
      return { ok: true };
    }
    case 'finalizePromptPurgeJob': {
      require('../../../lib/prompt-purge-store').finalizePurgeJob(S.db.getDb(), payload.jobId);
      return { ok: true };
    }
    case 'applySyncPurgeCommand': {
      return S.db.applySyncPurgeCommand(payload || {});
    }
    case 'recordPromptPurgePeerAck': {
      return require('../../../lib/prompt-purge-store').recordPurgePeerAck(S.db.getDb(), payload || {});
    }
    case 'listPromptPurgePeerAcks': {
      return require('../../../lib/prompt-purge-store').listPurgePeerAcks(S.db.getDb(), payload.jobId);
    }
    case 'listPromptPurgeBackupVersions': {
      return S.db.listPromptPurgeBackupVersions();
    }
    case 'deletePromptPurgeBackupVersion': {
      return S.db.deletePromptPurgeBackupVersion(payload.version || {});
    }
    case 'createPromptPurgeBackupBaseline': {
      return S.db.createPromptPurgeBackupBaseline(payload.jobId || '');
    }
    case 'restoreAndVerifyPromptPurgeBackupAbsent': {
      return S.db.restoreAndVerifyPromptPurgeBackupAbsent(
        payload.baseline || {}, payload.closure || {},
      );
    }
    case 'getLegacyRowStoreUpgradeStatus': {
      return S.db.getLegacyRowStoreUpgradeStatus?.() || { tableExists: false, remaining: 0 };
    }
    case 'listPendingConversationUpdates': {
      return S.db.listPendingConversationUpdates?.(payload || {}) || [];
    }
    case 'readSessionUserPrompts': return S.db.readSessionUserPrompts(payload.sessionId, payload.limit) || []; // goal grounding, read-only
    // The prompt-origin
    // journal's writer half. The actor/source pair is validated and the authority revision is COMPUTED
    // inside the store (never taken from the payload), and the write lands on the CORE owner handle —
    // the same file as the ctm_sessions identity the row names. Reachable only through this typed op,
    // so no HTTP body or provider label can reach it.
    case 'recordPromptOrigin': {
      // Retain the ORIGINAL store operation on the core handle, then reconcile
      // a journal row that landed AFTER its transcript was already ingested (a physical ACK that
      // preceded the journal write). The reconciliation runs on the ACTUAL firehose + core handles and
      // the ACTUAL sealed row the store returned; it is a separate transaction (the core commit is
      // already durable) and its failure can never fail prompt delivery, so the ORIGINAL result is
      // returned unchanged. No new RPC/op/proxy/daemon/retry loop, and the matched journal row is
      // never mutated.
      const coreHandle = S.db.getDomainDb('core');
      const stored = require('../../../lib/prompt-origin-store').recordPromptOrigin(coreHandle, payload || {});
      try {
        require('../../../lib/transcript-store').reconcileRecordedPromptOrigin({
          firehoseDb: S.db.getDomainDb('firehose'),
          coreDb: coreHandle,
          origin: stored,
        });
      } catch {
        /* expected: derived reconciliation metadata only -- the committed core row stands and a later ingestion can retry */
      }
      return stored;
    }
    case 'recordPromptOriginCoverage': return require('../../../lib/prompt-origin-store').recordPromptOriginCoverage(S.db.getDomainDb('core'), payload || {});
    case 'recordPromptProvenance': case 'prunePromptProvenance': case 'persistOwnerPresence': case 'loadOwnerPresence': case 'pruneOwnerPresence': return require('../../../lib/owner-presence-store').runCoreControlOp(op, S.db.getDomainDb('core'), payload || {}); // the provenance writer/retention and the owner-presence persist/read/retention, ONE folded core-owner dispatch line (runCoreControlOp delegates the provenance ops verbatim, so _runOp does not grow past its ratchet)
    // The tombstone-orphan
    // reconcile tick's ONE bounded sweep, moved off the main thread (server/parts/60-run-boot.js). It
    // touches three domain files — the live-identity read is core.db, the swept tables are
    // firehose/telemetry — so all three handles are taken here; the sweep's own keyset cursors are a
    // Map, which is not carried across the worker boundary in both directions, so the caller passes
    // them as a plain object (`cursors`) and gets `Object.fromEntries(r.cursors)` back. Every cursor
    // value is a string (`${table}:${column}` keys) or the numeric table index, so the round trip is
    // lossless. Idempotent by construction: the sweep is a pure function of current table contents.
    case 'sweepTombstoneOrphans': {
      const r = require('../../../lib/tombstone-orphan-reconciler').sweepTombstoneOrphans({
        core: S.db.getDomainDb('core'),
        firehose: S.db.getDomainDb('firehose'),
        telemetry: S.db.getDomainDb('telemetry'),
        batchSize: payload.batchSize,
        cursors: new Map(Object.entries(payload.cursors || {})),
        budgetMs: payload.budgetMs,
      });
      return { scanned: r.scanned, deleted: r.deleted, hasMore: r.hasMore, cursors: Object.fromEntries(r.cursors) };
    }
    case 'readConversationSummaryBackfillPlan': case 'sessionArtifactsBackfill': return _runBackfillOp(op, payload); // the two module-owned backfill dispatches, folded so _runOp stays inside its ratchet
    case 'persistRecentSessionIndex': {
      const recentSessions = S.boundedPayloadArray(payload, 'recentSessions', S.DB_OWNER_PAYLOAD_LIMITS.recentSessions);
      const childSessions = S.boundedPayloadArray(payload, 'childSessions', S.DB_OWNER_PAYLOAD_LIMITS.recentSessions);
      const hostname = String(payload.hostname || '');
      const homeDir = String(payload.homeDir || '');
      const handle = S.db.getDb();
      const claimedMap = new Map();
      for (const row of handle.prepare(
        'SELECT agent_session_id, ctm_session_id FROM agent_sessions WHERE ctm_session_id IS NOT NULL',
      ).all()) {
        claimedMap.set(row.agent_session_id, row.ctm_session_id);
      }
      const removedCursorIds = [];
      const transaction = handle.transaction(() => {
        for (const session of recentSessions) {
          if (Number(session.fileSize || 0) < 1024
              && !session.userMsgCount && !session.title && !session.firstMessage) continue;
          const data = {
            projectEntry: session.projectEntry || '',
            projectPath: session.project || '',
            cwd: session.cwd || '',
            label: session.title || '',
            title: session.title || '',
            firstMessage: session.firstMessage || '',
            titleSource: session.titleSource || '',
            titleStatus: session.titleStatus || '',
            titleStatusReason: session.titleStatusReason || '',
            jsonlPath: session.jsonlPath || (
              session.projectEntry && session.agent !== 'memda' && session.agent !== 'claude-desktop'
                ? require('node:path').join(homeDir, '.claude', 'projects', session.projectEntry, `${session.sessionId}.jsonl`)
                : ''
            ),
            fileSize: Number(session.fileSize || 0),
            modifiedAt: session.modifiedAt || '',
            hostname,
            createdAt: session.timestamp || '',
            slug: session.slug || '',
            threadSource: session.threadSource || '',
            parentAgentSessionId: session.parentAgentSessionId || '',
            agentNickname: session.agentNickname || '',
            agentRole: session.agentRole || '',
          };
          const ownerId = claimedMap.get(session.sessionId) || session.sessionId;
          S.db.upsertSession(ownerId, {
            ...data,
            agentSessionId: session.sessionId,
            providerResumeId: session.agent === 'codex' ? (session.providerResumeId || '') : '',
            provider: session.agent || 'claude',
            model: session.model || '',
            gitBranch: session.gitBranch || '',
            userMsgCount: Number(session.userMsgCount || 0),
          });
          if (ownerId !== session.sessionId) {
            const orphan = handle.prepare(
              'SELECT id, title, user_renamed, starred, title_source, title_status, title_status_reason, title_updated_at FROM ctm_sessions WHERE id = ?',
            ).get(session.sessionId);
            if (orphan) {
              if (orphan.user_renamed || orphan.starred) {
                _foldOrphanSessionRowOntoOwner(handle, orphan, ownerId);
              }
              handle.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(session.sessionId);
              removedCursorIds.push(session.sessionId);
            }
          }
        }
        for (const session of childSessions) {
          if (Number(session.fileSize || 0) < 1024
              && !session.userMsgCount && !session.title && !session.firstMessage) continue;
          S.db.upsertAgentSessionIdentity(session.sessionId, {
            agentSessionId: session.sessionId,
            provider: 'codex',
            providerResumeId: session.providerResumeId || '',
            projectPath: session.project || '',
            cwd: session.cwd || '',
            firstMessage: session.firstMessage || '',
            jsonlPath: session.jsonlPath || '',
            fileSize: Number(session.fileSize || 0),
            modifiedAt: session.modifiedAt || '',
            hostname,
            model: session.model || '',
            gitBranch: session.gitBranch || '',
            userMsgCount: Number(session.userMsgCount || 0),
            threadSource: session.threadSource || '',
            parentAgentSessionId: session.parentAgentSessionId || '',
            agentNickname: session.agentNickname || '',
            agentRole: session.agentRole || '',
          });
        }
      });
      transaction();
      return {
        indexed: recentSessions.length,
        childSessions: childSessions.length,
        removedCursorIds,
        identityRepair: S.db.repairCodexRolloutAgentIdentities?.() || null,
        metadataRepair: S.db.repairCodexSessionMetadataFromConversations?.() || null,
      };
    }
    case 'updateAgentSessionFileMetadata': {
      const sessionId = String(payload.sessionId || '').trim();
      if (!sessionId) return { updated: false };
      // agent_sessions is CORE; OP_META routes this op to the core worker (restart-unreachable
      // op), and the handle below is flip-aware either way (pre-flip/flag-off === getDb();
      // post-flip === core.db). Run on the base worker, it held the base head while waiting on
      // core's write lock, so base reads queued behind every watcher event.
      // jsonl_path is an optional guarded link: an empty payload value never blanks
      // an existing link, so a caller that only carries file metadata cannot unlink the row.
      const result = S.db.getDomainDb('core').prepare(
        "UPDATE agent_sessions SET file_size = ?, compact_bak_size = ?, modified_at = ?, jsonl_path = COALESCE(NULLIF(?, ''), jsonl_path), updated_at = datetime('now') WHERE agent_session_id = ?",
      ).run(
        Number(payload.fileSize || 0),
        Number(payload.compactBakSize || 0),
        String(payload.modifiedAt || ''),
        String(payload.jsonlPath || ''),
        sessionId,
      );
      return { updated: result.changes > 0 };
    }
    case 'persistJsonlReconciliationBatch': {
      // Resolve the two write
      // handles and delegate the batch body to lib/jsonl-reconciliation-batch.js. The yield
      // predicate is this file's own _rebuildShouldYield; the slice budget is the op's registry
      // declaration (the occupancy contract).
      return applyReconciliationBatch({
        handle: S.db.dbFor('agent_sessions'),
        rowsHandle: S.db.dbFor('conversation_text_items_v2'),
        payload,
        db: S.db,
        reapStubAgentRows: S.reapStubAgentRows,
        shouldYield: _rebuildShouldYield,
        sliceMs: reconSliceMs(S.DB_OWNER_OPS?.persistJsonlReconciliationBatch),
      });
    }
    case 'runOwnerAuthMutation':
      return require('../../../lib/owner-auth-authority').runOwnerAuthMutation(S.db, payload.action, payload.args);
    case 'runStoreMutation':
      return require('../../../lib/db-owner-store-mutations').runStoreMutation(S.db, payload);
    case 'appendScrollbackBatch': {
      const sessionId = String(payload.sessionId || '');
      const chunks = Array.isArray(payload.chunks) ? payload.chunks : [];
      if (!sessionId || chunks.length === 0) return { appended: 0 };
      S.db.appendScrollbackBatch(sessionId, chunks);
      return { appended: chunks.length };
    }
    case 'clearScrollback': {
      const sessionId = String(payload.sessionId || '');
      if (!sessionId) return { cleared: false };
      S.db.clearScrollback(sessionId);
      return { cleared: true };
    }
    case 'flushSessionDiagnostics': {
      // Durable session-diagnostics batch write (INSERT + per-session retention sweep, one txn).
      // Runs on THIS worker — the designated serial writer — so the cross-process SQLite
      // write lock (and any wait for it) never blocks the main event loop under
      // multi-session contention.
      const entries = Array.isArray(payload.entries) ? payload.entries : [];
      if (!entries.length) return { inserted: 0, sessionsSwept: 0 };
      return S.db.flushSessionDiagnostics(entries);
    }
    case 'flushSessionMetadataUpdates': {
      // Coalesced agent_sessions file-metadata UPDATEs (N updates in ONE transaction). Runs on
      // THIS worker — the serial writer — so the per-row UPDATEs session-metadata-sync used to run
      // on the main handle stop fighting the worker for the cross-process write-lock.
      const entries = Array.isArray(payload.entries) ? payload.entries : [];
      if (!entries.length) return { updated: 0 };
      return S.db.flushSessionMetadataUpdates(entries);
    }
    case 'addApprovalObservationsBatch': {
      // Coalesced approval-observation batch write (N inserts in ONE transaction). Runs on THIS
      // worker — the serial writer — so the per-event write-lock claim flood collapses
      // into a few batched ops, instead of one worker op + lock acquire per observation.
      const entries = Array.isArray(payload.entries) ? payload.entries : [];
      if (!entries.length) return { inserted: 0 };
      return { inserted: S.db.addApprovalObservationsBatch(entries) };
    }
    case 'appendRuntimeEventsBatch': {
      const events = S.boundedPayloadArray(payload, 'events', 100);
      return { rows: S.db.appendRuntimeEventsBatch(events) };
    }
    case 'prepareScrollbackForSession': {
      const sessionId = String(payload.sessionId || '');
      if (!sessionId) return { restoreAllowed: true, cleared: false };
      return S.db.prepareScrollbackForSession(sessionId, payload.identity || {}, payload.options || {});
    }
    case 'loadRestoreScrollbackTail': {
      // Offload the heavy restore-scrollback work OFF the main thread:
      //   1. synchronous better-sqlite3 read (up to ~800 chunks / ~768KB)
      //   2. chunks.map(c=>c.data).join('') over that whole payload
      //   3. shared terminal reply sanitizer over the joined string
      //   4. tail-cache truncation to tailCacheBytes
      // This worker has its own WAL reader connection so the read is safe
      // concurrent with the main process. Returns the final scrollData string
      // (already stripped + tail-truncated) plus the loaded chunk count.
      const sessionId = String(payload.sessionId || '');
      if (!sessionId) return { scrollData: '', chunkCount: 0 };
      const loadOpts = {};
      if (Number.isFinite(Number(payload.maxChunks)) && Number(payload.maxChunks) > 0) {
        loadOpts.maxChunks = Number(payload.maxChunks);
      }
      if (Number.isFinite(Number(payload.maxBytes)) && Number(payload.maxBytes) > 0) {
        loadOpts.maxBytes = Number(payload.maxBytes);
      }
      const chunks = typeof S.db.loadScrollbackTail === 'function'
        ? S.db.loadScrollbackTail(sessionId, loadOpts)
        : S.db.loadScrollback(sessionId);
      if (!Array.isArray(chunks) || chunks.length === 0) return { scrollData: '', chunkCount: 0 };
      const chunkCount = chunks.length;
      const scrollData = sampleIngest._stripTerminalReplies(chunks.map(c => c.data).join(''));
      if (!scrollData) return { scrollData: '', cacheSnapshot: '', chunkCount };
      // Match the server restore-cache contract: the interim bootstrap cache is
      // tail-truncated to tailCacheBytes, but the FULL (untruncated) scrollData
      // is fed to background hydration. Return both so the main thread does only
      // cheap field assignment (no join/regex/big-slice on the hot path).
      const tailBytes = Number(payload.tailCacheBytes);
      const cacheSnapshot = (Number.isFinite(tailBytes) && tailBytes > 0 && scrollData.length > tailBytes)
        ? scrollData.slice(-tailBytes)
        : scrollData;
      return { scrollData, cacheSnapshot, chunkCount };
    }
    case 'batchRestoreIdentities': {
      // Precompute per-session restore metadata (identity /
      // resolved / latest codex agent / title / scrollback seq seed) in ONE
      // batched read off the main thread. Returns a plain object keyed by
      // session id (Map is not structured-clone friendly across the worker
      // boundary in a stable way, so serialize to an object here).
      const sessionIds = S.boundedPayloadArray(payload, 'sessionIds', S.DB_OWNER_PAYLOAD_LIMITS.restoreIdentities);
      if (!sessionIds.length || typeof S.db.batchRestoreIdentities !== 'function') return { entries: {} };
      const map = S.db.batchRestoreIdentities(sessionIds);
      const entries = {};
      for (const [id, value] of map.entries()) entries[id] = value;
      return { entries };
    }
    case 'materializeRestoredSessionIndex': {
      const sessionId = String(payload.sessionId || '');
      if (!sessionId) return { materialized: false };
      const agentType = String(payload.agentType || 'unknown').trim() || 'unknown';
      const agentSessionId = String(payload.agentSessionId || '').trim();
      const fileInfo = sampleIngest._agentSessionFileInfoForRestore(agentType, agentSessionId, String(payload.projectDir || ''));
      S.db.upsertSession(sessionId, {
        agentSessionId,
        providerResumeId: String(payload.providerResumeId || ''),
        provider: agentType,
        cwd: String(payload.cwd || ''),
        projectPath: String(payload.projectPath || payload.cwd || ''),
        title: String(payload.title || ''),
        jsonlPath: fileInfo.jsonlPath,
        fileSize: fileInfo.fileSize,
        modifiedAt: fileInfo.modifiedAt,
        model: String(payload.model || ''),
        gitBranch: String(payload.gitBranch || ''),
        hostname: String(payload.hostname || ''),
      });
      return { materialized: true, jsonlPath: fileInfo.jsonlPath || '' };
    }
    case 'retireStartupTask':
      return S.retireStartupTask(S.db, payload);
    case 'renameSession': {
      const sessionId = String(payload.sessionId || '');
      const liveSessionId = String(payload.liveSessionId || sessionId);
      const title = String(payload.title || '').trim().slice(0, 120);
      if (!sessionId || !title) return { renamed: false };
      S.db.setSessionTitleNew(sessionId, title, payload.source !== 'program', ...(payload.source === 'program' ? [{ source: 'program', status: 'program_named' }] : []));
      if (liveSessionId) (S.db.updateStartupTaskTitle || S.db.updateStartupTaskLabel)(liveSessionId, title);
      return { renamed: true };
    }
    case 'persistModelSelections': {
      // The batch body lives in the model-owner store (an earlier corrective pass); its two helper
      // modules are required here and injected, so the store never requires them itself.
      const { isGenericCodingSessionLabel } = require('../../../lib/coding-agent-models');
      const { applyProviderTitle } = require('../../../lib/session-title-mirror'); const { canWrite } = require('../../../lib/session-title/policy');
      return S.persistModelSelectionBatch(S.db, payload, {
        isGenericCodingSessionLabel, applyProviderTitle, canWrite,
      });
    }
    case 'bindCodingSessionModelState':
      return S.db.bindCodingSessionModelState(payload.owner, payload.options);
    case 'persistCodingSessionModelObservation':
      return S.db.persistCodingSessionModelObservation(payload.expectedRevision, payload.observation);
    case 'reserveCodingSessionGeneration':
      return S.db.reserveCodingSessionGeneration(payload.ctmSessionId, payload.minimumGeneration);
    case 'adoptCodingSessionModelOwner':
      return S.db.adoptCodingSessionModelOwner(payload.owner, payload.options);
    // The bounded owner-side approved-intent read. A dedicated case — NOT a
    // DB_OWNER_MUTATION_ACTIONS entry and never a generic intent writer.
    case 'getSessionModelIntent':
      return S.db.getSessionModelIntent(payload.ctmSessionId);
    case 'heartbeatStartupTasks': {
      const sessionIds = Array.isArray(payload.sessionIds) ? payload.sessionIds : [];
      return { heartbeat: S.db.heartbeatStartupTasks(sessionIds) || 0 };
    }
    case 'updateStartupTaskLifecycle': {
      return { changes: S.db.updateStartupTaskLifecycle(payload.sessionId, payload.options || {}) || 0 };
    }
    case 'backfillMemdaStartupTaskActivity': {
      const transcriptActivity = [];
      for (const item of S.boundedPayloadArray(
        payload,
        'transcripts',
        S.DB_OWNER_PAYLOAD_LIMITS.memdaTranscripts,
      )) {
        const sessionId = String(item?.sessionId || '').trim();
        const jsonlPath = String(item?.jsonlPath || '').trim();
        if (!sessionId || !jsonlPath) continue;
        const info = S.memdaTranscript.readLastEventInfo(jsonlPath);
        if (info.activityTimestampMs > 0) {
          transcriptActivity.push({ sessionId, timestampMs: info.activityTimestampMs });
        }
      }
      return S.db.backfillMemdaStartupTaskActivity(transcriptActivity);
    }
    case 'saveImage': {
      const promptId = Number(payload.promptId || 0);
      const filename = payload.filename || 'image.png';
      const mimeType = payload.mimeType || 'image/png';
      const raw = payload.buffer || Buffer.alloc(0);
      const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      return await S.db.saveImage(promptId, buffer, filename, mimeType);
    }
    case 'transcriptManifestOp': {
      // One owner op, fourteen manifest methods dispatched by a table, not by nested switch cases: every
      // case label in this switch must be a declared owner op (tests/db-owner-op-registry.test.js).
      const manifest = require('../../../lib/transcript-manifest-store');
      const args = Array.isArray(payload.args) ? payload.args : [];
      const manifestDb = () => S.db.dbFor('source_archive_manifest'); // session_action_digest and the doc-write tables live in the same base database
      const methods = {
        ...Object.fromEntries(['readRows', 'listByState', 'rowsForUnit', 'importCursors', 'countsByState', 'restampIdentity',
          'replaceDigest', 'digestRows', 'digestSizes', 'replaceDocWrites', 'docWriteScanSizes', 'listDocSnapshots'].map((name) => [name, () => manifest[name](manifestDb(), ...args)])),
        ctmSessionIds: () => manifest.ctmSessionIds(S.db.dbFor('agent_sessions'), args[0]),
        applyArchive: () => manifest.applyArchiveRows(manifestDb(), args[0]),
      };
      const method = Object.prototype.hasOwnProperty.call(methods, String(payload.method)) ? methods[payload.method] : null;
      if (!method) throw Object.assign(new Error(`Unsupported transcript manifest method: ${payload.method}`), { code: 'transcript_manifest_method_invalid' });
      return method();
    }
    case 'getWriteLockStats': {
      // Read-only: this worker thread's own write-lock stats (the 5s-wait writer).
      return payload && payload.reset ? S.db.resetWriteLockStats() : S.db.getWriteLockStats();
    }
    case 'getMessageExtractionStats': {
      // Read-only: append-vs-full-rewrite counters for replaceSessionMessages, which
      // runs on this worker for the conversation-import path.
      const stats = S.db.getMessageExtractionStats ? S.db.getMessageExtractionStats() : null;
      if (payload && payload.reset && S.db.resetMessageExtractionStats) S.db.resetMessageExtractionStats();
      return stats;
    }
    case 'checkpointWal': {
      const startedAt = Date.now();
      return {
        rows: S.db.checkpointWal(payload.mode || 'PASSIVE') || [],
        durationMs: Date.now() - startedAt,
      };
    }
    case 'checkpointWalOrThrow': {
      const startedAt = Date.now();
      return {
        rows: S.db.checkpointWalOrThrow(payload.mode || 'PASSIVE') || [],
        durationMs: Date.now() - startedAt,
      };
    }
    case 'setLongReaders': // the main-thread probe's long-reader snapshot (lib/long-reader-registry.js)
      return { count: longReaderRegistry.replaceAll(payload && payload.entries) };
    case 'shrinkMemory': {
      // Releases this worker's OWN db handle cache/heap. The main handle's
      // shrink runs separately via db.shrinkMemory() directly on the main thread
      // (server.js's _trimMemoryPressureCaches) -- each thread has its own module
      // registry, so this worker's `db` here is a distinct handle instance.
      return S.db.shrinkMemory ? S.db.shrinkMemory() : { ok: false, reason: 'unavailable' };
    }
    case 'runIncrementalConversationImport': {
      // runIncrementalConversationImport already threads opts.shouldCancel into
      // _ensureConversationDiscovery -> _conversationImportCandidates, which polls it inside its
      // scan loop — this was the missing wire (registry declared cooperative:true assumes it).
      const result = await sampleIngest._apiPrompts().runIncrementalConversationImport({
        ...sampleIngest._backgroundTranscriptOptions(payload),
        shouldYieldToUrgent: sampleIngest._urgentRequestPending,
        shouldYieldToPending: sampleIngest._interactiveRequestPending,
        shouldCancel: () => sampleIngest._taskCancelled(task),
      });
      return result || { done: true };
    }
    case 'drainFtsIndexDebt': {
      S.ftsDebtStatus = S.db.drainFtsIndexDebt?.(payload || {}) || { indexed: 0, remainingRows: 0 };
      return S.ftsDebtStatus;
    }
    case 'drainTranscriptByteBackfill': {
      const opts = { ...(payload || {}), coreDb: S.db.getDomainDb('core'), shouldYieldToUrgent: sampleIngest._urgentRequestPending, shouldYieldToPending: sampleIngest._interactiveRequestPending, deadline: task?.deadline || 0, shouldCancel: () => sampleIngest._taskCancelled(task) };
      return require('../../../lib/transcript-store').drainTranscriptByteBackfill(S.db.getDb(), opts);
    }
    case 'importConversationSources': {
      S.boundedPayloadArray(payload, 'sourceIds', 1);
      const result = await sampleIngest._apiPrompts().importConversationSources({
        ...sampleIngest._backgroundTranscriptOptions(payload || {}),
        shouldYieldToUrgent: sampleIngest._urgentRequestPending,
        shouldYieldToPending: sampleIngest._interactiveRequestPending,
      });
      return result || { done: true };
    }
    case 'getConversationImportConvergenceStats': {
      return sampleIngest._apiPrompts().getConversationImportConvergenceStats(payload && payload.sessionId);
    }
    case 'setConversationImportLowProgress': {
      return require('../../../lib/transcript-store').setConversationImportLowProgress(
        S.db.getDb(), payload.sourceId, payload.lowProgress === true,
      );
    }
    case 'runCursorConversationImport': {
      const result = await sampleIngest._apiPrompts().runCursorConversationImport(payload || {});
      return result || { done: true };
    }
    case 'runOpencodeConversationImport': {
      const result = await sampleIngest._apiPrompts().runOpencodeConversationImport(payload || {});
      return result || { done: true };
    }
    case 'runIncrementalLifecycleRefresh': {
      const p = payload || {};
      return (await sampleIngest._promptHarvest().runIncrementalLifecycleRefresh({
        maxFiles: p.maxFiles,
        budgetMs: sampleIngest._numberOption(p, 'budgetMs', 'CTM_HARVEST_TIMER_BUDGET_MS', 5000),
        lifecycleBudgetMs: sampleIngest._numberOption(p, 'lifecycleBudgetMs', 'CTM_LIFECYCLE_REFRESH_BUDGET_MS', 3000),
      })) || { done: true };
    }
    case 'getPromptHarvestPreview': {
      return sampleIngest._promptHarvest().getHarvestPreview();
    }
    case 'runPromptHarvest': {
      const options = payload.options || {};
      return await sampleIngest._promptHarvest().runHarvest({
        ...options,
        scope: 'incremental',
        maxFiles: Math.min(8, Math.max(1, Number(options.maxFiles) || 8)),
        budgetMs: Math.min(5000, Math.max(1, Number(options.budgetMs) || 5000)),
      });
    }
    case 'setPromptExecutionOutcome': {
      const p = payload || {};
      sampleIngest._promptHarvest().setExecutionOutcome(p.executionId, p.outcome, p.notes);
      return { ok: true };
    }
    case 'refreshPromptLifecycle': {
      const options = payload.options || {};
      return sampleIngest._promptHarvest().refreshLifecycleStatuses({
        ...options,
        budgetMs: Math.min(3000, Math.max(1, Number(options.budgetMs) || 3000)),
        maxPrompts: Math.min(50, Math.max(1, Number(options.maxPrompts) || 25)),
        maxExecutionRows: Math.min(10000, Math.max(100, Number(options.maxExecutionRows) || 5000)),
      });
    }
    case 'updatePromptEffectiveness': {
      const options = payload.options || {};
      return sampleIngest._promptHarvest().updatePromptEffectiveness({
        maxSessions: Math.min(20, Math.max(1, Number(options.maxSessions) || 10)),
        maxMessagesPerSession: Math.min(1000, Math.max(50, Number(options.maxMessagesPerSession) || 500)),
      });
    }
    case 'applySafeRelinkRepairs': {
      if (!payload.audit || typeof payload.audit !== 'object') {
        const error = new Error('applySafeRelinkRepairs requires an off-thread audit');
        error.code = 'CTM_RELINK_AUDIT_REQUIRED';
        throw error;
      }
      const tabs = S.boundedPayloadArray(
        payload.audit,
        'tabs',
        S.DB_OWNER_PAYLOAD_LIMITS.relinkAuditTabs,
      );
      // repairSafeRelinkSwaps reads+writes agent_sessions/startup_tasks/ctm_sessions (CORE); this op
      // is untagged → base worker, so route to the flip-aware core handle (base has no ctm_sessions
      // post-flip). Sibling of the recoverMismatches fix in 'recoverSessionIntegrity' below.
      return sampleIngest._sessionIntegrity().repairSafeRelinkSwaps(S.db.getDomainDb('core'), {
        ...payload.audit,
        tabs,
      });
    }
    case 'linkDerivedClaudeTranscripts': {
      // Bounded, idempotent. agent_sessions is CORE -> flip-aware core handle (see
      // the updateAgentSessionFileMetadata comment above). `jsonl_path = ''` is the selector, so a
      // row this op has already linked (or any other writer has) is never re-selected: the pass is
      // idempotent by construction, not by a marker. A row is linked only when the derived path
      // resolves to a plain local file whose first record names this very session
      // (lib/transcript-link.js), so a wrong prediction is counted, never written.
      const limit = Math.min(500, Math.max(1, Number(payload.limit) || 500));
      const homeDir = String(payload.homeDir || '');
      const claudeConfigDir = String(payload.claudeConfigDir || '');
      const startedAt = Date.now();
      const rows = S.db.getDomainDb('core').prepare(
        "SELECT agent_session_id, project_path FROM agent_sessions WHERE provider = 'claude' AND COALESCE(jsonl_path, '') = '' AND COALESCE(project_path, '') <> '' ORDER BY created_at DESC LIMIT ?",
      ).all(limit);
      const out = { checked: rows.length, linked: 0, missing: 0, mismatched: 0, unreadable: 0, ms: 0 };
      for (const row of rows) {
        sampleIngest._assertTaskLive(task); // cooperative cancellation: never outlive the caller's deadline
        let derived;
        try {
          derived = S.deriveClaudeTranscriptPath({
            cwd: row.project_path,
            agentSessionId: row.agent_session_id,
            homeDir: homeDir || undefined,
            claudeConfigDir,
          });
        } catch {
          out.missing += 1;
          continue; // expected: an unusable project_path/session id counts as "no transcript there"
        }
        const verified = await S.verifyClaudeTranscriptAt(derived, row.agent_session_id);
        if (verified.ok) {
          out.linked += S.db.updateAgentSessionTranscriptLink(row.agent_session_id, derived).updated ? 1 : 0;
        } else if (verified.state === 'id-mismatch') out.mismatched += 1;
        else if (verified.state === 'unreadable' || verified.state === 'archived') out.unreadable += 1;
        else out.missing += 1;
      }
      out.ms = Date.now() - startedAt;
      return out;
    }
    case 'recoverSessionIntegrity': {
      // Apply ONLY the recovery WRITES for issues the off-worker (read-pool) detect already
      // found, so the heavy full-corpus detection scan never runs on this single serial
      // worker (which would starve interactive writes → main-thread slow-I/O freezes).
      // recoverMismatches operates on the passed issues + a cheap file-index enumeration
      // (not a transcript scan); repairSafeRelinkSwaps re-audits only when cross-links exist.
      const integ = sampleIngest._sessionIntegrity();
      const getAll = sampleIngest._sessionUtils().getAllSessionFiles;
      const recoverable = S.boundedPayloadArray(payload, 'recoverable', S.DB_OWNER_PAYLOAD_LIMITS.integrityRecovery);
      // recoverMismatches writes CORE tables (ctm_sessions/agent_sessions/startup_tasks) — route
      // to the flip-aware core handle, not the base getDb() (post-flip base has no ctm_sessions →
      // "no such table"). Its only firehose touch is a legacy session_messages existence-guard,
      // which degrades gracefully (returns "not present" on core.db) — acceptable, that store is
      // being retired.
      let recovery = recoverable.length > 0
        ? integ.recoverMismatches(S.db.getDomainDb('core'), recoverable, getAll, { textDb: S.db.dbFor('conversation_text_items_v2') })
        : null;
      return { recovery };
    }
    case 'backfillSessionMessagesAsync': {
      const options = payload.options || {};
      const result = await S.db.backfillSessionMessagesAsync({
        ...options,
        limit: Math.min(4, Math.max(1, Number(options.limit) || 1)),
        chunkSize: Math.min(50, Math.max(1, Number(options.chunkSize) || 10)),
      });
      return { extracted: Number(result || 0) };
    }
    case 'runContentRowsBackfillSweep': {
      // Migration: populate session_message_rows for pre-migration sessions from
      // their (small) blobs. Runs here so the chunked writes never block the main loop.
      return S.db.runContentRowsBackfillSweep(payload.options || {});
    }
    case 'deleteStaleSessionAnalysesFromArtifact': {
      const {
        loadSessionAnalysisInventoryArtifact,
        removeSessionAnalysisInventoryArtifact,
      } = require('../../../lib/session-analysis-inventory');
      const artifact = payload.artifact || {};
      let operationError = null;
      try {
        const currentSessionIds = await loadSessionAnalysisInventoryArtifact(artifact, {
          artifactDir: payload.artifactDir,
        });
        sampleIngest._assertTaskLive(task);
        const removed = S.db.deleteStaleAnalyses(currentSessionIds, {
          shouldCancel: () => {
            sampleIngest._assertTaskLive(task);
            return false;
          },
        });
        return {
          removed,
          inventoryCount: currentSessionIds.length,
          generation: Math.max(0, Number(artifact.generation) || 0),
        };
      } catch (error) {
        operationError = error;
        throw error;
      } finally {
        try {
          await removeSessionAnalysisInventoryArtifact(artifact, {
            artifactDir: payload.artifactDir,
          });
        }
        catch (cleanupError) {
          if (cleanupError?.code !== 'ENOENT') {
            if (operationError) operationError.cleanupError = cleanupError;
            else throw cleanupError;
          }
        }
      }
    }
    case 'retireLegacyStores': {
      // De-dup cleanup: drop session_messages + FTS once migration is complete. Cheap (DROP TABLE).
      return S.db.retireLegacyStores();
    }
    case 'runVacuum': {
      // Reclaim disk after retirement. EXCLUSIVE + heavy — runs here so the main loop's CPU is free,
      // though it still serializes DB access for the duration. Operator-triggered only.
      return S.db.runVacuum();
    }
    // Boot integrity probe — registry declares blocking:true, worker:'maintenance', same lane as runVacuum.
    case 'quickCheckDomainFile': return S.db.quickCheckDomainFile(payload.domain);
    case 'pruneApprovalObservations': {
      return S.db.pruneApprovalObservations({ ...payload, maxPerRun: 5000 });
    }
    case 'pruneApprovalAiRefinementRules': {
      return S.db.pruneApprovalAiRefinementRules({ ...payload, maxPerRun: 5000 });
    }
    case 'appendMemdaUserRow': {
      const { sessionId, logicalSessionKey, row, appendEvidence } = payload || {};
      if (!sessionId || !row) return { ok: false, skipped: false, stableKey: '' };
      const submitTimestamp = String(row?.timestamp ?? '');
      const submitByteStart = Number(appendEvidence?.byteStart || 0);
      const committed = await S.commitProviderAppend(S.db, {
        sourceId: `memda:${sessionId}`,
        provider: 'memda',
        adapterKind: 'structured-projection',
        canonicalSessionId: sessionId,
        logicalSessionKey: logicalSessionKey || sessionId,
        lineageGroup: S.memdaLineageGroup(logicalSessionKey || sessionId),
        messages: [{
          ...row,
          orderKey: `1:${submitTimestamp}:submit:${String(submitByteStart).padStart(16, '0')}`,
          sourceSeq: Number(appendEvidence?.byteStart ?? row?.sourceSeq ?? 0),
          byteStart: Number(appendEvidence?.byteStart || 0),
          byteEnd: Number(appendEvidence?.byteEnd || 0),
        }],
        observedHwm: { bytes: Number(appendEvidence?.byteEnd || 0) },
        memberId: 'ctm-jsonl',
        locator: String(appendEvidence?.locator || ''),
        projectionAuthority: S.PROJECTION_AUTHORITY.PROVISIONAL_EXACT_EVENT,
        reason: 'memda-user-submit',
      });
      const changes = Number(committed?.contentChanges || 0)
        + Number(committed?.placementChanges || 0);
      return {
        ok: true,
        skipped: changes === 0,
        stableKey: String(committed?.changedStableKeys?.[0] || ''),
      };
    }
    case 'catchUpTranscriptFiles': {
      // Heavy JSONL tail ingest. Runs here (worker thread) so a cold-Dropbox fsync
      // stall on a single statement can never freeze the main event loop. The main
      // thread re-reads the freshly-ingested rows from its own connection (WAL) on
      // the next message poll. Returns the summary only (no messages).
      return sampleIngest._transcriptStore().catchUpTranscriptFiles(S.db.getDb(), {
        ...sampleIngest._backgroundTranscriptOptions(payload || {}),
        // Ingest writes are firehose (base handle), but the owner-session lookup reads
        // agent_sessions (CORE) — pass the core handle so it resolves post-flip (matches
        // applyTranscriptDelta below; flag-off/pre-flip === getDb()).
        coreDb: S.db.getDomainDb('core'),
        deadline: task?.deadline || 0,
        shouldCancel: () => sampleIngest._taskCancelled(task),
        shouldYieldToUrgent: sampleIngest._urgentRequestPending,
        shouldYieldToPending: sampleIngest._interactiveRequestPending,
      });
    }
    case 'backfillTranscriptEventsFtsBatch': {
      return sampleIngest._transcriptStore().backfillTranscriptEventsFtsBatch(S.db.getDb(), {
        afterId: payload.afterId,
        idSpan: payload.idSpan,
      });
    }
    case 'applyTranscriptDelta': {
      // Near-realtime import: apply a PRE-PARSED tail delta (parsed on the read
      // pool) — pure bounded writes under the existing chunked/adaptive lock-hold controls.
      // The ingest cursor CAS refuses a stale delta ({ refused: 'cursor-moved'|'file-shrank' })
      // so a concurrent poll-reconciler ingest can never double-apply or misorder rows.
      const p = payload || {};
      const bounded = sampleIngest._backgroundTranscriptOptions(p);
      return sampleIngest._transcriptStore().ingestJsonlFile(S.db.getDb(), {
        // Ingest writes are firehose (transcript_files, session_message_rows) on the base
        // handle, but the owner-session lookup reads agent_sessions (CORE). Pass the core
        // handle for that one read so it resolves post-flip (flag-off/pre-flip === getDb()).
        coreDb: S.db.getDomainDb('core'),
        filePath: p.filePath,
        agentSessionId: p.agentSessionId,
        ctmSessionId: p.ctmSessionId,
        provider: p.provider,
        preParsed: p.preParsed,
        ingestBudgetMs: p.ingestBudgetMs,
        ingestChunkSize: bounded.ingestChunkSize,
        deadline: task?.deadline || 0,
        shouldCancel: () => sampleIngest._taskCancelled(task),
        shouldYieldToUrgent: sampleIngest._urgentRequestPending,
        shouldYieldToPending: sampleIngest._interactiveRequestPending,
      });
    }
    case 'addApprovalObservation': {
      return { id: S.db.addApprovalObservation(payload || {}) };
    }
    case 'drain': {
      return { ok: true, ...sampleIngest._status() };
    }
    default: {
      const err = new Error(`Unsupported DB owner worker op: ${op}`);
      err.code = 'CTM_DB_OWNER_UNSUPPORTED_OP';
      throw err;
    }
  }
}
/**
 * The two module-owned "backfill" dispatches. Both are a pure resolve-and-delegate, so they share ONE
 * `_runOp` line — `_runOp` sits exactly at its function-size ceiling and must not grow.
 *
 * `sessionArtifactsBackfill` is ONE bounded tick of the automatic session-artifact backfill
 * (lib/session-artifacts/auto-backfill.js). The WHOLE tick — the candidate SELECT, the byte-capped
 * transcript parse, and the fill-mode ledger write — runs HERE, on the firehose owner, so the main loop
 * does zero transcript parsing and zero SQLite for the job. The module owns the batching, the per-session
 * byte cap and the durable v108 progress, so this dispatch never grows.
 */
function _runBackfillOp(op, payload) {
  if (op === 'sessionArtifactsBackfill') {
    return require('../../../lib/session-artifacts/auto-backfill')
      .runSessionArtifactsBackfillBatch(S.db.getDomainDb('firehose'), payload || {});
  }
  return require('../../../lib/conversation-summary-backfill').readBackfillPlan(S.db.getDb(), payload || {});
}

exports._runOp = _runOp;
exports._runBootRepairSlice = _runBootRepairSlice;
exports._bootRepairFamilies = _bootRepairFamilies;

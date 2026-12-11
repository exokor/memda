'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  DB_OWNER_OPS,
  getDbOwnerOpDeclaration,
  getDbOwnerBudgetMs,
  getDbOwnerDispatchDeclaration,
  assertDbOwnerOpDispatch,
  _resetCooperativeDispatchWarnings,
} = require('../lib/db-owner-op-registry');

test('every db-owner worker switch case declares a budget contract', () => {
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  const workerCases = [...worker.matchAll(/case '([^']+)'/g)].map(m => m[1]);
  // The store-action switch is no longer inline in the worker: it is its own module
  // (lib/db-owner-store-mutations.js) so the dispatcher stays inside its function-size budget. Its cases
  // are therefore discovered from the REAL exported function's own text — never a second hand-kept list
  // — and the worker has to dispatch through that same helper for the runtime route to be unchanged.
  const { runStoreMutation } = require('../lib/db-owner-store-mutations');
  const storeCases = [...runStoreMutation.toString().matchAll(/case '([^']+)'/g)].map(m => m[1]);
  // Concatenate, never dedupe: a case declared in BOTH sources is a real defect the equality below must
  // see, so the union's length has to equal its own distinct count before the sets are compared.
  const union = [...workerCases, ...storeCases];
  assert.equal(union.length, new Set(union).size,
    'no op case is declared twice across the worker dispatcher and the extracted store module');
  const cases = union.slice().sort();
  assert.ok(cases.length > 20, 'worker op case list was discovered');
  assert.ok(storeCases.length > 20, 'the extracted store-mutation case list was discovered');
  assert.match(
    worker,
    /case 'runStoreMutation':[\s\S]{0,200}?require\('[^']*db-owner-store-mutations'\)\.runStoreMutation\(/,
    'the worker dispatches runStoreMutation through the extracted helper',
  );
  assert.deepEqual(cases, Object.keys(DB_OWNER_OPS).sort());
  for (const op of cases) {
    const decl = getDbOwnerOpDeclaration(op);
    assert.ok(Number.isFinite(decl.expectedMs) && decl.expectedMs > 0, `${op} expectedMs`);
    assert.equal(typeof decl.resumable, 'boolean', `${op} resumable`);
    assert.ok(['user-blocking', 'interactive', 'background', 'bulk'].includes(decl.opClass), `${op} opClass`);
  }
  assert.deepEqual(
    Object.entries(DB_OWNER_OPS)
      .filter(([, decl]) => decl.resumable && decl.expectedMs > 250)
      .map(([op]) => op),
    ['advanceDomainSplitMigration', 'rebuildMemdaProjection', 'runIncrementalConversationImport'],
    'only workloads redriven through a cooperative caller are resumable',
  );
  assert.match(worker, /assertDbOwnerOpDispatch\(activeDecl/,
    'every dispatch runs the cooperative contract assertion');
  assert.doesNotMatch(worker, /if \(activeDecl\.requiresCoopScheduler\)/);
});

test('readSessionUserPrompts (goal grounding) is a fast, non-resumable, interactive read', () => {
  const decl = getDbOwnerOpDeclaration('readSessionUserPrompts');
  assert.equal(decl.expectedMs, 50);
  assert.equal(decl.resumable, false);
  assert.ok(!decl.blocking);
  const dispatch = getDbOwnerDispatchDeclaration('readSessionUserPrompts');
  assert.equal(dispatch.opClass, 'interactive');
});

test('runDbMutation dispatch class is derived from its closed action registry', () => {
  assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', { action: 'saveImage' }).opClass, 'user-blocking');
  assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', { action: 'upsertRuntimeInputEnvelope' }).opClass, 'user-blocking');
  assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', { action: 'resolveApprovalDecision' }).opClass, 'user-blocking');
  for (const action of [
    'createTerminalDraftImage',
    'applyTerminalDraftImage',
    'getTerminalDraftImageInternal',
    'listTerminalDraftImages',
    'setTerminalDraftImageState',
    'beginTerminalDraftImageDelivery',
    'completeTerminalDraftImageDelivery',
    'reconcileStaleTerminalDraftImages',
    'purgeTerminalDraftImage',
  ]) {
    assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', { action }).opClass, 'user-blocking', action);
  }
  assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', { action: 'applyMediaJournalEntry' }).opClass, 'background');
  assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', {
    action: 'applyMediaJournalEntry',
    args: [{ projectionPriority: 'urgent' }],
  }).opClass, 'user-blocking');
  assert.equal(getDbOwnerDispatchDeclaration('runDbMutation', { action: 'commitConversationBatchV2' }).opClass, 'interactive');
});

test('submit-time Memda user rows are user-blocking work', () => {
  assert.equal(getDbOwnerOpDeclaration('appendMemdaUserRow').opClass, 'user-blocking');
  assert.throws(() => assertDbOwnerOpDispatch(
    getDbOwnerOpDeclaration('appendMemdaUserRow'), { priority: 'high' },
  ), /user-blocking.*urgent/);
});

test('transcript import operations use the 10-second bulk deadline class', () => {
  for (const op of [
    'runIncrementalConversationImport',
    'runCursorConversationImport',
    'runOpencodeConversationImport',
    'catchUpTranscriptFiles',
  ]) {
    assert.equal(getDbOwnerOpDeclaration(op).opClass, 'bulk', op);
  }
  const targeted = getDbOwnerOpDeclaration('importConversationSources');
  assert.equal(targeted.opClass, 'interactive');
  assert.equal(targeted.deadlineClass, 'bulk');
  const delta = getDbOwnerOpDeclaration('applyTranscriptDelta');
  assert.equal(delta.opClass, 'interactive');
  assert.equal(delta.deadlineClass, 'bulk');
});

test('media-store registry bootstrap is background owner-worker work', () => {
  const declaration = getDbOwnerOpDeclaration('loadMediaStoreRegistry');
  assert.equal(declaration.opClass, 'background');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(declaration, { priority: 'low' }));
  assert.throws(() => assertDbOwnerOpDispatch(declaration, { priority: 'urgent' }), /background/);
});

test('runStoreMutation dispatch class is derived from its namespaced action declaration', () => {
  assert.equal(getDbOwnerDispatchDeclaration('runStoreMutation', {
    action: 'mobileAuth.createPairingRequest',
  }).opClass, 'user-blocking');
  assert.equal(getDbOwnerDispatchDeclaration('runStoreMutation', {
    action: 'mobilePush.cleanupOldDedupe',
  }).opClass, 'interactive');
  assert.equal(getDbOwnerDispatchDeclaration('runStoreMutation', {
    action: 'remoteRelay.bumpSubmissionAttempt',
  }).opClass, 'user-blocking');
});

test('op-class dispatch contract reserves urgent for user-blocking work', () => {
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(
    { expectedMs: 100, resumable: false, opClass: 'user-blocking' },
    { priority: 'urgent' },
  ));
  assert.throws(() => assertDbOwnerOpDispatch(
    { expectedMs: 100, resumable: false, opClass: 'user-blocking' },
    { priority: 'high' },
  ), /user-blocking.*urgent/);
  for (const opClass of ['interactive', 'background', 'bulk']) {
    assert.throws(() => assertDbOwnerOpDispatch(
      { expectedMs: 100, resumable: false, opClass },
      { priority: 'urgent' },
    ), /cannot use the urgent lane/);
  }
  assert.throws(() => assertDbOwnerOpDispatch(
    { expectedMs: 100, resumable: false, opClass: 'bulk' },
    { priority: 'high' },
  ), /bulk.*low/);
});

test('targeted imports stay interactive while sweep imports use the bulk lane', () => {
  const targeted = getDbOwnerOpDeclaration('importConversationSources');
  assert.equal(targeted.opClass, 'interactive');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(targeted, { priority: 'high' }));
  assert.throws(() => assertDbOwnerOpDispatch(targeted, { priority: 'urgent' }), /interactive.*urgent/);

  const incremental = getDbOwnerOpDeclaration('runIncrementalConversationImport');
  assert.equal(incremental.opClass, 'bulk');
  assert.throws(() => assertDbOwnerOpDispatch(incremental, { priority: 'high' }), /bulk.*low/);
  const sweep = getDbOwnerOpDeclaration('runContentRowsBackfillSweep');
  assert.equal(sweep.opClass, 'bulk');
  assert.throws(() => assertDbOwnerOpDispatch(sweep, { priority: 'urgent' }), /bulk.*cannot use the urgent lane/);
});

test('importConversationSources dispatch is demoted to the bulk lane for anything but explicit high priority', () => {
  // Base (op-name-only) declaration is unchanged: targeted catch-up must still be allowed in the
  // high lane (see 'targeted imports stay interactive' above) — the reclassification only
  // happens at DISPATCH time, keyed on the payload's priority.
  assert.equal(getDbOwnerOpDeclaration('importConversationSources').opClass, 'interactive');

  const high = getDbOwnerDispatchDeclaration('importConversationSources', { priority: 'high' });
  assert.equal(high.opClass, 'interactive');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(high, { priority: 'high' }));

  for (const payload of [{ priority: 'low' }, { priority: '' }, {}]) {
    const decl = getDbOwnerDispatchDeclaration('importConversationSources', payload);
    assert.equal(decl.opClass, 'bulk', `payload=${JSON.stringify(payload)}`);
    assert.doesNotThrow(() => assertDbOwnerOpDispatch(decl, { priority: 'low' }));
    // The whole point of the demotion: a background-priority payload dispatched at 'high' (a
    // caller bug) is now rejected instead of silently running in the high lane.
    assert.throws(() => assertDbOwnerOpDispatch(decl, { priority: 'high' }), /bulk.*low/);
  }
});

test('db-owner op registry rejects undeclared ops', () => {
  assert.throws(() => getDbOwnerOpDeclaration('newUnbudgetedOp'), /missing a budget declaration/);
});

test('writer runtime budget is expectedMs x4 with a one-second floor', () => {
  assert.equal(getDbOwnerBudgetMs({ expectedMs: 50 }), 1000);
  assert.equal(getDbOwnerBudgetMs({ expectedMs: 500 }), 2000);
});

test('a monolithic resumable operation over one slice is rejected at dispatch', () => {
  assert.throws(
    () => assertDbOwnerOpDispatch({ expectedMs: 1000, resumable: true }, { viaCoopScheduler: false }),
    /cooperative scheduler/,
  );
  assert.doesNotThrow(() => assertDbOwnerOpDispatch({ expectedMs: 1000, resumable: true }, { viaCoopScheduler: true }));
});

// A hard throw
// here would stop dispatch for the ~85% of bulk ops that don't yet poll shouldCancel — see
// the burn-down list — so this is a warn-once gate, not admission control.
test('dispatching a bulk op without cooperative:true warns once and names the op', () => {
  _resetCooperativeDispatchWarnings();
  const original = console.warn;
  const calls = [];
  console.warn = (...args) => { calls.push(args.join(' ')); };
  try {
    const declaration = { expectedMs: 250, resumable: true, opClass: 'bulk' };
    assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'drainSomeNewBulkOp' });
    assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'drainSomeNewBulkOp' });
    assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'drainAnotherNewBulkOp' });
  } finally {
    console.warn = original;
  }
  assert.equal(calls.length, 2, 'warns once per distinct op name, not once per dispatch');
  assert.match(calls[0], /drainSomeNewBulkOp/);
  assert.match(calls[0], /does not declare cooperative:true/);
  assert.match(calls[1], /drainAnotherNewBulkOp/);
});

test('dispatching a bulk op that declares cooperative:true does not warn', () => {
  _resetCooperativeDispatchWarnings();
  const original = console.warn;
  const calls = [];
  console.warn = (...args) => { calls.push(args.join(' ')); };
  try {
    const declaration = { expectedMs: 250, resumable: false, opClass: 'bulk', cooperative: true };
    assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'catchUpTranscriptFiles' });
  } finally {
    console.warn = original;
  }
  assert.equal(calls.length, 0);
});

// "A gate that forces a false declaration is worse than no gate." This asserts
// the CURRENT burn-down state so the list can't silently drift out of sync with the code: any
// op newly marked cooperative:true must ALSO gain a real shouldCancel reference in its worker
// case body, and the exact set of not-yet-converted bulk ops stays visible in one place.
test('burn-down: cooperative:true bulk ops thread shouldCancel in their worker case; the rest are enumerated', () => {
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  const caseBodies = new Map();
  const caseStarts = [...worker.matchAll(/case '([^']+)':\s*\{/g)];
  for (let i = 0; i < caseStarts.length; i++) {
    const start = caseStarts[i].index;
    const end = i + 1 < caseStarts.length ? caseStarts[i + 1].index : worker.length;
    caseBodies.set(caseStarts[i][1], worker.slice(start, end));
  }

  const bulkOps = Object.entries(DB_OWNER_OPS).filter(([, decl]) => decl.opClass === 'bulk');
  const cooperative = bulkOps.filter(([, decl]) => decl.cooperative).map(([op]) => op).sort();
  const notCooperative = bulkOps.filter(([, decl]) => !decl.cooperative).map(([op]) => op).sort();

  for (const op of cooperative) {
    const body = caseBodies.get(op);
    assert.ok(body, `worker declares a case for cooperative op ${op}`);
    assert.match(body, /shouldCancel/, `cooperative:true op ${op} must actually reference shouldCancel in its case body — a gate that forces a false declaration is worse than no gate`);
  }

  // This is the burn-down list: bulk ops the registry does NOT claim are cancellable
  // mid-execution. Update it only alongside a real shouldCancel wiring change, never to
  // silence this test.
  // Both sides are sorted here, so the list compares by membership after any mechanical rename (the
  // export renames runMemdaIdentityRekey, which moves it in sort order).
  assert.deepEqual(notCooperative, [
    'advanceDomainSplitMigration',
    'backfillTranscriptEventsFtsBatch',
    'createPromptPurgeBackupBaseline',
        'drainFtsIndexDebt',
    'pruneApprovalAiRefinementRules',
    'pruneApprovalObservations',
    'prunePromptProvenance',
    'repairMemdaHistoryProjectionManifests',
    'restoreAndVerifyPromptPurgeBackupAbsent',
    'retireLegacyStores',
    'runContentRowsBackfillSweep',
    'runConversationSourceMigration',
    'runCursorConversationImport',
    'runOpencodeConversationImport',
    'runVacuum',
    'runMemdaIdentityRekey',
      'testHoldWriteLock',
    'testSyncBusyWait',
  ].sort());
});

// The boot-repairs gate:
// runBootRepairs is a cooperative, resumable bulk op now, and the warn line must NOT print for
// it. Asserted as its own test (not left to the generic burn-down sweep above) because the whole
// point is that this op became interruptible -- the sweep notices a missing shouldCancel
// reference in the worker case, but not that the declaration lost cooperative:true again.
test('runBootRepairs is registered as a cooperative, resumable bulk op and never warns', () => {
  const declaration = getDbOwnerOpDeclaration('runBootRepairs');
  assert.equal(declaration.opClass, 'bulk');
  assert.equal(declaration.cooperative, true);
  assert.equal(declaration.resumable, true);
  assert.equal(declaration.expectedMs, 250, 'expectedMs is a PER-SLICE expectation, not a whole-pass one');
  // One repair family is a single synchronous helper call
  // (10-17 s live), so the slice chain must run on the maintenance owner client, never the
  // interactive one — see server/parts/06-run-ctm.js `_getBootRepairsWorkerClient` and
  // tests/boot-repairs-slice-bound.test.js. It is NOT `blocking` (it locks nothing and suppresses
  // no sweep), so `assertDbOwnerOpDispatch` does not enforce this field — that is exactly why it is
  // pinned here.
  assert.equal(declaration.worker, 'maintenance');
  assert.equal(declaration.blocking, undefined);
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'runBootRepairs' }));

  _resetCooperativeDispatchWarnings();
  const original = console.warn;
  const calls = [];
  console.warn = (...args) => { calls.push(args.join(' ')); };
  try {
    assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'runBootRepairs' });
  } finally {
    console.warn = original;
  }
  assert.deepEqual(calls, [], 'the warn line must not print for runBootRepairs any more');
});

// verifyMemdaProjection is the
// detector -- it must be declared cooperative and dispatched through the bulk lane, or the
// generic burn-down assertion above would silently start requiring it without this
// change being visible as its own intentional check.
test('verifyMemdaProjection is a blocking maintenance-worker bulk op', () => {
  const declaration = getDbOwnerOpDeclaration('verifyMemdaProjection');
  assert.equal(declaration.cooperative, true);
  assert.equal(declaration.opClass, 'bulk');
  assert.equal(declaration.resumable, false);
  assert.ok(Number.isFinite(declaration.expectedMs) && declaration.expectedMs > 0);
  // The ~60 s read-only verify
  // must never occupy the shared interactive owner thread, so it carries the same
  // blocking:true + worker:'maintenance' contract runVacuum/quickCheckDomainFile do.
  assert.equal(declaration.blocking, true);
  assert.equal(declaration.worker, 'maintenance');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'verifyMemdaProjection' }));

  // Drop the maintenance declaration (an interactive-worker dispatch) and the guard that
  // protects runVacuum must refuse it too.
  const { worker: _dropped, ...withoutMaintenanceWorker } = declaration;
  assert.throws(
    () => assertDbOwnerOpDispatch(withoutMaintenanceWorker, { priority: 'low', op: 'verifyMemdaProjection' }),
    /blocking op verifyMemdaProjection must declare worker:'maintenance'/,
  );
  assert.throws(
    () => assertDbOwnerOpDispatch({ ...declaration, worker: 'interactive' }, { priority: 'low', op: 'verifyMemdaProjection' }),
    /blocking op verifyMemdaProjection must declare worker:'maintenance'/,
  );
});

// The boot integrity probe is a
// full PRAGMA quick_check -- O(rows), synchronous, no yield points -- so it carries the same
// blocking:true + worker:'maintenance' contract runVacuum does. Asserted as its own test (not
// left to the generic blocking-op sweep) because the whole point is that the probe must
// never be the thing that head-of-line blocks an interactive write on the shared worker.
test('quickCheckDomainFile is a blocking maintenance-worker op and is rejected without worker:"maintenance"', () => {
  const declaration = getDbOwnerOpDeclaration('quickCheckDomainFile');
  assert.equal(declaration.blocking, true);
  assert.equal(declaration.worker, 'maintenance');
  assert.equal(declaration.resumable, false);
  // Raised 30s -> 600000. The probe's
  // budget is now size-derived (lib/db-integrity-probe.js probeBudgetMs: 60s..4h), so the
  // declared expectation must not be the old fixed 30s. 600000 mirrors the registry
  // block; it only feeds the writer budget (expectedMs * 4), never a deadline on the check.
  assert.equal(declaration.expectedMs, 600000);
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'quickCheckDomainFile' }));

  // Drop the maintenance declaration (an interactive-worker dispatch) and the same assertion
  // that guards runVacuum must refuse it.
  const { worker: _dropped, ...withoutMaintenanceWorker } = declaration;
  assert.throws(
    () => assertDbOwnerOpDispatch(withoutMaintenanceWorker, { priority: 'low', op: 'quickCheckDomainFile' }),
    /blocking op quickCheckDomainFile must declare worker:'maintenance'/,
  );
  assert.throws(
    () => assertDbOwnerOpDispatch({ ...declaration, worker: 'interactive' }, { priority: 'low', op: 'quickCheckDomainFile' }),
    /blocking op quickCheckDomainFile must declare worker:'maintenance'/,
  );
});

// `_dbMaintenanceInProgress`
// short-circuits seven background/boot sweeps with `skipped: 'db_maintenance'`, and it exists
// solely because VACUUM takes an EXCLUSIVE whole-file lock. A report-only quick_check takes no
// lock, so the guard is keyed on `exclusiveLock`, NOT on `blocking` (which now means only "owns
// the maintenance thread for its duration"). server.js's _runCtmDbWorkerOp reads this field.
test('only an exclusiveLock op raises the maintenance-in-progress guard', () => {
  assert.equal(getDbOwnerOpDeclaration('runVacuum').exclusiveLock, true);
  assert.equal(getDbOwnerOpDeclaration('quickCheckDomainFile').exclusiveLock, undefined);
  assert.equal(getDbOwnerOpDeclaration('quickCheckDomainFile').blocking, true, 'still blocking -- it owns the maintenance thread, it just locks nothing');

  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // `declaration?.` — the maintenance branch is now also reachable from the
  // `options.worker === 'maintenance'` fallback, where the declaration lookup may have thrown and
  // left `declaration` null. The field read is still `exclusiveLock`, never `blocking`.
  assert.match(server, /const exclusiveLock = declaration\?\.exclusiveLock === true;/);
  assert.match(server, /if \(exclusiveLock\) _dbMaintenanceInProgress = true;/);
  assert.doesNotMatch(server, /declaration\?\.blocking\) \{[\s\S]{0,400}?\n {4}_dbMaintenanceInProgress = true;/,
    'the guard must not be raised for every blocking op again');
});

// The wake/boot occupant of the base writer declares how long it may hold it
// in one slice. `sliceMs` is the number workers/db-owner-worker.js uses as the default catch-up
// budget, so it must be a positive integer that fits inside the op's own writer budget
// (expectedMs * 4, getDbOwnerBudgetMs) — anything larger would declare a slice the op cannot
// possibly finish inside.
test('every declared sliceMs is a positive integer within the op budget (expectedMs x4)', () => {
  const declared = Object.entries(DB_OWNER_OPS).filter(([, decl]) => decl.sliceMs !== undefined);
  assert.ok(declared.length > 0, 'at least one op declares sliceMs');
  for (const [op, decl] of declared) {
    assert.ok(Number.isInteger(decl.sliceMs) && decl.sliceMs > 0, `${op} sliceMs is a positive integer`);
    assert.ok(decl.sliceMs <= decl.expectedMs * 4, `${op} sliceMs fits inside expectedMs x4`);
  }
  assert.equal(getDbOwnerOpDeclaration('catchUpTranscriptFiles').sliceMs, 1000);
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  assert.match(worker, /DB_OWNER_OPS\.catchUpTranscriptFiles\?\.sliceMs/,
    'the worker reads the slice from the registry declaration, not a second copy of the number');
});

test('conversation change-feed ACK dispatches as background owner-worker work', () => {
  const declaration = getDbOwnerDispatchDeclaration('runDbMutation', { action: 'ackConversationChanges' });
  assert.equal(declaration.opClass, 'background');
});


test('draft dispatch decisions are core SQLite operations on the urgent lane', () => {
  const { OP_META } = require('@memda/shared/storage/contract');
  const registry = require('../lib/db-owner-op-registry');
  for (const action of ['admitTerminalDraftImageDelivery', 'recordTerminalDraftImageDispatch',
    'recordTerminalDraftImageWriteAck', 'withdrawTerminalDraftImageDelivery']) {
    assert.equal(OP_META[action].kind, 'sqlite-only', action);
    assert.equal(OP_META[action].domain, 'core', action);
    assert.equal(registry.getDbOwnerDispatchDeclaration('runDbMutation', { action }).opClass,
      'user-blocking', action);
  }
});


// ── the core-worker routing ──────────
// `updateAgentSessionFileMetadata` must ROUTE to the core worker. The problem was that
// the JSONL watcher's metadata write had no OP_META row at all, so it ran on the BASE
// worker while writing core's agent_sessions through getDomainDb('core') — one op per
// watcher event, each waiting on the core writer's lock while occupying the base worker
// head, so base reads (grants-pending) queued behind it (3-18 s, then the 20 s CTMNet
// timeout). Routing is read in exactly one place — server/parts/06-run-ctm.js's
// routing block calls lib/dal.js resolveDomain(op, payload), which is OP_META[op].domain
// — and for a plain op that is OP_META[op].domain.
test('updateAgentSessionFileMetadata routes to the core worker, not the base worker', () => {
  const { OP_META } = require('@memda/shared/storage/contract');
  const entry = OP_META.updateAgentSessionFileMetadata;
  assert.ok(entry, 'the op carries an OP_META routing row (it carried none before)');
  // The routing fact: lib/dal.js resolveDomain(op) returns OP_META[op].domain for a plain op
  // (lib/dal.js:159-160). Not required here: importing dal pushes a hub over the test-reach line.
  assert.equal(entry.domain, 'core');
  // No writer:'base' pin: describeMutationRouting() reports writer:'base' only from an
  // explicit pin, and a pin is how this op would legitimately stay on base. It must not.
  assert.equal(entry.writer, undefined);
  assert.equal(entry.baseResident, undefined);
  // sqlite-only, NOT kind:'write': agent_sessions file metadata is
  // host-local — there is no PG shadow of file_size/compact_bak_size/modified_at — and a
  // write tag would have to be mirrored in lib/db-domains.js CTM_WRITE_OPS.
  assert.equal(entry.kind, 'sqlite-only');
  assert.equal(entry.equality, 'exact');
  assert.deepEqual(entry.tables, ['agent_sessions']);
  // The worker's own op-declaration contract still covers the op (the switch case it routes
  // to): one interactive-class op with the base 250 ms budget.
  const declaration = getDbOwnerDispatchDeclaration('updateAgentSessionFileMetadata', {});
  assert.equal(declaration.opClass, 'interactive');
  assert.equal(getDbOwnerOpDeclaration('updateAgentSessionFileMetadata').expectedMs, 250);
});

test('owner retry classification accepts only busy cleanup aggregates on the known dispatch paths', () => {
  const { isRetryableDbOwnerWriteError } = require('../lib/db-owner-write-retry');
  const busy = { table: 'ctm_runtime_events', code: 'SQLITE_WRITE_LOCK_BUSY' };
  const aggregate = (failures) => ({ code: 'CTM_SYNC_REPLICA_DELETE_RETRY', retryable: true, failures });
  const contexts = [
    { op: 'runDbMutation', action: 'applySyncSnapshot' },
    { op: 'runDbMutation', action: 'applySyncPurgeCommand' },
    { op: 'applySyncPurgeCommand' },
  ];
  for (const context of contexts) {
    assert.equal(isRetryableDbOwnerWriteError(aggregate([busy]), context), true);
    assert.equal(isRetryableDbOwnerWriteError(aggregate([busy,
      { table: 'sync_id_map', code: 'SQLITE_BUSY' }, { table: 'synced_entities', code: 'SQLITE_LOCKED' },
    ]), context), true);
    for (const failures of [undefined, null, {}, [], [null], [{}], [[busy]], Array(1), [, busy],
      [{ code: 'SQLITE_BUSY' }], [{ table: '', code: 'SQLITE_BUSY' }], [{ table: '  ', code: 'SQLITE_BUSY' }],
      [{ table: 'ctm_runtime_events', code: 'SQLITE_READONLY' }], [busy, { table: 'runtime_tasks', code: 'SQLITE_CORRUPT' }]]) {
      assert.equal(isRetryableDbOwnerWriteError(aggregate(failures), context), false);
    }
  }
  for (const context of [undefined, null, {}, { op: 'applySyncSnapshot' },
    { op: 'runDbMutation', action: 'applySyncEntries' }, { op: 'runDbMutation', action: 'commitConversationBatchV2' },
    { op: 'runStoreMutation', action: 'applySyncSnapshot' }]) {
    assert.equal(isRetryableDbOwnerWriteError(aggregate([busy]), context), false);
  }
  for (const error of [null, {}, { code: 'SQLITE_BUSY' }, { code: 'OTHER', retryable: true, failures: [busy] }]) {
    assert.equal(isRetryableDbOwnerWriteError(error, contexts[0]), false);
  }
});

// ── Verify dispatch ──────────
// The once-per-boot verifyMemdaProjection detector is a ~60 s, read-only, CPU-bound op. On the
// shared interactive owner worker it head-of-line blocked every queued runDbMutation until the
// caller's 30 s request timeout, which the route then reported as a 500 (the "queue draft save
// failed" banner). It must be dispatched on the maintenance db-owner worker instead, exactly like
// runVacuum and quickCheckDomainFile. These assertions pin the real module wiring:
// server/parts/06-run-ctm.js's `_scheduleProjectionVerify` must reach for
// pdbOwner._getCtmDbMaintenanceWorkerClient(), never _getCtmDbWorkerClient(). They live beside the
// registry assertions (moved here from verify-projection-maintenance-dispatch.test.js) so the
// tests directory stays inside its file-count ceiling while remaining a unit-tier file.
const runCtm = require('../server/parts/06-run-ctm');
const pdbOwner = require('../server/parts/05-db-owner');

function fakeClient() {
  const calls = [];
  return {
    calls,
    request(op, payload, options) {
      calls.push({ op, payload, options });
      return Promise.resolve({ ok: true });
    },
  };
}

// Patch the two accessors (and the idle-close hook) on the shared pdbOwner module object that
// 06-run-ctm.js resolves at call time, then restore them. `t.after` is not used so the restore
// also happens when an assertion throws inside the try below.
function withStubbedClients({ interactive, maintenance, idleCloseCalls }, run) {
  const saved = {
    interactive: pdbOwner._getCtmDbWorkerClient,
    maintenance: pdbOwner._getCtmDbMaintenanceWorkerClient,
    idleClose: pdbOwner._scheduleCtmDbMaintenanceWorkerIdleClose,
  };
  pdbOwner._getCtmDbWorkerClient = () => interactive;
  pdbOwner._getCtmDbMaintenanceWorkerClient = () => maintenance;
  pdbOwner._scheduleCtmDbMaintenanceWorkerIdleClose = () => { idleCloseCalls.push(Date.now()); };
  return Promise.resolve()
    .then(run)
    .finally(() => {
      pdbOwner._getCtmDbWorkerClient = saved.interactive;
      pdbOwner._getCtmDbMaintenanceWorkerClient = saved.maintenance;
      pdbOwner._scheduleCtmDbMaintenanceWorkerIdleClose = saved.idleClose;
    });
}

// Let the promise chain inside _scheduleProjectionVerify settle (request -> then -> finally).
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('_scheduleProjectionVerify dispatches verifyMemdaProjection on the maintenance client only', async () => {
  const interactive = fakeClient();
  const maintenance = fakeClient();
  const idleCloseCalls = [];

  await withStubbedClients({ interactive, maintenance, idleCloseCalls }, async () => {
    runCtm._scheduleProjectionVerify();
    await flush();
  });

  assert.equal(interactive.calls.length, 0,
    'the interactive client must receive no verifyMemdaProjection request');
  assert.equal(maintenance.calls.length, 1);
  assert.equal(maintenance.calls[0].op, 'verifyMemdaProjection');
  assert.deepEqual(maintenance.calls[0].payload, {});
  assert.equal(maintenance.calls[0].options.timeoutMs, 65_000);
  assert.equal(maintenance.calls[0].options.priority, 'low');
  assert.equal(idleCloseCalls.length, 1, 'the lazily-created maintenance thread is released after the one-shot op');
});

test('no maintenance client means no dispatch at all (never a fallback to the interactive worker)', async () => {
  const interactive = fakeClient();
  const idleCloseCalls = [];

  await withStubbedClients({ interactive, maintenance: null, idleCloseCalls }, async () => {
    runCtm._scheduleProjectionVerify();
    await flush();
  });

  assert.equal(interactive.calls.length, 0, 'a missing maintenance client must not fall back to the interactive one');
  assert.equal(idleCloseCalls.length, 0, 'nothing was dispatched, so nothing is released');
});

test('the maintenance dispatch happens even when the interactive client would have been available', async () => {
  // Same wiring, but both clients are live: the choice of accessor is what is under test, so make
  // the interactive client explosive to prove it is never consulted for this op.
  const maintenance = fakeClient();
  const idleCloseCalls = [];
  const interactive = {
    calls: [],
    request() { throw new Error('interactive client must not serve verifyMemdaProjection'); },
  };

  await withStubbedClients({ interactive, maintenance, idleCloseCalls }, async () => {
    runCtm._scheduleProjectionVerify();
    await flush();
  });

  assert.equal(maintenance.calls.length, 1);
  assert.equal(maintenance.calls[0].op, 'verifyMemdaProjection');
});

test('a rejected verify request is caught and still releases the maintenance thread', async () => {
  const interactive = fakeClient();
  const idleCloseCalls = [];
  const maintenance = {
    calls: [],
    request(op, payload, options) {
      this.calls.push({ op, payload, options });
      return Promise.reject(Object.assign(new Error(`DB owner worker request timed out: ${op}`), {
        code: 'CTM_DB_OWNER_REQUEST_TIMEOUT',
      }));
    },
  };

  const unhandled = [];
  const onUnhandled = (error) => { unhandled.push(error); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await withStubbedClients({ interactive, maintenance, idleCloseCalls }, async () => {
      runCtm._scheduleProjectionVerify();
      await flush();
    });
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }

  assert.equal(maintenance.calls.length, 1);
  assert.equal(interactive.calls.length, 0);
  assert.equal(idleCloseCalls.length, 1, 'a failed op must still release the maintenance thread');
  assert.deepEqual(unhandled, [], 'the rejection is handled by the .catch, not leaked');
});

// ── off-owner probe routing ─────────────────────────────────────────────
// A `[db-owner-timeout]` line naming `writer=base ... occupant=quickCheckDomainFile` looked
// like the boot integrity probe holding the INTERACTIVE base owner. It was not: `writer` is derived
// from the dbPath (lib/db-owner-worker-client.js `_writerLabelForDbPath`), which the base interactive
// client and the maintenance client share. Two separate holds were in play and both are fixed here:
//
//   1. quickCheckDomainFile parked for a long time on the MAINTENANCE lane, which runBootRepairs now shares —
//      so a boot repair sat behind it, its caller-side slice timeout fired, and the retry loop spun.
//      lib/db-integrity-probe.js therefore runs the check in its OWN short-lived worker_thread
//      (`createQuickCheckOffOwnerRunner`), holding no owner queue and no owner lock at all.
//   2. runBootRepairs itself held the INTERACTIVE owner per slice (one repair family is a
//      single synchronous helper call), timing out listPendingConversationUpdates/loadOwnerPresence.
//      Its slice chain runs on the MAINTENANCE client now (server/parts/06-run-ctm.js
//      `_getBootRepairsWorkerClient`).
//
// These tests were folded here (from tests/db-integrity-probe-offowner.test.js and
// tests/boot-repairs-slice-bound.test.js) so the tests directory stays inside its file-count
// ceiling — the same reason the block above lives here — while staying unit-tier.

const os = require('node:os');
const dbIntegrityProbe = require('../lib/db-integrity-probe');

function recordingOwnerClient(label, log) {
  return {
    role: label,
    start: () => Promise.resolve(),
    request(op, payload, options) {
      log.push({ label, op, payload, options });
      return Promise.resolve({ ok: true, lines: [], durationMs: 0 });
    },
  };
}

// 06-run-ctm.js reads the declaration through S.getDbOwnerDispatchDeclaration, wired in
// server/init/01.js at boot; a bare require() of the part leaves it unset. Wire the real registry
// (the same value production uses — not a stand-in) once, idempotently.
const S = require('../server/state');
if (typeof S.getDbOwnerDispatchDeclaration !== 'function') {
  S.getDbOwnerDispatchDeclaration = getDbOwnerDispatchDeclaration;
}

test('quickCheckDomainFile stays declared blocking/maintenance, so any owner-routed caller lands on the maintenance client', async (t) => {
  const declaration = getDbOwnerDispatchDeclaration('quickCheckDomainFile', { domain: 'core' });
  assert.equal(declaration.blocking, true, 'a full PRAGMA quick_check owns the maintenance thread');
  assert.equal(declaration.worker, 'maintenance', "blocking ops must declare worker:'maintenance'");

  const log = [];
  const interactive = recordingOwnerClient('interactive', log);
  const maintenance = recordingOwnerClient('maintenance', log);
  const saved = {
    interactive: pdbOwner._getCtmDbWorkerClient,
    maintenance: pdbOwner._getCtmDbMaintenanceWorkerClient,
  };
  pdbOwner._getCtmDbWorkerClient = () => interactive;
  pdbOwner._getCtmDbMaintenanceWorkerClient = () => maintenance;
  t.after(() => {
    pdbOwner._getCtmDbWorkerClient = saved.interactive;
    pdbOwner._getCtmDbMaintenanceWorkerClient = saved.maintenance;
  });

  await runCtm._runCtmDbWorkerOp('quickCheckDomainFile', { domain: 'core' }, { timeoutMs: 1_000, priority: 'low', bestEffort: true, worker: 'maintenance' });

  assert.deepEqual(log.map((entry) => entry.label), ['maintenance'],
    'the probe op must be served by the maintenance client and by nothing else');
  assert.equal(log[0].op, 'quickCheckDomainFile');
  assert.equal(log.some((entry) => entry.label === 'interactive'), false,
    'the base interactive owner must receive zero requests for the integrity probe');
});

// Fail-safe half: even if the declaration lookup throws (leaving `declaration` null), the caller's
// own `worker:'maintenance'` option must still route it off the interactive owner.
test('quickCheckDomainFile routes off the interactive owner even without a declaration', async (t) => {
  const log = [];
  const saved = {
    interactive: pdbOwner._getCtmDbWorkerClient,
    maintenance: pdbOwner._getCtmDbMaintenanceWorkerClient,
    lookup: S.getDbOwnerDispatchDeclaration,
  };
  pdbOwner._getCtmDbWorkerClient = () => recordingOwnerClient('interactive', log);
  pdbOwner._getCtmDbMaintenanceWorkerClient = () => recordingOwnerClient('maintenance', log);
  S.getDbOwnerDispatchDeclaration = () => { throw new Error('declaration lookup unavailable'); };
  t.after(() => {
    pdbOwner._getCtmDbWorkerClient = saved.interactive;
    pdbOwner._getCtmDbMaintenanceWorkerClient = saved.maintenance;
    S.getDbOwnerDispatchDeclaration = saved.lookup;
  });

  await runCtm._runCtmDbWorkerOp('quickCheckDomainFile', { domain: 'telemetry' }, { timeoutMs: 1_000, priority: 'low', worker: 'maintenance' });

  assert.deepEqual(log.map((entry) => entry.label), ['maintenance']);
});

test('the boot probe is wired to the off-owner runner, never an owner dispatcher', () => {
  const boot = require('./helpers/source-slice').readLogicalSource(path.join(__dirname, '..', 'server', 'parts', '60-run-boot.js'));
  assert.match(boot,
    /runMaintenanceOp: require\('\.\.\/\.\.\/lib\/db-integrity-probe'\)\.createQuickCheckOffOwnerRunner\(/,
    'the probe must run its quick_check off the db-owner (worker_thread), not through an owner client');
  assert.doesNotMatch(boot, /runMaintenanceOp: runCtm\._runCtmDbWorkerOp/,
    'the owner dispatcher must not be the probe\'s runMaintenanceOp any more');
  assert.match(boot, /dispatchOwnerOp: runCtm\._runCtmDbWorkerOp/,
    'the long-reader publish still goes through the generic owner dispatcher');
});

test('the off-owner runner quick_checks a real file and dispatches through NO owner client', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gapb-probe-'));
  const base = path.join(dir, 'task-manager.db');
  const corePath = dbIntegrityProbe.domainFilePath('core', base);
  const Database = require('better-sqlite3');
  const fixture = new Database(corePath);
  fixture.exec('CREATE TABLE t(a INTEGER); INSERT INTO t VALUES (1),(2);');
  fixture.close();

  const ownerOps = [];
  const log = [];
  const saved = {
    interactive: pdbOwner._getCtmDbWorkerClient,
    maintenance: pdbOwner._getCtmDbMaintenanceWorkerClient,
  };
  pdbOwner._getCtmDbWorkerClient = () => recordingOwnerClient('interactive', log);
  pdbOwner._getCtmDbMaintenanceWorkerClient = () => recordingOwnerClient('maintenance', log);
  t.after(() => {
    pdbOwner._getCtmDbWorkerClient = saved.interactive;
    pdbOwner._getCtmDbMaintenanceWorkerClient = saved.maintenance;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const runner = dbIntegrityProbe.createQuickCheckOffOwnerRunner({
    baseDbPath: base,
    isDomainFlipped: () => true,
  });
  const result = await runner('quickCheckDomainFile', { domain: 'core' }, { timeoutMs: 30_000 });

  assert.equal(result.ok, true, 'a healthy fixture must verdict ok');
  assert.equal(result.path, corePath);
  assert.deepEqual(result.lines, []);
  assert.equal(log.length, 0, 'neither owner client may see a request');
  assert.deepEqual(ownerOps, [], 'no owner op was dispatched');

  // The same seam, exercised as the probe calls it, with `dispatchOwnerOp` recorded: the only op an
  // owner dispatcher may ever see from the probe is the `setLongReaders` publish.
  const probe = require('../lib/db-integrity-probe');
  const dispatchedOps = [];
  const results = await probe.probeDomainFileIntegrity({
    runMaintenanceOp: runner,
    dispatchOwnerOp: (op) => { dispatchedOps.push(op); },
    appendRuntimeEvent: () => {},
    baseDbPath: base,
    isDomainFlipped: () => true,
    domains: ['core'],
    log: { log: () => {}, error: () => {}, warn: () => {} },
  });
  probe.stopSidecarWatch();

  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(log.length, 0, 'the probe still dispatched nothing through either owner client');
  assert.equal(dispatchedOps.includes('quickCheckDomainFile'), false,
    'the quick_check op must never reach the owner dispatcher');
  assert.deepEqual([...new Set(dispatchedOps)], ['setLongReaders'],
    'only the long-reader publish goes through the owner dispatcher');
});

test('the off-owner runner reports not_split / not_flipped without spawning a thread', async () => {
  class ExplosiveWorker {
    constructor() { throw new Error('the worker thread must not be spawned on a skip path'); }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gapb-skip-'));
  const base = path.join(dir, 'task-manager.db');
  const corePath = dbIntegrityProbe.domainFilePath('core', base);
  fs.writeFileSync(corePath, Buffer.from('not a database'));
  try {
    const absent = await dbIntegrityProbe.createQuickCheckOffOwnerRunner({ baseDbPath: base, isDomainFlipped: () => true, WorkerClass: ExplosiveWorker })(
      'quickCheckDomainFile', { domain: 'telemetry' }, {},
    );
    assert.equal(absent.skipped, 'not_split');
    assert.equal(absent.ok, true, 'an absent sibling is a skip, not a failure');

    const unflipped = await dbIntegrityProbe.createQuickCheckOffOwnerRunner({ baseDbPath: base, isDomainFlipped: () => false, WorkerClass: ExplosiveWorker })(
      'quickCheckDomainFile', { domain: 'core' }, {},
    );
    assert.equal(unflipped.skipped, 'not_flipped');
    assert.equal(unflipped.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  await assert.rejects(
    dbIntegrityProbe.createQuickCheckOffOwnerRunner({ baseDbPath: base })('runVacuum', {}),
    (error) => error.code === 'CTM_QUICK_CHECK_UNSUPPORTED_OP',
  );
});

test('a budget expiry terminates the worker thread and returns a timeout verdict', async () => {
  const { EventEmitter } = require('node:events');
  const calls = { spawns: 0, terminated: 0 };
  // A worker that never replies: only the budget can settle the promise.
  class WedgedWorker extends EventEmitter {
    constructor() { super(); calls.spawns += 1; }
    terminate() { calls.terminated += 1; return Promise.resolve(0); }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gapb-timeout-'));
  const filePath = path.join(dir, 'core.db');
  fs.writeFileSync(filePath, Buffer.from('x'));
  try {
    const started = Date.now();
    const result = await dbIntegrityProbe.runQuickCheckInWorker({
      filePath,
      timeoutMs: dbIntegrityProbe.QUICK_CHECK_MIN_TIMEOUT_MS,
      WorkerClass: WedgedWorker,
    });
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.classification, 'quick_check_timeout');
    assert.equal(calls.spawns, 1, 'exactly one thread was started');
    assert.equal(calls.terminated, 1, 'the wedged thread is terminated on the budget');
    assert.ok(Date.now() - started >= dbIntegrityProbe.QUICK_CHECK_MIN_TIMEOUT_MS - 50,
      'the verdict waited for the budget before terminating');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── the runBootRepairs slice bound ───────────────────────────────────────────────
// The slice chain already yields BETWEEN slices (BOOT_REPAIRS_SLICE_GAP_MS), but ONE repair family
// is a single synchronous helper call the caller-side bound cannot interrupt, so the only place an
// interactive op is safe from it is a different queue: the chain runs on the MAINTENANCE owner client
// (`_getBootRepairsWorkerClient`), never the interactive one.

const {
  _getBootRepairsWorkerClient,
  _assertBootRepairsOffInteractiveOwner,
  _runBootRepairSlices,
  BOOT_REPAIRS_SLICE_HOLD_BOUND_MS,
  BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS,
  BOOT_REPAIRS_SLICE_GAP_MS,
  BOOT_REPAIRS_SLICE_TIMEOUT_MS,
} = runCtm;

test('the named bound is ordered target <= hard cap <= caller backstop', () => {
  assert.equal(BOOT_REPAIRS_SLICE_HOLD_BOUND_MS, 250, 'the target per-slice owner hold is 250 ms');
  assert.equal(BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS, 1_000, 'the hard cap a slice is logged against is 1 s');
  assert.ok(BOOT_REPAIRS_SLICE_HOLD_BOUND_MS <= BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS);
  assert.ok(BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS <= BOOT_REPAIRS_SLICE_TIMEOUT_MS,
    'the hard cap must not exceed the caller-side backstop that abandons a wedged slice');
});

test('the chain dispatches on the maintenance owner client, never the interactive one', async (t) => {
  const seen = [];
  const maintenance = { role: 'maintenance', request: (op) => { seen.push(`maintenance:${op}`); return Promise.resolve({ ok: true }); } };
  const saved = {
    interactive: pdbOwner._getCtmDbWorkerClient,
    maintenance: pdbOwner._getCtmDbMaintenanceWorkerClient,
  };
  pdbOwner._getCtmDbMaintenanceWorkerClient = () => maintenance;
  pdbOwner._getCtmDbWorkerClient = () => { throw new Error('boot repairs must not ask for the interactive client'); };
  t.after(() => {
    pdbOwner._getCtmDbWorkerClient = saved.interactive;
    pdbOwner._getCtmDbMaintenanceWorkerClient = saved.maintenance;
  });

  const worker = _getBootRepairsWorkerClient();
  assert.ok(worker, 'a maintenance client is available');
  assert.equal(worker.role, 'maintenance');
  await worker.request('runBootRepairs', {}, { timeoutMs: 1_000, priority: 'low' });

  assert.deepEqual(seen, ['maintenance:runBootRepairs'],
    'the chain handle delegates to the maintenance client only');
});

test('the chain refuses a client that positively declares the interactive role', async () => {
  await assert.rejects(
    _runBootRepairSlices({ role: 'interactive', request: () => Promise.resolve({ done: true }) }),
    (error) => error.code === 'CTM_BOOT_REPAIRS_INTERACTIVE_OWNER',
  );

  // A bare test double (no `role`) is not a client that declares the interactive lane — allowed.
  await assert.doesNotReject(_runBootRepairSlices(
    { request: () => Promise.resolve({ done: true, cursor: { family: 4 }, units: 4, result: {} }) },
    { applyResult: async () => {} },
  ));

  assert.doesNotThrow(() => _assertBootRepairsOffInteractiveOwner({ role: 'maintenance' }));
  assert.doesNotThrow(() => _assertBootRepairsOffInteractiveOwner(undefined));
  assert.throws(() => _assertBootRepairsOffInteractiveOwner({ role: 'interactive' }),
    /must not run on the interactive db-owner client/);
});

/*
 * A serial owner queue with a virtual clock: jobs run one at a time, each advancing the clock by the
 * wall time it holds the owner. No real timers and no wall-clock assertions — the interleaving is the
 * whole point, so it is modelled rather than measured.
 */
function makeSerialOwnerQueue({ clock, events }) {
  const queue = [];
  let busy = false;
  function pump() {
    if (busy) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    setImmediate(() => {
      job.run();
      busy = false;
      pump();
    });
  }
  return {
    enqueue(op, holdMs, result) {
      return new Promise((resolve) => {
        queue.push({
          run: () => {
            const start = clock.value;
            clock.value += holdMs;
            events.push({ op, start, end: clock.value });
            resolve(result);
          },
        });
        pump();
      });
    },
    pending: () => queue.length,
  };
}

test('a slice yields within the bound, so an urgent op queued behind it starts within bound + gap', async () => {
  const clock = { value: 0 };
  const events = [];
  const queue = makeSerialOwnerQueue({ clock, events });
  let sliceCount = 0;

  const worker = {
    role: 'maintenance',
    request(op) {
      if (op !== 'runBootRepairs') return queue.enqueue(op, 0, { ok: true });
      sliceCount += 1;
      return queue.enqueue(op, BOOT_REPAIRS_SLICE_HOLD_BOUND_MS, {
        done: sliceCount >= 2,
        cursor: { family: sliceCount },
        units: 1,
        result: {},
      });
    },
  };

  // _runBootRepairSlices runs synchronously up to its first `await`, so by the time it returns its
  // promise the first slice is already in the owner queue; the urgent op then queues behind it.
  const chain = _runBootRepairSlices(worker, {
    now: () => clock.value,
    sleep: (ms) => { clock.value += ms; return Promise.resolve(); },
    applyResult: async () => {},
    maxSlices: 4,
  });
  const urgent = worker.request('urgentWrite', {}, { priority: 'urgent' });

  await Promise.all([chain, urgent]);

  const slices = events.filter((entry) => entry.op === 'runBootRepairs');
  const urgentEvent = events.find((entry) => entry.op === 'urgentWrite');
  assert.equal(slices.length, 2, 'the chain dispatched two slices');
  assert.ok(urgentEvent, 'the urgent op was served');

  for (const slice of slices) {
    assert.equal(slice.end - slice.start, BOOT_REPAIRS_SLICE_HOLD_BOUND_MS,
      `slice held the owner ${slice.end - slice.start} ms — must be within the ${BOOT_REPAIRS_SLICE_HOLD_BOUND_MS} ms bound`);
    assert.ok(slice.end - slice.start <= BOOT_REPAIRS_SLICE_HOLD_HARD_CAP_MS);
  }
  // No two slices overlap: the chain awaits each slice's result before dispatching the next.
  assert.ok(slices[1].start >= slices[0].end, 'the second slice starts only after the first released the owner');

  const GAP = BOOT_REPAIRS_SLICE_GAP_MS;
  assert.equal(slices[1].start - slices[0].end, GAP, 'the chain yields for the gap between slices');
  assert.ok(urgentEvent.start >= slices[0].end,
    'the urgent op genuinely queued behind the first slice');
  assert.ok(urgentEvent.start <= slices[0].end + GAP,
    `the urgent op started ${urgentEvent.start - slices[0].end} ms after the slice — must be within bound + gap`);
  assert.equal(urgentEvent.start, slices[1].start,
    'the urgent op took the owner in the gap, BEFORE the next slice');
});

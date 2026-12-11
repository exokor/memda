'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTerminalDraftOwnerResolver } = require('../lib/terminal-draft-owner');
const { runLegacyDraftRequestCancellation, createDraftRequestCancellationOwner } = require('../lib/terminal-draft-request-cancellations');
const { createMediaStore } = require('../lib/media-store');
const { _setImgDraftLogForTests } = require('../lib/media-draft-owner');
const { waitFor } = require('../../../tools/wait-for');
const { PNG } = require('./helpers/media-store-fixture');

function projection(ownerInstanceId, currentInstanceId = 'local-instance') {
  return { ownerInstanceId, currentInstanceId, readonly: ownerInstanceId !== currentInstanceId };
}

test('legacy cancellation waits for the real stale-owner refresh before dispatching exact mutation arguments', async () => {
  let releaseProjection;
  const heldProjection = new Promise(resolve => { releaseProjection = resolve; });
  let enteredRefresh;
  const refreshEntered = new Promise(resolve => { enteredRefresh = resolve; });
  const assertOwner = createTerminalDraftOwnerResolver({
    mode: 'projection', currentInstanceId: () => 'local-instance',
    getCachedProjection: () => ({ fresh: false, value: projection('remote-stale') }),
    refreshProjection: sessionId => {
      assert.equal(sessionId, 'legacy-session');
      enteredRefresh();
      return heldProjection;
    },
  });
  const calls = [];
  const expectedResult = { attachmentId: 'owned-draft', state: 'ready' };
  let ownerOutcome;
  const operation = runLegacyDraftRequestCancellation('legacy-session', 'cancel-request', {
    assertOwnerAsync: sessionId => {
      const resolution = assertOwner(sessionId);
      ownerOutcome = Promise.allSettled([resolution]);
      return resolution;
    },
    runLegacyDbAction: (action, args) => { calls.push({ action, args }); return expectedResult; },
  });
  const operationOutcome = Promise.allSettled([operation]);
  try {
    await refreshEntered;
    assert.deepEqual(calls, [], 'a held ownership refresh cannot admit cancellation');
  } finally {
    releaseProjection(projection('local-instance'));
    await ownerOutcome;
    await operationOutcome;
  }
  const [owned] = await ownerOutcome;
  assert.equal(owned.status, 'fulfilled');
  assert.equal(owned.value, 'local-instance');
  const [result] = await operationOutcome;
  assert.equal(result.status, 'fulfilled');
  assert.equal(result.value, expectedResult);
  assert.deepEqual(calls, [{ action: 'cancelTerminalDraftRequest', args: ['legacy-session', 'cancel-request'] }]);
});

test('legacy cancellation never dispatches when the real resolver rejects a remote owner', async () => {
  const assertOwner = createTerminalDraftOwnerResolver({
    mode: 'projection', currentInstanceId: () => 'local-instance',
    getCachedProjection: () => ({ fresh: true, value: projection('remote-instance') }),
  });
  const calls = [];
  let ownerOutcome;
  const operation = runLegacyDraftRequestCancellation('remote-session', 'request-X', {
    assertOwnerAsync: sessionId => {
      const resolution = assertOwner(sessionId);
      ownerOutcome = Promise.allSettled([resolution]);
      return resolution;
    },
    runLegacyDbAction: (...args) => { calls.push(args); return null; },
  });
  const [result] = await Promise.allSettled([operation]);
  const [owned] = await ownerOutcome;
  assert.equal(owned.status, 'rejected');
  assert.equal(owned.reason.code, 'CTM_SESSION_OWNER_MISMATCH');
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason, owned.reason);
  assert.equal(result.reason.status, 409);
  assert.deepEqual(calls, []);
});

test('terminal draft owner resolver uses a fresh local projection without refreshing', async () => {
  let refreshes = 0;
  const assertOwner = createTerminalDraftOwnerResolver({
    currentInstanceId: () => 'local-instance',
    getCachedProjection: () => ({ fresh: true, value: projection('local-instance') }),
    refreshProjection: async () => { refreshes += 1; },
  });
  assert.equal(await assertOwner('session-1'), 'local-instance');
  assert.equal(refreshes, 0);
});

test('terminal draft owner resolver rejects a fresh remote-owner projection', async () => {
  const assertOwner = createTerminalDraftOwnerResolver({
    currentInstanceId: () => 'local-instance',
    getCachedProjection: () => ({ fresh: true, value: projection('remote-instance') }),
  });
  await assert.rejects(assertOwner('session-1'), error =>
    error?.code === 'CTM_SESSION_OWNER_MISMATCH' && error?.status === 409);
});

test('terminal draft owner resolver refreshes a stale projection before deciding', async () => {
  const assertOwner = createTerminalDraftOwnerResolver({
    currentInstanceId: () => 'local-instance',
    getCachedProjection: () => ({ fresh: false, value: projection('remote-stale') }),
    refreshProjection: async () => projection('local-instance'),
  });
  assert.equal(await assertOwner('session-1'), 'local-instance');
});

test('terminal draft owner resolver fails open only for a writable live local session', async () => {
  const base = {
    currentInstanceId: () => 'local-instance',
    getCachedProjection: () => ({ fresh: false, value: null }),
    refreshProjection: async () => { throw Object.assign(new Error('read pool timeout'), { code: 'ETIMEDOUT' }); },
  };
  const local = createTerminalDraftOwnerResolver({ ...base, getLiveSession: () => ({ id: 'session-1' }) });
  assert.equal(await local('session-1'), 'local-instance');

  const mirror = createTerminalDraftOwnerResolver({
    ...base,
    getLiveSession: () => ({ id: 'session-1', readOnlyMirror: true }),
  });
  await assert.rejects(mirror('session-1'), error =>
    error?.code === 'CTM_OWNERSHIP_UNAVAILABLE' && error?.status === 503 && error?.causeCode === 'ETIMEDOUT');

  const missing = createTerminalDraftOwnerResolver({ ...base, getLiveSession: () => null });
  await assert.rejects(missing('session-1'), error =>
    error?.code === 'CTM_OWNERSHIP_UNAVAILABLE' && error?.status === 503);
});

test('terminal draft owner resolver sync kill switch calls the legacy assertion', async () => {
  let syncCalls = 0;
  const assertOwner = createTerminalDraftOwnerResolver({
    mode: 'sync',
    assertOwnerSync: sessionId => { syncCalls += 1; return `sync:${sessionId}`; },
  });
  assert.equal(await assertOwner('session-1'), 'sync:session-1');
  assert.equal(syncCalls, 1);
});


test('delivery begin joins a projection that committed before append returned without registering a lost waiter', async () => {
  const { createDraftDeliveryBegin } = require('../lib/media-draft-delivery-begin');
  const current = { attachmentId: 'draft', sessionId: 'session', revision: 1, stateVersion: 1, state: 'ready' };
  const events = [];
  let committedVersion = 0;
  const begin = createDraftDeliveryBegin({
    assertOpen() {}, assertDraftOwner() {}, assertNotRetiring() {}, assertNotPurged() {},
    draftIdentity: value => value, requireDraft: () => current, publicDraft: value => value,
    draftError: (code, message) => Object.assign(new Error(message), { code }),
    stampDraftMutation: (prior, next) => ({ ...next, stateVersion: prior.stateVersion + 1 }),
    journal: { async append(entry) {
      events.push('append');
      committedVersion = entry.draft.stateVersion;
      events.push('projection-committed');
      return { journalId: 'already-committed' };
    } },
    addProjectionWaiter() { assert.fail('the projection already settled before append returned'); },
    async awaitDraftProjection(item) {
      assert.equal(committedVersion, item.stateVersion);
      events.push('join-committed');
    },
    publishDraft() { events.push('publish'); }, schedule() { events.push('schedule'); },
  });
  const result = await begin({ sessionId: 'session', attachmentId: 'draft', attemptId: 'attempt', awaitProjection: true });
  assert.equal(result.state, 'delivery_pending');
  assert.deepEqual(events, ['append', 'projection-committed', 'publish', 'schedule', 'join-committed']);
});

// ===============================================================================================
// Remote-image upload over the LAN:
// A paste into a session owned by another LAN machine took ~18 s: the bytes moved in
// <150 ms, but the owner's create / freeze / image-refs answers waited on the owner's single serial
// DB-owner worker, which a long non-preemptible batch holds 0.4-5.4 s. Freeze was the worst -- it
// awaited its SQL projection, the client aborted at 5 s and repeated it.
//
// The cases below pin the owner-side half of the fix: the freeze route enqueues its projection
// `urgent` without awaiting it (api-prompts.js), and the draft owner honours a bare
// `projectionPriority: 'urgent'` (lib/media-draft-owner.js setDraftStateUnlocked) -- projection
// PRIORITY is decoupled from AWAITING the projection -- while purge and the cancellation lookup keep
// the behaviour they must keep, and every create/state op emits exactly ONE `[img-draft]` line.
//
// Placement: these are in-process (a stubbed `projectEntry`, no real DB) so they belong in `tests/`.
// This lease could not create a new test file, and tests-integration/media-store.test.js is
// size-frozen (lint/file-size-freeze.json) with 5 lines of headroom while tests-integration is at its
// file-count ceiling (1009/1009), so these cases live here in the owned unit-tier file.
// ===============================================================================================

const DRAFT_SESSION = 'session-freeze';
const PROJECT_ROOT = path.join(__dirname, '..');

async function withDraftStore(projectEntry, fn, extraOptions = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-draft-freeze-'));
  const store = await createMediaStore({
    dataDir,
    projectEntry,
    assertDraftOwner: () => 'local-test',
    scheduleReconcile: callback => setImmediate(callback),
    ...extraOptions,
  });
  try {
    return await fn(store, dataDir);
  } finally {
    try { await store.close(); } catch { /* expected: a closed store is not a test failure */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function createReadyDraft(store, requestId, sessionId = DRAFT_SESSION) {
  const created = await store.createDraft({
    sessionId, provider: 'claude', requestId, filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
  });
  await store.flush();
  return created;
}

// A bounded settle probe: `{ state: 'settled' | 'rejected' | 'pending' }` within `ms`. A pending
// outcome is how a "must not wait" assertion fails FAST instead of hanging the file.
async function settleWithin(promise, ms) {
  let timer;
  const pending = new Promise(resolve => { timer = setTimeout(() => resolve({ state: 'pending' }), ms); });
  try {
    return await Promise.race([
      promise.then(value => ({ state: 'settled', value }), error => ({ state: 'rejected', error })),
      pending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('a freeze enqueued urgent returns while the projector is blocked, and stays readable in memory', async () => {
  const freezeGate = Promise.withResolvers();
  let freezeStarted = false;
  let freezeCommitted = false;
  const projected = [];
  await withDraftStore(async entry => {
    projected.push(entry);
    if (entry.kind === 'terminal-draft-state' && entry.draft?.state === 'frozen') {
      freezeStarted = true;
      await freezeGate.promise;
      freezeCommitted = true;
    }
    return {};
  }, async store => {
    const created = await createReadyDraft(store, 'freeze-urgent');

    const freeze = store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: created.revision,
      state: 'frozen', submittedInputId: 'input-1',
      // Exactly the payload the freeze route now sends (api-prompts.js): urgent lane, no await.
      projectionPriority: 'urgent',
    });
    // The assertion is a CAUSAL ORDER, never a wall-clock budget: wait for the projector to RECEIVE the
    // frozen entry first, and only then judge the freeze -- while the projector is held on the gate
    // the freeze must already be done. A mere "it settled" before the projector ran would prove
    // nothing. `settleWithin` is a hang guard (~1000x the observed ~0 ms), not a 250 ms budget: a
    // duration bound is exactly what a loaded host falsifies (this file's rule), and the owner
    // itself prints the real elapsed time on its `[img-draft] state ... projectionWaitMs=0 totalMs=N`
    // line.
    await waitFor(() => freezeStarted, { label: 'freeze projection dispatched to the owner' });
    assert.equal(freezeCommitted, false, 'the projector is still held on the gate');
    const outcome = await settleWithin(freeze, 2_000);
    assert.equal(outcome.state, 'settled', 'the freeze must not wait on the blocked projection');
    assert.equal(outcome.value.state, 'frozen');
    assert.equal(freezeCommitted, false, 'the freeze settled while the projector was still blocked');

    // image-refs is the only consumer of the frozen state and validates against THIS store,
    // which the append published BEFORE the projection ran -- so it reads `frozen` while the DB
    // owner's projector is still blocked on the gate.
    assert.equal((await store.listDrafts(DRAFT_SESSION))[0].state, 'frozen');
    assert.equal((await store.getDraftInternal(DRAFT_SESSION, created.attachmentId)).state, 'frozen');

    // Priority was decoupled from awaiting -- the dispatched entry kept the urgent lane.
    const dispatched = projected.findLast(entry => entry.draft?.state === 'frozen');
    assert.equal(dispatched.projectionPriority, 'urgent',
      'a bare projectionPriority must survive into the journal entry');

    // Unblocking commits the projection.
    assert.equal(freezeCommitted, false, 'the projection is still held at this point');
    freezeGate.resolve();
    await store.flush();
    assert.equal(freezeCommitted, true, 'the projection commits once the projector is released');
  });
});

test('the freeze route enqueues the projection urgent without awaiting it', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'api-prompts.js'), 'utf8');
  const start = source.indexOf("&& route.action === 'freeze') {");
  assert.ok(start >= 0, 'the freeze route must exist in api-prompts.js');
  const end = source.indexOf("&& route.action === 'submit') {", start);
  assert.ok(end > start, 'the freeze branch must end before the submit branch');
  const handler = source.slice(start, end);
  assert.match(handler, /projectionPriority:\s*'urgent'/, 'freeze must enqueue its projection urgent');
  assert.equal(/awaitProjection/.test(handler), false,
    'freeze must NOT await the projection (image-refs reads the in-memory store)');
});

test('purge still awaits its journal projection', async () => {
  const purgeGate = Promise.withResolvers();
  let purgeStarted = false;
  await withDraftStore(async entry => {
    if (entry.kind === 'terminal-draft-purge') {
      purgeStarted = true;
      await purgeGate.promise;
      return { deleted: true };
    }
    return {};
  }, async store => {
    const created = await createReadyDraft(store, 'purge-await');
    const orphaned = await store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: created.revision,
      state: 'orphaned', awaitProjection: true,
    });

    const purge = store.purgeDraft({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: orphaned.revision,
    });
    // Causal barrier first (the projector holds the purge), then the "still waiting" verdict: once
    // the purge entry has been dispatched and its projector is parked on the gate, the purge promise
    // provably cannot settle -- so the window below is a settle-check, not a time budget.
    await waitFor(() => purgeStarted, { label: 'purge projection dispatched to the owner' });
    const blocked = await settleWithin(purge, 250);
    assert.equal(blocked.state, 'pending', 'purge must keep waiting for its projection');

    purgeGate.resolve();
    const outcome = await settleWithin(purge, 5_000);
    assert.equal(outcome.state, 'settled', 'purge resolves once its projection commits');
    assert.deepEqual(outcome.value, { deleted: true });
    assert.equal((await store.listDrafts(DRAFT_SESSION)).length, 0);
  });
});

test('exactly one [img-draft] line per create/state op, including failures, and a throwing logger never fails the op', async t => {
  const lines = [];
  t.after(() => _setImgDraftLogForTests(null));
  _setImgDraftLogForTests(line => { lines.push(line); });

  await withDraftStore(async () => ({}), async store => {
    const created = await createReadyDraft(store, 'log-create');
    assert.equal(lines.filter(line => line.startsWith('[img-draft] create')).length, 1,
      'exactly one create line');

    lines.length = 0;
    const frozen = await store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: created.revision,
      state: 'frozen', submittedInputId: 'input-1', projectionPriority: 'urgent',
    });
    assert.equal(lines.length, 1, 'exactly one line for a successful state op');
    assert.match(lines[0], /^\[img-draft\] state session=session- op=frozen journalMs=\d+ projectionWaitMs=0 totalMs=\d+$/);

    // A no-op keeps the version and appends nothing, but is still exactly one state op.
    lines.length = 0;
    await store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: frozen.revision,
      state: 'frozen', submittedInputId: 'input-1',
    });
    assert.equal(lines.length, 1, 'exactly one line for a no-op state op');

    // A REJECTED state op is measured too.
    lines.length = 0;
    await assert.rejects(store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: frozen.revision,
      state: 'not-a-state',
    }), TypeError);
    assert.equal(lines.length, 1, 'exactly one line for a rejected state op');
    assert.match(lines[0], /op=invalid /, 'an unknown state is reported as invalid, never echoed raw');

    lines.length = 0;
    await assert.rejects(store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: 9_999,
      state: 'attached',
    }), error => error?.code === 'CTM_DRAFT_REVISION_CONFLICT');
    assert.equal(lines.length, 1, 'exactly one line for a revision conflict');
    assert.match(lines[0], /op=attached /);

    // A THROWING logger must never fail the op it describes.
    _setImgDraftLogForTests(() => { throw new Error('logger exploded'); });
    const afterThrow = await store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: frozen.revision,
      state: 'attached',
    });
    assert.equal(afterThrow.state, 'attached', 'a throwing logger does not fail a successful op');
    await assert.rejects(store.setDraftState({
      sessionId: DRAFT_SESSION, attachmentId: created.attachmentId, expectedRevision: 9_999, state: 'attached',
    }), error => error?.code === 'CTM_DRAFT_REVISION_CONFLICT',
    'a throwing logger must not mask the op\'s own error');
    _setImgDraftLogForTests(line => { lines.push(line); });
  });
});

test('a durable cancellation rejects the create, and a failing cancellation lookup rejects instead of reading as "not cancelled"', async () => {
  const lookups = [];
  await withDraftStore(async () => ({}), async store => {
    await assert.rejects(store.createDraft({
      sessionId: DRAFT_SESSION, provider: 'claude', requestId: 'cancelled-request',
      filename: 'cancelled.png', mimeType: 'image/png', buffer: PNG,
    }), error => error?.code === 'CTM_DRAFT_REQUEST_CANCELLED');
    assert.deepEqual(lookups, [[DRAFT_SESSION, 'cancelled-request']], 'the durable lookup was consulted');
  }, {
    lookupCancelledDraftRequest: async (sessionId, requestId) => {
      lookups.push([sessionId, requestId]);
      return true;
    },
  });

  const failure = new Error('read pool unavailable');
  await withDraftStore(async () => ({}), async store => {
    await assert.rejects(store.createDraft({
      sessionId: DRAFT_SESSION, provider: 'claude', requestId: 'erroring-request',
      filename: 'erroring.png', mimeType: 'image/png', buffer: PNG,
    }), error => error === failure,
    'a lookup failure must reject the create, never read as not-cancelled');
  }, {
    lookupCancelledDraftRequest: async () => { throw failure; },
  });
});

test('the cancellation owner consults the in-memory pending set before the durable lookup', async () => {
  const calls = [];
  const owner = createDraftRequestCancellationOwner({
    journal: {
      pendingEntries: () => [{ kind: 'terminal-draft-request-cancel', sessionId: 'session', clientRequestId: 'pending-request' }],
      append: async () => ({ journalId: 'cancel-1' }),
    },
    lookupCancelledDraftRequest: async (sessionId, requestId) => { calls.push([sessionId, requestId]); return false; },
    assertDraftOwner: async () => 'owner',
    assertOpen() {},
    schedule() {},
  });
  assert.equal(await owner.isCancelled('session', 'pending-request'), true);
  assert.deepEqual(calls, [], 'the in-memory pending set answers without touching the lookup');

  // A key that is NOT in the pending set does reach the durable lookup (the read is the fallback).
  assert.equal(await owner.isCancelled('session', 'other-request'), false);
  assert.deepEqual(calls, [['session', 'other-request']]);
});

test('a rejecting cancellation lookup propagates out of isCancelled', async () => {
  const failure = new Error('lookup exploded');
  const owner = createDraftRequestCancellationOwner({
    journal: { pendingEntries: () => [], append: async () => ({}) },
    lookupCancelledDraftRequest: async () => { throw failure; },
    assertDraftOwner: async () => 'owner',
    assertOpen() {},
    schedule() {},
  });
  await assert.rejects(owner.isCancelled('session', 'request'), error => error === failure);
  await assert.rejects(owner.cancel({ sessionId: 'session', requestId: 'request' }), error => error === failure);
});

test('a non-boolean cancellation lookup result is a contract violation, not "not cancelled"', async () => {
  const owner = createDraftRequestCancellationOwner({
    journal: { pendingEntries: () => [], append: async () => ({}) },
    lookupCancelledDraftRequest: async () => 'yes',
    assertDraftOwner: async () => 'owner',
    assertOpen() {},
    schedule() {},
  });
  await assert.rejects(owner.isCancelled('session', 'request'), TypeError);
});

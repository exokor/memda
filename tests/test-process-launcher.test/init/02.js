'use strict';
const S = require('../state');
const pfakeTimers = require('../parts/01-fake-timers');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const CLEANUP_FAULT_TEXT = 'synthetic cleanup refusal sentinel';
const FAULT_PORT_BLOCK_START = 45000;
const FAULT_PORT_BLOCK_SIZE = 64;



test('sampleProcessGroupTree: one ps call, rows filtered to the pgid, commands truncated, capped at 40, failure yields []', async () => {
  const { sampleProcessGroupTree } = require('../../../tools/test-process-launcher');
  const psWith = (output, error = null) => {
    const calls = [];
    const impl = (file, args, options, callback) => { calls.push([file, args]); setImmediate(() => callback(error, output)); return { on: () => {} }; };
    return { impl, calls };
  };
  const long = 'x'.repeat(500);
  const lines = [
    '  100     1   100 Ss   1-02:03:04 node --test a.test.js',
    `  101   100   100 S    00:42 git status ${long}`,
    '  200     1   200 S    10:00 other',
  ];
  const a = psWith(lines.join('\n'));
  const rows = await sampleProcessGroupTree(100, { execFile: a.impl });
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0][0], 'ps');
  assert.deepEqual(rows.map((row) => row.pid), [100, 101]);
  assert.deepEqual(rows[0], { pid: 100, ppid: 1, stat: 'Ss', etimeSec: 93784, command: 'node --test a.test.js' });
  assert.equal(rows[1].etimeSec, 42);
  assert.equal(rows[1].command.length, 200);

  const many = Array.from({ length: 60 }, (_, i) => `${300 + i} 1 100 S 00:01 cmd${i}`).join('\n');
  assert.equal((await sampleProcessGroupTree(100, { execFile: psWith(many).impl })).length, 40);

  assert.deepEqual(await sampleProcessGroupTree(100, { execFile: psWith('', new Error('ps failed')).impl }), []);
  assert.deepEqual(await sampleProcessGroupTree(100, { execFile: () => { throw new Error('spawn'); } }), []);
  assert.deepEqual(await sampleProcessGroupTree(NaN, { execFile: a.impl }), []);
});

test('starved-rerun wait with the real _sleep keeps the process alive until it settles (no unref drain)', (t) => {
  const { spawnSync } = require('node:child_process');
  const script = `
    const { TestProcessLauncher } = require(${JSON.stringify(path.resolve(S.__dirname, '../tools/test-process-launcher'))});
    const l = new TestProcessLauncher({ starvedRerunWaitMs: 300, starvedRerunPollMs: 20, sampleIdleCoresImpl: async () => 0 });
    l._waitForStarvedRerun({ cpuSecondsAtKill: 1, budgetMs: 1000 }, 'x.test.js').then(() => console.log('SETTLED'));
  `;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /proceeding \(wait bound expired\)/);
  assert.match(r.stdout, /SETTLED/);
});

test('progress reporter: a stop file is honored by the poll when fs.watch never fires', async (t) => {
  const { stopFile, exited, watching } = pfakeTimers.runProgressReporter(t, { mode: 'noop', intervalMs: 50 });
  await watching();
  fs.writeFileSync(stopFile, '');
  const result = await exited;
  assert.equal(result.code, 0);
  assert.match(result.stderr, /closes=1/);
});

test('progress reporter: a real fs.watch plus the poll stops it on a stop file', async (t) => {
  const { stopFile, exited, watching } = pfakeTimers.runProgressReporter(t, { mode: 'real', intervalMs: 2000 });
  await watching();
  fs.writeFileSync(stopFile, '');
  const result = await exited;
  assert.equal(result.code, 0);
});

test('progress reporter: finish runs once when the watcher and the poll both fire', async (t) => {
  const { stopFile, exited } = pfakeTimers.runProgressReporter(t, { mode: 'both', intervalMs: 20 });
  fs.writeFileSync(stopFile, '');
  const result = await exited;
  assert.equal(result.code, 0);
  assert.match(result.stderr, /closes=1/);
});

// ---------------------------------------------------------------------------
// Startup ownership: a configured process cancellation that
// lands while the shared detached helper is still starting up -- inside the
// spawn call, inside registry marking, or inside the initial birth lookup --
// must be retained and applied exactly once to the owned child. Every seam
// below is a fake EventEmitter child, the existing fake timer object and an
// injected identity/kill function: no real signal is sent and no real PID is
// probed, so a red result is a source-ordering fact, not timing.
// ---------------------------------------------------------------------------
S.STARTUP_OWNERSHIP_STAGES = ['register', 'spawnImpl', 'markSpawned', 'startOf'];

for (const stage of S.STARTUP_OWNERSHIP_STAGES) {
  test(`startup ownership: a configured signal during ${stage} is retained and forwarded to the owned child once`, async () => {
    const sigtermBefore = S.getEventListeners(process, 'SIGTERM').length;
    const sigintBefore = S.getEventListeners(process, 'SIGINT').length;
    const harness = pfakeTimers.startupOwnershipHarness(stage);
 // A later configured cancellation must neither replace nor repeat the one
 // already retained for the startup window.
    process.emit('SIGINT');
 // The fake child always closes, so the promise drains on the old source too
 // instead of leaving a pending fake behind.
    harness.child.emit('exit', null, 'SIGTERM');
    harness.child.emit('close', null, 'SIGTERM');
    harness.timers.run(2);
    harness.timers.run(3);
    const result = await harness.pending;
    assert.equal(harness.handled(), true, `the helper owns SIGTERM for the whole ${stage} callout`);
    assert.deepEqual(harness.owned, ['SIGTERM'], `exactly one owned initial SIGTERM during ${stage}; the later cancellation is coalesced`);
    assert.equal(result.signal, 'SIGTERM');
    assert.equal(result.lifecycle, 'closed');
    assert.equal(harness.timers.active().length, 0, 'the owned close clears every armed timer');
    assert.equal(S.getEventListeners(process, 'SIGTERM').length, sigtermBefore, 'the owned SIGTERM handler is removed on close');
    assert.equal(S.getEventListeners(process, 'SIGINT').length, sigintBefore, 'every configured handler is removed on close');
  });
}

test('startup ownership: register and spawn failures release the prepared owner and keep the original error', async () => {
  for (const mode of ['register', 'spawn']) {
    const sigtermBefore = S.getEventListeners(process, 'SIGTERM').length;
    const calls = [];
    const failure = new Error(`${mode} failed`);
    let spawnCalls = 0;
    const result = await S.spawnDetachedWithSignalForwarding('fake', [], {
      spawnImpl: () => { spawnCalls += 1; if (mode === 'spawn') throw failure; return new S.EventEmitter(); },
      registry: {
        register: () => { calls.push('register'); if (mode === 'register') throw failure; },
        markSpawned: () => calls.push('markSpawned'),
        recordExit: () => calls.push('recordExit'),
        finish: (_id, fact) => calls.push(['finish', fact]),
      },
      registryEntry: { id: `throw-${mode}` },
      startOf: () => 'birth',
      killProbe: () => { throw new Error('gone'); },
      killTree: (_child, signal) => { calls.push(`kill:${signal}`); return true; },
    });
    assert.equal(result.error, failure, `${mode}: the original error is preserved`);
    assert.equal(result.code, null, `${mode}: a failed start reports no exit code`);
    assert.equal(result.signal, null, `${mode}: a failed start reports no signal`);
    assert.equal(spawnCalls, mode === 'spawn' ? 1 : 0, `${mode}: the spawn call is attempted once, and never after a failed registration`);
    assert.deepEqual(calls.filter((row) => typeof row === 'string'), ['register'], `${mode}: no lifecycle notification and no signal follows a failed start`);
    assert.deepEqual(calls.filter((row) => Array.isArray(row)), mode === 'spawn' ? [['finish', { code: null, signal: null, error: 'spawn failed' }]] : [],
      `${mode}: a spawn throw keeps its existing registry finish fact and a registration throw writes nothing`);
    assert.equal(S.getEventListeners(process, 'SIGTERM').length, sigtermBefore, `${mode}: the prepared process handler is released`);
  }
});

test('startup ownership: signals:[] installs no process handler and settles only on the native close', async () => {
  const sigtermBefore = S.getEventListeners(process, 'SIGTERM').length;
  const child = new S.EventEmitter(); child.pid = 6201;
  const timers = pfakeTimers.fakeTimers();
  const owned = [];
  const pending = S.spawnDetachedWithSignalForwarding('fake', [], {
    spawnImpl: () => child, signals: [], timers,
    startOf: () => 'birth',
    killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; },
    killTree: (_child, signal) => { owned.push(signal); return true; },
  });
  assert.equal(S.getEventListeners(process, 'SIGTERM').length, sigtermBefore, 'signals:[] installs no handler for a signal it was not configured with');
  child.emit('close', 0, null);
  const result = await pending;
  assert.equal(result.code, 0);
  assert.equal(result.lifecycle, 'closed');
  assert.deepEqual(owned, [], 'signals:[] never forwards a signal');
  assert.equal(timers.active().length, 0);
  assert.equal(S.getEventListeners(process, 'SIGTERM').length, sigtermBefore);
});

for (const stage of ['startOf', 'markSpawned']) {
  for (const throwingOnSpawn of [false, true]) {
    test(`startup ownership: an early exit/close inside ${stage}${throwingOnSpawn ? ' with a throwing onSpawn' : ''} settles once in registration order`, async () => {
      const registryEvents = [];
      const owned = [];
      const child = new S.EventEmitter(); child.pid = 6301;
      const timers = pfakeTimers.fakeTimers();
      let sawSpawn = false;
 // The first close carries a code the fallback close cannot produce, so a
 // retained startup close is distinguishable from a drained fake.
      const earlyClose = () => { child.emit('exit', 11, null); child.emit('close', 11, null); };
      const pending = S.spawnDetachedWithSignalForwarding('fake', [], {
        spawnImpl: () => child,
        registry: {
          register: () => registryEvents.push('register'),
          markSpawned: () => { registryEvents.push('markSpawned'); if (stage === 'markSpawned') earlyClose(); },
          recordExit: () => registryEvents.push('recordExit'),
          finish: (_id, fact) => registryEvents.push(fact && fact.reconciledAfterUnproven ? 'lateFinish' : 'finish'),
        },
        registryEntry: { id: `early-${stage}` },
        timers, cancelGraceMs: 2, closeGraceMs: 3,
        onSpawn: () => { sawSpawn = true; if (throwingOnSpawn) throw new Error('measurement failed'); },
        startOf: () => { if (stage === 'startOf') earlyClose(); return 'birth'; },
        killProbe: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; },
        killTree: (_child, signal) => { owned.push(signal); return true; },
      });
 // Fallback: the old source does not observe the startup close, so drain
 // the fake promise with a distinguishable second close instead of hanging.
      child.emit('close', 77, null);
      const result = await pending;
      assert.equal(result.code, 11, `${stage}: the first observed close fact wins over the fallback close`);
      assert.equal(result.lifecycle, 'closed');
      assert.equal(sawSpawn, true, 'the measurement callback still receives the owned child handle');
      assert.equal(result.onSpawnError, throwingOnSpawn ? 'measurement failed' : undefined, `${stage}: a throwing onSpawn is still reported alongside a synchronous close`);
      assert.deepEqual(registryEvents.slice(0, 4), ['register', 'markSpawned', 'recordExit', 'finish'],
        `${stage}: a native close inside setup is reported once, after the registry marked the spawn`);
      assert.deepEqual(registryEvents.slice(4), [], 'duplicate close cannot repeat a terminal registry notification');
      assert.deepEqual(owned, [], `${stage}: a closed child is never signalled`);
      assert.equal(timers.active().length, 0, `${stage}: a closed child arms no timer`);
    });
  }
}

test('startup ownership: a reentrant cancel/close from the activate replay cannot kill or re-publish a retained native close', () => {
  const reentrant = [];
  const h = pfakeTimers.preparedOwnerHarness({
    startOf: () => { h.child.emit('exit', 11, null); h.child.emit('close', 11, null); return 'birth'; },
    onExit: () => { reentrant.push('cancel'); h.owner.cancel('signal', 'SIGTERM'); reentrant.push('close'); h.owner.close(77, null); },
  });
  h.owner.attach(h.child);
  assert.equal(h.owner.activate(), true, 'a prepared, attached owner activates');
  assert.deepEqual(h.kills, [], 'an already-observed-closed child is never signalled by a reentrant cancel');
  assert.equal(h.timers.active().length, 0, 'no escalation timer survives an already-observed close');
  assert.deepEqual(h.closes.map((fact) => fact.code), [11], 'exactly one close publication, from the retained native close');
  assert.deepEqual(h.lateCloses, [], 'the reentrant duplicate close is ignored, not reconciled');
  assert.deepEqual(reentrant, ['cancel', 'close'], 'both reentrant calls were made from the replay');
  assert.equal(h.probes.length, 1, 'the identity probe runs once, for the attached child');
  assert.equal(h.child.listenerCount('exit'), 0, 'the owned exit listener is removed after the retained close');
  assert.equal(h.child.listenerCount('close'), 0, 'the owned close listener is removed after the retained close');
  assert.equal(S.getEventListeners(process, 'SIGTERM').length, h.sigtermBefore, 'the owner removed its process handlers');
});

// ---------------------------------------------------------------------------
// Failed scheduler admission retains its cleanup owner.
//
// `TestResourceScheduler._finalize()` can fail AFTER the broker grant and after
// the requested local-server ports are recorded, but BEFORE the lease reaches
// its caller -- so no fixture or child ever received these claims. The catch
// calls `brokerLease.release()` and discards its result: a `false` return is
// never retried, and a throw escapes the private async finalizer that `_drain()`
// never awaits (leaving the public acquire pending forever while the caller's
// reservation is still counted). These cases pin the approved repair: the
// ORIGINAL error always settles the public acquire, the local reservation stays
// retained while cleanup is unresolved, and one exact-lease retry reconciles it
// exactly once.
//
// The fault seam is an in-memory broker object: no port bind, socket, server,
// DB, child, signal or primary job is created by any scheduler case below.
// ---------------------------------------------------------------------------






test('a refused post-grant cleanup keeps the original rejection and the whole reservation', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const { outcome } = observer.acquire({
    id: 'as1-refused', resources: ['local-server', 'sqlite-writer:brain.db'], portCount: 1,
  });
  await observer.settled();

 // Cause before API: on unchanged source these fail because the `false` release
 // is discarded and the record is unwound anyway -- not merely because the
 // retry method does not exist yet.
  assert.equal(outcome.state, 'rejected', 'the public acquire must still settle');
  assert.equal(outcome.error, originalError, 'the ORIGINAL post-grant error must be the rejection value');
  assert.deepEqual(observer.escaped, [], 'no private rejection may escape the finalizer');
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 1, 'an unresolved failed admission keeps its active record');
  assert.deepEqual(snapshot.heldPorts, [FAULT_PORT_BLOCK_START], 'the already-recorded ports stay reserved');
  assert.deepEqual(snapshot.resourceCounts, { 'local-server': 1, 'sqlite-writer:brain.db': 1 });
  assert.equal(state.releaseCalls, 1, 'cleanup is attempted once for the failed admission');
  assert.equal(state.held, true, 'the synthetic broker still holds the unresolved claim');
  assert.equal(state.leases[0].held, true, 'that exact lease is the one still held');

 // Data-only pending summary while pending.
  assert.ok(Array.isArray(snapshot.failedAdmissions), 'snapshot() reports a pending failed admission');
  assert.equal(snapshot.failedAdmissions.length, 1);
  const pending = snapshot.failedAdmissions[0];
  assert.deepEqual(Object.keys(pending).sort(), ['attempts', 'lastOutcome', 'leaseId'], 'the pending summary is data-only');
  assert.equal(pending.leaseId, 'lease-1', 'the summary names the locally generated lease id');
  assert.equal(pending.attempts, 1, 'the original failed admission is attempt 1');
  assert.equal(pending.lastOutcome, 'refused');
  assert.equal(JSON.stringify(snapshot).includes(CLEANUP_FAULT_TEXT), false, 'no raw cleanup error text may reach the snapshot');
  assert.equal(JSON.stringify(snapshot).includes('synthetic'), false, 'no broker object may reach the snapshot');

  assert.equal(typeof scheduler.retryFailedAdmissions, 'function', 'a synchronous retryFailedAdmissions() must exist');
  const retried = scheduler.retryFailedAdmissions();
  assert.equal(retried.ok, false, 'a still-refused cleanup is not ok');
  assert.equal(retried.pending.length, 1);
  assert.equal(retried.pending[0].leaseId, 'lease-1');
  assert.equal(retried.pending[0].attempts, 2, 'one retry pass is one further attempt');
  assert.equal(retried.pending[0].lastOutcome, 'refused');
  assert.equal(state.releaseCalls, 2, 'one release attempt per entry per pass');
  assert.equal(JSON.stringify(retried).includes(CLEANUP_FAULT_TEXT), false);
});

test('a thrown post-grant cleanup never escapes the finalizer and never hangs the public acquire', async (t) => {
  const { broker, state, originalError, cleanupError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'throw' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const { outcome } = observer.acquire({ id: 'as1-threw', resources: ['local-server'], portCount: 1 });
  await observer.settled();

  assert.equal(outcome.state, 'rejected', 'a throwing cleanup must not leave the public acquire pending');
  assert.equal(outcome.error, originalError, 'the ORIGINAL error wins over the cleanup failure');
  assert.deepEqual(observer.escaped, [], 'the cleanup throw must not escape the private finalizer');
  assert.equal(cleanupError.message, CLEANUP_FAULT_TEXT);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 1, 'the reservation stays retained');
  assert.deepEqual(snapshot.heldPorts, [FAULT_PORT_BLOCK_START]);
  assert.deepEqual(snapshot.resourceCounts, { 'local-server': 1 });
  const pending = (snapshot.failedAdmissions || [])[0];
  assert.equal(pending?.leaseId, 'lease-1');
  assert.equal(pending?.lastOutcome, 'threw', 'a thrown cleanup is recorded as a thrown attempt');
});

test('restoring the same lease lets one retry reconcile it exactly once', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const { outcome } = observer.acquire({ id: 'as2-restore', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(outcome.error, originalError);

  state.releaseBehavior = 'success';
  const first = scheduler.retryFailedAdmissions();
  assert.deepEqual(first, { ok: true, pending: [] }, 'a restored cleanup reconciles the entry');
  assert.equal(state.held, false, 'the same broker claim is freed');
  assert.equal(state.releaseCalls, 2, 'the original refusal plus exactly one successful release');
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 0);
  assert.deepEqual(snapshot.heldPorts, []);
  assert.deepEqual(snapshot.resourceCounts, {});
  assert.equal(snapshot.failedAdmissions, undefined, 'no pending summary remains once reconciled');

  const second = scheduler.retryFailedAdmissions();
  assert.deepEqual(second, { ok: true, pending: [] });
  assert.equal(state.releaseCalls, 2, 'a later pass must never release the same claim twice');
});

test('a new acquire reconciles the pending claim before draining the queue, and queued work keeps its order', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker, resourceLimits: { 'local-server': 1 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  const controllers = [new AbortController(), new AbortController(), new AbortController()];
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer, controllers));
  const first = observer.acquire({ id: 'as2-first', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(first.outcome.state, 'rejected');
  assert.equal(first.outcome.error, originalError);

 // Healthy descriptors from here on, so B/C/D can really be handed off once A's
 // unresolved release is restored; A's own release still refuses until then.
  state.descriptorFault = false;
  const queuedB = observer.acquire({ id: 'queued-b', resources: ['local-server'], portCount: 1, signal: controllers[0].signal });
  const queuedC = observer.acquire({ id: 'queued-c', resources: ['local-server'], portCount: 1, signal: controllers[1].signal });
  await observer.settled();
  assert.equal(queuedB.outcome.state, 'pending', 'no queued work may be admitted while A holds the only slot');
  assert.equal(queuedC.outcome.state, 'pending');
  assert.equal(state.acquireCalls, 1, 'a queued request asks the broker for nothing until A is reconciled');
  assert.equal(state.leases[0].held, true, "A's exact claim is still held");
  assert.equal(scheduler.snapshot().failedAdmissions?.length, 1, 'A is still the one pending entry');

 // D's arrival is what retries the pending map: reconcile A first, then drain
 // the already-queued B and C in arrival order.
  const releaseCallsBeforeD = state.leases[0].releaseCalls;
  state.releaseBehavior = 'success';
  const nextD = observer.acquire({ id: 'next-d', resources: ['local-server'], portCount: 1, signal: controllers[2].signal });
  await observer.settled();
  assert.equal(state.leases[0].held, false, "A's exact claim is freed by the retry");
  assert.equal(state.leases[0].releaseCalls, releaseCallsBeforeD + 1, 'the one successful pass releases A exactly once');
  assert.equal(scheduler.snapshot().failedAdmissions, undefined, 'nothing is pending once A reconciled');
  assert.equal(queuedB.outcome.state, 'resolved', 'the already-queued request is admitted before the newcomer');
  assert.equal(queuedC.outcome.state, 'pending', 'and D has to wait for C');
  assert.equal(nextD.outcome.state, 'pending');
  queuedB.outcome.lease.release();
  await observer.settled();
  assert.equal(queuedC.outcome.state, 'resolved', 'the queue is served in arrival order');
  assert.equal(nextD.outcome.state, 'pending');
  queuedC.outcome.lease.release();
  await observer.settled();
  assert.equal(nextD.outcome.state, 'resolved', 'the newcomer is served last');
  nextD.outcome.lease.release();
  await observer.settled();
  assert.deepEqual(scheduler.snapshot().resourceCounts, {});
  for (const lease of state.leases) assert.equal(lease.held, false, 'every handed-off claim is freed');
});

test('several pending claims are each attempted once per pass and never released twice', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker, resourceLimits: { 'local-server': 4 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const first = observer.acquire({ id: 'multi-1', resources: ['local-server'], portCount: 1 });
  const second = observer.acquire({ id: 'multi-2', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(first.outcome.error, originalError);
  assert.equal(second.outcome.error, originalError);
  assert.deepEqual(observer.escaped, []);
  assert.equal(state.releaseCalls, 2, 'the two failed admissions each attempted cleanup once');
  const pendingIds = (scheduler.snapshot().failedAdmissions || []).map((row) => row.leaseId).sort();
  assert.deepEqual(pendingIds, ['lease-1', 'lease-2'], 'every pending claim is reported');

  const refused = scheduler.retryFailedAdmissions();
  assert.equal(refused.ok, false);
  assert.equal(refused.pending.length, 2, 'one pass covers every pending entry');
  assert.deepEqual(refused.pending.map((row) => row.attempts), [2, 2]);
  assert.equal(state.releaseCalls, 4, 'one release attempt per entry per pass');

  state.releaseBehavior = 'success';
  const reconciled = scheduler.retryFailedAdmissions();
  assert.deepEqual(reconciled, { ok: true, pending: [] });
  assert.equal(state.releaseCalls, 6, 'each claim is released exactly once');
  assert.equal(state.held, false);
  assert.deepEqual(state.leases.map((lease) => lease.releaseCalls), [3, 3], 'each EXACT lease was released once per pass, and never twice in one');
  assert.deepEqual(state.leases.map((lease) => lease.held), [false, false]);
  assert.equal(scheduler.snapshot().failedAdmissions, undefined);
  assert.deepEqual(scheduler.snapshot().resourceCounts, {});
  assert.deepEqual(scheduler.retryFailedAdmissions(), { ok: true, pending: [] });
  assert.equal(state.releaseCalls, 6, 'a later pass never re-releases a reconciled claim');
});

test('retrying one failed claim never touches an ordinary handed-off sibling lease', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));

 // A: a normal, fully handed-off lease -- distinct port block, distinct SQLite
 // token. It must stay untouched by B's reconciliation, so the post-grant fault
 // is off for A and on again for B below.
  state.descriptorFault = false;
  const sibling = observer.acquire({ id: 'ordinary-sibling', resources: ['local-server', 'sqlite-writer:brain.db'], portCount: 1 });
  await observer.settled();
  assert.equal(sibling.outcome.state, 'resolved', 'an ordinary lease is handed off normally');
  const siblingLease = sibling.outcome.lease;
  assert.equal(state.leases[0].releaseCalls, 0, 'a handed-off lease is never released by its own admission');
  assert.equal(state.leases[0].held, true);
  const siblingPorts = [...siblingLease.ports];
  assert.deepEqual(siblingPorts, [FAULT_PORT_BLOCK_START]);

 // B: the post-grant failure, with its own distinct block and token.
  state.descriptorFault = true;
  const failed = observer.acquire({ id: 'failed-sibling', resources: ['local-server', 'sqlite-writer:sessions.db'], portCount: 1 });
  await observer.settled();
  assert.equal(failed.outcome.state, 'rejected');
  assert.equal(failed.outcome.error, originalError);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 2, 'the ordinary lease and the failed claim are both accounted');
  assert.deepEqual(snapshot.heldPorts, [...siblingPorts, FAULT_PORT_BLOCK_START + FAULT_PORT_BLOCK_SIZE]);
  assert.deepEqual(snapshot.resourceCounts, {
    'local-server': 2, 'sqlite-writer:brain.db': 1, 'sqlite-writer:sessions.db': 1,
  });
  const pendingIds = (snapshot.failedAdmissions || []).map((row) => row.leaseId);
  assert.deepEqual(pendingIds, ['lease-2'], 'only the failed admission is pending');

  state.releaseBehavior = 'success';
  assert.deepEqual(scheduler.retryFailedAdmissions(), { ok: true, pending: [] });
  assert.equal(state.leases[0].releaseCalls, 0, 'reconciliation never calls the sibling lease\'s release');
  assert.equal(state.leases[0].held, true, 'the handed-off claim is still held');
  assert.equal(state.leases[1].releaseCalls, 2, "exactly the failed claim's own lease is released");
  assert.equal(state.leases[1].held, false);
  const after = scheduler.snapshot();
  assert.equal(after.active.length, 1, 'only the sibling record remains');
  assert.equal(after.active[0].leaseId, siblingLease.leaseId);
  assert.deepEqual(after.active[0].ports, siblingPorts, 'the sibling keeps its ports');
  assert.deepEqual(after.heldPorts, siblingPorts);
  assert.deepEqual(after.resourceCounts, { 'local-server': 1, 'sqlite-writer:brain.db': 1 }, 'the sibling keeps its counts');
  assert.equal(after.active[0].tokens.includes('sqlite-writer:brain.db'), true, 'the sibling keeps its SQLite token');
  assert.equal(after.failedAdmissions, undefined);

 // The sibling is released only here, by the test's own final step.
  assert.deepEqual(siblingLease.release(), { ok: true, alreadyReleased: false, leaseId: siblingLease.leaseId });
  assert.equal(state.leases[0].held, false);
  const final = scheduler.snapshot();
  assert.equal(final.active.length, 0);
  assert.deepEqual(final.heldPorts, []);
  assert.deepEqual(final.resourceCounts, {});
});

// Regression (lead + independent SPEC): the pass snapshots the pending
// entries but has no LIVE-MAP IDENTITY GUARD, so an entry a NESTED pass already
// reconciled is still processed by the outer pass that started before it -- a
// second release of the same broker claim, and a second removal of local
// accounting that belongs to whoever else shares the class.
test('an entry a nested pass reconciled is never re-released by the stale outer pass', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 4, slotBroker: broker, resourceLimits: { 'local-server': 4 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));

 // An ordinary handed-off sibling shares the local-server class (its own SQLite
 // token), so a second release of B would also steal the sibling's accounting --
 // observable in the counts, not only in the per-lease call counter.
 // S is healthy (lease-1/index 0); the post-grant fault is armed only for the
 // two admissions under test, A (lease-2/index 1) and B (lease-3/index 2).
  state.descriptorFault = false;
  const sibling = observer.acquire({ id: 'nested-sibling', resources: ['local-server', 'sqlite-writer:brain.db'], portCount: 1 });
  await observer.settled();
  assert.equal(sibling.outcome.state, 'resolved', 'the ordinary sibling is handed off normally');
  state.descriptorFault = true;
  const failedA = observer.acquire({ id: 'nested-a', resources: ['local-server', 'sqlite-writer:sessions.db'], portCount: 1 });
  const failedB = observer.acquire({ id: 'nested-b', resources: ['local-server', 'sqlite-writer:events.db'], portCount: 1 });
  await observer.settled();
  assert.equal(failedA.outcome.error, originalError);
  assert.equal(failedB.outcome.error, originalError);
  assert.equal(sibling.outcome.lease.leaseId, 'lease-1');

 // BASELINES, not fixed numbers: in the PAST-REJECTED CANDIDATE (the catch that
 // reconciled every pending entry on each new failure) A's counters had already
 // moved during B's admission, so this case stays relative to whatever the
 // source's own initial attempts were. What it pins is the DELTA of one explicit
 // pass -- exactly-one-INITIAL cleanup is the multi-entry case's job, not this one.
  const beforeSnapshot = scheduler.snapshot();
  const beforePending = new Map(beforeSnapshot.failedAdmissions.map((row) => [row.leaseId, row]));
  assert.deepEqual([...beforePending.keys()].sort(), ['lease-2', 'lease-3'], 'both failed admissions are pending');
  assert.equal(state.leases[0].releaseCalls, 0, 'the healthy sibling never attempted cleanup');
  const beforeACalls = state.leases[1].releaseCalls;
  const beforeBCalls = state.leases[2].releaseCalls;
  const beforeAAttempts = beforePending.get('lease-2').attempts;

 // A refuses, and while its own attempt is in flight it starts exactly ONE
 // nested pass; B is releasable inside that nested pass.
  const nested = [];
  let nestedStarted = false;
  state.scheduler = scheduler;
  state.releaseBehaviorFor = (lease) => (lease.index === 1 ? 'refuse' : 'success');
  state.onRelease = (lease) => {
    if (lease.index !== 1 || nestedStarted) return;
    nestedStarted = true;
    nested.push(scheduler.retryFailedAdmissions());
  };
  const outer = scheduler.retryFailedAdmissions();
  assert.equal(nested.length, 1, "A's attempt starts exactly one nested pass");
  assert.equal(nested[0].ok, false);
  assert.equal(nested[0].pending.length, 1, 'the nested pass reconciled B and reports only A');
  assert.equal(nested[0].pending[0].leaseId, 'lease-2');
  assert.equal(nested[0].pending[0].lastOutcome, 'busy', 'the nested pass cannot claim A');
  assert.equal(state.leases[2].releaseCalls, beforeBCalls + 1, 'B is released exactly once, by the nested pass');
  assert.equal(state.leases[2].held, false, "B's claim is freed");

 // The OUTER pass still holds B's stale entry object: it must skip it instead of
 // releasing it a second time.
  assert.equal(state.leases[1].releaseCalls, beforeACalls + 1, 'A is attempted exactly once by the outer pass');
  assert.equal(state.leases[1].held, true, 'A stays held while its cleanup refuses');
  assert.equal(outer.ok, false);
  assert.equal(outer.pending.length, 1, 'only A remains pending');
  assert.equal(outer.pending[0].leaseId, 'lease-2');
  assert.equal(outer.pending[0].attempts, beforeAAttempts + 1);
  assert.equal(outer.pending[0].lastOutcome, 'refused');

  const snapshot = scheduler.snapshot();
  assert.equal(state.leases[0].releaseCalls, 0, 'the ordinary sibling is never released by reconciliation');
  assert.equal(state.leases[0].held, true);
  assert.equal(snapshot.active.length, 2, 'the sibling and A remain accounted');
  assert.deepEqual(snapshot.heldPorts, [FAULT_PORT_BLOCK_START, FAULT_PORT_BLOCK_START + FAULT_PORT_BLOCK_SIZE]);
  assert.deepEqual(snapshot.resourceCounts, {
    'local-server': 2, 'sqlite-writer:brain.db': 1, 'sqlite-writer:sessions.db': 1,
  });
  assert.deepEqual(snapshot.failedAdmissions, [{ leaseId: 'lease-2', attempts: beforeAAttempts + 1, lastOutcome: 'refused' }]);
});

// Regression (lead + independent SPEC): the pass only drains when
// NOTHING is pending, so a pass that made real progress (released A) stalls the
// work that was waiting on A's token while an unrelated entry (B) keeps
// refusing.
test('a partial-progress retry still wakes the queued work blocked by the released claim', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 3, slotBroker: broker, resourceLimits: { 'local-server': 3 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  const controller = new AbortController();
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer, [controller]));

  const failedA = observer.acquire({ id: 'partial-a', resources: ['local-server', 'sqlite-writer:brain.db'], portCount: 1 });
  await observer.settled();
  assert.equal(failedA.outcome.error, originalError);
  const failedB = observer.acquire({ id: 'partial-b', resources: ['local-server', 'sqlite-writer:sessions.db'], portCount: 1 });
  await observer.settled();
  assert.equal(failedB.outcome.error, originalError);

 // C is HEALTHY (the fault is disarmed) and is eligible on capacity and on
 // local-server, blocked by exactly one thing: A's unresolved
 // sqlite-writer:brain.db token. So it must be able to run once A is released.
  state.descriptorFault = false;
  const queuedC = observer.acquire({ id: 'partial-c', resources: ['local-server', 'sqlite-writer:brain.db'], portCount: 1, signal: controller.signal });
  await observer.settled();
  assert.equal(queuedC.outcome.state, 'pending', "C is blocked by A's held token");
  assert.equal(state.acquireCalls, 2, 'nothing is granted to C while A holds the token');

 // A becomes releasable, B still refuses: a pass that made real progress must
 // wake the work waiting on it even though B remains pending.
  const beforeACalls = state.leases[0].releaseCalls;
  state.releaseBehaviorFor = (lease) => (lease.index === 0 ? 'success' : 'refuse');
  const partial = scheduler.retryFailedAdmissions();
  assert.equal(partial.ok, false, 'a still-refusing entry keeps the pass unresolved');
  assert.equal(partial.pending.length, 1);
  assert.equal(partial.pending[0].leaseId, 'lease-2', 'only B stays pending');
  assert.equal(partial.pending[0].lastOutcome, 'refused');
  assert.equal(state.leases[0].releaseCalls, beforeACalls + 1, 'the pass releases A exactly once');
  assert.equal(state.leases[0].held, false);
  await observer.settled();
  assert.equal(queuedC.outcome.state, 'resolved', "C wakes as soon as A's token is back");
  assert.equal(state.acquireCalls, 3, 'C was really granted a slot');
  assert.deepEqual(queuedC.outcome.lease.ports, [FAULT_PORT_BLOCK_START + 2 * FAULT_PORT_BLOCK_SIZE], 'C gets its own distinct block');

  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 2, 'B and C are accounted');
  assert.deepEqual(snapshot.resourceCounts, {
    'local-server': 2, 'sqlite-writer:sessions.db': 1, 'sqlite-writer:brain.db': 1,
  });
  assert.deepEqual((snapshot.failedAdmissions || []).map((row) => row.leaseId), ['lease-2']);
  assert.equal(state.leases[1].held, true, 'B is still held');
});

test('a reentrant pass reports the entry busy and never erases the outer attempt', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const { outcome } = observer.acquire({ id: 'reentrant', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(outcome.error, originalError);

  const nested = [];
  state.scheduler = scheduler;
  state.reentrant = nested;
  const outer = scheduler.retryFailedAdmissions();
  assert.equal(nested.length, 1, 'the pass calls the broker release exactly once');
  assert.equal(nested[0].ok, false, 'a reentrant pass cannot claim the outer pass\'s entry');
  assert.equal(nested[0].pending.length, 1);
  assert.equal(nested[0].pending[0].leaseId, 'lease-1');
  assert.equal(nested[0].pending[0].lastOutcome, 'busy', 're-entry reports busy, not a second attempt');
  assert.equal(outer.ok, false);
  assert.equal(outer.pending[0].lastOutcome, 'refused', 'the outer attempt keeps its own outcome');
  assert.equal(outer.pending[0].attempts, 2);
});

test('the process exit backstop exists only while a claim is pending and is reinstalled for a later failure', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const baseline = process.listenerCount('exit');
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const first = observer.acquire({ id: 'listener-1', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(first.outcome.error, originalError);
  assert.equal(process.listenerCount('exit'), baseline + 1, 'exactly one scheduler-owned backstop while a claim is pending');

  state.releaseBehavior = 'success';
  assert.deepEqual(scheduler.retryFailedAdmissions(), { ok: true, pending: [] });
  assert.equal(process.listenerCount('exit'), baseline, 'the backstop is removed once every claim reconciled');

  state.releaseBehavior = 'refuse';
  const second = observer.acquire({ id: 'listener-2', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(second.outcome.error, originalError);
  assert.equal(process.listenerCount('exit'), baseline + 1, 'a later failure reinstalls the backstop');
  state.releaseBehavior = 'success';
  assert.equal(scheduler.retryFailedAdmissions().ok, true);
  assert.equal(process.listenerCount('exit'), baseline);
});

test('a successful post-grant cleanup unwinds everything and leaves no pending claim', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'success' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const baseline = process.listenerCount('exit');
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const { outcome } = observer.acquire({ id: 'control-true', resources: ['local-server', 'sqlite-writer:brain.db'], portCount: 1 });
  await observer.settled();
  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.error, originalError);
  assert.deepEqual(observer.escaped, []);
  const snapshot = scheduler.snapshot();
  assert.equal(state.held, false);
  assert.equal(state.releaseCalls, 1);
  assert.equal(snapshot.active.length, 0);
  assert.deepEqual(snapshot.heldPorts, []);
  assert.deepEqual(snapshot.resourceCounts, {});
  assert.equal(snapshot.failedAdmissions, undefined, 'a successfully unwound admission never enters the pending map');
  assert.equal(process.listenerCount('exit'), baseline, 'no backstop is installed for a successful unwind');
});

test('a legacy undefined-returning broker release stays a success', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'legacy' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const { outcome } = observer.acquire({ id: 'control-undefined', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(outcome.error, originalError);
  assert.equal(state.releaseCalls, 1);
  assert.equal(state.held, false, 'an undefined return is not a refusal');
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 0);
  assert.deepEqual(snapshot.heldPorts, []);
  assert.deepEqual(snapshot.resourceCounts, {});
  assert.equal(snapshot.failedAdmissions, undefined);
});

test('a pre-grant broker rejection has no cleanup owner at all', async (t) => {
  const { broker, state, originalError } = pfakeTimers.makeFaultedSchedulerBroker();
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  state.preGrant = true;
  const baseline = process.listenerCount('exit');
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(() => pfakeTimers.releaseFaultedScheduler(scheduler, state, observer));
  const { outcome } = observer.acquire({ id: 'control-pre-grant', resources: ['local-server'], portCount: 1 });
  await observer.settled();
  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.error, originalError);
  assert.deepEqual(observer.escaped, []);
  assert.equal(state.releaseCalls, 0, 'no lease exists before the grant, so there is nothing to release');
  assert.equal(state.acquireCalls, 1);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 0);
  assert.deepEqual(snapshot.heldPorts, []);
  assert.deepEqual(snapshot.resourceCounts, {});
  assert.equal(snapshot.failedAdmissions, undefined, 'a pre-grant rejection never enters the pending map');
  assert.equal(process.listenerCount('exit'), baseline, 'no backstop is installed for a pre-grant rejection');
});

// ---------------------------------------------------------------------------
// A SUCCESSFUL scheduler handoff -- a loan its caller really
// received -- can still fail its REQUESTED release. `_finalize`'s returned closure consults
// the raw broker result exactly once (`if (brokerLease && brokerLease.release() === false)
// return { ok: false, retryable: true, leaseId: record.leaseId }`): an explicit `false`
// returns that negative receipt, a THROW escapes the public release call entirely, and in
// NEITHER case does anything retain the successful-release claim. So the exact broker claim,
// its active record, its tokens and its ports stay reserved with no owner able to retry
// them, and the queued work blocked by them can only move if the caller happens to try
// again. The existing `retryFailedAdmissions()` cannot help: a handed-off loan is not a
// failed admission, and this contract pins that it must never be reclassified as one.
//
// These cases pin the approved SEPARATE same-lease failed-release collection. Every case
// uses the real scheduler with an injected in-memory broker (never a real HostSlotBroker),
// and every loan is genuinely HANDED OFF (`descriptorFault` is set explicitly to false), so
// a failure below is a release failure and never an accidental post-grant admission failure.
// No port bind, socket, server, DB, child, signal or primary job is created below.
// ---------------------------------------------------------------------------

// Sentinel for "the public release closure did not throw". Compared by identity with
// assert.equal (strict), so a falsy thrown value can never be mistaken for no throw.
S.L2_NO_THROW = Symbol('L2 public release returned without throwing');

test('a refused successful-loan release keeps its negative receipt, its exact claim and its own pending column', async (t) => {
  const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 3, slotBroker: broker, resourceLimits: { 'local-server': 3 } });
  const baselineExitListeners = process.listenerCount('exit');
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  const controllers = [new AbortController()];
  t.after(async () => {
    await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer, controllers);
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
  });

 // Both loans are really handed off: the post-grant fault is explicitly OFF.
  state.descriptorFault = false;
  const handed = observer.acquire({ id: 'l2-handed', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
  const sibling = observer.acquire({ id: 'l2-sibling', resources: ['local-server', 'sqlite-writer:sibling.db'], portCount: 1 });
  await observer.settled();
  assert.equal(handed.outcome.state, 'resolved', 'the loan must really be handed to its caller (descriptorFault false)');
  assert.equal(sibling.outcome.state, 'resolved', 'and so is its untouched sibling');
  assert.equal(state.releaseCalls, 0, 'a successful handoff performs no cleanup at admission time');
  const handedLease = handed.outcome.lease;
  const siblingLease = sibling.outcome.lease;
  assert.equal(handedLease.leaseId, 'lease-1');
  assert.equal(siblingLease.leaseId, 'lease-2');
  assert.deepEqual([...handedLease.ports], [FAULT_PORT_BLOCK_START]);
  assert.deepEqual([...siblingLease.ports], [FAULT_PORT_BLOCK_START + FAULT_PORT_BLOCK_SIZE]);
  const clean = scheduler.snapshot();
  assert.equal(clean.active.length, 2);
  assert.equal(clean.failedReleases, undefined, 'nothing is pending before a release is requested');
  assert.equal(clean.failedAdmissions, undefined, 'a handed-off loan is never a failed admission');

 // Queued work blocked by exactly one thing: the handed-off loan's own SQLite token
 // (maxConcurrent and the local-server limit both still have room).
  const queued = observer.acquire({ id: 'l2-queued', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1, signal: controllers[0].signal });
  await observer.settled();
  assert.equal(queued.outcome.state, 'pending', "the queued request waits on lease-1's token");
  assert.equal(state.acquireCalls, 2, 'a queued request asks the broker for nothing yet');

 // The REQUESTED release: the raw broker refuses it. The caller gets the existing negative
 // receipt, and the claim plus its whole local accounting stay owned by the scheduler.
  const receipt = handedLease.release();
  assert.deepEqual(receipt, { ok: false, retryable: true, leaseId: 'lease-1' }, 'the exact existing negative receipt shape and nothing else');
  assert.equal(state.releaseCalls, 1, 'the raw cleanup really was attempted once');
  assert.equal(state.leases[0].held, true, 'the SAME handed-off claim is still held');
  assert.equal(process.listenerCount('exit'), baselineExitListeners + 1, 'exactly one scheduler-owned backstop exists while the release is unresolved');

  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.active.length, 2, 'the handed-off loan keeps its active record');
  assert.deepEqual(snapshot.heldPorts, [FAULT_PORT_BLOCK_START, FAULT_PORT_BLOCK_START + FAULT_PORT_BLOCK_SIZE], 'and its ports');
  assert.deepEqual(snapshot.resourceCounts, { 'local-server': 2, 'sqlite-writer:l2.db': 1, 'sqlite-writer:sibling.db': 1 });
  const activeRow = snapshot.active.find((row) => row.leaseId === 'lease-1');
  assert.deepEqual(activeRow.tokens, ['sqlite-writer:l2.db'], 'and its in-process token');
  assert.deepEqual(activeRow.resources, ['local-server', 'sqlite-writer:l2.db']);
  const pending = snapshot.failedReleases;
  assert.ok(Array.isArray(pending), 'snapshot() reports the pending failed RELEASE in its own column');
  assert.equal(pending.length, 1);
  assert.deepEqual(Object.keys(pending[0]).sort(), ['attempts', 'lastOutcome', 'leaseId'], 'the pending-release summary is data-only');
  assert.deepEqual(pending[0], { leaseId: 'lease-1', attempts: 1, lastOutcome: 'refused' });
  assert.equal(snapshot.failedAdmissions, undefined, 'a failed release is never reclassified as a failed admission');
  assert.equal(JSON.stringify(snapshot).includes(CLEANUP_FAULT_TEXT), false, 'no raw cleanup text may reach the snapshot');
  assert.equal(JSON.stringify(snapshot).includes('synthetic'), false, 'no broker object may reach the snapshot');

 // The failed-ADMISSION API stays clean and never touches this collection.
  assert.deepEqual(scheduler.retryFailedAdmissions(), { ok: true, pending: [] }, 'retryFailedAdmissions() reports no failed admission');
  assert.equal(state.releaseCalls, 1, 'and never calls the handed-off loan');
  assert.deepEqual(scheduler.snapshot().failedReleases, [{ leaseId: 'lease-1', attempts: 1, lastOutcome: 'refused' }], 'the release column is unchanged, with no extra attempt');
  assert.equal(process.listenerCount('exit'), baselineExitListeners + 1);

 // One public pass = one real attempt on the SAME claim; nothing is admitted while it refuses.
  assert.equal(typeof scheduler.retryFailedReleases, 'function', 'a synchronous retryFailedReleases() must exist');
  assert.deepEqual(scheduler.retryFailedReleases(), { ok: false, pending: [{ leaseId: 'lease-1', attempts: 2, lastOutcome: 'refused' }] });
  assert.equal(state.releaseCalls, 2, 'exactly one raw release call per entry per pass');
  assert.equal(state.leases[0].held, true);
  assert.equal(state.acquireCalls, 2, 'a refusing pass asks the broker for no replacement claim');
  assert.equal(queued.outcome.state, 'pending', 'and admits nothing');
  assert.equal(state.leases[1].releaseCalls, 0, 'the untouched sibling is never released');

 // The fault heals: the retry frees the SAME claim exactly once and hands the freed
 // capacity to the already-queued request through the existing drain.
  state.releaseBehavior = 'success';
  assert.deepEqual(scheduler.retryFailedReleases(), { ok: true, pending: [] });
  assert.equal(state.leases[0].releaseCalls, 3, 'the SAME claim is released exactly once by the healing pass');
  assert.equal(state.leases[0].held, false, 'the SAME handed-off claim is freed');
  await observer.settled();
  assert.equal(queued.outcome.state, 'resolved', 'the queued request is admitted through the normal drain');
  assert.equal(state.acquireCalls, 3, 'exactly one new grant, for the queued request -- never a replacement claim for the healed one');
  assert.equal(state.leases.length, 3, 'no replacement broker claim was created to heal the old one');
  assert.equal(state.leases[1].releaseCalls, 0, 'the untouched sibling is still never released');
  assert.equal(state.leases[1].held, true, 'and keeps its claim');
  const after = scheduler.snapshot();
  assert.equal(after.failedReleases, undefined, 'the column is removed once nothing is pending');
  assert.equal(after.failedAdmissions, undefined);
  assert.equal(process.listenerCount('exit'), baselineExitListeners, 'the backstop is removed once every release reconciled');
  assert.deepEqual(after.active.map((row) => row.leaseId).sort(), ['lease-2', 'lease-3']);
  assert.deepEqual(after.resourceCounts, { 'local-server': 2, 'sqlite-writer:l2.db': 1, 'sqlite-writer:sibling.db': 1 });
  assert.deepEqual(after.heldPorts, [FAULT_PORT_BLOCK_START + FAULT_PORT_BLOCK_SIZE, FAULT_PORT_BLOCK_START + 2 * FAULT_PORT_BLOCK_SIZE]);
});

test('the public release closure heals its own pending entry and stays idempotent once complete', async (t) => {
  const { broker, state } = pfakeTimers.makeFaultedSchedulerBroker({ releaseBehavior: 'refuse' });
  const scheduler = new S.TestResourceScheduler({ maxConcurrent: 2, slotBroker: broker, resourceLimits: { 'local-server': 2 } });
  const baselineExitListeners = process.listenerCount('exit');
  const observer = pfakeTimers.observeSchedulerFinalizer(scheduler);
  t.after(async () => {
    await pfakeTimers.releaseFaultedScheduler(scheduler, state, observer);
    pfakeTimers.assertSchedulerFixtureDrained(scheduler);
  });
  state.descriptorFault = false;
  const handed = observer.acquire({ id: 'l2-public-heal', resources: ['local-server', 'sqlite-writer:l2.db'], portCount: 1 });
  await observer.settled();
  assert.equal(handed.outcome.state, 'resolved', 'the loan is handed off');
  const lease = handed.outcome.lease;

  assert.deepEqual(lease.release(), { ok: false, retryable: true, leaseId: 'lease-1' });
  assert.equal(state.leases[0].held, true);
  assert.equal(process.listenerCount('exit'), baselineExitListeners + 1);

 // The SAME public closure retries the SAME entry: one real raw call, one positive receipt.
  state.releaseBehavior = 'success';
  assert.deepEqual(lease.release(), { ok: true, alreadyReleased: false, leaseId: 'lease-1' }, 'the healing call is the one that completes the loan');
  assert.equal(state.leases[0].releaseCalls, 2, 'initial refusal plus exactly one healing call');
  assert.equal(state.leases[0].held, false);
  assert.equal(scheduler.snapshot().failedReleases, undefined, 'a positive completion removes the pending column');
  assert.equal(process.listenerCount('exit'), baselineExitListeners, 'and the backstop');

  assert.deepEqual(lease.release(), { ok: true, alreadyReleased: true, leaseId: 'lease-1' }, 'a completed loan is idempotent');
  assert.equal(state.leases[0].releaseCalls, 2, 'and never calls the raw release again');
  assert.deepEqual(scheduler.retryFailedReleases(), { ok: true, pending: [] });
  assert.equal(state.leases[0].releaseCalls, 2, 'a later pass never re-releases a completed loan');
  assert.equal(scheduler.snapshot().active.length, 0);
  assert.deepEqual(scheduler.snapshot().resourceCounts, {});
});
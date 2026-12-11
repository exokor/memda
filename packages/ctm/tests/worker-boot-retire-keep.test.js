'use strict';

// The boot worker census asks the model proxy -- the authority that holds
// the credential -- before it ends an adopted worker. The tokenless predicate that used to BE
// the verdict is only the candidate set now: `session._workerToken` is never persisted, while
// the proxy (a separate process, adopt/handoff in 78% of restarts) keeps the token, so the old
// predicate killed three live routed workers 5 s after they were adopted (a box). Pure unit test:
// every surface createBootRetire needs is injected as a fake, so
// no proxy, no db, no PTY and no timer is involved.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createBootRetire, CTM_RESTARTED_MESSAGE } = require('../lib/session-create/worker-boot-retire');
const { classifyFailure } = require('../lib/worker-failure-classify');
// The generator's own failure reader, exercised directly -- the record
// releaseWorkerCredential writes above is the one whose consumer reads it.
const { failureForGeneration } = require('../lib/session-create/worker-budget-setup');

// The expected restart message, verbatim.
const NEW_RESTART_MESSAGE = "CTM restarted and the model proxy no longer holds the worker's token — resume the worker";

// The launch recipe the kept path hands to the progress guard -- a fixed object so the test can
// assert identity, not shape.
const RECIPE = { route: 'route-restore', argv: ['--resume'] };

// One factory + one call log per test. The probe answer is per-test; every other dep is a spy.
function makeFactory({ probeLive } = {}) {
  const calls = { probe: [], guard: [], kill: [], terminal: [] };
  const factory = createBootRetire({
    getWorkerStatus: () => ({ status: 'exited' }),
    markWorkerTerminal: (id, patch) => { calls.terminal.push({ id, patch }); },
    classifyFailure,
    killSessionProcess: (session, reason) => { calls.kill.push({ session, reason }); },
    readWorkerRuntime: () => null,
    failureForGeneration: () => null,
    getWorkerSession: () => null,
    probeLive: async (id, gen) => { calls.probe.push({ id, gen }); return probeLive ? probeLive(id, gen) : false; },
    attachProgressGuard: (session, opts) => { calls.guard.push({ session, opts }); },
    readLaunchRecipe: () => RECIPE,
  });
  return { factory, calls };
}

function makeSession(extra = {}) {
  const id = crypto.randomUUID();
  return { id, agentRole: 'worker', _workerAlias: 'route-restore', _exitCode: null, ptyProcess: { kill() {} }, ...extra };
}

// Capture console.log for the one kept-path line; restores even when the body throws.
async function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try { await fn(); } finally { console.log = original; }
  return lines;
}

// An adopted tokenless worker the proxy still holds a live token for is KEPT -- no kill,
// no terminal stamp, the generation recorded and the progress guard re-armed.
test('no token + probeLive true -> kept (no kill, no terminal stamp, _workerProxyHeld set, guard attached, one log line)', async () => {
  const { factory, calls } = makeFactory({ probeLive: async () => true });
  const session = makeSession();
  const row = { ctm_session_id: session.id, generation: 3 };

  let outcome = null;
  const lines = await captureLogs(async () => { outcome = await factory.retireSurvivingWorker(session, row); });

  assert.equal(outcome, 'kept');
  assert.equal(calls.kill.length, 0, 'a kept worker is never killed');
  assert.equal(calls.terminal.length, 0, 'a kept worker row is never stamped terminal');
  assert.equal(session._intentionalKill, undefined, 'no intentional-close stamp');
  assert.equal(session._workerProxyHeld, 3, 'the proxy-held generation is recorded (a number, never the secret)');
  assert.equal(session._workerToken, undefined, 'no token is invented');
  assert.deepEqual(calls.probe, [{ id: session.id, gen: 3 }], 'the probe asks for exactly this (session, generation)');
  assert.equal(calls.guard.length, 1, 'the progress guard is re-armed exactly once');
  assert.equal(calls.guard[0].session, session);
  assert.deepEqual(calls.guard[0].opts, { recipe: RECIPE, generation: 3 });
  assert.ok(lines.includes(`[restore] kept adopted worker id=${session.id.slice(0, 8)} gen=3 (proxy token live)`),
    `the one kept line is printed verbatim; got ${JSON.stringify(lines)}`);
});

// A row without a generation is generation 1 (the column default), and the generation that is
// probed is the generation that is recorded.
test('a row with no generation probes and records generation 1', async () => {
  const { factory, calls } = makeFactory({ probeLive: async () => true });
  const session = makeSession();
  let outcome = null;
  await captureLogs(async () => { outcome = await factory.retireSurvivingWorker(session, { ctm_session_id: session.id }); });
  assert.equal(outcome, 'kept');
  assert.deepEqual(calls.probe, [{ id: session.id, gen: 1 }]);
  assert.equal(session._workerProxyHeld, 1);
  assert.equal(calls.guard[0].opts.generation, 1);
});

// probeLive false, and a probe that throws, both retire exactly as today -- the row is
// stamped terminal failed/ctm_restarted with the restart message and the process is ended as an
// intentional close so nothing relaunches it.
for (const [label, probeLive] of [
  ['probeLive resolves false', async () => false],
  ['probeLive throws', async () => { throw new Error('ECONNREFUSED 127.0.0.1:3457'); }],
]) {
  test(`${label} -> retired (kill once with ctm_restarted, row stamped with the restart message)`, async () => {
    const { factory, calls } = makeFactory({ probeLive });
    const session = makeSession();
    const row = { ctm_session_id: session.id, generation: 2 };

    const outcome = await factory.retireSurvivingWorker(session, row);

    assert.equal(outcome, 'retired');
    assert.equal(calls.kill.length, 1, 'the surviving worker is ended exactly once');
    assert.equal(calls.kill[0].session, session);
    assert.equal(calls.kill[0].reason, 'ctm_restarted', 'the kill reason is unchanged');
    assert.equal(session._intentionalKill, true, 'ended as an intentional close');
    assert.equal(session._workerProxyHeld, undefined, 'the retired path records no held generation');
    assert.equal(calls.guard.length, 0, 'no progress guard is armed for a retired worker');
    assert.equal(calls.terminal.length, 1, 'the row is stamped exactly once');
    assert.equal(calls.terminal[0].id, session.id);
    assert.equal(calls.terminal[0].patch.terminalStatus, 'failed');
    assert.equal(calls.terminal[0].patch.failure.code, 'ctm_restarted');
    assert.equal(calls.terminal[0].patch.failure.class, 'transient');
    assert.equal(calls.terminal[0].patch.failure.message, NEW_RESTART_MESSAGE, 'the message tells the truth');
    assert.equal(NEW_RESTART_MESSAGE, CTM_RESTARTED_MESSAGE, 'the module constant matches');
  });
}

// A session holding a token minted by THIS process is not a survivor at all -- the probe
// is never reached.
test('a session with _workerToken -> skipped, and no probe is made', async () => {
  const { factory, calls } = makeFactory({ probeLive: async () => { throw new Error('probe must not run'); } });
  const session = makeSession({ _workerToken: 'ctmw_minted_here' });
  const outcome = await factory.retireSurvivingWorker(session, { ctm_session_id: session.id, generation: 1 });
  assert.equal(outcome, 'skipped');
  assert.equal(calls.probe.length, 0, 'the proxy is never asked about a token holder');
  assert.equal(calls.kill.length, 0);
  assert.equal(calls.terminal.length, 0);
  assert.equal(session._survivorRetired, undefined, 'the survivor latch is untouched on the skipped path');
});

// The other early-return predicates keep skipping (unchanged behaviour, new return value).
test('every unchanged early return is now "skipped"', async () => {
  const { factory, calls } = makeFactory({ probeLive: async () => true });
  const row = { generation: 1 };
  assert.equal(await factory.retireSurvivingWorker(null, row), 'skipped');
  assert.equal(await factory.retireSurvivingWorker(makeSession({ agentRole: 'lead' }), row), 'skipped');
  assert.equal(await factory.retireSurvivingWorker(makeSession({ _workerAlias: '' }), row), 'skipped');
  assert.equal(await factory.retireSurvivingWorker(makeSession(), { terminal_at: '2026-11-06T00:00:00.000Z' }), 'skipped');
  assert.equal(await factory.retireSurvivingWorker(makeSession({ _exitCode: 0 }), row), 'skipped');
  assert.equal(await factory.retireSurvivingWorker(makeSession({ _exited: true }), row), 'skipped');
  assert.equal(await factory.retireSurvivingWorker(makeSession({ _restoreDeferred: true }), row), 'skipped');
  assert.equal(await factory.retireSurvivingWorker(makeSession({ ptyProcess: null }), row), 'skipped');
  assert.equal(calls.probe.length, 0, 'none of the unchanged predicates touch the proxy');
});

// A second boot reload over the SAME session object is a no-op -- the latch is set
// before the await, so it also covers a call that arrives while the first probe is in flight.
for (const [label, probeLive] of [['retired', async () => false], ['kept', async () => true]]) {
  test(`a second call on a ${label} session -> skipped with no second probe`, async () => {
    const { factory, calls } = makeFactory({ probeLive });
    const session = makeSession();
    const row = { ctm_session_id: session.id, generation: 1 };
    const first = await factory.retireSurvivingWorker(session, row);
    assert.equal(first, label);
    const second = await factory.retireSurvivingWorker(session, row);
    assert.equal(second, 'skipped');
    assert.equal(calls.probe.length, 1, 'the proxy is asked exactly once per session object');
    assert.equal(calls.guard.length, first === 'kept' ? 1 : 0);
    assert.equal(calls.kill.length, first === 'retired' ? 1 : 0);
  });
}

test('the latch is set before the await (a concurrent second call never probes)', async () => {
  let release = null;
  const { factory, calls } = makeFactory({ probeLive: () => new Promise((resolve) => { release = resolve; }) });
  const session = makeSession();
  const row = { ctm_session_id: session.id, generation: 1 };
  const inFlight = factory.retireSurvivingWorker(session, row);
  assert.equal(session._survivorRetired, true, 'the latch is already set while the probe is pending');
  const raced = await factory.retireSurvivingWorker(session, row);
  assert.equal(raced, 'skipped');
  release(true);
  assert.equal(await inFlight, 'kept');
  assert.equal(calls.probe.length, 1);
});

// A progress guard that cannot be re-armed is reported and does not undo the keep.
test('a throwing attachProgressGuard still keeps the worker (REPORT, never a kill)', async () => {
  const factory = createBootRetire({
    getWorkerStatus: () => ({ status: 'exited' }),
    markWorkerTerminal: () => {},
    classifyFailure,
    killSessionProcess: () => { throw new Error('must not kill'); },
    readWorkerRuntime: () => null,
    failureForGeneration: () => null,
    getWorkerSession: () => null,
    probeLive: async () => true,
    attachProgressGuard: () => { throw new Error('guard exploded'); },
    readLaunchRecipe: () => RECIPE,
  });
  const session = makeSession();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let outcome;
  try { outcome = await factory.retireSurvivingWorker(session, { ctm_session_id: session.id, generation: 1 }); }
  finally { console.warn = original; }
  assert.equal(outcome, 'kept');
  assert.equal(session._workerProxyHeld, 1);
  assert.ok(warnings.some((w) => /could not re-attach the progress guard/.test(w) && /guard exploded/.test(w)), 'the failure is reported');
});

// Exit revokes by binding -- the token string when this process minted it, the
// (session, generation) binding when the boot census kept an adopted worker, nothing otherwise,
// and never a throw.
test('releaseWorkerCredential uses the token binding when this process minted the token', async () => {
  const { factory } = makeFactory();
  const revoked = [], stops = [];
  const supervisor = {
    revokeWorkerToken: (token) => { revoked.push(token); return Promise.resolve({ revoked: 1 }); },
    stopWorkerBudget: (...args) => { stops.push(args); return Promise.resolve({ accepted: true }); },
  };
  const session = { id: 'w-1', _workerToken: 'ctmw_live' };
  factory.releaseWorkerCredential(session, supervisor);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(revoked, ['ctmw_live'], 'the token is revoked exactly once');
  assert.deepEqual(stops, [], 'no budget stop for a token holder');
});

test('releaseWorkerCredential revokes the kept worker by (session, generation)', async () => {
  const { factory } = makeFactory();
  const revoked = [], stops = [];
  const supervisor = {
    revokeWorkerToken: (token) => { revoked.push(token); return Promise.resolve({}); },
    stopWorkerBudget: (...args) => { stops.push(args); return Promise.resolve({ accepted: true, revoked: 1 }); },
  };
  factory.releaseWorkerCredential({ id: 'w-kept', _workerProxyHeld: 3 }, supervisor);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(revoked, []);
  assert.equal(stops.length, 1, 'one stop per exit');
  assert.equal(stops[0][0], 'w-kept');
  assert.deepEqual(stops[0][1], { generation: 3, kind: 'worker_exited', mode: 'now', requestedBy: 'ctm-exit' });
});

test('releaseWorkerCredential calls nothing with neither binding, and never throws', async () => {
  const { factory } = makeFactory();
  const calls = [];
  const supervisor = {
    revokeWorkerToken: (t) => { calls.push(['revoke', t]); return Promise.resolve({}); },
    stopWorkerBudget: (...a) => { calls.push(['stop', ...a]); return Promise.resolve({}); },
  };
  assert.doesNotThrow(() => factory.releaseWorkerCredential({ id: 'w-none' }, supervisor));
  assert.doesNotThrow(() => factory.releaseWorkerCredential(null, supervisor));
  assert.doesNotThrow(() => factory.releaseWorkerCredential({ id: 'w-none' }, null));
  // A non-integer held generation (the token path's shape) is not a binding either.
  assert.doesNotThrow(() => factory.releaseWorkerCredential({ id: 'w-none', _workerProxyHeld: 'tok' }, supervisor));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [], 'no credential call without a binding');
});

// The record
// releaseWorkerCredential just wrote is a CREDENTIAL RELEASE, not a generation verdict. The same
// store carries genuine budget stops, so `failureForGeneration` has to tell them apart: read as a
// failure, the release turned a clean finisher into `status:"failed" code:"worker_exited"` -- a
// false failure handed to the lead.
test('a journaled credential release is not a generation failure', () => {
  // Exactly the record lib/session-create/worker-boot-retire.js#releaseWorkerCredential writes.
  const release = { generation: 3, kind: 'worker_exited', mode: 'now', requestedBy: 'ctm-exit' };
  const fromStop = { requestBudget: { stop: release, terminalCode: release.kind }, exitCode: 0 };
  assert.equal(failureForGeneration(fromStop, 3), null, 'the release is not this generation\'s failure');

  // The row-level copy alone (persistStopRecord writes terminalCode beside stop) is ignored too: a
  // reader that only has runtime_json.requestBudget.terminalCode must not invent the same failure.
  assert.equal(failureForGeneration({ requestBudget: { terminalCode: 'worker_exited' } }, 3), null,
    'the copied terminalCode alone is not a failure either');

  // A worker whose OWN evidence is a real stop still reads as failed, evidence intact -- only
  // the credential release is ignored.
  const budget = { generation: 3, kind: 'provider_request_budget', limit: 324, used: 324, unit: 'request' };
  const real = failureForGeneration({ requestBudget: { stop: budget, terminalCode: budget.kind } }, 3);
  assert.equal(real.code, 'provider_request_budget');
  assert.equal(real.class, 'budget');
  assert.equal(real.budget.limit, 324);
  assert.equal(real.budget.used, 324);

  // A legacy progressStop on the same row is untouched by the rule.
  const legacy = failureForGeneration({ progressStop: { generation: 3, terminalCode: 'worker_no_progress', limit: 20, used: 20 } }, 3);
  assert.equal(legacy.code, 'worker_no_progress');
});

test('a rejected release promise is swallowed (a dead proxy never blocks teardown)', async () => {
  const { factory } = makeFactory();
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const supervisor = {
      revokeWorkerToken: () => Promise.reject(new Error('proxy down')),
      stopWorkerBudget: () => Promise.reject(new Error('proxy down')),
    };
    assert.doesNotThrow(() => factory.releaseWorkerCredential({ id: 'w-1', _workerToken: 'ctmw_live' }, supervisor));
    assert.doesNotThrow(() => factory.releaseWorkerCredential({ id: 'w-2', _workerProxyHeld: 2 }, supervisor));
    // A supervisor that throws synchronously (a stub, or a client that fails before returning a
    // promise) is REPORTed, never thrown either.
    assert.doesNotThrow(() => factory.releaseWorkerCredential({ id: 'w-3', _workerToken: 'ctmw_live' }, { revokeWorkerToken: () => { throw new Error('sync boom'); } }));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    console.warn = originalWarn;
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'no rejection escapes the release');
  assert.ok(warnings.some((w) => /worker credential release failed/.test(w) && /sync boom/.test(w)), 'the synchronous throw is reported');
});

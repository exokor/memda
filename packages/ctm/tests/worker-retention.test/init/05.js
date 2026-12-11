'use strict';
const S = require('../state');
const bindCold = require('../parts/01-bind-cold');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');



// ---- Worker lifecycle: awake budget ----
// The progress guard's two time readers: a proxied worker's renewal reads the proxy snapshot's
// MEASURED active elapsed time, and a proxyless worker's deadline is its own OS awake clock plus
// the absolute 24 h lifetime. Every case injects its clock -- no test sleeps.
{
const { describe, it } = require('node:test');
const { createProgressGuard } = require('../../../lib/session-create/worker-progress-guard');
const { killSessionProcess } = require('../../../lib/session-class');

describe('the progress guard reads the awake clock and the proxy snapshot timing', () => {
  const ABSOLUTE_LIFETIME_MS = 24 * 60 * 60 * 1000;
  const observedGuard = ({ clock, now, snapshot, recipe = {} }) => {
    const listeners = new Set();
    const timers = [];
    const stops = [];
    const calls = { renewals: [], renewEntries: [] };
    const observer = { writerActions: 0, onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
    const guard = createProgressGuard({
      session: {}, observer, clock, now, recipe: { workerProfile: 'implementation', requestPolicy: { deadlineMs: 60000 }, ...recipe },
      writeToolCalls: () => observer.writerActions,
      ...(snapshot ? {
        proxied: true,
        // A function is read per poll, so a test can drive the LIVE proxy snapshot (a plain object
        // stays the frozen-snapshot case).
        readBudget: async () => (typeof snapshot === 'function' ? snapshot() : snapshot),
        renewLease: async (args) => { calls.renewals.push(args); return { accepted: true, lease: args.lease, limits: {} }; },
        onRenew: (entry) => calls.renewEntries.push(entry),
      } : {}),
      setTimer: (fn, ms) => { const handle = { fn, ms, unref() {} }; timers.push(handle); return handle; },
      clearTimer: () => {},
      onStop: (code, evidence) => stops.push([code, evidence]),
    });
    guard.start();
    // The guard polls off its own timer; firing the captured callback and draining microtasks is
    // the causal barrier for its reader (never a delay).
    const tick = async () => {
      await timers.at(-1).fn();
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    return { guard, observer, timers, stops, calls, tick };
  };

  it('renewal uses the snapshot\'s measured active elapsed time, not the wall delta since startedAt', async () => {
    const nowMs = 1_000_000;
    const snapshot = {
      lease: 1, leaseCeiling: 4,
      limits: { deadlineMs: 60000, maxProviderRequests: 128, maxOutputTokensTotal: 256000 },
      taskRequests: 0, taskOutputTokens: 0, startedAt: nowMs - 1000, // the wall delta alone is 1 s of 60 s
      timing: { basis: 'awake', source: 'mach_absolute_time', startedAt: nowMs - 1000, activeElapsedMs: 45000, wallElapsedMs: 1000, absoluteExpiresAt: nowMs - 1000 + ABSOLUTE_LIFETIME_MS },
    };
    const f = observedGuard({ now: () => nowMs, snapshot });
    f.observer.writerActions = 1;
    await f.tick();
    assert.deepEqual(f.calls.renewals, [{ generation: 1, lease: 2 }], '45 s of 60 s active time renews even though wall time says 1 s');
    assert.equal(f.calls.renewEntries.length, 1);
    assert.equal(f.calls.renewEntries[0].trigger, 'deadline');
    assert.equal(f.calls.renewEntries[0].evidence, 'writer_actions');
  });

  it('a legacy snapshot (no timing) keeps the wall fallback, and a low active reading never renews', async () => {
    const nowMs = 1_000_000;
    const legacy = observedGuard({ now: () => nowMs, snapshot: {
      lease: 1, leaseCeiling: 4, limits: { deadlineMs: 60000, maxProviderRequests: 128, maxOutputTokensTotal: 256000 },
      taskRequests: 0, taskOutputTokens: 0, startedAt: nowMs - 45000,
    } });
    legacy.observer.writerActions = 1;
    await legacy.tick();
    assert.deepEqual(legacy.calls.renewals, [{ generation: 1, lease: 2 }], 'a legacy snapshot still renews on now - startedAt');

    const quiet = observedGuard({ now: () => nowMs, snapshot: {
      lease: 1, leaseCeiling: 4, limits: { deadlineMs: 60000, maxProviderRequests: 128, maxOutputTokensTotal: 256000 },
      taskRequests: 0, taskOutputTokens: 0, startedAt: nowMs - 1,
      timing: { basis: 'awake', source: 'mach_absolute_time', startedAt: nowMs - 1, activeElapsedMs: 1000, wallElapsedMs: 1, absoluteExpiresAt: nowMs - 1 + ABSOLUTE_LIFETIME_MS },
    } });
    quiet.observer.writerActions = 1;
    await quiet.tick();
    assert.deepEqual(quiet.calls.renewals, [], 'an hour of wall time with no awake time is not renewal evidence either');
  });

  it('a proxyless guard spends awake time, not sleep, and stops on the absolute 24 h lifetime', async () => {
    const readings = { wall: 100_000, awake: 200 };
    const f = observedGuard({ clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' } });
    readings.wall += 60 * 60 * 1000; // the host slept for an hour
    await f.tick();
    assert.deepEqual(f.stops, [], 'host sleep spends no active allowance');
    readings.awake += 60000; // the active allowance, reached without wall time passing further
    await f.tick();
    assert.deepEqual(f.stops, [['worker_deadline_exceeded', { limit: 60000, used: 60000 }]]);

    const absoluteReadings = { wall: 100_000, awake: 200 };
    const absolute = observedGuard({ clock: { wallNow: () => absoluteReadings.wall, awakeNow: () => absoluteReadings.awake, source: 'injected' } });
    absoluteReadings.wall += ABSOLUTE_LIFETIME_MS; // a full day on the wall clock, no awake time
    await absolute.tick();
    assert.deepEqual(absolute.stops, [['worker_absolute_deadline_exceeded', { limit: ABSOLUTE_LIFETIME_MS, used: ABSOLUTE_LIFETIME_MS }]]);
  });

  it('an unreadable OS awake clock stops the guard as worker_clock_unavailable, and both new reasons may end a worker', () => {
    const f = observedGuard({ clock: { wallNow: () => 1, awakeNow: () => { throw Object.assign(new Error('no clock'), { code: 'worker_clock_unavailable' }); }, source: 'injected' } });
    assert.deepEqual(f.stops, [['worker_clock_unavailable', { limit: null, used: null }]], 'the guard names the failure instead of charging wall time');
    const session = () => ({ id: 'guard-reason-session', agentRole: 'worker', ptyProcess: { kill() {} } });
    assert.equal(killSessionProcess(session(), 'worker_clock_unavailable'), '', 'worker_clock_unavailable is a registered worker kill reason');
    assert.equal(killSessionProcess(session(), 'worker_absolute_deadline_exceeded'), '', 'worker_absolute_deadline_exceeded is a registered worker kill reason');
  });

  it('the guard renews off a LIVE snapshot, so an in-flight request still reaches 75 %', async () => {
    const { createRequestBudget, BASELINE_POLICY } = require('../../../lib/model-proxy/request-budget');
    const identity = { ctmSessionId: '5e55e5a2-5e55-49cc-8ecd-a8c6e0328d9c', generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1' };
    const readings = { wall: 1_000_000, awake: 500 };
    const budget = createRequestBudget({
      identity,
      policy: { ...BASELINE_POLICY, maxProviderRequests: 128, maxOutputTokensTotal: 256000, deadlineMs: 60000 },
      clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' },
      setTimer: () => null,
    });
    const f = observedGuard({ now: () => readings.wall, snapshot: () => budget.snapshot() });
    f.observer.writerActions = 1;
    // 45 s of the 60 s allowance, spent with NO admit and NO complete since the mint: exactly the
    // in-flight window in which the old snapshot reported a stale 0.
    readings.awake += 45000;
    await f.tick();
    assert.deepEqual(f.calls.renewals, [{ generation: 1, lease: 2 }], 'the guard renews from the live snapshot without waiting for a completion');
    assert.equal(f.calls.renewEntries.length, 1);
    assert.equal(f.calls.renewEntries[0].trigger, 'deadline');
  });

  it('a proxyless guard stops on a regressed awake reading instead of clamping it to zero', async () => {
    const readings = { wall: 100_000, awake: 1_000 };
    const f = observedGuard({ clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' } });
    readings.awake += 5_000;
    await f.tick();
    assert.deepEqual(f.stops, [], 'a forward reading spends active time normally');
    readings.awake += 1_000;
    await f.tick();
    assert.deepEqual(f.stops, []);
    readings.awake -= 500; // a regression still ABOVE the mint sample (1_000)
    await f.tick();
    assert.deepEqual(f.stops, [['worker_clock_unavailable', { limit: null, used: null }]], 'a regression is measured against the LAST VALID reading, not only the mint sample');
  });

  it('a proxyless guard stops on a nonfinite or unsafe awake reading instead of clamping it', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1500.5, -1]) {
      const readings = { wall: 100_000, awake: 1_000 };
      const f = observedGuard({ clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' } });
      readings.awake = bad;
      await f.tick();
      assert.deepEqual(f.stops, [['worker_clock_unavailable', { limit: null, used: null }]], `an awake reading of ${String(bad)} stops the worker`);
    }
  });

  it('a PROXIED guard never resolves, samples or enforces a local clock (the proxy snapshot is its only time authority)', async () => {
    const snapshot = {
      lease: 1, leaseCeiling: 4,
      limits: { deadlineMs: 60000, maxProviderRequests: 128, maxOutputTokensTotal: 256000 },
      taskRequests: 0, taskOutputTokens: 0, startedAt: 1_000_000,
      timing: { basis: 'awake', source: 'injected', startedAt: 1_000_000, activeElapsedMs: 45000, wallElapsedMs: 0, absoluteExpiresAt: 1_000_000 + ABSOLUTE_LIFETIME_MS },
    };
    const calls = { wall: 0, awake: 0 };
    const f = observedGuard({
      snapshot,
      // A local clock that would stop any worker that owned one: a proxied guard must never read it.
      clock: {
        wallNow: () => { calls.wall += 1; throw new Error('a proxied guard must not read a local wall clock'); },
        awakeNow: () => { calls.awake += 1; throw new Error('a proxied guard must not read a local awake clock'); },
        source: 'injected',
      },
    });
    f.observer.writerActions = 1;
    await f.tick();
    assert.deepEqual(f.stops, [], 'an unreadable local clock can never stop a proxied worker');
    assert.deepEqual(calls, { wall: 0, awake: 0 }, 'no local clock was resolved or sampled');
    assert.deepEqual(f.calls.renewals, [{ generation: 1, lease: 2 }], 'the renewal still comes from the proxy snapshot timing');
    assert.equal(f.calls.renewEntries.length, 1);
  });

  it('a proxyless guard tolerates a backwards WALL step (it only moves absolute expiry), while an awake regression still stops', async () => {
    const readings = { wall: 100_000_000, awake: 1_000 };
    const f = observedGuard({ clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' } });
    readings.wall += 5 * 60 * 1000;
    readings.awake += 1_000;
    await f.tick();
    assert.deepEqual(f.stops, [], 'a forward reading spends active time normally');
    readings.wall -= 60 * 60 * 1000; // an NTP correction: the epoch steps BACK, the awake clock keeps running
    readings.awake += 1_000;
    await f.tick();
    assert.deepEqual(f.stops, [], 'a wall correction is legal: it can move absolute expiry, it never stops the worker');

    // The absolute lifetime still follows the (clamped) wall epoch.
    const absoluteReadings = { wall: 100_000_000, awake: 1_000 };
    const absolute = observedGuard({ clock: { wallNow: () => absoluteReadings.wall, awakeNow: () => absoluteReadings.awake, source: 'injected' } });
    absoluteReadings.wall -= 60 * 60 * 1000; // a backwards step right after start
    await absolute.tick();
    assert.deepEqual(absolute.stops, [], 'a backwards wall step is not a clock fault');
    absoluteReadings.wall += ABSOLUTE_LIFETIME_MS + 60 * 60 * 1000; // the epoch then passes the 24 h horizon
    await absolute.tick();
    assert.deepEqual(absolute.stops, [['worker_absolute_deadline_exceeded', { limit: ABSOLUTE_LIFETIME_MS, used: ABSOLUTE_LIFETIME_MS }]],
      'absolute expiry follows the wall epoch, and the rolled-back hour is simply spent again');
  });
});

// ── worker lifecycle: awake budget ──────
// A generation that has entered finalizing can never renew its lease, so the guard must stop ASKING:
// without this, every budget tick would re-attempt a renewal the proxy has already refused and pay
// for an owned-path fingerprint capture while the admitted final response streams. Polling continues,
// because only a `stop` on the snapshot ends a worker -- phase 'finalizing' is never a stop.
describe('the progress guard stops renewing once the proxy reports finalizing', () => {
  const NOW = 1_000_000;
  const SNAPSHOT = (phase) => ({
    phase, lease: 1, leaseCeiling: 4,
    // 128/128 task requests: comfortably past the 75 % renewal trigger, so ONLY the phase can be
    // what prevents the renewal below.
    limits: { deadlineMs: 60000, maxProviderRequests: 128, maxOutputTokensTotal: 256000 },
    taskRequests: 128, taskOutputTokens: 0, reservedOutputTokens: 0, startedAt: NOW, stop: null,
  });
  const build = (phase) => {
    const timers = [];
    const calls = { renewals: [], captures: 0, stops: [] };
    let snapshot = SNAPSHOT(phase);
    // `ownedPaths` is a TOP-LEVEL guard option -- createProgressGuard reads it from its own options,
    // never off the recipe -- and the Bash count starts at the seed and is advanced afterwards: both
    // are what the owned-path fingerprint renewal actually compares (bash > checkpoint.bash and
    // ownedPaths.length > 0). A fixture with the paths buried in the recipe, or with a bash count
    // that never moves, can never show a changed fingerprint, so it cannot prove the control.
    let bash = 0;
    const guard = createProgressGuard({
      session: {}, observer: { writerActions: 0, bashCalls: 0, onEvent: () => () => {} },
      now: () => NOW,
      recipe: { workerProfile: 'implementation', requestPolicy: { deadlineMs: 60000 } },
      ownedPaths: ['a.js'],
      writeToolCalls: () => 0,
      bashCalls: () => bash, // Bash ran, so only the owned-path fingerprint can be the progress evidence
      pendingShellCalls: () => 0,
      proxied: true,
      readBudget: async () => snapshot,
      renewLease: async (args) => { calls.renewals.push(args); return { accepted: true, lease: args.lease, limits: {} }; },
      captureFingerprint: async () => { calls.captures += 1; return `fp-${calls.captures}`; },
      onBudgetStop: (stopped) => calls.stops.push(stopped.stop.kind),
      generation: 1,
      budgetTickMs: 15000,
      setTimer: (fn, ms) => { const handle = { fn, ms, unref() {} }; timers.push(handle); return handle; },
      clearTimer: () => {},
    });
    guard.start(NOW);
    return { guard, timers, calls, worked: () => { bash += 5; }, setSnapshot: (next) => { snapshot = next; } };
  };
  // One event-loop barrier. The seed capture and the poll -> renew chain are entirely promise-driven,
  // and the microtask queue is drained completely before a macrotask callback runs, so awaiting this
  // once is a deterministic "everything already queued has run" -- not a loop of probes, not a sleep.
  const barrier = () => new Promise((resolve) => setImmediate(resolve));
  const tick = async (f) => { f.timers.at(-1).fn(); await barrier(); };

  it('a working snapshot renews and captures a fingerprint (the fixture can do it), a finalizing one does neither', async () => {
    const working = build('working');
    await barrier(); // the start-time seed capture lands before the first poll
    assert.equal(working.calls.captures, 1, 'one seed capture, taken before any snapshot was read');
    working.worked(); // the worker ran Bash after the seed: the owned-path fingerprint can now differ
    await tick(working);
    assert.deepEqual(working.calls.renewals, [{ generation: 1, lease: 2 }], 'the control: a working snapshot at 100 % of the request cap renews');
    assert.equal(working.calls.captures, 2, 'and the renewal cost exactly one CHANGED owned-path fingerprint capture');

    const finalizing = build('finalizing');
    await barrier();
    assert.equal(finalizing.calls.captures, 1, 'exactly one seed capture at start (before any snapshot is read)');
    finalizing.worked(); // the SAME progress the control showed: only the phase differs
    for (let i = 0; i < 3; i += 1) {
      await tick(finalizing);
      assert.deepEqual(finalizing.calls.renewals, [], `tick ${i + 1}: no renewal is attempted after finalizing`);
      assert.equal(finalizing.calls.captures, 1, `tick ${i + 1}: and no fingerprint is captured on the way`);
      assert.deepEqual(finalizing.calls.stops, [], 'finalizing alone never stops the worker');
    }

    // The poll keeps watching for a TRUE hard stop -- the admitted final response survives the phase,
    // not a real stop record.
    const stopped = { ...SNAPSHOT('finalizing'), stop: { kind: 'provider_output_budget', limit: 256000, used: 256000 } };
    finalizing.setSnapshot(stopped);
    await tick(finalizing);
    assert.deepEqual(finalizing.calls.stops, ['provider_output_budget'], 'a stop record still ends the worker');
    assert.deepEqual(finalizing.calls.renewals, []);
    assert.equal(finalizing.calls.captures, 1, 'a true stop costs no fingerprint either');

    // Both guards stop watching: no timer, no subscription and no capture outlives the test.
    working.guard.stop();
    finalizing.guard.stop();
  });
});
}

// The idempotent read repair a lead-facing
// reader calls before it answers -- a worker whose process exited while its row lost the exit-time
// stamp is repaired from durable evidence (a report file, or no live session at all).
test('Read repair: an exited worker with a report and an unstamped row is retired from the report', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    bindCold.writeReport(dataDir, id);
    const session = bindCold.makeWorkerSession({ exitCode: 0 });
    session.id = id;
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));

    assert.equal(S.delegateWorker.repairExitedWorkerRow(id), 'retired');
    // The stamp is durable once the fire-and-forget journal catches up.
    await S.delegateWorker._terminalJournalSettled();
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_status, 'report_ready');
    assert.ok(row.terminal_at, 'the row carries a terminal_at stamp');
    assert.ok(row.hidden_at === '', 'a repair never hides the row');
  });
});

test('Read repair: no live session and a report on disk is repaired as lost, stamped report_ready', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    bindCold.writeReport(dataDir, id);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] }));

    assert.equal(S.delegateWorker.repairExitedWorkerRow(id), 'lost');
    await S.delegateWorker._terminalJournalSettled();
    assert.equal(db.getWorkerSession(id).terminal_status, 'report_ready');
  });
});

test('Read repair: a live process is never repaired and its row is untouched', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    bindCold.writeReport(dataDir, id);
    const session = bindCold.makeWorkerSession({ exitCode: null });
    session.id = id;
    const updates = [];
    const realUpdate = db.updateWorkerSession.bind(db);
    db.updateWorkerSession = (workerId, patch) => { updates.push([workerId, patch]); return realUpdate(workerId, patch); };
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));

    assert.equal(S.delegateWorker.repairExitedWorkerRow(id), null);
    assert.deepEqual(updates, [], 'a live process writes nothing');
    assert.equal(db.getWorkerSession(id).terminal_at, '', 'the row stays unstamped');
  });
});

test('Read repair: an already-stamped row is a no-op -- updateWorkerSession is never called', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    bindCold.writeReport(dataDir, id);
    Object.assign(db.rows.get(id), { terminal_at: '2026-10-26T00:00:00.000Z', terminal_status: 'report_ready' });
    const session = bindCold.makeWorkerSession({ exitCode: 0 });
    session.id = id;
    const updates = [];
    db.updateWorkerSession = (workerId, patch) => { updates.push([workerId, patch]); return true; };
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));

    assert.equal(S.delegateWorker.repairExitedWorkerRow(id), null);
    assert.deepEqual(updates, [], 'an idempotent repair writes nothing');
  });
});

test('Read repair: a hidden row is a no-op even with a dead process and an unstamped terminal_at', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
    bindCold.writeReport(dataDir, id);
    Object.assign(db.rows.get(id), { hidden_at: '2026-10-26T00:00:00.000Z' });
    const session = bindCold.makeWorkerSession({ exitCode: 0 });
    session.id = id;
    const updates = [];
    db.updateWorkerSession = (workerId, patch) => { updates.push([workerId, patch]); return true; };
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));

    assert.equal(S.delegateWorker.repairExitedWorkerRow(id), null);
    assert.deepEqual(updates, []);
    assert.equal(db.getWorkerSession(id).terminal_at, '');
  });
});

// ---- Followup (physical source input ownership) ----------------------------------------------
// Six physical AST reads consume three product files; expanding the one literal for-of gives
// seven concrete reads. The first init retains the original three family-wide pins, and the
// two moved readers also own their inputs locally. Generated temporary reads are not this corpus.
require('node:test').test('Input ownership: the entry declares exactly the product files its emitted readers read', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const FRAGMENT = 'worker-retention.test';
  const READER_RELS = ["worker-retention.test.js", "worker-retention.test/init/01.js", "worker-retention.test/init/02.js", "worker-retention.test/init/03.js", "worker-retention.test/init/04.js", "worker-retention.test/init/05.js", "worker-retention.test/parts/01-bind-cold.js", "worker-retention.test/state.js"];
  const BINDING_OWNERS = {};
  const EXPECTED_READ_SITES = 6;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit, parent = null) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, parent);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit, node);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  const parents = new WeakMap();
  const nodeOwners = new WeakMap();
  for (const relPath of READER_RELS) {
    const ast = acorn.parse(readSource(relPath).split('// ---- Followup')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    walk(ast, (node, parent) => { parents.set(node, parent); nodeOwners.set(node, ast); });
    asts.set(relPath, ast);
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  const forwardedRequireWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      const chain = [];
      let base = target;
      while (base && base.type === 'MemberExpression') {
        chain.unshift(base.computed ? base.property.value : base.property.name);
        base = base.object;
      }
      if (base && base.type === 'Identifier' && base.name === 'S' && chain[0] === '__require') {
        assert.ok(chain.length === 1 && node.type === 'AssignmentExpression' && node.operator === '='
          && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
        'the forwarded require and its resolve method cannot be overwritten');
        forwardedRequireWrites.push({ relPath, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
      if (node.type === 'CallExpression') assert.ok(!node.arguments.some((argument) => argument.type === 'Identifier' && argument.name === 'S'),
        'the state object does not escape to an opaque mutator');
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(forwardedRequireWrites, [{ relPath: `${FRAGMENT}.js`, rhs: 'require' }],
    'only the entry captures its own lexical require');
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's unique immutable Program/suite aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.ok(name !== 'require' && name !== '__dirname', `${relPath} cannot shadow a lexical CJS anchor`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require' && target.name !== '__dirname', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && property === 'join'),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    const aliasScopes = new Map();
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.ok(declarations.length > 0, `${relPath} binds ${name}`);
      if (name === 'S') assert.equal(declarations.length, 1, `${relPath} has one unshadowed state import`);
      const owners = [];
      for (const binding of declarations) {
        const declaration = parents.get(binding);
        const scope = declaration && parents.get(declaration);
        assert.ok(binding.type === 'VariableDeclarator' && declaration && declaration.type === 'VariableDeclaration'
          && declaration.kind === 'const' && scope && ['Program', 'BlockStatement'].includes(scope.type)
          && scope.body.includes(declaration), `${relPath} binds ${name} as a const in its actual scope`);
        if (name === 'S') assert.equal(scope.type, 'Program');
        else assert.ok(moduleAlias(binding, fsAliases.has(name) ? 'node:fs' : 'node:path')
          || moduleAlias(binding, fsAliases.has(name) ? 'fs' : 'path'), `${relPath} binds the whole builtin, never a shadow value`);
        owners.push({ declaration, scope });
      }
      aliasScopes.set(name, owners);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases, aliasScopes };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  const assertAliasUse = (name, node) => {
    const owners = nodeOwners.get(node).info.aliasScopes.get(name) || [];
    let scope = node;
    while (scope) {
      const bindings = owners.filter((owner) => owner.scope === scope);
      if (bindings.length) {
        assert.equal(bindings.length, 1, `${name} has one nearest lexical binding`);
        assert.ok(bindings[0].declaration.end <= node.start, `${name} is initialized before this read site`);
        return;
      }
      scope = parents.get(scope);
    }
    assert.fail(`${name} is not visible at this actual reader`);
  };

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    assertAliasUse(node.callee.object.name, node);
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property.name === 'resolve' && node.callee.object.type === 'MemberExpression'
      && !node.callee.object.computed && node.callee.object.property.name === '__require'
      && node.callee.object.object.type === 'Identifier' && node.callee.object.object.name === 'S') {
      assert.ok(node.arguments.length === 1 && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string');
      const resolved = require('node:module').createRequire(entryAbs).resolve(node.arguments[0].value);
      return { segments: [path.relative(testsDir, resolved)], dynamicArgs: [] };
    }

    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  // File-size cap: main's server.js split retargets a product read through
  // tests/helpers/source-slice.js `readLogicalSource('<repo-relative entry>')`, which yields the
  // entry's pre-split program (the loader plus every emitted part). It replaces one raw anchored
  // read of that entry, so it is ONE anchored concrete site for the same declared product file --
  // the same read spec tools/test-impact-graph.js v15+ records for it. Recognised by resolving the
  // inline require through the canonical resolver, never by the callee's spelling alone.
  const SOURCE_SLICE_HELPER = path.join(testsDir, 'helpers', 'source-slice.js');
  const testsRepoRel = path.relative(repoRoot, testsDir).split(path.sep).join('/');
  const logicalReadTarget = (node, fromRelPath) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.type !== 'Identifier' || node.callee.property.name !== 'readLogicalSource') return null;
    const object = node.callee.object;
    assert.equal(object.type === 'CallExpression' && object.callee.type === 'Identifier' && object.callee.name === 'require'
      && object.arguments.length === 1 && object.arguments[0].type === 'Literal', true,
    `${fromRelPath} must read the logical source through an inline require`);
    assert.equal(graphLib.resolveSpecifier(path.join(testsDir, fromRelPath), object.arguments[0].value, repoRoot, graphLib.DEFAULT_ROOTS),
      SOURCE_SLICE_HELPER, `${fromRelPath} must read through tests/helpers/source-slice.js`);
    const entry = node.arguments[0];
    assert.equal(entry.type === 'Literal' && typeof entry.value === 'string', true,
      `${fromRelPath} must name its logical entry with a literal`);
    return path.posix.relative(testsRepoRel, entry.value);
  };

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  let concreteReadSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    walk(ast, (node) => {
      const logicalTarget = logicalReadTarget(node, relPath);
      if (logicalTarget !== null) { readSites += 1; concreteReadSites += 1; inputs.add(logicalTarget); return; }
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      const object = node.callee.object;
      const inlineFs = object.type === 'CallExpression' && object.callee.type === 'Identifier'
        && object.callee.name === 'require' && object.arguments.length === 1
        && object.arguments[0].type === 'Literal' && ['fs', 'node:fs'].includes(object.arguments[0].value);
      if (!inlineFs && (object.type !== 'Identifier' || !fsAliases.has(object.name))) return;
      if (!inlineFs) assertAliasUse(object.name, node);
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); concreteReadSites += 1; return; }
      let loop = parents.get(node);
      while (loop && loop.type !== 'ForOfStatement') {
        assert.ok(!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(loop.type),
          'a dynamic filename stays in its own for-of body');
        loop = parents.get(loop);
      }
      assert.ok(loop && loop.left.type === 'VariableDeclaration' && loop.left.kind === 'const'
        && loop.left.declarations.length === 1 && loop.left.declarations[0].id.type === 'Identifier'
        && loop.body.type === 'ExpressionStatement' && loop.right.type === 'ArrayExpression',
      'the dynamic filename is bound by this actual literal for-of');
      assert.deepEqual(join.dynamicArgs, [loop.left.declarations[0].id.name]);
      const operand = node.arguments[0];
      assert.ok(operand.type === 'CallExpression' && operand.arguments.at(-1).type === 'Identifier'
        && operand.arguments.at(-1).name === loop.left.declarations[0].id.name, 'the loop filename is the final segment of this actual read');
      for (const value of loop.right.elements) {
        assert.ok(value && value.type === 'Literal' && typeof value.value === 'string');
        inputs.add(path.posix.join(...join.segments, value.value));
        concreteReadSites += 1;
      }
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  assert.equal(concreteReadSites, 7, 'the literal loop expands to two concrete product reads');
  assert.equal(derived.length, 3);
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const logicalInputs = require('../../helpers/logical-read-entry').logicalInputContract({
    root: repoRoot, testsRepoRel: path.relative(repoRoot, testsDir).split(path.sep).join('/'), logicalTargets: derived,
  });
  const declaredOf = relPath => logicalInputs.declaredOf(path.join(testsDir, relPath));
  const entryDeclared = declaredOf(`${FRAGMENT}.js`);
  assert.deepEqual(entryDeclared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath);
    const ownDerived = perFileDerived.get(relPath) || [];
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(derived.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    if (relPath === `${FRAGMENT}/init/01.js`) {
      assert.deepEqual(own, entryDeclared, 'the first init preserves its inherited complete family pins');
    } else if (ownDerived.length > 0) assert.deepEqual(own, ownDerived, `${relPath} must declare exactly the product files it reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = derived.map(toRepoRel);
  const physicalAssetRels = [...new Set(READER_RELS.flatMap(relPath =>
    logicalInputs.physicalOf(path.join(testsDir, relPath))).map(toRepoRel))]
    .filter(relPath => !assetRels.includes(relPath));
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic.
  for (const relPath of [...assetRels, ...physicalAssetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  for (const assetRel of physicalAssetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// canonical physical input mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the digest through the declared owned family`);
    const removed = new Map(world); removed.delete(assetRel);
    assert.notEqual(digestOf(removed), base, `${assetRel} cannot disappear without changing the digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of [...assetRels, ...physicalAssetRels]) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});

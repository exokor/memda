'use strict';

// evacuate a host whose libuv pool is dead -- evacuate first, revive second,
// never keep -- and the BOOT half that feeds reconcile's adopted-host snapshots
// into the same ledger. Every collaborator is a fake here (manager, handoffHost,
// reviveUnresponsiveHost, recordSessionDiagnostic, hostHealth), so this suite
// proves the decision table, the boot helper's skip set, and the
// single-flight/logging/diagnostic contracts with no real host, plus
// the _routeAdoptedFrame ingress hop a stalled ADOPTED host's frame needs. The
// real-pool integration proof is tests-integration/pool-threadpool-evacuation.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createEvacuateStalledHost, evacuateStalledAdoptedHosts } = require('../lib/host-threadpool-evacuation');
const { runUpgradePendingHandoffs } = require('../lib/host-handoff-orchestrator');
const { SessionHostManager } = require('../lib/session-host-manager');

const VERDICT = { oldestPendingMs: 3497662, stalledForMs: 3500000 };

function makeManager({ sessions = [], compat = [['pool-90899', { reason: 'upgrade-pending' }]] } = {}) {
  const hosts = new Map();
  for (const [sessionId, hostId, closed = false] of sessions) hosts.set(sessionId, { _hostId: hostId, closed, _adopted: true });
  return { hosts, dataDir: '/nonexistent-data-dir', hostCompatibility: new Map(compat) };
}

function makeHarness({ handoffResult = { ok: true, attempted: true }, handoffImpl = null, reviveResult = 'killed', hostHealth = null } = {}) {
  const handoffCalls = [];
  const reviveCalls = [];
  const diagnostics = [];
  const logs = [];
  const manager = makeManager({ sessions: [['sess-a', 'pool-90899'], ['sess-b', 'pool-90899'], ['sess-other', 'pool-1'], ['sess-closed', 'pool-90899', true]] });
  const evacuateStalledHost = createEvacuateStalledHost({
    manager,
    handoffHost: async (mgr, hostId, opts) => {
      handoffCalls.push({ mgr, hostId, opts });
      if (handoffImpl) return handoffImpl(mgr, hostId, opts);
      return handoffResult;
    },
    reviveUnresponsiveHost: async (hostId, verdict) => { reviveCalls.push({ hostId, verdict }); return reviveResult; },
    recordSessionDiagnostic: (sessionId, kind, details) => diagnostics.push({ sessionId, kind, details }),
    hostHealth,
    log: (line) => logs.push(line),
  });
  return { evacuateStalledHost, manager, handoffCalls, reviveCalls, diagnostics, logs };
}

describe('createEvacuateStalledHost', () => {
  it('a successful handoff reports evacuated and never revives', async () => {
    const h = makeHarness({ handoffResult: { ok: true, attempted: true, successorHostId: 'pool-1' } });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'evacuated');
    assert.equal(h.handoffCalls.length, 1, 'exactly one handoff attempt (never handoffHostWithRetry)');
    assert.equal(h.handoffCalls[0].opts.reason, 'evacuate-threadpool');
    assert.equal(h.handoffCalls[0].mgr, h.manager);
    assert.equal(h.reviveCalls.length, 0, 'a successful evacuation must not kill the host');
    assert.deepEqual(h.logs, ['[host-evacuate] host=pool-90899 outcome=evacuated reason=- sessions=2 oldestPendingMs=3497662']);
  });

  it('an attempted-and-failed handoff revives once with the threadpool stall shape', async () => {
    const h = makeHarness({ handoffResult: { ok: false, attempted: true, reason: 'successor-dial-timeout' } });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'revived');
    assert.equal(h.reviveCalls.length, 1);
    assert.equal(h.reviveCalls[0].hostId, 'pool-90899');
    assert.deepEqual(h.reviveCalls[0].verdict, { misses: 0, stall: { op: 'threadpool', sessionId8: '', durationMs: 3497662 } });
    assert.equal(h.handoffCalls.length, 1, 'a failed evacuation never retries the handoff itself');
    assert.deepEqual(h.logs, ['[host-evacuate] host=pool-90899 outcome=revived reason=successor-dial-timeout sessions=2 oldestPendingMs=3497662']);
  });

  it('a crash-capped revive reports capped', async () => {
    const h = makeHarness({ handoffResult: { ok: false, attempted: true, reason: 'adopted-set-mismatch' }, reviveResult: 'capped' });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'capped');
    assert.equal(h.reviveCalls.length, 1);
  });

  it('an unattempted handoff (no-control-connection) still revives', async () => {
    const h = makeHarness({ handoffResult: { ok: false, attempted: false, reason: 'no-control-connection' } });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'revived');
    assert.equal(h.reviveCalls.length, 1, 'no control connection means no evacuation is possible -- the terminal path runs');
    assert.equal(h.logs[0], '[host-evacuate] host=pool-90899 outcome=revived reason=no-control-connection sessions=2 oldestPendingMs=3497662');
  });

  it('owner-recovery-pending defers and re-arms the ledger episode', async () => {
    const resets = [];
    const hostHealth = { resetThreadpoolEpisode: (hostId) => resets.push(hostId) };
    const h = makeHarness({ handoffResult: { ok: false, attempted: false, reason: 'owner-recovery-pending' }, hostHealth });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'deferred');
    assert.deepEqual(resets, ['pool-90899'], 'a deferred evacuation must let the next stalled frame re-decide');
    assert.equal(h.reviveCalls.length, 0, 'the owner is still recovering -- nothing to kill');
    assert.equal(h.logs[0], '[host-evacuate] host=pool-90899 outcome=deferred reason=owner-recovery-pending sessions=2 oldestPendingMs=3497662');
  });

  it('successor-lost-after-release reports lost and does NOT revive', async () => {
    const h = makeHarness({ handoffResult: { ok: false, attempted: true, reason: 'successor-lost-after-release' } });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'lost');
    assert.equal(h.reviveCalls.length, 0, 'the orchestrator already declared this host dead');
    assert.equal(h.logs[0], '[host-evacuate] host=pool-90899 outcome=lost reason=successor-lost-after-release sessions=2 oldestPendingMs=3497662');
  });

  it('a handoffHost that throws is reported and treated as a failed attempt (revive)', async () => {
    const h = makeHarness({ handoffImpl: () => { throw new Error('handoff exploded'); } });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'revived');
    assert.equal(h.reviveCalls.length, 1);
    assert.equal(h.logs.length, 2);
    assert.match(h.logs[0], /\[host-evacuate-error\] host=pool-90899 handoffHost threw: handoff exploded/);
    assert.equal(h.logs[1], '[host-evacuate] host=pool-90899 outcome=revived reason=- sessions=2 oldestPendingMs=3497662');
  });

  it('a rejected handoffHost promise is treated the same way', async () => {
    const h = makeHarness({ handoffImpl: async () => { throw new Error('async rejection'); } });
    assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), 'revived');
    assert.equal(h.reviveCalls.length, 1);
  });

  it('two concurrent calls for one host share a single handoff', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const h = makeHarness({ handoffImpl: async () => { await gate; return { ok: true, attempted: true }; } });
    const first = h.evacuateStalledHost('pool-90899', VERDICT);
    const second = h.evacuateStalledHost('pool-90899', VERDICT);
    assert.equal(h.handoffCalls.length, 1, 'single-flight: the second frame joins the first call');
    release();
    assert.deepEqual(await Promise.all([first, second]), ['evacuated', 'evacuated']);
    assert.equal(h.logs.length, 1, 'the shared call logs one line, not two');

    // ...and the single-flight entry is cleared on settle, so a LATER frame starts a new call.
    await h.evacuateStalledHost('pool-90899', VERDICT);
    assert.equal(h.handoffCalls.length, 2, 'the in-flight entry must be deleted on settle');
  });

  it('an empty hostId is unknown-host and touches nothing', async () => {
    const h = makeHarness();
    assert.equal(await h.evacuateStalledHost('', VERDICT), 'unknown-host');
    assert.equal(await h.evacuateStalledHost(null, VERDICT), 'unknown-host');
    assert.equal(h.handoffCalls.length, 0);
    assert.equal(h.reviveCalls.length, 0);
    assert.deepEqual(h.logs, []);
  });

  it('one host-evacuate diagnostic per routed session, and no staleHost write in any branch', async () => {
    const cases = [
      ['evacuated', { ok: true, attempted: true }],
      ['revived', { ok: false, attempted: true, reason: 'release-timeout' }],
      ['deferred', { ok: false, attempted: false, reason: 'owner-recovery-pending' }],
      ['lost', { ok: false, attempted: true, reason: 'successor-lost-after-release' }],
    ];
    for (const [expected, handoffResult] of cases) {
      const h = makeHarness({ handoffResult });
      assert.equal(await h.evacuateStalledHost('pool-90899', VERDICT), expected);
      assert.deepEqual(h.diagnostics.map((d) => d.sessionId), ['sess-a', 'sess-b'], `${expected}: only this host's open sessions`);
      for (const d of h.diagnostics) {
        assert.equal(d.kind, 'host-evacuate');
        assert.deepEqual(d.details, { hostId: 'pool-90899', outcome: expected, reason: handoffResult.reason || null, oldestPendingMs: 3497662 });
      }
      assert.equal(h.manager.hostCompatibility.get('pool-90899').staleHost, undefined, `${expected}: a stalled host is never marked stale`);
    }
  });

  it('a verdict without oldestPendingMs revives with durationMs 0 and logs 0', async () => {
    const h = makeHarness({ handoffResult: { ok: false, attempted: false, reason: 'no-data-dir' } });
    assert.equal(await h.evacuateStalledHost('pool-90899', undefined), 'revived');
    assert.equal(h.reviveCalls[0].verdict.stall.durationMs, 0);
    assert.equal(h.logs[0], '[host-evacuate] host=pool-90899 outcome=revived reason=no-data-dir sessions=2 oldestPendingMs=0');
  });
});

// The
// manager's OWN pool -- forked this boot, never adopted -- has adapters with no
// `_hostId` at all (`_pooled` true, mapped to hostId by the manager's own
// `hostIdForSession`), so the `_hostId === hostId` scan found none of them and
// the live incident logged `sessions=0` for a 24-session host (04:42:55.052Z).
describe('createEvacuateStalledHost own-pool sessions', () => {
  const OWN_POOL_HOST_ID = 'pool-77841';

  // The production own-pool adapter shape: pooled, no `_hostId`, no `_adopted`.
  function ownPoolHarness({ pooled = 24, otherAdopted = 0, handoffResult = { ok: true, attempted: true } } = {}) {
    const handoffCalls = [];
    const reviveCalls = [];
    const diagnostics = [];
    const logs = [];
    const hosts = new Map();
    const ownSessionIds = [];
    for (let i = 0; i < pooled; i += 1) {
      const sessionId = `own-${String(i).padStart(2, '0')}`;
      ownSessionIds.push(sessionId);
      hosts.set(sessionId, { _pooled: true, closed: false });
    }
    for (let i = 0; i < otherAdopted; i += 1) {
      hosts.set(`adopted-${i}`, { _hostId: 'pool-1234', closed: false, _adopted: true }); // a DIFFERENT host
    }
    const manager = { hosts, dataDir: '/nonexistent-data-dir', _poolHostId: OWN_POOL_HOST_ID, hostCompatibility: new Map() };
    const evacuateStalledHost = createEvacuateStalledHost({
      manager,
      handoffHost: async (mgr, hostId, opts) => { handoffCalls.push({ mgr, hostId, opts }); return handoffResult; },
      reviveUnresponsiveHost: async (hostId, verdict) => { reviveCalls.push({ hostId, verdict }); return 'killed'; },
      recordSessionDiagnostic: (sessionId, kind, details) => diagnostics.push({ sessionId, kind, details }),
      log: (line) => logs.push(line),
    });
    return { evacuateStalledHost, manager, ownSessionIds, handoffCalls, reviveCalls, diagnostics, logs };
  }

  it('the [host-evacuate] log counts the own pool\'s sessions (the 24-vs-0 bug)', async () => {
    const h = ownPoolHarness({ pooled: 24 });
    assert.equal(await h.evacuateStalledHost(OWN_POOL_HOST_ID, { oldestPendingMs: 5394 }), 'evacuated');
    assert.equal(h.handoffCalls.length, 1);
    assert.equal(h.handoffCalls[0].hostId, OWN_POOL_HOST_ID, 'the own pool\'s own hostId is what the handoff is asked for');
    assert.equal(h.handoffCalls[0].opts.reason, 'evacuate-threadpool');
    assert.equal(h.logs[0], '[host-evacuate] host=pool-77841 outcome=evacuated reason=- sessions=24 oldestPendingMs=5394');
    assert.equal(h.diagnostics.length, 24, 'one host-evacuate diagnostic per own-pool session');
  });

  it('a pool session named by the verdict is counted once, and another host\'s sessions never are', async () => {
    // Mid-handoff shape: the adapter already carries this pool's hostId (repoint) -- one session, one count.
    const h = ownPoolHarness({ pooled: 2, otherAdopted: 3 });
    h.manager.hosts.get('own-00')._hostId = OWN_POOL_HOST_ID;
    assert.equal(await h.evacuateStalledHost(OWN_POOL_HOST_ID, VERDICT), 'evacuated');
    assert.equal(h.logs[0], '[host-evacuate] host=pool-77841 outcome=evacuated reason=- sessions=2 oldestPendingMs=3497662');
    assert.deepEqual(h.diagnostics.map((d) => d.sessionId), ['own-00', 'own-01']);
  });

  it('an ADOPTED host\'s count is unchanged by the own-pool scan', async () => {
    const h = ownPoolHarness({ pooled: 5, otherAdopted: 2 });
    assert.equal(await h.evacuateStalledHost('pool-1234', VERDICT), 'evacuated');
    assert.equal(h.logs[0], '[host-evacuate] host=pool-1234 outcome=evacuated reason=- sessions=2 oldestPendingMs=3497662');
    assert.deepEqual(h.diagnostics.map((d) => d.sessionId), ['adopted-0', 'adopted-1']);
  });
});

// The boot escalation. Reconcile adopts a surviving host, this
// feeds its state-reply threadpool snapshot to the ledger, and the ids the ledger
// already verdicts evacuate are returned so the upgrade pass skips them.
describe('evacuateStalledAdoptedHosts', () => {
  function bootHarness({ verdicts = {}, owned = () => true, evacuateImpl = null } = {}) {
    const recordCalls = [];
    const evacuateCalls = [];
    const logs = [];
    return {
      recordCalls, evacuateCalls, logs,
      hostHealth: { recordThreadpool: (id, snap) => { recordCalls.push([id, snap]); return verdicts[id] || null; } },
      ownsHostId: owned,
      evacuateStalledHost: (id, verdict) => {
        evacuateCalls.push([id, verdict]);
        return evacuateImpl ? evacuateImpl(id, verdict) : Promise.resolve('evacuated');
      },
      log: (line) => logs.push(line),
    };
  }

  const run = (h, threadpoolByHostId) => evacuateStalledAdoptedHosts({
    hostHealth: h.hostHealth, evacuateStalledHost: h.evacuateStalledHost,
    threadpoolByHostId, ownsHostId: h.ownsHostId, log: h.log,
  });

  it('a stalled adopted host is in the skip set and is evacuated exactly once', async () => {
    const h = bootHarness({ verdicts: { 'pool-1': VERDICT } });
    const skip = run(h, new Map([['pool-1', { state: 'stalled', oldestPendingMs: 3497662 }]]));
    assert.deepEqual([...skip], ['pool-1']);
    assert.deepEqual(h.recordCalls, [['pool-1', { state: 'stalled', oldestPendingMs: 3497662 }]]);
    assert.equal(h.evacuateCalls.length, 1, 'evacuation starts immediately (never awaited)');
    assert.equal(h.evacuateCalls[0][0], 'pool-1');
    assert.equal(h.evacuateCalls[0][1], VERDICT);
    await new Promise(setImmediate);
    assert.deepEqual(h.logs, [], 'a successful evacuation logs nothing here');
  });

  it('a state reply with no threadpool (or a shapeless one) keeps today\'s path -- not in the set, ledger untouched', async () => {
    const h = bootHarness();
    const skip = run(h, new Map([
      ['pool-2', null], ['pool-3', undefined], ['pool-4', {}], ['pool-5', { state: 'unknown' }], ['', { state: 'stalled', oldestPendingMs: 60000 }],
    ]));
    assert.equal(skip.size, 0);
    assert.deepEqual(h.recordCalls, [], 'a host without a threadpool snapshot must never touch the ledger');
    assert.deepEqual(h.evacuateCalls, []);
  });

  it('a host the manager no longer routes is skipped, and an ok snapshot is passed through without evacuating', async () => {
    const h = bootHarness({ verdicts: { 'pool-1': VERDICT }, owned: (id) => id !== 'pool-9' });
    const skip = run(h, new Map([
      ['pool-9', { state: 'stalled', oldestPendingMs: 60000 }], ['pool-8', { state: 'ok', oldestPendingMs: 0 }],
    ]));
    assert.equal(skip.size, 0, 'an unrouted host and an ok host both stay out of the skip set');
    assert.deepEqual(h.recordCalls, [['pool-8', { state: 'ok', oldestPendingMs: 0 }]], 'an ok snapshot clears the episode; an unrouted id is never recorded');
    assert.deepEqual(h.evacuateCalls, []);
  });

  it('a stalled snapshot that is not due yet returns null and arms the ledger instead (not skipped)', () => {
    const h = bootHarness({ verdicts: {} });
    const skip = run(h, new Map([['pool-6', { state: 'stalled', oldestPendingMs: 29999 }]]));
    assert.equal(skip.size, 0, 'the ledger\'s own timer owns this host -- its upgrade handoff may still run');
    assert.equal(h.recordCalls.length, 1);
    assert.deepEqual(h.evacuateCalls, []);
  });

  it('a rejected (and a synchronously throwing) evacuation is reported, never thrown', async () => {
    for (const [label, impl] of [
      ['rejection', () => Promise.reject(new Error('boom'))],
      ['sync throw', () => { throw new Error('sync boom'); }],
    ]) {
      const h = bootHarness({ verdicts: { 'pool-7': VERDICT }, evacuateImpl: impl });
      const skip = run(h, new Map([['pool-7', { state: 'stalled', oldestPendingMs: 40000 }]]));
      assert.deepEqual([...skip], ['pool-7'], `${label}: the id is still skipped by the upgrade pass`);
      await new Promise(setImmediate);
      assert.equal(h.logs.length, 1, `${label}: reported once`);
      assert.match(h.logs[0], /\[host-evacuate-boot\] host=pool-7 evacuation failed: (sync )?boom/);
    }
  });

  it('runUpgradePendingHandoffs skips the evacuated host and still attempts the one whose reply had no threadpool', async () => {
    const stalledWrites = [];
    const freshWrites = [];
    const logs = [];
    // Each host gets its own recording connection: a write here IS the proof that
    // handoffHost got past its eligibility/connection guards for that hostId.
    const connFor = (into) => ({ destroyed: false, write: (bytes) => { into.push(bytes); throw new Error('forced: no successor is spawned in this unit'); } });
    const manager = {
      hosts: new Map([
        ['sess-stalled', { _hostId: 'pool-stalled', _adopted: true, closed: false, _socketConn: connFor(stalledWrites) }],
        ['sess-fresh', { _hostId: 'pool-fresh', _adopted: true, closed: false, _socketConn: connFor(freshWrites) }],
      ]),
      dataDir: '/nonexistent-data-dir', _bootSlug: () => 'boot-unit',
      isRecoveryProtectedHost: () => false,
      hostCompatibility: new Map([['pool-stalled', { reason: 'upgrade-pending' }], ['pool-fresh', { reason: 'upgrade-pending' }]]),
    };
    const h = bootHarness({ verdicts: { 'pool-stalled': VERDICT } });
    const skipHostIds = run(h, new Map([
      ['pool-stalled', { state: 'stalled', oldestPendingMs: 3497662 }], ['pool-fresh', null],
    ]));
    assert.deepEqual([...skipHostIds], ['pool-stalled']);
    await new Promise(setImmediate);
    assert.equal(h.evacuateCalls.length, 1, 'the stalled host is evacuated by the boot helper');

    await runUpgradePendingHandoffs({
      manager, skipHostIds, log: (line) => logs.push(line), errorSink: { report() {} }, staleRetryMs: 3_600_000, deadlineMs: 100,
    });
    assert.ok(logs.includes('[host-handoff] pool-stalled skipped: evacuating'), `the skip set must short-circuit the stalled host (${logs.join(' | ')})`);
    assert.equal(logs.filter((l) => l.includes('pool-fresh')).length, 1, 'the host with no threadpool in its reply is attempted (one outcome line; the failure path logs exactly one)');
    assert.deepEqual(stalledWrites, [], 'a host the boot escalation already decided to evacuate is never handed off');
    assert.ok(freshWrites.length > 0, 'the host whose reply carried no threadpool keeps today\'s path (it reaches the wire)');
    assert.equal(manager.hostCompatibility.get('pool-fresh').staleHost, true, 'today\'s failure path (stale + slow retry) still runs for it');
  });
});

// The ingress hop: a 'host-threadpool' frame is host-wide -- it
// carries no sessionId -- and an ADOPTED host delivers its frames through _routeAdoptedFrame, which
// dispatches by msg.sessionId. Before the fix such a frame was dropped there, so a stalled adopted
// host never reached _handleThreadpoolFrame/onThreadpoolReport/the ledger at all.
// tests-integration/pool-threadpool-evacuation.test.js proves the same hop end to end (a real pool,
// its own control connection, no test-side injection); this pins the dispatch rule itself, calling
// the prototype method on a minimal fake `this` -- no manager construction, no host, no I/O.
describe('SessionHostManager._routeAdoptedFrame host-threadpool ingress', () => {
  function fakeManager() {
    const seen = [];
    return {
      seen,
      // The ONLY collaborator the host-threadpool branch touches.
      _handleThreadpoolFrame(hostId, msg) { seen.push({ hostId, msg }); },
      hosts: new Map(),
      _shutdownSessionWaiters: new Map(),
    };
  }
  const route = (fake, hostId, msg) => SessionHostManager.prototype._routeAdoptedFrame.call(fake, hostId, msg, null);

  it('routes a sessionId-less host-threadpool frame to _handleThreadpoolFrame with the adopted hostId', () => {
    const fake = fakeManager();
    const frame = { type: 'host-threadpool', pid: 4242, state: 'stalled', pendingRequests: 727, oldestPendingMs: 0, requestsPerMin: 12 };
    route(fake, 'pool-4242', frame);
    assert.equal(fake.seen.length, 1, 'the frame must reach the manager funnel');
    assert.equal(fake.seen[0].hostId, 'pool-4242', 'addressed to the connection\'s own hostId');
    assert.equal(fake.seen[0].msg, frame, 'forwarded as-is (same object)');
  });

  it('dispatches on type === host-threadpool only, so a shapeless sessionId-less frame is still dropped', () => {
    const fake = fakeManager();
    route(fake, 'pool-a', { state: 'stalled', oldestPendingMs: 0 }); // no type: the pre-fix shape that vanished
    route(fake, 'pool-b', { type: 'host-threadpool', state: 'stalled' });
    route(fake, 'pool-c', null);
    assert.deepEqual(fake.seen.map((c) => c.hostId), ['pool-b'], 'only the host-threadpool frame is host-wide');
  });
});

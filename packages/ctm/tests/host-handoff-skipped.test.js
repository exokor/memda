'use strict';

// An upgrade-pending host whose handoff is NOT attempted is logged and
// counted, never silently skipped.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { runUpgradePendingHandoffs, handoffHost, handoffHostWithRetry, routeFrame } = require('../lib/host-handoff-orchestrator');
const { createHostAdoptionRollup } = require('../lib/host-adoption-metrics');

// A handoff successor starts with an EMPTY viewer set, so
// the server must be told the host was replaced (forget the moved sessions' dedupe keys, re-post their
// unchanged sets). The emit happens ONLY on the success path, AFTER the write gate has flushed -- a message
// queued during the handoff window reaches the successor before the server hears about the replacement.
// A throwing listener is REPORTED, never fatal: the handoff itself already succeeded.
const HO_HOST = 'pool-1';
const HO_SESSIONS = ['sess-a', 'sess-b'];
const HO_RUNNING = HO_SESSIONS.map((sessionId) => ({ sessionId, phase: 'running' }));

// The successor probe, answered in-process: its state names exactly the moved set as running. Injected
// through handoffHost's opts.probeHostAliveDetailed seam so the unit tier binds no real socket.
const probeRunning = async () => ({ alive: true, state: { sessions: HO_RUNNING } });

// A manager shaped like the parts of SessionHostManager handoffHost touches, plus the frame funnel
// routeFrame feeds. It is a real EventEmitter so a host-replaced listener can be registered.
function handoffManager({ onPost = () => {} } = {}) {
  const conn = { destroyed: false, write: () => {} };
  const adapters = new Map(HO_SESSIONS.map((sessionId) => [sessionId, {
    _hostId: HO_HOST, _adopted: true, closed: false, _pooled: false, hostPid: 1234,
    _socketPath: '/tmp/old-handoff.sock', _socketConn: conn, _post: onPost,
  }]));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ho-data-'));
  const manager = Object.assign(new EventEmitter(), {
    hostCompatibility: new Map([[HO_HOST, { reason: 'upgrade-pending' }]]),
    hosts: adapters,
    dataDir,
    _bootSlug: () => 'boot',
    dialHostState: async () => ({ ok: true }),
    adoptHost: async () => ({ adoptedSessionIds: [...HO_SESSIONS] }),
  });
  return { manager, adapters, conn };
}

async function withSuccessor(fn) {
  return fn({ sockPath: '/tmp/ctm-ho-successor.sock' });
}

describe('handoffHost host-replaced announcement', () => {
  it('a successful handoff emits exactly one host-replaced, after the gate flush', async () => {
    await withSuccessor(async ({ sockPath }) => {
      const order = [];
      const { manager, adapters } = handoffManager({ onPost: (msg) => order.push(`post:${msg.payload}`) });
      const emits = [];
      manager.on('host-replaced', (payload) => { emits.push(payload); order.push('emit:host-replaced'); });
      try {
        const p = handoffHost(manager, HO_HOST, { probeHostAliveDetailed: probeRunning });
        // Queue a write during the handoff window: the gate holds it until flush, then delivers it.
        assert.equal(adapters.get('sess-a')._post({ type: 'data', payload: 'during-window' }), true, 'the gate queues the post');
        routeFrame(manager, HO_HOST, { type: 'handoff-spawned', successorPid: process.pid, successorSocketPath: sockPath });
        routeFrame(manager, HO_HOST, { type: 'handoff-ack' });
        const result = await p;

        assert.equal(result.ok, true);
        assert.equal(emits.length, 1, 'exactly one host-replaced');
        assert.deepEqual(emits[0], { oldHostId: HO_HOST, successorHostId: result.successorHostId, sessionIds: [...HO_SESSIONS] });
        assert.deepEqual(order, ['post:during-window', 'emit:host-replaced'], 'the flushed post reaches the successor BEFORE the emit');
        assert.equal(result.flushed, 1, 'the gate flushed the one queued post');
      } finally {
        fs.rmSync(manager.dataDir, { recursive: true, force: true });
      }
    });
  });

  it('a failed handoff emits no host-replaced', async () => {
    const { manager } = handoffManager();
    const emits = [];
    manager.on('host-replaced', (payload) => emits.push(payload));
    try {
      const p = handoffHost(manager, HO_HOST, {});
      routeFrame(manager, HO_HOST, { type: 'handoff-aborted', reason: 'test-abort' });
      const result = await p;
      assert.equal(result.ok, false);
      assert.equal(result.attempted, true);
      assert.equal(result.reason, 'successor-spawn-timeout');
      assert.equal(emits.length, 0, 'no host-replaced on a failure path');
    } finally {
      fs.rmSync(manager.dataDir, { recursive: true, force: true });
    }
  });

  it('a throwing host-replaced listener is reported and never fails the handoff', async () => {
    await withSuccessor(async ({ sockPath }) => {
      const sink = [];
      const { manager } = handoffManager();
      manager.on('host-replaced', () => { throw new Error('listener boom'); });
      try {
        const p = handoffHost(manager, HO_HOST, { probeHostAliveDetailed: probeRunning, errorSink: { report: (tag, error, ctx) => sink.push({ tag, error, ctx }) } });
        routeFrame(manager, HO_HOST, { type: 'handoff-spawned', successorPid: process.pid, successorSocketPath: sockPath });
        routeFrame(manager, HO_HOST, { type: 'handoff-ack' });
        const result = await p;

        assert.equal(result.ok, true, 'a throwing listener never fails the handoff');
        assert.equal(sink.length, 1);
        assert.equal(sink[0].tag, 'handoff:host-replaced-listener');
        assert.match(sink[0].error.message, /listener boom/);
      } finally {
        fs.rmSync(manager.dataDir, { recursive: true, force: true });
      }
    });
  });
});

describe('runUpgradePendingHandoffs skipped host', () => {
  it('no live control connection -> skipped log line + rollup.recordHandoff(pool-1, skipped)', async () => {
    // pool-1 is upgrade-pending but has no adopted adapter, so no control connection exists.
    const manager = { hostCompatibility: new Map([['pool-1', { reason: 'upgrade-pending' }]]), hosts: new Map(), dataDir: '/nonexistent' };
    const rollup = createHostAdoptionRollup();
    const recorded = [];
    const spyRollup = { recordHandoff: (...args) => { recorded.push(args); return rollup.recordHandoff(...args); } };
    const logs = [];
    const results = await runUpgradePendingHandoffs({ manager, log: (line) => logs.push(line), rollup: spyRollup });
    assert.equal(results.length, 1);
    assert.equal(results[0].attempted, false);
    assert.deepEqual(logs, [`[host-handoff] pool-1 skipped: ${results[0].reason}`]);
    assert.equal(results[0].reason, 'no-control-connection');
    assert.deepEqual(recorded, [['pool-1', 'skipped']]);
    const { handoffs } = rollup.summary();
    assert.equal(handoffs.skipped, 1);
    assert.equal(handoffs.attempted, 0);
    assert.equal(handoffs.failed, 0);
  });
});

// An evacuation is
// not an upgrade. A host whose libuv pool is dead is replaced with reason
// 'evacuate-threadpool' whether or not it carries an 'upgrade-pending' compat
// entry; the boot-time upgrade sweep skips hosts the stall escalation already
// claimed, arming no rollup/stale/retry for them. 'upgrade' (the default) is
// unchanged, byte for byte.
describe('handoffHost eligibility by reason', () => {
  it('reason evacuate-threadpool with NO compat entry gets past eligibility', async () => {
    const manager = { hostCompatibility: new Map(), hosts: new Map(), dataDir: '/nonexistent' };
    const result = await handoffHost(manager, 'pool-1', { reason: 'evacuate-threadpool' });
    assert.equal(result.ok, false);
    assert.notEqual(result.reason, 'not-upgrade-pending', 'the upgrade-only eligibility gate must not apply to an evacuation');
    assert.equal(result.reason, 'no-control-connection', 'it fails later, on the real precondition');
  });

  it('the default (upgrade) reason with no compat entry still returns not-upgrade-pending', async () => {
    const manager = { hostCompatibility: new Map(), hosts: new Map(), dataDir: '/nonexistent' };
    assert.deepEqual(await handoffHost(manager, 'pool-1', {}), { ok: false, attempted: false, reason: 'not-upgrade-pending' });
    assert.deepEqual(await handoffHost(manager, 'pool-1'), { ok: false, attempted: false, reason: 'not-upgrade-pending' });
    assert.deepEqual(await handoffHost(manager, 'pool-1', { reason: 'upgrade' }), { ok: false, attempted: false, reason: 'not-upgrade-pending' });
  });

  it('the recovery-protected check still comes first for both reasons', async () => {
    const manager = { hostCompatibility: new Map([['pool-1', { reason: 'upgrade-pending' }]]), hosts: new Map(), dataDir: '/nonexistent', isRecoveryProtectedHost: () => true };
    assert.deepEqual(await handoffHost(manager, 'pool-1', { reason: 'evacuate-threadpool' }), { ok: false, attempted: false, reason: 'owner-recovery-pending' });
    assert.deepEqual(await handoffHost(manager, 'pool-1', { reason: 'upgrade' }), { ok: false, attempted: false, reason: 'owner-recovery-pending' });
  });
});

describe('runUpgradePendingHandoffs skipHostIds', () => {
  it('a skipped upgrade-pending host is not attempted and logs skipped: evacuating', async () => {
    const manager = { hostCompatibility: new Map([['pool-1', { reason: 'upgrade-pending' }]]), hosts: new Map(), dataDir: '/nonexistent' };
    const rollup = createHostAdoptionRollup();
    const recorded = [];
    const spyRollup = { recordHandoff: (...args) => { recorded.push(args); return rollup.recordHandoff(...args); } };
    const logs = [];
    const results = await runUpgradePendingHandoffs({
      manager, log: (line) => logs.push(line), rollup: spyRollup, skipHostIds: new Set(['pool-1']),
    });
    assert.deepEqual(results, [], 'a skipped host produces no result row at all');
    assert.deepEqual(logs, ['[host-handoff] pool-1 skipped: evacuating']);
    assert.deepEqual(recorded, [], 'no rollup entry, no stale flag, no retry for a host being evacuated');
    assert.equal(manager.hostCompatibility.get('pool-1').staleHost, undefined, 'a stalled host is never marked stale');
    const { handoffs } = rollup.summary();
    assert.equal(handoffs.skipped, 0);
    assert.equal(handoffs.attempted, 0);
  });

  it('skipHostIds defaults to empty (existing sweep behaviour untouched)', async () => {
    const manager = { hostCompatibility: new Map([['pool-1', { reason: 'upgrade-pending' }]]), hosts: new Map(), dataDir: '/nonexistent' };
    const logs = [];
    const results = await runUpgradePendingHandoffs({ manager, log: (line) => logs.push(line) });
    assert.equal(results.length, 1);
    assert.equal(results[0].reason, 'no-control-connection');
    assert.deepEqual(logs, ['[host-handoff] pool-1 skipped: no-control-connection']);
  });
});

// The stale-path half: `handoffStale` (and setStale/scheduleStaleRetry) is
// NOT exported by lib/host-handoff-orchestrator.js, so its "no compat entry =>
// null, no re-arm" semantics are asserted through the exported surface that
// would arm the retry: handoffHostWithRetry, whose setStale/scheduleStaleRetry
// branch is guarded by `result.attempted`. A dead host whose compat entry was
// dropped can therefore not re-arm one.
describe('handoffHostWithRetry on a host with no compat entry (unit half)', () => {
  it('no compat entry means attempted:false, so no stale flag and no retry is armed', async () => {
    const manager = { hostCompatibility: new Map(), hosts: new Map(), dataDir: '/nonexistent' };
    const result = await handoffHostWithRetry(manager, 'pool-dead', {});
    assert.equal(result.attempted, false);
    assert.equal(result.reason, 'not-upgrade-pending');
    assert.equal(manager.hostCompatibility.size, 0, 'nothing re-creates the entry (setStale would)');
  });
});

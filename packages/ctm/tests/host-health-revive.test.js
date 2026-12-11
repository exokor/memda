'use strict';

// Unit coverage for the REAL
// lib/host-health-revive.js decision function against a real ledger and
// fully injected fakes for every I/O collaborator. The reused-hostId leak (a
// hostId that reused the same pool-<pid> after a kill returned
// 'unknown-host' forever) is pinned directly here: kill once, then the same
// hostId must be revivable again.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createHostHealthLedger } = require('../lib/host-health-ledger');
const { createReviveUnresponsiveHost } = require('../lib/host-health-revive');

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function buildRig({ deaths = [], shutdownThrows = false } = {}) {
  const shutdownCalls = [];
  const diagnostics = [];
  const logs = [];
  const hostHealth = createHostHealthLedger();
  const records = new Map();
  const shutdownGate = deferred();
  let shutdownGateArmed = false;
  const revive = createReviveUnresponsiveHost({
    hostHealth,
    hostRecordForId: (id) => records.get(id) || null,
    readHostCrashes: async () => deaths,
    recordHostCrash: async () => {},
    isCrashCapTripped: (ds) => ds.length >= 3,
    shutdownHost: async (record) => {
      shutdownCalls.push(record);
      if (shutdownGateArmed) await shutdownGate.promise;
      if (shutdownThrows) throw new Error('kill failed');
    },
    recordSessionDiagnostic: (sid, event, details) => diagnostics.push({ sid, event, details }),
    log: (msg) => logs.push(msg),
    now: () => 0,
  });
  return {
    revive, hostHealth, records, shutdownCalls, diagnostics, logs, shutdownGate,
    armGate: () => { shutdownGateArmed = true; },
  };
}

test('killed: shutdownHost called once, ledger forgets the host, diagnostic per session', async () => {
  const rig = buildRig();
  rig.records.set('pool-1', { hostId: 'pool-1', kind: 'pool', pid: 1, socketPath: '/tmp/x', sessionIds: ['s1'] });
  const result = await rig.revive('pool-1', { misses: 2, stall: null });
  assert.equal(result, 'killed');
  assert.equal(rig.shutdownCalls.length, 1);
  assert.equal(rig.shutdownCalls[0].hostId, 'pool-1');
  assert.equal(rig.hostHealth.verdict('pool-1'), 'ok');
  const diag = rig.diagnostics.filter((d) => d.event === 'host-unresponsive');
  assert.equal(diag.length, 1);
  assert.equal(diag[0].sid, 's1');
});

test('regression pin: after a kill, the SAME hostId can be revived again (no permanent leak)', async () => {
  const rig = buildRig();
  rig.records.set('pool-1', { hostId: 'pool-1', kind: 'pool', pid: 1, socketPath: '/tmp/x', sessionIds: ['s1'] });
  const first = await rig.revive('pool-1', { misses: 2, stall: null });
  assert.equal(first, 'killed');
  assert.equal(rig.shutdownCalls.length, 1);

  // A fresh pool process reuses the same hostId after a restart. The OLD
  // server.js `_revivedHostIds` Set never cleared, so this returned
  // 'unknown-host' forever; the new single-flight Map deletes its entry the
  // instant the first call settles, so this must run fresh.
  const second = await rig.revive('pool-1', { misses: 2, stall: null });
  assert.equal(second, 'killed');
  assert.equal(rig.shutdownCalls.length, 2);
});

test('capped: crash cap tripped -- no shutdown call, ledger marked capped, diagnostic per session', async () => {
  const rig = buildRig({ deaths: [1, 2, 3] });
  rig.records.set('pool-2', {
    hostId: 'pool-2', kind: 'pool', pid: 2, socketPath: '/tmp/y', sessionIds: ['s2', 's3'],
  });
  const result = await rig.revive('pool-2', { misses: 2, stall: null });
  assert.equal(result, 'capped');
  assert.equal(rig.shutdownCalls.length, 0, 'a capped host must never be killed');
  assert.equal(rig.hostHealth.verdict('pool-2'), 'unresponsive-capped');
  const diag = rig.diagnostics.filter((d) => d.event === 'host-unresponsive-capped');
  assert.equal(diag.length, 2);
});

test('unknown-host: no record for the hostId -- returns unknown-host with no side effects', async () => {
  const rig = buildRig();
  const result = await rig.revive('never-existed', { misses: 2, stall: null });
  assert.equal(result, 'unknown-host');
  assert.equal(rig.shutdownCalls.length, 0);
  assert.equal(rig.diagnostics.length, 0);
});

test('a second concurrent call for the same hostId is a no-op while the first is in flight (single-flight)', async () => {
  const rig = buildRig();
  rig.armGate();
  rig.records.set('pool-3', { hostId: 'pool-3', kind: 'pool', pid: 3, socketPath: '/tmp/z', sessionIds: ['s4'] });
  const p1 = rig.revive('pool-3', { misses: 2, stall: null });
  const p2 = rig.revive('pool-3', { misses: 2, stall: null });
  // Let reviveOnce's own awaits (readHostCrashes, recordHostCrash) drain
  // before shutdownHost is actually invoked and gated open.
  for (let i = 0; i < 10 && rig.shutdownCalls.length === 0; i += 1) await Promise.resolve();
  // Both callers raced in while shutdownHost is still gated open -- only ONE
  // real revive attempt may be in flight for this hostId.
  assert.equal(rig.shutdownCalls.length, 1);
  rig.shutdownGate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, 'killed');
  assert.equal(r2, 'killed');
  assert.equal(rig.shutdownCalls.length, 1, 'single-flight: shutdownHost must be called exactly once for two concurrent callers');
});


// This function is called fire-and-forget from a setTimeout. A rejection
// here becomes an unhandled rejection, which server.js turns into
// _fatalShutdown(1) -- one un-killable host would take down the whole primary.
test('a throwing shutdownHost is recorded and never rejects; the ledger still forgets the host', async () => {
  const rig = buildRig({ shutdownThrows: true });
  rig.records.set('pool-boom', { hostId: 'pool-boom', kind: 'pool', pid: 1, socketPath: '/tmp/x', sessionIds: ['s1'] });

  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on('unhandledRejection', onRejection);
  try {
    const result = await rig.revive('pool-boom', { misses: 2, stall: null });
    assert.equal(result, 'killed', 'the decision still completes -- a failed kill is not a crash');
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onRejection);
  }

  assert.equal(rejections.length, 0, 'a shutdown failure must never surface as an unhandled rejection');
  assert.ok(rig.logs.some((line) => line.includes('shutdown failed')), 'the failure must be reported, not swallowed silently');
  assert.equal(rig.hostHealth.verdict('pool-boom'), 'ok', 'the ledger must still forget the host so a later miss can re-verdict it');
});

// An 'unknown-host' verdict means the manager routes nothing for this hostId any more.
// Leaving the ledger entry behind LATCHES its verdict -- recordMiss
// short-circuits on any non-'ok' verdict, so the id could never recover.
test('the unknown-host path forgets the host so the ledger cannot latch', async () => {
  const rig = buildRig();
  // Drive the REAL ledger to an 'unresponsive' verdict first, then revive with
  // no matching record (the host is already gone).
  rig.hostHealth.recordMiss('pool-ghost', { sessionId: 's1', kind: 'hard', deadlineMs: 60000 });
  rig.hostHealth.recordMiss('pool-ghost', { sessionId: 's1', kind: 'hard', deadlineMs: 60000 });
  assert.equal(rig.hostHealth.verdict('pool-ghost'), 'unresponsive', 'sanity: the ledger has verdicted it');

  const result = await rig.revive('pool-ghost', { misses: 2, stall: null });
  assert.equal(result, 'unknown-host');
  assert.equal(rig.hostHealth.verdict('pool-ghost'), 'ok', 'the ledger entry must be dropped, not left latched');
});

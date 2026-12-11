'use strict';

const { describe, it, before, after } = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert');

const { createHostAdoptionRollup, percentile } = require('../lib/host-adoption-metrics');
const ledger = require('../lib/restart-ledger');
const outcomeTruth = require('../lib/restart-outcome-truth');
const {
  runningSessionIds, indexAliveHost, nextAlternate, dropHost, indexAliveHosts,
} = require('../lib/host-reconcile-membership');

describe('host-adoption-metrics percentile', () => {
  it('returns 0 for an empty array', () => {
    assert.strictEqual(percentile([], 0.95), 0);
  });

  it('nearest-rank p95 over a sorted array', () => {
    const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    assert.strictEqual(percentile(sorted, 0.95), 100);
    assert.strictEqual(percentile(sorted, 0.5), 50);
  });
});

describe('host-adoption-metrics createHostAdoptionRollup', () => {
  it('starts at zero', () => {
    const rollup = createHostAdoptionRollup();
    assert.deepStrictEqual(rollup.summary(), {
      attempted: 0,
      adopted: 0,
      revived: 0,
      deferred: 0,
      handedOff: 0,
      handoffs: { attempted: 0, completed: 0, failed: 0, skipped: 0, stale: 0 },
      killed: [],
      revivedSessions: [],
      firstAdoptedMs: -1,
      lastAdoptedMs: -1,
      p95ReattachMs: 0,
      crashCapTrippedThisBoot: false,
      crashCapDeathCount: 0,
    });
  });

  it('handoffs block counts attempted/completed/failed/stale and per-session handedOff', () => {
    const rollup = createHostAdoptionRollup();
    rollup.recordHandoff('pool-1', 'completed', 3);
    rollup.recordHandoff('pool-2', 'failed');
    rollup.recordHandoff('pool-3', 'failed');
    let summary = rollup.summary();
    assert.deepStrictEqual(summary.handoffs, { attempted: 3, completed: 1, failed: 2, skipped: 0, stale: 2 });
    assert.strictEqual(summary.handedOff, 3);
    assert.strictEqual(summary.attempted, 0, 'handoffs do not inflate the adoption attempt count');
    rollup.recordHandoff('pool-2', 'recovered', 2);
    summary = rollup.summary();
    assert.deepStrictEqual(summary.handoffs, { attempted: 3, completed: 2, failed: 1, skipped: 0, stale: 1 });
    assert.strictEqual(summary.handedOff, 5);
  });

  it('counts adopted outcomes and tracks reattachMs for p95', () => {
    const rollup = createHostAdoptionRollup();
    for (const ms of [100, 200, 300, 400, 500]) rollup.recordOutcome('adopted', ms);
    const summary = rollup.summary();
    assert.strictEqual(summary.attempted, 5);
    assert.strictEqual(summary.adopted, 5);
    assert.strictEqual(summary.revived, 0);
    assert.strictEqual(summary.p95ReattachMs, 500);
  });

  it('counts an explicit "revived" outcome as revived, never double-counted', () => {
    const rollup = createHostAdoptionRollup();
    rollup.recordOutcome('adopted', 120);
    rollup.recordOutcome('revived');
    rollup.recordOutcome('revived');
    const summary = rollup.summary();
    assert.strictEqual(summary.attempted, 3);
    assert.strictEqual(summary.adopted, 1);
    assert.strictEqual(summary.revived, 2);
  });

  // An adopt failure whose fallback
  // classification lands on 'defer' (a placeholder -- no process runs) is NOT an
  // actual revive-tier spawn. It must count toward `attempted` (an adopt WAS
  // attempted) but toward neither `adopted` nor `revived`.
  it('counts a "deferred" outcome toward attempted only, never toward adopted or revived', () => {
    const rollup = createHostAdoptionRollup();
    rollup.recordOutcome('adopted', 120);
    rollup.recordOutcome('revived');
    rollup.recordOutcome('deferred');
    rollup.recordOutcome('deferred');
    const summary = rollup.summary();
    assert.strictEqual(summary.attempted, 4, 'every recordOutcome call counts as an attempt');
    assert.strictEqual(summary.adopted, 1);
    assert.strictEqual(summary.revived, 1, 'the two deferred outcomes must not inflate revived');
  });

  it('ignores a non-finite/negative reattachMs without corrupting the ring', () => {
    const rollup = createHostAdoptionRollup();
    rollup.recordOutcome('adopted', NaN);
    rollup.recordOutcome('adopted', -5);
    rollup.recordOutcome('adopted', 42);
    assert.strictEqual(rollup.summary().p95ReattachMs, 42);
  });

  it('bounds the reattachMs ring to the configured limit (FIFO)', () => {
    const rollup = createHostAdoptionRollup({ reattachRingLimit: 3 });
    [1, 2, 3, 4, 5].forEach((ms) => rollup.recordOutcome('adopted', ms));
    // Only the last 3 (3,4,5) survive -- p95 of [3,4,5] is 5.
    assert.strictEqual(rollup.summary().p95ReattachMs, 5);
  });

  it('recordCrashCapTripped is sticky and reports the max death count seen', () => {
    const rollup = createHostAdoptionRollup();
    assert.strictEqual(rollup.summary().crashCapTrippedThisBoot, false);
    rollup.recordCrashCapTripped(3);
    rollup.recordCrashCapTripped(2); // a later, smaller trip must not erase the max
    const summary = rollup.summary();
    assert.strictEqual(summary.crashCapTrippedThisBoot, true);
    assert.strictEqual(summary.crashCapDeathCount, 3);
  });
});

describe('host-adoption-metrics outcome truth', () => {
  it('attempted === adopted + handedOff + revived + deferred; killed pairs; adopt timing', () => {
    let clock = 1000;
    const rollup = createHostAdoptionRollup({ now: () => clock });
    rollup.markRestoreStarted();
    clock = 1040;
    rollup.recordOutcome('adopted', 10);
    clock = 1090;
    rollup.recordOutcome('adopted', 20);
    rollup.recordOutcome('handedOff');
    rollup.recordOutcome('revived');
    rollup.recordOutcome('revived');
    rollup.recordOutcome('deferred');
    rollup.recordHostKilled('h1', 'probe:floor-version-mismatch');
    rollup.recordHostKilled('h2', 'x'.repeat(200));
    const s = rollup.summary();
    assert.strictEqual(s.attempted, 6);
    assert.strictEqual(s.attempted, s.adopted + s.handedOff + s.revived + s.deferred);
    assert.strictEqual(s.handedOff, 1);
    assert.strictEqual(s.deferred, 1);
    assert.deepStrictEqual(s.killed[0], { hostId: 'h1', reason: 'probe:floor-version-mismatch' });
    assert.strictEqual(s.killed[1].reason.length, 80);
    assert.strictEqual(s.firstAdoptedMs, 40);
    assert.strictEqual(s.lastAdoptedMs, 90);
  });

  it('caps killed[] at 50 entries', () => {
    const rollup = createHostAdoptionRollup();
    for (let i = 0; i < 60; i++) rollup.recordHostKilled(`h${i}`, 'orphan-host');
    const s = rollup.summary();
    assert.strictEqual(s.killed.length, 50);
    assert.strictEqual(s.killed[0].hostId, 'h10');
  });
});

let ledgerDir;
const quiet = { logger: { log() {} } };

describe('restart ledger restore_complete', () => {
  before(() => { ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rol-')); });
  after(() => { fs.rmSync(ledgerDir, { recursive: true, force: true }); });
  it('appendRestartReceiptStage writes adoption and the reducer exposes receipt.adoption', () => {
    const filePath = path.join(ledgerDir, 'c.jsonl');
    const opts = { filePath, ...quiet };
    const receipt = ledger.beginRestartReceipt({ method: 'api', requester: { source: 't' }, reason: 'r', build: 'b' }, opts);
    const adoption = { attempted: 2, adopted: 2, killed: [{ hostId: 'h', reason: 'orphan-host' }] };
    ledger.appendRestartReceiptStage(receipt.restartId, 'restore_complete', { newPid: 42, build: 'b2', adoption }, opts);
    const rows = ledger.readRestartLedgerEntries({ filePath });
    const row = rows.find((r) => r.stage === 'restore_complete');
    assert.ok(row);
    assert.deepStrictEqual(row.adoption, adoption);
    const rec = ledger.buildRestartReceipts(rows).find((r) => r.restartId === receipt.restartId);
    assert.deepStrictEqual(rec.adoption, adoption);
  });

  it('readRecentRestoreOutcomes filters, orders newest first, honours limit, tolerates bad input', async () => {
    const filePath = path.join(ledgerDir, 'b.jsonl');
    assert.deepStrictEqual(await ledger.readRecentRestoreOutcomes({ filePath: path.join(ledgerDir, 'nope.jsonl') }), []);
    const lines = [
      { at: '1', stage: 'requested', restartId: 'a' },
      { at: '2', stage: 'restore_complete', restartId: 'a', method: 'api', build: 'b1', newPid: 1, adoption: { n: 1 } },
      { at: '3', stage: 'ready', restartId: 'a' },
      { at: '4', stage: 'restore_complete', restartId: 'b', method: 'launchd-respawn', build: 'b2', newPid: 2, adoption: { n: 2 } },
      { at: '5', stage: 'restore_complete', restartId: 'c', method: 'api', build: 'b3', newPid: 3, adoption: { n: 3 } },
    ].map((r) => JSON.stringify(r));
    fs.writeFileSync(filePath, lines.join('\n') + '\n{"at":"6","stage":"restore_comp');
    const all = await ledger.readRecentRestoreOutcomes({ filePath });
    assert.deepStrictEqual(all.map((r) => r.restartId), ['c', 'b', 'a']);
    assert.deepStrictEqual(all[0], { at: '5', restartId: 'c', method: 'api', build: 'b3', newPid: 3, adoption: { n: 3 } });
    assert.deepStrictEqual((await ledger.readRecentRestoreOutcomes({ filePath, limit: 2 })).map((r) => r.restartId), ['c', 'b']);
  });

  it('boot restart id setter/getter', () => {
    ledger.setBootRestartId('restart-x');
    assert.strictEqual(ledger.getBootRestartId(), 'restart-x');
    ledger.setBootRestartId('');
    assert.strictEqual(ledger.getBootRestartId(), '');
  });
});

describe('restart-outcome-truth (pure helpers)', () => {
  const makeDiag = () => { const rows = []; return { rows, fn: (id, ev, d) => rows.push([id, ev, d]) }; };
  const makeRollup = () => { const killed = []; return { killed, recordHostKilled: (h, r) => killed.push([h, r]) }; };

  it('recordReconcileNonAdopt: live pid -> probe:<reason>, hostKilled rows', () => {
    const diag = makeDiag(); const rollup = makeRollup();
    const r = outcomeTruth.recordReconcileNonAdopt({ rollup, recordSessionDiagnostic: diag.fn, record: { hostId: 'h1' }, matching: ['s1', 's2'], probeReason: 'floor-version-mismatch', pidAlive: true });
    assert.strictEqual(r, 'probe:floor-version-mismatch');
    assert.deepStrictEqual(rollup.killed, [['h1', 'probe:floor-version-mismatch']]);
    assert.deepStrictEqual(diag.rows[1], ['s2', 'host-adopt-failed', { reason: 'probe:floor-version-mismatch', hostId: 'h1', hostKilled: true }]);
  });

  it('recordReconcileNonAdopt: dead pid -> stale-record, hostKilled false', () => {
    const diag = makeDiag(); const rollup = makeRollup();
    const r = outcomeTruth.recordReconcileNonAdopt({ rollup, recordSessionDiagnostic: diag.fn, record: { hostId: 'h1' }, matching: ['s1'], probeReason: 'pid-dead', pidAlive: false });
    assert.strictEqual(r, 'stale-record');
    assert.strictEqual(diag.rows[0][2].hostKilled, false);
  });

  it('recordCrashCapRows emits one row per startup task', () => {
    const diag = makeDiag();
    outcomeTruth.recordCrashCapRows({ recordSessionDiagnostic: diag.fn, startupTasks: [{ session_id: 'a' }, { session_id: 'b' }], deaths: [1, 2, 3] });
    assert.deepStrictEqual(diag.rows.map((r) => [r[0], r[2].reason, r[2].deaths]), [['a', 'crash-cap', 3], ['b', 'crash-cap', 3]]);
  });

  it('recordAdoptFallback: defer -> deferred only; eager -> records nothing, only tags the revive reason', () => {
    const diag = makeDiag(); const outcomes = [];
    const eagerTask = {}; const deferTask = {};
    outcomeTruth.recordAdoptFallback({ recordOutcome: (o) => outcomes.push(o), recordSessionDiagnostic: diag.fn, sessionId: 's', classification: 'eager', restoreTask: eagerTask });
    assert.deepStrictEqual(outcomes, [], 'eager fallback records no outcome itself');
    assert.strictEqual(diag.rows.length, 0);
    assert.strictEqual(eagerTask._reviveReason, 'adopt-failed');
    outcomeTruth.recordAdoptFallback({ recordOutcome: (o) => outcomes.push(o), sessionId: 's', classification: 'defer', restoreTask: deferTask });
    assert.deepStrictEqual(outcomes, ['deferred']);
    assert.strictEqual(deferTask._reviveReason, undefined);
  });

  it('recordEagerRevive on a hosted task counts revived/attempted once with one no-live-host row', () => {
    const m = createHostAdoptionRollup();
    const diag = makeDiag();
    const ok = outcomeTruth.recordEagerRevive({ recordOutcome: (o) => m.recordOutcome(o), recordSessionDiagnostic: diag.fn, sessionId: 's', restoreTask: { type: 'claude' } });
    assert.strictEqual(ok, true);
    const sum = m.summary();
    assert.strictEqual(sum.revived, 1); assert.strictEqual(sum.attempted, 1);
    assert.deepStrictEqual(diag.rows, [['s', 'host-revived', { reason: 'no-live-host' }]]);
  });

  it('adopt-failed eager fallback then recordEagerRevive counts once with reason adopt-failed', () => {
    const m = createHostAdoptionRollup();
    const diag = makeDiag(); const task = { type: 'claude' };
    outcomeTruth.recordAdoptFallback({ recordOutcome: (o) => m.recordOutcome(o), recordSessionDiagnostic: diag.fn, sessionId: 's', classification: 'eager', restoreTask: task });
    outcomeTruth.recordEagerRevive({ recordOutcome: (o) => m.recordOutcome(o), recordSessionDiagnostic: diag.fn, sessionId: 's', restoreTask: task });
    const sum = m.summary();
    assert.strictEqual(sum.revived, 1); assert.strictEqual(sum.attempted, 1);
    assert.deepStrictEqual(diag.rows, [['s', 'host-revived', { reason: 'adopt-failed' }]]);
  });

  it('a memda task is not counted by recordEagerRevive; a defer fallback counts deferred only', () => {
    const m = createHostAdoptionRollup();
    const diag = makeDiag();
    assert.strictEqual(outcomeTruth.recordEagerRevive({ recordOutcome: (o) => m.recordOutcome(o), recordSessionDiagnostic: diag.fn, sessionId: 'w', restoreTask: { type: 'memda' } }), false);
    assert.strictEqual(m.summary().revived, 0); assert.strictEqual(diag.rows.length, 0);
    outcomeTruth.recordAdoptFallback({ recordOutcome: (o) => m.recordOutcome(o), sessionId: 'd', classification: 'defer', restoreTask: {} });
    const sum = m.summary();
    assert.strictEqual(sum.deferred, 1); assert.strictEqual(sum.revived, 0);
  });

  it('recordLingerEntered only rows hosted sessions and survives a hostId lookup throw', () => {
    const diag = makeDiag(); const reported = [];
    outcomeTruth.recordLingerEntered({
      sessions: [{ id: 'a', hosted: true }, { id: 'b', hosted: false }, { id: 'c', hosted: true }],
      isHosted: (s) => s.hosted,
      hostIdForSession: (id) => { if (id === 'c') throw new Error('x'); return 'H'; },
      recordSessionDiagnostic: diag.fn,
      errorSink: { report: (...a) => reported.push(a) },
    });
    assert.deepStrictEqual(diag.rows, [['a', 'host-linger-entered', { hostId: 'H' }], ['c', 'host-linger-entered', {}]]);
    assert.strictEqual(reported.length, 1);
  });

  it('appendRestoreCompleteLedger picks receipt stage vs fresh entry and never throws', () => {
    const calls = [];
    const fake = { getBootRestartId: () => 'r1', appendRestartReceiptStage: (...a) => calls.push(['stage', ...a]), appendRestartLedgerEntry: (e) => calls.push(['entry', e]) };
    outcomeTruth.appendRestoreCompleteLedger({ build: 'b', summary: () => ({ n: 1 }), errorSink: { report() {} }, ledger: fake });
    assert.strictEqual(calls[0][0], 'stage');
    fake.getBootRestartId = () => '';
    outcomeTruth.appendRestoreCompleteLedger({ build: 'b', summary: () => ({ n: 1 }), errorSink: { report() {} }, ledger: fake });
    assert.strictEqual(calls[1][1].stage, 'restore_complete');
    const reported = [];
    outcomeTruth.appendRestoreCompleteLedger({ build: 'b', summary: () => ({}), errorSink: { report: (...a) => reported.push(a) }, ledger: { getBootRestartId: () => { throw new Error('boom'); } } });
    assert.strictEqual(reported[0][0], 'restore:ledger');
  });

  it('createRestartOutcomesHandler clamps limit and responds 200', async () => {
    let seen; let sent;
    const h = outcomeTruth.createRestartOutcomesHandler({
      sendJsonResponse: (res, code, body) => { sent = [code, body]; },
      summary: () => ({ cur: 1 }),
      readRecentRestoreOutcomes: async ({ limit }) => { seen = limit; return [{ a: 1 }]; },
    });
    await h({}, {}, new URL('http://x/?limit=500'));
    assert.strictEqual(seen, 100);
    assert.deepStrictEqual(sent, [200, { outcomes: [{ a: 1 }], current: { cur: 1 } }]);
    await h({}, {}, new URL('http://x/'));
    assert.strictEqual(seen, 20);
  });
});

// A tripped crash cap kills lingering hosts BEFORE the revive tier runs.
describe('restart-outcome-truth killHostsForCrashCap', () => {
  it('shuts down and removes every alive record before resolving, recording crash-cap kills', async () => {
    const order = [];
    const killed = [];
    const rollup = { recordHostKilled: (h, r) => killed.push([h, r]) };
    const records = [{ hostId: 'a', pid: 11 }, { hostId: 'dead', pid: 12 }, { hostId: 'b', pid: 13 }, { hostId: 'own', pid: 14 }];
    const out = await outcomeTruth.killHostsForCrashCap({
      records, rollup, isAlive: (pid) => pid !== 12, skip: (r) => r.hostId === 'own',
      shutdownHost: async (r) => { order.push(`shutdown:${r.hostId}`); },
      removeRecord: async (r) => { order.push(`remove:${r.hostId}`); },
      errorSink: { report() { throw new Error('unexpected'); } },
    });
    assert.deepStrictEqual(order, ['shutdown:a', 'remove:a', 'shutdown:b', 'remove:b']);
    assert.deepStrictEqual(killed, [['a', 'crash-cap'], ['b', 'crash-cap']]);
    assert.deepStrictEqual(out.map((r) => r.hostId), ['a', 'b']);
  });
  it('a failing shutdown is reported and does not stop the sweep', async () => {
    const reported = [];
    const out = await outcomeTruth.killHostsForCrashCap({
      records: [{ hostId: 'a', pid: 1 }, { hostId: 'b', pid: 2 }], rollup: { recordHostKilled() {} }, isAlive: () => true,
      shutdownHost: async (r) => { if (r.hostId === 'a') throw new Error('boom'); },
      removeRecord: async () => {}, errorSink: { report: (k) => reported.push(k) },
    });
    assert.strictEqual(out.length, 2);
    assert.deepStrictEqual(reported, ['boot-reconcile:crash-cap-shutdown']);
  });
});

// ---------------------------------------------------------------------------
// boot-reconcile membership truth: session→host membership
// must come from the probe's ACTUAL running state, never from a registry record's
// stale `sessionIds` hint. If a host's registry record carries a stale hint listing
// a session whose live state runs elsewhere, the old hint-based last-writer-wins
// `aliveHostIndex.set` maps that session to the WRONG host, the adopt misses, and
// the revive tier cold-spawns a SECOND Codex onto the same thread while the real
// owner is never tried. These cases pin the pure module that fixes it.
// ---------------------------------------------------------------------------

const state = (sessions) => ({ sessions });
const running = (sessionId, extra = {}) => ({ sessionId, pid: 1, cols: 120, rows: 30, seq: 0, phase: 'running', headlessReady: true, ...extra });

describe('runningSessionIds', () => {
  it('returns [] for a missing or invalid state', () => {
    assert.deepStrictEqual(runningSessionIds(null), []);
    assert.deepStrictEqual(runningSessionIds(undefined), []);
    assert.deepStrictEqual(runningSessionIds({}), []);
    assert.deepStrictEqual(runningSessionIds({ sessions: 'nope' }), []);
  });

  it('keeps only phase:"running" entries, ignores exited sessions and entries without a sessionId', () => {
    assert.deepStrictEqual(
      runningSessionIds(state([
        running('a'),
        running('b', { phase: 'exited' }),
        { pid: 3, phase: 'running' },
        null,
        running('c'),
      ])),
      ['a', 'c'],
    );
  });

  it('stringifies sessionIds', () => {
    assert.deepStrictEqual(runningSessionIds(state([running(123)])), ['123']);
  });
});

describe('indexAliveHost: the degraded shape', () => {
  // The real owner of the session.
  const ownerB = { hostId: 'pool-00001', pid: 111 };
  const stateB = state([running('c0de0001')]);
  // The stale-hint host: its REGISTRY record listed c0de0001, but its live state
  // only runs 5e550001 and 5e550002.
  const hostA = { hostId: 'pool-00002', pid: 222, sessionIds: ['c0de0001'] };
  const stateA = state([running('5e550001'), running('5e550002')]);

  const buildIndex = (entries) => {
    const aliveHostIndex = new Map();
    for (const { record, matching } of entries) {
      for (const sessionId of matching) indexAliveHost(aliveHostIndex, sessionId, record);
    }
    return aliveHostIndex;
  };
  // The membership each host actually reported (runningSessionIds over its state).
  const matchingA = runningSessionIds(stateA);
  const matchingB = runningSessionIds(stateB);

  it('maps c0de0001 to its REAL owner and the other two sessions to the stale-hint host, in either input order', () => {
    for (const order of [
      [{ record: hostA, matching: matchingA }, { record: ownerB, matching: matchingB }],
      [{ record: ownerB, matching: matchingB }, { record: hostA, matching: matchingA }],
    ]) {
      const aliveHostIndex = buildIndex(order);
      assert.strictEqual(aliveHostIndex.get('c0de0001').record.hostId, 'pool-00001', 'the host that ACTUALLY runs c0de0001 owns it');
      assert.strictEqual(aliveHostIndex.get('c0de0001').alternates.length, 0);
      assert.strictEqual(aliveHostIndex.get('5e550001').record.hostId, 'pool-00002');
      assert.strictEqual(aliveHostIndex.get('5e550002').record.hostId, 'pool-00002');
      assert.strictEqual(aliveHostIndex.size, 3);
    }
  });

  it('OLD hint-based last-writer logic mapped c0de0001 to the WRONG host (the regression this module fixes)', () => {
    // Inline two-line replica of the OLD server.js logic: membership from
    // record.sessionIds, then a blind last-writer-wins aliveHostIndex.set.
    const oldLogic = (aliveHostIndex, record, sessionIds) => {
      const matching = sessionIds.filter(() => true); // registry hint accepted as-is
      for (const sessionId of matching) aliveHostIndex.set(sessionId, { record });
    };
    const startupSessionIds = new Set(['c0de0001', '5e550001', '5e550002']);
    // pool-00002's stale hint still listed c0de0001 (and, for symmetry with the
    // incident, its own two sessions).
    const hintA = ['c0de0001', '5e550001', '5e550002'].filter((id) => startupSessionIds.has(id));
    const hintB = ['c0de0001'].filter((id) => startupSessionIds.has(id));
    // Probes are concurrent; the stale hint (A) resolving LAST won the entry.
    const aliveHostIndex = new Map();
    oldLogic(aliveHostIndex, ownerB, hintB);
    oldLogic(aliveHostIndex, hostA, hintA);
    assert.strictEqual(aliveHostIndex.get('c0de0001').record.hostId, 'pool-00002', 'the old logic picks the stale-hint host when it is processed last');
  });
});

describe('indexAliveHost: a session really running on TWO hosts', () => {
  const low = { hostId: 'pool-1000' };
  const high = { hostId: 'pool-9999' };

  it('is first-writer-wins per hostId, files a different host under alternates and returns duplicate:true', () => {
    const aliveHostIndex = new Map();
    assert.deepStrictEqual(indexAliveHost(aliveHostIndex, 's', low), { duplicate: false });
    const second = indexAliveHost(aliveHostIndex, 's', high);
    assert.strictEqual(second.duplicate, true);
    assert.strictEqual(second.keptHostId, 'pool-1000');
    assert.strictEqual(second.otherHostId, 'pool-9999');
    const entry = aliveHostIndex.get('s');
    assert.strictEqual(entry.record.hostId, 'pool-1000');
    assert.deepStrictEqual(entry.alternates.map((r) => r.hostId), ['pool-9999']);
  });

  it('deduplicates alternates by hostId and does not re-report the same host twice', () => {
    const aliveHostIndex = new Map();
    indexAliveHost(aliveHostIndex, 's', low);
    assert.deepStrictEqual(indexAliveHost(aliveHostIndex, 's', high), { duplicate: true, keptHostId: 'pool-1000', otherHostId: 'pool-9999' });
    assert.deepStrictEqual(indexAliveHost(aliveHostIndex, 's', high), { duplicate: true, keptHostId: 'pool-1000', otherHostId: 'pool-9999' });
    assert.strictEqual(aliveHostIndex.get('s').alternates.length, 1, 'the same hostId must not pile up in alternates');
    assert.deepStrictEqual(indexAliveHost(aliveHostIndex, 's', low), { duplicate: false }, 're-indexing the primary is not a duplicate');
  });

  it('indexAliveHosts (the boot-reconcile batch form) makes the LOWEST hostId primary regardless of probe completion order', () => {
    for (const hosts of [
      [{ record: high, matching: ['s'] }, { record: low, matching: ['s'] }],
      [{ record: low, matching: ['s'] }, { record: high, matching: ['s'] }],
    ]) {
      const aliveHostIndex = new Map();
      const duplicates = [];
      indexAliveHosts(aliveHostIndex, hosts.slice(), (sessionId, info) => duplicates.push([sessionId, info]));
      assert.strictEqual(aliveHostIndex.get('s').record.hostId, 'pool-1000');
      assert.deepStrictEqual(aliveHostIndex.get('s').alternates.map((r) => r.hostId), ['pool-9999']);
      assert.deepStrictEqual(duplicates, [['s', { keptHostId: 'pool-1000', otherHostId: 'pool-9999' }]]);
    }
  });
});

describe('nextAlternate', () => {
  it('skips tried hostIds and returns null once every alternate is tried', () => {
    const aliveHostIndex = new Map();
    indexAliveHost(aliveHostIndex, 's', { hostId: 'pool-1' });
    indexAliveHost(aliveHostIndex, 's', { hostId: 'pool-2' });
    indexAliveHost(aliveHostIndex, 's', { hostId: 'pool-3' });
    const tried = new Set(['pool-2']); // e.g. the primary that missed
    assert.strictEqual(nextAlternate(aliveHostIndex, 's', tried).hostId, 'pool-3', 'alternates follow in hostId order');
    tried.add('pool-3');
    assert.strictEqual(nextAlternate(aliveHostIndex, 's', tried), null, 'exhausted alternates return null');
    assert.strictEqual(nextAlternate(new Map(), 's', new Set()), null, 'an unknown session has no alternate');
  });
});

describe('dropHost (dial-failure purge)', () => {
  it('promotes an alternate when the PRIMARY host is dropped, and deletes the entry when no alternate is left', () => {
    const aliveHostIndex = new Map();
    indexAliveHost(aliveHostIndex, 'owned', { hostId: 'pool-1' });
    indexAliveHost(aliveHostIndex, 'owned', { hostId: 'pool-2' });
    indexAliveHost(aliveHostIndex, 'lone', { hostId: 'pool-1' });
    indexAliveHost(aliveHostIndex, 'other', { hostId: 'pool-9' });
    dropHost(aliveHostIndex, 'pool-1');
    const promoted = aliveHostIndex.get('owned');
    assert.strictEqual(promoted.record.hostId, 'pool-2', 'the surviving alternate is promoted to primary');
    assert.deepStrictEqual(promoted.alternates, []);
    assert.strictEqual(aliveHostIndex.has('lone'), false, 'an entry with no alternates is deleted');
    assert.strictEqual(aliveHostIndex.get('other').record.hostId, 'pool-9', 'entries for other hosts are untouched');
    assert.strictEqual(aliveHostIndex.size, 2);
  });

  it('removes a dead host from every entry\'s alternates without touching the primary', () => {
    const aliveHostIndex = new Map();
    indexAliveHost(aliveHostIndex, 's', { hostId: 'pool-1' });
    indexAliveHost(aliveHostIndex, 's', { hostId: 'pool-dead' });
    dropHost(aliveHostIndex, 'pool-dead');
    const entry = aliveHostIndex.get('s');
    assert.strictEqual(entry.record.hostId, 'pool-1');
    assert.deepStrictEqual(entry.alternates, []);
  });

  it('matches the dial-failure purge composition: only no-alternate entries are deleted, the rest are promoted', () => {
    // The server.js dial-failure catch deletes an entry whose PRIMARY is the dead
    // host only when it has no alternates, then calls dropHost -- so an entry whose
    // real owner is an alternate keeps a live primary and the restore loop still
    // classifies 'adopt' instead of cold-spawning onto the owner's transcript.
    const aliveHostIndex = new Map();
    indexAliveHost(aliveHostIndex, 'owned', { hostId: 'pool-dead' });
    indexAliveHost(aliveHostIndex, 'owned', { hostId: 'pool-2' });
    indexAliveHost(aliveHostIndex, 'lone', { hostId: 'pool-dead' });
    for (const [sid, entry] of Array.from(aliveHostIndex.entries())) {
      if (entry?.record?.hostId === 'pool-dead' && !entry.alternates?.length) aliveHostIndex.delete(sid);
    }
    dropHost(aliveHostIndex, 'pool-dead');
    assert.strictEqual(aliveHostIndex.get('owned').record.hostId, 'pool-2', 'the promoted alternate stays adoptable');
    assert.strictEqual(aliveHostIndex.has('lone'), false, 'the no-alternate entry is gone');
  });
});

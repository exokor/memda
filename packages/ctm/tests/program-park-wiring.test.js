'use strict';

// @test-inputs: ../lib/program/park-wiring.js ../lib/program/park.js ../lib/runtime-context-truth.js

// The production deps of the Stop-hook park point. Tier: unit — a fake `S`, a fake read pool,
// no port, no db, no process.env write.

const assert = require('node:assert/strict');
const test = require('node:test');

const park = require('../lib/program/park');
const truth = require('../lib/runtime-context-truth');
const wiring = require('../lib/program/park-wiring');

test.beforeEach(() => { park._resetForTests(); wiring._resetForTests(); });
test.after(() => wiring._resetForTests());

function fakeS(overrides = {}) {
  const submits = [];
  return {
    submits,
    dbModule: { getDbPath: () => '/tmp/fake.db' },
    getSession: (id) => (id === 'lane-1' ? { id } : null),
    _statusLedgerVerdict: () => ({ status: 'idle' }),
    remoteSessionsApi: { _sendRemoteTerminalSubmission: (auth, sessionId, text, opts) => { submits.push({ sessionId, text, opts }); return { ok: true }; } },
    ...overrides,
  };
}

test('lastParkedCacheRead reads the LEAD\'s newest call off the read pool and returns {cacheRead, ts}', async () => {
  const calls = [];
  const deps = wiring.buildProgramParkDeps(fakeS(), {
    runReadPoolOp: async (op, payload, options) => { calls.push({ op, payload, options }); return { calls: [{ cache_read: 312000, ts: 1700000002000 }] }; },
  });
  assert.deepEqual(await deps.lastParkedCacheRead('lane-1'), { cacheRead: 312000, ts: 1700000002000 });
  assert.deepEqual(calls, [{
    op: 'readUsageLedgerCalls',
    // The park reader asks for the freshness verdict too.
    payload: { dbPath: '/tmp/fake.db', ctmSessionId: 'lane-1', limit: 1, scopeRoles: ['self'], leadOnly: true, withFreshness: true },
    options: { timeoutMs: wiring.LEDGER_READ_TIMEOUT_MS },
  }]);
});

// A ledger that has not
// consumed the lane's transcript is not a reading of the lane. The park reader answers NULL — "no
// evidence of a big context" — exactly as it already does for an empty page or a failed read, so no
// caller needs a new branch and a stale `cache_read` can never drive a park.
test('lastParkedCacheRead is null when the ledger is behind the transcript', async () => {
  const deps = wiring.buildProgramParkDeps(fakeS(), {
    runReadPoolOp: async () => ({
      calls: [{ cache_read: 312000, ts: 1700000002000 }],
      freshness: { behind: true, lag_bytes: 1434219, files: 1 },
    }),
  });
  assert.equal(await deps.lastParkedCacheRead('lane-1'), null);
  // A caught-up verdict (or none at all) keeps today's answer byte-identical.
  const caughtUp = wiring.buildProgramParkDeps(fakeS(), {
    runReadPoolOp: async () => ({
      calls: [{ cache_read: 312000, ts: 1700000002000 }],
      freshness: { behind: false, lag_bytes: 0, files: 1 },
    }),
  });
  assert.deepEqual(await caughtUp.lastParkedCacheRead('lane-1'), { cacheRead: 312000, ts: 1700000002000 });
});

test('no row, a failed read and a missing read pool are all null (no action), never a throw', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const empty = wiring.buildProgramParkDeps(fakeS(), { runReadPoolOp: async () => ({ calls: [] }) });
    assert.equal(await empty.lastParkedCacheRead('lane-1'), null);
    const deps = wiring.buildProgramParkDeps(fakeS(), { runReadPoolOp: async () => { throw new Error('pool down'); } });
    assert.equal(await deps.lastParkedCacheRead('lane-1'), null);
    const noPool = wiring.buildProgramParkDeps(fakeS(), {});
    assert.equal(await noPool.lastParkedCacheRead('lane-1'), null);
  } finally {
    console.error = original;
  }
});

test('a recorded compaction reaches lastCompaction through the runtime-context-truth listener (one subscription)', () => {
  wiring.buildProgramParkDeps(fakeS(), {});
  const deps = wiring.buildProgramParkDeps(fakeS(), {}); // a second build re-subscribes, never doubles
  truth.recordRuntimeCompactBoundary({ appendRuntimeEvent: () => ({ ok: true }) }, {
    ctmSessionId: 'lane-1', preTokens: 460000, postTokens: 120000, createdAtMs: 1700000009000,
  });
  assert.deepEqual(deps.lastCompaction('lane-1'), { at: 1700000009000, postTokens: 120000, preTokens: 460000, trigger: 'manual' });
  assert.equal(deps.lastCompaction('other'), null);
});

test('isIdle follows the status-ledger verdict; submitPrompt rides the program-lane wire path', async () => {
  const S = fakeS();
  const deps = wiring.buildProgramParkDeps(S, {});
  assert.equal(deps.isIdle('lane-1'), true);
  assert.equal(deps.isIdle('missing'), false);
  const busy = wiring.buildProgramParkDeps(fakeS({ _statusLedgerVerdict: () => ({ status: 'working' }) }), {});
  assert.equal(busy.isIdle('lane-1'), false);
  await deps.submitPrompt({ sessionId: 'lane-1', text: '/compact Focus: x', clientMessageId: 'm-1' });
  // The lane submission is a
  // program-event delivery, so the wire opts carry `deliveryPath: 'program-event'` — the provenance row
  // records the delivery path, never the owner typing. Pinned exactly (never loosened).
  assert.deepEqual(S.submits, [{
    sessionId: 'lane-1',
    text: '/compact Focus: x',
    opts: { messageId: 'm-1', source: 'program-lane', action: 'submit-prompt', deliveryPath: 'program-event' },
  }]);
  assert.deepEqual(deps.openWaits('nobody'), []);
});

test('buildProgramParkDeps has no re-seat dep and takes no createSession (both were removed)', async () => {
  // A createSession that THROWS if the wiring ever looks at it, the same shape the park meta-test uses.
  const io = { runReadPoolOp: async () => ({ calls: [{ cache_read: 1, ts: 2 }] }) };
  Object.defineProperty(io, 'createSession', {
    enumerable: true,
    get() { throw new Error('io.createSession was read — the re-seat is retired'); },
  });
  const deps = wiring.buildProgramParkDeps(fakeS(), io);
  assert.equal('reseatLane' in deps, false, 'the re-seat dep is gone');
  assert.equal(deps.reseatLane, undefined);
  // The other deps still work, and the read pool is the only io member consulted.
  assert.deepEqual(await deps.lastParkedCacheRead('lane-1'), { cacheRead: 1, ts: 2 });
  assert.equal(typeof deps.submitPrompt, 'function');
  assert.equal(typeof deps.ownerHoldOf, 'function');
});

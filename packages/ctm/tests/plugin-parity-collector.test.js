'use strict';

// @test-inputs: ../lib/plugin-parity/collector.js ../lib/plugin-parity/drift.js ../lib/api/plugin-parity.js ../lib/pool-status.js

// The hub-side fan-out behind `GET /api/pool/plugins`, its 30 s cache, the
// per-box `fetchMachineReport` the adopt action rides, and the `plugin_drift` pool-status problem.
//
//   A peer whose machine.state times out (a short injected deadline + a stubbed call) is
//          `unreachable`, and the other boxes still return.
//   /api/pool/status `problems` contains `plugin_drift` exactly when a cached box is `drift`
//          or `unreported` (parity and unreachable-only do NOT raise it)
//   Two collect() calls within 30 s fan out once; `force:true` fans out again
//   GET /api/pool/plugins answers the PoolDrift shape
//
// Tier: UNIT. Every dependency is injected — no socket, no real timer (a short `peerTimeoutMs`
// bounds the timeout cases), no db and no server. Fixtures are synthetic only: ids
// `example-*`, boxes `box-*`.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createPluginCollector, setSharedCollector, _resetSharedForTests } = require('../lib/plugin-parity/collector');
const { _poolProblems } = require('../lib/pool-status');
const api = require('../lib/api/plugin-parity');

const C1 = '1111111111111111111111111111111111111111';

function inventory(host, plugins) {
  return { host, bootedAt: 1000, plugins };
}

function record(id, over = {}) {
  return { id, name: null, version: null, commit: null, dirty: null, status: 'active', source: 'dev', ...over };
}

function boxReport(displayName, records) {
  return {
    instanceId: `m-${displayName}`,
    displayName,
    plugins: {
      ctm: inventory('ctm', records),
      memda: inventory('memda', records),
      configHash: 'config-hash',
    },
  };
}

const EXPECTED = { v: 1, plugins: [{ id: 'example-alpha', commit: C1 }], setBy: 'owner', setAt: 1, strictExtras: false };
const ROWS = [{ instanceId: 'm-box-a', displayName: 'box-a' }, { instanceId: 'm-box-b', displayName: 'box-b' }];

function byMachine(drift) {
  return Object.fromEntries(drift.boxes.map((box) => [box.machineId, box]));
}

// ── the fan-out ──────────────────────────────────────────────────────────────────────────────────

describe('the fan-out calls self locally and every peer once, in parallel', () => {
  test('self runs the local op, a peer is dialled, and both boxes return', async () => {
    const seen = { self: 0, peers: [] };
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => ROWS,
      readExpected: () => ({ value: EXPECTED, rev: 7 }),
      runSelf: async () => { seen.self += 1; return boxReport('box-a', [record('example-alpha', { commit: C1 })]); },
      callPeer: async (row) => { seen.peers.push(row.instanceId); return boxReport('box-b', [record('example-alpha', { commit: C1 })]); },
      peerTimeoutMs: 50,
    });

    const drift = await collector.collect({});
    assert.equal(seen.self, 1, 'the local op ran exactly once');
    assert.deepEqual(seen.peers, ['m-box-b'], 'only the peer row was dialled');
    assert.equal(drift.rev, 7, 'the register rev rides out');
    assert.equal(drift.boxes.length, 2);
    assert.deepEqual(drift.boxes.map((box) => box.status), ['parity', 'parity']);
    assert.equal(drift.key.length, 64, 'a sha256 key');
  });

  test('a peer that never answers times out as unreachable, and the reachable box still returns', async () => {
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => ROWS,
      readExpected: () => ({ value: EXPECTED, rev: 1 }),
      runSelf: async () => boxReport('box-a', [record('example-alpha', { commit: C1 })]),
      // The stub never settles; the collector's OWN deadline must turn it into a named failure.
      callPeer: () => new Promise(() => {}),
      peerTimeoutMs: 25,
    });

    const drift = await collector.collect({});
    const boxes = byMachine(drift);
    assert.equal(boxes['m-box-a'].status, 'parity', 'the reachable box is unaffected');
    assert.equal(boxes['m-box-b'].status, 'unreachable', 'the timed-out peer is unreachable');
  });

  test('a peer call that REJECTS is unreachable too (the same Error path, no timeout needed)', async () => {
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => ROWS,
      readExpected: () => ({ value: EXPECTED, rev: 1 }),
      runSelf: async () => boxReport('box-a', [record('example-alpha', { commit: C1 })]),
      callPeer: async () => { throw new Error('connect ECONNREFUSED'); },
      peerTimeoutMs: 50,
    });
    const drift = await collector.collect({});
    assert.equal(byMachine(drift)['m-box-b'].status, 'unreachable');
  });

  test('the local op is dialled even when no row names this machine (self is always reported)', async () => {
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => [],
      readExpected: () => ({ value: EXPECTED, rev: 1 }),
      runSelf: async () => boxReport('box-a', [record('example-alpha', { commit: C1 })]),
      callPeer: async () => { throw new Error('should not be called'); },
      peerTimeoutMs: 50,
    });
    const drift = await collector.collect({});
    assert.deepEqual(drift.boxes.map((box) => box.machineId), ['m-box-a']);
    assert.equal(drift.boxes[0].status, 'parity');
  });

  test('with no injected identity, the local op runs first to learn the self id (and is not dialled as a peer)', async () => {
    const dialled = [];
    const collector = createPluginCollector({
      listMachines: () => ROWS,
      readExpected: () => ({ value: EXPECTED, rev: 1 }),
      runSelf: async () => boxReport('box-a', [record('example-alpha', { commit: C1 })]),
      callPeer: async (row) => { dialled.push(row.instanceId); return boxReport('box-b', [record('example-alpha', { commit: C1 })]); },
      peerTimeoutMs: 50,
    });
    const drift = await collector.collect({});
    assert.deepEqual(dialled, ['m-box-b'], 'box-a is recognised as self from its own report');
    assert.equal(drift.boxes.length, 2);
  });

  test('no expectation set (readExpected returns null) makes every box no_expectation', async () => {
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => ROWS,
      readExpected: () => null,
      runSelf: async () => boxReport('box-a', [record('example-alpha', { commit: C1 })]),
      callPeer: async () => boxReport('box-b', [record('example-alpha', { commit: C1 })]),
      peerTimeoutMs: 50,
    });
    const drift = await collector.collect({});
    assert.equal(drift.expected, null);
    assert.deepEqual(drift.boxes.map((box) => box.status), ['no_expectation', 'no_expectation']);
  });
});

// ── the cache ────────────────────────────────────────────────────────────────────────────────────

describe('cache: one fan-out per 30 s window, and force re-fans-out', () => {
  test('two collect() calls inside the window fan out once; force:true fans out again', async () => {
    let t = 1_000_000;
    let selfCalls = 0;
    let peerCalls = 0;
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => ROWS,
      readExpected: () => ({ value: EXPECTED, rev: 1 }),
      now: () => t,
      runSelf: async () => { selfCalls += 1; return boxReport('box-a', [record('example-alpha', { commit: C1 })]); },
      callPeer: async () => { peerCalls += 1; return boxReport('box-b', [record('example-alpha', { commit: C1 })]); },
      peerTimeoutMs: 50,
    });

    const first = await collector.collect({});
    t += 10_000; // +10 s: still inside the 30 s window
    const second = await collector.collect({});
    assert.equal(selfCalls, 1, 'the second call was served from cache');
    assert.equal(peerCalls, 1);
    assert.equal(first, second, 'the cached PoolDrift object is returned unchanged');
    assert.equal(collector.cached(), first, 'cached() answers the last fan-out with no I/O');

    t += 25_000; // window expired (35 s total)
    await collector.collect({});
    assert.equal(selfCalls, 2, 'the window expired, so a fresh fan-out ran');
    assert.equal(peerCalls, 2);

    await collector.collect({ force: true });
    assert.equal(selfCalls, 3, 'force bypasses the cache');
    assert.equal(peerCalls, 3);
  });

  test('cached() is null before the first collect and never fans out', () => {
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => { throw new Error('cached() must not read the catalog'); },
      runSelf: async () => { throw new Error('cached() must not run the op'); },
    });
    assert.equal(collector.cached(), null);
  });
});

// ── fetchMachineReport (the adopt fetch) ─────────────────────────────────────────────────────────

describe('fetchMachineReport: one box\'s report, or null — never a throw', () => {
  test('self runs the local op, a peer is dialled with the deadline, an unknown id is null', async () => {
    const dialled = [];
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => ROWS,
      runSelf: async () => boxReport('box-a', [record('example-alpha', { commit: C1 })]),
      callPeer: async (row, opts) => {
        dialled.push({ id: row.instanceId, timeoutMs: opts.timeoutMs });
        return boxReport('box-b', [record('example-alpha', { commit: C1 })]);
      },
      peerTimeoutMs: 4000,
    });

    assert.equal((await collector.fetchMachineReport('m-box-a')).displayName, 'box-a');
    assert.equal((await collector.fetchMachineReport('m-box-b')).displayName, 'box-b');
    assert.deepEqual(dialled, [{ id: 'm-box-b', timeoutMs: 4000 }], 'the peer gets the configured deadline');
    assert.equal(await collector.fetchMachineReport('m-box-zzz'), null, 'an unknown box is never dialled');
    assert.equal(await collector.fetchMachineReport(''), null);
  });

  test('a failing peer fetch answers null (the route turns that into machine_report_unavailable)', async () => {
    const collector = createPluginCollector({
      selfInstanceId: 'm-box-a',
      listMachines: () => ROWS,
      runSelf: async () => boxReport('box-a', []),
      callPeer: async () => { throw new Error('peer down'); },
      peerTimeoutMs: 25,
    });
    assert.equal(await collector.fetchMachineReport('m-box-b'), null);
  });
});

// ── pool-status problems ─────────────────────────────────────────────────────────────────

describe('plugin_drift appears exactly when a cached box is drift or unreported', () => {
  function statusWith(cachedDrift) {
    const collector = { cached: () => cachedDrift };
    return _poolProblems(null, false, collector);
  }

  test('parity and no_expectation raise nothing', () => {
    assert.deepEqual(statusWith({ boxes: [{ status: 'parity' }, { status: 'no_expectation' }] }), []);
  });

  test('drift raises plugin_drift', () => {
    assert.deepEqual(statusWith({ boxes: [{ status: 'parity' }, { status: 'drift' }] }), ['plugin_drift']);
  });

  test('unreported raises plugin_drift', () => {
    assert.deepEqual(statusWith({ boxes: [{ status: 'unreported' }] }), ['plugin_drift']);
  });

  test('unreachable-only does NOT raise plugin_drift', () => {
    assert.deepEqual(statusWith({ boxes: [{ status: 'unreachable' }] }), []);
  });

  test('no collector, or no cached fan-out yet, raises nothing', () => {
    assert.deepEqual(_poolProblems(null, false, null), []);
    assert.deepEqual(statusWith(null), []);
  });

  test('a cached fan-out that throws reads as "no drift known"', () => {
    assert.deepEqual(_poolProblems(null, false, { cached: () => { throw new Error('boom'); } }), []);
  });
});

// ── GET /api/pool/plugins ────────────────────────────────────────────────────────────────────────

describe('GET /api/pool/plugins returns the PoolDrift shape', () => {
  function makeRes() {
    return { statusCode: 0, body: null };
  }

  test('a configured collector answers 200 { ok:true, ...PoolDrift }', async () => {
    const drift = { expected: EXPECTED, rev: 3, boxes: [{ machineId: 'm-box-a', status: 'parity' }], key: 'k'.repeat(64) };
    api.configure({
      collector: { collect: async () => drift },
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req.body,
    });
    try {
      const res = makeRes();
      await api.handlePlugins({}, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, { ok: true, ...drift });
    } finally {
      api._resetForTests();
    }
  });

  test('with no collector the route answers 503 pool_config_unavailable (never an invented picture)', async () => {
    api.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req.body,
    });
    try {
      const res = makeRes();
      await api.handlePlugins({}, res);
      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.body, { ok: false, code: 'pool_config_unavailable' });
    } finally {
      api._resetForTests();
    }
  });

  test('a collector that throws is reported unavailable, never a thrown handler', async () => {
    api.configure({
      collector: { collect: async () => { throw new Error('fan-out failed'); } },
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req.body,
    });
    try {
      const res = makeRes();
      await api.handlePlugins({}, res);
      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.body, { ok: false, code: 'pool_config_unavailable' });
    } finally {
      api._resetForTests();
    }
  });
});

// ── the process singleton the status path reads ──────────────────────────────────────────────────

describe('shared collector singleton', () => {
  test('setSharedCollector publishes a collector with cached(); a non-collector clears it', () => {
    _resetSharedForTests();
    const collector = { cached: () => null };
    assert.equal(setSharedCollector(collector), collector);
    setSharedCollector({ notACollector: true });
    const { sharedCollector } = require('../lib/plugin-parity/collector');
    assert.equal(sharedCollector(), null, 'a value without cached() is not published');
    _resetSharedForTests();
  });
});

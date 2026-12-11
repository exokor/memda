'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
// A fake member answers with this build's storage brand, as a real member CTM does.
const { storageBrandHeaders } = require('@memda/shared/storage-brand');
// (migration 104): the v1 brain pair (pullBrainOnce / pushBrainOnce / syncPeerBrainOnce /
// pruneLocalBrainOutbox) is gone; the v2 memory round rides the machine sweep and is asserted in
// the cases below.
const {
  parseSyncPeers,
  pollSyncPeerOnce,
  pushSyncPeerOnce,
  startHostedSyncWorker,
} = require('../lib/hosted-sync-worker');
const PEER_ENV = { CTM_SYNC_PEER_TOKEN: 'worker-peer-token', CTM_INSTANCE_ID: 'worker-local' };
// The production
// population runtime is FAIL-CLOSED — an unconfigured process admits nobody, so a positive test must
// SAY who is admitted instead of configuring the global singleton permissively. `admitted` gates the
// ambient engines (probe/catalog/fleet); `bulk` gates the feed round and the legacy env peer loop
// (defaults to the admitted set). Both are read LIVE, so a test can revoke mid-flight.
function fakePopulation({ admitted = [], bulk = null } = {}) {
  const admittedNow = () => admitted.slice();
  const bulkNow = () => (bulk === null ? admitted.slice() : bulk.slice());
  return {
    admittedPeerIds: admittedNow,
    isAdmittedPeer: (id) => admittedNow().includes(String(id)),
    bulkReplicaPeerIds: bulkNow,
    isBulkReplicaPeer: (id) => bulkNow().includes(String(id)),
  };
}
// ---------------------------------------------------------------------------
// The worker starts because peers are CONFIGURED. The retired
// hybrid-sync enable flag is not consulted (this file keeps its name only to
// prove it is ignored — an explicit '1' with no peers must NOT start, and an
// explicit '0' WITH a peer must start).
// ---------------------------------------------------------------------------

function _pushDb(overrides = {}) {
  const delivered = [];
  return {
    delivered,
    getCurrentHostedInstanceId() { return 'laptop-local'; },
    getSyncOutboxDeliveredSeq() { return 0; },
    listSyncOutbox() { return []; },
    markSyncOutboxDeliveredThrough(seq, opts) { delivered.push([seq, opts]); return 1; },
    getSyncHighWaterMark() { return 0; },
    ...overrides,
  };
}
// --- The machine registry rides this
// tick. These three tests pin the RUNNING-WORKER half of the outcome contract plus the boot seed; the policy
// itself (pin/mismatch/health walk/self-suspicion) lives in tests/machine-registry.test.js.

function _machineWorker({ machineRows = [], recordProbe = null, env = null, population = null, memdaClient = null, intervalMs = 60 * 60 * 1000 } = {}) {
  const probeWrites = [];
  const machineUrls = [];
  const upserts = [];
  const db = _pushDb({
    listMachineRows: () => machineRows.map((row) => ({ ...row })),
    upsertMachineRow: (row) => { upserts.push(row); return 1; },
    recordMachineProbe: (instanceId, patch) => {
      if (recordProbe) recordProbe(instanceId, patch);
      probeWrites.push({ instanceId, patch });
      return 1;
    },
  });
  const fetch = async (url) => {
    const reply = (body) => ({ ok: true, status: 200, headers: storageBrandHeaders(), json: async () => body });
    if (url.startsWith('http://machine.example')) {
      machineUrls.push(url);
      return reply({ ok: true, manifest: { instanceId: 'box-a' } });
    }
    if (url.endsWith('/api/sync/manifest')) return reply({ ok: true, instanceId: 'ctm-box-a' });
    return reply({ ok: true, entries: [], applied: 0, delivered: 0, lastSeq: 0 });
  };
  const started = startHostedSyncWorker({
    env: env || {
      CTM_SYNC_PEERS: 'ctm-box-a=http://127.0.0.1:3556',
      CTM_SYNC_PEER_TOKEN: 'worker-peer-token',
      CTM_INSTANCE_ID: 'laptop-local',
    },
    db,
    fetch,
    // The sweep is AMBIENT, so this harness admits exactly the machine it registers, and the
    // legacy env peer loop is gated by the explicit bulk (standby) set.
    population: population || fakePopulation({ admitted: ['box-a'], bulk: ['ctm-box-a'] }),
    // The sweep's brain round reads the hub's OWN Memda first. A stub keeps the test off the
    // live loopback port and makes the round's verdict the same whether or not a Memda is running.
    memdaClient: memdaClient || fakeMemdaClient(),
    intervalMs,
  });
  return { started, db, probeWrites, machineUrls, upserts };
}
// --- The v2 brain
// replica round rides the SAME sweep. Membership is PAIRING — a registry row, not `CTM_SYNC_PEERS` —
// so these run with the peer list EMPTY; and the round's verdict rides the sweep result as
// `brainSync`, never folded into the probe verdict.

function _brainSweepWorker({ machineRows = [], env = null, memdaClient = null, brainUrls = [], population = null, populationData = null, populationHistory = null, allowLegacySync = null } = {}) {
  const db = _pushDb({
    listMachineRows: () => machineRows.map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  });
  const fetch = async (url) => {
    const reply = (body, status = 200) => ({ ok: status < 400, status, headers: storageBrandHeaders(), json: async () => body });
    if (url.endsWith('/api/sync/manifest')) return reply({ ok: true, manifest: { instanceId: 'box-a' } });
    if (url.includes('/api/sync/brain/v2/')) {
      brainUrls.push(url);
      if (url.endsWith('/api/sync/brain/v2/vector')) return reply({ ok: true, instanceId: 'box-a', vector: {}, clockSeedDone: true });
      if (url.endsWith('/api/sync/brain/v2/changes')) return reply({ ok: true, entries: [], more: false });
      if (url.endsWith('/api/sync/brain/v2/apply')) return reply({ ok: true, applied: 0, vector: {} });
    }
    if (url.includes('/api/providers/login-state')) return reply({ ok: true });
    if (url.includes('/api/agent-skills/inventory')) return reply({ ok: true, skills: [] });
    if (url.includes('/api/models/availability')) return reply({ ok: true, models: [] });
    if (url.includes('/api/host/stats')) return reply({ ok: true });
    return reply({ ok: true });
  };
  const started = startHostedSyncWorker({
    // Deliberately no CTM_SYNC_PEERS / CTM_SYNC_PEER_TOKEN(S): a member is a PAIRED machine, and the
    // memory domains must not depend on the CTM peer list.
    env: env || { CTM_INSTANCE_ID: 'hub-local' },
    db,
    fetch,
    // An EXPLICIT simulated population — 'box-a' is the admitted peer AND the one bulk
    // (standby) recipient, so the brain round runs for it without global state.
    population: population || fakePopulation({ admitted: ['box-a'], bulk: ['box-a'] }),
    // The native producer is injected EXPLICITLY here, so the worker's own lifecycle may
    // fence it (stop/start) without touching any process-wide singleton.
    ...(populationData ? { populationData } : {}),
    // The linear-history driver is injected the same EXPLICIT way (and only when a case wants
    // one — an omitted option must add no work and no field).
    ...(populationHistory ? { populationHistory } : {}),
    // The optional known-legacy-node exception for the explicit env loop (absent => zero allowed).
    ...(allowLegacySync ? { allowLegacySync } : {}),
    memdaClient: memdaClient || fakeMemdaClient(),
    intervalMs: 60 * 60 * 1000,
  });
  return { started, db };
}
// A stub for the hub's OWN Memda (127.0.0.1 loopback in production) — a real client here would
// dial the live primary port.
function fakeMemdaClient(log = []) {
  return {
    async requestJson(pathname, options = {}) {
      log.push(`${options.method || 'GET'} ${pathname}`);
      const reply = (json, status = 200) => ({ status, headers: {}, body: JSON.stringify(json), json });
      if (pathname === '/api/memda/sync/v2/vector') return reply({ ok: true, instanceId: 'hub-local', vector: {}, clockSeedDone: true });
      if (pathname === '/api/memda/sync/v2/changes') return reply({ ok: true, entries: [], more: false });
      if (pathname === '/api/memda/sync/v2/apply') return reply({ ok: true, applied: 0, vector: {} });
      if (pathname === '/api/memda/sync/v2/member-vector') return reply({ ok: true, recorded: true });
      if (pathname === '/api/memda/sync/v2/prune-tombstones') return reply({ ok: true, pruned: 0 });
      return reply({ ok: true });
    },
  };
}
// ---------------------------------------------------------------------------------------------
// The probe walk's PLANNED
// RESTART hold, driven directly with an injected clock, fetch and ledger store — no worker, no
// timers, no wall clock.
// ---------------------------------------------------------------------------------------------

const machineRegistry = require('../lib/machine-registry');
const RESTART_BOX = 'box-restart-planned';
const RESTART_T0 = 1_900_000_000_000;
/** The db owner seam both entry points write through, with the probe writes recorded for asserts. */
function restartDb() {
  const rows = new Map([[RESTART_BOX, {
    instanceId: RESTART_BOX, displayName: 'restart box', url: 'http://box.restart', enabled: 1,
    health: 'reachable', healthDetail: '', lastSeenAt: RESTART_T0,
  }]]);
  const writes = [];
  return {
    writes,
    health: () => rows.get(RESTART_BOX).health,
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: (instanceId, next) => {
      writes.push({ instanceId, next });
      const row = rows.get(instanceId) || {};
      rows.set(instanceId, { ...row, health: next.health, healthDetail: next.healthDetail, lastSeenAt: next.lastSeenAt });
      return 1;
    },
  };
}
/** A manifest fetch: the box answers `/api/sync/manifest` when alive, 404s every other route. */
function boxFetch(alive) {
  return async (url) => (alive && String(url).endsWith('/api/sync/manifest')
    ? { ok: true, status: 200, json: async () => ({ manifest: { instanceId: RESTART_BOX } }) }
    : { ok: false, status: 404, json: async () => ({}) });
}
function restartDeps(db, transitions, at) {
  return { db, now: () => at, healthTransitions: { append: (row) => transitions.push(row) }, awayPathProxyExists: false };
}
// ---------------------------------------------------------------------------------------------
// The
// production timer passes an EXPLICIT admitted-target scope into every ambient engine, and the
// legacy env peer loop is gated by the same bulk (standby) admission. `[]` is ZERO work, never
// "all"; an env URL with no pinned id is skipped rather than identity-discovered.
//
// The harness records every remote fetch and every LOCAL Memda call, so "zero remote fetches" and
// "zero local Memda calls" are asserted separately.
// ---------------------------------------------------------------------------------------------

function _scopedWorker({ machineRows = [], population, env = null, intervalMs = 60 * 60 * 1000, onRequest = null, allowLegacySync = null } = {}) {
  const remoteUrls = [];
  // The ACTUAL requests the worker makes, in order — method, url and the body already encoded
  // for the wire (`null` when the leg has none). Tests assert THIS record: a set of hosts cannot tell
  // "stopped dispatching" from "dispatched to the same hosts again".
  const requests = [];
  const memdaLog = [];
  const db = _pushDb({
    listMachineRows: () => machineRows.map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  });
  const fetch = async (url, options = {}) => {
    const request = {
      method: String(options.method || 'GET'),
      url: String(url),
      body: options.body === undefined ? null : String(options.body),
    };
    requests.push(request);
    remoteUrls.push(request.url);
    // Test DI seam: a test may HOLD a known leg open (return an unawaited deferred promise) so a
    // revocation lands at a known point inside an awaited window instead of racing a timer.
    if (onRequest) await onRequest(request);
    const reply = (body) => ({ ok: true, status: 200, headers: storageBrandHeaders(), json: async () => body });
    // A machine row's manifest must name ITS OWN pinned row id: answering a fixed id would read as
    // `machine_identity_mismatch`, which skips every post-probe leg and silently under-counts a scope
    // proof. The legacy env peer lane (no matching row) keeps the fixed pinned id its test names.
    const row = machineRows.find((machine) => request.url.startsWith(String(machine.url)));
    if (request.url.endsWith('/api/sync/manifest')) {
      return reply({ ok: true, manifest: { instanceId: row ? row.instanceId : 'box-x' } });
    }
    if (request.url.includes('/api/sync/brain/v2/')) {
      if (request.url.endsWith('/api/sync/brain/v2/vector')) return reply({ ok: true, instanceId: 'box-x', vector: {}, clockSeedDone: true });
      return reply({ ok: true, entries: [], more: false });
    }
    if (request.url.includes('/api/fleet/status')) return reply({ ok: true, head: '', state: 'idle' });
    return reply({ ok: true });
  };
  const started = startHostedSyncWorker({
    env: env || { CTM_INSTANCE_ID: 'hub-local' },
    db,
    fetch,
    population,
    // The OPTIONAL known-legacy allowance — an OMITTED key must stay absent (the fail-closed
    // twin), so it is spread, never set to `undefined`.
    ...(allowLegacySync ? { allowLegacySync } : {}),
    memdaClient: fakeMemdaClient(memdaLog),
    intervalMs,
  });
  return { started, remoteUrls, requests, memdaLog };
}
function scopedRow(instanceId, host) {
  return {
    instanceId, displayName: instanceId, url: `http://${host}`, memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
  };
}
test('parseSyncPeers supports id=url entries and allowlist', () => {
  const peers = parseSyncPeers({
    CTM_SYNC_PEERS: 'peer-a=https://a.example,peer-b=https://b.example',
    CTM_SYNC_PEER_ALLOWLIST: 'peer-b',
  });
  assert.equal(peers.length, 1);
  assert.equal(peers[0].instanceId, 'peer-b');
  assert.equal(peers[0].url, 'https://b.example');
});
test('pollSyncPeerOnce applies contiguous entries and acknowledges remote outbox', async () => {
  const calls = [];
  const db = {
    getSyncHighWaterMark(source) {
      assert.equal(source, 'peer-a');
      return 0;
    },
    applySyncEntries(input) {
      assert.equal(input.sourceInstanceId, 'peer-a');
      assert.equal(input.enforceContinuity, true);
      assert.equal(input.entries.length, 1);
      return { ok: true, applied: 1 };
    },
  };
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/sync/manifest')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'peer-a' }) };
    }
    if (url.includes('/api/sync/outbox?')) {
      assert.match(url, /limit=100/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          entries: [{ seq: 1, sourceInstanceId: 'peer-a', entityType: 'prompt', entityId: 'p1', op: 'upsert' }],
        }),
      };
    }
    if (url.endsWith('/api/sync/outbox/ack')) {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { throughSeq: 1 });
      return { ok: true, status: 200, json: async () => ({ ok: true, delivered: 1 }) };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const result = await pollSyncPeerOnce({
    peer: { instanceId: 'peer-a', url: 'https://peer.example/' },
    db,
    fetch,
    env: PEER_ENV,
  });

  assert.equal(result.ok, true);
  assert.equal(result.applied, 1);
  assert.equal(result.acked, 1);
  assert.equal(calls.length, 3);
});
test('pollSyncPeerOnce remembers source id for URL-only peers', async () => {
  const seenHwmSources = [];
  const peer = { url: 'https://peer.example/' };
  const db = {
    getSyncHighWaterMark(source) {
      seenHwmSources.push(source);
      return source ? 1 : 0;
    },
    applySyncEntries(input) {
      return { ok: true, applied: input.entries.length };
    },
  };
  const fetch = async (url, options = {}) => {
    if (url.endsWith('/api/sync/manifest')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'peer-learned' }) };
    }
    if (url.includes('/api/sync/outbox?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          entries: [{ seq: 1, sourceInstanceId: 'peer-learned', entityType: 'prompt', entityId: 'p1', op: 'upsert' }],
        }),
      };
    }
    assert.equal(options.method, 'POST');
    return { ok: true, status: 200, json: async () => ({ ok: true, delivered: 1 }) };
  };

  await pollSyncPeerOnce({ peer, db, fetch, env: PEER_ENV });
  await pollSyncPeerOnce({ peer, db, fetch, env: PEER_ENV });

  assert.equal(peer.resolvedInstanceId, 'peer-learned');
  assert.deepEqual(seenHwmSources, ['peer-learned', 'peer-learned']);
});
test('pollSyncPeerOnce drains multiple bounded batches', async () => {
  const seenAfter = [];
  const db = {
    getSyncHighWaterMark() { return 0; },
    applySyncEntries(input) {
      return { ok: true, applied: input.entries.length };
    },
  };
  const fetch = async (url, options = {}) => {
    if (url.endsWith('/api/sync/manifest')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'peer-drain' }) };
    }
    if (url.includes('/api/sync/outbox?')) {
      const parsed = new URL(url);
      seenAfter.push(parsed.searchParams.get('after_seq'));
      const after = Number(parsed.searchParams.get('after_seq') || 0);
      const entries = after === 0
        ? [
            { seq: 1, sourceInstanceId: 'peer-drain', entityType: 'prompt', entityId: 'p1', op: 'upsert' },
            { seq: 2, sourceInstanceId: 'peer-drain', entityType: 'prompt', entityId: 'p2', op: 'upsert' },
          ]
        : [{ seq: 3, sourceInstanceId: 'peer-drain', entityType: 'prompt', entityId: 'p3', op: 'upsert' }];
      return { ok: true, status: 200, json: async () => ({ ok: true, entries }) };
    }
    assert.equal(options.method, 'POST');
    return { ok: true, status: 200, json: async () => ({ ok: true, delivered: 1 }) };
  };

  const result = await pollSyncPeerOnce({
    peer: { instanceId: 'peer-drain', url: 'https://peer.example/' },
    db,
    fetch,
    env: PEER_ENV,
    batchLimit: 2,
  });

  assert.equal(result.ok, true);
  assert.equal(result.fetched, 3);
  assert.equal(result.batches, 2);
  assert.deepEqual(seenAfter, ['0', '2']);
});
test('pollSyncPeerOnce rejects source identity spoofing', async () => {
  const db = {
    getSyncHighWaterMark() { return 0; },
    applySyncEntries() { throw new Error('should not apply spoofed entry'); },
  };
  const fetch = async (url) => {
    if (url.endsWith('/api/sync/manifest')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'peer-real' }) };
    }
    if (url.includes('/api/sync/outbox?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          entries: [{ seq: 1, sourceInstanceId: 'peer-spoof', entityType: 'prompt', entityId: 'p1', op: 'upsert' }],
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  await assert.rejects(
    () => pollSyncPeerOnce({ peer: { instanceId: 'peer-real', url: 'https://peer.example/' }, db, fetch, env: PEER_ENV }),
    /peer_source_instance_mismatch/
  );
});
test('pollSyncPeerOnce backs off while a sync gap conflict is open', async () => {
  const db = {
    getOpenSyncGapConflict(source) {
      assert.equal(source, 'peer-gap');
      return {
        reason: 'sync_gap',
        expectedSeq: 2,
        actualSeq: 4,
        lastSeenAt: new Date().toISOString(),
      };
    },
    getSyncHighWaterMark() {
      throw new Error('should not fetch hwm during gap backoff');
    },
  };
  const fetch = async () => {
    throw new Error('should not fetch peer during gap backoff');
  };

  const result = await pollSyncPeerOnce({
    peer: { instanceId: 'peer-gap', resolvedInstanceId: 'peer-gap', manifestResolved: true, url: 'https://peer.example/' },
    db,
    fetch,
    env: PEER_ENV,
  });

  assert.equal(result.ok, false);
  assert.equal(result.backoff, true);
  assert.equal(result.fetched, 0);
  assert.equal(result.conflict.reason, 'sync_gap');
});
test('pollSyncPeerOnce applies a resync snapshot after repeated gap conflicts', async () => {
  const calls = [];
  const db = {
    getOpenSyncGapConflict(source) {
      assert.equal(source, 'peer-gap');
      return {
        reason: 'sync_gap',
        expectedSeq: 2,
        actualSeq: 4,
        occurrences: 3,
        lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      };
    },
    applySyncSnapshot(input) {
      assert.equal(input.sourceInstanceId, 'peer-gap');
      assert.equal(input.resetHwmTo, 42);
      assert.equal(input.entries.length, 1);
      return { ok: true, applied: 1, resetHwmTo: 42 };
    },
  };
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/sync/resync')) {
      assert.equal(options.method, 'POST');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          resetHwmTo: 42,
          entries: [{ entityType: 'prompt', entityId: 'p1', op: 'upsert' }],
        }),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const result = await pollSyncPeerOnce({
    peer: { instanceId: 'peer-gap', resolvedInstanceId: 'peer-gap', manifestResolved: true, url: 'https://peer.example/' },
    db,
    fetch,
    env: PEER_ENV,
  });

  assert.equal(result.ok, true);
  assert.equal(result.resynced, true);
  assert.equal(result.applied, 1);
  assert.equal(calls.length, 1);
});
test('pollSyncPeerOnce fails fast when sync peer token is missing', async () => {
  await assert.rejects(
    () => pollSyncPeerOnce({
      peer: { instanceId: 'peer-a', url: 'https://peer.example/' },
      db: { getSyncHighWaterMark() { return 0; } },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      env: { CTM_INSTANCE_ID: 'worker-local' },
    }),
    /sync_peer_token_required/
  );
});
test('hosted sync worker does not start with zero peers', () => {
  const started = startHostedSyncWorker({
    env: { CTM_HYBRID_SYNC_ENABLED: '1', CTM_INSTANCE_ID: 'laptop-local' },
    db: _pushDb(),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
  });
  try {
    assert.equal(started.started, false);
    assert.equal(started.reason, 'no_peers');
  } finally {
    started.stop();
  }
});
test('hosted sync worker starts with one peer and no enable flag', async () => {
  const started = startHostedSyncWorker({
    env: {
      CTM_SYNC_PEERS: 'ctm-box-a-3456=http://127.0.0.1:3556',
      CTM_SYNC_PEER_TOKEN: 'worker-peer-token',
      CTM_INSTANCE_ID: 'laptop-local',
    },
    db: _pushDb(),
    fetch: async (url) => {
      if (url.endsWith('/api/sync/manifest')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'ctm-box-a-3456' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, entries: [] }) };
    },
    intervalMs: 60 * 60 * 1000,
  });
  try {
    assert.equal(started.started, true);
    assert.equal(started.peers.length, 1);
    assert.equal(started.status().started, true);
  } finally {
    started.stop();
  }
});
test('pushSyncPeerOnce advances the peer outbox cursor on an accepted batch', async () => {
  const db = _pushDb({
    listSyncOutbox(input) {
      // F4: a push read is peer-identified, so it also records what was SERVED to this peer —
      // the ceiling `markSyncOutboxDeliveredThrough` clamps the ack to below.
      assert.deepEqual(input, { afterSeq: 0, limit: 100, includeDelivered: true, peerInstanceId: 'box-a' });
      return [
        { seq: 1, entityType: 'prompt', entityId: 'p1', op: 'upsert' },
        { seq: 2, entityType: 'folder', entityId: 'f1', op: 'upsert' },
      ];
    },
  });
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/sync/apply')) {
      const body = JSON.parse(options.body);
      assert.equal(body.sourceInstanceId, 'laptop-local');
      assert.equal(body.entries.length, 2);
      assert.notEqual(body.snapshot, true);
      return { ok: true, status: 200, json: async () => ({ ok: true, applied: 2 }) };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const result = await pushSyncPeerOnce({
    peer: { instanceId: 'box-a', resolvedInstanceId: 'box-a', manifestResolved: true, url: 'http://127.0.0.1:3556' },
    db,
    fetch,
    env: { CTM_SYNC_PEER_TOKEN: 'worker-peer-token', CTM_INSTANCE_ID: 'laptop-local' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.pushed, 2);
  assert.equal(result.resynced, false);
  assert.deepEqual(db.delivered, [[2, { peerInstanceId: 'box-a' }]]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers['X-CTM-Sync-Peer'], 'laptop-local');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer worker-peer-token');
});
test('pushSyncPeerOnce leaves the outbox cursor untouched when the peer rejects the batch', async () => {
  const db = _pushDb({
    listSyncOutbox() {
      return [{ seq: 7, entityType: 'ctm_session', entityId: 's1', op: 'upsert' }];
    },
  });
  const fetch = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ ok: false, conflict: { reason: 'content_generation_stale', entityId: 's1' } }),
  });

  await assert.rejects(
    () => pushSyncPeerOnce({
      peer: { instanceId: 'box-a', resolvedInstanceId: 'box-a', manifestResolved: true, url: 'http://127.0.0.1:3556' },
      db,
      fetch,
      env: { CTM_SYNC_PEER_TOKEN: 'worker-peer-token', CTM_INSTANCE_ID: 'laptop-local' },
    }),
    /content_generation_stale/
  );
  assert.deepEqual(db.delivered, [], 'a rejected batch must not advance sync_outbox_peer_hwm');
});
test('pushSyncPeerOnce re-sends a snapshot when the receiver reports a seq gap', async () => {
  const outbox = [{ seq: 9, entityType: 'prompt', entityId: 'p9', op: 'upsert' }];
  const db = _pushDb({
    listSyncOutbox(input) {
      return outbox.filter((row) => row.seq > input.afterSeq);
    },
    createSyncLocalSnapshot() {
      return {
        ok: true,
        resetHwmTo: 12,
        entries: [{ entityType: 'prompt', entityId: 'p1', op: 'upsert' }],
      };
    },
  });
  const posts = [];
  const fetch = async (url, options = {}) => {
    posts.push(JSON.parse(options.body));
    if (posts.length === 1) {
      return { ok: false, status: 409, json: async () => ({ ok: false, conflict: { reason: 'sync_gap', expectedSeq: 8, actualSeq: 9 } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, applied: 1 }) };
  };

  const result = await pushSyncPeerOnce({
    peer: { instanceId: 'box-a', resolvedInstanceId: 'box-a', manifestResolved: true, url: 'http://127.0.0.1:3556' },
    db,
    fetch,
    env: { CTM_SYNC_PEER_TOKEN: 'worker-peer-token', CTM_INSTANCE_ID: 'laptop-local' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.resynced, true);
  assert.equal(posts.length, 2, 'the gap batch must be replaced by a snapshot, not retried');
  assert.equal(posts[1].snapshot, true);
  assert.equal(posts[1].resetHwmTo, 12);
  assert.equal(posts[1].entries.length, 1);
  assert.deepEqual(db.delivered, [[12, { peerInstanceId: 'box-a' }]]);
});
test('pushSyncPeerOnce halves the batch once after a 413', async () => {
  const outbox = [
    { seq: 1, entityType: 'prompt', entityId: 'p1', op: 'upsert' },
    { seq: 2, entityType: 'prompt', entityId: 'p2', op: 'upsert' },
    { seq: 3, entityType: 'prompt', entityId: 'p3', op: 'upsert' },
    { seq: 4, entityType: 'prompt', entityId: 'p4', op: 'upsert' },
  ];
  const db = _pushDb({
    listSyncOutbox(input) {
      return outbox.filter((row) => row.seq > input.afterSeq).slice(0, input.limit);
    },
  });
  const sizes = [];
  const fetch = async (url, options = {}) => {
    const body = JSON.parse(options.body);
    sizes.push(body.entries.length);
    if (sizes.length === 1) {
      return { ok: false, status: 413, json: async () => ({ ok: false, error: 'request_body_too_large' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, applied: body.entries.length }) };
  };

  const result = await pushSyncPeerOnce({
    peer: { instanceId: 'box-a', resolvedInstanceId: 'box-a', manifestResolved: true, url: 'http://127.0.0.1:3556' },
    db,
    fetch,
    env: { CTM_SYNC_PEER_TOKEN: 'worker-peer-token', CTM_INSTANCE_ID: 'laptop-local' },
  });

  assert.deepEqual(sizes.slice(0, 3), [4, 2, 2]);
  assert.equal(result.ok, true);
  assert.equal(result.pushed, 4);
  assert.deepEqual(db.delivered, [[2, { peerInstanceId: 'box-a' }], [4, { peerInstanceId: 'box-a' }]]);
});
test('pollSyncPeerOnce re-fetches a smaller page when the batch exceeds the byte budget', async () => {
  const seenLimits = [];
  const big = 'x'.repeat(2000);
  const rows = [1, 2].map((seq) => ({
    seq, sourceInstanceId: 'peer-big', entityType: 'prompt', entityId: `p${seq}`, op: 'upsert', payload: { content: big },
  }));
  const db = {
    getSyncHighWaterMark() { return 0; },
    applySyncEntries(input) { return { ok: true, applied: input.entries.length }; },
  };
  const fetch = async (url) => {
    if (url.endsWith('/api/sync/manifest')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'peer-big' }) };
    }
    if (url.includes('/api/sync/outbox?')) {
      const parsed = new URL(url);
      const limit = Number(parsed.searchParams.get('limit') || 0);
      const after = Number(parsed.searchParams.get('after_seq') || 0);
      seenLimits.push(limit);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, entries: rows.filter((row) => row.seq > after).slice(0, limit) }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, delivered: 1 }) };
  };

  const result = await pollSyncPeerOnce({
    peer: { instanceId: 'peer-big', resolvedInstanceId: 'peer-big', manifestResolved: true, url: 'https://peer.example/' },
    db,
    fetch,
    env: PEER_ENV,
    batchLimit: 4,
    maxBatchBytes: 1024,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(seenLimits.slice(0, 3), [4, 2, 1]);
  assert.equal(result.fetched, 2);
});
test('a tick with zero registered machines performs zero machine fetches', async () => {
  const { started, machineUrls } = _machineWorker({ machineRows: [] });
  try {
    await waitFor(() => started.status().lastResult !== null, { timeoutMs: hangGuardMsFor(), label: 'first sync tick' });
    assert.deepEqual(machineUrls, []);
    assert.equal(started.status().machines.probed, 0);
    assert.equal(started.status().machines.hubNetworkSuspect, false);
  } finally {
    started.stop();
  }
});
test('a tick probes each ENABLED registered machine and stamps it reachable on the hub clock', async () => {
  const before = Date.now();
  const { started, probeWrites, machineUrls } = _machineWorker({
    machineRows: [{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://machine.example', memdaUrl: '',
      enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0,
    }],
  });
  try {
    await waitFor(() => started.status().lastResult !== null, { timeoutMs: hangGuardMsFor(), label: 'first sync tick' });
    // Box A readiness: a box whose manifest answered is also asked for its coding-CLI sign-in
    // truth on the same tick (machine-registry AGENT_AUTH_REFRESH_MS gates the re-reads).
    // Its own host sample rides the same pass (HOST_STATS_REFRESH_MS gate), so the
    // running worker performs exactly these three legs per reachable machine.
    // Remote agent skills: the box's own skill inventory rides the same pass under the
    // sign-in read's 60 s gate, between it and the host sample — a fourth leg, still no new timer.
    // Remote box model access: the box's own model reachability (no credentials) rides the
    // same pass as a fifth leg, between the skill inventory and the host sample — still no new timer.
    // The box's OWN available-agents answer rides the same pass under the sign-in
    // read's 60 s gate, immediately after it — a sixth leg, still no new timer.
    assert.deepEqual(machineUrls, [
      'http://machine.example/api/sync/manifest',
      'http://machine.example/api/access/status',
      'http://machine.example/api/providers/login-state',
      'http://machine.example/api/models/available-agents',
      'http://machine.example/api/agent-skills/inventory',
      'http://machine.example/api/models/availability',
      'http://machine.example/api/host/stats?latest=1',
    ]);
    const status = started.status();
    assert.equal(status.machines.probed, 1);
    assert.equal(status.machines.reachable, 1);
    assert.equal(status.lastResult.machineProbe.reachable, 1);
    assert.equal(probeWrites.length, 1);
    assert.equal(probeWrites[0].instanceId, 'box-a');
    assert.equal(probeWrites[0].patch.health, 'reachable');
    assert.ok(probeWrites[0].patch.lastSeenAt >= before, 'last_seen_at is the hub clock');
    // The probe never changes the sync verdict.
    assert.equal(status.lastResult.ok, true);
  } finally {
    started.stop();
  }
});
test('hub live check: with NO sync peer, registered machines are still probed (sync stays off)', async () => {
  // A hub can register a box from Settings -> Machines with only the peer TOKEN map; without a
  // sweep the machine's health froze at registration and a stopped box read "reachable" forever.
  const { started, probeWrites, machineUrls, upserts } = _machineWorker({
    env: { CTM_SYNC_PEER_TOKENS: 'hub=hub-token,box-a=box-token', CTM_INSTANCE_ID: 'laptop-local' },
    machineRows: [{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://machine.example', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
    }],
    // An EXPLICIT simulated population (never the permissive production singleton): the
    // registered box is the admitted AMBIENT target and — per the single-standby rule — the
    // one BULK recipient, which is what lets the brain round below run for it at all.
    population: fakePopulation({ admitted: ['box-a'], bulk: ['box-a'] }),
  });
  try {
    assert.equal(started.started, false, 'sync itself stays off: no peer is configured');
    assert.equal(started.reason, 'no_peers');
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first machines-only sweep' });
    // The machines-only sweep also reads the box's model reachability once it answered.
    // And its own available-agents answer, so the row can say whether the box has dsh.
    // And, because this box was admitted as the ONE standby BULK
    // recipient above — reachable alone is NOT enough — the same sweep runs the v2 brain round for
    // it: the member CTM front route, dialled with the peer-control credential. The member's vector
    // answer here carries no finished clock seed, so the round stops at `seed_pending` and never
    // reaches the hub's own Memda.
    assert.deepEqual(machineUrls, [
      'http://machine.example/api/sync/manifest',
      'http://machine.example/api/models/available-agents',
      'http://machine.example/api/models/availability',
      'http://machine.example/api/sync/brain/v2/vector',
    ]);
    assert.equal(started.status().machines.brainSync.members[0].state, 'seed_pending');
    assert.equal(started.status().machines.probed, 1);
    assert.equal(probeWrites.length, 1);
    assert.equal(probeWrites[0].instanceId, 'box-a');
    assert.equal(started.status().started, false, 'the status surfaces still read sync as off');
    assert.deepEqual(upserts, [], 'no peer => nothing is seeded');
  } finally {
    started.stop();
  }
});
test('boot seeds each configured peer into the registry as a DISABLED row', () => {
  const { started, upserts } = _machineWorker({ machineRows: [] });
  try {
    const status = started.status();
    assert.deepEqual(status.machineSeed, { seeded: 1, skipped: 0 });
    assert.equal(upserts.length, 1);
    assert.equal(upserts[0].instanceId, 'ctm-box-a');
    assert.equal(upserts[0].url, 'http://127.0.0.1:3556');
    assert.equal(upserts[0].enabled, 0, 'env seeding never auto-enables a machine');
  } finally {
    started.stop();
  }
});
test('boot seeding is idempotent — an already-registered peer is skipped', () => {
  const { started, upserts } = _machineWorker({
    machineRows: [{
      instanceId: 'ctm-box-a', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: Date.now(),
    }],
  });
  try {
    assert.deepEqual(started.status().machineSeed, { seeded: 0, skipped: 1 });
    assert.deepEqual(upserts, []);
  } finally {
    started.stop();
  }
});
test('with NO sync peer at all, the sweep still runs the brain round for a paired machine', async () => {
  const memorySync = require('../lib/memory-sync');
  memorySync._resetMemorySyncStateForTests();
  const memdaLog = [];
  const brainUrls = [];
  const { started } = _brainSweepWorker({
    machineRows: [{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://machine.example', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
    }],
    memdaClient: fakeMemdaClient(memdaLog),
    brainUrls,
  });
  try {
    assert.equal(started.started, false, 'the CTM peer sync itself is off');
    assert.equal(started.reason, 'no_peers');
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first machines-only sweep' });
    const status = started.status();
    assert.equal(status.machines.probed, 1);
    assert.deepEqual(status.machines.brainSync.members, [{ instanceId: 'box-a', state: 'synced', pulled: 0, pushed: 0 }]);
    assert.equal(status.machines.brainSync.ok, true);
    assert.ok(brainUrls.includes('http://machine.example/api/sync/brain/v2/vector'), 'the hub dialled the member CTM front route');
    assert.ok(memdaLog.includes('GET /api/memda/sync/v2/vector'), 'the hub read its own Memda brain');
    assert.ok(memdaLog.includes('POST /api/memda/sync/v2/member-vector'), 'the member vector was recorded back on the hub');
  } finally {
    started.stop();
  }
});
test('a throwing brain round is REPORTED as brainSync and never fails the probe sweep', async () => {
  const memorySync = require('../lib/memory-sync');
  memorySync._resetMemorySyncStateForTests();
  const original = memorySync.runBrainMemberRound;
  memorySync.runBrainMemberRound = async () => { throw new Error('brain round exploded'); };
  const { started } = _brainSweepWorker({
    machineRows: [{
      instanceId: 'box-a', displayName: 'box-a', url: 'http://machine.example', memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
    }],
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first machines-only sweep' });
    const status = started.status();
    assert.deepEqual(status.machines.brainSync, { ok: false, error: 'brain round exploded' });
    // The probe verdict is untouched by the brain fault.
    assert.equal(status.machines.probed, 1);
    assert.equal(status.machines.reachable, 1);
  } finally {
    started.stop();
    memorySync.runBrainMemberRound = original;
  }
});
test('a hold keeps a missed box restarting for 110 s and the first success ends it reachable', async () => {
  machineRegistry._resetMachineRegistryStateForTests();
  const db = restartDb();
  const transitions = [];

  await machineRegistry.notePlannedRestart(RESTART_BOX, { source: 'close-1012' }, restartDeps(db, transitions, RESTART_T0));
  assert.equal(db.health(), 'restarting', 'the announcement is a verdict this process holds');
  assert.deepEqual(transitions.map((row) => row.cause), ['planned-restart']);
  assert.equal(db.writes.length, 1, 'the announcement is the ONE owner write');

  const held = await machineRegistry.probeMachinesOnce({ fetchImpl: boxFetch(false) }, restartDeps(db, transitions, RESTART_T0 + 110_000));
  assert.equal(held.restarting, 1, `110 s of misses is inside the 120 s grace: ${JSON.stringify(held)}`);
  assert.equal(db.writes.length, 1, 'the hold writes nothing — a planned restart is not a failure and not a sample');
  assert.equal(transitions.length, 1, 'and no second ledger row');

  const up = await machineRegistry.probeMachinesOnce({ fetchImpl: boxFetch(true) }, restartDeps(db, transitions, RESTART_T0 + 115_000));
  assert.equal(up.reachable, 1, 'the first successful probe ends the hold through the ordinary path');
  assert.equal(db.health(), 'reachable');
});
test('past the 120 s grace the hold is dropped and the walk records unreachable, caused grace-expired', async () => {
  machineRegistry._resetMachineRegistryStateForTests();
  const db = restartDb();
  const transitions = [];

  await machineRegistry.notePlannedRestart(RESTART_BOX, { source: 'frame' }, restartDeps(db, transitions, RESTART_T0));
  const expired = await machineRegistry.probeMachinesOnce({ fetchImpl: boxFetch(false) }, restartDeps(db, transitions, RESTART_T0 + 130_000));

  assert.equal(expired.unreachable, 1, `130 s of silence is past the grace and the 60 s rule: ${JSON.stringify(expired)}`);
  assert.equal(db.health(), 'unreachable');
  const rows = transitions.filter((row) => row.cause === 'grace-expired');
  assert.equal(rows.length, 1, 'exactly one transition row carries the grace-expired cause');
  assert.equal(rows[0].from, 'restarting');
  assert.equal(rows[0].to, 'unreachable');
});
test('meta: 50 announce → 110 s of silence → success cycles never read unreachable', async () => {
  machineRegistry._resetMachineRegistryStateForTests();
  const db = restartDb();
  const transitions = [];
  const seen = new Set();

  for (let cycle = 0; cycle < 50; cycle += 1) {
    const at = RESTART_T0 + cycle * 600_000;
    await machineRegistry.notePlannedRestart(RESTART_BOX, { source: 'frame' }, restartDeps(db, transitions, at));
    const held = await machineRegistry.probeMachinesOnce({ fetchImpl: boxFetch(false) }, restartDeps(db, transitions, at + 110_000));
    seen.add(held.restarting === 1 ? 'restarting' : `other:${JSON.stringify(held)}`);
    const up = await machineRegistry.probeMachinesOnce({ fetchImpl: boxFetch(true) }, restartDeps(db, transitions, at + 111_000));
    seen.add(up.reachable === 1 ? 'reachable' : `other:${JSON.stringify(up)}`);
  }

  assert.deepEqual([...seen].sort(), ['reachable', 'restarting'], 'every cycle held restarting, then recovered');
  assert.equal(transitions.some((row) => row.to === 'unreachable'), false, 'an announced restart is never a death');
});
test('an unconfigured population with NO legacy allowance does ZERO remote fetches and ZERO local Memda calls', async () => {
  const { started, remoteUrls, memdaLog } = _scopedWorker({
    machineRows: [scopedRow('box-1', 'box1.example'), scopedRow('box-2', 'box2.example')],
    population: undefined, // no runtime injected => the FAIL-CLOSED singleton answers []
    // NO allowLegacySync option at all: an unknown/absent allowance is not a licence.
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first sweep' });
    assert.deepEqual(remoteUrls, [], 'an unconfigured runtime admits nobody');
    assert.deepEqual(memdaLog, [], 'and the hub never resolves or dials its own Memda');
    assert.equal(started.status().machines.probed, 0);
    assert.deepEqual(started.status().machines.results, []);
    assert.equal(started.status().machines.scope, 'population', 'no allowance ⇒ the population scope');
  } finally {
    started.stop();
  }
});
test('an explicit [] scope over a whole local roster is ZERO work, not "all"', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => scopedRow(`box-${i}`, `box${i}.example`));
  const { started, remoteUrls, memdaLog } = _scopedWorker({
    machineRows: rows,
    population: fakePopulation({ admitted: [], bulk: [] }),
    env: { CTM_SYNC_PEERS: 'ctm-peer=http://127.0.0.1:3777', CTM_SYNC_PEER_TOKEN: 'tok', CTM_INSTANCE_ID: 'hub-local' },
    // The allowance is stated EXPLICITLY false — [] still wins, and [] never means "all".
    allowLegacySync: () => false,
  });
  try {
    await waitFor(() => started.status().machines !== null, { timeoutMs: hangGuardMsFor(), label: 'first sweep' });
    assert.deepEqual(remoteUrls, [], '[] NEVER means all');
    assert.deepEqual(memdaLog, [], 'no Memda vector/changes/join/prune call either');
    assert.equal(started.status().machines.probed, 0);
    assert.deepEqual(started.status().machines.brainSync.members, [], 'the feed round resolved no member');
  } finally {
    started.stop();
  }
});

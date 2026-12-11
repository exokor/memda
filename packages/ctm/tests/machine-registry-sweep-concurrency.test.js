'use strict';

// The hub's
// machine sweep runs each box's POST-probe chain CONCURRENTLY across boxes, where it used to await one
// box's reads after another; the order of reads inside one box's chain is unchanged.
//
// No wall clock here, on purpose: a test in tests/ may not bound a measured duration
// (tools/test-timing-lint.js TM-2), and a timing bound is a load verdict anyway. The criterion
// ("one sweep finishes in < 1.5× one box's chain") is proved CAUSALLY instead — the fetch double
// records, for every call it serves, how many DISTINCT boxes had a post-probe read in flight, plus the
// full call log. Sequential code can only ever witness one box at a time (box 1's whole chain must
// finish before box 2 is dialled); concurrent code witnesses two, and box 2's first read is issued
// before box 1's last. Both detectors fail on the pre-change loop.
//
// Extends the same file with the safe access-status half: the peer read the probe chain
// makes, the coalescing/whitelist rules of lib/machine-access-status.js, and the last-probe-path
// classification. It rides the same injected clock and the same fetch double — no new timer, no port.
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-access-status.js ../../shared/plugin-host/access-contracts.js ../lib/machine-registry/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const registry = require('../lib/machine-registry');
const machineAccessStatus = require('../lib/machine-access-status');

const T0 = 1_700_000_000_000; // a fixed hub clock; never Date.now()

// The seven URLs one sweep dials per reachable box, in the order the chain issues them: the manifest
// probe leg first, then the six post-probe reads (the safe access status, then provider login-state,
// available-agents, agent-skills inventory, models availability and the host sample).
const MANIFEST_PATH = '/api/sync/manifest';
const CHAIN_PATHS = [
  '/api/access/status',
  '/api/providers/login-state',
  '/api/models/available-agents',
  '/api/agent-skills/inventory',
  '/api/models/availability',
  '/api/host/stats',
];

// --- fakes -----------------------------------------------------------------------------------

/** In-memory stand-in for db.js's machines owner functions (the write path is dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  return {
    rows,
    calls,
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', instanceId: row.instanceId });
      const previous = rows.get(row.instanceId) || { health: 'unknown', healthDetail: '', lastSeenAt: 0 };
      rows.set(row.instanceId, {
        ...previous, ...row, enabled: Number(row.enabled ?? 1) ? 1 : 0,
      });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
    deleteMachineRow(instanceId) {
      calls.push({ action: 'deleteMachineRow', instanceId });
      return rows.delete(instanceId) ? 1 : 0;
    },
    /** The receive side: mirror db.js's shape (upsert listed, delete unlisted prior members). */
    replaceRosterMachines({ members = [], selfInstanceId = '', removable = [] } = {}) {
      calls.push({ action: 'replaceRosterMachines', instanceId: selfInstanceId });
      const listed = members.filter((member) => member.instanceId && member.instanceId !== selfInstanceId);
      for (const member of listed) {
        rows.set(member.instanceId, {
          instanceId: member.instanceId,
          displayName: '', url: member.url || '', urls: [],
          memdaUrl: '', enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0,
        });
      }
      for (const id of removable) {
        if (id !== selfInstanceId && !listed.some((member) => member.instanceId === id)) rows.delete(id);
      }
      return { upserted: listed.length, deleted: 0 };
    },
  };
}

function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0, ...overrides,
  };
}

/** One box's own answer for a post-probe path, or a status number (a route the box does not serve). */
const DEFAULT_ANSWER = {
  // The box's own safe access summary. The answer fn is handed the box id, so each box
  // answers for ITSELF — a body naming another instance must never be stored.
  '/api/access/status': (boxId) => ({ schema: 1, instanceId: boxId, checkedAt: T0, revision: 1, methods: [{ schema: 1, pluginId: 'relay', instanceId: boxId, availability: 'available', enabled: true, enrolled: true, connector: 'connected', reason: null, origin: `https://${boxId}.relay.example.com`, providerOrigin: null, service: 'running', checkedAt: T0, certificateNotAfter: T0, quota: null }] }),
  '/api/providers/login-state': () => ({ providers: { claude: { account: { signedIn: true } }, codex: { account: { signedIn: false } } } }),
  '/api/models/available-agents': () => ({ ok: true, agents: { dsh: { available: true } } }),
  // An empty inventory has nothing unmanaged, so the hub never walks its own skill tree for it.
  '/api/agent-skills/inventory': () => ({ platform: 'linux', checkedAt: T0, skills: [], base: { items: [] } }),
  '/api/models/availability': () => 404, // a box that predates this: models stay null, the chain goes on
  '/api/host/stats': () => ({ latest: { at: T0, cpu: 0.5 } }),
};

/**
 * The box-side fetch double, and the concurrency WITNESS.
 *
 * `spec.boxes` lists the boxes in sweep order. `spec.missing` names boxes whose manifest probe throws
 * (an unreachable box); `spec.answers[boxId][pathname]` overrides one path's answer (a body, a status
 * number, or a raw-response function). Every call suspends once (`await Promise.resolve()`), exactly
 * like a network read, so the in-flight bookkeeping below observes the real interleaving rather than a
 * synchronous collapse.
 */
function boxFetch(spec = {}) {
  const boxes = spec.boxes || ['box-1'];
  const missing = new Set(spec.missing || []);
  const answers = spec.answers || {};
  const calls = [];
  const postInFlight = new Set(); // distinct boxes with a post-probe read in flight right now
  const perBoxInFlight = new Map();
  let maxBoxesInFlight = 0;
  let maxPerBoxInFlight = 0;

  const json = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  const status = (code) => Promise.resolve({ ok: false, status: code, json: async () => ({}) });

  const impl = async (url) => {
    const { hostname, pathname } = new URL(url);
    const boxId = hostname;
    const isPost = pathname !== MANIFEST_PATH;
    calls.push({ boxId, pathname, isPost });
    if (isPost) {
      postInFlight.add(boxId);
      maxBoxesInFlight = Math.max(maxBoxesInFlight, postInFlight.size);
      const here = (perBoxInFlight.get(boxId) || 0) + 1;
      perBoxInFlight.set(boxId, here);
      maxPerBoxInFlight = Math.max(maxPerBoxInFlight, here);
    }
    try {
      await Promise.resolve(); // a real suspension: the caller is mid-read from here on
      if (!isPost) {
        if (missing.has(boxId)) throw new Error('ECONNREFUSED');
        return await json({ manifest: { instanceId: boxId } });
      }
      const override = (answers[boxId] || {})[pathname];
      const answer = override === undefined ? DEFAULT_ANSWER[pathname] : override;
      if (typeof answer === 'number') return await status(answer);
      if (typeof answer === 'function') return await json(answer(boxId));
      return await json(answer);
    } finally {
      if (isPost) {
        postInFlight.delete(boxId);
        perBoxInFlight.set(boxId, (perBoxInFlight.get(boxId) || 1) - 1);
      }
    }
  };

  impl.calls = calls;
  impl.boxes = boxes;
  impl.pathsFor = (boxId) => calls.filter((call) => call.boxId === boxId).map((call) => call.pathname);
  impl.maxBoxesInFlight = () => maxBoxesInFlight;
  impl.maxPerBoxInFlight = () => maxPerBoxInFlight;
  return impl;
}

/** One sweep over the boxes in `spec`, with the fixed hub clock the module's stamps read. */
async function sweep(spec, deps = {}) {
  const db = spec.db || createFakeDb(spec.seed || spec.boxes.map((instanceId) => machineRow({ instanceId, url: `http://${instanceId}:3556` })));
  const fetchImpl = boxFetch(spec);
  const result = await registry.probeMachinesOnce({ fetchImpl }, { db, now: () => T0, ...deps });
  return { result, db, fetch: fetchImpl };
}

test.beforeEach(() => registry._resetMachineRegistryStateForTests());

// --- The boxes' chains overlap ---------------------------------------------------------

test('two boxes are read at the same time — the sweep waits for the slowest chain, not the sum', async () => {
  const { result, fetch } = await sweep({ boxes: ['box-1', 'box-2'] });

  assert.equal(result.ok, true);
  assert.equal(result.probed, 2);

  // The witness: while box 1 was still inside its chain, box 2 already had a read in flight. The
  // pre-change loop cannot produce this — it had to finish every one of box 1's reads first.
  assert.equal(fetch.maxBoxesInFlight(), 2, 'two boxes had post-probe reads in flight at once');

  const post = fetch.calls.filter((call) => call.isPost);
  const firstPost = (boxId) => post.findIndex((call) => call.boxId === boxId);
  const lastPost = (boxId) => post.length - 1 - [...post].reverse().findIndex((call) => call.boxId === boxId);
  assert.ok(firstPost('box-2') >= 0 && firstPost('box-1') >= 0, 'both boxes were read past their manifest');
  assert.ok(
    firstPost('box-2') < lastPost('box-1'),
    `box 2 starts (#${firstPost('box-2')}) before box 1 finishes (#${lastPost('box-1')})`,
  );
});

// --- Within one box the read order is unchanged ----------------------------------------

test('within one box the post-probe read order is exactly as it was, and one box never reads twice at once', async () => {
  const { fetch } = await sweep({ boxes: ['box-1', 'box-2'] });

  for (const boxId of ['box-1', 'box-2']) {
    assert.deepEqual(fetch.pathsFor(boxId), [MANIFEST_PATH, ...CHAIN_PATHS], `${boxId}'s read order`);
  }
  // Per-box caching is what makes the chains independent; a box that overlapped its OWN reads would
  // mean the chain was reordered, not merely interleaved with the other box's.
  assert.equal(fetch.maxPerBoxInFlight(), 1, 'no box ever had two reads in flight');

  // And the sleeves are per box: each box's own verdicts landed on its own row.
  assert.deepEqual(registry.agentAuthFor('box-1'), { claude: 'signed_in', codex: 'signed_out', checkedAt: T0 });
  assert.deepEqual(registry.agentAuthFor('box-2'), { claude: 'signed_in', codex: 'signed_out', checkedAt: T0 });
});

// --- A failing box does not prevent the other box's entries from updating ---------------

test('a box that never answers is skipped, and the other box\'s entries still update', async () => {
  const { result, db, fetch } = await sweep({ boxes: ['box-1', 'box-2'], missing: ['box-2'] });

  assert.equal(result.probed, 2);
  assert.equal(result.reachable, 1);
  // The silent box is asked its manifest and nothing else (a box that did not answer tells the hub
  // nothing about its CLIs), while the answering box ran its whole chain.
  assert.deepEqual(fetch.pathsFor('box-2'), [MANIFEST_PATH]);
  assert.deepEqual(fetch.pathsFor('box-1'), [MANIFEST_PATH, ...CHAIN_PATHS]);

  assert.equal(db.rows.get('box-1').lastSeenAt, T0, 'the answering box recorded the sweep');
  assert.equal(db.rows.get('box-2').lastSeenAt, 0, 'the silent box kept its previous last-seen');
  assert.equal(registry.agentAuthFor('box-1').checkedAt, T0);
  assert.equal(registry.agentAuthFor('box-2'), null);
  assert.equal(registry.hostStatsFor('box-1').checkedAt, T0);
});

test('a fault inside ONE box\'s chain is REPORTED and abandoned for that box alone', async () => {
  // The hostile payload is a box-side body whose `managed` access throws — the shape of any box answer
  // that trips the hub's parser mid-chain. It is box-1's ONLY; box-2 answers normally.
  const booby = { agent: 'claude', name: 'booby', itemHash: 'hash-1' };
  Object.defineProperty(booby, 'managed', {
    get() { throw new Error('box inventory exploded'); },
  });

  const warnLines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnLines.push(args.map(String).join(' ')); };
  let outcome = null;
  try {
    outcome = await sweep({
      boxes: ['box-1', 'box-2'],
      answers: { 'box-1': { '/api/agent-skills/inventory': () => ({ platform: 'linux', checkedAt: T0, skills: [booby], base: { items: [] } }) } },
    });
  } finally {
    console.warn = originalWarn;
  }
  const { result, fetch } = outcome;

  // Before this change the sweep rejected as a whole (the sequential loop stops at box 1) and box 2 was
  // never dialled at all.
  assert.equal(result.ok, true);
  assert.equal(result.probed, 2);
  assert.ok(
    warnLines.some((line) => line.includes('machine-registry-sweep-post-probe')),
    `the fault was reported through the module error sink; captured: ${JSON.stringify(warnLines)}`,
  );

  // Box 1 stopped at the read that tripped it (the access-status leg sits in front of the
  // sign-in read); box 2 ran its entire chain and its entries updated.
  assert.deepEqual(fetch.pathsFor('box-1'), [MANIFEST_PATH, ...CHAIN_PATHS.slice(0, 4)]);
  assert.deepEqual(fetch.pathsFor('box-2'), [MANIFEST_PATH, ...CHAIN_PATHS]);
  assert.deepEqual(registry.agentAuthFor('box-2'), { claude: 'signed_in', codex: 'signed_out', checkedAt: T0 });
  assert.equal(registry.hostStatsFor('box-2').checkedAt, T0);
});

test('a rejected WRITE in one box\'s chain (the roster pull) does not reject the sweep', async () => {
  // The reads cannot throw (`_getJsonBox` never rejects); the writes can. This stands in for the pool
  // roster persist, the one write the post-probe chain performs: the boxes answer a roster the pool
  // calls newer, and the store it is handed refuses to persist it.
  const pool = {
    hasPool: () => true,
    rosterVersion: () => null,
    isNewer: () => true,
    members: () => [],
    setRosterVersion: async () => { throw new Error('roster persist failed'); },
    setMembers: async () => [],
  };
  const roster = () => ({ version: { revision: 9, updatedAt: T0, by: 'box-1' }, members: [] });
  const { result, fetch } = await sweep({
    boxes: ['box-1', 'box-2'],
    answers: { 'box-1': { '/api/pool/roster': roster }, 'box-2': { '/api/pool/roster': roster } },
  }, { machinePool: pool });
  assert.deepEqual(fetch.pathsFor('box-2').slice(-1), ['/api/pool/roster'], 'the write was really reached');
  assert.equal(result.ok, true);
  assert.equal(result.probed, 2);
  assert.deepEqual(registry.agentAuthFor('box-2'), { claude: 'signed_in', codex: 'signed_out', checkedAt: T0 });
});

// --- ONE hub item build per platform per window, however many boxes report ---------

test('two boxes on the same platform sweeping concurrently cost exactly ONE hub item build', async () => {
  // Both boxes report one UNMANAGED skill on the SAME platform — the only thing that makes the hub walk
  // its own skill tree (a box with nothing unmanaged is never worth a build).
  const unmanaged = () => ({
    platform: 'linux',
    checkedAt: T0,
    skills: [{ agent: 'claude', name: 'one', itemHash: 'hash-1' }],
    base: { items: [] },
  });
  const builds = [];
  const deps = {
    buildAgentBundle: async ({ targetPlatform }) => {
      builds.push(targetPlatform);
      await Promise.resolve(); // the real builder reads the hub's home: the memo must exist BEFORE it resolves
      return { items: [] };
    },
  };
  // Post-fix, box 1's memo write happens synchronously BEFORE its first await, so box 2 (in flight) finds
  // the promise and awaits it. Pre-fix the memo was written only after the build resolved, so the two
  // concurrent boxes each started their own build — this assertion is the witness for that difference.
  const { result, db } = await sweep({
    boxes: ['box-1', 'box-2'],
    answers: {
      'box-1': { '/api/agent-skills/inventory': unmanaged },
      'box-2': { '/api/agent-skills/inventory': unmanaged },
    },
  }, deps);

  assert.equal(result.probed, 2);
  assert.deepEqual(builds, ['linux'], 'the two boxes SHARED the one build in flight for their platform');

  // Both boxes were classified against it — box 2 awaited the shared promise, it did not skip the leg.
  const rows = new Map(registry.listMachines({ db }).machines.map((row) => [row.instanceId, row]));
  for (const boxId of ['box-1', 'box-2']) {
    assert.equal(rows.get(boxId).skills.onBox.length, 1, `${boxId} was classified against the shared build`);
    assert.equal(rows.get(boxId).skills.onBox[0].state, 'new_on_box');
  }
});

// --- The size cap ----------------------------------------------------------------------

test('lib/machine-registry.js stays within the 1500-line cap', () => {
  const lib = path.join(__dirname, '..', 'lib');
  const files = ['machine-registry.js', ...fs.readdirSync(path.join(lib, 'machine-registry'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join('machine-registry', f))];
  for (const rel of files) { // a split entry is capped per physical file (entry, state, parts, init), as the file-size lint caps it
    const source = fs.readFileSync(path.join(lib, rel), 'utf8');
    const lines = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
    assert.ok(lines <= 1500, `lib/${rel} is ${lines} lines (cap 1500)`);
  }
});

// ---------------------------------------------------------------------------------------------
// The safe access status: whitelist, coalescing and the
// last-probe path. Same injected clock and same fetch double as the sweep tests above.

/** One SafeAccessSnapshot body as a compliant plugin would return it. */
function relaySnapshot(instanceId, overrides = {}) {
  return {
    schema: 1,
    pluginId: 'relay',
    instanceId,
    availability: 'available',
    enabled: true,
    enrolled: true,
    connector: 'connected',
    reason: null,
    origin: 'https://assigned.relay.example.com',
    providerOrigin: null,
    service: 'running',
    checkedAt: T0,
    certificateNotAfter: T0 + 86_400_000,
    quota: { usedBytes: 10, limitBytes: 100, resetAt: T0, checkedAt: T0, stale: false },
    ...overrides,
  };
}

test('100 concurrent status reads run ONE producer, and no getter is ever evaluated', async () => {
  let producers = 0;
  const evaluated = [];
  // The producer's answer carries the whitelisted fields plus three booby traps: one on a
  // non-whitelisted key (a spread would run it), one on a whitelisted key (a `obj[key]` read would
  // run it), and one that would throw if it ran at all. None may run, none may reach the payload, and
  // none may break the read (own DATA properties only).
  const answer = relaySnapshot('box-1');
  Object.defineProperty(answer, 'actions', { enumerable: true, get() { evaluated.push('actions'); throw new Error('actions must never be read'); } });
  Object.defineProperty(answer, 'enabled', { enumerable: true, get() { evaluated.push('enabled'); throw new Error('hostile getter'); } });
  Object.defineProperty(answer, 'secretToken', { enumerable: true, get() { evaluated.push('secretToken'); throw new Error('secret must never be read'); } });
  const method = {
    pluginId: 'relay',
    id: 'relay',
    actions: [{ id: 'enroll' }],
    status: async () => { throw new Error('the Machines poll never calls status'); },
    snapshot: async () => {
      producers += 1;
      await Promise.resolve(); // a real suspension: the other readers arrive while this is in flight
      return answer;
    },
  };

  const views = await Promise.all(Array.from({ length: 100 }, () => machineAccessStatus.collectStatus({ instanceId: 'box-1', methods: [method], now: T0 })));

  assert.equal(producers, 1, '100 concurrent readers joined ONE producer');
  assert.deepEqual(evaluated, [], 'no accessor was ever invoked — not even a whitelisted one');
  for (const view of views) {
    assert.equal(view.schema, 1);
    assert.equal(view.instanceId, 'box-1');
    assert.equal(view.methods.length, 1);
    const [snapshot] = view.methods;
    // The whitelist, exactly: no `actions`, no plugin text, and the throwing getter reads null.
    assert.deepEqual(Object.keys(snapshot).sort(), ['availability', 'certificateNotAfter', 'checkedAt', 'connector', 'enabled', 'enrolled', 'instanceId', 'origin', 'pluginId', 'providerOrigin', 'quota', 'reason', 'revision', 'schema', 'service']);
    assert.equal(snapshot.enabled, null, 'a throwing getter is unknown, never true/false');
    assert.equal(snapshot.actions, undefined);
    assert.equal(snapshot.secretToken, undefined);
    assert.equal(snapshot.connector, 'connected');
    assert.deepEqual(snapshot.quota, { usedBytes: 10, limitBytes: 100, resetAt: T0, checkedAt: T0, stale: false });
  }
});

test('a throwing producer reads unknown/probe_failed and never fails the status read', async () => {
  const throwing = { pluginId: 'relay', id: 'relay', snapshot: () => { throw new Error('producer exploded'); } };
  const rejecting = { pluginId: 'relay', id: 'second', snapshot: async () => { throw new Error('rejected later'); } };

  const view = await machineAccessStatus.collectStatus({ instanceId: 'box-1', methods: [throwing, rejecting], now: T0 });

  assert.deepEqual(view.methods.map((s) => [s.pluginId, s.availability, s.reason]), [
    ['relay', 'unknown', 'probe_failed'],
    ['relay', 'unknown', 'probe_failed'],
  ]);
});

test('a method that registers no safe snapshot reads `unsupported`, and the Machines path never calls its status', async () => {
  let statusCalls = 0;
  const method = { pluginId: 'legacy', id: 'legacy', status: async () => { statusCalls += 1; return { state: 'enrolled' }; }, actions: [{ id: 'x' }] };

  const view = await machineAccessStatus.collectStatus({ instanceId: 'box-1', methods: [method], now: T0 });

  assert.equal(view.methods[0].availability, 'unsupported');
  assert.equal(view.methods[0].reason, null, 'unsupported is not a failure, so it carries no reason');
  assert.equal(view.methods[0].enabled, null, 'no evidence is null, never OFF');
  assert.equal(statusCalls, 0, 'no producer beyond the seam is called on the status path');
});

test('one producer window per 60 s, and an explicit local invalidation opens a new one', async () => {
  let producers = 0;
  const method = { pluginId: 'relay', id: 'relay', snapshot: async () => { producers += 1; return relaySnapshot('box-1'); } };
  const ctx = (now) => ({ instanceId: 'box-1', methods: [method], now });

  await machineAccessStatus.collectStatus(ctx(T0));
  await machineAccessStatus.collectStatus(ctx(T0 + 59_999));
  assert.equal(producers, 1, 'a Machines poll inside the window reuses the producer');

  await machineAccessStatus.collectStatus(ctx(T0 + 60_000));
  assert.equal(producers, 2, 'at 60 s the window is re-read');

  const before = (await machineAccessStatus.collectStatus(ctx(T0 + 60_000))).revision;
  assert.equal(machineAccessStatus.invalidateAccessStatus({ pluginId: 'relay' }), 1, 'the explicit invalidation dropped the window');
  const after = await machineAccessStatus.collectStatus(ctx(T0 + 60_000));
  assert.equal(producers, 3, 'the local mutation re-read the producer at once');
  assert.ok(after.revision > before, 'the revision moved, so a client can tell a mutation happened');
  assert.equal(machineAccessStatus.invalidateAccessStatus({ pluginId: 'nobody' }), 0, 'a filter that matches nothing removes nothing');
});

test('the producer window is keyed by INSTANCE and data dir, and a plugin-wide invalidation clears every instance', async () => {
  let producers = 0;
  const method = { pluginId: 'relay', id: 'relay', snapshot: async () => { producers += 1; return relaySnapshot('box-1'); } };
  const ctx = (instanceId, dataDir, now = T0) => ({ instanceId, dataDir, methods: [method], now });

  await machineAccessStatus.collectStatus(ctx('box-1', '/data/one'));
  assert.equal(producers, 1);
  // A different data dir is a different context: it must NOT read the first instance's value.
  await machineAccessStatus.collectStatus(ctx('box-1', '/data/two'));
  assert.equal(producers, 2, 'a second data dir opens its own window');
  // Same instance, same data dir, inside the TTL: reused.
  await machineAccessStatus.collectStatus(ctx('box-1', '/data/one', T0 + 1_000));
  assert.equal(producers, 2);
  // A different instance is a different context too.
  await machineAccessStatus.collectStatus(ctx('box-2', '/data/one'));
  assert.equal(producers, 3, 'a second instance opens its own window');

  // A plugin-wide invalidation is about the PLUGIN, so it drops the entry in every instance context.
  assert.equal(machineAccessStatus.invalidateAccessStatus({ pluginId: 'relay' }), 3);
  await machineAccessStatus.collectStatus(ctx('box-1', '/data/one'));
  await machineAccessStatus.collectStatus(ctx('box-2', '/data/one'));
  assert.equal(producers, 5, 'both instances re-read after the plugin-wide invalidation');
});

test('a backwards clock expires a window instead of pinning it forever', async () => {
  let producers = 0;
  const method = { pluginId: 'relay', id: 'relay', snapshot: async () => { producers += 1; return relaySnapshot('box-1'); } };
  await machineAccessStatus.collectStatus({ instanceId: 'box-1', dataDir: '/d', methods: [method], now: T0 });
  await machineAccessStatus.collectStatus({ instanceId: 'box-1', dataDir: '/d', methods: [method], now: T0 - 500_000 });
  assert.equal(producers, 2, 'a rolled-back clock re-reads rather than serving a stamp from the future');
});

test('the snapshot carries the METHOD\'s own policy revision — 0 kept, absent/invalid read null', async () => {
  const method = { pluginId: 'relay', id: 'relay', snapshot: async () => relaySnapshot('box-1', { revision: 7 }) };
  const view = await machineAccessStatus.collectStatus({ instanceId: 'box-1', dataDir: '/d', methods: [method], now: T0 });
  assert.equal(view.methods[0].revision, 7, 'a real revision is preserved');
  assert.equal(view.revision >= 1, true, 'the SUMMARY revision is the cache generation, a different counter');
  assert.equal(Number.isSafeInteger(view.revision), true, 'and the summary revision is a safe integer on the wire');

  assert.equal(machineAccessStatus.normalizeSnapshot({ pluginId: 'relay', instanceId: 'box-1', revision: 0 }, {}).revision, 0, 'zero is a revision, not a missing one');
  for (const invalid of [undefined, null, -1, 1.5, '3', {}, true]) {
    assert.equal(machineAccessStatus.normalizeSnapshot({ pluginId: 'relay', instanceId: 'box-1', revision: invalid }, {}).revision, null, `revision ${JSON.stringify(invalid)} is not a revision`);
  }
  // …and the PEER path preserves it too (two boxes on different policy generations).
  const body = { schema: 1, instanceId: 'box-1', methods: [relaySnapshot('box-1', { revision: 4 })] };
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson: async () => ({ ok: true, status: 200, body }), now: T0 });
  assert.equal(machineAccessStatus.viewFields('box-1', { now: T0 }).access.methods[0].revision, 4);
});

test('REGRESSION: a 10 s manifest poll must not starve the peer status refresh (attemptedAt moves only on a read)', async () => {
  const body = { schema: 1, instanceId: 'box-1', checkedAt: T0, methods: [relaySnapshot('box-1')] };
  let reads = 0;
  const readJson = async () => { reads += 1; return { ok: true, status: 200, body }; };

  // A hub sweeping every 10 s for 70 s. Pre-fix, every manifest answer pushed `attemptedAt` forward,
  // so the TTL never elapsed and this was exactly ONE read.
  for (let ms = 0; ms <= 70_000; ms += 10_000) {
    await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 + ms });
  }
  assert.ok(reads >= 2, `the peer status was refreshed at least once after the first read (reads=${reads})`);
  assert.equal(reads, 2, 'and exactly once per 60 s of attempts');
  // The probe observation itself stays current on EVERY manifest answer.
  assert.equal(machineAccessStatus.viewFields('box-1', { now: T0 + 70_000 }).lastProbePath.checkedAt, T0 + 70_000);
});

// ---------------------------------------------------------------------------------------------
// Boundary matrix (lead leaf review): the numeric reads are SAFE integers with no floor/coercion, the
// declared schema is the NUMBER 1, and a provider suffix matches on a label boundary. The first test
// pins PARITY with packages/shared/plugin-host/access-contracts.js's own projector, so the two copies of this
// whitelist can never disagree about what "revision 4" or "10 bytes" means.

test('BOUNDARY: revision and quota bytes are non-negative SAFE integers — no floor, no coercion (host parity)', () => {
  const { projectSafeAccessSnapshot } = require('@memda/shared/plugin-host/access-contracts');
  const read = (extra) => machineAccessStatus.normalizeSnapshot(
    { schema: 1, pluginId: 'relay', instanceId: 'box-1', ...extra },
    { pluginId: 'relay', instanceId: 'box-1' },
  );
  const maxSafe = Number.MAX_SAFE_INTEGER;

  // Kept: 0 is a real revision/count, and the largest exactly countable integer is still exact.
  for (const ok of [0, 1, 42, maxSafe]) {
    assert.equal(read({ revision: ok }).revision, ok, `revision ${ok}`);
    assert.equal(read({ quota: { usedBytes: ok, limitBytes: ok } }).quota.usedBytes, ok, `usedBytes ${ok}`);
  }
  // Refused (null): a fraction is NOT floored, 2^53 is not a count this core can compare, and
  // strings/booleans/objects are not numbers here at all.
  for (const bad of [1.5, 4.7, maxSafe + 1, 2 ** 53, -1, -0.5, '4', '', true, false, null, NaN, Infinity, -Infinity, {}, []]) {
    assert.equal(read({ revision: bad }).revision, null, `revision ${String(bad)} is not a revision`);
    assert.equal(read({ quota: { usedBytes: bad } }).quota.usedBytes, null, `usedBytes ${String(bad)} is not a count`);
  }
  // Absent is null — and 0 must not be confused with absent.
  assert.equal(read({}).revision, null);
  assert.equal(read({ quota: {} }).quota.limitBytes, null);
  assert.equal(read({ revision: 0 }).revision, 0);

  // PARITY: the host projector reads every one of these the same way. A row rendered through one copy
  // and mutated through the other must not disagree about the revision it is comparing.
  for (const value of [0, 7, maxSafe, 1.5, maxSafe + 1, -1, '7', null, undefined, true, NaN]) {
    const raw = { schema: 1, pluginId: 'relay', instanceId: 'box-1', revision: value, quota: { usedBytes: value, limitBytes: value } };
    const host = projectSafeAccessSnapshot(raw, { pluginId: 'relay' });
    const mine = read({ revision: value, quota: { usedBytes: value, limitBytes: value } });
    assert.equal(mine.revision, host.revision, `revision parity for ${String(value)}`);
    assert.equal(mine.quota.usedBytes, host.quota.usedBytes, `usedBytes parity for ${String(value)}`);
  }
});

test('BOUNDARY: a declared schema must be the NUMBER 1 — the string "1" is refused, on both paths', async () => {
  const read = (schema) => machineAccessStatus.normalizeSnapshot({ schema, pluginId: 'relay', instanceId: 'box-1' }, {});
  assert.equal(read(1).schema, 1);
  assert.equal(read(1.0).schema, 1, '1 and 1.0 are the same number');
  assert.equal(read(undefined).schema, 1, 'an undeclared schema is this core\'s only schema');
  assert.equal(read(null).schema, 1);
  for (const bad of ['1', '1.0', 2, 0, -1, true, {}, []]) {
    assert.equal(read(bad), null, `schema ${JSON.stringify(bad)} is not schema 1`);
  }
  // The PEER path applies the same rule: a method claiming a schema this core only "sort of" matches
  // is dropped from the stored snapshot list, never re-labelled as schema 1.
  const body = { schema: 1, instanceId: 'box-1', methods: [relaySnapshot('box-1', { schema: '1' }), relaySnapshot('box-1', { schema: 1 })] };
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson: async () => ({ ok: true, status: 200, body }), now: T0 });
  const methods = machineAccessStatus.viewFields('box-1', { now: T0 }).access.methods;
  assert.equal(methods.length, 1, 'the string-schema method was refused');
  assert.equal(methods[0].schema, 1);
});

test('BOUNDARY: a provider suffix matches on a LABEL boundary — evilr.example.test is not r.example.test', () => {
  const read = (origin, providerSuffix) => machineAccessStatus.normalizeSnapshot(
    { schema: 1, pluginId: 'relay', instanceId: 'box-1', origin },
    { providerSuffix },
  ).origin;
  const suffix = 'r.example.test';

  assert.equal(read('https://r.example.test', suffix), 'https://r.example.test', 'the provider domain itself');
  assert.equal(read('https://a.r.example.test', suffix), 'https://a.r.example.test', 'a subdomain of it');
  assert.equal(read('https://r.example.test', `.${suffix}`), 'https://r.example.test', 'a leading dot is the same configuration');
  assert.equal(read('https://r.example.test', 'R.EXAMPLE.TEST'), 'https://r.example.test', 'case-insensitive');
  // The three a bare endsWith() would have waved through.
  assert.equal(read('https://evilr.example.test', suffix), null, 'endsWith() alone accepts this');
  assert.equal(read('https://xr.example.test', suffix), null);
  assert.equal(read('https://r.example.test.evil.test', suffix), null, 'the suffix is not a prefix of a longer host');
  assert.equal(read('https://r.example.test', 'other.example.test'), null);
  // A configured public PORT is not banned by this rule (ports are not covered by this rule) — but a
  // port never turns a wrong host into a right one.
  assert.equal(read('https://r.example.test:8443', suffix), 'https://r.example.test:8443');
  assert.equal(read('https://evilr.example.test:8443', suffix), null);
});

test('concurrent probes join ONE peer read, and a throwing reader keeps the last good answer', async () => {
  const body = { schema: 1, instanceId: 'box-1', methods: [relaySnapshot('box-1')] };
  let dials = 0;
  let release = null;
  const readJson = () => {
    dials += 1;
    return new Promise((resolve) => { release = () => resolve({ ok: true, status: 200, body }); });
  };

  const first = machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 });
  const second = machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 + 100 });
  release();
  await Promise.all([first, second]);
  assert.equal(dials, 1, 'the overlapping probe joined the in-flight read');
  assert.equal(machineAccessStatus.viewFields('box-1', { now: T0 }).access.methods[0].enabled, true);

  // A readJson that THROWS is "unavailable": the last good answer survives, and nothing rejects
  // (one box's fault must never abort the sweep's other legs).
  const failing = await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', {
    readJson: async () => { throw new Error('socket hang up'); },
    now: T0 + 60_000,
  });
  const entry = machineAccessStatus.viewFields('box-1', { now: T0 + 60_000 });
  assert.equal(failing.state, 'unavailable');
  assert.equal(entry.access.stale, true);
  assert.equal(entry.access.unknown, false);
  assert.equal(entry.access.methods[0].enabled, true, 'the last good answer is still served');
});

test('the entry timestamp is the HUB clock — a peer whose clock runs fast cannot park the entry fresh', async () => {
  const farFuture = T0 + 30 * 24 * 3_600_000;
  const body = { schema: 1, instanceId: 'box-1', checkedAt: farFuture, methods: [relaySnapshot('box-1', { checkedAt: farFuture })] };
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson: async () => ({ ok: true, status: 200, body }), now: T0 });
  const entry = machineAccessStatus.viewFields('box-1', { now: T0 + machineAccessStatus.ACCESS_STATUS_TTL_MS });
  assert.equal(entry.access.checkedAt, T0, 'the row stamp is when THIS hub read it');
  assert.equal(entry.access.stale, true, 'a peer-supplied future stamp does not keep the row fresh');
  assert.equal(entry.access.methods[0].checkedAt, farFuture, "the peer's own per-method stamp is preserved as data");
});

test('a reach probe records its path and never dials the untagged safe-status route', () => {
  let dials = 0;
  const readJson = async () => { dials += 1; return { ok: true, status: 200, body: {} }; };
  machineAccessStatus.noteReachProbe('box-1', 'http://127.0.0.1:49001', { now: T0, readJson });
  const entry = machineAccessStatus.viewFields('box-1', { now: T0 });
  assert.equal(dials, 0, 'a reach row only answers /api/reach/hello');
  assert.equal(entry.lastProbePath.kind, 'reach', 'the overlay, not the ephemeral loopback port, names the transport');
  assert.equal(entry.lastProbePath.checkedAt, T0);
  assert.equal(entry.access, null, 'this hub never read it — null, never an OFF verdict');
});

test('a public origin is required — credentials, paths, queries, plain HTTP, loopback and a wrong provider suffix are all refused', () => {
  assert.equal(machineAccessStatus.normalizeOrigin('https://assigned.relay.example.com', ''), 'https://assigned.relay.example.com');
  assert.equal(machineAccessStatus.normalizeOrigin('https://assigned.relay.example.com/', ''), 'https://assigned.relay.example.com');
  assert.equal(machineAccessStatus.normalizeOrigin('https://user:pw@assigned.relay.example.com', ''), null);
  assert.equal(machineAccessStatus.normalizeOrigin('https://assigned.relay.example.com/status', ''), null);
  assert.equal(machineAccessStatus.normalizeOrigin('https://assigned.relay.example.com/?x=1', ''), null);
  assert.equal(machineAccessStatus.normalizeOrigin('http://assigned.relay.example.com', ''), null);
  assert.equal(machineAccessStatus.normalizeOrigin('https://127.0.0.1', ''), null, 'a loopback address is not a provider origin');
  assert.equal(machineAccessStatus.normalizeOrigin('https://10.0.0.5', ''), null);
  assert.equal(machineAccessStatus.normalizeOrigin('not a url', ''), null);
  assert.equal(machineAccessStatus.normalizeOrigin('https://assigned.relay.example.com', '.relay.example.com'), 'https://assigned.relay.example.com');
  assert.equal(machineAccessStatus.normalizeOrigin('https://assigned.other.example.com', '.relay.example.com'), null, 'the provider suffix is enforced');
});

test('a peer 404 reads unknown, a mismatch stores nothing, and a failed read keeps the last GOOD answer with its own timestamp', async () => {
  const good = { ok: true, status: 200, body: { schema: 1, instanceId: 'box-1', checkedAt: T0, revision: 3, methods: [relaySnapshot('box-1')] } };
  let answer = good;
  let dials = 0;
  const readJson = async () => { dials += 1; return answer; };

  // 1) A good read: the row carries the peer's own snapshot and the peer's own checkedAt.
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 });
  let entry = machineAccessStatus.viewFields('box-1', { now: T0 });
  assert.equal(entry.access.checkedAt, T0);
  assert.equal(entry.access.stale, false);
  assert.equal(entry.access.methods[0].enabled, true);

  // 2) A body naming ANOTHER box is never stored, and the last good answer is untouched.
  answer = { ok: true, status: 200, body: { schema: 1, instanceId: 'box-other', checkedAt: T0 + 120_000, methods: [relaySnapshot('box-other', { enabled: false })] } };
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 + 120_000 });
  entry = machineAccessStatus.viewFields('box-1', { now: T0 + 120_000 });
  assert.equal(entry.access.checkedAt, T0, 'the foreign body was refused before the store');
  assert.equal(entry.access.methods[0].instanceId, 'box-1');
  assert.equal(entry.access.stale, true, 'a refused body is stale, and never an OFF claim');

  // 3) A transport failure keeps the last GOOD answer and its timestamp — stale, distinct from off.
  answer = { ok: false, status: null, body: null };
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 + 180_000 });
  entry = machineAccessStatus.viewFields('box-1', { now: T0 + 180_000 });
  assert.equal(entry.access.checkedAt, T0);
  assert.equal(entry.access.unknown, false, 'a silent peer is stale, not "no such route"');
  assert.equal(entry.access.methods[0].enabled, true, 'the last snapshot survives: the row never flips to off');

  // 4) A 404 is unknown — the peer answered and has no such route.
  answer = { ok: false, status: 404, body: null };
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 + 240_000 });
  entry = machineAccessStatus.viewFields('box-1', { now: T0 + 240_000 });
  assert.equal(entry.access.unknown, true);
  assert.equal(entry.access.stale, true);
  assert.deepEqual(entry.access.methods, []);

  assert.equal(dials, 4);
});

test('the last-probe path names the transport the URL proves, and one TTL is one dial', async () => {
  const body = { schema: 1, instanceId: 'box-1', checkedAt: T0, methods: [relaySnapshot('box-1')] };
  let dials = 0;
  const readJson = async () => { dials += 1; return { ok: true, status: 200, body }; };

  // Reached at its own relay origin -> relay (the plugin-declared origin matched the URL).
  await machineAccessStatus.noteProbe('box-1', 'https://assigned.relay.example.com', { readJson, now: T0 });
  assert.deepEqual(machineAccessStatus.viewFields('box-1', { now: T0 }).lastProbePath, { kind: 'relay', url: 'https://assigned.relay.example.com', checkedAt: T0, lanSince: 0 });

  // The SAME box, probed over a loopback forward while the relay is enabled and connected: a direct
  // probe is `configured_forward`, never relay and never a claim about SSH.
  await machineAccessStatus.noteProbe('box-1', 'http://127.0.0.1:3556', { readJson, now: T0 + 1_000 });
  assert.equal(dials, 1, 'inside the TTL the path is recorded without a second dial');
  assert.deepEqual(machineAccessStatus.viewFields('box-1', { now: T0 + 1_000 }).lastProbePath, { kind: 'configured_forward', url: 'http://127.0.0.1:3556', checkedAt: T0 + 1_000, lanSince: 0 });

  await machineAccessStatus.noteProbe('box-1', 'http://192.168.1.9:3556', { readJson, now: T0 + 61_000 });
  assert.equal(dials, 2, 'a full TTL after the last attempt the peer is asked again');
  assert.equal(machineAccessStatus.viewFields('box-1', { now: T0 + 61_000 }).lastProbePath.kind, 'local_network');

  await machineAccessStatus.noteProbe('box-1', 'http://100.101.102.103:3556', { readJson, now: T0 + 121_000 });
  assert.equal(machineAccessStatus.viewFields('box-1', { now: T0 + 121_000 }).lastProbePath.kind, 'local_network', 'the tailnet range is local_network');

  await machineAccessStatus.noteProbe('box-1', 'https://box.example.com', { readJson, now: T0 + 181_000 });
  assert.equal(machineAccessStatus.viewFields('box-1', { now: T0 + 181_000 }).lastProbePath.kind, 'other', 'a public host that is not the relay origin is "other"');

  await machineAccessStatus.noteProbe('box-1', 'not-a-url', { readJson, now: T0 + 241_000 });
  assert.equal(machineAccessStatus.viewFields('box-1', { now: T0 + 241_000 }).lastProbePath.kind, 'unknown');

  // A reach link overlays the address with an ephemeral loopback egress port, so the overlay — not the
  // URL — is what names the transport. Never inferred from the URL, never a session route.
  assert.equal(machineAccessStatus.classifyProbePath('http://127.0.0.1:49001', { reachOverlay: true, checkedAt: T0 }).kind, 'reach');
  assert.equal(machineAccessStatus.classifyProbePath('', {}), null);
  assert.deepEqual(machineAccessStatus.PROBE_PATH_KINDS, ['local_network', 'configured_forward', 'relay', 'reach', 'other', 'unknown']);
});

test('the sweep reads the peer safe status once per box per TTL, and the machine row carries access + lastProbePath', async () => {
  const { db, fetch } = await sweep({ boxes: ['box-1'] });
  let rows = registry.listMachines({ db, now: () => T0 }).machines;
  assert.equal(rows.length, 1);
  assert.equal(fetch.pathsFor('box-1').filter((p) => p === '/api/access/status').length, 1);
  assert.equal(rows[0].access.checkedAt, T0);
  assert.equal(rows[0].access.methods[0].enabled, true);
  assert.equal(rows[0].lastProbePath.kind, 'other', 'the sweep dialled the box name, which proves no transport by itself');

  // The SAME tick again: the box is dialled, but its access status is not re-read inside the TTL.
  await registry.probeMachinesOnce({ fetchImpl: fetch }, { db, now: () => T0 + 1_000 });
  assert.equal(fetch.pathsFor('box-1').filter((p) => p === '/api/access/status').length, 1);

  // The box stops answering its access-status route (404 = an older core): unknown, NOT off.
  await machineAccessStatus.noteProbe('box-1', 'http://box-1:3556', { readJson: async () => ({ ok: false, status: 404, body: null }), now: T0 + 61_000 });
  rows = registry.listMachines({ db, now: () => T0 + 61_000 }).machines;
  assert.equal(rows[0].access.unknown, true);
  assert.equal(rows[0].access.stale, true);
  assert.equal(rows[0].access.methods.length, 0);
  assert.equal(rows[0].lastProbePath.kind, 'other', 'box-1:3556 is a name, not a loopback/private address');
});

// "Bound status read by the existing registry deadline rather than a second retry layer": the ONLY
// thing that releases a producer which never answers is the module's own exported deadline. Proved
// causally on the fake clock — no wall time passes and no test-only duration is used, so a producer that
// used to park the sweep fails here instead of merely being slow.
test('REGRESSION: the exported producer deadline is what cuts a hung producer loose, and the timer never stays armed', async (t) => {
  let producerEntered;
  const entered = new Promise((resolve) => { producerEntered = resolve; });
  let producers = 0;
  // ONE shared promise: it never settles until this test resolves it AFTER the deadline has fired, so
  // a second producer call inside the window would answer with the late value instead of hanging.
  let resolveLate;
  const pending = new Promise((resolve) => { resolveLate = resolve; });
  const hung = {
    pluginId: 'relay',
    id: 'relay',
    snapshot: () => {
      producers += 1;
      producerEntered();
      return pending;
    },
  };

  // Count the module's own timers from inside the mocked window: a read that settles must not leave a
  // deadline timer armed behind it.
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  t.mock.timers.enable({ apis: ['setTimeout'] }); /* fake-clock: the deadline is advanced explicitly; no wall time and no test-only duration */
  const mockedSetTimeout = globalThis.setTimeout;
  const mockedClearTimeout = globalThis.clearTimeout;
  const armed = new Set();
  const cleared = new Set();
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const handle = mockedSetTimeout(fn, ms, ...rest);
    armed.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle, ...rest) => {
    cleared.add(handle);
    return mockedClearTimeout(handle, ...rest);
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  });

  // Two readers of the SAME machine identity arrive together: one producer read, one deadline.
  const first = machineAccessStatus.collectStatus({ instanceId: 'box-1', methods: [hung], now: T0 });
  const second = machineAccessStatus.collectStatus({ instanceId: 'box-1', methods: [hung], now: T0 });
  await entered; // the producer really ran; the deadline was armed before it was called
  assert.equal(producers, 1, 'two concurrent readers joined ONE producer read');

  t.mock.timers.tick(machineAccessStatus.ACCESS_STATUS_DEADLINE_MS); // the production duration, never a smaller one

  const [viewA, viewB] = await Promise.all([first, second]);
  for (const view of [viewA, viewB]) {
    assert.equal(view.methods.length, 1, 'a hung producer never suppresses the method row');
    assert.equal(view.methods[0].availability, 'unknown');
    assert.equal(view.methods[0].reason, 'probe_failed');
    assert.equal(view.methods[0].enabled, null, 'no answer is unknown, never a health claim');
  }
  assert.deepEqual(viewA.methods, viewB.methods, 'coalesced readers share ONE safe summary');

  assert.ok(armed.size >= 1, 'the module armed its deadline timer');
  for (const handle of armed) assert.ok(cleared.has(handle), 'the deadline timer is cleared once the read settles');

  // The late answer arrives AFTER the deadline: it cannot replace the answer already handed out, and the
  // cache — not a second producer call — serves the next read inside the window.
  resolveLate(relaySnapshot('box-1'));
  const later = await machineAccessStatus.collectStatus({ instanceId: 'box-1', methods: [hung], now: T0 + 1_000 });
  assert.equal(producers, 1, 'the window is still the deadline answer — no second producer call');
  assert.equal(later.methods[0].availability, 'unknown');
  assert.equal(later.methods[0].reason, 'probe_failed');
});

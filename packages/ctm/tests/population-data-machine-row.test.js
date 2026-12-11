'use strict';

// The population
// producer's DEFAULT machine-row reader must read the registry it was HANDED a db for.
//
// WHY. A producer whose reader was handed no db still sat in `copying` with
// zero data frames: `GET /api/population/status` → `data.counts.reasons` read, every tick,
//   population_feed_skipped:brain:no_row
//   population_feed_skipped:conversation:no_row
// while its own `GET /api/machines` listed the standby as `reachable`. The production singleton wired
// `machineRow: (peerId) => require('./machine-registry').listMachines({}) …` — with NO db — and
// lib/machine-registry.js#_rows returns `[]` whenever `deps.db` lacks `listMachineRows`. The default
// reader therefore found NO row, ever, and every consumer of `_rowFor` was starved: the replica
// targets, the primary row for a member's own upload and `_dialableRow`.
//
// Its sibling lib/population-history.js#machineRowsOf already does it right: `listMachines({ db })`,
// then `.machines`. That is the contract `defaultMachineRow(peerId, db)` restores.
//
// WHAT IS PROVEN HERE. the module-level `defaultMachineRow` against a fake db, its `.machines`
// tolerance and its three fail-closed answers; the REAL producer, wired the way production
// wires it — no injected `machineRow`, the exported default reader, and a db whose `listMachineRows()`
// holds the standby's row — actually dials the standby and names no `no_row` skip.
//
// NO port, NO server and NO SQLite: the local fronts, the origin binding and the peer are all injected.

const test = require('node:test');
const assert = require('node:assert/strict');

const populationData = require('../lib/population-data');
const machineRegistry = require('../lib/machine-registry');

const SELF = 'ctm-primary-1';
const STANDBY = 'ctm-standby-2';
const POOL = 'pool-1';
const DIGEST = 'b'.repeat(64);
const SELF_BRAIN = 'brain-self-1';
const STANDBY_BRAIN = 'brain-standby-2';
const NOW = 1_700_000_000_000;
// The one reason the bug produced, per domain (see the header).
const NO_ROW_RE = /^population_feed_skipped:(brain|conversation):no_row$/;

/** A cached registry row in the shape `lib/machine-registry.js#_rows` feeds `_machineView`. */
function machineRowRow(instanceId, host) {
  return { instanceId, url: `http://${host}`, enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0 };
}

// ---------------------------------------------------------------------------------------------
// `defaultMachineRow(peerId, db)` — the reader itself, with NO producer involved.
// ---------------------------------------------------------------------------------------------

test('`defaultMachineRow` reads `db.listMachineRows()` and returns the matching view', () => {
  const rowA = machineRowRow('ctm-aaa', 'a.example');
  const rowB = machineRowRow(STANDBY, 'standby.example');
  const db = { listMachineRows: () => [{ ...rowA }, { ...rowB }] };

  const view = populationData.defaultMachineRow(STANDBY, db);

  assert.ok(view, 'a row for the standby must be found');
  assert.equal(view.instanceId, STANDBY);
  // The view (lib/machine-registry.js#_machineView), not the raw row: `enabled` is a boolean and the
  // dial contract `_rowFor`'s consumers read (`enabled === true`, a `url`) is what the producer gets.
  assert.equal(view.url, 'http://standby.example');
  assert.equal(view.enabled, true);
  assert.equal(view.health, 'reachable');
  assert.equal(populationData.defaultMachineRow(rowA.instanceId, db).instanceId, rowA.instanceId);
});

test('an UNKNOWN peer id, a MISSING db and a THROWING db all answer `null`', () => {
  const db = { listMachineRows: () => [machineRowRow(STANDBY, 'standby.example')] };
  assert.equal(populationData.defaultMachineRow('ctm-nobody', db), null, 'unknown id');
  assert.equal(populationData.defaultMachineRow(STANDBY, undefined), null, 'no db — `_rows` finds none');
  assert.equal(populationData.defaultMachineRow(STANDBY, {}), null, 'a db without `listMachineRows`');
  const throwing = { listMachineRows: () => { throw new Error('read failed'); } };
  assert.equal(populationData.defaultMachineRow(STANDBY, throwing), null, 'a throwing read never propagates');
});

test('a BARE array from the registry is tolerated (the `machineRowsOf` sibling shape)', () => {
  // lib/population-history.js#machineRowsOf accepts a bare array as the legacy/injected DI shape;
  // `defaultMachineRow` reads the same seam, so it must too.
  const original = machineRegistry.listMachines;
  machineRegistry.listMachines = () => [machineRowRow(STANDBY, 'standby.example')];
  try {
    const view = populationData.defaultMachineRow(STANDBY, { listMachineRows: () => [] });
    assert.ok(view && view.instanceId === STANDBY, 'a bare array is read, not discarded');
  } finally {
    machineRegistry.listMachines = original;
  }
});

// ---------------------------------------------------------------------------------------------
// the REAL producer, wired the PRODUCTION way (no injected `machineRow`), end to end.
// ---------------------------------------------------------------------------------------------

/**
 * The origin-binding facade, structured-cloning its own args exactly as the DB-owner `postMessage`
 * does — the same seam tests/population-data-self-getter.test.js uses, minus the non-cloneable handle.
 */
function originBinding() {
  const calls = [];
  return {
    calls,
    async bindOrigin(args) {
      calls.push(args);
      const cloneable = { ...args };
      delete cloneable.db;
      structuredClone(cloneable); // a getter smuggled in here would throw, as `postMessage` does
      return { ok: true };
    },
    async readOrigin() { return { binding: null }; },
  };
}

/** The local Memda front: a seeded own-origin vector, plus one change row so a data page is sent. */
function localMemda() {
  return {
    async requestJson(pathname, options = {}) {
      if (pathname === '/api/memda/sync/v2/changes') {
        return {
          status: 200,
          json: {
            entries: [{ origin: SELF_BRAIN, rowId: 'row-1', seq: 1, table: 'memories' }],
            more: false,
            clockSeedDone: true,
          },
        };
      }
      return {
        status: 200,
        json: {
          instanceId: SELF_BRAIN,
          // The brain domain seeds off `clockSeedDone` (not `seedDone`).
          clockSeedDone: true,
          membership: { homeInstanceId: SELF_BRAIN },
        },
      };
    },
  };
}

/** The CTM conversation domain's local read: a seeded own-origin vector; no full-feed rows. */
async function conversationLocalSource(action) {
  if (action === 'conversationSyncVector') return { instanceId: SELF, seedDone: true };
  if (action === 'conversationSyncChanges') return { entries: [], more: false, seedDone: true };
  return null;
}

function runtime() {
  return {
    snapshot: () => ({
      configured: true,
      self: SELF,
      poolId: POOL,
      roots: [SELF, STANDBY],
      admittedPeerIds: [STANDBY],
      assignmentDigest: DIGEST,
      acknowledgedTargets: [],
    }),
    isAdmittedPeer: (id) => String(id) === STANDBY,
  };
}

/** A peer reply carrying this node's own storage brand, so the dial is not a brand refusal. */
function peerReply(json, headers) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'x-ctm-storage-brand' ? headers['X-CTM-Storage-Brand'] : null) },
    text: async () => JSON.stringify(json),
  };
}

/**
 * A PRIMARY producer with ONE admitted standby, wired EXACTLY as production wires it: the module-level
 * `defaultMachineRow`, and a `db` whose `listMachineRows()` holds the standby's row.
 */
function producer({ machineRow = populationData.defaultMachineRow, db = { listMachineRows: () => [machineRowRow(STANDBY, 'standby.example')] } } = {}) {
  const binding = originBinding();
  const dialled = [];
  const fetchImpl = async (url, options = {}) => {
    const headers = options.headers || {};
    dialled.push({ url: String(url), method: options.method || 'GET' });
    const isVector = new URL(String(url)).pathname.endsWith('/vector');
    const body = isVector
      ? { instanceId: STANDBY_BRAIN, vector: {}, membership: { homeInstanceId: SELF_BRAIN }, clockSeedDone: true, seedDone: true }
      : { ok: true, applied: 1, vector: {} };
    return peerReply(body, headers);
  };
  const p = populationData.createPopulationData({
    runtime,
    hubRole: () => ({
      currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: SELF } }),
    }),
    originBinding: () => binding,
    db,
    memda: () => localMemda(),
    runOwnerAction: conversationLocalSource,
    machineRow,
    fetchImpl,
    now: () => NOW,
  });
  return { producer: p, binding, dialled };
}

function reasonCodes(producerInstance) {
  return (producerInstance.snapshot().counts.reasons || []).map((entry) => entry.code);
}

test('the default reader lets the producer dial the standby (no `no_row` skip)', async () => {
  const { producer: p, dialled } = producer();

  const result = await p.tick({ selfInstanceId: SELF, population: runtime() });

  // The regression: every consumer of `_rowFor` was starved by a reader that found no row.
  const codes = reasonCodes(p);
  assert.deepEqual(codes.filter((code) => NO_ROW_RE.test(code)), [], `no starved recipient: ${JSON.stringify(codes)}`);
  // …and the standby was actually dialled: the vector GET and the data page, both on the standby's own
  // row URL.
  const standbyCalls = dialled.filter((call) => call.url.startsWith('http://standby.example'));
  assert.ok(
    standbyCalls.some((call) => call.url.includes('/api/sync/brain/v2/vector')),
    `the standby vector was read: ${JSON.stringify(dialled)}`,
  );
  assert.ok(
    standbyCalls.some((call) => call.method === 'POST' && call.url.includes('/api/sync/brain/v2/apply')),
    `a data frame reached the standby: ${JSON.stringify(dialled)}`,
  );
  assert.equal(result.results.brain.ok, true, JSON.stringify(result.results.brain));
});

test('the OLD reader shape (no db) still starves (CONTROL)', async () => {
  // The pre-fix production shape: `_rowFor` called `reader(peerId)` with no db, so `_rows` answered [].
  const { producer: p, dialled } = producer({ machineRow: (peerId) => populationData.defaultMachineRow(peerId) });

  await p.tick({ selfInstanceId: SELF, population: runtime() });

  const codes = reasonCodes(p);
  assert.deepEqual(
    codes.filter((code) => NO_ROW_RE.test(code)).sort(),
    ['population_feed_skipped:brain:no_row', 'population_feed_skipped:conversation:no_row'],
    `the db-less reader finds no row: ${JSON.stringify(codes)}`,
  );
  assert.deepEqual(dialled.filter((call) => call.url.startsWith('http://standby.example')), [], 'nothing was dialled');
});

/* ------------------------------------------------------------------------------------------------
 * Folded from
 * tests/population-data-skip-reasons.test.js: every SILENT skip in the population producer must say
 * WHY, and the status route must publish it.
 *
 * WHY. A primary sent ZERO population frames during a coordinator switch's copy
 * phase, and nothing anywhere named a refusal: `_runTick` recorded `results[domain] = refused(...)` and
 * `continue`d without touching its own bounded reason ledger, and no route published the ledger at all
 * (`GET /api/population/status` answered only `runtime` and `traffic`). The producer's snapshot is the
 * one place that can say "brain: the origin binding was refused" — this drives the ACTUAL producer and
 * the ACTUAL route handler, with NO port, NO server and NO SQLite.
 * ---------------------------------------------------------------------------------------------- */

const populationApi = require('../lib/api/population');

const REFUSAL = 'population_origin_mismatch';
// lib/population-data.js#REASON_LIMIT — the bound `_reason` applies (oldest entry evicted first).
const REASON_LIMIT = 12;

/** The local Memda front the brain domain reads: a SEEDED own-origin vector, membership included. */
function skipLocalMemda() {
  const calls = [];
  return {
    calls,
    async requestJson(pathname, options = {}) {
      calls.push({ pathname, method: options.method || 'GET' });
      return {
        status: 200,
        json: {
          instanceId: SELF_BRAIN,
          // The brain domain seeds off `clockSeedDone` (not `seedDone`).
          clockSeedDone: true,
          membership: { homeInstanceId: SELF_BRAIN },
        },
      };
    },
  };
}

/**
 * A PRIMARY producer (self === roots[0]) with ONE admitted standby and an injected origin binding.
 * Nothing here may dial: every case below skips BEFORE any transport call, and the fetch double throws
 * if one is ever attempted — so a passing run also proves the skips stayed skips.
 */
function primary({ bindOrigin = async () => ({ ok: true }), machineRow = () => null, runOwnerAction = null } = {}) {
  const memda = skipLocalMemda();
  const producer = populationData.createPopulationData({
    runtime: () => ({
      snapshot: () => ({
        configured: true,
        self: SELF,
        poolId: POOL,
        roots: [SELF, STANDBY],
        admittedPeerIds: [STANDBY],
        assignmentDigest: DIGEST,
        acknowledgedTargets: [],
      }),
      isAdmittedPeer: (id) => String(id) === STANDBY,
    }),
    hubRole: () => ({
      currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: SELF } }),
    }),
    originBinding: () => ({ bindOrigin }),
    db: {},
    memda: () => memda,
    runOwnerAction,
    machineRow,
    fetchImpl: async () => { throw new Error('no dial expected in this case'); },
    now: () => NOW,
  });
  return { producer, memda };
}

function skipReasonCodes(snapshot) {
  return (snapshot.counts.reasons || []).map((entry) => entry.code);
}

test('a refused per-domain bind records `population_feed_skipped:<domain>:<code>`', async () => {
  const { producer } = primary({
    bindOrigin: async () => { throw Object.assign(new Error('binding refused'), { code: REFUSAL }); },
  });

  const result = await producer.tick();

  // The refusal itself is UNCHANGED — this change only makes it say where it happened.
  assert.equal(result.results.brain.ok, false, JSON.stringify(result.results.brain));
  assert.equal(result.results.brain.code, REFUSAL);

  const snapshot = producer.snapshot();
  const codes = skipReasonCodes(snapshot);
  assert.ok(
    codes.includes(`population_feed_skipped:brain:${REFUSAL}`),
    `expected the named brain skip, got ${JSON.stringify(codes)}`,
  );
  assert.ok(
    codes.includes('population_feed_skipped:conversation:population_local_unavailable'),
    `expected the named conversation skip, got ${JSON.stringify(codes)}`,
  );
  assert.ok(codes.length <= REASON_LIMIT, 'the ledger stays bounded');
  assert.ok(codes.every((code) => code.startsWith('population_feed_skipped:')), 'every entry names its domain and why');
  assert.deepEqual(codes, snapshot.reasons.map((entry) => entry.code),
    '`counts.reasons` and the top-level `reasons` are the SAME ledger');
  assert.ok(snapshot.counts.reasons.every((entry) => Number.isSafeInteger(entry.at)),
    'each entry carries the tick clock it was recorded at');
});

test('a standby with no machine row records `…:<domain>:no_row`', async () => {
  // The bind succeeds, the local vector is seeded, so the domain DOES come up as primary — and the
  // feed loop then finds no row for the admitted standby. That skip silently sends nothing.
  const { producer } = primary();

  const result = await producer.tick();

  assert.equal(result.results.brain.ok, true, JSON.stringify(result.results.brain));
  const codes = skipReasonCodes(producer.snapshot());
  assert.ok(
    codes.includes('population_feed_skipped:brain:no_row'),
    `expected the named no-row skip, got ${JSON.stringify(codes)}`,
  );
});

test('the second loop names a first-loop refusal `primary_domain_refused`, never `not_admitted`', async () => {
  // With BOTH peers admitted the label still printed `…:not_admitted` for both domains: that label
  // described the FIRST loop's own refusal, not an admission fact. A refused label must not claim one.
  const { producer } = primary({
    bindOrigin: async () => { throw Object.assign(new Error('binding refused'), { code: REFUSAL }); },
  });

  await producer.tick();

  const codes = skipReasonCodes(producer.snapshot());
  assert.ok(
    codes.includes('population_feed_skipped:brain:primary_domain_refused'),
    `expected the renamed brain label, got ${JSON.stringify(codes)}`,
  );
  assert.ok(
    codes.includes('population_feed_skipped:conversation:primary_domain_refused'),
    `expected the renamed conversation label, got ${JSON.stringify(codes)}`,
  );
  assert.ok(
    !codes.some((code) => code.endsWith(':not_admitted')),
    `a first-loop refusal never claims an admission fact: ${JSON.stringify(codes)}`,
  );
});

test('GET /api/population/status answers the ledger as `data.counts.reasons`', async () => {
  const { producer } = primary({
    bindOrigin: async () => { throw Object.assign(new Error('binding refused'), { code: REFUSAL }); },
  });
  await producer.tick();

  const sent = [];
  populationApi.configure({
    data: producer,
    sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
  });
  try {
    await populationApi.handleStatus({}, {});
  } finally {
    populationApi._resetForTests();
  }

  assert.equal(sent.length, 1, 'exactly one JSON body');
  assert.equal(sent[0].status, 200);
  const codes = skipReasonCodes(sent[0].payload.data);
  assert.ok(
    codes.some((code) => code.startsWith('population_feed_skipped:brain:')),
    `expected the brain skip on the route, got ${JSON.stringify(codes)}`,
  );
});

test('with NO producer injected the route still answers 200 and always carries `data`', async () => {
  // The lazy `require('../population-data')` is what production relies on (server/init/13.js is not
  // touched): the module's own singleton snapshot. Either way the key is present and the read is 200.
  const sent = [];
  populationApi.configure({
    data: null,
    sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
  });
  try {
    await populationApi.handleStatus({}, {});
  } finally {
    populationApi._resetForTests();
    populationData._resetForTests();
  }

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200, 'a producer that cannot be resolved is never a 500');
  assert.ok('data' in sent[0].payload, 'the key is always present');
});

/* ------------------------------------------------------------------------------------------------
 * folded from tests/population-data-self-getter.test.js:
 * the population producer resolves the `selfInstanceId` GETTER.
 * ---------------------------------------------------------------------------------------------- */
//
// WHY. server/parts/47-refresh-session.js hands the hosted sync worker
// `selfInstanceId: () => …getInstanceIdentity({ required: false })?.instanceId || ''`, and
// lib/hosted-sync-worker.js `_sweepMachines` forwards it UNCHANGED into `populationData.tick({ …,
// selfInstanceId })`. Used raw, `pinned.self` became a FUNCTION: the conversation domain saw
// `native.isValidCtmId(fn) === false` → `population_origin_mismatch`, and the brain domain handed
// `sourceInstanceId: fn` to `bindOrigin` → the DB-owner `postMessage` threw `DataCloneError`. A copy
// phase sends ZERO data frames for exactly this reason.
//
// WHAT THIS DRIVES. The ACTUAL producer, with NO port, NO server and NO SQLite. The injected
// origin-binding facade structured-clones its OWN args (minus the non-cloneable `db` handle) — which is
// precisely what `postMessage` does — so a getter smuggled into `sourceInstanceId` throws HERE.
//
// The getter is the documented contract elsewhere: lib/machine-registry.js#_selfInstanceId,
// lib/population-history.js#selfIdOf and lib/fleet-fsevents-watch.js#currentSelfId all accept
// "string OR `() => string`".

// The one reason a raw getter produces for CTM conversation data (see the header).
const ORIGIN_MISMATCH = 'population_feed_skipped:conversation:population_origin_mismatch';

/** The local Memda front the brain domain reads: a SEEDED own-origin vector, membership included. */
function getterMemda() {
  return {
    async requestJson() {
      return {
        status: 200,
        json: {
          instanceId: SELF_BRAIN,
          // The brain domain seeds off `clockSeedDone` (not `seedDone`).
          clockSeedDone: true,
          membership: { homeInstanceId: SELF_BRAIN },
        },
      };
    },
  };
}

/**
 * The origin-binding facade: it records every call and structured-clones its own args exactly as the
 * DB-owner `postMessage` does. A getter that reached `sourceInstanceId` is therefore a REAL
 * `DataCloneError` here — named the way the owner store names it (`code=DataCloneError`).
 */
function getterBinding() {
  const calls = [];
  return {
    calls,
    async bindOrigin(args) {
      calls.push(args);
      const cloneable = { ...args };
      delete cloneable.db; // the owner's own handle is never part of the message payload
      try {
        structuredClone(cloneable);
      } catch (err) {
        throw Object.assign(new Error(err.message), { code: 'DataCloneError' });
      }
      return { ok: true };
    },
  };
}

/** The CTM conversation domain's local read: a SEEDED own-origin vector, so the domain admits a feed. */
async function getterConversationSource(action) {
  if (action === 'conversationSyncVector') return { instanceId: SELF, seedDone: true };
  return null;
}

/** A PRIMARY producer (self === roots[0]) with ONE admitted standby; nothing here may dial. */
function getterProducer({ binding } = {}) {
  const bind = binding || getterBinding();
  const p = populationData.createPopulationData({
    runtime: runtime,
    hubRole: () => ({
      currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: SELF } }),
    }),
    originBinding: () => bind,
    db: {},
    memda: () => getterMemda(),
    runOwnerAction: getterConversationSource,
    // No recipient row: every case skips BEFORE any transport call, so the fetch double below is never
    // reached — a passing run also proves the skips stayed skips.
    machineRow: () => null,
    fetchImpl: async () => { throw new Error('no dial expected in this case'); },
    now: () => NOW,
  });
  return { producer: p, binding: bind };
}

/**
 * The one shape every case must reach: BOTH domains came up as the primary, the origin binding was
 * handed a STRING source id, and the ledger names neither of the two failures.
 */
function assertResolved(result, producerInstance, binding) {
  assert.equal(result.results.brain.ok, true, JSON.stringify(result.results.brain));
  assert.equal(result.results.conversation.ok, true, JSON.stringify(result.results.conversation));
  // The binding is reached ONCE PER DOMAIN, always with a resolved STRING — never the getter itself.
  assert.ok(binding.calls.length >= 2, `bindOrigin must serve both domains: ${JSON.stringify(result.results)}`);
  for (const args of binding.calls) {
    assert.equal(typeof args.sourceInstanceId, 'string', `bindOrigin got a ${typeof args.sourceInstanceId} sourceInstanceId`);
    assert.equal(args.sourceInstanceId, SELF);
  }
  const codes = reasonCodes(producerInstance);
  assert.ok(!codes.some((code) => /datacloneerror/i.test(code)), `no data-clone skip: ${JSON.stringify(codes)}`);
  assert.ok(!codes.includes(ORIGIN_MISMATCH), `no conversation origin mismatch: ${JSON.stringify(codes)}`);
}

test('`selfInstanceId` as a GETTER is resolved to its string before `pinned.self`', async () => {
  const { producer: p, binding } = getterProducer();
  const getter = () => SELF;

  const result = await p.tick({ selfInstanceId: getter, population: runtime() });

  assertResolved(result, p, binding);
  // The plain string is what the binding — and therefore the DB-owner postMessage — actually receives.
  assert.deepEqual(binding.calls.map((args) => args.sourceInstanceId), [SELF, SELF]);
});

test('`selfInstanceId` as a plain STRING is unchanged', async () => {
  const { producer: p, binding } = getterProducer();

  const result = await p.tick({ selfInstanceId: SELF, population: runtime() });

  assertResolved(result, p, binding);
});

test('a THROWING getter falls back to `runtimeSnapshot.self`', async () => {
  const { producer: p, binding } = getterProducer();
  let called = 0;
  const getter = () => { called += 1; throw new Error('identity not ready'); };

  const result = await p.tick({ selfInstanceId: getter, population: runtime() });

  assert.equal(called, 1, 'the getter is attempted exactly once');
  assertResolved(result, p, binding);
});

test('an ABSENT `selfInstanceId` uses `runtimeSnapshot.self`', async () => {
  const { producer: p, binding } = getterProducer();

  const result = await p.tick({ population: runtime() });

  assertResolved(result, p, binding);
});

// ---------------------------------------------------------------------------------------------
// The other half of the rule: `lib/hosted-sync-worker.js#_sweepMachines` compares a registry
// ROW id against the same `selfInstanceId`. With a getter, `m.instanceId !== selfInstanceId` was true
// for this node's own row, so the legacy scope handed `fleet-fsevents-watch` (the one engine that
// treats an EXPLICIT scope as the scope) included this node itself. `_sweepMachines` is private, so the
// seam is the SAME DI pattern tests/hosted-sync-worker.02.test.js already uses for
// `remote-machine-catalog.refreshAll`: patch the sibling module's export and read the scope it is given.
// ---------------------------------------------------------------------------------------------

test('a legacy sweep excludes this node\'s OWN row while `selfInstanceId` is a getter', async () => {
  const { startHostedSyncWorker } = require('../lib/hosted-sync-worker');
  const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
  const fsevents = require('../lib/fleet-fsevents-watch');
  const originalSweepAll = fsevents.sweepAll;
  const scopes = [];
  fsevents.sweepAll = (deps = {}) => { scopes.push(deps); return Promise.resolve({ ok: true, swept: 0 }); };
  const row = (instanceId, host) => ({
    instanceId, displayName: instanceId, url: `http://${host}`, memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: 0,
  });
  const rows = [row(SELF, 'self.example'), row(STANDBY, 'standby.example')];
  const delivered = [];
  const db = {
    getCurrentHostedInstanceId: () => 'hub-local',
    getSyncOutboxDeliveredSeq: () => 0,
    listSyncOutbox: () => [],
    markSyncOutboxDeliveredThrough: (seq, opts) => { delivered.push([seq, opts]); return 1; },
    getSyncHighWaterMark: () => 0,
    listMachineRows: () => rows.map((machine) => ({ ...machine })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  };
  const started = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' },
    db,
    fetch: async () => ({ ok: true, status: 200, headers: {}, json: async () => ({ ok: true }) }),
    // A real per-target credential: the fsevents/watch leg runs only for a caller that has one.
    peerHeadersFor: () => ({}),
    // The getter server/parts/47-refresh-session.js actually injects.
    selfInstanceId: () => SELF,
    // …on a KNOWN-legacy node, which is the one branch that hands an EXPLICIT scope.
    allowLegacySync: () => true,
    intervalMs: 60 * 60 * 1000,
  });
  try {
    await waitFor(() => scopes.length > 0, { timeoutMs: hangGuardMsFor(), label: 'first legacy sweep' });
    assert.deepEqual(scopes[0].ambientTargetIds(), [STANDBY], 'this node\'s own row is not in its own scope');
    assert.deepEqual(scopes[0].isAdmittedTarget(SELF), false);
    assert.deepEqual(scopes[0].isAdmittedTarget(STANDBY), true);
  } finally {
    fsevents.sweepAll = originalSweepAll;
    started.stop();
  }
});

/* ------------------------------------------------------------------------------------------------
 * (folded from tests/population-data-conversation-owner.test.js).
 *
 * THE BUG. `conversationSyncVector`, `conversationSyncChanges` and `conversationSyncApply` exist ONLY
 * in db.js's `DB_OWNER_MUTATION_ACTIONS` map — never on db.js's `module.exports` — and the main process
 * holds `db-owner-client.js`'s PROXY, whose closed surface answers `db[property]`. Reading
 * `db.conversationSyncVector` off that proxy is therefore `undefined` on EVERY box, so
 * lib/population-data.js's conversation domain refused `population_local_unavailable` for its whole
 * life, and it is what left the switch's copy phase at `progress: null`.
 *
 * THE FIX. `deps.runOwnerAction(action, args)` — the SAME `runCtm._runCtmDbWorkerOp('runDbMutation', …)`
 * seam lib/api/conversation-sync-routes.js already reaches those three ops through
 * (server/init/13.js injects it). The raw `db[action]` fallback below stays for a caller that really
 * holds the db (the tests and the hosted workers).
 *
 * WHAT IS DRIVEN HERE. A LEAF producer — the box that reads its own conversation origin and uploads it —
 * against a `db` with NO conversation op at all and an injected `runOwnerAction` spy, so the only way
 * the conversation domain can succeed is through the runner. The peer it dials is a fetch double; NO
 * port, NO child process, NO real SQLite.
 * ---------------------------------------------------------------------------------------------- */

const { createPopulationData } = populationData;
const { storageBrandHeaders } = require('@memda/shared/storage-brand');

// The leaf producer's own instance id (this file's `SELF` is the PRIMARY's — the two must not merge).
const LEAF_SELF = 'ctm-leaf-9';
const PRIMARY = 'ctm-primary';
const BRAND = storageBrandHeaders();
const BRAND_VALUE = BRAND['X-CTM-Storage-Brand'];

/**
 * The main process's `db` — the db-owner-client PROXY shape: `hubRoleStoreMutate` (the origin binding's
 * one owner op) and NOTHING ELSE. The three conversation ops are deliberately absent, exactly as they
 * are absent from the proxy, so any read of them is `undefined`.
 */
function mainProcessDb() {
  const rows = new Map();
  const byOrigin = new Set();
  return {
    rows,
    async hubRoleStoreMutate(op, args = {}) {
      const key = `${args.poolId}|${args.domain}|${args.sourceInstanceId}`;
      const originKey = `${args.poolId}|${args.domain}|${args.originInstanceId}`;
      if (op === 'originRead') return { binding: rows.get(key) || null };
      if (op !== 'originBind') throw Object.assign(new Error('unknown_op'), { code: 'unknown_op' });
      const existing = rows.get(key);
      if (existing) {
        if (existing.originInstanceId !== args.originInstanceId) {
          throw Object.assign(new Error('population_origin_binding_conflict'), { code: 'POPULATION_ORIGIN_BINDING_CONFLICT', status: 409 });
        }
        return { binding: existing, replayed: true };
      }
      if (byOrigin.has(originKey)) {
        throw Object.assign(new Error('population_origin_binding_conflict'), { code: 'POPULATION_ORIGIN_BINDING_CONFLICT', status: 409 });
      }
      const binding = { poolId: args.poolId, domain: args.domain, sourceInstanceId: args.sourceInstanceId, originInstanceId: args.originInstanceId };
      rows.set(key, binding);
      byOrigin.add(originKey);
      return { binding, replayed: false };
    },
  };
}

/** The runtime snapshot of a box that is NOT the primary: roots `[PRIMARY, …]`, this box acknowledged. */
function runtimeFor() {
  return {
    snapshot: () => ({
      configured: true,
      self: LEAF_SELF,
      poolId: POOL,
      roots: [PRIMARY, LEAF_SELF],
      assignmentDigest: DIGEST,
      admittedPeerIds: [],
      acknowledgedTargets: [PRIMARY],
    }),
    isAdmittedPeer: () => false,
    admittedPeerIds: () => [],
  };
}

/** The primary's native conversation front: one own-origin vector read, answered for OUR origin only. */
function peerFront() {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    requests.push({ pathname: parsed.pathname, query: parsed.search, method: options.method, headers: options.headers || {} });
    const origin = parsed.searchParams.get('originInstanceId');
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'x-ctm-storage-brand' ? BRAND_VALUE : null) },
      text: async () => JSON.stringify({
        ok: true,
        instanceId: PRIMARY,
        // The primary's OWN-KEY sequence for our origin: it holds ONE of our rows, so the upload must
        // start its page loop at `since: {[SELF]: 1}`.
        vector: origin === LEAF_SELF ? { [LEAF_SELF]: 1 } : {},
        seedDone: true,
      }),
    };
  };
  return { requests, fetchImpl };
}

/** A recorded `runOwnerAction` spy answering the three conversation ops. */
function conversationRunner() {
  const calls = [];
  return {
    calls,
    runOwnerAction: async (action, args) => {
      calls.push({ action, args });
      if (action === 'conversationSyncVector') return { instanceId: LEAF_SELF, vector: { [LEAF_SELF]: 3 }, seedDone: true };
      if (action === 'conversationSyncChanges') return { entries: [], more: false, seedDone: true };
      if (action === 'conversationSyncApply') return { applied: 0, vector: {} };
      throw new Error(`unexpected action ${action}`);
    },
  };
}

/** One leaf producer: the real module, the main-process db shape, the injected runner, a fetch double. */
function leaf({ runOwnerAction = null } = {}) {
  const db = mainProcessDb();
  const front = peerFront();
  const producer = createPopulationData({
    runtime: () => runtimeFor(),
    hubRole: () => ({ currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: PRIMARY } }) }),
    originBinding: () => require('../lib/population-origin-binding'),
    db,
    runOwnerAction,
    machineRow: (id) => (String(id) === PRIMARY ? { instanceId: PRIMARY, url: 'http://primary.example', enabled: true } : null),
    fetchImpl: front.fetchImpl,
    now: () => NOW,
  });
  return { producer, db, front };
}

test('a db WITHOUT any conversation op still reads the vector and the changes through the runner', async () => {
  const runner = conversationRunner();
  const { producer, front } = leaf({ runOwnerAction: runner.runOwnerAction });

  const result = await producer.tick();

  // The conversation domain really ran: this box's own origin was learned from the runner's vector and
  // the primary's own-key sequence was used as the upload cursor.
  assert.equal(result.results.conversation.ok, true, JSON.stringify(result.results.conversation));
  assert.equal(result.results.conversation.domain, 'conversation');
  assert.equal(result.results.conversation.ownOriginId, LEAF_SELF, 'the runner vector proved this box its own origin');
  assert.equal(result.results.conversation.cursor[LEAF_SELF], 1, 'the upload cursor is the PRIMARY\'s own-key sequence');
  assert.equal(result.results.conversation.caughtUp, true, 'nothing outstanding and the page was covered');

  // …and every one of the ops it needed was the injected RUNNER, never `db[action]`.
  const actions = runner.calls.map((call) => call.action);
  assert.deepEqual(actions, ['conversationSyncVector', 'conversationSyncChanges'],
    'the vector read, then the own-origin changes read — and nothing else');
  assert.deepEqual(runner.calls[0].args, [{ scope: 'local-origin' }],
    'the vector read is the scoped own-origin read lib/conversation-sync.js#ownerVector serves');
  assert.deepEqual(runner.calls[1].args, [{ scope: 'local-origin', since: { [LEAF_SELF]: 1 }, limit: 500 }],
    'the changes read carries the primary\'s own-key cursor and the producer\'s page limit');
  assert.equal(front.requests.length, 1, 'exactly one dial: the own-origin vector GET');
  assert.equal(front.requests[0].pathname, '/api/sync/conversation/v2/vector');
  assert.equal(front.requests[0].query, `?originInstanceId=${LEAF_SELF}`);
  assert.equal(front.requests[0].headers['X-CTM-Population-Scope'], 'own-origin');
});

test('the SAME db with NO runner refuses population_local_unavailable — the old behaviour, explained', async () => {
  const { producer, db, front } = leaf();

  const result = await producer.tick();

  assert.equal(result.results.conversation.ok, false, JSON.stringify(result.results.conversation));
  assert.equal(result.results.conversation.code, 'population_local_unavailable');
  assert.equal(typeof db.conversationSyncVector, 'undefined', 'this is the proxy shape the old read failed on');
  assert.equal(front.requests.length, 0, 'a refused local read dials nobody');
});

test('the apply call site routes through the runner too, and refuses the same way without it', async () => {
  // The conversation APPLY has no runtime caller today — its only caller, `_claimLocalHome`, is gated to
  // the brain domain, and the arrive-side apply is issued by lib/api/conversation-sync-routes.js — so
  // its routing is proved by calling the router with the exact arguments that call site passes.
  const runner = conversationRunner();
  const db = mainProcessDb();
  const body = { sourceInstanceId: PRIMARY, entries: [], responseOriginInstanceId: PRIMARY };

  const applied = await populationData._ownerRequest(db, 'conversationSyncApply', [body], runner.runOwnerAction);
  assert.deepEqual(applied, { ok: true, status: 200, json: { applied: 0, vector: {} } });
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].action, 'conversationSyncApply');
  assert.deepEqual(runner.calls[0].args, [body], 'the page body travels verbatim, as the only argument');

  // Without the runner the same call is the NAMED local refusal, never a throw and never a silent ok.
  const refused = await populationData._ownerRequest(db, 'conversationSyncApply', [body]);
  assert.deepEqual(refused, { ok: false, code: 'population_local_unavailable' });
});

test('a THROWING runner is the same named refusal, never a stack or a half-applied page', async () => {
  const db = mainProcessDb();
  const boom = async () => { throw Object.assign(new Error('owner worker timed out'), { code: 'owner_timeout' }); };

  const result = await populationData._ownerRequest(db, 'conversationSyncVector', [{ scope: 'local-origin' }], boom);
  assert.deepEqual(result, { ok: false, code: 'population_local_unavailable' });
});

test('rowUrls dials the registered url first, then the other urls[] — a stale extra address never hides it', () => {
  // A row can carry url = a live listener and urls = [a dead address]; returning urls[] alone would
  // mean every history/native dial hits the dead one.
  const row = { instanceId: 'ctm-standby-3456', url: 'https://192.0.2.31:3466', urls: ['https://192.0.2.158:3456', 'https://192.0.2.31:3466'] };
  const transports = { data: require('../lib/population-data-transport'), history: require('../lib/population-history-transport') };
  for (const [rel, { rowUrls }] of Object.entries(transports)) {
    assert.deepEqual(rowUrls(row), ['https://192.0.2.31:3466', 'https://192.0.2.158:3456'], rel);
    assert.deepEqual(rowUrls({ url: 'https://192.0.2.31:3466' }), ['https://192.0.2.31:3466'], rel);
    assert.deepEqual(rowUrls({ urls: ['https://192.0.2.9:3466'] }), ['https://192.0.2.9:3466'], rel);
  }
});

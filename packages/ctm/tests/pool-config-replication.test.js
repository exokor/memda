'use strict';

// @test-inputs: ../lib/pool-config.js ../lib/pool-config-adapters.js ../lib/pool-config-registry.js ../lib/migrations/v79-pool-config-registers.js ../lib/link-quality-wiring.js ../lib/link-quality.js

// Hub fan-out — the sweep, the peer apply path and the HLC compare.
// EMPTY IS BOTTOM — null, '' and their JSON forms ('null' / '""') are
// "no value": an empty value never takes a real rev, never travels, never replaces a set value, and
// always loses to any set value at any rev. Without this guard a hub's first capture could stamp null
// at an HLC rev and the sweep would push that over every real value. The cases live in this file
// rather than a second file of their own: they use this file's fakes unchanged (test-file-count-lint's
// ceiling).
//
// Tier: UNIT. Every node is an in-process pool built with INJECTED deps only: a raw in-memory
// better-sqlite3 handle, the REAL registry, fake in-memory-store adapters and a fake `forward` that
// dispatches GET/PUT straight to the target node's `snapshot()`/`applyIncoming`. No server, no port,
// no real timer (the 15 s interval is never armed here) and no file on disk.
//
// Machine names are neutral placeholders (hub-h / box-s / box-m / node-N) — never a real box.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const { createAdapters, isEmptyValue, normalizeValue } = require('../lib/pool-config-adapters');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');
const lq = require('../lib/link-quality');
const lqWiring = require('../lib/link-quality-wiring');

const BASE_NOW = 1_700_000_000_000;
const KEY_A = 'ctm.program_lane_suggestion';
const KEY_B = 'ctm.staffing_defaults';
// The rev a hub stamps on a null. A poisoned register carries it with an empty
// value; a set value at rev 0 must still beat it.
const POISON_REV = 1_700_000_000_500;
const ROW_SELECT = 'SELECT key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail FROM pool_config_registers';
// A raw poisoned register row: a null value at a real rev.
const REGISTER_INSERT = `INSERT INTO pool_config_registers
  (key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail, updated_at)
  VALUES (?, ?, ?, ?, ?, 0, 'served', '', '', datetime('now'))`;

function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

function rowOf(node, key) {
  return node.db.prepare(`${ROW_SELECT} WHERE key = ?`).get(key) || null;
}

// One in-process node: its own core db, its own in-memory store, its own pool. `readExtra` is merged
// into every read so a test can model a store that reads back a value the writer never sent.
// `counters.clear` counts store clears — a converging sweep never CLEARS the member that
// already holds the value (from tests/pool-config-servability.test.js's clear counter).
function makeNode({ instanceId, hub = false, members = [], readExtra = null, now = () => BASE_NOW, forward, participant = true, log = { warn() {}, info() {}, error() {} } } = {}) {
  const db = makeDb();
  const store = new Map();
  const counters = { read: 0, apply: 0, clear: 0 };
  const adapters = {
    read: async (entry) => {
      counters.read += 1;
      if (!store.has(entry.key)) return null;
      const value = store.get(entry.key);
      if (value === null || value === undefined) return null;
      return readExtra ? { ...value, ...readExtra } : value;
    },
    apply: async (entry, value) => { counters.apply += 1; store.set(entry.key, value); },
    clear: async (entry) => { counters.clear += 1; store.set(entry.key, null); },
  };
  const pool = createPoolConfig({
    db,
    registry,
    adapters,
    selfInstanceId: instanceId,
    machineRows: () => (hub ? members : []),
    forward,
    now,
    participant,
    log,
  });
  return { instanceId, db, store, counters, pool };
}

// A fake forwardMachineHttp: dispatches a GET/PUT to the target node's own snapshot()/applyIncoming.
// Records every call so a test can spy on who was dialled and what a PUT body carried.
function makeForward(nodesByInstance, { fail = null } = {}) {
  const calls = [];
  const forward = async ({ machine, pathname, method, body }) => {
    calls.push({ instanceId: machine && machine.instanceId, pathname, method, body });
    if (fail && fail()) return { ok: false, code: 'machine_unreachable', error: 'connect ECONNREFUSED' };
    const node = nodesByInstance.get(machine && machine.instanceId);
    if (!node) return { ok: false, code: 'machine_unreachable', error: 'no such node' };
    if (method === 'GET') {
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(node.pool.snapshot()) };
    }
    if (method === 'PUT') {
      const registers = JSON.parse(body || '{}').registers || [];
      const result = await node.pool.applyIncoming(registers);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(result) };
    }
    return { ok: false, code: 'bad_method', error: method };
  };
  return { forward, calls };
}

function putsTo(calls, instanceId) {
  return calls.filter((call) => call.method === 'PUT' && call.instanceId === instanceId);
}

function putKeys(calls, instanceId) {
  const keys = [];
  for (const call of putsTo(calls, instanceId)) {
    for (const reg of JSON.parse(call.body).registers) keys.push(reg.key);
  }
  return keys;
}

// Counts the reads a node makes of the registers table, split by SHAPE: `full` is the whole-table
// SELECT (`... ORDER BY key`), `one` the keyed single-row lookup (`... WHERE key = ?`). Wrapping
// `prepare` on the node's own handle is the same seam the throwing-write db below uses (the pool calls
// `_handle().prepare(...)` on whatever handle it was given), so this counts exactly what the pool issues.
// A sweep over N members must issue ONE `full` read, not N — and not N per member register, which is
// what `_readOne` did before this fix.
function countRegisterReads(node) {
  const raw = node.db;
  const realPrepare = raw.prepare.bind(raw);
  const counts = { full: 0, one: 0 };
  raw.prepare = (sql, ...args) => {
    const text = String(sql);
    if (text.includes('FROM pool_config_registers')) {
      if (/\bWHERE\s+key\s*=\s*\?/i.test(text)) counts.one += 1;
      else counts.full += 1;
    }
    return realPrepare(sql, ...args);
  };
  return counts;
}

describe('a 3-node pool converges hub -> members, then member -> hub -> other member (one hop)', () => {
  test('an edit on H reaches S and M after one H tick; an edit on S reaches H and M without a PUT back to S', async () => {
    const nodes = new Map();
    const rows = [{ instanceId: 'box-s' }, { instanceId: 'box-m' }];
    const { forward, calls } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, members: rows, forward });
    const S = makeNode({ instanceId: 'box-s' });
    const M = makeNode({ instanceId: 'box-m' });
    nodes.set(H.instanceId, H); nodes.set(S.instanceId, S); nodes.set(M.instanceId, M);

    // (1) Edit H's store, one H tick: both members adopt it.
    H.store.set(KEY_A, { lane: 'hub' });
    await H.pool.tickLocal();
    await H.pool.sweepMembers();
    assert.deepEqual(S.store.get(KEY_A), { lane: 'hub' }, 'S adopted the hub value');
    assert.deepEqual(M.store.get(KEY_A), { lane: 'hub' }, 'M adopted the hub value');
    assert.equal(rowOf(S, KEY_A).origin_instance_id, 'hub-h');
    assert.equal(rowOf(M, KEY_A).origin_instance_id, 'hub-h');

    // (2) Edit S's store, then one S tick + one H tick: H adopts it and M receives it in the same pass.
    calls.length = 0;
    S.store.set(KEY_B, { lane: 'member-s' });
    await S.pool.tickLocal();
    assert.equal(rowOf(S, KEY_B).value_json, JSON.stringify({ lane: 'member-s' }), 'S captured its own edit');
    assert.equal(rowOf(S, KEY_B).origin_instance_id, 'box-s');

    await H.pool.tickLocal();
    await H.pool.sweepMembers();
    assert.deepEqual(H.store.get(KEY_B), { lane: 'member-s' }, 'H adopted the member value');
    assert.deepEqual(M.store.get(KEY_B), { lane: 'member-s' }, 'M received it in the same sweep');
    assert.equal(rowOf(H, KEY_B).origin_instance_id, 'box-s');
    assert.equal(rowOf(M, KEY_B).origin_instance_id, 'box-s');
    assert.ok(!putKeys(calls, 'box-s').includes(KEY_B), 'one hop: H never PUT the value back to the member that supplied it');
    assert.ok(putKeys(calls, 'box-m').includes(KEY_B), 'M is served in the same pass');

    // (3) Read amplification: ONE sweep reads the hub's registers table ONCE, however many members it
    // sweeps — not once per member (the push loop's `_readAll`) and not once per member REGISTER
    // (`_readOne` re-ran `_readAll`, re-reading the same table on every call). Two more
    // members with a stale register each make this a four-member sweep over six member registers: the
    // old shape issued ten full `... ORDER BY key` reads; the fix issues exactly one. The same-sweep
    // one-hop fan-out asserted in (2) is unchanged (that is what `hubView.refresh` preserves).
    for (const instanceId of ['box-n1', 'box-n2']) {
      const node = makeNode({ instanceId });
      nodes.set(instanceId, node);
      node.db.prepare(REGISTER_INSERT).run(KEY_A, '{"lane":"stale"}', '{"lane":"stale"}', 0, 'aaa'); // stale: rev 0, origin below hub-h
      rows.push({ instanceId });
    }
    assert.equal(rows.length, 4, 'the hub now sweeps four members');
    const reads = countRegisterReads(H);
    await H.pool.sweepMembers();
    assert.equal(reads.full, 1, 'one full table read for the whole sweep');
    assert.equal(reads.full + reads.one, 1, 'a four-member sweep reads the registers table exactly once in total');
    assert.ok(putsTo(calls, 'box-n1').length >= 1, 'the sweep really reached the added member (so the count is not vacuous)');
  });
});

describe('applyIncoming refuses with its typed codes', () => {
  test('unknown_key, override_active, rev_from_future and stale_rev', async () => {
    const node = makeNode({ instanceId: 'box-s' });
    // Seed a real row so the stale/future compares have a local rev to beat.
    await node.pool.applyIncoming([{ key: KEY_A, value: { v: 1 }, rev: BASE_NOW, origin_instance_id: 'peer' }]);

    const r = await node.pool.applyIncoming([
      { key: 'ctm.not_a_pool_key', value: 1, rev: BASE_NOW + 10, origin_instance_id: 'x' },
      { key: KEY_A, value: { v: 2 }, rev: BASE_NOW, origin_instance_id: 'peer' }, // equal rev + equal origin -> stale
      { key: KEY_B, value: { v: 3 }, rev: BASE_NOW + 2 * 86_400_000, origin_instance_id: 'x' }, // 2 days ahead
    ]);
    assert.deepEqual(r.applied, []);
    assert.deepEqual(r.refused, [
      { key: 'ctm.not_a_pool_key', code: 'unknown_key' },
      { key: KEY_A, code: 'stale_rev' },
      { key: KEY_B, code: 'rev_from_future' },
    ]);

    // A local override refuses every later adopt for that key.
    node.db.prepare("UPDATE pool_config_registers SET override = 1, override_json = '{}', status = 'override' WHERE key = ?").run(KEY_A);
    const overridden = await node.pool.applyIncoming([{ key: KEY_A, value: { v: 9 }, rev: BASE_NOW + 1000, origin_instance_id: 'x' }]);
    assert.deepEqual(overridden.refused, [{ key: KEY_A, code: 'override_active' }]);
    // ...and an equal rev with a HIGHER origin still wins where no override is set.
    await node.pool.applyIncoming([{ key: KEY_B, value: { v: 4 }, rev: BASE_NOW + 5, origin_instance_id: 'zz' }]);
    const tie = await node.pool.applyIncoming([{ key: KEY_B, value: { v: 5 }, rev: BASE_NOW + 5, origin_instance_id: 'aa' }]);
    assert.deepEqual(tie.refused, [{ key: KEY_B, code: 'stale_rev' }], 'lower origin loses at equal rev');
  });
});

describe('a member never dials anyone', () => {
  test('applyIncoming and tickLocal make zero forward calls', async () => {
    const { forward, calls } = makeForward(new Map());
    const node = makeNode({ instanceId: 'box-s', forward });
    await node.pool.tickLocal();
    await node.pool.applyIncoming([{ key: KEY_A, value: { v: 1 }, rev: BASE_NOW + 5000, origin_instance_id: 'peer' }]);
    await node.pool.sweepMembers(); // no machine rows -> no-op
    assert.equal(calls.length, 0, 'a member dials nobody, ever');
  });
});

describe('the memdaModelDefault apply sends the follow body only when the value carries followsTask', () => {
  // The REAL adapter over a stubbed Memda owner write, so the PUT body is asserted verbatim — the same
  // HTTP-layer stub the sibling pool-config tests use (no server, no port, no real Memda).
  const CODING_ENTRY = { key: 'memda.model_default.coding', scope: 'pool', adapter: 'memdaModelDefault', arg: 'coding', policyRef: 'test:1' };

  async function applyCalls(value) {
    const calls = [];
    const adapters = createAdapters({
      memdaOwnerWrite: async (pathname, opts) => { calls.push({ pathname, method: opts.method, body: opts.body }); return { ok: true }; },
      db: null,
      broadcastUiPrefs: null,
    });
    await adapters.apply(CODING_ENTRY, value);
    return calls;
  }

  test('a value with followsTask "chat" sends exactly {taskType, followsTask}', async () => {
    const calls = await applyCalls({ routeMode: 'pinned', identityId: null, modelRegistryId: 'm1', followsTask: 'chat' });
    assert.deepEqual(calls, [
      { pathname: '/api/models/defaults', method: 'PUT', body: { taskType: 'coding', followsTask: 'chat' } },
    ]);
  });

  test('the blank-chat follower capture applies as {taskType, followsTask} — the follow is kept, not cleared', async () => {
    // Exactly what `_readModelDefault` captures for a coding row following a blank chat.
    const calls = await applyCalls({ routeMode: 'pinned', identityId: null, modelRegistryId: null, followsTask: 'chat' });
    assert.deepEqual(calls, [
      { pathname: '/api/models/defaults', method: 'PUT', body: { taskType: 'coding', followsTask: 'chat' } },
    ]);
  });

  test('a value without the followsTask key sends today\'s body, byte-for-byte', async () => {
    const calls = await applyCalls({ routeMode: 'pinned', identityId: 'id-1', modelRegistryId: 'm1' });
    assert.deepEqual(calls, [
      { pathname: '/api/models/defaults', method: 'PUT', body: { taskType: 'coding', routeMode: 'pinned', identityId: 'id-1', modelRegistryId: 'm1', acknowledge_paid: true } },
    ]);
  });

  test('followsTask null (a captured non-follower) also sends today\'s body', async () => {
    const calls = await applyCalls({ routeMode: 'pinned', identityId: null, modelRegistryId: 'm1', followsTask: null });
    assert.deepEqual(calls, [
      { pathname: '/api/models/defaults', method: 'PUT', body: { taskType: 'coding', routeMode: 'pinned', identityId: null, modelRegistryId: 'm1', acknowledge_paid: true } },
    ]);
  });
});

describe('a non-participant pool never captures and never dials a member', () => {
  test('participant:false — tickLocal writes no register and sweepMembers dials nothing even as a hub', async () => {
    const { forward, calls } = makeForward(new Map());
    const node = makeNode({
      instanceId: 'dev-oss-1', hub: true, members: [{ instanceId: 'box-s' }], forward, participant: false,
    });
    node.store.set(KEY_A, { lane: 'dev' }); // a store edit that a participant WOULD capture

    await node.pool.tickLocal();
    await node.pool.sweepMembers();

    assert.equal(node.pool.participant, false, 'the pool exposes participant:false');
    assert.equal(rowOf(node, KEY_A), null, 'no register row was written by the skipped tick');
    assert.equal(node.db.prepare('SELECT COUNT(*) AS n FROM pool_config_registers').get().n, 0, 'the registers table stays empty');
    assert.equal(node.counters.read, 0, 'the store was never read (no capture)');
    assert.equal(calls.length, 0, 'a non-participant dials nobody, ever');
  });

  test('participant:false — start() runs no boot tick and arms no timer', async () => {
    let armed = 0;
    const node = makeNode({ instanceId: 'dev-oss-1', participant: false });
    const pool = createPoolConfig({
      db: node.db,
      registry,
      adapters: { read: async () => { throw new Error('a non-participant never reads the store'); }, apply: async () => {}, clear: async () => {} },
      selfInstanceId: 'dev-oss-1',
      machineRows: () => [],
      now: () => BASE_NOW,
      participant: false,
      setIntervalFn: () => { armed += 1; return null; },
      clearIntervalFn: () => {},
      log: { warn() {}, info() {}, error() {} },
    });
    pool.start();
    pool.stop();
    assert.equal(armed, 0, 'start() arms no interval for a non-participant');
    assert.equal(node.db.prepare('SELECT COUNT(*) AS n FROM pool_config_registers').get().n, 0, 'no boot tick wrote a register');
  });
});

describe('a hub sweeping a dev-instance member records error:http_409 and adopts nothing', () => {
  test('a 409 from the member is a failed read — nothing adopted, nothing pushed', async () => {
    const calls = [];
    const warns = [];
    // The member answers 409 {code:'pool_dev_instance'}: the transport succeeded (ok:true) but not 200.
    const forward = async ({ machine, method }) => {
      calls.push({ instanceId: machine && machine.instanceId, method });
      return { ok: true, status: 409, contentType: 'application/json', text: JSON.stringify({ ok: false, code: 'pool_dev_instance' }) };
    };
    const H = makeNode({
      instanceId: 'hub-h', hub: true, members: [{ instanceId: 'dev-oss-1' }], forward,
      log: { warn: (m) => warns.push(m), info() {}, error: (m) => warns.push(m) },
    });
    // A hub-side value that WOULD be pushed to a participating member.
    H.store.set(KEY_A, { lane: 'hub' });
    await H.pool.tickLocal();
    calls.length = 0;
    warns.length = 0;

    await H.pool.sweepMembers();

    // The existing failed-read path (_sweepMember -> failed('http_409')) recorded the status once.
    assert.ok(warns.some((m) => m.includes('dev-oss-1 error:http_409')), `a 409 is recorded as error:http_409: ${JSON.stringify(warns)}`);
    const view = H.pool.snapshot().members.find((m) => m.instanceId === 'dev-oss-1');
    assert.ok(view, 'the member has a view');
    assert.equal(view.reachable, false, 'the 409 member is unreachable');
    assert.deepEqual(view.registers, [], 'nothing was adopted from the non-participant');
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 0, 'the hub pushes nothing to a non-participant');
    assert.equal(rowOf(H, KEY_A).value_json, JSON.stringify({ lane: 'hub' }), "the hub's own register is unchanged");
  });
});

describe('an unreachable member is reachable:false and the sweep still serves the others', () => {
  test('S fails, M is still pushed to in the same pass', async () => {
    const nodes = new Map();
    const rows = [{ instanceId: 'box-s' }, { instanceId: 'box-m' }];
    const { forward: dialMember } = makeForward(nodes);
    const forward = async (request) => (request.machine.instanceId === 'box-s'
      ? { ok: false, code: 'machine_unreachable', error: 'connect ETIMEDOUT' }
      : dialMember(request));
    const H = makeNode({ instanceId: 'hub-h', hub: true, members: rows, forward });
    const S = makeNode({ instanceId: 'box-s' });
    const M = makeNode({ instanceId: 'box-m' });
    nodes.set(H.instanceId, H); nodes.set(S.instanceId, S); nodes.set(M.instanceId, M);

    H.store.set(KEY_A, { lane: 'hub' });
    await H.pool.tickLocal();
    await H.pool.sweepMembers();

    const viewS = H.pool.snapshot().members.find((m) => m.instanceId === 'box-s');
    const viewM = H.pool.snapshot().members.find((m) => m.instanceId === 'box-m');
    assert.equal(viewS.reachable, false, 'the failing member is marked unreachable');
    assert.equal(viewM.reachable, true, 'the reachable member is marked reachable in the same pass');
    assert.deepEqual(M.store.get(KEY_A), { lane: 'hub' }, 'the sweep still serves the reachable member');
    void S;
  });
});

describe('no ping-pong — a store that reads back an extra field is not re-captured', () => {
  test('rev is unchanged after 5 ticks on the hub and 5 on the member', async () => {
    const nodes = new Map();
    const rows = [{ instanceId: 'box-m' }];
    const M = makeNode({ instanceId: 'box-m', readExtra: { display: 'Display Name' } });
    const { forward } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, members: rows, forward });
    nodes.set(M.instanceId, M);

    H.store.set(KEY_A, { lane: 'hub' });
    await H.pool.tickLocal();
    await H.pool.sweepMembers();
    const adoptedRev = Number(rowOf(M, KEY_A).rev);
    assert.equal(rowOf(M, KEY_A).status, 'served');
    assert.notEqual(rowOf(M, KEY_A).store_json, rowOf(M, KEY_A).value_json, 'the store read back a differently-normalized value');

    for (let i = 0; i < 5; i += 1) await H.pool.tickLocal();
    for (let i = 0; i < 5; i += 1) await M.pool.tickLocal();
    assert.equal(Number(rowOf(M, KEY_A).rev), adoptedRev, 'the member rev is unchanged since the adopt');
    assert.equal(Number(rowOf(H, KEY_A).rev), Number(rowOf(M, KEY_A).rev), 'hub and member agree');
  });
});

describe('no overlapping pass — a fired tick while a read hangs starts no second pass', () => {
  test('one read per key though the timer fires four times', async () => {
    let reads = 0;
    let armed = null;
    const pool = createPoolConfig({
      db: makeDb(),
      registry,
      adapters: {
        read: () => { reads += 1; return new Promise(() => {}); }, // never resolves
        apply: async () => {},
        clear: async () => {},
      },
      selfInstanceId: 'box-m',
      machineRows: () => [],
      setIntervalFn: (fn) => { armed = fn; return { unref() {} }; },
      clearIntervalFn: () => {},
      now: () => BASE_NOW,
      log: { warn() {}, info() {}, error() {} },
    });
    pool.start(); // boot pass -> the first read hangs
    assert.equal(reads, 1, 'the boot pass read once');
    for (let i = 0; i < 3; i += 1) armed(); // three more firings
    await Promise.resolve();
    assert.equal(reads, 1, 'three more firings started no second pass');
    pool.stop();
  });
});

describe('6-node convergence meta-test (incl. one empty-store node) under skew, random edits and 30% forward failures', () => {
  // A seeded PRNG so the run is deterministic.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test('within 2 fault-free hub ticks every edited register is byte-equal and each key holds the max (rev, origin)', async () => {
    const rnd = mulberry32(97531);
    const keys = [KEY_A, KEY_B, 'ctm.ui_theme_mode', 'memda.model_default.chat'];
    // node-5 is an EMPTY-STORE
    // node — it is never edited, so its store only ever reads null. It must still converge to the set
    // value the pool settles on (an empty never wins; a set value propagates to it).
    const skews = [-90000, -40000, 0, 45000, 90000, 20000]; // within ±90 s
    const ids = ['node-0', 'node-1', 'node-2', 'node-3', 'node-4', 'node-5'];
    const editables = ids.slice(0, 5); // node-5 is the empty-store node — never a target of an edit
    const memberRows = ids.slice(1).map((instanceId) => ({ instanceId }));

    const nodes = new Map();
    let faultsOn = true;
    const fail = () => faultsOn && rnd() < 0.30;
    const { forward: dispatch, calls } = makeForward(nodes, { fail });
    const built = ids.map((instanceId, i) => makeNode({
      instanceId,
      hub: i === 0,
      members: i === 0 ? memberRows : [],
      forward: i === 0 ? dispatch : undefined,
      now: () => BASE_NOW + skews[i],
    }));
    for (const node of built) nodes.set(node.instanceId, node);
    const hub = built[0];

    // The max (rev, origin) ever written, per key. Only tickLocal mints a rev, so recording after every
    // tick (plus after every sweep, which copies those revs) can never miss the winner.
    const written = new Map();
    const record = (key, row) => {
      if (!row) return;
      const current = written.get(key);
      const better = !current
        || Number(row.rev) > current.rev
        || (Number(row.rev) === current.rev && String(row.origin_instance_id) > current.origin);
      if (better) written.set(key, { rev: Number(row.rev), origin: String(row.origin_instance_id), valueJson: row.value_json });
    };
    const recordAll = () => {
      for (const node of built) {
        for (const row of node.db.prepare(ROW_SELECT).all()) record(row.key, row);
      }
    };

    for (let i = 0; i < 200; i += 1) {
      const node = built[Math.floor(rnd() * editables.length)]; // node-5 (empty store) is never edited
      const key = keys[Math.floor(rnd() * keys.length)];
      node.store.set(key, { n: i, key });
      await node.pool.tickLocal(); // record the edit in that node's register
      recordAll();
      if (i % 5 === 4) { await hub.pool.sweepMembers(); recordAll(); } // interleaved, fault-prone hub ticks
    }

    // Faults stop: two fault-free hub ticks must converge everything.
    faultsOn = false;
    await hub.pool.sweepMembers();
    await hub.pool.sweepMembers();

    const allKeys = new Set();
    for (const node of built) for (const row of node.db.prepare('SELECT key FROM pool_config_registers').all()) allKeys.add(row.key);
    assert.ok(allKeys.size >= keys.length, 'the pool registered the edited keys');

    // An EMPTY register never travels, so byte-equality is asserted over the keys that carry
    // a SET value. An unedited key keeps each machine's own rev-0 empty seed (value 'null') and must
    // never converge to a peer's empty — and no edited key may settle to an empty value on any node.
    for (const key of keys) {
      const rows = built.map((node) => rowOf(node, key));
      assert.ok(rows.every(Boolean), `every node holds a register for ${key}`);
      assert.ok(rows.every((row) => row.value_json !== 'null' && row.value_json !== '""'),
        `${key} never settles to an empty value on any node`);
      for (const row of rows) {
        assert.equal(row.value_json, rows[0].value_json, `${key} is byte-equal on every node`);
        assert.equal(Number(row.rev), Number(rows[0].rev), `${key} rev matches on every node`);
        assert.equal(row.origin_instance_id, rows[0].origin_instance_id, `${key} origin matches on every node`);
        assert.equal(Number(row.override), 0, `${key} is never captured as an override`);
      }
    }
    // The empty-store node (node-5) adopted every edited key rather than staying empty.
    const emptyNode = built[built.length - 1];
    assert.deepEqual(emptyNode.store.size >= keys.length, true, 'the empty-store node converged to the set values');
    for (const key of keys) {
      assert.notEqual(rowOf(emptyNode, key).value_json, 'null', `the empty-store node serves the set value for ${key}`);
    }
    for (const key of keys) {
      const winner = written.get(key);
      const settled = rowOf(hub, key);
      assert.equal(settled.value_json, winner.valueJson, `${key} converged to the max (rev, origin) value ever written`);
      assert.equal(Number(settled.rev), winner.rev, `${key} winner rev is the max ever written`);
      assert.equal(settled.origin_instance_id, winner.origin, `${key} winner origin is the max ever written`);
    }

    // No PUT body ever carries override/status material — only {key, value, rev, origin_instance_id}.
    const allowed = new Set(['key', 'value', 'rev', 'origin_instance_id']);
    const puts = calls.filter((call) => call.method === 'PUT');
    assert.ok(puts.length > 0, 'the sweep did push at least once');
    for (const call of puts) {
      for (const reg of JSON.parse(call.body).registers) {
        for (const field of Object.keys(reg)) assert.ok(allowed.has(field), `PUT body must not carry ${field}`);
      }
    }
  });
});

// ── EMPTY IS BOTTOM ────────────────────────────

describe('isEmptyValue — null/undefined/"" and the normalized "null"/\'""\' are "no value"', () => {
  test('the empty forms are bottom', () => {
    for (const v of [null, undefined, '', 'null', '""']) {
      assert.equal(isEmptyValue(v), true, `${JSON.stringify(v)} is empty`);
    }
  });

  test('a set value is never empty (0/false/objects/arrays are values)', () => {
    for (const v of [0, false, 'x', '0', 'false', '{"a":1}', {}, [], { routeMode: 'pinned' }]) {
      assert.equal(isEmptyValue(v), false, `${JSON.stringify(v)} is set`);
    }
  });

  test('a raw value and its normalized JSON agree on emptiness', () => {
    assert.equal(isEmptyValue(normalizeValue('')), true);
    assert.equal(isEmptyValue(normalizeValue(null)), true);
    assert.equal(isEmptyValue(normalizeValue({ a: 1 })), false);
    assert.equal(isEmptyValue(normalizeValue(['x'])), false);
  });
});

describe('the first capture is rev 0 on every machine, including a hub, even for an empty value', () => {
  test('a hub first capture of an empty store writes rev 0 with the empty value (never a real rev)', async () => {
    const node = makeNode({ instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-b' }] });
    await node.pool.tickLocal();
    const r = rowOf(node, KEY_A);
    assert.ok(r, 'the row exists for UI truth');
    assert.equal(Number(r.rev), 0, 'an empty seed never takes a real rev');
    assert.equal(r.value_json, 'null');
  });
});

describe('an empty register never travels and a rev-0 set value beats it at any rev', () => {
  test('the sweep skips an empty register at a real rev (adopts nothing, pushes nothing)', async () => {
    const nodes = new Map();
    const { forward, calls } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-b' }], forward });
    const B = makeNode({ instanceId: 'box-b' });
    nodes.set(H.instanceId, H); nodes.set(B.instanceId, B);
    // A poisoned empty register on the member: null value at a real rev.
    B.db.prepare(REGISTER_INSERT).run(KEY_A, 'null', 'null', POISON_REV, 'node-poison');

    await H.pool.sweepMembers();

    assert.equal(rowOf(H, KEY_A), null, 'an empty never creates a hub-side peer row');
    assert.equal(putKeys(calls, 'box-b').length, 0, 'the hub pushed nothing for an empty register');
  });

  test('a set incoming beats an empty local register at any rev, and an empty never beats a set one', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    node.db.prepare(REGISTER_INSERT).run(KEY_A, 'null', 'null', POISON_REV, 'node-poison');

    const set = await node.pool.applyIncoming([{ key: KEY_A, value: { lane: 'set' }, rev: 0, origin_instance_id: 'box-b' }]);
    assert.deepEqual(set.applied, [KEY_A], 'a rev-0 set value beats an empty local register at a big rev');
    assert.equal(rowOf(node, KEY_A).value_json, '{"lane":"set"}');
    assert.equal(Number(rowOf(node, KEY_A).rev), 0);

    const empty = await node.pool.applyIncoming([{ key: KEY_A, value: null, rev: POISON_REV + 1000, origin_instance_id: 'x' }]);
    assert.deepEqual(empty.refused, [{ key: KEY_A, code: 'empty_value' }], 'an empty incoming never beats a set local value');
  });
});

describe('an empty never wins and never clears', () => {
  test('a hub with an empty store and a member holding a rev-0 set value converge to the set value', async () => {
    const nodes = new Map();
    const { forward } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-b' }], forward });
    const B = makeNode({ instanceId: 'box-b' });
    nodes.set(H.instanceId, H); nodes.set(B.instanceId, B);

    B.store.set(KEY_A, { lane: 'set' });
    await H.pool.tickLocal(); // hub: empty store -> rev-0 empty seed
    await B.pool.tickLocal(); // member: real value -> rev-0 seed
    assert.equal(Number(rowOf(B, KEY_A).rev), 0, 'the member seed is rev 0');

    await H.pool.sweepMembers();

    assert.deepEqual(H.store.get(KEY_A), { lane: 'set' }, 'the hub adopted the member value');
    assert.deepEqual(B.store.get(KEY_A), { lane: 'set' }, 'the member still serves the set value');
    assert.equal(B.counters.clear, 0, 'the member store was never cleared');
    assert.equal(rowOf(H, KEY_A).value_json, '{"lane":"set"}');
    assert.equal(rowOf(H, KEY_A).origin_instance_id, 'box-b');
  });

  test('applyIncoming refuses an empty incoming over a set register with empty_value (nothing written, nothing cleared)', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    await node.pool.applyIncoming([{ key: KEY_A, value: { v: 1 }, rev: BASE_NOW - 1000, origin_instance_id: 'peer' }]);
    const before = rowOf(node, KEY_A);

    const result = await node.pool.applyIncoming([{ key: KEY_A, value: null, rev: POISON_REV, origin_instance_id: 'x' }]);

    assert.deepEqual(result.applied, []);
    assert.deepEqual(result.refused, [{ key: KEY_A, code: 'empty_value' }]);
    assert.deepEqual(rowOf(node, KEY_A), before, 'the row is byte-identical — nothing written, nothing cleared');
    assert.equal(node.counters.clear, 0, 'nothing was cleared');
  });

  test("'' (normalized '\"\"') is refused the same way", async () => {
    const node = makeNode({ instanceId: 'box-a' });
    await node.pool.applyIncoming([{ key: KEY_B, value: { lanes: 4 }, rev: BASE_NOW - 1000, origin_instance_id: 'peer' }]);
    const before = rowOf(node, KEY_B);

    const result = await node.pool.applyIncoming([{ key: KEY_B, value: '', rev: POISON_REV, origin_instance_id: 'x' }]);

    assert.deepEqual(result.refused, [{ key: KEY_B, code: 'empty_value' }]);
    assert.deepEqual(rowOf(node, KEY_B), before);
    assert.equal(node.counters.clear, 0);
  });
});

describe('an already-poisoned empty register loses to the first set value that arrives', () => {
  for (const [label, emptyJson] of [['null', 'null'], ["'' (normalized '\"\"')", '""']]) {
    test(`a poisoned ${label} register at a real rev on node A loses to a rev-0 set value on node B`, async () => {
      const nodes = new Map();
      const { forward } = makeForward(nodes);
      const A = makeNode({ instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-b' }], forward });
      const B = makeNode({ instanceId: 'box-b' });
      nodes.set(A.instanceId, A); nodes.set(B.instanceId, B);

      A.db.prepare(REGISTER_INSERT).run(KEY_A, emptyJson, emptyJson, POISON_REV, 'node-poison');
      B.store.set(KEY_A, { lane: 'set' });
      await B.pool.tickLocal();
      assert.equal(Number(rowOf(B, KEY_A).rev), 0, 'the member seed is rev 0');

      await A.pool.tickLocal(); // the poisoned row is left untouched by capture (store reads empty)
      assert.equal(rowOf(A, KEY_A).value_json, emptyJson, 'capture never rewrites a poisoned value');
      await A.pool.sweepMembers();

      assert.equal(rowOf(A, KEY_A).value_json, '{"lane":"set"}', 'A now carries the set value');
      assert.equal(Number(rowOf(A, KEY_A).rev), 0);
      assert.equal(rowOf(A, KEY_A).origin_instance_id, 'box-b');
      assert.deepEqual(A.store.get(KEY_A), { lane: 'set' });
      assert.deepEqual(B.store.get(KEY_A), { lane: 'set' });
      assert.equal(B.counters.clear, 0, 'the member was never cleared');
    });
  }
});

describe('a store that turns empty under a set register is local-only', () => {
  test('only store_json moves and the next sweep pushes nothing for that key', async () => {
    const nodes = new Map();
    const { forward, calls } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-b' }], forward });
    const B = makeNode({ instanceId: 'box-b' });
    nodes.set(H.instanceId, H); nodes.set(B.instanceId, B);

    H.store.set(KEY_A, { lane: 'hub' });
    await H.pool.tickLocal();
    await H.pool.sweepMembers();
    assert.deepEqual(B.store.get(KEY_A), { lane: 'hub' }, 'the member adopted the hub value');
    const beforeRev = Number(rowOf(H, KEY_A).rev);
    const beforeValue = rowOf(H, KEY_A).value_json;

    H.store.delete(KEY_A); // the hub's store turns empty
    calls.length = 0;
    await H.pool.tickLocal();

    const after = rowOf(H, KEY_A);
    assert.equal(after.value_json, beforeValue, 'value_json is unchanged');
    assert.equal(Number(after.rev), beforeRev, 'rev is unchanged');
    assert.equal(after.store_json, 'null', 'only store_json moved to the empty read-back');

    await H.pool.sweepMembers();
    assert.equal(putKeys(calls, 'box-b').length, 0, 'the sweep pushed nothing for the emptied key');
    assert.deepEqual(B.store.get(KEY_A), { lane: 'hub' }, 'the member was never cleared');
  });
});

describe('the REAL ctmSetting adapter over a fake settings store', () => {
  // A fake settings store shaped like the notify-prefs harness (tests/pool-config-notify-prefs.test.js:44),
  // with the deleteSetting verb the real db module now carries (db/parts/14-record-sync.js).
  function fakeSettingsDb(initial = {}) {
    const store = new Map(Object.entries(initial));
    const raw = new Database(':memory:');
    raw.exec(POOL_CONFIG_REGISTERS_DDL);
    return {
      store,
      raw,
      prepare: (sql) => raw.prepare(sql),
      exec: (sql) => raw.exec(sql),
      getSetting: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
      setSetting: (key, value) => { store.set(key, value); },
      deleteSetting: (key) => { store.delete(key); },
    };
  }

  test("a stored '' reads as null (unset), never as a value (fixed at the read)", async () => {
    const db = fakeSettingsDb({ program_lane_suggestion: '' });
    const adapters = createAdapters({ db, memdaOwnerWrite: async () => { throw new Error('memdaOwnerWrite is unused for a ctmSetting key'); } });

    assert.equal(await adapters.read({ adapter: 'ctmSetting', arg: 'program_lane_suggestion' }), null, "a '' row is unset");
    assert.equal(await adapters.read({ adapter: 'ctmUiSetting', arg: 'ui_theme_mode' }), null, 'no row is unset');
    db.store.set('program_lane_suggestion', 42);
    assert.equal(await adapters.read({ adapter: 'ctmSetting', arg: 'program_lane_suggestion' }), 42, 'a real value still reads through');
  });

  test('clear then read -> null and the row is gone (a delete, never a stored \'\')', async () => {
    const db = fakeSettingsDb({ program_lane_suggestion: '{}' });
    const adapters = createAdapters({ db, memdaOwnerWrite: async () => {} });
    await adapters.clear({ adapter: 'ctmSetting', arg: 'program_lane_suggestion' });
    assert.equal(db.store.has('program_lane_suggestion'), false, 'the row was deleted, not set to ""');
    assert.equal(await adapters.read({ adapter: 'ctmSetting', arg: 'program_lane_suggestion' }), null);
  });

  test('the boot repair deletes a pre-existing \'\' row for a pool key and leaves a non-pool key alone', async () => {
    const db = fakeSettingsDb({ program_lane_suggestion: '', not_a_pool_key: '' });
    const adapters = createAdapters({ db, memdaOwnerWrite: async () => {} });
    const result = adapters.repairEmptyRows();
    assert.equal(result.deleted, 1, 'exactly the one pool key was repaired');
    assert.equal(db.store.has('program_lane_suggestion'), false, "a pool key's '' row is deleted");
    assert.equal(db.store.get('not_a_pool_key'), '', "a non-pool key's '' row is untouched");
  });
});

// `applyIncoming` is documented "Never
// throws", and PUT /api/pool/config awaits it with no catch — so a store failure it lets escape is the
// router's generic 500 (the intermittent `no such table: pool_config_registers` the domain split
// caused). A per-register store failure must instead be a REFUSAL: `{ key, code: 'write_failed' }`,
// with the documented `{ applied, refused }` body preserved so the peer push still answers 200.
//
// Red before the fix: the throwing writer below escaped `_writeIncoming` uncaught and the whole call
// rejected. Green after: the failing key lands in `refused` and the batch still reaches its other rows.
describe('never-throws: a store failure on one register is a refused row, never a thrown batch', () => {
  // A raw better-sqlite3 handle whose register WRITES (INSERT/UPDATE on pool_config_registers) throw,
  // exactly as SQLITE_BUSY/LOCKED — or a table missing on a domain-flipped handle — would. Reads and
  // the schema DDL still work, so the batch runs up to the write before it fails.
  function throwingWriteDb() {
    const db = makeDb();
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql, ...args) => {
      if (/\b(?:INSERT|UPDATE)\s+(?:INTO\s+)?pool_config_registers\b/i.test(String(sql))) {
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return realPrepare(sql, ...args);
    };
    return db;
  }

  // A raw handle whose FULL-table register READ (the sweep's `... ORDER BY key`) throws, exactly as an
  // I/O error — or a domain-flipped handle missing the table — would. The throw is COUNTED before it is
  // raised, so a sweep can be shown to attempt that read ONCE even though every member hits it. The
  // error is bare (no code/message) so the sweep's catch records its generic `sweep_failed` label.
  function throwingReadDb(counts) {
    const db = makeDb();
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql, ...args) => {
      if (/FROM pool_config_registers\s+ORDER BY key/i.test(String(sql))) {
        counts.full += 1;
        throw new Error();
      }
      return realPrepare(sql, ...args);
    };
    return db;
  }

  function makeThrowingPool() {
    const store = new Map();
    const adapters = {
      read: async () => null,
      apply: async () => {},
      clear: async () => {},
    };
    return createPoolConfig({
      db: throwingWriteDb(),
      registry,
      adapters,
      selfInstanceId: 'box-x',
      machineRows: () => [],
      now: () => BASE_NOW,
      log: { warn() {}, info() {}, error() {} },
    });
  }

  test('a store-failing key is refused as write_failed and the batch still returns {applied, refused}', async () => {
    const pool = makeThrowingPool();
    // The same batch the integration test pushes: one KNOWN key whose write fails, one unknown key.
    const result = await pool.applyIncoming([
      { key: KEY_B, value: { lanes: 3 }, rev: BASE_NOW + 1000, origin_instance_id: 'peer' },
      { key: 'ctm.not_a_pool_key', value: 1, rev: BASE_NOW + 1000, origin_instance_id: 'peer' },
    ]);
    assert.deepEqual(result.applied, [], 'a key whose store write threw was never applied');
    assert.deepEqual(result.refused, [
      { key: KEY_B, code: 'write_failed' },
      { key: 'ctm.not_a_pool_key', code: 'unknown_key' },
    ], 'the store failure is refused per key, and the batch still reaches its other rows');
  });

  test('a full read that throws is recorded error:sweep_failed for every member, with 0 PUTs and ONE read', async () => {
    // Two reachable members, each carrying a real captured register, so the sweep gets PAST the member
    // GET and reaches the hub's own full read. That read throws: the sweep must adopt nothing and push
    // nothing (an empty view would let it push or adopt against a table it could not read), record
    // `error:sweep_failed` per member, and — with the failure cached for the sweep — read the table
    // exactly ONCE, not once per member.
    const nodes = new Map();
    const rows = [{ instanceId: 'box-r1' }, { instanceId: 'box-r2' }];
    const { forward, calls } = makeForward(nodes);
    const R1 = makeNode({ instanceId: 'box-r1' });
    const R2 = makeNode({ instanceId: 'box-r2' });
    nodes.set(R1.instanceId, R1); nodes.set(R2.instanceId, R2);
    R1.store.set(KEY_A, { lane: 'r1' });
    R2.store.set(KEY_A, { lane: 'r2' });
    await R1.pool.tickLocal();
    await R2.pool.tickLocal();
    const counts = { full: 0 };
    const warnings = [];
    const H = createPoolConfig({
      db: throwingReadDb(counts),
      registry,
      adapters: { read: async () => null, apply: async () => {}, clear: async () => {} },
      selfInstanceId: 'hub-h',
      machineRows: () => rows,
      forward,
      now: () => BASE_NOW,
      log: { warn: (message) => warnings.push(message), info() {}, error() {} },
    });

    await H.sweepMembers();

    assert.equal(counts.full, 1, 'the throwing full read is attempted ONCE for the whole two-member sweep');
    assert.equal(putsTo(calls, 'box-r1').length, 0, 'no PUT reaches box-r1 against an unreadable table');
    assert.equal(putsTo(calls, 'box-r2').length, 0, 'no PUT reaches box-r2 against an unreadable table');
    assert.ok(
      warnings.some((line) => line.includes('member box-r1 error:sweep_failed')),
      `box-r1 is recorded sweep_failed (warnings: ${JSON.stringify(warnings)})`,
    );
    assert.ok(
      warnings.some((line) => line.includes('member box-r2 error:sweep_failed')),
      `box-r2 is recorded sweep_failed (warnings: ${JSON.stringify(warnings)})`,
    );
  });
});

// A member row that stayed `unreachable` for days is no longer dialed by the 15 s pool-config sweep on
// every tick — the cadence parks it (interval grows 1:10 with its silence, capped at 5 min). The park
// is skillfully stateless: it reads the row's own `lastSeenAt` and the process-wide wake.
//
// Tier: UNIT, fake clock. The hub's members are plain objects the test mutates by reference (that is
// how the fake `machineRows` hands them back), and `makeForward` counts every dial. No port, no timer.
describe('the unreachable-member dial park in the pool-config sweep', () => {
  const DAY = 86_400_000;
  const TICK = 15_000;
  let savedAdapt;

  beforeEach(() => {
    savedAdapt = process.env.CTM_LINK_QUALITY_ADAPT;
    delete process.env.CTM_LINK_QUALITY_ADAPT;
    lq._resetForTests();
    lqWiring._resetForTests(); // also resets the process-wide wake to "none"
  });
  afterEach(() => {
    if (savedAdapt === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT;
    else process.env.CTM_LINK_QUALITY_ADAPT = savedAdapt;
    lq._resetForTests();
    lqWiring._resetForTests();
  });

  /** A hub whose member rows are handed back BY REFERENCE, so a test can flip a row's health in place. */
  function hubWithMembers(members, forward, clock) {
    return makeNode({ instanceId: 'hub-h', hub: true, members, forward, now: () => clock.value });
  }

  const deadRow = (id) => ({ instanceId: id, enabled: 1, health: 'unreachable', lastSeenAt: BASE_NOW - 4 * DAY });
  const dialsOf = (calls, id) => calls.filter((call) => call.instanceId === id && call.method === 'GET').length;

  test('over 1 h of 15 s ticks the dead row is dialed <= 15 times while the live row keeps today\'s 240', async () => {
    const realRandom = Math.random;
    Math.random = () => 0.5; // deterministic jitter centre -> the parked interval is exactly the cap
    try {
      const members = [deadRow('box-dead'), { instanceId: 'box-live', enabled: 1, health: 'reachable', lastSeenAt: BASE_NOW }];
      const { forward, calls } = makeForward(new Map()); // no nodes -> every dial fails; the dial itself is counted
      const clock = { value: BASE_NOW };
      const H = hubWithMembers(members, forward, clock);
      for (let t = 0; t < 3_600_000; t += TICK) {
        clock.value = BASE_NOW + t;
        await H.pool.sweepMembers();
      }
      const dead = dialsOf(calls, 'box-dead');
      const live = dialsOf(calls, 'box-live');
      assert.ok(dead <= 15, `the dead row was dialed ${dead} times (today: every tick = 240; <= 15 expected)`);
      assert.ok(dead >= 1, 'the dead row is still dialed, never skipped forever');
      assert.equal(live, 240, 'the live row keeps today\'s count');
      // eslint-disable-next-line no-console
      console.log(`[sweep] pool-config sweep: dead=${dead} live=${live} over 240 ticks`);
    } finally {
      Math.random = realRandom;
    }
  });

  test('a link hello (the row becomes reachable) ends the park — the next tick dials it', async () => {
    const realRandom = Math.random;
    Math.random = () => 0.5;
    try {
      const dead = deadRow('box-dead');
      const { forward, calls } = makeForward(new Map());
      const clock = { value: BASE_NOW };
      const H = hubWithMembers([dead], forward, clock);

      await H.pool.sweepMembers(); // t=0: lastAt is 0, so the first tick always dials (today's rule)
      calls.length = 0;
      clock.value = BASE_NOW + TICK;
      await H.pool.sweepMembers();
      assert.equal(calls.length, 0, 'the parked row is not dialed on the next tick');

      // `noteLinkHello` writes `health: 'reachable'` on this row (lib/machine-registry/parts/01-probe-agent.js
      // `noteLinkHello` -> recordMachineProbe). The fake registry hands the row back by reference, so
      // that write is this assignment.
      dead.health = 'reachable';
      clock.value = BASE_NOW + 2 * TICK;
      await H.pool.sweepMembers();
      assert.equal(dialsOf(calls, 'box-dead'), 1, 'the next tick dials the row again');
    } finally {
      Math.random = realRandom;
    }
  });

  test('a wake makes a parked row due exactly ONCE, then the park continues on its interval', async () => {
    const realRandom = Math.random;
    Math.random = () => 0.5;
    try {
      const { forward, calls } = makeForward(new Map());
      const clock = { value: BASE_NOW };
      const H = hubWithMembers([deadRow('box-dead')], forward, clock);

      await H.pool.sweepMembers(); // t=0 dials (lastAt 0 is always due)
      calls.length = 0;
      clock.value = BASE_NOW + TICK;
      await H.pool.sweepMembers();
      assert.equal(calls.length, 0, 'parked before the wake');

      // One wake -> EXACTLY ONE extra probe
      lqWiring.noteNetworkWake(BASE_NOW + TICK);
      calls.length = 0;
      clock.value = BASE_NOW + 2 * TICK;
      await H.pool.sweepMembers();
      assert.equal(calls.length, 1, 'the wake makes the parked row due once');
      calls.length = 0;
      clock.value = BASE_NOW + 3 * TICK;
      await H.pool.sweepMembers();
      assert.equal(calls.length, 0, 'the very next tick is parked again (the wake is consumed)');

      // 10 simulated minutes from the wake: 1 wake probe + AT MOST 2 parked probes (the 300 s cap)
      const W = BASE_NOW + 2 * TICK;
      lqWiring.noteNetworkWake(W);
      calls.length = 0;
      for (let t = 3 * TICK; t <= 2 * TICK + 600_000; t += TICK) {
        clock.value = BASE_NOW + t;
        await H.pool.sweepMembers();
      }
      assert.ok(calls.length >= 1 && calls.length <= 3, `1 wake probe + at most 2 parked probes over 10 min, got ${calls.length}`);

      // TWO wakes are two extra probes — never two 10-minute unparks
      const W2 = BASE_NOW + 2 * TICK + 600_000;
      lqWiring.noteNetworkWake(W2);
      calls.length = 0;
      clock.value = W2 + TICK;
      await H.pool.sweepMembers();
      assert.equal(calls.length, 1, 'wake 2 -> exactly one probe');
      lqWiring.noteNetworkWake(W2 + 2 * TICK);
      clock.value = W2 + 3 * TICK;
      await H.pool.sweepMembers();
      assert.equal(calls.length, 2, 'wake 3 -> exactly one more probe');
      calls.length = 0;
      clock.value = W2 + 4 * TICK;
      await H.pool.sweepMembers();
      assert.equal(calls.length, 0, 'parked again immediately after the wake probe');
    } finally {
      Math.random = realRandom;
    }
  });

  test('(production row shape): the row pool-config really gets — catalog.machineRows() -> registry.listMachines() -> _machineView — carries health/lastSeenAt and is parked', async () => {
    const registryModule = require('../lib/machine-registry');
    const catalog = require('../lib/remote-machine-catalog');
    const realRandom = Math.random;
    Math.random = () => 0.5;
    registryModule._resetMachineRegistryStateForTests();
    lq._resetForTests();
    lqWiring._resetForTests();
    try {
      const rows = new Map([
        ['box-dead', { instanceId: 'box-dead', displayName: 'box-dead', url: 'http://box-dead:3556', memdaUrl: '', enabled: 1, health: 'unreachable', healthDetail: '', lastSeenAt: BASE_NOW - 4 * DAY }],
        ['box-live', { instanceId: 'box-live', displayName: 'box-live', url: 'http://box-live:3556', memdaUrl: '', enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: BASE_NOW }],
      ]);
      const db = {
        listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
        upsertMachineRow(r) { rows.set(r.instanceId, { ...(rows.get(r.instanceId) || {}), ...r }); return 1; },
        recordMachineProbe(id, patch) { const row = rows.get(id); if (!row) return 0; rows.set(id, { ...row, health: String(patch.health || row.health), healthDetail: '', lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0 }); return 1; },
        deleteMachineRow: () => 1,
        replaceRosterMachines: () => ({ upserted: 0, deleted: 0 }),
      };
      // The REAL production path (server/init/09.js:1011 -> lib/remote-machine-catalog.js).
      const members = catalog.machineRows({ registry: registryModule, db, now: () => BASE_NOW });
      const dead = members.find((m) => m.instanceId === 'box-dead');
      assert.ok(dead, 'the catalog listed the dead row');
      assert.equal(dead.health, 'unreachable', 'the real row carries health');
      assert.equal(dead.lastSeenAt, BASE_NOW - 4 * DAY, 'the real row carries lastSeenAt');
      assert.equal(lqWiring.parkedIntervalMs(dead, BASE_NOW, TICK), 300_000, 'the real-shaped row is parked');

      const { forward, calls } = makeForward(new Map());
      const clock = { value: BASE_NOW };
      const H = hubWithMembers(members, forward, clock);
      for (let t = 0; t < 3_600_000; t += TICK) { clock.value = BASE_NOW + t; await H.pool.sweepMembers(); }
      assert.ok(dialsOf(calls, 'box-dead') <= 15, `the catalog dead row was dialed ${dialsOf(calls, 'box-dead')} times/h`);
      assert.equal(dialsOf(calls, 'box-live'), 240, 'the live row keeps today\'s count');
    } finally {
      Math.random = realRandom;
      registryModule._resetMachineRegistryStateForTests();
    }
  });
});

// ── A row captured by
//    an older build (a per-session draft, a node-local record) is never served, adopted or pushed ────

describe('serve and sweep carry only servable rows', () => {
  // A member register exactly as _toRegister shapes it, so the raw GET text is a real snapshot body.
  const memberRegister = (key, value, rev, origin) => ({
    key, value, rev, origin_instance_id: origin, override: 0, override_value: null,
    status: 'served', status_code: '', status_detail: '', updated_at: '',
  });

  test('snapshot() drops non-servable rows from the hub\'s own registers AND from every member view', async () => {
    const calls = [];
    const forward = async ({ machine, method, body }) => {
      calls.push({ instanceId: machine && machine.instanceId, method, body });
      if (method === 'GET') {
        return {
          ok: true, status: 200, contentType: 'application/json',
          text: JSON.stringify({
            instanceId: 'box-m', isHub: false,
            registers: [
              memberRegister('ctm.queue_draft_frommember', { items: [2] }, 99, 'box-m'),
              memberRegister(KEY_B, { lanes: 3 }, 99, 'box-m'),
            ],
          }),
        };
      }
      return { ok: true, status: 200, contentType: 'application/json', text: '{"applied":[],"refused":[]}' };
    };
    const H = makeNode({ instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-m' }], forward });
    const ins = H.db.prepare(REGISTER_INSERT);
    // The crowded-panel shape: per-session drafts plus the flip markers.
    for (let i = 0; i < 320; i += 1) ins.run(`ctm.queue_draft_${i}`, JSON.stringify({ items: [i] }), '{}', 7, 'box-old');
    ins.run('ctm.memda_draft_stale', JSON.stringify('draft'), '{}', 7, 'box-old');
    ins.run('ctm.setting.usage_limit.owner_question.ep1', JSON.stringify({ episode: 'ep1' }), '{}', 7, 'box-old');
    ins.run('ctm.domain_routing_flip:core', JSON.stringify('done'), '{}', 7, 'box-old');
    ins.run('ctm.domain_routing_flip:telemetry', JSON.stringify('done'), '{}', 7, 'box-old');
    ins.run(KEY_A, JSON.stringify({ lane: 'hub' }), '{}', 7, 'hub-h');

    assert.deepEqual(H.pool.snapshot().registers.map((r) => r.key), [KEY_A], 'only the servable row is served');

    await H.pool.sweepMembers();
    const view = H.pool.snapshot().members.find((m) => m.instanceId === 'box-m');
    assert.ok(view, 'the member view exists');
    assert.deepEqual(view.registers.map((r) => r.key), [KEY_B], 'the member\'s stale draft is filtered out of its view');
  });

  test('a member sweep neither adopts a non-servable key nor pushes one', async () => {
    const calls = [];
    const forward = async ({ machine, method, body }) => {
      calls.push({ instanceId: machine && machine.instanceId, method, body });
      if (method === 'GET') {
        return {
          ok: true, status: 200, contentType: 'application/json',
          text: JSON.stringify({
            instanceId: 'box-m', isHub: false,
            registers: [
              memberRegister('ctm.queue_draft_frommember', { items: [2] }, 999_999, 'box-m'),
              memberRegister('ctm.ui_live_status_prompt_dismissed', { dismissed: true }, 999_999, 'box-m'),
            ],
          }),
        };
      }
      return { ok: true, status: 200, contentType: 'application/json', text: '{"applied":[],"refused":[]}' };
    };
    // A discovery-enabled hub: the adopt branch resolves a peer's DISCOVERED pool key through
    // _entryByKey -> travellingEntry, so the servable half of the contrast can actually land.
    const db = makeDb();
    const store = new Map();
    const adapters = {
      read: async (entry) => (store.has(entry.key) ? store.get(entry.key) : null),
      apply: async (entry, value) => { store.set(entry.key, value); },
      clear: async (entry) => { store.set(entry.key, null); },
      listCtmSettings: async () => [],
    };
    const pool = createPoolConfig({
      db,
      registry,
      adapters,
      selfInstanceId: 'hub-h',
      machineRows: () => [{ instanceId: 'box-m' }],
      forward,
      now: () => BASE_NOW,
    });
    const H = { instanceId: 'hub-h', db, store, pool };
    const ins = H.db.prepare(REGISTER_INSERT);
    ins.run('ctm.memda_draft_stale', JSON.stringify('draft'), '{}', 7, 'hub-h');
    ins.run(KEY_A, JSON.stringify({ lane: 'hub' }), '{}', 7, 'hub-h');

    await H.pool.sweepMembers();

    // Adopt: the member's SERVABLE key lands; its non-servable draft does not.
    assert.equal(rowOf(H, 'ctm.queue_draft_frommember'), null, 'a non-servable member row is never adopted');
    assert.ok(rowOf(H, 'ctm.ui_live_status_prompt_dismissed'), 'the member\'s servable row is adopted');
    // Push: the hub's non-servable row is never in the PUT body; the servable one is.
    const pushed = putKeys(calls, 'box-m');
    assert.ok(!pushed.includes('ctm.memda_draft_stale'), `the non-servable hub row must not be pushed, got: ${JSON.stringify(pushed)}`);
    assert.ok(pushed.includes(KEY_A), `the servable hub row is pushed, got: ${JSON.stringify(pushed)}`);
  });
});

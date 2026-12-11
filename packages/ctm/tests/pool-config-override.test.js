'use strict';

// @test-inputs: ../lib/pool-config.js ../lib/pool-config-registry.js ../lib/migrations/v79-pool-config-registers.js

// The per-machine OVERRIDE — a value the OWNER sets on ONE machine, applied to that machine's store, never
// travelling to any other machine, and winning over the pool value on that machine.
//
// Tier: UNIT. In-process nodes with INJECTED deps only — a raw in-memory better-sqlite3 handle, the
// REAL registry, fake in-memory-store adapters and a fake `forward` that dispatches GET/PUT straight
// to the target node's `snapshot()`/`applyIncoming`. No server, no port, no real timer, no file on
// disk, and the harness is copied from tests/pool-config-replication.test.js (never imported
// from it). Machine names are neutral placeholders (hub-h / box-a / box-b) — never a real box.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');

const BASE_NOW = 1_700_000_000_000;
const KEY = 'memda.model_default.chat';
const OTHER_KEY = 'ctm.staffing_defaults';
const X = { routeMode: 'pinned', identityId: null, modelRegistryId: 'ollama-local:model-x' };
const Y = { routeMode: 'pinned', identityId: null, modelRegistryId: 'ollama-local:model-y' };

function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

function rowOf(node, key) {
  return node.db.prepare('SELECT * FROM pool_config_registers WHERE key = ?').get(key) || null;
}

// One in-process node: its own core db, its own in-memory store, its own pool. `state.failure` is an
// error thrown by `apply` (a controllable refusal), and `applyCalls` records every value the store's
// validating writer was handed, so a test can prove an override value never reached the store.
function makeNode({ instanceId, hub = false, machineRows = [], forward, now = () => BASE_NOW } = {}) {
  const db = makeDb();
  const store = new Map();
  const state = { failure: null };
  const applyCalls = [];
  const adapters = {
    read: async (entry) => (store.has(entry.key) ? store.get(entry.key) : null),
    apply: async (entry, value) => {
      if (state.failure) throw state.failure;
      applyCalls.push(value);
      store.set(entry.key, value);
    },
    clear: async (entry) => { store.set(entry.key, null); },
  };
  const pool = createPoolConfig({
    db,
    registry,
    adapters,
    selfInstanceId: instanceId,
    machineRows: () => (hub ? machineRows : []),
    forward,
    now,
    log: { warn() {}, info() {}, error() {} },
  });
  return { instanceId, db, store, state, applyCalls, pool };
}

// A fake forwardMachineHttp: dispatches GET/PUT to the target node's snapshot()/applyIncoming and
// records EVERY call (method/instance/body) so a test can spy on what a PUT body carried.
function makeForward(nodesByInstance) {
  const calls = [];
  const forward = async ({ machine, method, body }) => {
    calls.push({ instanceId: machine && machine.instanceId, method, body });
    const node = nodesByInstance.get(machine && machine.instanceId);
    if (!node) return { ok: false, code: 'machine_unreachable', error: 'no such node' };
    if (method === 'GET') return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(node.pool.snapshot()) };
    if (method === 'PUT') {
      const registers = JSON.parse(body || '{}').registers || [];
      const result = await node.pool.applyIncoming(registers);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(result) };
    }
    return { ok: false, code: 'bad_method', error: method };
  };
  return { forward, calls };
}

function puts(calls) {
  return calls.filter((call) => call.method === 'PUT');
}

describe('setOverride applies locally and wins; a later pool value is tracked but refused for serving', () => {
  test('the store takes X, the register reads override, a newer hub value is refused and only updates the pool columns', async () => {
    const nodes = new Map();
    const rows = [{ instanceId: 'box-m' }];
    const { forward, calls } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, machineRows: rows, forward });
    const M = makeNode({ instanceId: 'box-m' });
    nodes.set(H.instanceId, H); nodes.set(M.instanceId, M);

    // The member sets its own override: the store's validating writer runs with X, and the register
    // reads `override` with the override value recorded.
    const set = await M.pool.setOverride(KEY, X);
    assert.deepEqual(M.applyCalls, [X], 'adapters.apply was called with the override value');
    assert.deepEqual(M.store.get(KEY), X, 'the member store holds the override');
    assert.equal(set.override, 1, 'the register is marked as an override');
    assert.deepEqual(set.override_value, X, 'the register carries the override value');
    assert.equal(set.status, 'override');
    assert.equal(set.status_code, '');
    assert.equal(set.status_detail, '');
    assert.equal(set.value, null, 'no pool value is known yet on this machine');

    // ...and the stem's own capture never turns a store edit into a pool edit while overridden.
    await M.pool.tickLocal();
    assert.equal(Number(rowOf(M, KEY).rev), 0, 'the override row is never captured over');

    // A later hub push of a NEWER pool value Y for that key: refused for serving, pool columns updated.
    const POOL_REV = BASE_NOW + 5000;
    const push = await M.pool.applyIncoming([{ key: KEY, value: Y, rev: POOL_REV, origin_instance_id: 'hub-h' }]);
    assert.deepEqual(push.refused, [{ key: KEY, code: 'override_active' }], 'the adopt is refused for serving');
    assert.deepEqual(push.applied, []);
    assert.deepEqual(M.store.get(KEY), X, 'the store still holds the override — the writer was never handed Y');
    assert.deepEqual(M.applyCalls, [X], 'adapters.apply was never called with Y');
    const tracked = rowOf(M, KEY);
    assert.deepEqual(JSON.parse(tracked.value_json), Y, 'the pool value now tracks the hub');
    assert.equal(Number(tracked.rev), POOL_REV, 'the pool rev tracks the hub');
    assert.equal(tracked.origin_instance_id, 'hub-h');
    assert.equal(Number(tracked.override), 1, 'the override survives the adopt');
    assert.equal(tracked.status, 'override', 'the adopt never rewrites the status');
    assert.deepEqual(JSON.parse(tracked.store_json), X, 'the store read-back is untouched');

    // After a hub sweep, the hub's in-memory member view carries the member's override value.
    await H.pool.sweepMembers();
    const view = H.pool.snapshot().members.find((candidate) => candidate.instanceId === 'box-m');
    const viewReg = view.registers.find((candidate) => candidate.key === KEY);
    assert.ok(viewReg, 'the hub read the member register');
    assert.equal(viewReg.override, 1);
    assert.deepEqual(viewReg.override_value, X, 'the hub sees the member override value');
    void calls;
  });
});

describe('clearOverride re-applies the CURRENT pool value on the same call', () => {
  test('the store stops diverging immediately; the register is served with no override', async () => {
    const node = makeNode({ instanceId: 'box-m' });
    await node.pool.setOverride(KEY, X);
    const POOL_REV = BASE_NOW + 5000;
    await node.pool.applyIncoming([{ key: KEY, value: Y, rev: POOL_REV, origin_instance_id: 'hub-h' }]);
    assert.deepEqual(node.store.get(KEY), X, 'overridden store still holds X');

    const cleared = await node.pool.clearOverride(KEY);
    assert.deepEqual(node.store.get(KEY), Y, 'the current pool value Y is applied in the same call');
    assert.equal(cleared.override, 0);
    assert.equal(cleared.override_value, null, 'the override is cleared');
    assert.equal(cleared.status, 'served', 'the row is now a served pool value');
    assert.equal(cleared.value && cleared.value.modelRegistryId, 'ollama-local:model-y');
    const row = rowOf(node, KEY);
    assert.equal(row.override_json, null);
    assert.equal(Number(row.override), 0);
  });

  test('clearOverride is idempotent: a non-override row is returned untouched', async () => {
    const node = makeNode({ instanceId: 'box-m' });
    await node.pool.applyIncoming([{ key: OTHER_KEY, value: { lanes: 3 }, rev: BASE_NOW + 1, origin_instance_id: 'hub-h' }]);
    const before = rowOf(node, OTHER_KEY);
    const returned = await node.pool.clearOverride(OTHER_KEY);
    const after = rowOf(node, OTHER_KEY);
    assert.equal(after.value_json, before.value_json);
    assert.equal(Number(after.rev), Number(before.rev));
    assert.equal(returned.override, 0);
    assert.deepEqual(returned.value, { lanes: 3 });
  });
});

describe('a HUB override still lets the key track the pool, and never leaks onto the wire', () => {
  test('the hub adopts a member edit into its pool columns, keeps its override store, and pushes only the pool value', async () => {
    const nodes = new Map();
    const rows = [{ instanceId: 'box-a' }, { instanceId: 'box-b' }];
    const { forward, calls } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, machineRows: rows, forward });
    const A = makeNode({ instanceId: 'box-a' });
    const B = makeNode({ instanceId: 'box-b' });
    nodes.set(H.instanceId, H); nodes.set(A.instanceId, A); nodes.set(B.instanceId, B);

    // A POOL value v1 first travels hub -> A, so A's later edit is a genuine hlc.next() above it (
    // a member's FIRST capture is only a rev-0 seed, which by design loses to any real rev).
    const HUB_POOL_V1 = { routeMode: 'pinned', identityId: null, modelRegistryId: 'ollama-local:hub-pool-v1' };
    H.store.set(KEY, HUB_POOL_V1);
    await H.pool.tickLocal();
    const hubRev = Number(rowOf(H, KEY).rev);
    await H.pool.sweepMembers();
    assert.deepEqual(A.store.get(KEY), HUB_POOL_V1, 'A adopted the hub pool value');

    // The HUB sets its own override for K on top of that tracked pool value.
    const HUB_OVERRIDE = { routeMode: 'pinned', identityId: null, modelRegistryId: 'ollama-local:hub-override' };
    await H.pool.setOverride(KEY, HUB_OVERRIDE);
    assert.deepEqual(H.store.get(KEY), HUB_OVERRIDE);
    assert.equal(Number(rowOf(H, KEY).rev), hubRev, 'the override did not touch the pool rev');

    // A NEWER pool edit for K is captured on member A.
    const A_VALUE = { routeMode: 'pinned', identityId: null, modelRegistryId: 'ollama-local:from-a' };
    A.store.set(KEY, A_VALUE);
    await A.pool.tickLocal();
    const aRev = Number(rowOf(A, KEY).rev);
    assert.ok(aRev > hubRev, 'A captured its edit with a genuinely newer rev');

    // Sweep twice: the hub must adopt A's pool value WITHOUT losing its own override, and B gets A's value.
    await H.pool.sweepMembers();
    await H.pool.sweepMembers();

    const hubRow = rowOf(H, KEY);
    assert.deepEqual(JSON.parse(hubRow.value_json), A_VALUE, "the hub's register now carries A's pool value");
    assert.equal(Number(hubRow.rev), aRev, "the hub's register carries A's rev");
    assert.equal(hubRow.origin_instance_id, 'box-a');
    assert.equal(Number(hubRow.override), 1, 'the hub override survives');
    assert.deepEqual(H.store.get(KEY), HUB_OVERRIDE, 'the hub store still holds the override — the role is not flipped');
    assert.deepEqual(B.store.get(KEY), A_VALUE, 'member B received the pool value');

    // No PUT body ever carries override/status material, nor the hub's override value.
    const forbidden = ['override', 'override_value', 'override_json', 'status', 'status_code', 'status_detail'];
    const bodies = puts(calls);
    assert.ok(bodies.length > 0, 'the sweep did push at least once');
    for (const call of bodies) {
      for (const field of forbidden) {
        assert.ok(!call.body.includes(`"${field}"`), `a PUT body must not carry ${field}: ${call.body}`);
      }
      assert.ok(!call.body.includes('hub-override'), "a PUT body must not carry the hub's override value");
    }
  });
});

describe('setOverride failures never change the register', () => {
  test('a 4xx refusal is override_refused with the writer code; the row is unchanged', async () => {
    const node = makeNode({ instanceId: 'box-m' });
    // A prior real register so "unchanged" has something to compare against.
    await node.pool.applyIncoming([{ key: KEY, value: Y, rev: BASE_NOW + 1, origin_instance_id: 'hub-h' }]);
    const before = rowOf(node, KEY);

    node.state.failure = Object.assign(new Error('model_not_servable'), {
      status: 400,
      upstream: { code: 'model_not_servable' },
    });
    await assert.rejects(
      () => node.pool.setOverride(KEY, X),
      (error) => {
        assert.equal(error.code, 'override_refused');
        assert.equal(error.status, 422);
        assert.equal(error.upstreamCode, 'model_not_servable');
        return true;
      },
    );
    const after = rowOf(node, KEY);
    assert.deepEqual(after, before, 'a refused override leaves the register byte-identical');
    assert.equal(Number(after.override), 0, 'no override was created');
  });

  test('a 5xx / no-status failure is override_apply_failed', async () => {
    const node = makeNode({ instanceId: 'box-m' });
    node.state.failure = Object.assign(new Error('upstream restarting'), { status: 503 });
    await assert.rejects(
      () => node.pool.setOverride(KEY, X),
      (error) => {
        assert.equal(error.code, 'override_apply_failed');
        assert.equal(error.status, 503);
        return true;
      },
    );
    assert.equal(rowOf(node, KEY), null, 'no row was created');
  });
});

describe('an unknown key throws unknown_key from both calls', () => {
  test('setOverride and clearOverride reject a key not in the registry', async () => {
    const node = makeNode({ instanceId: 'box-m' });
    await assert.rejects(() => node.pool.setOverride('memda.not_a_key', X), (error) => error.code === 'unknown_key');
    await assert.rejects(() => node.pool.clearOverride('memda.not_a_key'), (error) => error.code === 'unknown_key');
  });
});

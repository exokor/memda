'use strict';

// @test-inputs: ../lib/pool-config.js ../lib/pool-config-registry.js ../lib/migrations/v79-pool-config-registers.js

// The per-machine SERVABILITY status — an adopted value runs the store's own validating writer, and the
// register records what happened to it: `served`, `unservable` (+ the store cleared and the refusing
// writer's own code), or `pending` (+ a retry next tick).
//
// Tier: UNIT. Injected deps only — a raw in-memory better-sqlite3 handle, the REAL registry, adapters
// over an in-memory store with a controllable failure, and a frozen clock. No server, no port, no real
// timer, no file on disk. Machine names are neutral placeholders.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');

const BASE_NOW = 1_700_000_000_000;
const CHAT_KEY = 'memda.model_default.chat';
const OTHER_KEY = 'ctm.staffing_defaults';
const CHAT_MEMBER_VALUE = { routeMode: 'pinned', identityId: null, modelRegistryId: 'ollama-local:gemma4:e4b' };
const CHAT_HUB_VALUE = { routeMode: 'pinned', identityId: null, modelRegistryId: 'ollama-local:gemma4:27b' };

function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

function rowOf(node, key) {
  return node.db.prepare('SELECT * FROM pool_config_registers WHERE key = ?').get(key) || null;
}

// One node with a controllable store: `failure` is an error object thrown by apply (set it to model a
// refusal, clear it to model recovery), and the counters expose how many times each verb ran.
function makeNode({ instanceId, hub = false, machineRows = [], forward, now = () => BASE_NOW } = {}) {
  const db = makeDb();
  const store = new Map();
  const counters = { read: 0, apply: 0, clear: 0 };
  const state = { failure: null };
  const adapters = {
    read: async (entry) => {
      counters.read += 1;
      return store.has(entry.key) ? store.get(entry.key) : null;
    },
    apply: async (entry, value) => {
      counters.apply += 1;
      if (state.failure) throw state.failure;
      store.set(entry.key, value);
    },
    clear: async (entry) => {
      counters.clear += 1;
      store.set(entry.key, null);
    },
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
  return { instanceId, db, store, counters, state, pool };
}

// A fake forwardMachineHttp dispatching GET/PUT to the target node's snapshot()/applyIncoming.
function makeForward(nodesByInstance) {
  return async ({ machine, method, body }) => {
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
}

describe('a 4xx refusal is `unservable`, the store is cleared once, and a null read is not an edit', () => {
  test('the refusing writer owns the status_code; the cleared store captures nothing next tick', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    node.state.failure = Object.assign(new Error('pin_not_servable: that pin is not servable here'), {
      status: 400,
      upstream: { code: 'pin_not_servable' },
    });

    const result = await node.pool.applyIncoming([
      { key: CHAT_KEY, value: CHAT_HUB_VALUE, rev: BASE_NOW + 10, origin_instance_id: 'peer' },
    ]);
    assert.deepEqual(result.applied, [CHAT_KEY], 'the register was accepted (a refusal is servability, not a validation refusal)');
    assert.deepEqual(result.refused, []);

    const refused = rowOf(node, CHAT_KEY);
    assert.equal(refused.status, 'unservable');
    assert.equal(refused.status_code, 'pin_not_servable', 'the refusing WRITER owns the code');
    assert.equal(refused.status_detail, 'pin_not_servable: that pin is not servable here');
    assert.equal(node.counters.clear, 1, 'the store was cleared exactly once');
    assert.equal(refused.store_json, 'null', 'the cleared store is the baseline');
    assert.equal(node.store.get(CHAT_KEY), null, 'the role reads as unset');

    // The next tick reads the cleared store: null === store_json 'null' -> not an edit, nothing written.
    await node.pool.tickLocal();
    const after = rowOf(node, CHAT_KEY);
    assert.equal(Number(after.rev), Number(refused.rev), 'a cleared store is never captured as a local edit');
    assert.equal(after.status, 'unservable', 'the servability verdict survives the tick');
    assert.equal(node.counters.clear, 1, 'still exactly one clear');
  });
});

describe('a 5xx / no-answer failure is `pending`, never cleared, and retried next tick', () => {
  test('pending -> retried -> served', async () => {
    const node = makeNode({ instanceId: 'box-b' });
    node.state.failure = Object.assign(new Error('upstream is restarting'), { status: 503 });

    await node.pool.applyIncoming([{ key: OTHER_KEY, value: { lanes: 4 }, rev: BASE_NOW + 10, origin_instance_id: 'peer' }]);
    const pending = rowOf(node, OTHER_KEY);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.status_code, 'apply_retry');
    assert.equal(node.counters.clear, 0, 'a transient failure never clears the store');
    assert.equal(node.counters.apply, 1);

    // The store recovers: the very next tick retries the apply and records `served`.
    node.state.failure = null;
    await node.pool.tickLocal();
    const served = rowOf(node, OTHER_KEY);
    assert.equal(served.status, 'served');
    assert.equal(served.status_code, '');
    assert.equal(served.status_detail, '');
    assert.equal(node.counters.apply, 2, 'the retry ran the writer a second time');
    assert.deepEqual(node.store.get(OTHER_KEY), { lanes: 4 }, 'the value reached the store on the retry');
  });
});

describe('seeding — a first adopt that replaces a different value records `seeded: replaced`', () => {
  test('the member store takes the hub value, override stays 0, status_detail names the old value', async () => {
    const nodes = new Map();
    const rows = [{ instanceId: 'box-m' }];
    const forward = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub-h', hub: true, machineRows: rows, forward });
    const M = makeNode({ instanceId: 'box-m' });
    nodes.set(H.instanceId, H); nodes.set(M.instanceId, M);

    M.store.set(CHAT_KEY, CHAT_MEMBER_VALUE); // the member already holds a different chat value
    await M.pool.tickLocal();
    assert.equal(Number(rowOf(M, CHAT_KEY).rev), 0, 'the member seed loses to any real rev');

    H.store.set(CHAT_KEY, CHAT_HUB_VALUE);
    await H.pool.tickLocal();
    await H.pool.sweepMembers();

    assert.deepEqual(M.store.get(CHAT_KEY), CHAT_HUB_VALUE, 'the member store now holds the hub value');
    const seeded = rowOf(M, CHAT_KEY);
    assert.equal(Number(seeded.override), 0, 'seeding is never an override');
    assert.equal(seeded.status, 'served');
    assert.ok(seeded.status_detail.startsWith('seeded: replaced'), `status_detail was ${seeded.status_detail}`);
    assert.ok(seeded.status_detail.includes('ollama-local:gemma4:e4b'), 'the replaced value is named');

    // A key this machine held no non-null value for is a plain adopt, not a seeding: no detail.
    const plain = rowOf(M, OTHER_KEY);
    assert.equal(plain.status, 'served');
    assert.equal(plain.status_detail, '', 'a first adopt over an unset store is not a seeding');
    assert.equal(Number(plain.override), 0);
  });
});

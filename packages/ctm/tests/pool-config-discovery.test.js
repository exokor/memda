'use strict';

// @test-inputs: ../lib/pool-config.js ../lib/pool-config-adapters.js ../lib/pool-config-registry.js ../lib/migrations/v79-pool-config-registers.js ../../shared/config-scope.js

// SHARED BY DEFAULT — key discovery. The static v1 registry (23 rows; the per-machine
// permission-decline register joined as the 22nd and the harness backend-selections register as the 23rd) is joined by a DYNAMIC
// travel set built each tick from the two stores' own key listings (`adapters.listCtmSettings()` and
// `adapters.memdaKv.list()`), so a pool-scoped key an owner sets on any machine travels without a
// hand-written registry line. This file covers:
//
//   travelSet() lists exactly the pool-scoped discovered keys — a machine fact, a
//          credential, a class-(b) admin key and a per-session family key are NEVER in it.
//   the discovered rows are capped at MAX_DISCOVERED_KEYS, with `capped:true` past it, and the
//          capture loop logs `pool_config_discovery_cap` at most once per process.
//   a discovered CTM key captured on A reaches B — B accepts a key it never listed locally.
//   a discovered Memda kv key travels the same way.
//   a discovered value over 16 KiB is recorded `unservable`/`value_too_large`, never carried.
//   The v1 rows are unchanged by discovery (poolKeys() still 23, in order).
//
// Tier: UNIT. In-process nodes with INJECTED deps only: a raw in-memory better-sqlite3 handle, the REAL
// registry, fake in-memory-store adapters (with the discovery face) and a fake `forward` dispatching
// GET/PUT to the target node's snapshot()/applyIncoming. No server, no port, no timer, no file.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');

const BASE_NOW = 1_700_000_000_000;
const KEY_A = 'ctm.program_lane_suggestion'; // a v1 static row
const ROW_SELECT = 'SELECT key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail FROM pool_config_registers';
const SILENT_LOG = { warn() {}, info() {}, error() {} };

function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

function rowOf(node, key) {
  return node.db.prepare(`${ROW_SELECT} WHERE key = ?`).get(key) || null;
}

// One in-process DISCOVERY node: like the replication harness's makeNode, but the adapters carry the
// v2 discovery face (`listCtmSettings` + `memdaKv.list`) — its presence is what marks the instance a
// v2 discovery instance. `discover` is what the two listings answer; `throwOn` makes one of them throw
// so the failure-streak path is exercisable.
function makeDiscoveryNode({
  instanceId, hub = false, members = [], discover = {}, store: seedStore = null,
  throwOn = null, now = () => BASE_NOW, forward, participant = true, log = SILENT_LOG,
} = {}) {
  const db = makeDb();
  const store = new Map(seedStore ? Object.entries(seedStore) : []);
  const counters = { read: 0, apply: 0, clear: 0 };
  const adapters = {
    read: async (entry) => {
      counters.read += 1;
      if (!store.has(entry.key)) return null;
      const value = store.get(entry.key);
      return value === undefined ? null : value;
    },
    apply: async (entry, value) => { counters.apply += 1; store.set(entry.key, value); },
    clear: async (entry) => { counters.clear += 1; store.set(entry.key, null); },
    listCtmSettings: async () => {
      if (throwOn === 'ctm') throw new Error('settings store unavailable');
      return discover.ctmSettings || [];
    },
    memdaKv: {
      list: async () => {
        if (throwOn === 'memdaKv') throw new Error('kv store unavailable');
        return discover.memdaKv || [];
      },
    },
  };
  const pool = createPoolConfig({
    db, registry, adapters, selfInstanceId: instanceId,
    machineRows: () => (hub ? members : []), forward, now, participant, log,
  });
  return { instanceId, db, store, counters, pool };
}

function makeForward(nodesByInstance) {
  const calls = [];
  const forward = async ({ machine, pathname, method, body }) => {
    calls.push({ instanceId: machine && machine.instanceId, pathname, method, body });
    const node = nodesByInstance.get(machine && machine.instanceId);
    if (!node) return { ok: false, code: 'machine_unreachable', error: 'no such node' };
    if (method === 'GET') return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(node.pool.snapshot()) };
    if (method === 'PUT') {
      const registers = JSON.parse(body || '{}').registers || [];
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(await node.pool.applyIncoming(registers)) };
    }
    return { ok: false, code: 'bad_method', error: method };
  };
  return { forward, calls };
}

// ── What the travel set contains ────────────────────────────────────────────────────

describe('travelSet() lists the v1 rows plus exactly the discovered POOL keys', () => {
  test('a discovered CTM setting and ui_* key, and a discovered kv key, join as `discovered` rows', () => {
    const { rows, capped } = registry.travelSet({
      discovered: {
        ctmSettings: ['default_context_type', 'ui_new_thing'],
        memdaKv: ['model_routing_policy_mode'],
      },
    });
    assert.equal(capped, false);
    const byKey = new Map(rows.map((r) => [r.key, r]));
    assert.deepEqual(byKey.get('ctm.default_context_type'), {
      key: 'ctm.default_context_type', scope: 'pool', adapter: 'ctmSetting', arg: 'default_context_type', policyRef: 'discovered',
    });
    // a raw `ui_*` key is the ctm.ui family: ctmUiSetting adapter, raw arg kept
    assert.deepEqual(byKey.get('ctm.ui_new_thing'), {
      key: 'ctm.ui_new_thing', scope: 'pool', adapter: 'ctmUiSetting', arg: 'ui_new_thing', policyRef: 'discovered',
    });
    assert.deepEqual(byKey.get('memda.kv.model_routing_policy_mode'), {
      key: 'memda.kv.model_routing_policy_mode', scope: 'pool', adapter: 'memdaKv', arg: 'model_routing_policy_mode', policyRef: 'discovered',
    });
  });

  test('the v1 rows are unchanged: poolKeys() is still the same 23, and travelSet() keeps them first', () => {
    assert.equal(registry.poolKeys().length, 23, 'the static registry is untouched by v2 discovery');
    assert.ok(registry.poolKeys().every((row) => /:\d+$/.test(row.policyRef)), 'every v1 row keeps a file:line policyRef');
    const { rows } = registry.travelSet({ discovered: { ctmSettings: ['default_context_type'], memdaKv: [] } });
    assert.deepEqual(rows.slice(0, 23), registry.poolKeys(), 'the v1 rows are byte-identical and come first');
    assert.equal(rows.length, 24, 'exactly one discovered row joined');
  });

  test('a machine fact, a credential, a class-(b) admin key and a family key are never in the travel set', () => {
    const { rows } = registry.travelSet({
      discovered: {
        ctmSettings: [
          'backup_dir',                 // machine (paths, declared)
          'prompt_harvest_incremental_cursor', // machine (cursor)
          'auto_approval_verifier_command',    // class (b) admin key — always machine
          'some_api_key',               // credential word
          'approval_auto_paused:xyz',   // per-session FAMILY
          'default_context_type',       // the ONE pool key in this batch
        ],
        memdaKv: [
          'installed_version',          // machine (install fact, declared)
          'model_facts_sync:cursor',    // machine FAMILY
          'openai_api_key',             // credential
          'model_routing_policy_mode',  // pool
        ],
      },
    });
    const keys = rows.map((r) => r.key);
    assert.ok(keys.includes('ctm.default_context_type'));
    assert.ok(keys.includes('memda.kv.model_routing_policy_mode'));
    for (const excluded of [
      'ctm.backup_dir', 'ctm.prompt_harvest_incremental_cursor', 'ctm.auto_approval_verifier_command',
      'ctm.some_api_key', 'ctm.approval_auto_paused:xyz',
      'memda.kv.installed_version', 'memda.kv.model_facts_sync:cursor', 'memda.kv.openai_api_key',
    ]) {
      assert.ok(!keys.includes(excluded), `${excluded} must never travel`);
    }
    assert.equal(rows.length, 25, 'only the two pool keys joined the 23 v1 rows');
  });

  test('ui_active_session (a declared machine ui_* key) is never in the travel set', () => {
    const { rows } = registry.travelSet({ discovered: { ctmSettings: ['ui_active_session'], memdaKv: [] } });
    assert.ok(!rows.some((r) => r.key === 'ctm.ui_active_session'), 'ui_active_session is machine');
    assert.equal(registry.travellingEntry('ctm.ui_active_session'), null, 'and resolves to no entry');
  });

  test('isTravellingKey / isPoolSettingKey answer for the last travel set', () => {
    registry.travelSet({ discovered: { ctmSettings: ['default_context_type'], memdaKv: ['model_routing_policy_mode'] } });
    assert.equal(registry.isTravellingKey('ctm.default_context_type'), true);
    assert.equal(registry.isTravellingKey('memda.kv.model_routing_policy_mode'), true);
    assert.equal(registry.isTravellingKey('ctm.backup_dir'), false);
    assert.equal(registry.isPoolSettingKey('default_context_type'), true, 'a discovered ctmSetting key is fenced out of the generic sync');
    assert.equal(registry.isPoolSettingKey('backup_dir'), false);
  });
});

describe('the discovered rows are capped at MAX_DISCOVERED_KEYS', () => {
  test('200 discovered keys are kept, the 201st flips capped:true and is skipped', () => {
    assert.equal(registry.MAX_DISCOVERED_KEYS, 200);
    const keys = [];
    for (let i = 0; i < 201; i += 1) keys.push(`zz_discovered_${i}`);
    const { rows, capped } = registry.travelSet({ discovered: { ctmSettings: keys, memdaKv: [] } });
    assert.equal(capped, true);
    assert.equal(rows.length, 23 + 200, 'exactly the cap of discovered rows joined');
    assert.ok(!rows.some((r) => r.key === 'ctm.zz_discovered_200'), 'the 201st key is skipped');
  });

  test('at exactly 200 discovered keys capped is false', () => {
    const keys = [];
    for (let i = 0; i < 200; i += 1) keys.push(`zz_under_${i}`);
    const { rows, capped } = registry.travelSet({ discovered: { ctmSettings: keys, memdaKv: [] } });
    assert.equal(capped, false);
    assert.equal(rows.length, 23 + 200);
  });
});

// ── A discovered key travels A -> B ──────────────────────────────────────────────────

describe('a discovered CTM key captured on A is accepted by B (shared by default)', () => {
  test('B, which never listed the key, adopts A\'s capture through the hub sweep', async () => {
    const nodes = new Map();
    const { forward, calls } = makeForward(nodes);
    // A is the hub and lists `default_context_type`; B lists nothing (it will still accept the push).
    const A = makeDiscoveryNode({
      instanceId: 'box-a', hub: true, members: [{ instanceId: 'box-b' }], forward,
      discover: { ctmSettings: ['default_context_type'], memdaKv: [] },
      store: { 'ctm.default_context_type': 'editor' },
    });
    const B = makeDiscoveryNode({ instanceId: 'box-b', discover: { ctmSettings: [], memdaKv: [] } });
    nodes.set(A.instanceId, A); nodes.set(B.instanceId, B);

    await A.pool.tickLocal();
    const aRow = rowOf(A, 'ctm.default_context_type');
    assert.ok(aRow, 'A captured the discovered key');
    assert.equal(Number(aRow.rev), 0, 'a first capture is a rev-0 seed');
    assert.equal(aRow.origin_instance_id, 'box-a');

    await A.pool.sweepMembers();

    assert.equal(B.store.get('ctm.default_context_type'), 'editor', 'B adopted the value it never listed');
    assert.equal(rowOf(B, 'ctm.default_context_type').origin_instance_id, 'box-a');
    assert.ok(calls.some((c) => c.method === 'PUT' && c.instanceId === 'box-b'), 'A pushed to B');
  });
});

describe('a discovered Memda kv key travels through the (fake) memdaKv adapter', () => {
  test('the kv key the hub lists reaches its member', async () => {
    const nodes = new Map();
    const { forward } = makeForward(nodes);
    const A = makeDiscoveryNode({
      instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-b' }], forward,
      discover: { ctmSettings: [], memdaKv: ['model_routing_policy_mode'] },
      store: { 'memda.kv.model_routing_policy_mode': 'auto' },
    });
    const B = makeDiscoveryNode({ instanceId: 'box-b', discover: { ctmSettings: [], memdaKv: ['model_routing_policy_mode'] } });
    nodes.set(A.instanceId, A); nodes.set(B.instanceId, B);

    await A.pool.tickLocal();
    assert.equal(rowOf(A, 'memda.kv.model_routing_policy_mode').value_json, '"auto"', 'the kv value was captured as stored');

    await A.pool.sweepMembers();
    assert.equal(B.store.get('memda.kv.model_routing_policy_mode'), 'auto', 'the kv key travelled to the member');
  });
});

// ── The 16 KiB discovered-value cap ───────────────────────────────────────────────────────────

describe('a discovered value over 16 KiB is unservable/value_too_large, never carried', () => {
  test('a 20 KB discovered value is recorded unservable and never written into value_json', async () => {
    const big = 'x'.repeat(20000);
    const A = makeDiscoveryNode({
      instanceId: 'box-a',
      discover: { ctmSettings: ['zz_big'], memdaKv: [] },
      store: { 'ctm.zz_big': big },
    });

    await A.pool.tickLocal();

    const row = rowOf(A, 'ctm.zz_big');
    assert.ok(row, 'the row exists (so the UI can show the refusal)');
    assert.equal(row.status, 'unservable');
    assert.equal(row.status_code, 'value_too_large');
    assert.equal(row.value_json, null, 'the oversized value never reaches value_json');
    assert.equal(row.store_json, null, 'and never becomes the store baseline');
    assert.equal(registry.isTravellingKey('ctm.zz_big'), true, 'it is still a travelling key — just unservable');
  });

  test('a value exactly at the cap is served normally', async () => {
    // JSON.stringify adds 2 quote bytes; 16382 content bytes + 2 = 16384 = the cap (not over it).
    const atCap = 'y'.repeat(16382);
    const A = makeDiscoveryNode({
      instanceId: 'box-a',
      discover: { ctmSettings: ['zz_at_cap'], memdaKv: [] },
      store: { 'ctm.zz_at_cap': atCap },
    });
    await A.pool.tickLocal();
    const row = rowOf(A, 'ctm.zz_at_cap');
    assert.equal(row.status, 'served');
    assert.equal(row.status_code, '');
    assert.notEqual(row.value_json, null);
  });
});

// ── discovery list failure + cap logging ────────────────────────────────────────────────────────────

describe('a discovery list failure contributes nothing that tick and logs once per streak', () => {
  test('a throwing ctm list logs pool_config_discovery_failed once across two ticks, and the v1 rows still run', async () => {
    const warns = [];
    const A = makeDiscoveryNode({
      instanceId: 'box-a',
      discover: { ctmSettings: ['default_context_type'], memdaKv: [] },
      throwOn: 'ctm',
      store: { [KEY_A]: { lane: 'v1' } }, // a v1 store value that MUST still be captured
      log: { warn: (m) => warns.push(m), info() {}, error() {} },
    });

    await A.pool.tickLocal();
    await A.pool.tickLocal(); // a second failing tick must not log again (one line per streak)

    const failureLines = warns.filter((m) => m.includes('pool_config_discovery_failed'));
    assert.equal(failureLines.length, 1, `one failure line per streak, got ${JSON.stringify(warns)}`);
    assert.ok(failureLines[0].includes('ctm'), 'the failing family is named');
    // The v1 rows still ran: the static key was captured from the store.
    assert.equal(rowOf(A, KEY_A).value_json, JSON.stringify({ lane: 'v1' }), 'v1 rows still capture');
    // The discovered key the ctm listing WOULD have named never joined this tick.
    assert.equal(rowOf(A, 'ctm.default_context_type'), null, 'the undiscoverable family contributed nothing');
  });

  test('a recovered list logs pool_config_discovery_recovered once', async () => {
    const info = [];
    let fail = true;
    const adapters = {
      read: async () => null, apply: async () => {}, clear: async () => {},
      listCtmSettings: async () => { if (fail) throw new Error('down'); return []; },
      memdaKv: { list: async () => [] },
    };
    const pool = createPoolConfig({
      db: makeDb(), registry, adapters, selfInstanceId: 'box-a', machineRows: () => [], now: () => BASE_NOW,
      log: { warn() {}, info: (m) => info.push(m), error() {} },
    });
    await pool.tickLocal(); // failing streak: logs pool_config_discovery_failed
    fail = false;
    await pool.tickLocal(); // recovered: logs pool_config_discovery_recovered once
    assert.equal(info.filter((m) => m.includes('pool_config_discovery_recovered')).length, 1, `one recovery line, got ${JSON.stringify(info)}`);
  });
});

describe('>200 discovered keys logs pool_config_discovery_cap exactly once per process', () => {
  test('two ticks over 201 discovered keys log the cap warning once', async () => {
    const warns = [];
    const keys = [];
    for (let i = 0; i < 201; i += 1) keys.push(`zz_cap_${i}`);
    const A = makeDiscoveryNode({
      instanceId: 'box-a',
      discover: { ctmSettings: keys, memdaKv: [] },
      log: { warn: (m) => warns.push(m), info() {}, error() {} },
    });

    await A.pool.tickLocal();
    await A.pool.tickLocal();

    const capLines = warns.filter((m) => m.includes('pool_config_discovery_cap'));
    assert.equal(capLines.length, 1, `exactly one cap line per process, got ${JSON.stringify(warns)}`);
  });
});

// ── applyIncoming scope refusal + the discovery/shape resolution ────────────────────────────────────

describe('applyIncoming: a machine/admin/secret key is refused unknown_key even on a discovery instance', () => {
  test('installed_version, a declared machine setting and a class-(b) admin key are all refused', async () => {
    const A = makeDiscoveryNode({ instanceId: 'box-a', discover: { ctmSettings: [], memdaKv: [] } });
    const r = await A.pool.applyIncoming([
      { key: 'memda.kv.installed_version', value: '9.9.9', rev: BASE_NOW + 10, origin_instance_id: 'x' },
      { key: 'ctm.backup_dir', value: '/tmp/x', rev: BASE_NOW + 10, origin_instance_id: 'x' },
      { key: 'ctm.auto_approval_verifier_command', value: 'rm -rf', rev: BASE_NOW + 10, origin_instance_id: 'x' },
      { key: 'memda.kv.openai_api_key', value: 'sk', rev: BASE_NOW + 10, origin_instance_id: 'x' },
    ]);
    assert.deepEqual(r.applied, []);
    assert.deepEqual(r.refused, [
      { key: 'memda.kv.installed_version', code: 'unknown_key' },
      { key: 'ctm.backup_dir', code: 'unknown_key' },
      { key: 'ctm.auto_approval_verifier_command', code: 'unknown_key' },
      { key: 'memda.kv.openai_api_key', code: 'unknown_key' },
    ]);
  });

  test('a v1-shaped instance (no discovery face) still refuses an unlisted ctm.* key (the v1 contract)', async () => {
    const pool = createPoolConfig({
      db: makeDb(), registry,
      adapters: { read: async () => null, apply: async () => {}, clear: async () => {} },
      selfInstanceId: 'box-v1', machineRows: () => [], now: () => BASE_NOW, log: SILENT_LOG,
    });
    const r = await pool.applyIncoming([{ key: 'ctm.not_a_pool_key', value: 1, rev: BASE_NOW + 10, origin_instance_id: 'x' }]);
    assert.deepEqual(r.refused, [{ key: 'ctm.not_a_pool_key', code: 'unknown_key' }]);
  });

  test('a discovery instance accepts a scopeOf-pool key it has not listed locally', async () => {
    // The same key the v1 instance above refuses; on a discovery instance the shared-by-default rule
    // The rule resolves it, because its scoped name is pool and its family adapter exists.
    const A = makeDiscoveryNode({ instanceId: 'box-a', discover: { ctmSettings: [], memdaKv: [] } });
    const r = await A.pool.applyIncoming([{ key: 'ctm.default_context_type', value: 'editor', rev: BASE_NOW + 10, origin_instance_id: 'x' }]);
    assert.deepEqual(r.applied, ['ctm.default_context_type']);
    assert.equal(A.store.get('ctm.default_context_type'), 'editor');
  });
});

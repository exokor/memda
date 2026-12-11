'use strict';

// @test-inputs: ../lib/pool-config.js ../lib/pool-config-registry.js ../lib/pool-config-adapters.js ../lib/notify-prefs-pool.js ../lib/migrations/v79-pool-config-registers.js

// `ui_notify_prefs` moves OFF the private
// lib/notify-prefs-pool.js reconciler and its peer routes, and ONTO the generic pool-config registers —
// one registry entry (`ctm.ui_notify_prefs`, lib/pool-config-registry.js) applied by the ctmUiSetting
// adapter (lib/pool-config-adapters.js). The value replicated is the setting's WHOLE value
// `{sounds, notifications, rev}`: opaque to the registers (the register's own rev decides the pool
// winner) while the inner `rev` stays for the client's tab logic.
//
//   * a hub value reaches a member after a capture + sweep, and the member repaints its own open tabs
//     with `ui_notify_prefs` (the SAME `ui-prefs-changed` message the deleted apply sent);
//   * an invalid value is refused by the ctmUiSetting apply — the member records
//     `unservable`/`invalid_value` and its settings row is DELETED (a clear is a real row delete, not a
//     stored ''), never kept divergent;
//   * `isLocalIntentSettingKey('ui_notify_prefs')` still holds, so the generic settings sync is fenced.
//
// Tier: UNIT. Every node is an in-process pool with INJECTED deps only: a raw in-memory better-sqlite3
// register table, the REAL registry, the REAL adapters (with a fake settings store + browser broadcast)
// and a fake `forward` dispatching GET/PUT to the target node's snapshot()/applyIncoming. No server, no
// port, no real timer, no file on disk. Machine names are neutral placeholders (hub / box-a).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const { createAdapters, normalizeNotifyPrefs } = require('../lib/pool-config-adapters');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');
const { isLocalIntentSettingKey } = require('../lib/notify-prefs-pool');

const KEY = 'ctm.ui_notify_prefs';
const SETTING = 'ui_notify_prefs';
const BASE_NOW = 1_700_000_000_000;
const ROW_SELECT = 'SELECT key, value_json, store_json, rev, origin_instance_id, override, status, status_code FROM pool_config_registers';

function rowOf(node, key) {
  return node.db.prepare(`${ROW_SELECT} WHERE key = ?`).get(key) || null;
}

// One in-process node: a raw in-memory register table, the REAL ctmUiSetting adapter over a fake
// settings store, and a call log for the injected browser broadcast.
function makeNode({ instanceId, hub = false, members = [], initial, forward } = {}) {
  const raw = new Database(':memory:');
  raw.exec(POOL_CONFIG_REGISTERS_DDL);
  const store = new Map();
  if (initial !== undefined) store.set(SETTING, initial);
  const db = {
    // `prepare`/`exec` are the raw register store the pool writes; `getSetting`/`setSetting`/
    // `deleteSetting` are the settings store the ctmUiSetting adapter reads/writes/clears — a
    // clear is a DELETE — db/parts/14-record-sync.js#deleteSetting — never a stored '').
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    getSetting: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
    setSetting: (key, value) => { store.set(key, value); },
    deleteSetting: (key) => { store.delete(key); },
  };
  const broadcasts = [];
  const adapters = createAdapters({
    // Unused by the ctmUiSetting adapter; a call would be a programming error.
    memdaOwnerWrite: async () => { throw new Error('memdaOwnerWrite is unused for a ctmUiSetting key'); },
    db,
    broadcastUiPrefs: (keys, originatorId) => { broadcasts.push({ keys, originatorId }); },
  });
  const pool = createPoolConfig({
    db,
    registry,
    adapters,
    selfInstanceId: instanceId,
    machineRows: () => (hub ? members : []),
    forward,
    now: () => BASE_NOW,
    log: { warn() {}, info() {}, error() {} },
  });
  return { instanceId, db, store, broadcasts, pool };
}

// A fake forwardMachineHttp: dispatches a GET/PUT to the target node's own snapshot()/applyIncoming.
function makeForward(nodesByInstance) {
  const calls = [];
  const forward = async ({ machine, pathname, method, body }) => {
    calls.push({ instanceId: machine && machine.instanceId, pathname, method, body });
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

describe('ui_notify_prefs replicates over the generic pool-config registers', () => {
  test('a hub value reaches the member after a capture + sweep, and the member broadcasts ui_notify_prefs', async () => {
    const nodes = new Map();
    const rows = [{ instanceId: 'box-a' }];
    const { forward } = makeForward(nodes);
    const H = makeNode({ instanceId: 'hub', hub: true, members: rows, forward, initial: { sounds: false, notifications: true, rev: 3 } });
    const M = makeNode({ instanceId: 'box-a', initial: { sounds: true, notifications: true, rev: 1 } });
    nodes.set(H.instanceId, H); nodes.set(M.instanceId, M);

    await H.pool.tickLocal();
    assert.deepEqual(JSON.parse(rowOf(H, KEY).value_json), { sounds: false, notifications: true, rev: 3 },
      'the hub captured its own value onto the ctm.ui_notify_prefs register');

    await H.pool.sweepMembers();

    assert.deepEqual(M.store.get(SETTING), { sounds: false, notifications: true, rev: 3 },
      "the member's store holds the hub value");
    assert.equal(rowOf(M, KEY).status, 'served');
    assert.equal(JSON.parse(rowOf(M, KEY).value_json).rev, 3, "the inner rev is the setting's own, for the client's tab logic");
    assert.deepEqual(M.broadcasts, [{ keys: [SETTING], originatorId: '' }],
      'the member repainted its own open tabs with ui_notify_prefs (the same message the deleted apply sent)');
    // The hub adopted nothing, so it did not repaint on the push.
    assert.deepEqual(H.broadcasts, []);
  });

  test('a register carrying an invalid value is unservable/invalid_value and the store is cleared', async () => {
    const node = makeNode({ instanceId: 'box-a', initial: { sounds: true, notifications: true, rev: 1 } });
    const result = await node.pool.applyIncoming([
      { key: KEY, value: { sounds: 'yes' }, rev: BASE_NOW + 10, origin_instance_id: 'hub' },
    ]);
    assert.deepEqual(result.applied, [KEY]);
    const row = rowOf(node, KEY);
    assert.equal(row.status, 'unservable');
    assert.equal(row.status_code, 'invalid_value');
    assert.equal(node.store.has(SETTING), false, 'the store was cleared (the row is DELETED, not set to "") rather than keeping a pref the browser cannot read');
    assert.deepEqual(node.broadcasts, [], 'nothing is repainted for a refused value');
  });

  test('normalizeNotifyPrefs is the one validator (moved off lib/notify-prefs-pool.js)', () => {
    assert.deepEqual(normalizeNotifyPrefs({ sounds: true, notifications: false, rev: 0 }), { sounds: true, notifications: false, rev: 0 });
    assert.deepEqual(normalizeNotifyPrefs({ sounds: true, notifications: true, rev: 3, extra: 'x' }), { sounds: true, notifications: true, rev: 3 }, 'extra keys are ignored, never carried');
    for (const bad of [
      null, undefined, 'x', 7, [], {},
      { sounds: 1, notifications: true, rev: 1 },
      { sounds: true, rev: 1 },
      { sounds: true, notifications: true },
      { sounds: true, notifications: true, rev: -1 },
      { sounds: true, notifications: true, rev: Number.NaN },
      { sounds: true, notifications: true, rev: Number.POSITIVE_INFINITY },
      { sounds: true, notifications: true, rev: '5' },
    ]) {
      assert.equal(normalizeNotifyPrefs(bad), null, `${JSON.stringify(bad)} must not normalize`);
    }
  });

  test('isLocalIntentSettingKey still fences ui_notify_prefs', () => {
    assert.equal(isLocalIntentSettingKey(SETTING), true, 'the raw settings key stays fenced out of the generic sync');
    assert.equal(isLocalIntentSettingKey(KEY), false, 'the registry spelling is not a raw settings key');
  });
});

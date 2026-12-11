'use strict';

// @test-inputs: ../lib/pool-config.js ../lib/pool-config-hlc.js ../lib/pool-config-adapters.js ../lib/migrations/v79-pool-config-registers.js

// The CAPTURE loop and the HLC.
//
// Tier: UNIT. The pool is constructed with INJECTED deps only — a raw in-memory better-sqlite3
// handle, a fake registry, fake adapters and a frozen clock. No server, no port, no real timer, no
// file on disk. The 15 s interval is never armed here: the tests call tickLocal() directly.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig, TICK_MS } = require('../lib/pool-config');
const { createHlc } = require('../lib/pool-config-hlc');
const { createAdapters } = require('../lib/pool-config-adapters');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');

const SELF = 'instance-self-0001';

// One in-memory core db carrying only the register table — the unit surface.
function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

function row(db, key) {
  return db.prepare('SELECT * FROM pool_config_registers WHERE key = ?').get(key) || null;
}

function rows(db) {
  return db.prepare('SELECT * FROM pool_config_registers ORDER BY key').all();
}

// A registry stand-in: the pool only ever calls poolKeys().
function registryOf(...entries) {
  return { poolKeys: () => entries };
}

function entry(key, adapter = 'ctmSetting', arg = key) {
  return { key, scope: 'pool', adapter, arg, policyRef: 'test:1' };
}

// A logger that records instead of printing, so the once-per-transition assertion is exact.
function captureLog() {
  const warns = [];
  const infos = [];
  return { warns, infos, warn: (m) => warns.push(m), info: (m) => infos.push(m), error: (m) => warns.push(m) };
}

// An adapters stand-in. `value` may be a function (called per read) so a test can walk A -> B, or
// throw to exercise the per-key failure path.
function adaptersOf(readImpl) {
  return {
    read: typeof readImpl === 'function' ? readImpl : async () => readImpl,
    apply: async () => undefined,
    clear: async () => undefined,
  };
}

function makePool({ db, entries, read, isHub = false, now = () => 1_700_000_000_000, log = captureLog() } = {}) {
  const pool = createPoolConfig({
    db,
    registry: registryOf(...entries),
    adapters: adaptersOf(read),
    selfInstanceId: SELF,
    machineRows: () => (isHub ? [{ machine_id: 'hub' }] : []),
    now,
    log,
  });
  return { pool, log };
}

describe('a changed value is captured with rev > previous, origin self; a steady value writes nothing', () => {
  test('A -> B writes B with a larger rev and self origin', async () => {
    const db = makeDb();
    let value = { routeMode: 'pinned', modelRegistryId: 'A' };
    const { pool } = makePool({ db, entries: [entry('ctm.backup_retention_days')], read: () => value, isHub: true });

    await pool.tickLocal();
    const first = row(db, 'ctm.backup_retention_days');
    assert.ok(first, 'first capture created the register');
    assert.equal(first.value_json, JSON.stringify({ modelRegistryId: 'A', routeMode: 'pinned' }), 'sorted-key stable JSON');
    assert.equal(first.origin_instance_id, SELF);
    assert.equal(first.status, 'served');
    const revA = Number(first.rev);
    assert.equal(revA, 0, 'the first capture is a rev-0 seed on every machine (no hub privilege)');

    value = { routeMode: 'pinned', modelRegistryId: 'B' };
    await pool.tickLocal();
    const second = row(db, 'ctm.backup_retention_days');
    assert.equal(JSON.parse(second.value_json).modelRegistryId, 'B', 'value B captured');
    assert.ok(Number(second.rev) > revA, `rev advanced (${second.rev} > ${revA})`);
    assert.equal(second.origin_instance_id, SELF);
  });

  test('a steady value produces NO write: rev, value and updated_at are all unchanged', async () => {
    const db = makeDb();
    const { pool } = makePool({ db, entries: [entry('ctm.backup_retention_days')], read: () => ({ v: 'x' }), isHub: true });

    await pool.tickLocal();
    // Poison updated_at with a sentinel: if the second tick writes, the UPDATE's datetime('now')
    // replaces it and the sentinel is lost (deterministic, unlike comparing two now() in one second).
    db.prepare('UPDATE pool_config_registers SET updated_at = ? WHERE key = ?').run('2000-01-01 00:00:00', 'ctm.backup_retention_days');
    const before = row(db, 'ctm.backup_retention_days');

    await pool.tickLocal();
    const after = row(db, 'ctm.backup_retention_days');
    assert.deepEqual(after, before, 'the no-op tick changed nothing at all');
    assert.equal(after.updated_at, '2000-01-01 00:00:00', 'updated_at untouched by the no-op tick');
  });
});

describe('the seed rule — the first capture seeds rev 0 on EVERY machine', () => {
  test('a MEMBER first capture writes rev 0', async () => {
    const db = makeDb();
    const { pool } = makePool({ db, entries: [entry('ctm.staffing_defaults')], read: () => ({ lanes: 4 }), isHub: false });
    await pool.tickLocal();
    const r = row(db, 'ctm.staffing_defaults');
    assert.equal(Number(r.rev), 0, 'first member capture is a rev-0 seed');
    assert.equal(r.origin_instance_id, SELF);
  });

  test('the HUB first capture also writes rev 0 (the hub gets no privilege)', async () => {
    const db = makeDb();
    const { pool } = makePool({ db, entries: [entry('ctm.staffing_defaults')], read: () => ({ lanes: 4 }), isHub: true });
    await pool.tickLocal();
    const r = row(db, 'ctm.staffing_defaults');
    assert.equal(Number(r.rev), 0, 'the hub seeds rev 0 too — isHub() is only "do I sweep"');
    assert.equal(r.origin_instance_id, SELF);
  });

  test('a local-runtime value (ollama-local:...) is seeded as a plain pool value, never an override', async () => {
    const db = makeDb();
    const value = { routeMode: 'pinned', modelRegistryId: 'ollama-local:llama3.1' };
    const { pool } = makePool({ db, entries: [entry('memda.model_default.background', 'memdaModelDefault', 'background')], read: () => value, isHub: false });
    await pool.tickLocal();
    const r = row(db, 'memda.model_default.background');
    assert.equal(Number(r.override), 0, 'a local-runtime value is NOT an override');
    assert.equal(r.override_json, null);
    assert.equal(Number(r.rev), 0, 'seeded, not overridden');
    assert.equal(JSON.parse(r.value_json).modelRegistryId, 'ollama-local:llama3.1');
  });
});

describe('the memdaModelDefault capture carries the row\'s follow marker as followsTask', () => {
  // The REAL memdaModelDefault adapter over a stubbed Memda owner read — the same HTTP-layer stub the
  // sibling pool-config tests use (no server, no port, no real Memda).
  const CODING_ENTRY = entry('memda.model_default.coding', 'memdaModelDefault', 'coding');

  function readOf(row) {
    const adapters = createAdapters({
      memdaOwnerWrite: async (pathname) => {
        assert.equal(pathname, '/api/models/defaults', 'the adapter reads the role-defaults collection');
        return { defaults: row ? [row] : [] };
      },
      db: null,
      broadcastUiPrefs: null,
    });
    return adapters.read(CODING_ENTRY);
  }

  test('a follower row (follows_task "chat") captures followsTask "chat"', async () => {
    const value = await readOf({ task_type: 'coding', route_mode: 'pinned', identity_id: null, model_registry_id: 'm1', follows_task: 'chat' });
    assert.deepEqual(value, { routeMode: 'pinned', identityId: null, modelRegistryId: 'm1', followsTask: 'chat' });
  });

  test('a normal row (no marker) captures today\'s value with NO followsTask key at all', async () => {
    const value = await readOf({ task_type: 'coding', route_mode: 'auto', identity_id: 'id-1', model_registry_id: 'm1' });
    assert.deepEqual(value, { routeMode: 'auto', identityId: 'id-1', modelRegistryId: 'm1' });
    assert.ok(!('followsTask' in value), 'no churn: a non-follower keeps today\'s value byte-identical');
  });

  test('a follower of a BLANK chat still captures the marker (never read as a clear)', async () => {
    // Coding follows chat while chat is blank — coding carries no value but holds the marker.
    // Reading it as `null` would make a peer clear coding, which stops the follow.
    const value = await readOf({ task_type: 'coding', route_mode: 'pinned', identity_id: null, model_registry_id: null, follows_task: 'chat' });
    assert.deepEqual(value, { routeMode: 'pinned', identityId: null, modelRegistryId: null, followsTask: 'chat' });
  });

  test('a missing row still captures null', async () => {
    assert.equal(await readOf(null), null);
  });

  // The same read, but through a full capture tick, asserting what lands on the register's value_json.
  async function capturedValueJson(rowObj) {
    const db = makeDb();
    const adapters = createAdapters({
      memdaOwnerWrite: async () => ({ defaults: [rowObj] }),
      db: null,
      broadcastUiPrefs: null,
    });
    const pool = createPoolConfig({
      db,
      registry: registryOf(CODING_ENTRY),
      adapters,
      selfInstanceId: SELF,
      machineRows: () => [],
      now: () => 1_700_000_000_000,
      log: captureLog(),
    });
    await pool.tickLocal();
    return JSON.parse(row(db, 'memda.model_default.coding').value_json);
  }

  test('the captured follow reaches the register value_json', async () => {
    const value = await capturedValueJson({ task_type: 'coding', route_mode: 'pinned', model_registry_id: 'm1', follows_task: 'chat' });
    assert.deepEqual(value, { routeMode: 'pinned', identityId: null, modelRegistryId: 'm1', followsTask: 'chat' });
  });

  test('the blank-chat follower reaches the register value_json (the marker survives a capture tick)', async () => {
    const value = await capturedValueJson({ task_type: 'coding', route_mode: 'pinned', identity_id: null, model_registry_id: null, follows_task: 'chat' });
    assert.deepEqual(value, { routeMode: 'pinned', identityId: null, modelRegistryId: null, followsTask: 'chat' });
  });
});

describe('an unreadable store (read -> undefined) never creates or changes a register', () => {
  test('undefined on first tick creates no row', async () => {
    const db = makeDb();
    const { pool } = makePool({ db, entries: [entry('ctm.program_lane_suggestion')], read: () => undefined, isHub: true });
    await pool.tickLocal();
    assert.equal(rows(db).length, 0, 'no register for an unreadable key');
  });

  test('undefined after a real value leaves the register untouched', async () => {
    const db = makeDb();
    let value = { on: true };
    const { pool } = makePool({
      db,
      entries: [entry('ctm.program_lane_suggestion')],
      read: () => value,
      isHub: true,
    });
    await pool.tickLocal();
    db.prepare('UPDATE pool_config_registers SET updated_at = ? WHERE key = ?').run('2000-01-01 00:00:00', 'ctm.program_lane_suggestion');
    const before = row(db, 'ctm.program_lane_suggestion');

    value = undefined; // the store went unreadable
    await pool.tickLocal();
    assert.deepEqual(row(db, 'ctm.program_lane_suggestion'), before, 'unreadable store changed nothing');
  });
});

describe('overrides win, failures are per-key and logged once per transition', () => {
  test('a register with override=1 is never captured over', async () => {
    const db = makeDb();
    const { pool } = makePool({ db, entries: [entry('ctm.ui_theme_mode', 'ctmUiSetting', 'ui_theme_mode')], read: () => ({ mode: 'store' }), isHub: true });
    await pool.tickLocal();
    db.prepare("UPDATE pool_config_registers SET override = 1, override_json = ?, status = 'override', rev = 999 WHERE key = ?")
      .run(JSON.stringify({ mode: 'owner' }), 'ctm.ui_theme_mode');

    await pool.tickLocal();
    const r = row(db, 'ctm.ui_theme_mode');
    assert.equal(Number(r.override), 1, 'override survives');
    assert.equal(Number(r.rev), 999, 'override rev untouched');
    assert.equal(JSON.parse(r.override_json).mode, 'owner');
  });

  test('a throwing read is logged once across two ticks and writes no register', async () => {
    const db = makeDb();
    const log = captureLog();
    const { pool } = makePool({
      db,
      entries: [entry('ctm.approval_blocklist_enabled')],
      read: () => { throw new Error('store down'); },
      isHub: true,
      log,
    });
    await pool.tickLocal();
    await pool.tickLocal();
    assert.equal(rows(db).length, 0, 'no register from a failing read');
    assert.equal(log.warns.length, 1, 'exactly one warn for a sustained failure, not one per tick');
    assert.match(log.warns[0], /ctm\.approval_blocklist_enabled/);
  });

  test('one failing key does not stop the others (per-key isolation)', async () => {
    const db = makeDb();
    const read = (e) => (e.key === 'ctm.bad' ? Promise.reject(new Error('nope')) : Promise.resolve({ ok: e.key }));
    const { pool } = makePool({ db, entries: [entry('ctm.bad'), entry('ctm.good')], read, isHub: true });
    await pool.tickLocal();
    assert.equal(row(db, 'ctm.bad'), null);
    assert.ok(row(db, 'ctm.good'), 'the healthy key still captured');
  });

  test('tickLocal never throws even when the db handle is unusable', async () => {
    const { pool } = makePool({ db: null, entries: [entry('ctm.x')], read: () => ({ a: 1 }) });
    await assert.doesNotReject(() => pool.tickLocal());
  });
});

describe('snapshot: the reader shape', () => {
  test('reports instanceId, isHub and the parsed registers', async () => {
    const db = makeDb();
    const { pool } = makePool({ db, entries: [entry('ctm.backup_retention_days')], read: () => ({ days: 30 }), isHub: true });
    await pool.tickLocal();
    const snap = pool.snapshot();
    assert.equal(snap.instanceId, SELF);
    assert.equal(snap.isHub, true);
    assert.equal(snap.registers.length, 1);
    const reg = snap.registers[0];
    assert.equal(reg.key, 'ctm.backup_retention_days');
    assert.deepEqual(reg.value, { days: 30 });
    assert.equal(reg.override, 0);
    assert.equal(reg.override_value, null);
    assert.equal(reg.status, 'served');
    assert.equal(reg.origin_instance_id, SELF);
    assert.equal(typeof reg.rev, 'number');
  });

  test('an empty store reads as no registers, never a throw', () => {
    const db = makeDb();
    const { pool } = makePool({ db, entries: [], read: () => undefined });
    assert.deepEqual(pool.snapshot(), { instanceId: SELF, isHub: false, registers: [] });
  });
});

describe('timer: start/stop use the injected interval and unref where supported', () => {
  test('start arms the injected interval once and unrefs; stop clears it', () => {
    const db = makeDb();
    const armed = [];
    const cleared = [];
    let unrefed = 0;
    const handle = { unref: () => { unrefed += 1; } };
    const pool = createPoolConfig({
      db,
      registry: registryOf(entry('ctm.backup_retention_days')),
      adapters: adaptersOf(() => ({ days: 7 })),
      selfInstanceId: SELF,
      machineRows: () => [],
      setIntervalFn: (fn, ms) => { armed.push(ms); return handle; },
      clearIntervalFn: (h) => cleared.push(h),
      log: captureLog(),
    });
    pool.start();
    pool.start(); // idempotent
    assert.deepEqual(armed, [TICK_MS]);
    assert.equal(unrefed, 1);
    pool.stop();
    assert.deepEqual(cleared, [handle]);
  });
});

describe('the HLC is strictly increasing and observes inbound revs', () => {
  test('next() strictly increases across 10,000 calls with a frozen clock', () => {
    const hlc = createHlc({ now: () => 1_700_000_000_000 });
    let prev = -1;
    for (let i = 0; i < 10_000; i += 1) {
      const v = hlc.next();
      assert.ok(v > prev, `call ${i}: ${v} > ${prev}`);
      prev = v;
    }
  });

  test('next() never goes backwards when the wall clock goes backwards', () => {
    let wall = 1_700_000_000_000;
    const hlc = createHlc({ now: () => wall });
    const a = hlc.next();
    wall -= 10_000; // clock jumped back
    const b = hlc.next();
    assert.ok(b > a, 'monotonic despite a backwards clock');
  });

  test('observe(x) makes the next next() strictly greater than x', () => {
    const hlc = createHlc({ now: () => 1_000 });
    const observed = 5_000_000;
    hlc.observe(observed);
    assert.ok(hlc.next() > observed, 'next() after observe(x) is > x');
  });

  test('observe(older) does not move the clock backwards', () => {
    const hlc = createHlc({ now: () => 1_000 });
    const high = hlc.next();
    hlc.observe(0);
    assert.ok(hlc.next() > high, 'an older observe is ignored');
  });
});

// ── The local pass DRAINS the
//    register rows that no longer travel — one transaction, at most MAX_PRUNE_PER_PASS, one log line ───

describe('a local pass prunes non-servable register rows', () => {
  // A core db carrying BOTH the register table and a `settings` table, so the test can prove the prune
  // removes the pool COPY only — the source setting on the machine stays.
  function makeDbWithSettings() {
    const db = makeDb();
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    return db;
  }

  const insertRegister = (db, key, valueJson, rev, origin) => db.prepare(
    `INSERT INTO pool_config_registers
       (key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail, updated_at)
     VALUES (?, ?, '{}', ?, ?, 0, 'served', '', '', datetime('now'))`,
  ).run(key, valueJson, rev, origin);

  test('one pass deletes every stale row (<= 500) and leaves the source settings rows and servable rows alone', async () => {
    const db = makeDbWithSettings();
    const insSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    for (let i = 0; i < 320; i += 1) {
      const raw = `queue_draft_${i}`;
      insertRegister(db, `ctm.${raw}`, JSON.stringify({ items: [i] }), 3, 'box-old');
      insSetting.run(raw, JSON.stringify({ items: [i] }));
    }
    insertRegister(db, 'ctm.domain_routing_flip:core', JSON.stringify('done'), 3, 'box-old');
    insertRegister(db, 'ctm.population_pool_capabilities', JSON.stringify(['a']), 3, 'box-old');
    insertRegister(db, 'ctm.backup_retention_days', JSON.stringify(14), 3, 'hub-h');
    const settingsBefore = db.prepare('SELECT COUNT(*) AS n FROM settings').get().n;

    const { pool, log } = makePool({ db, entries: [], read: () => null });
    await pool.tickLocal();

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pool_config_registers WHERE key LIKE 'ctm.queue_draft_%'").get().n, 0, 'every draft row is gone');
    assert.equal(row(db, 'ctm.domain_routing_flip:core'), null, 'the flip marker is gone');
    assert.equal(row(db, 'ctm.population_pool_capabilities'), null, 'the node-local record is gone');
    assert.ok(row(db, 'ctm.backup_retention_days'), 'the servable row survives');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settings').get().n, settingsBefore, 'the source settings rows are untouched');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'queue_draft_%'").get().n, 320, 'no settings row was deleted');
    assert.equal(log.infos.filter((m) => m.includes('pool_config_pruned_non_servable')).length, 1, 'exactly one prune log line');
    assert.match(log.infos.find((m) => m.includes('pool_config_pruned_non_servable')), /: 322 row\(s\) deleted/);
  });

  test('501 stale rows take two passes (MAX_PRUNE_PER_PASS = 500)', async () => {
    const db = makeDb();
    for (let i = 0; i < 501; i += 1) insertRegister(db, `ctm.queue_draft_${i}`, JSON.stringify({ items: [i] }), 3, 'box-old');
    const { pool } = makePool({ db, entries: [], read: () => null });

    await pool.tickLocal();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pool_config_registers WHERE key LIKE 'ctm.queue_draft_%'").get().n, 1, 'one stale row is left after the first pass (the 500 cap)');

    await pool.tickLocal();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pool_config_registers WHERE key LIKE 'ctm.queue_draft_%'").get().n, 0, 'the second pass drains the remainder');
  });
});

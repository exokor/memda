'use strict';

// @test-inputs: ../lib/pool-config.js ../lib/pool-config-adapters.js ../lib/pool-config-registry.js ../lib/migrations/v79-pool-config-registers.js ../lib/link-quality-wiring.js ../lib/link-quality.js ../lib/pool-config-snapshot-response.js ../lib/api/conditional-json.js

// The hub's `_sweepMember`
//   * reads `pool_config_registers` ONCE for the whole adopt loop (it used to call `_readOne(reg.key)`,
//     which calls `_readAll()` — a full SELECT per member register), re-reading once more only when it
//     actually adopted; and
//   * pushes in PUTs whose serialized body — the `{"registers":[…]}` envelope included — is ≤
//     PUSH_BATCH_MAX_BYTES (48 KiB). The receiver caps the body at 64 KiB
//     (lib/api/pool-config.js MAX_BODY_BYTES), so a body over that cap is refused with
//     `error:http_413` on every sweep cycle and the pool never converges.
//
// Tier: UNIT. Every node is an in-process pool built with injected deps only (an in-memory
// better-sqlite3 handle, the REAL registry, fake adapters and a fake `forward` that dispatches
// GET/PUT straight to the target node's `snapshot()` / `applyIncoming` and records each body). No
// server, no port, no timer, no file on disk. Machine names are neutral placeholders.
//
// The registers are synthetic (`ctm.k000`..) and therefore do NOT resolve in the pool registry, so
// `applyIncoming` refuses them as `unknown_key` BEFORE its own per-register `_readOne`. That is what
// makes the pre-fix count 301 (= 300 adopt-loop reads + 1 push read) rather than 601, and it is the
// number the fix names. Measured on the pre-fix code (git HEAD) with this harness:
//   * adopting fixture (hub empty, member reports 300 "newer") -> 301 reads, 0 PUTs;
//   * push fixture (hub holds 300 newer, member reports the same 300 stale) -> 301 reads, ONE
//     548 415-byte PUT (a guaranteed http_413).
// Both are 1..2 reads after the change.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');

const BASE_NOW = 1_700_000_000_000;
// Mirrors lib/pool-config.js PUSH_BATCH_MAX_BYTES; the receiver's own cap is 64 KiB.
const PUSH_BATCH_MAX_BYTES = 48 * 1024;
const REGISTER_SELECT_RE = /^\s*SELECT key, value_json, store_json, rev, origin_instance_id, override, override_json, status, status_code, status_detail, updated_at\s+FROM pool_config_registers\b/;
const REGISTER_INSERT = `INSERT INTO pool_config_registers
  (key, value_json, store_json, rev, origin_instance_id, override, status, status_code, status_detail, updated_at)
  VALUES (?, ?, ?, ?, ?, 0, 'served', '', '', datetime('now'))`;
const SILENT_LOG = { warn() {}, info() {}, error() {} };
const REPLICATION_KEYS = 300; // the ~535 KB push fixture

function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

// Count REGISTER_SELECT `.all()` executions on one db handle. Both the sweep's own `_readAll()` and the
// per-register reads `applyIncoming` performs through `_readOne` resolve to
// `_handle().prepare(<REGISTER_SELECT>).all()`, so this counter sees exactly the SQLite `Statement.all`
// work the sweep's cost is dominated by.
function countRegisterReads(db) {
  const counters = { readAll: 0 };
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql, ...args) => {
    const stmt = realPrepare(sql, ...args);
    if (typeof sql === 'string' && REGISTER_SELECT_RE.test(sql)) {
      return new Proxy(stmt, {
        get(target, prop) {
          const value = target[prop];
          if (prop === 'all') return (...callArgs) => { counters.readAll += 1; return value.apply(target, callArgs); };
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    return stmt;
  };
  return counters;
}

// A handle whose REGISTER_SELECT read throws, exactly as an unreadable store would.
function throwingRegisterReadDb() {
  const db = makeDb();
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql, ...args) => {
    if (typeof sql === 'string' && REGISTER_SELECT_RE.test(sql)) throw new Error('SQLITE_IOERR: disk I/O error');
    return realPrepare(sql, ...args);
  };
  return db;
}

// Seed `count` registers on a node's own db, all at one rev/origin, each value a `blob` string of
// `blobLen` copies of `char` (multi-byte chars exercise the byte-vs-char arithmetic). Returns the keys
// in ascending order (REGISTER_SELECT is ORDER BY key).
function seedRegisters(db, count, { rev, origin, blobLen, char = 'x' }) {
  const insert = db.prepare(REGISTER_INSERT);
  const keys = [];
  for (let i = 0; i < count; i += 1) {
    const key = `ctm.k${String(i).padStart(3, '0')}`;
    const json = JSON.stringify({ blob: char.repeat(blobLen) });
    insert.run(key, json, json, rev, origin);
    keys.push(key);
  }
  return keys;
}

function buildPool({ db, instanceId, hub = false, members = [], forward, log = SILENT_LOG }) {
  return createPoolConfig({
    db,
    registry,
    adapters: { read: async () => null, apply: async () => {}, clear: async () => {} },
    selfInstanceId: instanceId,
    machineRows: () => (hub ? members : []),
    forward,
    now: () => BASE_NOW,
    log,
  });
}

// A hub + one recording `forward` whose GET answers the member's own snapshot and whose PUTs record
// the body. `onPut({ body, index })` may override a PUT response (1-based index) to drive the
// batching failure paths batch by batch.
function makeHubAndMember({ hubRegisters = null, memberRegisters = null, log = SILENT_LOG, onPut = null } = {}) {
  const hubDb = makeDb();
  const counters = countRegisterReads(hubDb);
  const hubKeys = hubRegisters ? seedRegisters(hubDb, hubRegisters.count, hubRegisters) : [];
  const memberDb = makeDb();
  seedRegisters(memberDb, memberRegisters ? memberRegisters.count : 0, memberRegisters || { rev: 0, origin: '', blobLen: 0 });
  const calls = [];
  const memberPool = buildPool({ db: memberDb, instanceId: 'box-m' });
  let putIndex = 0;
  const forward = async ({ machine, method, body }) => {
    calls.push({ instanceId: machine && machine.instanceId, method, body });
    if (method === 'GET') {
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(memberPool.snapshot()) };
    }
    putIndex += 1;
    const overridden = onPut ? onPut({ body, index: putIndex }) : null;
    if (overridden) return overridden;
    return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ applied: [], refused: [] }) };
  };
  const hubPool = buildPool({
    db: hubDb, instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-m' }], forward, log,
  });
  return { hubPool, memberPool, counters, calls, hubKeys };
}

function puts(calls) {
  return calls.filter((call) => call.method === 'PUT');
}

function putRegisters(calls) {
  return puts(calls).map((call) => JSON.parse(call.body).registers);
}

const STATUS_LOGS = (warns) => warns.filter((message) => message.includes('box-m error:'));

describe('one member sweep reads pool_config_registers at most twice', () => {
  test('300 member registers, all newer on the member (hub empty): reads drop from 301 to <= 2', async () => {
    const { hubPool, counters } = makeHubAndMember({
      // The hub holds nothing; the member reports 300 registers, so every one of them is "newer".
      memberRegisters: { count: REPLICATION_KEYS, rev: 200, origin: 'box-m', blobLen: 8 },
    });

    await hubPool.sweepMembers();

    // The adopt loop ran 300 times (one applyIncoming per member register). Each `_isNewer` is now
    // resolved against ONE Map instead of a full SELECT per register; the post-loop re-read is the
    // second read. Pre-fix this is 300 adopt-loop reads + 1 push read = 301.
    assert.ok(counters.readAll >= 1 && counters.readAll <= 2, `one sweep read the register table ${counters.readAll} times (1..2 expected; was 301)`);
  });

  test('300 member registers the hub already holds newer copies (nothing adopted): reads <= 2', async () => {
    const { hubPool, counters, calls } = makeHubAndMember({
      hubRegisters: { count: REPLICATION_KEYS, rev: 200, origin: 'hub-h', blobLen: 1750 },
      memberRegisters: { count: REPLICATION_KEYS, rev: 100, origin: 'box-m', blobLen: 4 },
    });

    await hubPool.sweepMembers();

    assert.ok(counters.readAll >= 1 && counters.readAll <= 2, `one sweep read the register table ${counters.readAll} times (1..2 expected; was 301)`);
    assert.ok(puts(calls).length > 0, 'the sweep still pushed');
  });

  test('a sweep with nothing newer on either side still reads at most twice', async () => {
    const { hubPool, counters } = makeHubAndMember({
      hubRegisters: { count: 3, rev: 100, origin: 'hub-h', blobLen: 8 },
      memberRegisters: { count: 3, rev: 100, origin: 'hub-h', blobLen: 8 }, // same rev + origin -> nothing newer either way
    });

    await hubPool.sweepMembers();

    assert.ok(counters.readAll >= 1 && counters.readAll <= 2, `one no-op sweep read the register table ${counters.readAll} times (1..2 expected)`);
  });

  test('an unreadable hub store reads as an empty Map for the adopt, exactly as _readOne did (never a thrown sweep)', async () => {
    const hubPool = buildPool({
      db: throwingRegisterReadDb(), instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-m' }],
      forward: async ({ method }) => (method === 'GET'
        ? { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ instanceId: 'box-m', isHub: false, registers: [] }) }
        : { ok: true, status: 200, contentType: 'application/json', text: '{}' }),
    });

    await hubPool.sweepMembers(); // the throwing read must be contained: no rejection escapes
    // Nothing to adopt (the member reported no registers), so the push sees the empty Map and stops.
    assert.equal(hubPool.participant, true, 'the sweep completed');
  });

});

describe('a ~535 KB push set is split into <= 48 KiB PUTs', () => {
  test('packing serializes each register ONCE and the bodies are byte-identical to JSON.stringify({registers: batch}) (multi-byte values)', async () => {
    // A batch of multi-byte values, so the body size can only be right if it is tracked in BYTES (a
    // char-count arithmetic would under-count and could overflow the receiver's cap).
    const { hubPool, calls } = makeHubAndMember({
      hubRegisters: { count: 40, rev: 200, origin: 'hub-h', blobLen: 900, char: 'é→日' },
      memberRegisters: { count: 40, rev: 100, origin: 'box-m', blobLen: 4, char: 'é→日' },
    });
    const realStringify = JSON.stringify;
    const stats = { all: 0, envelopes: 0, registers: 0 };
    JSON.stringify = function spy(...args) {
      stats.all += 1;
      const arg = args[0];
      if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
        const keys = Object.keys(arg);
        // The O(n²) pattern: re-serializing the growing `{registers:[...]}` batch for every register.
        if (keys.length === 1 && keys[0] === 'registers' && Array.isArray(arg.registers)) stats.envelopes += 1;
        if ('key' in arg && 'rev' in arg) stats.registers += 1;
      }
      return realStringify.apply(this, args);
    };
    let batches;
    try {
      await hubPool.sweepMembers();
      batches = putRegisters(calls);
    } finally {
      JSON.stringify = realStringify; // restored even if the sweep throws
    }

    const toPush = batches.flat();
    assert.ok(batches.length >= 2, 'the fixture produced more than one batch');
    for (const call of puts(calls)) {
      const batch = JSON.parse(call.body).registers;
      assert.equal(call.body, realStringify({ registers: batch }), 'the body is byte-identical to a plain JSON.stringify of its batch');
      assert.ok(Buffer.byteLength(call.body, 'utf8') <= PUSH_BATCH_MAX_BYTES, 'multi-byte bodies stay within the bound');
    }
    // Every register is serialized exactly once, and no batch envelope is ever re-serialized.
    assert.equal(stats.envelopes, 0, `the growing batch was re-serialized ${stats.envelopes} times (the O(n^2) pattern)`);
    assert.equal(stats.registers, toPush.length, 'each register is serialized exactly once');
    assert.ok(stats.registers + stats.envelopes <= toPush.length + batches.length,
      `JSON.stringify ran ${stats.registers + stats.envelopes} times for packing (<= ${toPush.length + batches.length})`);
  });

  test('>= 12 PUTs, every body <= 49152 bytes, every register sent exactly once in order', async () => {
    const { hubPool, calls, hubKeys, counters } = makeHubAndMember({
      hubRegisters: { count: REPLICATION_KEYS, rev: 200, origin: 'hub-h', blobLen: 1750 },
      memberRegisters: { count: REPLICATION_KEYS, rev: 100, origin: 'box-m', blobLen: 4 },
    });

    await hubPool.sweepMembers();

    const batches = putRegisters(calls);
    assert.ok(batches.length >= 12, `the push produced ${batches.length} PUTs (>= 12 expected for ~535 KB at 48 KiB)`);

    const totalBytes = puts(calls).reduce((sum, call) => sum + Buffer.byteLength(call.body, 'utf8'), 0);
    assert.ok(totalBytes >= 500 * 1024, `the push set serialises to ~${(totalBytes / 1024).toFixed(0)} KiB (a ~535 KB fixture)`);

    for (const call of puts(calls)) {
      const bytes = Buffer.byteLength(call.body, 'utf8');
      assert.ok(bytes <= 49152, `a PUT body must be <= 49152 bytes, got ${bytes}`);
      assert.ok(Array.isArray(JSON.parse(call.body).registers), 'each body carries a registers array');
    }

    const sent = batches.flat().map((reg) => reg.key);
    assert.deepEqual(sent, hubKeys, 'every hub register is sent exactly once, in order');
    // The body carries the POOL value only — never override/status material.
    const allowed = new Set(['key', 'value', 'rev', 'origin_instance_id']);
    for (const reg of batches.flat()) {
      for (const field of Object.keys(reg)) assert.ok(allowed.has(field), `PUT body must not carry ${field}`);
    }
    assert.equal(counters.readAll <= 2, true, 'batching did not add reads');
  });

  test('a single register whose envelope alone exceeds the bound is sent alone (defensive; a value is capped at 16 KiB)', async () => {
    const hubDb = makeDb();
    const insert = hubDb.prepare(REGISTER_INSERT);
    const big = JSON.stringify({ blob: 'y'.repeat(60_000) });
    const small = JSON.stringify({ n: 1 });
    insert.run('ctm.a_big', big, big, 200, 'hub-h');
    insert.run('ctm.b_small', small, small, 200, 'hub-h');
    const calls = [];
    const memberPool = buildPool({ db: makeDb(), instanceId: 'box-m' });
    const hubPool = buildPool({
      db: hubDb, instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-m' }],
      forward: async ({ method, body }) => {
        calls.push({ method, body });
        if (method === 'GET') return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(memberPool.snapshot()) };
        return { ok: true, status: 200, contentType: 'application/json', text: '{}' };
      },
    });

    await hubPool.sweepMembers();

    const batches = putRegisters(calls);
    assert.equal(batches.length, 2, 'two PUTs: the over-bound register alone, then the rest');
    assert.deepEqual(batches[0].map((reg) => reg.key), ['ctm.a_big'], 'the over-bound register is sent alone, never split, never dropped');
    assert.ok(Buffer.byteLength(puts(calls)[0].body, 'utf8') > PUSH_BATCH_MAX_BYTES, 'its envelope alone exceeds the bound (the defensive branch)');
    assert.deepEqual(batches[1].map((reg) => reg.key), ['ctm.b_small'], 'the remaining register follows in its own PUT');
  });

  test('a single-register push is one PUT, byte-identical to today\'s body', async () => {
    const { hubPool, calls } = makeHubAndMember({
      hubRegisters: { count: 1, rev: 200, origin: 'hub-h', blobLen: 8 },
      memberRegisters: { count: 1, rev: 100, origin: 'box-m', blobLen: 4 },
    });

    await hubPool.sweepMembers();

    const batches = putRegisters(calls);
    assert.equal(batches.length, 1, 'one small register is one PUT');
    assert.equal(batches[0].length, 1);
    assert.deepEqual(Object.keys(batches[0][0]).sort(), ['key', 'origin_instance_id', 'rev', 'value']);
  });
});

describe('a refused batch is reported once and the remaining batches are still sent', () => {
  test('a 413 on the first batch notes error:http_413 and every later batch is still sent', async () => {
    const warns = [];
    const { hubPool, calls } = makeHubAndMember({
      hubRegisters: { count: REPLICATION_KEYS, rev: 200, origin: 'hub-h', blobLen: 1750 },
      memberRegisters: { count: REPLICATION_KEYS, rev: 100, origin: 'box-m', blobLen: 4 },
      log: { warn: (message) => warns.push(message), info() {}, error: (message) => warns.push(message) },
      onPut: ({ index }) => (index === 1 ? { ok: true, status: 413, contentType: 'text/plain', text: 'Payload Too Large' } : null),
    });

    await hubPool.sweepMembers();

    assert.ok(warns.some((message) => message.includes('box-m error:http_413')), `the 413 is noted as error:http_413: ${JSON.stringify(warns)}`);
    // The first PUT was refused; every later batch still went out.
    assert.ok(puts(calls).length >= 12, `the remaining batches were still sent (${puts(calls).length} PUTs)`);
  });

  test('a transport failure (ok:false) on a middle batch notes error:machine_unreachable and later batches still go out', async () => {
    const warns = [];
    const { hubPool, calls } = makeHubAndMember({
      hubRegisters: { count: REPLICATION_KEYS, rev: 200, origin: 'hub-h', blobLen: 1750 },
      memberRegisters: { count: REPLICATION_KEYS, rev: 100, origin: 'box-m', blobLen: 4 },
      log: { warn: (message) => warns.push(message), info() {}, error: (message) => warns.push(message) },
      onPut: ({ index }) => (index === 2 ? { ok: false, code: 'machine_unreachable', error: 'connect ETIMEDOUT' } : null),
    });

    await hubPool.sweepMembers();

    assert.ok(warns.some((message) => message.includes('box-m error:machine_unreachable')), `the failure is noted: ${JSON.stringify(warns)}`);
    assert.ok(puts(calls).length >= 12, `batches after the failed one were still sent (${puts(calls).length} PUTs)`);
  });

  test('the FIRST failing batch is the reported one, even when a later batch also fails', async () => {
    const warns = [];
    const { hubPool } = makeHubAndMember({
      hubRegisters: { count: REPLICATION_KEYS, rev: 200, origin: 'hub-h', blobLen: 1750 },
      memberRegisters: { count: REPLICATION_KEYS, rev: 100, origin: 'box-m', blobLen: 4 },
      log: { warn: (message) => warns.push(message), info() {}, error: (message) => warns.push(message) },
      onPut: ({ index }) => {
        if (index === 2) return { ok: false, code: 'machine_unreachable' };
        if (index === 4) return { ok: true, status: 413 };
        return null;
      },
    });

    await hubPool.sweepMembers();

    const statuses = STATUS_LOGS(warns);
    assert.equal(statuses.length, 1, `one status line per transition: ${JSON.stringify(warns)}`);
    assert.ok(statuses[0].includes('error:machine_unreachable'), `the FIRST failing batch is the reported one: ${statuses[0]}`);
  });

  test('all batches ok -> no error status is logged', async () => {
    const warns = [];
    const { hubPool, calls } = makeHubAndMember({
      hubRegisters: { count: REPLICATION_KEYS, rev: 200, origin: 'hub-h', blobLen: 1750 },
      memberRegisters: { count: REPLICATION_KEYS, rev: 100, origin: 'box-m', blobLen: 4 },
      log: { warn: (message) => warns.push(message), info() {}, error: (message) => warns.push(message) },
    });

    await hubPool.sweepMembers();

    assert.ok(puts(calls).length >= 12, 'the sweep pushed in batches');
    assert.equal(STATUS_LOGS(warns).length, 0, `a fully-ok push logs no error: ${JSON.stringify(warns)}`);
  });
});

describe('the adopt path is unchanged after the read-once refactor', () => {
  test('one hop: a value adopted from a member is pushed to the other member in the same pass, never back to its source', async () => {
    const calls = [];
    const memberSPool = buildPool({ db: makeDb(), instanceId: 'box-s' });
    const memberMPool = buildPool({ db: makeDb(), instanceId: 'box-m' });
    const forward = async ({ machine, method, body }) => {
      calls.push({ instanceId: machine && machine.instanceId, method, body });
      const target = machine && machine.instanceId === 'box-s' ? memberSPool : memberMPool;
      if (method === 'GET') return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(target.snapshot()) };
      const registers = JSON.parse(body || '{}').registers || [];
      const result = await target.applyIncoming(registers);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(result) };
    };
    // box-s holds a value newer than the hub's; box-m holds nothing.
    await memberSPool.applyIncoming([{ key: 'ctm.program_lane_suggestion', value: { lane: 'member-s' }, rev: 500, origin_instance_id: 'box-s' }]);
    const hubPool = buildPool({
      db: makeDb(), instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-s' }, { instanceId: 'box-m' }], forward,
    });

    await hubPool.sweepMembers();

    const keysTo = (id) => calls
      .filter((call) => call.method === 'PUT' && call.instanceId === id)
      .flatMap((call) => JSON.parse(call.body).registers.map((reg) => reg.key));
    assert.equal(keysTo('box-s').includes('ctm.program_lane_suggestion'), false, 'one hop: the hub never pushes a value back to the member that supplied it');
    assert.ok(keysTo('box-m').includes('ctm.program_lane_suggestion'), 'the hub serves the adopted value to the other member in the same pass');
    assert.deepEqual(
      memberMPool.snapshot().registers.find((reg) => reg.key === 'ctm.program_lane_suggestion').value,
      { lane: 'member-s' },
    );
  });
});

// ---- pool-config ETag stability, block-scoped so its helpers never collide with the tests above ----
{
// An UNCHANGED pool-config body must re-validate to a bodiless 304.
// The ETag/304 path already existed end to end, but it never matched because the body churned on two
// fields a reader never acts on:
//
//   A. `registers[].updated_at` moved on every sweep, because the status/store writers ran their UPDATE
//      (and its `datetime('now')`) even when nothing changed — an unchanged `unservable` row
//      (`value_too_large`) got a fresh stamp every 15 s.
//   B. `members[].readAt` is the hub's own read clock, so it moves on every sweep by construction. It is
//      excluded from the VALIDATOR only (`sendConditionalJson`'s `options.etagBody`), never the body.
//   C. A 200 carrying no ETag (the case that silently kills the 304 path) logs one line per transition.
//
// Tier: UNIT. Injected deps only — a raw in-memory better-sqlite3 handle, the REAL registry and the REAL
// `GET /api/pool/config` handler, in-memory-store adapters, and a frozen clock. No server, no port, no
// real timer, no file on disk. Machine ids are neutral placeholders; every fixture is synthetic.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createPoolConfig } = require('../lib/pool-config');
const registry = require('../lib/pool-config-registry');
const { POOL_CONFIG_REGISTERS_DDL } = require('../lib/migrations/v79-pool-config-registers');
const { sendPoolConfigSnapshot } = require('../lib/pool-config-snapshot-response');
const { computeJsonEtag } = require('../lib/api/conditional-json');

const T0 = 1_700_000_000_000;
const SILENT_LOG = { warn() {}, info() {}, error() {} };
// A synthetic over-cap value (MAX_DISCOVERED_VALUE_BYTES is 16 KiB), never a real setting.
const BIG_VALUE = 'x'.repeat(20_000);

function makeDb() {
  const db = new Database(':memory:');
  db.exec(POOL_CONFIG_REGISTERS_DDL);
  return db;
}

function rowOf(node, key) {
  return node.db.prepare('SELECT * FROM pool_config_registers WHERE key = ?').get(key) || null;
}

// One in-process node over the REAL registry: the adapters carry the v2 discovery face, so a discovered
// key can be seeded into the store (`discover` lists it, `store` holds its value). `log` is capturing in
// the logging case.
function makeNode({
  instanceId, hub = false, members = [], discover = {}, store: seedStore = null,
  now = () => T0, forward, log = SILENT_LOG,
} = {}) {
  const db = makeDb();
  const store = new Map(seedStore ? Object.entries(seedStore) : []);
  const adapters = {
    read: async (entry) => (store.has(entry.key) ? store.get(entry.key) : null),
    apply: async (entry, value) => { store.set(entry.key, value); },
    clear: async (entry) => { store.set(entry.key, null); },
    listCtmSettings: async () => discover.ctmSettings || [],
    memdaKv: { list: async () => discover.memdaKv || [] },
  };
  const pool = createPoolConfig({
    db, registry, adapters, selfInstanceId: instanceId,
    machineRows: () => (hub ? members : []), forward, now, log,
  });
  return { instanceId, db, store, pool };
}

// A forward that serves the member through the production GET /api/pool/config response (lib/pool-config-snapshot-response.js, which the route calls), so the ETag the hub
// stores is the one production would see.
function routeForward(memberPool, calls = []) {
  return async ({ machine, pathname, method, ifNoneMatch, purpose }) => {
    calls.push({ instanceId: machine && machine.instanceId, pathname, method, ifNoneMatch: ifNoneMatch || '', purpose });
    const req = { method, headers: ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {} };
    const out = { status: 0, headers: {}, body: '' };
    const res = {
      writeHead(status, headers) { out.status = status; out.headers = headers || {}; },
      end(body) { out.body = body ? String(body) : ''; },
    };
    await sendPoolConfigSnapshot(req, res, memberPool.snapshot());
    return { ok: true, status: out.status, text: out.body, ...(out.headers.ETag ? { etag: out.headers.ETag } : {}) };
  };
}

// One real GET /api/pool/config against `poolInstance`, with an optional If-None-Match.
async function getViaRoute(poolInstance, ifNoneMatch = '') {
  const req = { method: 'GET', headers: ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {} };
  const out = { status: 0, headers: {}, body: '' };
  const res = {
    writeHead(status, headers) { out.status = status; out.headers = headers || {}; },
    end(body) { out.body = body ? String(body) : ''; },
  };
  await sendPoolConfigSnapshot(req, res, poolInstance.snapshot());
  return { status: out.status, etag: out.headers.ETag, body: out.body };
}

describe('a no-op status write must not touch the row', () => {
  test('re-evaluating an unchanged unservable/value_too_large row leaves updated_at alone', async () => {
    const node = makeNode({
      instanceId: 'box-a',
      discover: { ctmSettings: ['zz_big'], memdaKv: [] },
      store: { 'ctm.zz_big': BIG_VALUE },
    });

    await node.pool.tickLocal();
    const first = rowOf(node, 'ctm.zz_big');
    assert.equal(first.status, 'unservable', 'the over-cap value is refused at capture');
    assert.equal(first.status_code, 'value_too_large');
    assert.equal(first.value_json, null, 'the oversized value never reaches value_json');

    // Poison the stamp: a write would replace it with datetime('now') and lose the sentinel (deterministic,
    // unlike comparing two now() values inside one second — the same trick pool-config-capture.test.js uses).
    node.db.prepare('UPDATE pool_config_registers SET updated_at = ? WHERE key = ?').run('2000-01-01 00:00:00', 'ctm.zz_big');

    await node.pool.tickLocal(); // the same over-cap value: a pure no-op sweep
    const after = rowOf(node, 'ctm.zz_big');
    assert.equal(after.updated_at, '2000-01-01 00:00:00', 'the no-op sweep did not bump updated_at');
    assert.equal(after.status, 'unservable');
    assert.equal(after.status_code, 'value_too_large');
  });

  test('a REAL status change still moves updated_at', async () => {
    const node = makeNode({
      instanceId: 'box-a',
      discover: { ctmSettings: ['zz_big'], memdaKv: [] },
      store: { 'ctm.zz_big': BIG_VALUE },
    });

    await node.pool.tickLocal();
    assert.equal(rowOf(node, 'ctm.zz_big').status, 'unservable');
    node.db.prepare('UPDATE pool_config_registers SET updated_at = ? WHERE key = ?').run('2000-01-01 00:00:00', 'ctm.zz_big');

    node.store.set('ctm.zz_big', 'small enough'); // now within the cap: a real status change
    await node.pool.tickLocal();
    const after = rowOf(node, 'ctm.zz_big');
    assert.equal(after.status, 'served', 'the row really changed status');
    assert.notEqual(after.updated_at, '2000-01-01 00:00:00', 'a real status change bumps updated_at');
  });

  // The same rule at the OVERRIDE writer (`_upsertOverride`'s DO UPDATE predicate) — related_sites
  // flagged its caller, `setOverride` (lib/pool-config.js), which re-reads the row afterwards.
  test('re-setting the SAME override writes nothing; a different value still writes', async () => {
    const node = makeNode({ instanceId: 'box-a' });
    const KEY = 'ctm.program_lane_suggestion';
    await node.pool.setOverride(KEY, { lane: 'pinned' });
    assert.equal(Number(rowOf(node, KEY).override), 1, 'the override row exists');
    node.db.prepare('UPDATE pool_config_registers SET updated_at = ? WHERE key = ?').run('2000-01-01 00:00:00', KEY);

    const same = await node.pool.setOverride(KEY, { lane: 'pinned' });
    assert.equal(rowOf(node, KEY).updated_at, '2000-01-01 00:00:00', 'an identical re-set wrote nothing');
    assert.equal(JSON.parse(rowOf(node, KEY).override_json).lane, 'pinned');
    assert.equal(same.override, 1, 'the returned register is unchanged and still the override');

    const changed = await node.pool.setOverride(KEY, { lane: 'other' });
    assert.notEqual(rowOf(node, KEY).updated_at, '2000-01-01 00:00:00', 'a different override still writes');
    assert.equal(changed.override_value.lane, 'other');
  });
});

describe('a volatile readAt must not feed the validator', () => {
  test('two reads that differ only in members[].readAt share one ETag; the second GET is a 304', async () => {
    const member = makeNode({ instanceId: 'box-s', now: () => T0 });
    member.store.set('ctm.program_lane_suggestion', { lane: 'member' });
    await member.pool.tickLocal();

    let clock = T0;
    const hub = makeNode({
      instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-s' }],
      now: () => clock, forward: routeForward(member.pool),
    });

    await hub.pool.sweepMembers();
    const first = await getViaRoute(hub.pool);
    assert.equal(first.status, 200);
    assert.match(String(first.etag), /^"[0-9a-f]{16}"$/, 'a strong sha256 ETag, 16 hex');

    clock += 15_000; // the hub's next 15 s sweep: the ONLY thing that moves is readAt
    await hub.pool.sweepMembers();
    const second = await getViaRoute(hub.pool);

    const a = JSON.parse(first.body);
    const b = JSON.parse(second.body);
    assert.equal(a.members[0].readAt, T0, 'the first body carries readAt');
    assert.equal(b.members[0].readAt, T0 + 15_000, 'the second carries the moved readAt');
    assert.notEqual(first.body, second.body, 'CONTROL: the raw bodies really do differ');
    assert.notEqual(computeJsonEtag(first.body), computeJsonEtag(second.body), 'CONTROL: hashing the raw body would churn');
    assert.equal(second.etag, first.etag, 'the served ETag ignores members[].readAt');

    // The only difference between the two bodies is readAt — strip it and they are byte-identical content.
    delete a.members[0].readAt;
    delete b.members[0].readAt;
    assert.deepEqual(a, b, 'the two snapshots differ only in members[].readAt');

    const conditional = await getViaRoute(hub.pool, second.etag);
    assert.equal(conditional.status, 304, 'the conditional GET is answered 304');
    assert.equal(conditional.body, '', 'a 304 carries no body');
    assert.equal(conditional.etag, second.etag);

    // A non-member change still moves the tag (the stripping is narrow, not a blanket freeze).
    member.store.set('ctm.program_lane_suggestion', { lane: 'member-2' });
    await member.pool.tickLocal();
    clock += 15_000;
    await hub.pool.sweepMembers();
    const third = await getViaRoute(hub.pool);
    assert.notEqual(third.etag, second.etag, 'a real register change moves the ETag');
  });
});

describe('a missed validator is observable', () => {
  test('a 200 with no ETag logs one line per transition, not one per tick', async () => {
    const warns = [];
    const log = { warn: (message) => warns.push(String(message)), info() {}, error() {} };
    const member = makeNode({ instanceId: 'box-s', now: () => T0 });
    member.store.set('ctm.program_lane_suggestion', { lane: 'member' });
    await member.pool.tickLocal();

    // A member build that answers 200 with no ETag at all — the regression this line exists to surface.
    // `mode` flips the SAME hub between a validator and none, so recovery and re-miss are provable.
    let mode = 'missing';
    const forward = async () => {
      const base = { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify(member.pool.snapshot()) };
      return mode === 'missing' ? base : { ...base, etag: '"deadbeefdeadbeef"' };
    };
    let clock = T0;
    const hub = makeNode({
      instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-s' }],
      now: () => clock, forward, log,
    });

    const missing = () => warns.filter((line) => line.includes('[pool-config] validator missing'));
    for (let i = 0; i < 3; i += 1) {
      await hub.pool.sweepMembers();
      clock += 15_000;
    }
    assert.equal(missing().length, 1, 'one line for the whole missing streak, never one per tick');
    assert.equal(missing()[0], '[pool-config] validator missing machine=box-s status=200');

    mode = 'validator';
    await hub.pool.sweepMembers();
    assert.equal(missing().length, 1, 'a 200 WITH an ETag logs nothing — and clears the missing state');

    mode = 'missing';
    await hub.pool.sweepMembers();
    assert.equal(missing().length, 2, 'a later miss is a NEW transition, so it logs once more');
  });

  // The failure paths around the reporting call — an ordinary failed read must NOT become log noise, and
  // the 304 restructure must not have moved the "active read" cases off their old behaviour.
  test('a failed read or a non-200 logs nothing; a 304 with no held validator is still a 502', async () => {
    const warns = [];
    const log = { warn: (m) => warns.push(String(m)), info() {}, error() {} };
    const missing = () => warns.filter((line) => line.includes('[pool-config] validator missing'));
    let reply = { ok: false, code: 'machine_unreachable' };
    const hub = makeNode({
      instanceId: 'hub-h', hub: true, members: [{ instanceId: 'box-s' }],
      now: () => T0, forward: async () => reply, log,
    });

    await hub.pool.sweepMembers(); // ok:false — a failed read
    reply = { ok: true, status: 500, text: 'boom' };
    await hub.pool.sweepMembers(); // a non-200
    assert.equal(missing().length, 0, 'a failed/non-200 read stays silent');

    reply = { ok: true, status: 304, etag: '"deadbeefdeadbeef"' };
    await hub.pool.sweepMembers(); // a 304 we never asked for (no held validator)
    assert.equal(missing().length, 0, 'a 304 is not a missing validator');
    const view = hub.pool.snapshot().members[0];
    assert.equal(view.reachable, false, 'a 304 with nothing held still reads as a failed member');
    assert.ok(
      warns.some((line) => line.includes('http_502')),
      'the unheld 304 is reported as its own failure, exactly as before',
    );
  });

  test('a NON-hub body (no members) keeps the plain content tag, and a real change still moves it', async () => {
    const box = makeNode({ instanceId: 'box-a' });
    box.store.set('ctm.program_lane_suggestion', { lane: 'one' });
    await box.pool.tickLocal();

    const first = await getViaRoute(box.pool);
    assert.equal('members' in JSON.parse(first.body), false, 'a box carries no members array');
    assert.equal(first.etag, computeJsonEtag(first.body), 'with no members the tag is the body hash');

    await box.pool.tickLocal(); // a no-op tick
    const second = await getViaRoute(box.pool);
    assert.equal(second.etag, first.etag, 'an unchanged box body re-validates');

    box.store.set('ctm.program_lane_suggestion', { lane: 'two' });
    await box.pool.tickLocal();
    const third = await getViaRoute(box.pool);
    assert.notEqual(third.etag, first.etag, 'a real value change moves the tag');
  });
});
}

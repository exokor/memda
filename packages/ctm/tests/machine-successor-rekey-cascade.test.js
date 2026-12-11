'use strict';

// F9: a re-keyed machine id leaves NO rows under the dead id.
//
// When a peer re-mints its instance id after a data-dir move, `rekeyMachineRow` moved only the
// `machines` row, so every OTHER machine-keyed store kept the old id —
// * core.db `session_group_members.machine` still named the OLD id (group membership draws a box
// twice), and
// * `<data>/remote-catalog-last-good.json` still held a `machines` entry under the OLD id beside the
// NEW one (the computers filter and the session list read both keys).
//
// This file pins the cascade: the SQL part (`session_group_members`, merged on conflict) runs inside
// ONE transaction, the catalog JSON is rewritten (temp + rename) after it, and a proof that fails
// changes NOTHING. The pure verdict (`successorVerdict`) is untouched and pinned by
// tests/machine-registry-lan-repin.test.js.
//
// Tier: unit. The real writer runs over the temp-db helper (exactly as the pin test in
// tests/machine-registry-lan-repin.test.js does); the data dir is the clone dir, so no real
// `~/.memda/data` file is ever read or written.

// @test-inputs: ../lib/machine-successor.js ../lib/instance-id-shape.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/machine-registry.js ../lib/migrations/v74-session-groups.js ../lib/member-peer-probe.js ../db.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const registry = require('../lib/machine-registry');
const {
  rekeyOrMismatch, rekeyMachineReferences, rekeyMachineRow, rollbackVerdict, isInstanceIdShape,
  rekeyOnReceive, rekeyOwnIdentity, reconcilePeers, announceSuccessor, successorVerdict,
  _resetSuccessorStateForTests,
} = require('../lib/machine-successor');
const continuity = require('../lib/machine-identity-continuity');
const { createMachinePool } = require('../lib/machine-pool');
const instanceShape = require('../lib/instance-id-shape');
const { ensureSessionGroups } = require('../lib/migrations/v74-session-groups');
const { withClonedDb } = require('./helpers/temp-db');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-registry-lan-repin.test.js
// does, so it adds no statically-resolvable require edge to this unit test.
const realDb = require(path.join(__dirname, '..', 'db.js'));

const OLD = 'ctm-hosta-3456';
const NEW = 'ctm-hosta-3456-abc123';
// The row's OWN address, https so accepts the proof (a pinned LAN TLS channel).
const URL = `https://${OLD}:3556`;
// A realistic 64-hex LAN TLS pin: refuses a row whose channel carries no pin.
const PIN = Object.freeze({ fingerprint: 'ab'.repeat(32), spki: 'cd'.repeat(32), urls: [URL] });
// A realistic Ed25519 SPKI is generated per test (`seedMachine`), never a literal: an invented
// base64 blob here would read as a committed key to the privacy scan.
const CATALOG_FILE = 'remote-catalog-last-good.json';

const LAST_GOOD_ROWS = (tag) => [{ id: `sess-${tag}-1`, label: `sess-${tag}-1`, type: 'pty', status: 'running' }];
const LAST_GOOD_NEW = { fetchedAt: 1_700_000_000_000, rows: LAST_GOOD_ROWS('new') };
const LAST_GOOD_OLD = { fetchedAt: 1_699_000_000_000, rows: LAST_GOOD_ROWS('old') };

/** The catalog file as the last-good store writes it (v1: `{ v, machines: { <id>: { fetchedAt, rows } } }`). */
function writeCatalog(dir, machines) {
  const filePath = path.join(dir, CATALOG_FILE);
  fs.writeFileSync(filePath, JSON.stringify({ v: 1, machines }), 'utf8');
  return filePath;
}

function readCatalog(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/** `_probeManifest`'s ok result: the box now names itself NEW, prior id OLD. Each caller supplies the
 * presented `peer.memberKey` (the real generated key, or a mismatched one for the refusal case). */
function probeNew(over = {}) {
  return {
    ok: true, instanceId: NEW, url: URL,
    identity: { priorInstanceId: OLD }, ...over,
  };
}

/** A pool double recording the membership rename (the re-key's other reference).*/
function poolDouble(initial = [OLD]) {
  let members = [...initial];
  const calls = [];
  return {
    calls,
    hasPool: () => true,
    members: () => [...members],
    async renameMember(fromId, toId) {
      calls.push([fromId, toId]);
      members = members.map((member) => (member === fromId ? toId : member));
      return [...members];
    },
  };
}

/** Seed one `session_group_members` row directly (the store's writer is not this file's subject). */
function seedMember(handle, machine, ctmSessionId, groupId = 'grp-1', position = 0) {
  ensureSessionGroups(handle);
  handle.prepare(
    'INSERT INTO session_group_members (machine, ctm_session_id, group_id, position, hlc) VALUES (?,?,?,?,?)',
  ).run(machine, ctmSessionId, groupId, position, `0000000000000${position}:0`);
}

function readMembers(handle, machine) {
  return handle.prepare('SELECT * FROM session_group_members WHERE machine = ?').all(machine);
}

/** The real member key the re-key compares against (`peerKeyOf(row)`). */
function memberKeyOf(row) {
  const { peerKeyOf } = require('../lib/member-peer-probe');
  return peerKeyOf(row);
}

function seedMachine(memberKey) {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const key = memberKey || publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  realDb.upsertMachineRow({
    instanceId: OLD, displayName: 'box-a', url: URL, urls: [URL], lanTls: { ...PIN }, peer: { memberKey: key },
  });
  return key;
}

/** A plain registry row (the refusal paths read only `instanceId` before they write). */
function machineRow(id) {
  return { instanceId: id, url: URL, urls: [URL], lanTls: { ...PIN } };
}

// ================================================================================================
// — the cascade: group membership moves, the stale catalog key is dropped
// ================================================================================================

test('a successor re-key moves session_group_members to NEW and drops the stale last-good key', async () => {
  await withClonedDb(async (db, dir) => {
    const key = seedMachine();
    const handle = realDb.getDomainDb('core');
    seedMember(handle, OLD, 'sess-live-1');
    const filePath = writeCatalog(dir, { [OLD]: LAST_GOOD_OLD, [NEW]: LAST_GOOD_NEW });

    const row = realDb.listMachineRows()[0];
    assert.equal(row.instanceId, OLD, 'fixture: the pinned row is under the OLD id');
    assert.equal(memberKeyOf(row), key, 'fixture: the row holds the real member key');

    const pool = poolDouble();
    const result = await rekeyOrMismatch(row, probeNew({ peer: { memberKey: key } }), URL, {
      deps: { db: realDb, machinePool: pool },
      dataDir: dir,
    });
    assert.equal(result.ok, true, 'the proof re-keyed the row');
    assert.equal(result.renamedFrom, OLD);

    // Exactly ONE machines row, under NEW.
    const machines = registry.listMachines({ db: realDb }).machines;
    assert.equal(machines.length, 1, 'the computers list holds exactly one entry for the machine');
    assert.equal(machines[0].instanceId, NEW, 'and it is the successor id');

    // No row anywhere under OLD.
    assert.equal(realDb.listMachineRows().some((m) => m.instanceId === OLD), false, 'no machines row under OLD');
    assert.deepEqual(readMembers(handle, OLD), [], 'no session_group_members row under OLD');
    // The group member moved to NEW.
    assert.deepEqual(readMembers(handle, NEW).map((m) => [m.machine, m.ctm_session_id]), [[NEW, 'sess-live-1']]);

    // The catalog has no OLD key, and NEW's entry is untouched.
    const catalog = readCatalog(filePath);
    assert.equal(Object.prototype.hasOwnProperty.call(catalog.machines, OLD), false, 'the stale catalog key is gone');
    assert.deepEqual(catalog.machines[NEW], LAST_GOOD_NEW, "NEW's catalog entry is byte-identical");
    assert.deepEqual(Object.keys(catalog.machines), [NEW], 'only the successor id remains');

    assert.deepEqual(pool.members(), [NEW], 'the pool membership renamed in place');
  });
});

// ================================================================================================
// — the conflict case: a member row already under NEW is kept once (merge, never duplicate)
// ================================================================================================

test('a group member already under NEW is kept once after the merge (no duplicate)', async () => {
  await withClonedDb(async (db, dir) => {
    const key = seedMachine();
    const handle = realDb.getDomainDb('core');
    // The SAME session id is stored under BOTH ids (the successor row arrived first).
    seedMember(handle, OLD, 'sess-live-1', 'grp-old', 0);
    seedMember(handle, NEW, 'sess-live-1', 'grp-new', 0);
    // A second session lives only under OLD and must MOVE.
    seedMember(handle, OLD, 'sess-live-2', 'grp-old', 1);
    writeCatalog(dir, { [NEW]: LAST_GOOD_NEW });

    const row = realDb.listMachineRows()[0];
    const result = await rekeyOrMismatch(row, probeNew({ peer: { memberKey: key } }), URL, {
      deps: { db: realDb, machinePool: poolDouble() },
      dataDir: dir,
    });
    assert.equal(result.ok, true);

    const underNew = readMembers(handle, NEW);
    assert.equal(underNew.length, 2, 'exactly two member rows survive under NEW');
    assert.deepEqual(
      underNew.map((m) => m.ctm_session_id).sort(),
      ['sess-live-1', 'sess-live-2'],
      'the shared id is stored once and the OLD-only id moved',
    );
    assert.equal(readMembers(handle, OLD).length, 0, 'no member row is left under OLD');
    // The NEW row wins the merge for the shared id.
    assert.equal(underNew.find((m) => m.ctm_session_id === 'sess-live-1').group_id, 'grp-new', 'the existing NEW row wins the merge');
  });
});

// ================================================================================================
// A proof that fails changes nothing (the refusals)
// ================================================================================================

test('a rejected successor proof leaves machines, group membership and the catalog untouched', async () => {
  await withClonedDb(async (db, dir) => {
    const key = seedMachine();
    const handle = realDb.getDomainDb('core');
    seedMember(handle, OLD, 'sess-live-1');
    const filePath = writeCatalog(dir, { [OLD]: LAST_GOOD_OLD, [NEW]: LAST_GOOD_NEW });
    const beforeMembers = readMembers(handle, OLD);

    const row = realDb.listMachineRows()[0];
    // A DIFFERENT member key: refuses (key_mismatch), so no write may run.
    const result = await rekeyOrMismatch(row, probeNew({ peer: { memberKey: 'OTHERKEY' } }), URL, {
      deps: { db: realDb, machinePool: poolDouble() },
      dataDir: dir,
    });
    assert.equal(result.ok, false, 'the proof was refused');
    assert.equal(result.code, 'machine_identity_mismatch');
    assert.equal(result.detail, 'key_mismatch');

    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId), [OLD], 'the machines row is unchanged');
    assert.deepEqual(readMembers(handle, OLD), beforeMembers, 'the group membership is unchanged');
    assert.deepEqual(readCatalog(filePath), { v: 1, machines: { [OLD]: LAST_GOOD_OLD, [NEW]: LAST_GOOD_NEW } }, 'the catalog is unchanged');
  });
});

// ================================================================================================
// — the exported seam (the installer's repair path reuses THIS for a box's own re-mint)
// ================================================================================================

test('rekeyMachineReferences re-keys the group table and drops the catalog key in one call', async () => {
  await withClonedDb(async (db, dir) => {
    const handle = realDb.getDomainDb('core');
    seedMember(handle, OLD, 'sess-live-1');
    const filePath = writeCatalog(dir, { [OLD]: LAST_GOOD_OLD, [NEW]: LAST_GOOD_NEW });

    const result = await rekeyMachineReferences({ db: realDb, dataDir: dir, fromId: OLD, toId: NEW });
    assert.deepEqual(result.tables, { session_group_members: 1 }, 'one member row was re-keyed');
    assert.equal(result.catalog, 'dropped', 'the stale catalog key was dropped');
    assert.deepEqual(readMembers(handle, OLD), []);
    assert.deepEqual(readMembers(handle, NEW).map((m) => m.ctm_session_id), ['sess-live-1']);
    assert.equal(Object.prototype.hasOwnProperty.call(readCatalog(filePath).machines, OLD), false);

    // A second run is inert: no OLD key, no OLD rows -> nothing to do.
    const again = await rekeyMachineReferences({ db: realDb, dataDir: dir, fromId: OLD, toId: NEW });
    assert.deepEqual(again.tables, { session_group_members: 0 }, 'no member rows left to re-key');
    assert.equal(again.catalog, 'absent', 'no stale catalog key remains');
  });
});

test('rekeyMachineReferences with a missing catalog file reports absent and never throws', async () => {
  await withClonedDb(async (db, dir) => {
    const result = await rekeyMachineReferences({ db: realDb, dataDir: dir, fromId: OLD, toId: NEW });
    assert.equal(result.catalog, 'absent', 'a missing catalog is not an error');
    assert.deepEqual(result.tables, { session_group_members: 0 }, 'no group table rows to move');
  });
});

// ================================================================================================
// Every successor writer refuses a member-key-shaped id (a false
// successor), and the row writer's normalisation is real
// ================================================================================================
//
// A key id equal to a member's own
// Ed25519 key (`MCowBQYDK2Vw…`) must never rename a box's row. The grammar lives in
// lib/machine-successor.js `isInstanceIdShape`; the two leaf writers RE-SPELL it (importing would close
// a lib/** cycle, dependency-lint ceiling 0), so this section pins all three behaviorally. The key is
// GENERATED, never a literal: an invented base64 blob would read as a committed key to the privacy scan.

/** A freshly generated Ed25519 SPKI member key (base64) — used by both blocks below. */
function freshKey() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

const VALID_ID = 'ctm-host-3456';

test('isInstanceIdShape accepts a well-formed id and rejects a member-key-shaped one', () => {
  const key = freshKey();
  assert.equal(key.startsWith('MCowBQYDK2Vw'), true, 'fixture: the generated SPKI carries the prefix');
  assert.equal(isInstanceIdShape(VALID_ID), true, 'a normal instance id passes');
  assert.equal(isInstanceIdShape(OLD), true, 'and so does another ordinary id');
  assert.equal(isInstanceIdShape(key), false, 'the Ed25519 SPKI prefix is refused');
  // The base64url form spells the same prefix, so it is refused identically.
  const url = key.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(isInstanceIdShape(url), false, 'the base64url spelling is refused too');
  assert.equal(isInstanceIdShape(VALID_ID, { memberKeys: [VALID_ID] }), false, 'a key exactly equal to the id is refused');
  assert.equal(isInstanceIdShape(VALID_ID, { memberKeys: [key] }), true, 'an unrelated member key is not this id');
  assert.equal(isInstanceIdShape(''), false, 'the empty id is refused');
  assert.equal(isInstanceIdShape('has space'), false, 'whitespace fails the grammar');
  assert.equal(isInstanceIdShape(42), false, 'a non-string is refused');
  assert.equal(isInstanceIdShape(`${'a'.repeat(161)}`), false, 'an over-long id is refused');
});

test('rekeyMachineRow refuses a member-key-shaped successor and writes nothing', async () => {
  const key = freshKey();
  const calls = [];
  const result = await rekeyMachineRow(OLD, key, {
    row: { instanceId: OLD },
    upsertRow: async () => { calls.push('upsert'); },
    deleteRow: async () => { calls.push('delete'); },
    renameMember: async () => { calls.push('member'); },
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'successor_id_malformed');
  assert.deepEqual(calls, [], 'a refused re-key runs no writer');
  // A well-formed successor still passes the guard (and reaches the writers).
  const ok = await rekeyMachineRow(OLD, VALID_ID, { row: { instanceId: OLD }, upsertRow: async () => { calls.push('upsert'); }, deleteRow: async () => { calls.push('delete'); } });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(calls, ['upsert', 'delete']);
});

test('recordAlias refuses a member-key-shaped successor (re-spelled predicate) and writes nothing', async () => {
  const key = freshKey();
  const ops = [];
  const db = { hubRoleStoreMutate: async (op) => { ops.push(op); return { ok: true, aliases: [] }; } };
  await assert.rejects(
    () => continuity.recordAlias({ priorId: OLD, successorId: key, proof: 'receive', db }),
    (error) => error && error.code === 'alias_invalid',
    'the alias write is refused with alias_invalid',
  );
  assert.deepEqual(ops, [], 'the refused alias wrote nothing to the store');
  // The same call with a well-formed successor reaches the store.
  const result = await continuity.recordAlias({ priorId: OLD, successorId: VALID_ID, proof: 'receive', db });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(ops, ['aliasRecord', 'aliasList', 'successorRekey'], 'the valid alias runs the store ops');
});

test('machine-pool renameMember refuses a member-key-shaped successor (re-spelled predicate)', async () => {
  const key = freshKey();
  const files = new Map();
  const store = {
    readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); },
    writeFileAtomic: async (p, data) => { files.set(p, String(data)); },
  };
  const pool = createMachinePool({ ...store, now: () => 1_700_000_000_000 });
  await pool.load();
  await pool.ensurePool();
  await pool.setMembers([OLD]);
  assert.deepEqual(pool.members(), [OLD], 'fixture: the pool holds the member');

  await assert.rejects(
    () => pool.renameMember(OLD, key),
    (error) => error && error.code === 'successor_id_malformed',
    'the pool rename is refused with successor_id_malformed',
  );
  assert.deepEqual(pool.members(), [OLD], 'the refused rename wrote no membership');

  // A well-formed successor renames the membership through the same write.
  const renamed = await pool.renameMember(OLD, VALID_ID);
  assert.deepEqual(renamed, [VALID_ID], 'the valid successor renames the membership');
});

// ================================================================================================
// The PROBE-side rollback of a FALSE successor
// ================================================================================================
//
// The false state: the `machines` row is keyed by the peer's member key in
// base64url, a `receive` alias runs from the real id to the key (standard base64), the pool member is
// under the key id, and the trust entry is still under the real id. The peer answers its REAL id over the
// same pinned channel with the same key, so `successorVerdict` refuses `no_lineage` (its manifest never
// names the key id as a prior) — and `rollbackVerdict` heals the row, membership and trust, retracts the
// false alias, and logs `outcome=rolled_back`.

const REAL = 'ctm-host-3456';
// The false row's own address (https, so the pinned-channel proof applies) and a realistic pin.
const FALSE_URL = 'https://198.51.100.43:3466';
const FALSE_PIN = Object.freeze({ fingerprint: 'ef'.repeat(32), spki: '12'.repeat(32), urls: [FALSE_URL] });

/** RFC 4648 base64url of `value` — the spelling a `machines` row stores for a key id. */
function b64url(value) { return String(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

/** A realistic Ed25519 member key (standard base64, starts `MCowBQYDK2Vw`) — generated, never literal. */
function generatedMemberKey() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

/** The id the `machines` row writer STORES for a member key: `upsertMachineRow` runs every id through
 * `_hostedToken` (`instanceShape.normalizedMachineRowId`), which collapses runs of `-` and trims an
 * edge `-`. A generated key's base64url spelling therefore differs from the stored id whenever it
 * contains `--` (or ends in `-`). Seed and
 * look the row up by THIS value; the raw `b64url(key)` is only a spelling, never the stored id. */
function storedKeyId(keyStd) {
  return instanceShape.normalizedMachineRowId(b64url(keyStd));
}

/** Seed the false state: row under the key id (base64url as the writer stores it), receive
 * alias real->key (base64). `keyUrl` is the STORED id (`storedKeyId`), not the raw spelling. */
function seedFalseState(keyStd) {
  const keyUrl = storedKeyId(keyStd);
  realDb.upsertMachineRow({
    instanceId: keyUrl, displayName: 'box-a', url: FALSE_URL, urls: [FALSE_URL],
    lanTls: { ...FALSE_PIN }, peer: { memberKey: keyStd },
  });
  // The durable false edge is seeded RAW, not through `hubRoleStoreMutate('aliasRecord')`: the merged
  // store carries main's backstop, which REFUSES a member-key-shaped successorId
  // (`alias_invalid`, hub-role-store.js `_successorLooksLikeMemberKey`) — the last line of defence the
  // heal now relies on. The damage was left by a writer that predates the guard, so the test
  // reproduces the pre-guard state directly, exactly as tests-integration/pool-identity-false-successor.test.js
  // seeds. Only the successor-side WRITE is guarded; `aliasList`/`aliasDrop` still read/delete this row.
  realDb.getDomainDb('core')
    .prepare('INSERT OR REPLACE INTO machine_id_aliases (prior_id, successor_id, proof, proven_at) VALUES (?, ?, ?, ?)')
    .run(REAL, keyStd, 'receive', 5);
  return keyUrl;
}

/** A probe answering the REAL id over the false row's url, presenting `key` as its member key. */
function probeRealId(key, over = {}) {
  return { ok: true, instanceId: REAL, url: FALSE_URL, peer: { memberKey: key }, ...over };
}

/** A trust-store double: the entry under `realId` is the only grant; a rename moves it if named. */
function trustDouble(initial = [REAL]) {
  let keys = [...initial];
  const calls = [];
  return {
    calls,
    keys: () => [...keys],
    async renameTrustEntry(fromId, toId) { calls.push([fromId, toId]); keys = keys.map((k) => (k === fromId ? toId : k)); },
  };
}

/** The real db module with ONE hub-role op overridden (or made to throw) — for the added failure paths.
 * Only the four methods the probe path actually reaches are delegated; the cascade's core handle is
 * absent here on purpose (`_resolveCoreDb` returns null), so these tests judge the alias faults alone. */
function surfaceOver(realDbModule, overrides = {}) {
  return {
    listMachineRows: (...a) => realDbModule.listMachineRows(...a),
    upsertMachineRow: (...a) => realDbModule.upsertMachineRow(...a),
    deleteMachineRow: (...a) => realDbModule.deleteMachineRow(...a),
    hubRoleStoreMutate: (op, args) => (overrides[op] ? overrides[op](args) : realDbModule.hubRoleStoreMutate(op, args)),
  };
}

test('a no_lineage probe over the pinned channel rolls a false receive re-key back', async () => {
  await withClonedDb(async (db, dir) => {
    const key = generatedMemberKey();
    const keyUrl = seedFalseState(key);
    const row = realDb.listMachineRows()[0];
    assert.equal(row.instanceId, keyUrl, 'fixture: the row is pinned under the key id (base64url)');

    const pool = poolDouble([keyUrl]);
    const trust = trustDouble([REAL]);
    const logs = [];
    const result = await rekeyOrMismatch(row, probeRealId(key), FALSE_URL, {
      deps: { db: realDb, machinePool: pool }, dataDir: dir,
      renameTrustEntry: trust.renameTrustEntry, log: (line) => logs.push(line),
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.rolledBack, true, 'the probe reports the rollback');
    assert.equal(result.renamedFrom, keyUrl, 'renamedFrom names the false id');
    assert.equal(result.instanceId, REAL, 'and the probe feeds the normal ok path as the REAL id');

    // The machines row is back to the real id, and only that row remains.
    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId), [REAL]);
    // The pool member is back.
    assert.deepEqual(pool.members(), [REAL], 'the pool membership rolled back');
    // The trust entry was never moved (it was already under the real id).
    assert.deepEqual(trust.keys(), [REAL], 'the trust entry is under the real id');
    assert.deepEqual(trust.calls, [[keyUrl, REAL]], 'the trust rename was attempted in the rollback direction');
    // The false alias row is gone; the key id is now a PRIOR of the real id (the accepted direction).
    const aliases = realDb.hubRoleStoreMutate('aliasList', {}).aliases;
    assert.equal(aliases.some((a) => a.priorId === REAL && a.successorId === key), false, 'the false edge is retracted');
    assert.equal(aliases.some((a) => a.priorId === keyUrl && a.successorId === REAL), true, 'the key id is a PRIOR of the real id');
    // The exact rollback line.
    assert.deepEqual(logs, [`[machine-relearn] machine=${keyUrl} outcome=rolled_back restored=${REAL} via=probe`]);
  });
});

test('after the heal canonicalMachineId(realId) === realId', async () => {
  await withClonedDb(async (db, dir) => {
    const key = generatedMemberKey();
    const keyUrl = seedFalseState(key);
    const row = realDb.listMachineRows()[0];
    const result = await rekeyOrMismatch(row, probeRealId(key), FALSE_URL, {
      deps: { db: realDb, machinePool: poolDouble([keyUrl]) }, dataDir: dir,
    });
    assert.equal(result.ok, true);

    // The rolled-back probe feeds the SAME ok path a forward re-key feeds, so the probe-ok
    // writes land under the REAL id. lib/machine-registry/parts/01-probe-agent.js:1114 swaps
    // `machine.instanceId` to `probeOut.instanceId` whenever the probe carries `renamedFrom`, and the
    // health walk below writes `recordMachineProbe(machine.instanceId, { lastSeenAt: now, health:
    // 'reachable' })` (:1211, :1226) — the hook the forward case already asserts in
    // tests/machine-registry-lan-repin.test.js:982.
    assert.equal(result.renamedFrom, keyUrl, 'the walk swaps the row id because the probe carries renamedFrom');
    assert.equal(result.instanceId, REAL, 'and the swap target is the real id, so last_seen_at/health land there');

    // A cold reader (a restarted process) loads the durable alias rows and sees the real id as current.
    continuity._resetForTests();
    await continuity.refreshAliasMirror({ db: realDb });
    assert.equal(continuity.canonicalMachineId(REAL), REAL, 'the real id is nobody\'s prior again');
    assert.equal(continuity.canonicalMachineId(keyUrl), REAL, 'and the false id resolves to the real one');
  });
});

test('a probe with a different member key rolls nothing back', async () => {
  await withClonedDb(async (db, dir) => {
    const key = generatedMemberKey();
    const keyUrl = seedFalseState(key);
    const row = realDb.listMachineRows()[0];
    const pool = poolDouble([keyUrl]);
    const aliasesBefore = realDb.hubRoleStoreMutate('aliasList', {}).aliases;

    const result = await rekeyOrMismatch(row, probeRealId('OTHERKEY'), FALSE_URL, {
      deps: { db: realDb, machinePool: pool }, dataDir: dir,
    });
    assert.equal(result.ok, false, 'a mismatched key is not a proof');
    assert.equal(result.code, 'machine_identity_mismatch');
    // `successorVerdict`'s own check fails FIRST (the presented key is not the row's stored key), so
    // the reason is `key_mismatch` — the rollback rule is never reached, which is the point of.
    assert.equal(result.detail, 'key_mismatch', 'the refusal is the pre-existing key_mismatch verdict');

    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId), [keyUrl], 'the row is unchanged');
    assert.deepEqual(pool.members(), [keyUrl], 'the membership is unchanged');
    assert.deepEqual(realDb.hubRoleStoreMutate('aliasList', {}).aliases, aliasesBefore, 'the alias is unchanged');
  });
});

test('a genuine probe/owner alias with an instance-shaped row id is never rolled back', () => {
  const key = generatedMemberKey();
  const row = { instanceId: 'ctm-genuine-old', lanTls: { ...FALSE_PIN } };
  const probe = { ok: true, instanceId: 'ctm-genuine-new', peer: { memberKey: key } };
  for (const proof of ['probe', 'owner', 'self']) {
    assert.deepEqual(
      rollbackVerdict(row, probe, {
        url: FALSE_URL, storedKey: key, aliasFor: () => ({ successorId: 'ctm-genuine-old', proof }),
      }),
      { ok: false, reason: 'no_false_alias' },
      `a ${proof} proof is a genuine re-key and stays`,
    );
  }
  // The same pair with a `receive` proof IS the false successor and rolls back.
  assert.deepEqual(
    rollbackVerdict(row, probe, {
      url: FALSE_URL, storedKey: key, aliasFor: () => ({ successorId: 'ctm-genuine-old', proof: 'receive' }),
    }),
    { ok: true, restoreId: 'ctm-genuine-new' },
  );
});

test('rollbackVerdict names not_ok / unpinned_channel / key_mismatch in order', () => {
  const key = generatedMemberKey();
  const row = { instanceId: b64url(key), lanTls: { ...FALSE_PIN } };
  // not_ok: a failed read, or the row's own id (the ordinary success path, never a rollback).
  assert.deepEqual(rollbackVerdict(row, { ok: false }, { url: FALSE_URL }), { ok: false, reason: 'not_ok' });
  assert.deepEqual(rollbackVerdict(row, { ok: true, instanceId: b64url(key) }, { url: FALSE_URL }), { ok: false, reason: 'not_ok' });
  // unpinned_channel: a plaintext dial is no proof.
  assert.deepEqual(
    rollbackVerdict(row, { ok: true, instanceId: 'ctm-real-1', peer: { memberKey: key } }, { url: 'http://198.51.100.43:3466', storedKey: key }),
    { ok: false, reason: 'unpinned_channel' },
  );
  // key_mismatch: the presented key is not the row's stored key.
  assert.deepEqual(
    rollbackVerdict(row, { ok: true, instanceId: 'ctm-real-1', peer: { memberKey: 'OTHERKEY' } }, { url: FALSE_URL, storedKey: key }),
    { ok: false, reason: 'key_mismatch' },
  );
});

test('a key-shaped row id heals even when no alias store is reachable (the shape fallback)', async () => {
  await withClonedDb(async () => {
    // Hermetic: forget any owner surface an earlier test remembered, so the shape fallback (not a stale
    // alias read) is what accepts here.
    continuity._resetForTests();
    const key = generatedMemberKey();
    const keyUrl = storedKeyId(key);
    realDb.upsertMachineRow({
      instanceId: keyUrl, displayName: 'box-a', url: FALSE_URL, urls: [FALSE_URL],
      lanTls: { ...FALSE_PIN }, peer: { memberKey: key },
    });
    // No alias row is seeded, and the db double exposes NO hubRoleStoreMutate (no alias read at all):
    // the key-shaped row id itself is the proof (`isInstanceIdShape(row.instanceId)` is false).
    const rows = new Map([[keyUrl, realDb.listMachineRows()[0]]]);
    const writes = [];
    const db = {
      listMachineRows: () => [...rows.values()].map((r) => ({ ...r })),
      async upsertMachineRow(row) { writes.push(['upsert', row.instanceId]); rows.set(row.instanceId, { ...row }); return 1; },
      async deleteMachineRow(id) { writes.push(['delete', id]); rows.delete(id); return 1; },
    };
    const row = db.listMachineRows()[0];
    const result = await rekeyOrMismatch(row, probeRealId(key), FALSE_URL, { deps: { db } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.rolledBack, true);
    assert.deepEqual(writes, [['upsert', REAL], ['delete', keyUrl]], 'the row moved back through the writer');
  });
});

test('an alias READ fault is absorbed — the shape fallback still accepts', async () => {
  await withClonedDb(async () => {
    continuity._resetForTests();
    const key = generatedMemberKey();
    const keyUrl = storedKeyId(key);
    realDb.upsertMachineRow({
      instanceId: keyUrl, displayName: 'box-a', url: FALSE_URL, urls: [FALSE_URL],
      lanTls: { ...FALSE_PIN }, peer: { memberKey: key },
    });
    // The store serves every op EXCEPT `aliasList`, which throws: `_readAliases` must swallow it (its
    // `/* expected: */` catch), name no alias, and let the key-shaped row id carry the proof.
    const db = surfaceOver(realDb, { aliasList: () => { throw new Error('alias read down'); } });
    const result = await rekeyOrMismatch(realDb.listMachineRows()[0], probeRealId(key), FALSE_URL, { deps: { db } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.rolledBack, true, 'a throwing alias read never blocks the heal');
    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId), [REAL]);
  });
});

test('a failing alias DROP is reported, never fatal — the store\'s own ID-FLAP delete still ends it', async () => {
  await withClonedDb(async (db, dir) => {
    continuity._resetForTests();
    const key = generatedMemberKey();
    const keyUrl = seedFalseState(key);
    const db2 = surfaceOver(realDb, { aliasDrop: () => { throw new Error('drop down'); } });
    const result = await rekeyOrMismatch(realDb.listMachineRows()[0], probeRealId(key), FALSE_URL, {
      deps: { db: db2, machinePool: poolDouble([keyUrl]) }, dataDir: dir,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.rolledBack, true, 'a throwing drop never blocks the heal');
    const aliases = realDb.hubRoleStoreMutate('aliasList', {}).aliases;
    assert.equal(aliases.some((a) => a.priorId === REAL && a.successorId === key), false,
      'the false edge is gone anyway — aliasRecord\'s ID-FLAP DELETE runs in the same transaction');
  });
});

test('with the flag OFF the rollback branch never runs (byte-for-byte today)', async () => {
  await withClonedDb(async (db, dir) => {
    const key = generatedMemberKey();
    const keyUrl = seedFalseState(key);
    const row = realDb.listMachineRows()[0];
    const result = await rekeyOrMismatch(row, probeRealId(key), FALSE_URL, {
      deps: { db: realDb, machinePool: poolDouble([keyUrl]) }, dataDir: dir,
      env: { CTM_MACHINE_SUCCESSOR_REKEY: '0' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.detail, undefined, 'flag off keeps the no-detail mismatch');
    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId), [keyUrl], 'nothing moved');
  });
});

// ================================================================================================
// The rollback MERGES when the real-id row already exists, and re-keys the pool member in
// EITHER base64 spelling
// ================================================================================================
//
// The store holds TWO `machines` rows for one box: the false row keyed by the member key (base64url,
// unreachable, last_seen 0) and the live row under the real id (reachable). The pool file lists the
// key in STANDARD base64 — not base64url — beside the real id. A probe of the false row answers the
// REAL id over the pinned channel with the same key, so `rollbackVerdict` accepts through the shape guard. The
// rollback must then (1) keep the LIVE row's fields (its equal-key MERGE, seen from the rollback
// side — not the false row's, which the old `renameMember`-only writer used to upsert over it) and
// (2) drop the key member in EITHER spelling while keeping the real member exactly once.

const REAL_URL = `https://${REAL}:3556`;

/** A pool over an injected store (no file), the way the machine-pool unit tests build one. */
function memoryPoolStore() {
  const files = new Map();
  return {
    files,
    readFile: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); },
    writeFileAtomic: async (p, data) => { files.set(p, String(data)); },
  };
}

test('a false row beside the LIVE real row merges onto it and clears the key member in either encoding', async () => {
  await withClonedDb(async (db, dir) => {
    const keyStd = generatedMemberKey();
    const keyUrl = storedKeyId(keyStd);
    // The FALSE row: keyed by the base64url key AS THE WRITER STORES IT, unreachable, never seen.
    realDb.upsertMachineRow({
      instanceId: keyUrl, displayName: 'box-a', url: FALSE_URL, urls: [FALSE_URL],
      lanTls: { ...FALSE_PIN }, peer: { memberKey: keyStd },
    });
    realDb.recordMachineProbe(keyUrl, { health: 'unreachable', lastSeenAt: 0, attemptAt: 1 });
    // The LIVE row under the real id, the SAME member key, reachable and seen.
    realDb.upsertMachineRow({
      instanceId: REAL, displayName: 'box-a', url: REAL_URL, urls: [REAL_URL],
      lanTls: { ...FALSE_PIN }, peer: { memberKey: keyStd },
    });
    realDb.recordMachineProbe(REAL, { health: 'reachable', lastSeenAt: 1_699_999_999_999, attemptAt: 2 });
    // No false `receive` edge: the key-shaped row id itself is the proof (the shape fallback).
    assert.equal(realDb.listMachineRows().length, 2, 'fixture: two rows describe the one box');

    // The pool keeps the key in STANDARD base64 — a DIFFERENT spelling from the row id (base64url).
    // `rekeyMachineRow` hands `replaceMember` the row's own
    // member key as well as the row id, so the member is cleared even when `_hostedToken` collapsed a
    // `-` run in the row id and the two spellings no longer line up under `toB64url` alone.
    const pool = createMachinePool({ ...memoryPoolStore(), now: () => 1_700_000_000_000 });
    await pool.load();
    await pool.ensurePool();
    await pool.setMembers([keyStd, REAL]);
    assert.deepEqual(pool.members(), [keyStd, REAL], 'fixture: the key and the real id are both members');

    const falseRow = realDb.listMachineRows().find((m) => m.instanceId === keyUrl);
    const logs = [];
    const result = await rekeyOrMismatch(falseRow, probeRealId(keyStd), FALSE_URL, {
      deps: { db: realDb, machinePool: pool }, dataDir: dir, log: (line) => logs.push(line),
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.rolledBack, true);
    assert.equal(result.renamedFrom, keyUrl, 'the false id is what moved');
    assert.equal(result.instanceId, REAL, 'and the probe feeds the ok path as the real id');

    // The false row is deleted; the LIVE real row is the only row and its fields are UNTOUCHED.
    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId), [REAL], 'only the real row survives');
    const live = realDb.listMachineRows()[0];
    assert.equal(live.url, REAL_URL, 'the live row keeps its own url (not the false row\'s)');
    assert.equal(live.health, 'reachable', 'the live row keeps its health');
    assert.equal(live.lastSeenAt, 1_699_999_999_999, 'the live row keeps its last_seen_at');

    // The pool holds the real id exactly once, with no key in either encoding.
    assert.deepEqual(pool.members(), [REAL], 'the pool member is the real id, exactly once');
    assert.equal(pool.members().some((m) => b64url(m) === b64url(keyStd)), false, 'no key member in either encoding');

    assert.deepEqual(logs, [`[machine-relearn] machine=${keyUrl} outcome=rolled_back restored=${REAL} via=probe`]);
  });
});

test('a real row with a DIFFERENT member key refuses the rollback and writes nothing', async () => {
  await withClonedDb(async (db, dir) => {
    const key = generatedMemberKey();
    const otherKey = generatedMemberKey();
    const keyUrl = storedKeyId(key);
    realDb.upsertMachineRow({
      instanceId: keyUrl, displayName: 'box-a', url: FALSE_URL, urls: [FALSE_URL],
      lanTls: { ...FALSE_PIN }, peer: { memberKey: key },
    });
    // A row under the REAL id carrying a DIFFERENT member key: the two rows are NOT the same machine.
    realDb.upsertMachineRow({
      instanceId: REAL, displayName: 'other box', url: REAL_URL, urls: [REAL_URL],
      lanTls: { ...FALSE_PIN }, peer: { memberKey: otherKey },
    });
    const pool = poolDouble([keyUrl]);
    const logs = [];
    const falseRow = realDb.listMachineRows().find((m) => m.instanceId === keyUrl);
    const result = await rekeyOrMismatch(falseRow, probeRealId(key), FALSE_URL, {
      deps: { db: realDb, machinePool: pool }, dataDir: dir, log: (line) => logs.push(line),
    });

    assert.equal(result.ok, false, 'a different-key row is not a merge');
    assert.equal(result.code, 'machine_identity_mismatch');
    assert.equal(result.detail, 'no_lineage', 'the pre-existing refusal reason is logged as today');

    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId).sort(), [REAL, keyUrl].sort(), 'no row moved');
    assert.equal(realDb.listMachineRows().find((m) => m.instanceId === REAL).peer.memberKey, otherKey, 'the real row is untouched');
    assert.deepEqual(pool.members(), [keyUrl], 'the pool membership is untouched');
    assert.deepEqual(logs, [`[machine-relearn] machine=${keyUrl} outcome=successor_refused reason=no_lineage`]);
  });
});

// --- the row's member key is handed to replaceMember too (the `-`-run collapse) ---------

test('rekeyMachineRow hands replaceMember the row member key, so a writer-normalised row id still matches', async () => {
  // No db: a writer double records the `fromIds`. `storedKeyId` is EXACTLY the id `upsertMachineRow`
  // stores, and it is key-shaped — so `rekeyMachineRow` takes the `replaceMember` branch. Handing it the
  // row's own member key alongside the row id lets a pool member kept in EITHER base64 spelling be matched
  // even when the writer collapsed a `-` run in the row id and `toB64url` alone no longer lines them up.
  const key = generatedMemberKey();
  const rowId = storedKeyId(key);
  const calls = [];
  const result = await rekeyMachineRow(rowId, 'ctm-real-1', {
    row: { instanceId: rowId, peer: { memberKey: key } },
    upsertRow: async () => 1,
    deleteRow: async () => 1,
    replaceMember: async (fromIds, toId) => { calls.push([fromIds, toId]); return [toId]; },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(calls, [[[rowId, key], 'ctm-real-1']], 'replaceMember is handed the row id AND the member key');
});

// --- replaceMember (the encoding-tolerant rename) --------------------------------------

test('replaceMember matches a member in EITHER base64 spelling, keeps toId once, and keeps the shape guard', async () => {
  const store = memoryPoolStore();
  const pool = createMachinePool({ ...store, now: () => 1_700_000_000_000 });
  await pool.load();
  await pool.ensurePool();
  // The two spellings a false re-key can leave in the pool file vs. the machines row: STANDARD base64
  // (with `+`, `/`, `=`) and its base64url form. An invented NON-key id — never a literal SPKI blob,
  // which would read as committed key material — exercises exactly the same normalisation.
  const std = 'Member+Key/Enc==';
  const url = std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.notEqual(std, url, 'fixture: the two spellings differ');

  // (1) the pool holds the STANDARD spelling; replaceMember is handed the base64url one — and `toId`
  // was already a member, so it must survive exactly once (no duplicate).
  await pool.setMembers([std, 'ctm-real-1']);
  assert.deepEqual(await pool.replaceMember([url], 'ctm-real-1'), ['ctm-real-1'],
    'the key member is dropped in either spelling and toId is kept exactly once');

  // (2) …and the reverse spelling, replacing a member nobody else holds.
  await pool.setMembers([url]);
  assert.deepEqual(await pool.replaceMember([std], 'ctm-real-2'), ['ctm-real-2']);

  // (3) an ORDINARY id renames exactly as `renameMember` does (single mapping, no duplicate).
  await pool.setMembers(['box-a', 'box-c']);
  assert.deepEqual(await pool.replaceMember(['box-a'], 'box-b'), ['box-b', 'box-c'], 'an ordinary id maps once');

  // (4) a fromId nobody holds changes nothing (the `renameMember` rule).
  assert.deepEqual(await pool.replaceMember(['nobody'], 'box-z'), ['box-b', 'box-c']);

  // (5) the shape guard on `to` is kept: a successor that is not an instance id is refused, nothing written.
  // (The SPKI-prefix half of the same `isInstanceIdShape` call is covered in this file; a key literal here would read as committed key
  // material to the privacy scan.)
  await assert.rejects(
    () => pool.replaceMember(['box-b'], std),
    (error) => error && error.code === 'successor_id_malformed',
    'replaceMember refuses a successor that is not an instance id',
  );
  assert.deepEqual(pool.members(), ['box-b', 'box-c'], 'the refused replace wrote no membership');
  assert.equal(store.files.size >= 1, true, 'fixture: the pool persisted');
});

test('normalizedMachineRowId IS the transform the REAL machines-row writer applies', async () => {
  await withClonedDb(async () => {
    const key = freshKey();
    realDb.upsertMachineRow({
      instanceId: key, displayName: 'box-a', url: 'http://box-a.invalid', urls: ['http://box-a.invalid'], peer: { memberKey: key },
    });
    const row = realDb.listMachineRows().find((m) => m.peer && m.peer.memberKey === key);
    assert.ok(row, 'fixture: the row was written');
    assert.doesNotMatch(row.instanceId, /[+/=]/, 'no raw base64 punctuation survives the write');
    assert.equal(row.instanceId, instanceShape.normalizedMachineRowId(key), 'the writer stored exactly normalizedMachineRowId(key)');
    // The reverse direction the repair relies on: deleteMachineRow normalises its OWN argument, so a
    // delete by the RAW key removes the `-`-normalised row.
    realDb.deleteMachineRow(key);
    assert.equal(realDb.listMachineRows().some((m) => m.instanceId === row.instanceId), false, 'delete by the raw id removed the normalised row');
  });
});

test('successorVerdict refuses a manifest that names a member key as its instance id', () => {
  const key = freshKey();
  const verdict = successorVerdict(
    { instanceId: OLD, lanTls: { ...PIN } },
    { ok: true, instanceId: key, peer: { memberKey: key }, identity: { priorInstanceId: OLD } },
    { url: URL, storedKey: key },
  );
  assert.deepEqual(verdict, { ok: false, reason: 'successor_id_malformed' });
});

test('rekeyOrMismatch refuses a malformed probed instanceId and writes nothing', async () => {
  await withClonedDb(async (db, dir) => {
    const key = freshKey();
    seedMachine();
    const row = realDb.listMachineRows()[0];
    const result = await rekeyOrMismatch(row, probeNew({ instanceId: key, peer: { memberKey: key } }), URL, {
      deps: { db: realDb, machinePool: poolDouble() },
      dataDir: dir,
      log: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'machine_identity_mismatch');
    assert.equal(result.detail, 'successor_id_malformed');
    assert.deepEqual(realDb.listMachineRows().map((m) => m.instanceId), [OLD], 'the row is unchanged');
  });
});

test('rekeyOnReceive, rekeyOwnIdentity, reconcilePeers and announceSuccessor all refuse a key-shaped successor', async () => {
  const key = freshKey();
  const logs = [];
  // The refusal set is module state shared across files; clear it so the first refusal LOGS here.
  _resetSuccessorStateForTests();

  const received = await rekeyOnReceive(machineRow(OLD), key, { deps: { db: realDb, machinePool: poolDouble() }, log: (line) => logs.push(line) });
  assert.deepEqual(received, { ok: false, code: 'successor_id_malformed' });

  const owned = await rekeyOwnIdentity({ db: realDb, fromId: OLD, toId: key, log: (line) => logs.push(line) });
  assert.equal(owned.ok, false);
  assert.equal(owned.code, 'successor_id_malformed');

  const reconciled = await reconcilePeers({
    machines: [machineRow(OLD)],
    verdictFor: () => ({ ok: true, successorId: key }),
    db: realDb,
    machinePool: poolDouble(),
    log: (line) => logs.push(line),
  });
  assert.deepEqual(reconciled, [{ id: OLD, verdict: 'refused', toId: key, reason: 'successor_id_malformed' }]);

  let called = 0;
  const announced = await announceSuccessor({
    fromId: OLD, toId: key, peers: ['p1', 'p2'], call: async () => { called += 1; return { ok: true }; }, log: (line) => logs.push(line),
  });
  assert.deepEqual(announced, [
    { peer: 'p1', ok: false, code: 'successor_id_malformed' },
    { peer: 'p2', ok: false, code: 'successor_id_malformed' },
  ]);
  assert.equal(called, 0, 'no peer is dialled with a malformed successor');

  assert.ok(logs.some((line) => line.includes('successor_id_malformed')), 'each refusal is logged');
  assert.equal(logs.some((line) => line.includes(key)), false, 'the key itself never reaches the log');
});

// ================================================================================================
// The identity change never orphans a PROGRAM lane
//
// The store op `successorRekey` (lib/storage/hub-role-store.js) pre-existed this change and re-keyed the
// pointers. It adds the PROGRAM-owned machine pointers IN THE SAME TRANSACTION, so a
// re-minted box's own lane reads local again instead of stranding as a remote lane that its
// watchdog will never resume. The program tables are ENSURE-ONLY (lib/migrations/v64-program-store.js),
// so the re-key is a guarded no-op on a database that never ran a program.
// ================================================================================================

const PROGRAM_MACHINE_POINTER_COLUMNS = require('../lib/storage/hub-role-store').PROGRAM_MACHINE_POINTER_COLUMNS;

test('successorRekey rewrites program_lanes.machine_id in the same transaction, idempotently', async () => {
  await withClonedDb(async () => {
    const handle = realDb.getDomainDb('core');
    // The program store creates its ensure-only schema on this SAME core handle on first use, exactly
    // as boot does — so the re-key's transaction can (and must) span it.
    realDb.programStoreMutate('programCreate', { id: 'prg-6a', title: 'Prog', emCtmSessionId: 'sess-em', createdAt: '2026-12-05T00:00:00.000Z' });
    realDb.programStoreMutate('programLaneCreate', {
      ticketId: 'lane_6a', programId: 'prg-6a', slug: 'lane-6a', title: 'lane-6a',
      laneClass: 'implementation', whySession: 'multi_wp', ctmSessionId: 'sess-6a',
      machineId: OLD, createdAt: '2026-12-05T00:00:00.000Z',
    });
    realDb.programStoreMutate('programLaneCreate', {
      ticketId: 'lane_other', programId: 'prg-6a', slug: 'lane-other', title: 'lane-other',
      laneClass: 'implementation', whySession: 'multi_wp', machineId: 'ctm-other-3456',
      createdAt: '2026-12-05T00:00:00.000Z',
    });
    assert.equal(handle.prepare('SELECT machine_id FROM program_lanes WHERE ticket_id = ?').get('lane_6a').machine_id, OLD,
      'fixture: the lane still names the dead id');

    const result = realDb.hubRoleStoreMutate('successorRekey', { priorId: OLD, successorId: NEW, at: 6_000 });
    assert.deepEqual(result.program, { program_lanes: 1, program_members: 0 },
      'the op reports its program reach (program_members carries machine_id, but no member row names the dead id, so 0)');
    assert.equal(handle.prepare('SELECT machine_id FROM program_lanes WHERE ticket_id = ?').get('lane_6a').machine_id, NEW,
      'the lane moved to the successor id');
    assert.equal(handle.prepare('SELECT machine_id FROM program_lanes WHERE ticket_id = ?').get('lane_other').machine_id, 'ctm-other-3456',
      'a lane on ANOTHER machine is never touched');
    assert.equal(Number(handle.prepare('SELECT COUNT(*) AS c FROM program_lanes WHERE machine_id = ?').get(OLD).c), 0,
      'no lane is left naming the dead id');

    const again = realDb.hubRoleStoreMutate('successorRekey', { priorId: OLD, successorId: NEW, at: 6_001 });
    assert.equal(again.program.program_lanes, 0, 'a replay re-keys nothing');
    assert.deepEqual(again.changed, { responsibilities: [], coordinator: false, hubRole: false },
      'the pinned three-key `changed` shape is unchanged (rides beside it)');
  });
});

test('a program_members.machine_id column, when it exists, is re-keyed too (guarded path)', async () => {
  await withClonedDb(async () => {
    const handle = realDb.getDomainDb('core');
    realDb.programStoreMutate('programCreate', { id: 'prg-6a2', title: 'Prog', emCtmSessionId: 'sess-em', createdAt: '2026-12-05T00:00:00.000Z' });
    // Closed the gap this pin used to record: v64's program_members now carries machine_id as an
    // ensure-only column (lib/migrations/v64-program-store.js ENSURE_ONLY_COLUMNS), so the GUARDED
    // re-key branch is the PRODUCTION path, not a simulated one. Assert the column is really there
    // (no manual ALTER), then prove the re-key moves a member row naming the dead id.
    assert.equal(handle.prepare('PRAGMA table_info(program_members)').all().some((r) => r.name === 'machine_id'), true,
      'the ensure landed machine_id on production program_members');
    handle.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at, machine_id) VALUES (?,?,?,?,?,?,?)')
      .run('sess-6a2', 'prg-6a2', 'tl', null, 0, '2026-12-05T00:00:00.000Z', OLD);

    const result = realDb.hubRoleStoreMutate('successorRekey', { priorId: OLD, successorId: NEW, at: 7 });
    assert.equal(result.program.program_members, 1, 'the member row naming OLD moved');
    assert.equal(handle.prepare('SELECT machine_id FROM program_members WHERE ctm_session_id = ?').get('sess-6a2').machine_id, NEW);
  });
});

test('successorRekey is a no-op (never an error) when the ensure-only program tables do not exist', async () => {
  await withClonedDb(async () => {
    const handle = realDb.getDomainDb('core');
    assert.equal(Number(handle.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'program_lanes'").get().c), 0,
      'fixture: a database that never ran a program has no program_lanes');
    const result = realDb.hubRoleStoreMutate('successorRekey', { priorId: OLD, successorId: NEW, at: 8 });
    assert.deepEqual(result.program, { program_lanes: 0, program_members: 0 },
      'a missing ensure-only table is skipped, not an error');
  });
});

test('the exported program pointer set names the two program tables, beside the pinned set', () => {
  assert.deepEqual(PROGRAM_MACHINE_POINTER_COLUMNS.map(([table, column]) => `${table}.${column}`),
    ['program_lanes.machine_id', 'program_members.machine_id']);
  // The manifest-proven set is deliberately UNCHANGED: its census enumerates only %instance_id% /
  // %_ids_json% columns, and program_lanes.machine_id is outside that namespace.
  assert.deepEqual(
    require('../lib/storage/hub-role-store').LIVE_PEER_OWNER_COLUMNS.map(([table, column]) => `${table}.${column}`),
    ['machine_responsibilities.assignee_instance_id', 'population_assignment.coordinator_ids_json', 'hub_role.coordinator_ids_json'],
  );
});


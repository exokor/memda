'use strict';

// lib/machine-id-reown.js — the stored
// reference re-own pass. Unit tier by construction: an IN-MEMORY sqlite handle, no file-backed db, no
// child process, no server boot. Covers the column classification, batching (<= 500 rows/UPDATE),
// idempotency, the refusal of a malformed successor and the flag-off kill switch.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const reown = require('../lib/machine-id-reown');
const flags = require('../lib/env-flags');
// Loading lib/machine-successor binds `state.rekeyGroupMembers` (the ONE group-members writer) onto the
// shared state leaf at load — the SAME production path the re-own pass reads (never a require edge).
require('../lib/machine-successor');

const PRIOR = 'ctm-old-3456-1a2c9c';
const SUCC = 'ctm-old-3456';

/** A core-like in-memory handle carrying every RE-OWN column plus the history columns that must stay. */
function makeHandle() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, current_owner_instance_id TEXT, execution_host_instance_id TEXT, origin_instance_id TEXT);
    CREATE TABLE resource_leases (id TEXT PRIMARY KEY, holder_instance_id TEXT, renewed_at INTEGER);
    CREATE TABLE synced_entities (id TEXT PRIMARY KEY, current_owner_instance_id TEXT, origin_instance_id TEXT);
    CREATE TABLE startup_tasks (id TEXT PRIMARY KEY, current_owner_instance_id TEXT, origin_instance_id TEXT);
    CREATE TABLE session_asks (id TEXT PRIMARY KEY, to_machine_instance_id TEXT);
    CREATE TABLE folders (id TEXT PRIMARY KEY, current_owner_instance_id TEXT);
    CREATE TABLE prompts (id TEXT PRIMARY KEY, current_owner_instance_id TEXT);
    CREATE TABLE session_group_members (machine TEXT NOT NULL, ctm_session_id TEXT NOT NULL, PRIMARY KEY (machine, ctm_session_id));
    CREATE TABLE sync_applied (source_instance_id TEXT NOT NULL, seq INTEGER);
  `);
  return db;
}

/** A stub owner surface + cache writers, so no real file/module is touched. */
function makeArgs(db, aliases, overrides = {}) {
  const calls = { lastGood: [], trust: [] };
  return Object.assign({
    db,
    aliases,
    log: () => {},
    renameLastGood: (from, to) => { calls.lastGood.push([from, to]); return 1; },
    state: { renameTrustEntry: async (from, to) => { calls.trust.push([from, to]); return true; } },
    _calls: calls,
  }, overrides);
}

test('the classification lists every brief column as re-own or history, never both', () => {
  const { reown: R, history: H } = reown.COLUMN_CLASSIFICATION;
  // The brief's re-own columns are present.
  assert.ok(R.ctm_sessions.includes('current_owner_instance_id'));
  assert.ok(R.ctm_sessions.includes('execution_host_instance_id'));
  assert.ok(R.resource_leases.includes('holder_instance_id'));
  assert.ok(R.synced_entities.includes('current_owner_instance_id'));
  assert.ok(R.startup_tasks.includes('current_owner_instance_id'));
  assert.ok(R.session_asks.includes('to_machine_instance_id'));
  assert.ok(R.folders.includes('current_owner_instance_id'));
  assert.ok(R.prompts.includes('current_owner_instance_id'));
  assert.ok(R.session_group_members.includes('machine'));
  // The critical history columns are NOT re-own.
  for (const table of ['ctm_sessions', 'agent_sessions', 'synced_entities', 'startup_tasks']) {
    assert.ok((H[table] || []).includes('origin_instance_id'), `${table}.origin_instance_id is history`);
  }
  assert.ok(H.sync_applied.includes('source_instance_id'));
  assert.ok(H.sync_hwm.includes('source_instance_id'));
  // No column is in both maps.
  for (const [table, cols] of Object.entries(R)) {
    for (const col of cols) assert.ok(!(H[table] || []).includes(col), `${table}.${col} classified once`);
  }
});

test('re-own rewrites every ownership column from prior to successor and leaves history alone', async () => {
  const db = makeHandle();
  db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?)').run('s1', PRIOR, PRIOR, PRIOR);
  db.prepare('INSERT INTO resource_leases VALUES (?,?,?)').run('l1', PRIOR, 1);
  db.prepare('INSERT INTO synced_entities VALUES (?,?,?)').run('e1', PRIOR, PRIOR);
  db.prepare('INSERT INTO startup_tasks VALUES (?,?,?)').run('t1', PRIOR, PRIOR);
  db.prepare('INSERT INTO session_asks VALUES (?,?)').run('a1', PRIOR);
  db.prepare('INSERT INTO folders VALUES (?,?)').run('f1', PRIOR);
  db.prepare('INSERT INTO prompts VALUES (?,?)').run('p1', PRIOR);
  db.prepare('INSERT INTO session_group_members VALUES (?,?)').run(PRIOR, 's1');
  db.prepare('INSERT INTO sync_applied VALUES (?,?)').run(PRIOR, 7);

  const args = makeArgs(db, [{ priorId: PRIOR, successorId: SUCC }]);
  const result = await reown.reownAliasedReferences(args);

  // Re-own columns moved.
  assert.equal(db.prepare('SELECT current_owner_instance_id o, execution_host_instance_id h FROM ctm_sessions').get().o, SUCC);
  assert.equal(db.prepare('SELECT execution_host_instance_id h FROM ctm_sessions').get().h, SUCC);
  assert.equal(db.prepare('SELECT holder_instance_id h FROM resource_leases').get().h, SUCC);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM synced_entities').get().o, SUCC);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM startup_tasks').get().o, SUCC);
  assert.equal(db.prepare('SELECT to_machine_instance_id m FROM session_asks').get().m, SUCC);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM folders').get().o, SUCC);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM prompts').get().o, SUCC);
  assert.equal(db.prepare('SELECT machine FROM session_group_members').get().machine, SUCC);
  // History column untouched.
  assert.equal(db.prepare('SELECT origin_instance_id o FROM ctm_sessions').get().o, PRIOR, 'origin stays');
  assert.equal(db.prepare('SELECT source_instance_id s FROM sync_applied').get().s, PRIOR, 'sync_applied stays');
  assert.equal(result.rows, 9, '8 columns over 8 tables (ctm_sessions has 2)');
  // Both cache writers were asked once.
  assert.deepEqual(args._calls.lastGood, [[PRIOR, SUCC]]);
  assert.deepEqual(args._calls.trust, [[PRIOR, SUCC]]);
});

test('a second run changes 0 rows (idempotent)', async () => {
  const db = makeHandle();
  db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?)').run('s1', PRIOR, PRIOR, PRIOR);
  const aliases = [{ priorId: PRIOR, successorId: SUCC }];
  const first = await reown.reownAliasedReferences(makeArgs(db, aliases));
  assert.equal(first.rows, 2);
  const second = await reown.reownAliasedReferences(makeArgs(db, aliases));
  assert.equal(second.rows, 0, 'nothing left to move');
  assert.equal(second.tables, 0);
});

test('session_group_members merges on the (machine, session) key — the successor row wins, no PK collision', async () => {
  const db = makeHandle();
  // Both ids already hold s1 (the successor's row must win); only the prior holds s2 (must move).
  db.prepare('INSERT INTO session_group_members VALUES (?,?)').run(PRIOR, 's1');
  db.prepare('INSERT INTO session_group_members VALUES (?,?)').run(SUCC, 's1');
  db.prepare('INSERT INTO session_group_members VALUES (?,?)').run(PRIOR, 's2');
  const result = await reown.reownAliasedReferences(makeArgs(db, [{ priorId: PRIOR, successorId: SUCC }]));
  // One duplicate dropped + one moved = two changes; never a primary-key abort that would move nothing.
  assert.equal(result.rows, 2);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM session_group_members WHERE machine = ?').get(PRIOR).c, 0, 'no prior rows left');
  assert.deepEqual(
    db.prepare('SELECT ctm_session_id s FROM session_group_members WHERE machine = ? ORDER BY s').all(SUCC).map((r) => r.s),
    ['s1', 's2'],
  );
});

test('batching splits >500 rows into <=500-row UPDATEs and moves them all', async () => {
  const db = makeHandle();
  const insert = db.prepare('INSERT INTO resource_leases VALUES (?,?,?)');
  const total = 1200;
  for (let i = 0; i < total; i += 1) insert.run(`l${i}`, PRIOR, i);
  const result = await reown.reownAliasedReferences(makeArgs(db, [{ priorId: PRIOR, successorId: SUCC }]));
  assert.equal(result.rows, total);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM resource_leases WHERE holder_instance_id = ?').get(SUCC).c, total);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM resource_leases WHERE holder_instance_id = ?').get(PRIOR).c, 0);
});

/**
 * The Ed25519 SPKI DER prefix, built from its bytes — NEVER a base64 literal, which main's privacy
 * scan flags (origin/main 490960809: gitleaks read `MEMBER_KEY_PREFIX = 'MCow…AyEA'` as a generic API
 * key). Every Ed25519 SPKI export base64-encodes its fixed DER header to exactly this string.
 */
function spkiPrefixB64() {
  return Buffer.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70]).toString('base64');
}

/** A REAL Ed25519 member key — generated in-process, never a literal — in base64 and base64url form. */
function generatedMemberKey() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const b64 = der.toString('base64');
  return { der, b64, b64url: b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
}

test('a base64url Ed25519 SPKI member key is refused as a successor — 0 rows, 0 caches', async () => {
  const { b64, b64url } = generatedMemberKey();
  assert.ok(b64url.startsWith(spkiPrefixB64()), 'fixture: the base64url key carries the SPKI prefix');
  const db = makeHandle();
  db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?)').run('s1', PRIOR, PRIOR, PRIOR);
  // A `receive` alias whose successor is a member key is EXACTLY the incident: a false
  // succession that must never move a reference onto a public key.
  const args = makeArgs(db, [{ priorId: PRIOR, successorId: b64url, proof: 'receive' }]);
  const result = await reown.reownAliasedReferences(args);
  assert.equal(result.rows, 0, 'the key-shaped successor re-owns nothing');
  assert.equal(result.aliases, 0, 'the key-shaped successor names no machine to move a reference to');
  assert.equal(result.tables, 0);
  assert.equal(result.caches, 0);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM ctm_sessions').get().o, PRIOR, 'the row still names the prior id');
  assert.equal(args._calls.lastGood.length, 0, 'no cache moved');
  assert.equal(args._calls.trust.length, 0, 'no trust entry moved');
  // The RAW base64 form (with `+`, `/`, `=`) is refused the same way.
  const raw = await reown.reownAliasedReferences(makeArgs(db, [{ priorId: PRIOR, successorId: b64, proof: 'receive' }]));
  assert.equal(raw.rows, 0);
  assert.equal(raw.aliases, 0);
});

test('the base64url key passes the raw ID grammar but is refused by isInstanceIdShape', () => {
  const shape = require('../lib/instance-id-shape');
  const { b64url } = generatedMemberKey();
  // The base64url key is all `[A-Za-z0-9._:-]` and starts alphanumeric, so the RAW GRAMMAR alone admits
  // it — a filter that consulted only `INSTANCE_ID_RE` (the literal meaning of "well-formed") would
  // re-own every reference onto a PUBLIC KEY. This is the exact incident this lane fixes, and it is why
  // the pass consults the member-key-aware `isInstanceIdShape`, not the grammar.
  assert.equal(shape.INSTANCE_ID_RE.test(b64url), true, 'the raw grammar admits the base64url key');
  assert.equal(shape.isInstanceIdShape(b64url), false, 'isInstanceIdShape refuses it');
  // The FULL base64url key is ALSO refused by `isWellFormedInstanceId` (it dash-normalises back to
  // `looksLikeMemberKey`), so the two predicates agree here. The one input they DISAGREE on is an id
  // that is only the SPKI prefix (`spkiPrefixB64()`, built from DER bytes): the weaker predicate admits
  // it, `isInstanceIdShape` refuses it — the reason the pass's guard is the STRICTER one.
  assert.equal(shape.isWellFormedInstanceId(b64url), false, 'the full key is refused here too');
  const prefixOnly = spkiPrefixB64();
  assert.equal(shape.isWellFormedInstanceId(prefixOnly), true, 'the bare SPKI prefix is "well-formed"');
  assert.equal(shape.isInstanceIdShape(prefixOnly), false, 'isInstanceIdShape refuses the bare SPKI prefix');
});

test('an SPKI-prefix-only successor is refused by the pass too — 0 rows', async () => {
  // This id passes `isWellFormedInstanceId` (see the test above) but must still re-own nothing, so the
  // pass's guard has to be the stricter `isInstanceIdShape`.
  const db = makeHandle();
  db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?)').run('s1', PRIOR, PRIOR, PRIOR);
  const result = await reown.reownAliasedReferences(makeArgs(db, [{ priorId: PRIOR, successorId: spkiPrefixB64(), proof: 'receive' }]));
  assert.equal(result.rows, 0, 'the SPKI-prefix-only successor re-owns nothing');
  assert.equal(result.aliases, 0);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM ctm_sessions').get().o, PRIOR);
});

test('prior === successor and an empty alias are skipped', async () => {
  const db = makeHandle();
  db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?)').run('s1', PRIOR, PRIOR, PRIOR);
  const result = await reown.reownAliasedReferences(makeArgs(db, [
    { priorId: PRIOR, successorId: PRIOR },
    { priorId: '', successorId: SUCC },
  ]));
  assert.equal(result.rows, 0);
  assert.equal(result.aliases, 0);
});

test('CTM_MACHINE_ALIAS_REOWN=0 disables the pass and writes nothing', async () => {
  const db = makeHandle();
  db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?)').run('s1', PRIOR, PRIOR, PRIOR);
  const args = makeArgs(db, [{ priorId: PRIOR, successorId: SUCC }], { env: { CTM_MACHINE_ALIAS_REOWN: '0' } });
  const result = await reown.reownAliasedReferences(args);
  assert.equal(result.disabled, true);
  assert.equal(result.rows, 0);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM ctm_sessions').get().o, PRIOR);
  assert.equal(args._calls.lastGood.length, 0);
});

test('the reader supplies aliases via the owner store when none are passed', async () => {
  const db = makeHandle();
  db.exec('CREATE TABLE machine_id_aliases (prior_id TEXT PRIMARY KEY, successor_id TEXT, proof TEXT, proven_at INTEGER)');
  db.prepare('INSERT INTO machine_id_aliases VALUES (?,?,?,?)').run(PRIOR, SUCC, 'probe', 1);
  db.prepare('INSERT INTO ctm_sessions VALUES (?,?,?,?)').run('s1', PRIOR, PRIOR, PRIOR);
  const owner = {
    hubRoleStoreMutate: async (op) => (op === 'aliasList'
      ? { aliases: [{ priorId: PRIOR, successorId: SUCC, proof: 'probe' }] }
      : {}),
  };
  const result = await reown.reownAliasedReferences({
    db: owner,
    renameLastGood: () => 0,
    state: { renameTrustEntry: async () => false },
  });
  // The pass reads aliases from the owner store; the handle is resolved from `db` (the owner object has
  // no getDomainDb/getDb/prepare, so nothing moves — proving the reader path is what ran).
  assert.equal(result.aliases, 1);
  // Now with the handle reachable through getDomainDb, the row moves.
  const ownerWithDb = Object.assign({ getDomainDb: () => db }, owner);
  const result2 = await reown.reownAliasedReferences({
    db: ownerWithDb,
    renameLastGood: () => 0,
    state: { renameTrustEntry: async () => false },
  });
  assert.equal(result2.rows, 2);
  assert.equal(db.prepare('SELECT current_owner_instance_id o FROM ctm_sessions').get().o, SUCC);
});

test('resolveCoreHandle accepts a raw handle, a getDb() object and a getDomainDb() object', () => {
  const db = new Database(':memory:');
  assert.equal(reown._resolveCoreHandle(db), db);
  assert.equal(reown._resolveCoreHandle({ getDb: () => db }), db);
  assert.equal(reown._resolveCoreHandle({ getDomainDb: () => db }), db);
  assert.equal(reown._resolveCoreHandle(null), null);
  assert.equal(reown._resolveCoreHandle({}), null);
});

test('the flag accessor exists and defaults ON', () => {
  assert.equal(typeof flags.machineAliasReownEnabled, 'function');
  assert.equal(flags.machineAliasReownEnabled({}), true);
  assert.equal(flags.machineAliasReownEnabled({ CTM_MACHINE_ALIAS_REOWN: '0' }), false);
});

test('memberRoster folds a proven earlier id into its successor — one row per machine', async () => {
  const continuity = require('../lib/machine-identity-continuity');
  const { memberRoster } = require('../lib/hub-bridge');
  const rows = new Map();
  const owner = {
    hubRoleStoreMutate: async (op, args = {}) => {
      if (op === 'aliasRecord') { rows.set(args.priorId, { priorId: args.priorId, successorId: args.successorId, proof: args.proof, provenAt: args.at }); return { alias: rows.get(args.priorId), replayed: false }; }
      if (op === 'aliasList') return { aliases: [...rows.values()] };
      return {};
    },
  };
  continuity._resetForTests();
  await continuity.recordAlias({ priorId: 'box-old', successorId: 'box-new', proof: 'probe', at: 1, db: owner });
  try {
    // A stale row under the dead id AND the live row collapse to ONE entry, under the live id, and the
    // row that CARRIES the live id wins the display name.
    assert.deepEqual(memberRoster([
      { instanceId: 'box-old', displayName: 'Old Name' },
      { instanceId: 'box-new', displayName: 'Live Name' },
      { instanceId: 'other', displayName: 'Other' },
    ], 'self'), [
      { instanceId: 'box-new', displayName: 'Live Name' },
      { instanceId: 'other', displayName: 'Other' },
    ]);
    // Only the dead row exists: it folds to the live id (it is the same machine).
    assert.deepEqual(memberRoster([{ instanceId: 'box-old', displayName: 'Old Name' }], 'self'),
      [{ instanceId: 'box-new', displayName: 'Old Name' }]);
    // The hub's OWN prior id is excluded once folded into self.
    assert.deepEqual(memberRoster([{ instanceId: 'box-old', displayName: 'Me' }], 'box-new'), []);
  } finally {
    continuity._resetForTests();
  }
});

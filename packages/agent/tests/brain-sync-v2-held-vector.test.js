'use strict';

// The SHIPPABLE high-water beside the seen-through one.
//
// readVector gains an OPT-IN `heldVector`: per origin, MAX(brain_row_clock.origin_seq) —
//          the rows a peer walk can still be served. A row re-stamped later (a newer local write, or
//          a peer change applied through _stampClock) leaves a HOLE in its first origin's stream;
//          when that hole is at the TOP, `vector` (brain_vv) sits above `heldVector` and a receiver
//          can never reach it — rerun 13's fenced switch waited `draining` forever on exactly that.
//          Written RED first: before the fix `readVector(db, { includeHeldVector: true }).heldVector`
//          is `undefined`.
//
// Opt-in exactly like `includeMembership` / `includeEmbeddingModel`: this read is on the feed's hot
// path, the aggregate walks the whole brain_row_clock index, and the plain call must keep returning
// the byte-identical legacy object, key for key — `{ instanceId, vector, clockSeedDone }` and
// nothing else. The third and fourth cases below pin that.
//
// The capture triggers under test are installed by brain/schema.js createTables(), so the DB is a
// byte-copy of the pre-migrated template (tests/helpers/temp-brain-db ensureTemplate) opened on its
// OWN handle — never the real ~/.memda brain, never a live port. The fixture is rooted in
// os.tmpdir(), which the hermetic runner redirects per child; process.env is never touched.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureTemplate } = require('./helpers/temp-brain-db');
const v2 = require('../brain/brain-sync-v2');

const OWN = 'inst-own';
const PEER = 'inst-peer';
// Beats the capture trigger's strftime('%Y-%m-%dT%H:%M:%fZ','now') stamp, so a peer entry wins the
// LWW comparison against a row this host just wrote.
const WIN = '2099-01-01T00:00:00.000Z';
// The legacy answer, key for key: what every caller that does not ask for an observation gets.
const LEGACY_KEYS = ['clockSeedDone', 'instanceId', 'vector'];

let testDir;
let templatePath = null;
const open = [];

/**
 * One byte copy of the schema template per identity, on its OWN handle. The cache publishes the
 * template read-only (0o444, so nothing can mutate it by accident) and copyFileSync carries the
 * mode over on macOS — hence the explicit chmod, exactly as tests/helpers/temp-brain-db.js does.
 */
function openBrain(name, instanceId) {
  if (!templatePath) templatePath = ensureTemplate({ root: testDir });
  const target = path.join(testDir, name);
  fs.copyFileSync(templatePath, target);
  fs.chmodSync(target, 0o600);
  const db = new Database(target);
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
  // The template is schema-only, but a reset makes the fixture independent of that promise.
  for (const table of ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
    'brain_member_vv', 'brain_sync_conflicts', 'brain_vv', 'brain_local_seq']) {
    db.prepare(`DELETE FROM "${table}"`).run();
  }
  open.push(db);
  return db;
}

/** The four replicated tables' minimum NOT NULL columns: the capture trigger is what is under test. */
function insertEntity(db, id, name = id) {
  db.prepare("INSERT INTO entities (id, canonical_name, entity_type, updated_at) VALUES (?, ?, 'person', '2026-01-01T00:00:00.000Z')").run(id, name);
}

/** The opt-in read — the shape the coordinator switch's facts call asks for. */
function readHeld(db, options) {
  return v2.readVector(db, { ...(options || {}), includeHeldVector: true });
}

function clockOf(db, table, rowId) {
  return db.prepare('SELECT * FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get(table, rowId);
}

before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-sync-v2-held-'));
});

after(() => {
  for (const db of open.splice(0)) {
    try { db.close(); } catch { /* expected: a test may already have closed it */ }
  }
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('readVector.heldVector: the shippable high-water, not brain_vv', () => {
  it('own seq 5 re-stamped by a peer leaves vector[own]=5 above heldVector[own]=4', () => {
    const db = openBrain('top-hole.db', OWN);

    // Five local writes: the capture trigger allocates own-origin seqs 1..5 and raises brain_vv.
    for (let i = 1; i <= 5; i += 1) insertEntity(db, `e${i}`);
    assert.equal(clockOf(db, 'entities', 'e5').origin_instance_id, OWN, 'the newest row is stamped with this host');
    assert.equal(Number(clockOf(db, 'entities', 'e5').origin_seq), 5);
    assert.equal(readHeld(db).vector[OWN], 5, 'five writes seen from this origin');
    assert.equal(readHeld(db).heldVector[OWN], 5, 'with no hole yet, held equals seen');

    // A PEER change to the very row that carries own seq 5: _stampClock moves that row's one clock
    // row onto the peer's origin/seq, so own seq 5 is now carried by no row at all — a top hole.
    const applied = v2.applyChanges(db, {
      sourceInstanceId: PEER,
      entries: [{
        table: 'entities',
        rowId: 'e5',
        origin: PEER,
        originSeq: 9,
        updatedAt: WIN,
        deleted: 0,
        payload: { id: 'e5', canonical_name: 'peer-renamed', entity_type: 'person', updated_at: WIN },
      }],
    });
    assert.equal(applied.applied, 1, JSON.stringify(applied));
    assert.equal(clockOf(db, 'entities', 'e5').origin_instance_id, PEER, 'the row now carries the peer origin');
    assert.equal(Number(clockOf(db, 'entities', 'e5').origin_seq), 9);

    const read = readHeld(db);
    assert.equal(read.vector[OWN], 5, 'brain_vv keeps counting — this is what a receiver can never reach');
    assert.equal(read.heldVector[OWN], 4, 'no row still carries own seq 5, so 4 is what this node can ship');
    assert.ok(read.heldVector[OWN] <= read.vector[OWN], 'the shippable high-water never exceeds the seen-through one');
    assert.equal(read.heldVector[PEER], 9, 'the peer origin is held through its own seq');
    assert.equal(read.vector[PEER], 9, 'and seen through the same seq');
    // The four other rows keep their own-origin seqs 1..4, which is what makes 4 the maximum.
    assert.deepEqual(read.heldVector, { [OWN]: 4, [PEER]: 9 });
  });

  it('a selector narrows heldVector the same way it narrows vector', () => {
    const db = openBrain('selector.db', OWN);
    insertEntity(db, 'a');
    insertEntity(db, 'b');
    v2.applyChanges(db, {
      sourceInstanceId: PEER,
      entries: [{
        table: 'entities',
        rowId: 'b',
        origin: PEER,
        originSeq: 7,
        updatedAt: WIN,
        deleted: 0,
        payload: { id: 'b', canonical_name: 'peer-b', entity_type: 'person', updated_at: WIN },
      }],
    });
    const read = readHeld(db);
    assert.deepEqual(read.vector, { [OWN]: 2, [PEER]: 7 });
    assert.deepEqual(read.heldVector, { [OWN]: 1, [PEER]: 7 });

    assert.deepEqual(readHeld(db, { originInstanceId: OWN }).heldVector, { [OWN]: 1 });
    assert.deepEqual(readHeld(db, { originInstanceId: PEER }).heldVector, { [PEER]: 7 });
    assert.deepEqual(readHeld(db, { scope: 'local-origin' }).heldVector, { [OWN]: 1 });
    // An absent origin is a valid selection with nothing in it — {} either way, never a refusal.
    assert.deepEqual(readHeld(db, { originInstanceId: 'inst-absent' }).heldVector, {});
    assert.deepEqual(readHeld(db, { originInstanceId: 'inst-absent' }).vector, {});
  });

  it('heldVector is OPT-IN — the plain call keeps the legacy key set exactly', () => {
    const db = openBrain('opt-in.db', OWN);
    insertEntity(db, 'x');

    const plain = v2.readVector(db);
    assert.deepEqual(Object.keys(plain).sort(), LEGACY_KEYS,
      'a caller that does not ask for the observation gets the byte-identical legacy object');
    assert.equal(Object.prototype.hasOwnProperty.call(plain, 'heldVector'), false);
    assert.equal(plain.heldVector, undefined, 'no heldVector key at all — not undefined-valued, absent');
    assert.deepEqual(plain.vector, { [OWN]: 1 });

    // Asking for it is the only difference: `vector` itself is untouched by the extra read.
    const asked = readHeld(db);
    assert.deepEqual(Object.keys(asked).sort(), [...LEGACY_KEYS, 'heldVector'].sort());
    assert.deepEqual(asked.heldVector, { [OWN]: 1 });
    assert.deepEqual(asked.vector, plain.vector);
    assert.equal(asked.instanceId, plain.instanceId);
    assert.equal(asked.clockSeedDone, plain.clockSeedDone);
  });

  it('a present non-boolean includeHeldVector is refused like includeMembership', () => {
    const db = openBrain('invalid-selector.db', OWN);

    // The control: the neighbouring opt-in refuses the identical shapes the identical way.
    for (const bad of ['true', 1, 0, null, {}, []]) {
      assert.throws(() => v2.readVector(db, { includeMembership: bad }),
        (error) => error.code === 'BRAIN_SYNC_INVALID_INCLUDE_MEMBERSHIP' && error.status === 400,
        `includeMembership=${JSON.stringify(bad)} is refused`);
      assert.throws(() => v2.readVector(db, { includeHeldVector: bad }),
        (error) => error.code === 'BRAIN_SYNC_INVALID_INCLUDE_HELD_VECTOR' && error.status === 400,
        `includeHeldVector=${JSON.stringify(bad)} is refused the same way`);
    }
    // The refusal message follows the same shape too: the key name, not a parser path.
    assert.throws(() => v2.readVector(db, { includeHeldVector: 'true' }), (error) => {
      assert.equal(error.message, 'brain_sync_invalid_include_held_vector');
      assert.equal(error.detail, 'includeHeldVector must be a boolean');
      return true;
    });
    // And an explicit `false` is not a refusal — it is simply "the legacy answer".
    assert.deepEqual(v2.readVector(db, { includeHeldVector: false }), v2.readVector(db));
  });

  it('an unaddressable origin is never part of what this node can ship', () => {
    const db = openBrain('originless.db', OWN);
    insertEntity(db, 'x');
    db.prepare(`INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
      VALUES ('people', 'legacy-row', '2026-01-01T00:00:00.000Z', '', 41, 0)`).run();
    const read = readHeld(db);
    assert.equal(Object.prototype.hasOwnProperty.call(read.heldVector, ''), false,
      "the feed never ships origin '', so it is not shippable coverage");
    assert.deepEqual(read.heldVector, { [OWN]: 1 });
    // brain_vv has no row for '' either, so both readings simply omit it.
    assert.equal(Object.prototype.hasOwnProperty.call(read.vector, ''), false);
  });
});

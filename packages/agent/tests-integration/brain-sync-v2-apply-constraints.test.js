'use strict';

// The two failures that broke the member-page response:
//
//   A knowledge tombstone whose successor is deleted EARLIER in the page: the FK
//          (knowledge.superseded_by -> knowledge(id), NO ACTION, foreign_keys = ON) used to abort the
//          whole page with FOREIGN KEY constraint failed. The tombstone now drops the referencing
//          pointers first and records each one as a brain_fk_dropped conflict.
//   The pointer drop is a local repair inside the sentinel, so the referrer keeps its clock
//          row — no phantom replication event, no seq consumption.
//   One entry that trips a SQLite constraint is rolled back on its own savepoint, is
//          recorded as an apply_entry_rejected conflict and the page commits the rest.
//   A non-constraint error still fails the whole page — nothing from it persists.
//   The every-boot schema step (applyBrainSyncSchemaV3) widens brain_sync_conflicts.reason for an existing brain, preserving rows
//          and index; a fresh brain already carries the widened CHECK.
//   One full page (MAX_APPLY_ENTRIES) of referrer chains deleted in shuffled order plus five
//          constraint violations commits whole, leaves no FK violation behind and reports rejected: 5.
//
// Every brain here is a temp file (tests/helpers/temp-brain-db), never the real ~/.memda brain
// and never a live port. process.env is never touched.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const v2 = require('../brain/brain-sync-v2');
const { applyBrainSyncSchemaV3 } = require('../brain/brain-sync-v2-schema');

const LOCAL = 'inst-local';
const ORIGIN = 'inst-origin';
// Beats the capture trigger's strftime('%Y-%m-%dT%H:%M:%fZ','now') clock, so a page entry wins the
// LWW comparison against a row this fixture seeded by hand.
const WIN = '2099-01-01T00:00:00.000Z';
const SEEN = '2026-01-01T00:00:00.000Z';

let testDir;
let templatePath = null;
const open = [];

async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// The shared template is schema-only; cloneDb() builds it once, then every brain is a byte copy on
// its OWN handle (foreign_keys = ON, exactly as brain.js opens the live connection).
function rawBrain(name) {
  if (!templatePath) {
    cloneDb(testDir, { name: 'template.db' });
    brain.closeDb(true);
    templatePath = path.join(testDir, 'template.db');
  }
  const target = path.join(testDir, name);
  fs.copyFileSync(templatePath, target);
  const db = new Database(target);
  db.pragma('foreign_keys = ON');
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(LOCAL);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(JSON.stringify({ instanceId: LOCAL }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
  for (const table of ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
    'brain_member_vv', 'brain_sync_conflicts', 'brain_vv', 'brain_local_seq']) {
    db.prepare(`DELETE FROM "${table}"`).run();
  }
  open.push(db);
  return db;
}

function insertKnowledge(db, id, supersededBy = null) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed, superseded_by)
    VALUES (?, 'work', ?, 'p', ?, ?, ?, ?)`)
    .run(id, `subject-${id}`, `object-${id}`, SEEN, SEEN, supersededBy);
}

function knowledgeExists(db, id) {
  return Boolean(db.prepare('SELECT 1 FROM knowledge WHERE id = ?').get(id));
}

function conflictRows(db, reason = null) {
  const sql = reason
    ? 'SELECT * FROM brain_sync_conflicts WHERE reason = ? ORDER BY id ASC'
    : 'SELECT * FROM brain_sync_conflicts ORDER BY id ASC';
  return reason ? db.prepare(sql).all(reason) : db.prepare(sql).all();
}

function tombstone(rowId, originSeq) {
  return { table: 'knowledge', rowId, origin: ORIGIN, originSeq, updatedAt: WIN, deleted: 1 };
}

function entityUpsert(rowId, originSeq) {
  return {
    table: 'entities', rowId, origin: ORIGIN, originSeq, updatedAt: WIN, deleted: 0,
    payload: { id: rowId, canonical_name: rowId, entity_type: 'person', updated_at: WIN },
  };
}

// The middle-entry violator: a knowledge upsert whose payload omits NOT NULL `subject`.
function subjectlessKnowledge(rowId, originSeq) {
  return {
    table: 'knowledge', rowId, origin: ORIGIN, originSeq, updatedAt: WIN, deleted: 0,
    payload: { id: rowId, category: 'work', predicate: 'p', object: 'o', first_seen: SEEN, last_confirmed: SEEN },
  };
}

// The one membership kv row written VERBATIM — the fixture that reproduces a legacy/malformed
// record (a home with no `role`, a padded or over-long home) without going through v2.markMembership.
function writeMembershipRecord(db, value) {
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(v2.MEMBERSHIP_KEY, JSON.stringify(value));
}

describe('brain sync v2 apply — FK-ordered tombstones and per-entry savepoints', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-apply-constraints-'));
  });

  after(async () => {
    for (const db of open.splice(0)) {
      try { db.close(); } catch { /* expected: a test may already have closed it */ }
    }
    try { brain.closeDb(true); } catch { /* expected: no brain was initDb'd, or already closed */ }
    await settle();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('a knowledge tombstone deletes the successor referenced by a later entry', () => {
    const db = rawBrain('case-a.db');
    insertKnowledge(db, 'dcf6380a');
    insertKnowledge(db, '1aaf3dd1', 'dcf6380a');
    // Seeded rows carry local capture clock rows; the page's own ordering is what is under test.
    db.prepare('DELETE FROM brain_row_clock').run();

    const result = v2.applyChanges(db, {
      sourceInstanceId: ORIGIN,
      entries: [tombstone('dcf6380a', 10), tombstone('1aaf3dd1', 20)],
    });

    assert.equal(result.ok, true);
    assert.equal(result.applied, 2);
    assert.equal(result.rejected, 0);
    assert.equal(knowledgeExists(db, 'dcf6380a'), false);
    assert.equal(knowledgeExists(db, '1aaf3dd1'), false);
    assert.equal(result.vector[ORIGIN], 20, 'the vector reaches the page maximum');

    const dropped = conflictRows(db, 'brain_fk_dropped');
    assert.equal(dropped.length, 1, 'exactly one pointer drop is recorded');
    assert.equal(dropped[0].detail, 'tombstone_referrer:1aaf3dd1');
    assert.equal(dropped[0].table_name, 'knowledge');
    assert.equal(dropped[0].row_id, 'dcf6380a');
  });

  it('a referrer outside the page is unlinked without a new clock row', () => {
    const db = rawBrain('case-b.db');
    insertKnowledge(db, 'dcf6380a');
    insertKnowledge(db, '1aaf3dd1', 'dcf6380a');
    const before = db.prepare("SELECT * FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = '1aaf3dd1'").get();
    assert.ok(before, 'the fixture must have a local clock row for the referrer');

    const result = v2.applyChanges(db, { sourceInstanceId: ORIGIN, entries: [tombstone('dcf6380a', 10)] });

    assert.equal(result.ok, true);
    const referrer = db.prepare("SELECT superseded_by FROM knowledge WHERE id = '1aaf3dd1'").get();
    assert.equal(referrer.superseded_by, null, 'the dangling pointer is dropped');
    const after = db.prepare("SELECT * FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = '1aaf3dd1'").get();
    assert.deepEqual(after, before, 'the sentinel must keep the repair out of the clock');
    assert.equal(conflictRows(db).length, 1);
  });

  it('a constraint-violating entry costs one entry, not the page', () => {
    const db = rawBrain('case-c.db');
    const result = v2.applyChanges(db, {
      sourceInstanceId: ORIGIN,
      entries: [entityUpsert('e-1', 10), subjectlessKnowledge('kn-bad', 20), entityUpsert('e-3', 30)],
    });

    assert.equal(result.ok, true);
    assert.equal(result.applied, 2, 'entries 1 and 3 commit');
    assert.equal(result.rejected, 1);
    assert.equal(result.skipped, 1);
    assert.deepEqual(
      db.prepare('SELECT id FROM entities ORDER BY id ASC').all().map((row) => row.id),
      ['e-1', 'e-3'],
    );
    assert.equal(knowledgeExists(db, 'kn-bad'), false, 'the rejected entry leaves nothing behind');

    const rejected = conflictRows(db, 'apply_entry_rejected');
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].detail, /^SQLITE_CONSTRAINT/);
    assert.equal(rejected[0].row_id, 'kn-bad');
    assert.equal(result.vector[ORIGIN], 30, 'the vector advances to the page maximum');
  });

  it('a non-constraint error fails the whole page and persists nothing', () => {
    const db = rawBrain('case-d.db');
    const boom = { id: 'e-boom', updated_at: WIN };
    Object.defineProperty(boom, 'canonical_name', {
      enumerable: true,
      get() { throw new Error('apply-entry-boom'); },
    });
    const vectorBefore = v2.readVector(db).vector;

    assert.throws(() => v2.applyChanges(db, {
      sourceInstanceId: ORIGIN,
      entries: [
        entityUpsert('e-1', 10),
        { table: 'entities', rowId: 'e-boom', origin: ORIGIN, originSeq: 20, updatedAt: WIN, deleted: 0, payload: boom },
        entityUpsert('e-3', 30),
      ],
    }), /apply-entry-boom/);

    assert.equal(db.prepare('SELECT count(*) AS c FROM entities').get().c, 0, 'entry 1 must be rolled back too');
    assert.equal(conflictRows(db).length, 0, 'no ledger row survives a failed page');
    assert.deepEqual(v2.readVector(db).vector, vectorBefore);
  });

  it('a full page of shuffled referrer chains plus violations commits whole', () => {
    const db = rawBrain('case-f.db');
    const pageSize = v2.MAX_APPLY_ENTRIES;
    const ids = [];
    for (let index = 0; index < 50; index += 1) ids.push(`k${String(index).padStart(3, '0')}`);
    // Chains of depth 3: k(3i) <- k(3i+1) <- k(3i+2), the successor always created first so the
    // page can name it before its referrer.
    for (let index = 0; index < ids.length; index += 1) {
      const referrer = index % 3 === 0 ? null : ids[index - 1];
      insertKnowledge(db, ids[index], referrer);
    }
    db.prepare('DELETE FROM brain_row_clock').run();
    db.prepare('DELETE FROM brain_vv').run();

    // The page visits the rows in SHUFFLED id order — a successor can be named before its referrer —
    // while the vector order stays ascending, which is how the hub serves an origin's stream.
    const shuffled = [...ids];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const swap = (index * 7 + 3) % (index + 1);
      [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
    }
    const entries = shuffled.map((id, index) => tombstone(id, index + 1));
    let seq = entries.length;
    for (let index = 0; index < 5; index += 1) {
      seq += 1;
      entries.push(subjectlessKnowledge(`bad-${index}`, seq));
    }
    for (let index = 0; entries.length < pageSize; index += 1) {
      seq += 1;
      entries.push(entityUpsert(`e-${index}`, seq));
    }
    assert.equal(entries.length, pageSize);
    const pageMax = Math.max(...entries.map((entry) => entry.originSeq));

    const result = v2.applyChanges(db, { sourceInstanceId: ORIGIN, entries });

    assert.equal(result.ok, true);
    assert.equal(result.rejected, 5, 'every violating entry is rejected on its own savepoint');
    assert.equal(result.applied, pageSize - 5);
    assert.equal(db.prepare('SELECT count(*) AS c FROM knowledge').get().c, 0, 'all 50 tombstones land');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check(knowledge)').all(), []);
    assert.equal(result.vector[ORIGIN], pageMax, 'the vector reaches the page maximum');
  });

  // ---------------------------------------------------------------------------------------------
  // The OPTIONAL
  // constant-size MEMBERSHIP observation on the vector read. A caller that does not ask for it gets
  // the byte-identical legacy object; a caller that does gets one extra `{homeInstanceId, role}`
  // field read through the SAME brain-sync-membership.readMembership. A RECORDED home that is
  // present and non-empty but unusable is a NAMED refusal, never normalized to `null` — reporting
  // "no home" while a home is recorded is exactly how a caller would be licensed to claim it.
  //
  // These are the STORAGE-level cases of that contract (a bare clone handle: no boot, no HTTP), so
  // they ride rawBrain() above — its before/after own the handles and the temp dir, and it already
  // sets the REAL local identity and clears the replicated tables. The HTTP half of the same
  // contract stays in brain-sync-v2-feed.test.js, next to the route fixtures.
  // ---------------------------------------------------------------------------------------------

  it('the vector read is key-for-key unchanged unless includeMembership is explicitly true', () => {
    const db = rawBrain('membership-keys.db');
    const legacy = v2.readVector(db);
    assert.deepEqual(Object.keys(legacy).sort(), ['clockSeedDone', 'instanceId', 'vector']);
    assert.deepEqual(v2.readVector(db), legacy, 'the default call is the legacy object');
    assert.deepEqual(v2.readVector(db, {}), legacy, 'options {} is the legacy call shape');
    assert.deepEqual(v2.readVector(db, undefined), legacy, 'options undefined is the legacy call shape');
    // (A null options is NOT the legacy shape — lib/storage's selector parser settles that, and this
    // observation did not change it: it stays a coded 400 from parseOriginSelector, not a coercion.)
    const explicitOff = v2.readVector(db, { includeMembership: false });
    assert.deepEqual(explicitOff, legacy, 'an explicit false is still the legacy object');
    assert.equal(Object.prototype.hasOwnProperty.call(explicitOff, 'membership'), false, 'no membership key');
    const on = v2.readVector(db, { includeMembership: true });
    assert.deepEqual(Object.keys(on).sort(), ['clockSeedDone', 'instanceId', 'membership', 'vector']);
    assert.deepEqual(on.vector, legacy.vector, 'the observation never changes the vector');
    assert.equal(on.instanceId, legacy.instanceId);
    assert.equal(on.clockSeedDone, legacy.clockSeedDone);
  });

  it('no record, an empty home and an unknown role all read as nulls without inventing a home', () => {
    const db = rawBrain('membership-absent.db');
    assert.equal(v2.readMembership(db), null, 'fixture: this box has no membership record');
    assert.deepEqual(v2.readVector(db, { includeMembership: true }).membership, { homeInstanceId: null, role: null, homeRevision: 0 });

    // A record whose HOME is absent is not a home claim: the home reads null, and the role is still
    // projected from the actual record.
    for (const raw of [null, '']) {
      writeMembershipRecord(db, { role: 'member', homeInstanceId: raw });
      assert.deepEqual(
        v2.readVector(db, { includeMembership: true }).membership,
        { homeInstanceId: null, role: 'member', homeRevision: 0 },
        `home ${JSON.stringify(raw)} is not a claim`,
      );
    }
    // An unrecognised role is bounded to null; the recorded home presence is retained regardless.
    writeMembershipRecord(db, { role: 'admin', homeInstanceId: 'hub-remote' });
    assert.deepEqual(
      v2.readVector(db, { includeMembership: true }).membership,
      { homeInstanceId: 'hub-remote', role: null, homeRevision: 0 },
      'role is bounded to the known set, home presence is not',
    );
  });

  it('a persisted FOREIGN home is observed as recorded — including a roleless record and inner spaces', () => {
    const db = rawBrain('membership-home.db');
    v2.markMembership(db, { homeInstanceId: 'hub-remote' });
    const observed = v2.readVector(db, { includeMembership: true });
    assert.deepEqual(observed.membership, { homeInstanceId: 'hub-remote', role: 'member', homeRevision: 0 });
    assert.deepEqual(observed.vector, v2.readVector(db).vector, 'the observation writes nothing');
    assert.equal(v2.readMembership(db).homeInstanceId, 'hub-remote', 'the recorded home is untouched');

    // A legacy/malformed record with NO role still reports the home — the two facts are independent.
    writeMembershipRecord(db, { homeInstanceId: 'hub-legacy' });
    assert.deepEqual(
      v2.readVector(db, { includeMembership: true }).membership,
      { homeInstanceId: 'hub-legacy', role: null, homeRevision: 0 },
    );
    // An identity with INNER whitespace is a valid id (only SURROUNDING whitespace is refused).
    writeMembershipRecord(db, { role: 'member', homeInstanceId: 'hub remote 1' });
    assert.deepEqual(
      v2.readVector(db, { includeMembership: true }).membership,
      { homeInstanceId: 'hub remote 1', role: 'member', homeRevision: 0 },
    );

    // …and the legacy read is unchanged by any of it.
    assert.equal(Object.prototype.hasOwnProperty.call(v2.readVector(db), 'membership'), false);
  });

  it('a RECORDED home that is unusable is a named refusal, never normalized to null', () => {
    const db = rawBrain('membership-invalid.db');
    for (const raw of [' hub-a ', 'a'.repeat(161), 42, {}, []]) {
      writeMembershipRecord(db, { role: 'member', homeInstanceId: raw });
      // SQLite's OWN per-connection counter: a true "did this write" probe on the SAME handle, not a
      // comparison of two reads that could agree while a write happened underneath.
      const before = db.prepare('SELECT total_changes() AS c').get().c;
      let error = null;
      try { v2.readVector(db, { includeMembership: true }); } catch (err) { error = err; }
      assert.ok(error, `${JSON.stringify(raw)} must not read as "no home"`);
      assert.equal(error.code, 'BRAIN_POPULATION_MEMBERSHIP_INVALID', `${JSON.stringify(raw)}: code`);
      assert.equal(error.status, 500, `${JSON.stringify(raw)}: status`);
      // The legacy call is untouched by the malformed record, and neither call wrote anything.
      assert.doesNotThrow(() => v2.readVector(db), 'the legacy read never inspects the record');
      assert.equal(db.prepare('SELECT total_changes() AS c').get().c, before, 'a refused observation writes nothing');
    }
  });

  it('a present, non-boolean includeMembership is a coded 400 — never truthy-coerced', () => {
    const db = rawBrain('membership-type.db');
    for (const bad of ['yes', 'true', 'false', '1', 1, 0, null, {}, []]) {
      let error = null;
      try { v2.readVector(db, { includeMembership: bad }); } catch (err) { error = err; }
      assert.ok(error, `${JSON.stringify(bad)} must be refused`);
      assert.equal(error.code, 'BRAIN_SYNC_INVALID_INCLUDE_MEMBERSHIP', `${JSON.stringify(bad)}: code`);
      assert.equal(error.status, 400, `${JSON.stringify(bad)}: status`);
    }
    // The boundary neighbours ARE the booleans, and the selector still rides alongside.
    assert.equal(
      Object.prototype.hasOwnProperty.call(v2.readVector(db, { scope: 'local-origin', includeMembership: true }), 'membership'),
      true,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(v2.readVector(db, { scope: 'local-origin', includeMembership: false }), 'membership'),
      false,
    );
  });
});

describe('brain sync v2 apply — conflict reason widening at boot', () => {
  const OLD_DDL = `CREATE TABLE brain_sync_conflicts (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('lww_lost','memory_identity_conflict','brain_fk_dropped','brain_table_unknown')),
    table_name TEXT NOT NULL,
    row_id TEXT NOT NULL,
    origin_instance_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
  )`;

  function schemaDump(d) {
    return d.prepare('SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name').all()
      .map((row) => ({ ...row, sql: String(row.sql).replace(/\s+/g, ' ').trim() }));
  }

  function insertConflict(d, table, rowId) {
    d.prepare(`INSERT INTO brain_sync_conflicts (at, reason, table_name, row_id, origin_instance_id, origin_seq, detail)
      VALUES (?, 'lww_lost', ?, ?, ?, 1, '')`).run(SEEN, table, rowId, ORIGIN);
  }

  function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }

  function closeBrain() {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
  }

  it('an existing brain widens the CHECK at boot, keeps its rows and is a no-op on a re-run', () => {
    const dir = tmpDir('memda-apply-constraints-mig-');
    try {
      cloneDb(dir);
      const d = brain.getDb();
      // Model a brain created before this change: the shipped table rebuilt with the narrow CHECK, holding rows.
      d.exec('DROP TABLE brain_sync_conflicts');
      d.exec(OLD_DDL);
      d.exec('CREATE INDEX idx_brain_sync_conflicts_probe ON brain_sync_conflicts(row_id)');
      insertConflict(d, 'knowledge', 'row-a');
      insertConflict(d, 'entities', 'row-b');
      assert.throws(
        () => d.prepare(`INSERT INTO brain_sync_conflicts (at, reason, table_name, row_id, origin_instance_id, origin_seq, detail)
          VALUES (?, 'apply_entry_rejected', 'knowledge', 'row-c', ?, 2, '')`).run(SEEN, ORIGIN),
        /CHECK constraint failed/,
        'the narrow CHECK must refuse the new reason',
      );

      assert.doesNotThrow(() => applyBrainSyncSchemaV3(d));

      const rows = conflictRows(d);
      assert.equal(rows.length, 2, 'the existing rows are preserved');
      assert.deepEqual(rows.map((row) => row.row_id).sort(), ['row-a', 'row-b']);
      assert.ok(
        d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_brain_sync_conflicts_probe'").get(),
        'the table index is recreated',
      );
      assert.doesNotThrow(() => d.prepare(`INSERT INTO brain_sync_conflicts (at, reason, table_name, row_id, origin_instance_id, origin_seq, detail)
        VALUES (?, 'apply_entry_rejected', 'knowledge', 'row-c', ?, 2, '')`).run(SEEN, ORIGIN));

      const afterFirst = schemaDump(d);
      assert.doesNotThrow(() => applyBrainSyncSchemaV3(d), 'a second boot must not throw');
      assert.deepEqual(schemaDump(d), afterFirst, 'the schema must be byte-identical after a re-run');
      assert.equal(conflictRows(d).length, 3);
    } finally {
      closeBrain();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a fresh brain already carries the widened CHECK', () => {
    const dir = tmpDir('memda-apply-constraints-fresh-');
    try {
      cloneDb(dir);
      const d = brain.getDb();
      const ddl = String(d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'brain_sync_conflicts'").get().sql);
      assert.match(ddl, /'apply_entry_rejected'/);
      assert.doesNotThrow(() => d.prepare(`INSERT INTO brain_sync_conflicts (at, reason, table_name, row_id, origin_instance_id, origin_seq, detail)
        VALUES (?, 'apply_entry_rejected', 'knowledge', 'row-c', ?, 2, '')`).run(SEEN, ORIGIN));
    } finally {
      closeBrain();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

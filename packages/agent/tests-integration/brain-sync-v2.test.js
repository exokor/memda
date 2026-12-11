'use strict';

// The v2
// clock, the tombstones and the two identities. Acceptance: (trigger inventory),
// (clock/tombstone semantics), (cross-brain id determinism), (the seed walk
// is bounded, resumable, outbox-silent and has no boot-time work).
//
// Every brain here is a temp file (tests/helpers/temp-brain-db cloneDb), never the real
// ~/.memda brain and never a live port. Each describe owns its own clone and closes it.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const schemaModule = require('../brain/schema.js');
const syncStore = require('../brain/brain-sync-store');

const REPLICATED = ['memories', 'knowledge', 'entities', 'people'];
// Tables that must stay host-local — a capture trigger on any of them would
// replicate a cursor, a lock or a read stamp.
const HOST_LOCAL = [
  'kv_store', 'owner', 'loop_checkpoints', 'activity_log', 'runtime_events',
  'embeddings', 'memory_index', 'channel_outbound_locks', 'brain_row_clock',
];
// Migration 105: the three v1 outbox tables must not exist on ANY brain — neither the
// clone a fresh createTables() just built nor one the ladder upgraded.
const RETIRED_V1_TABLES = ['brain_outbox', 'brain_sync_hwm', 'brain_sync_applied'];

function makeDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `memda-brain-sync-v2-${tag}-`));
}

// The write-audit JSONL stream is opened lazily on the first write and closed by closeDb(), whose
// own `audit.close()` is fire-and-forget — so an open still in flight when the directory goes away
// reports ENOENT on stderr. Yield a few turns first: the temp dir must not be removed under it.
async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function cleanup(dir) {
  try { brain.closeDb(true); } catch { /* expected: the describe may already have closed it */ }
  await settle();
  // maxRetries: a late fire-and-forget audit write can land mid-removal (ENOTEMPTY); rmSync retries it.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

// Row builders: the four replicated tables' minimum NOT NULL columns, so a test can insert
// without going through brain.js (the trigger is what is under test, not the writer).
function insertEntityRow(db, id, name) {
  db.prepare("INSERT INTO entities (id, canonical_name, entity_type, updated_at) VALUES (?, ?, 'person', '2026-01-01T00:00:00.000Z')").run(id, name);
}
function insertPersonRow(db, id) {
  db.prepare('INSERT INTO people (id, name) VALUES (?, ?)').run(id, id);
}
function insertKnowledgeRow(db, id) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed)
    VALUES (?, 'work', 's', 'p', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(id, id);
}
function insertMemoryRow(db, id) {
  db.prepare("INSERT INTO memories (id, source, memory_type, content, timestamp) VALUES (?, 'test', 'fact', ?, '2026-01-01T00:00:00.000Z')").run(id, `content ${id}`);
}

function clockOf(db, table, rowId) {
  return db.prepare('SELECT * FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get(table, rowId);
}

describe('(a) v2 capture schema: 12 triggers, the clock columns, the five host-local tables', () => {
  let dir; let db;
  before(() => { dir = makeDir('a'); db = cloneDb(dir, { name: 'brain.db' }); });
  after(async () => { await cleanup(dir); });

  it('installs exactly the 12 capture triggers, and only on the four replicated tables', () => {
    const captures = db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'brain_outbox_%'").all();
    // Exactly 12: the eight v1 names plus one AFTER DELETE per table.
    assert.deepEqual(
      captures.map((t) => t.name).sort(),
      REPLICATED.flatMap((table) => [`brain_outbox_${table}_ad`, `brain_outbox_${table}_ai`, `brain_outbox_${table}_au`]).sort(),
    );
    for (const trigger of captures) {
      assert.ok(REPLICATED.includes(trigger.tbl_name), `${trigger.name} captures ${trigger.tbl_name}, which is not a replicated table`);
    }
    // …and no capture trigger names a host-local table.
    const all = db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger'").all();
    for (const table of HOST_LOCAL) {
      assert.ok(!all.some((t) => t.tbl_name === table), `${table} must not be captured`);
    }
    // (migration 105): a fresh brain carries none of the three v1 outbox tables.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const table of RETIRED_V1_TABLES) {
      assert.ok(!tables.includes(table), `${table} must not be created (v1 outbox transport is retired)`);
    }
  });

  it('gives brain_row_clock an addressable clock (origin_seq, deleted) and its index', () => {
    const columns = db.pragma('table_info(brain_row_clock)').map((row) => row.name);
    for (const column of ['table_name', 'row_id', 'updated_at', 'origin_instance_id', 'origin_seq', 'deleted']) {
      assert.ok(columns.includes(column), `brain_row_clock is missing ${column}`);
    }
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_brain_row_clock_origin'").get(),
      'the (origin_instance_id, origin_seq) walk index must exist',
    );
  });

  it('creates the five host-local v2 tables', () => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const table of ['brain_local_identity', 'brain_local_seq', 'brain_vv', 'brain_member_vv', 'brain_sync_conflicts']) {
      assert.ok(tables.includes(table), `${table} must exist`);
    }
    // The conflict ledger's reason vocabulary is what writes and the UI reads.
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'brain_sync_conflicts'").get().sql;
    for (const reason of ['lww_lost', 'memory_identity_conflict', 'brain_fk_dropped', 'brain_table_unknown']) {
      assert.ok(sql.includes(`'${reason}'`), `brain_sync_conflicts must admit ${reason}`);
    }
  });

  it('published this host identity at boot (the row the triggers stamp from)', () => {
    const row = db.prepare('SELECT instance_id FROM brain_local_identity WHERE id = 1').get();
    assert.ok(row, 'boot must write brain_local_identity');
    assert.equal(row.instance_id, syncStore.localBrainInstanceId(db));
    assert.notEqual(row.instance_id, '');
  });
});

describe('(b) clock and tombstone semantics', () => {
  let dir; let db;
  before(() => { dir = makeDir('b'); db = cloneDb(dir, { name: 'brain.db' }); });
  after(async () => { await cleanup(dir); });

  it('stamps every insert with the local origin and a strictly increasing seq', () => {
    const local = syncStore.localBrainInstanceId(db);
    const seqs = [];
    for (const [table, insert] of [
      ['entities', () => insertEntityRow(db, 'b-ent', 'Ada')],
      ['people', () => insertPersonRow(db, 'b-person')],
      ['knowledge', () => insertKnowledgeRow(db, 'b-kn')],
      ['memories', () => insertMemoryRow(db, 'b-mem')],
    ]) {
      insert();
      const id = { entities: 'b-ent', people: 'b-person', knowledge: 'b-kn', memories: 'b-mem' }[table];
      const clock = clockOf(db, table, id);
      assert.ok(clock, `${table} insert must write a clock row`);
      assert.equal(clock.origin_instance_id, local, `${table} clock origin must be this host`);
      assert.equal(Number(clock.deleted), 0, `${table} insert is not a tombstone`);
      assert.ok(Number(clock.origin_seq) > 0, `${table} clock must carry a seq`);
      seqs.push(Number(clock.origin_seq));
    }
    for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1], 'seqs must strictly increase');
  });

  it('moves the clock on a watched update and keeps one row per replicated row', () => {
    const before = clockOf(db, 'entities', 'b-ent');
    db.prepare("UPDATE entities SET canonical_name = 'Ada Example' WHERE id = 'b-ent'").run();
    const after = clockOf(db, 'entities', 'b-ent');
    assert.ok(Number(after.origin_seq) > Number(before.origin_seq), 'an update is a new seq');
    assert.equal(Number(after.deleted), 0);
    assert.equal(db.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE table_name = 'entities' AND row_id = 'b-ent'").get().c, 1,
      'the clock is compacted: one row per replicated row, not a log');
  });

  it('turns a delete into a tombstone and advances the vector', () => {
    for (const [table, id] of [['entities', 'b-ent'], ['people', 'b-person'], ['knowledge', 'b-kn'], ['memories', 'b-mem']]) {
      const beforeDelete = clockOf(db, table, id);
      db.prepare(`DELETE FROM "${table}" WHERE id = ?`).run(id);
      const tombstone = clockOf(db, table, id);
      assert.equal(Number(tombstone.deleted), 1, `${table} delete must leave a tombstone`);
      assert.ok(Number(tombstone.origin_seq) > Number(beforeDelete.origin_seq), `${table} tombstone must be addressable after the delete`);
      assert.equal(db.prepare(`SELECT count(*) AS c FROM "${table}" WHERE id = ?`).get(id).c, 0, 'the row is really gone');
    }
    const local = syncStore.localBrainInstanceId(db);
    const vv = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(local);
    const maxSeq = db.prepare('SELECT MAX(origin_seq) AS m FROM brain_row_clock').get().m;
    assert.ok(vv, 'brain_vv must hold this host');
    assert.ok(Number(vv.max_seq) >= Number(maxSeq), 'the vector must cover every seq this host minted');
  });

  it('suppresses clock capture entirely while the apply sentinel is present', () => {
    schemaModule.createBrainSyncSentinel(db);
    try {
      insertEntityRow(db, 'b-sentinel', 'Quiet');
    } finally {
      schemaModule.dropBrainSyncSentinel(db);
    }
    assert.equal(clockOf(db, 'entities', 'b-sentinel'), undefined, 'an applied row must not be re-stamped');
    // The sentinel is gone again: the next write captures.
    insertEntityRow(db, 'b-after-sentinel', 'Loud');
    assert.ok(clockOf(db, 'entities', 'b-after-sentinel'));
  });
});

describe('(d) a write is legal before this host knows its identity', () => {
  let dir; let db;
  before(() => {
    dir = makeDir('d');
    db = cloneDb(dir, { name: 'brain.db' });
    db.prepare('DELETE FROM brain_local_identity').run();
  });
  after(async () => { await cleanup(dir); });

  it("stamps '' (this host, the v1 convention) and still bumps the sequence", () => {
    insertPersonRow(db, 'd-person');
    const clock = clockOf(db, 'people', 'd-person');
    assert.ok(clock, 'the write must not fail');
    assert.equal(clock.origin_instance_id, '');
    assert.ok(Number(clock.origin_seq) > 0);
    const seq = db.prepare('SELECT next_seq FROM brain_local_seq WHERE id = 1').get();
    assert.ok(seq && Number(seq.next_seq) >= Number(clock.origin_seq));
  });

  it('refuses to seed — and says why — while the identity is unknown', () => {
    // The store reads the host identity from kv_store (then owner) — brain_local_identity is
    // only the copy the triggers stamp from, so both have to be gone for the store to answer ''.
    db.prepare("DELETE FROM kv_store WHERE key = 'brain_instance_identity'").run();
    db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
    assert.equal(syncStore.localBrainInstanceId(db), '');
    const page = syncStore.seedClockPage(db, { limit: 100 });
    assert.deepEqual(
      { seeded: page.seeded, rewritten: page.rewritten, done: page.done, reason: page.reason },
      { seeded: 0, rewritten: 0, done: false, reason: 'identity_unknown' },
    );
    assert.equal(syncStore.clockSeedState(db).done, false);
  });
});

describe('(e) identity is derived, so two machines agree', () => {
  let dir;
  before(() => { dir = makeDir('e'); });
  after(async () => { await cleanup(dir); });

  it('mints the same memory id for the same (source, source_id) on two different brains', () => {
    const mem = {
      source: 'imessage', source_id: 'guid-1', memory_type: 'fact',
      content: 'same item', timestamp: '2026-01-01T00:00:00.000Z',
    };
    const first = cloneDb(dir, { name: 'brain-a.db' });
    const firstId = brain.insertMemory(mem).id;
    brain.closeDb(true);

    const second = cloneDb(dir, { name: 'brain-b.db' });
    const secondId = brain.insertMemory(mem).id;
    assert.equal(secondId, firstId, 'the second machine must mint the same id');
    assert.equal(second.prepare('SELECT count(*) AS c FROM memories WHERE source_id = ?').get('guid-1').c, 1);
    // The pre-existing (source, source_id) dedupe still wins on a brain that already holds it.
    assert.equal(brain.insertMemory(mem), null);
    brain.closeDb(true);
  });

  it('collapses two spellings of the same entity onto one row', () => {
    const db = cloneDb(dir, { name: 'brain-c.db' });
    const first = brain.insertEntity({ canonical_name: 'Ada Example', entity_type: 'person' });
    const second = brain.insertEntity({ canonical_name: 'ada example', entity_type: 'person' });
    assert.equal(second.id, first.id, 'case must not fork entity identity');
    assert.equal(db.prepare("SELECT count(*) AS c FROM entities WHERE LOWER(canonical_name) = 'ada example'").get().c, 1);
    assert.equal(db.prepare('SELECT count(*) AS c FROM entities WHERE id = ?').get(first.id).c, 1);
    // A different type is a different entity (the type is part of the derived identity).
    const other = brain.insertEntity({ canonical_name: 'Ada Example', entity_type: 'project' });
    assert.notEqual(other.id, first.id);
    brain.closeDb(true);
  });
});

describe('(f) the clock seed walk is bounded, resumable and outbox-silent', () => {
  const MEMORIES = 5000;
  const KNOWLEDGE = 300;
  const ENTITIES = 50;
  const ADOPTED = 5;
  let dir; let db;
  before(() => {
    dir = makeDir('f');
    db = cloneDb(dir, { name: 'brain.db' });
    // Build the "pre-v2 history" the walk exists for: rows with no clock row at all.
    schemaModule.createBrainSyncSentinel(db);
    try {
      db.transaction(() => {
        db.prepare('DELETE FROM brain_row_clock').run();
        db.prepare('DELETE FROM brain_local_seq').run();
        db.prepare('DELETE FROM brain_vv').run();
        for (const table of REPLICATED) db.prepare(`DELETE FROM "${table}"`).run();
        for (let i = 0; i < ENTITIES; i += 1) insertEntityRow(db, `f-ent-${i}`, `E${i}`);
        for (let i = 0; i < KNOWLEDGE; i += 1) insertKnowledgeRow(db, `f-kn-${i}`);
        for (let i = 0; i < MEMORIES; i += 1) insertMemoryRow(db, `f-mem-${i}`);
      })();
    } finally {
      schemaModule.dropBrainSyncSentinel(db);
    }
    // Five v1-shaped clock rows (origin '' = "this host", seq 0) for rows that DO exist: the
    // walk must adopt them, not skip the rows.
    db.transaction(() => {
      for (let i = 0; i < ADOPTED; i += 1) {
        db.prepare(`INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
          VALUES ('memories', ?, ?, '', 0, 0)`).run(`f-mem-${i}`, syncStore.BACKFILL_CLOCK);
      }
    })();
  });
  after(async () => { await cleanup(dir); });

  it('walks every row once, in bounded pages, and never writes an outbox row', () => {
    const total = MEMORIES + KNOWLEDGE + ENTITIES;
    assert.equal(syncStore.clockSeedState(db).done, false, 'the walk starts pending');
    assert.equal(syncStore.clockSeedState(db).table, 'entities', 'entities walk first');

    let calls = 0;
    let seeded = 0;
    let rewritten = 0;
    let state = syncStore.clockSeedState(db);
    while (!state.done && calls < 100) {
      const page = syncStore.seedClockPage(db, { limit: 1000 });
      calls += 1;
      assert.ok(page.seeded + page.rewritten <= 1000, `page ${calls} touched ${page.seeded + page.rewritten} rows`);
      seeded += page.seeded;
      rewritten += page.rewritten;
      state = syncStore.clockSeedState(db);
    }

    assert.equal(state.done, true, 'the walk must finish');
    assert.ok(calls >= 6, `expected several bounded pages, saw ${calls}`);
    assert.equal(rewritten, ADOPTED, 'the v1-shaped rows were adopted');
    assert.equal(seeded, total - ADOPTED, 'every row that had no clock row got exactly one');
    assert.equal(db.prepare('SELECT count(*) AS c FROM brain_row_clock').get().c, total);
    assert.equal(db.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE origin_instance_id = ''").get().c, 0);
    assert.equal(db.prepare('SELECT count(*) AS c FROM brain_row_clock WHERE origin_seq IS NULL OR origin_seq <= 0').get().c, 0);
    assert.ok(db.prepare("SELECT count(*) AS c FROM brain_row_clock WHERE deleted <> 0").get().c === 0, 'a seed is not a delete');
    // (migration 105): there is no outbox to enqueue into any more — the walk must be a
    // no-op on it, which is now structural (the table does not exist).
    for (const table of RETIRED_V1_TABLES) {
      assert.equal(db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).c, 0,
        `${table} must not exist (v1 outbox transport retired)`);
    }
    const local = syncStore.localBrainInstanceId(db);
    const vv = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(local);
    assert.ok(vv && Number(vv.max_seq) > 0, 'the vector must cover the seeded seqs');
  });

  it('is a no-op once done', () => {
    const page = syncStore.seedClockPage(db, { limit: 1000 });
    assert.deepEqual({ seeded: page.seeded, rewritten: page.rewritten, done: page.done }, { seeded: 0, rewritten: 0, done: true });
    assert.equal(syncStore.clockSeedState(db).done, true);
  });
});

describe('(g) the v2/v3 DDL is idempotent, and both paths end with the same schema', () => {
  let dir; let db;
  before(() => { dir = makeDir('g'); db = cloneDb(dir, { name: 'brain.db' }); });
  after(async () => { await cleanup(dir); });

  // The objects the sync DDL owns — deliberately NOT everything named `brain_%`: a real brain
  // carries unrelated tables from other migrations (`brain_metadata`, …) that neither path under
  // test creates, and comparing those would test the fixture, not the upgrade.
  const SYNC_OBJECTS = `(
    name LIKE 'brain_outbox%' OR name LIKE 'brain_row_clock%' OR name LIKE 'brain_local_%'
    OR name IN ('brain_vv', 'brain_member_vv') OR name LIKE 'brain_sync_%'
    OR name LIKE 'idx_brain_row_clock%'
  )`;
  const dumpSyncObjects = (handle) => handle.prepare(
    `SELECT type, name, sql FROM sqlite_master WHERE ${SYNC_OBJECTS} ORDER BY type, name`,
  ).all();

  it('re-running ensureBrainSyncSchemaV2/V3 changes nothing', () => {
    const before = dumpSyncObjects(db);
    // 6 tables + 1 index + 12 capture triggers; the three v1 outbox tables are gone.
    assert.ok(before.length >= 19, `expected the sync objects, saw ${before.length}`);
    schemaModule.ensureBrainSyncSchemaV2(db);
    schemaModule.ensureBrainSyncSchemaV3(db);
    schemaModule.ensureBrainSyncSchemaV2(db);
    schemaModule.ensureBrainSyncSchemaV3(db);
    assert.deepEqual(dumpSyncObjects(db), before);
  });

  it('a pre-v2 brain upgraded by 103 still matches the fresh install object for object', () => {
    // A pre-v2 database: the four replicated tables exactly as this brain declares them, plus
    // the pre-v2 clock DDL. Migration 104's body is ensureBrainSyncSchemaV2 (MIGRATIONS[104]).
    const v1 = new Database(':memory:');
    try {
      for (const table of REPLICATED) {
        v1.exec(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql);
      }
      schemaModule.ensureBrainSyncSchema(v1);
      assert.equal(v1.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c, 0,
        'the post-104 DDL installs no trigger on its own — the capture triggers are the v2 builder’s');
      schemaModule.ensureBrainSyncSchemaV2(v1);
      schemaModule.ensureBrainSyncSchemaV3(v1);
      assert.deepEqual(dumpSyncObjects(v1), dumpSyncObjects(db));
    } finally {
      v1.close();
    }
  });

  // (migration 105) — the acceptance for a MIGRATED brain. The fixture is a v104 database:
  // the four replicated tables, the three v1 outbox tables WITH ROWS, and the v1 capture triggers
  // whose ai/au bodies appended `INSERT INTO brain_outbox`. The v1 text is written out here
  // because production code no longer carries it (that is what 104 deleted).
  function makeV104Fixture() {
    const v104 = new Database(':memory:');
    for (const table of REPLICATED) {
      v104.exec(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql);
    }
    // The v104 shape: the v2 clock/vv tables and the 12 capture triggers, whose ai/au bodies
    // appended the v1 outbox INSERT plus the three v1 tables.
    schemaModule.ensureBrainSyncSchema(v104);
    schemaModule.ensureBrainSyncSchemaV2(v104);
    v104.exec(`
      CREATE TABLE brain_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL UNIQUE,
        table_name TEXT NOT NULL,
        row_id TEXT NOT NULL,
        op TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        origin_instance_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE brain_sync_hwm (origin_instance_id TEXT PRIMARY KEY, through_seq INTEGER NOT NULL);
      CREATE TABLE brain_sync_applied (operation_id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
      DROP TRIGGER IF EXISTS brain_outbox_entities_ai;
      DROP TRIGGER IF EXISTS brain_outbox_entities_au;
      CREATE TRIGGER brain_outbox_entities_ai AFTER INSERT ON entities
      WHEN NOT EXISTS (SELECT 1 FROM pragma_table_list WHERE name = 'brain_sync_applying')
      BEGIN
        INSERT INTO brain_local_seq (id, next_seq) VALUES (1, 1)
        ON CONFLICT(id) DO UPDATE SET next_seq = next_seq + 1;
        INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
        VALUES ('entities', new.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '', (SELECT next_seq FROM brain_local_seq WHERE id = 1), 0)
        ON CONFLICT(table_name, row_id) DO UPDATE SET updated_at = excluded.updated_at;
        INSERT INTO brain_outbox (operation_id, table_name, row_id, op, updated_at, origin_instance_id)
        VALUES (new.id, 'entities', new.id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '');
      END;
      CREATE TRIGGER brain_outbox_entities_au AFTER UPDATE OF "canonical_name", "entity_type", "aliases", "properties", "updated_at" ON entities
      WHEN NOT EXISTS (SELECT 1 FROM pragma_table_list WHERE name = 'brain_sync_applying')
      BEGIN
        INSERT INTO brain_outbox (operation_id, table_name, row_id, op, updated_at, origin_instance_id)
        VALUES (new.id, 'entities', new.id, 'upsert', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '');
      END;
      INSERT INTO brain_outbox (operation_id, table_name, row_id, op, updated_at, origin_instance_id)
        VALUES ('old-op-1', 'entities', 'legacy-1', 'upsert', '2026-01-01T00:00:00.000Z', '');
      INSERT INTO brain_sync_applied (operation_id, applied_at) VALUES ('old-op-1', '2026-01-01T00:00:00.000Z');
      INSERT INTO brain_sync_hwm (origin_instance_id, through_seq) VALUES ('box', 7);
    `);
    return v104;
  }

  it('migration 105 drops the v1 tables, rewrites the capture triggers and still stamps a write', () => {
    const v104 = makeV104Fixture();
    try {
      assert.equal(v104.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'brain_outbox'").get().c, 1,
        'the fixture must really carry the v1 outbox table');
      assert.equal(v104.prepare('SELECT count(*) AS c FROM brain_outbox').get().c, 1, '…with rows in it');
      assert.match(
        v104.prepare("SELECT sql FROM sqlite_master WHERE name = 'brain_outbox_entities_ai'").get().sql,
        /INSERT INTO brain_outbox/,
        'the v1 trigger body is what migration 105 has to notice',
      );

      schemaModule.ensureBrainSyncSchemaV3(v104);

      const tables = v104.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
      for (const table of RETIRED_V1_TABLES) {
        assert.ok(!tables.includes(table), `${table} must be dropped by migration 105`);
      }
      const triggers = v104.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all();
      assert.equal(triggers.length, 12, 'the 12 capture triggers (8 ai/au + 4 ad) remain');
      for (const trigger of triggers) {
        assert.ok(!String(trigger.sql).includes('INSERT INTO brain_outbox'),
          `${trigger.name} must no longer append a v1 outbox row`);
      }

      // v2 behaviour is untouched: a write still stamps the clock, mints a seq and advances the vector.
      insertEntityRow(v104, 'm104-ent', 'After Migration');
      const clock = clockOf(v104, 'entities', 'm104-ent');
      assert.ok(clock, 'the write must still be captured');
      assert.ok(Number(clock.origin_seq) > 0, 'the write must still mint an origin_seq');
      assert.equal(Number(clock.deleted), 0);
      const local = syncStore.localBrainInstanceId(v104);
      const vv = v104.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(local);
      assert.ok(vv && Number(vv.max_seq) >= Number(clock.origin_seq), 'brain_vv must still advance');

      // …and the migrated schema is the fresh schema, object for object.
      assert.deepEqual(dumpSyncObjects(v104), dumpSyncObjects(db));
    } finally {
      v104.close();
    }
  });

  it('re-running migration 105 on the migrated brain is a no-op', () => {
    const v104 = makeV104Fixture();
    try {
      schemaModule.ensureBrainSyncSchemaV3(v104);
      const once = dumpSyncObjects(v104);
      schemaModule.ensureBrainSyncSchemaV3(v104);
      assert.deepEqual(dumpSyncObjects(v104), once);
    } finally {
      v104.close();
    }
  });
});

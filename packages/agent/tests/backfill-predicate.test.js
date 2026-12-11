'use strict';

// loops/backfill.js used to define "memory not yet embedded" three different
// ways (drain anti-join with no entity_type filter, count-estimator subtraction that
// double-counted len<=10 rows embedded elsewhere, integrity total with no entity_type
// filter on its numerator) and they disagreed by tens of thousands of rows on the
// live DB. loops/backfill-predicate.js is now the single source of truth for the
// WHERE fragment and the counts derived from it — these tests lock in that:
//   (a) countUnembedded respects entity_type='memory' discipline and the len>10 floor,
//   (b) backfill.js itself no longer contains the old inline duplicate definitions.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const backfillPredicate = require('../loops/backfill-predicate');

const MODEL = 'nomic-embed-text';

function makeDb() {
  const db = new Database(':memory:');
  db.prepare(`
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT,
      archived_at TEXT
    )
  `).run();
  db.prepare(`
    CREATE TABLE embedding_map (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT,
      UNIQUE(entity_id, model)
    )
  `).run();
  db.prepare('CREATE INDEX idx_embedding_map_type ON embedding_map(entity_type)').run();
  db.prepare('CREATE INDEX idx_embedding_map_model ON embedding_map(model)').run();
  return db;
}

describe('backfill-predicate', () => {
  let db;

  before(() => {
    db = makeDb();
  });

  after(() => {
    db.close();
  });

  it('countUnembedded excludes rows embedded with entity_type="memory" for the active model', () => {
    const insMem = db.prepare('INSERT INTO memories (id, content) VALUES (?, ?)');
    const insEmb = db.prepare(
      "INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, ?, ?, datetime('now'))"
    );

    // 1: embedded as memory for the active model — should NOT count as unembedded.
    insMem.run(1, 'a genuinely long memory content string');
    insEmb.run('1', 'memory', MODEL);

    // 2: mapped ONLY under a knowledge-typed row for the SAME id — entity_type
    // discipline means this must still count as an unembedded memory.
    insMem.run(2, 'another genuinely long memory content string');
    insEmb.run('2', 'knowledge', MODEL);

    // 3: len <= 10, no embedding — must be excluded by the length floor either way.
    insMem.run(3, 'short');

    // 4: long content, no embedding at all — must count as unembedded.
    insMem.run(4, 'yet another sufficiently long memory content string');

    // 5: embedded as memory but for a DIFFERENT model — must still count as
    // unembedded for the active model.
    insMem.run(5, 'a fifth sufficiently long memory content string');
    insEmb.run('5', 'memory', 'some-other-model');

    const count = backfillPredicate.countUnembedded(db, MODEL);
    assert.equal(count, 3, 'ids 2, 4, 5 are unembedded for the active model');
  });

  it('embeddableTotal counts all len>10 memories regardless of embedding state', () => {
    const total = backfillPredicate.embeddableTotal(db);
    assert.equal(total, 4, 'ids 1,2,4,5 have content length > 10; id 3 does not');
  });

  it('embedMaxAttempts defaults to 3 and honors MEMDA_EMBED_MAX_ATTEMPTS', () => {
    const saved = process.env.MEMDA_EMBED_MAX_ATTEMPTS;
    delete process.env.MEMDA_EMBED_MAX_ATTEMPTS;
    assert.equal(backfillPredicate.embedMaxAttempts(), 3);
    process.env.MEMDA_EMBED_MAX_ATTEMPTS = '7';
    assert.equal(backfillPredicate.embedMaxAttempts(), 7);
    if (saved === undefined) delete process.env.MEMDA_EMBED_MAX_ATTEMPTS;
    else process.env.MEMDA_EMBED_MAX_ATTEMPTS = saved;
  });

  it('an archived memory is never an embed-backfill candidate', () => {
    const db2 = makeDb();
    try {
      const ins = db2.prepare('INSERT INTO memories (id, content, archived_at) VALUES (?, ?, ?)');
      ins.run(201, 'a live memory with enough content to embed', null);
      ins.run(202, 'an archived memory with enough content to embed', '2026-01-01T00:00:00Z');
      const { sql } = backfillPredicate.unembeddedWhere(db2, { alias: 'm' });
      const ids = db2.prepare(`SELECT m.id FROM memories m WHERE ${sql}`).all({ model: MODEL, maxAttempts: 3 }).map((r) => r.id);
      assert.deepEqual(ids, [201]);
      assert.equal(backfillPredicate.countUnembedded(db2, MODEL), 1);
    } finally {
      db2.close();
    }
  });

  it('countEmbedFailed returns 0 when memories has no embed_failed_count column (today\'s schema)', () => {
    assert.equal(backfillPredicate.countEmbedFailed(db, MODEL), 0);
  });

  it('unembeddedWhere omits the embed_failed_count clause when the column does not exist', () => {
    const { sql } = backfillPredicate.unembeddedWhere(db, { alias: 'm' });
    assert.ok(!/embed_failed_count/.test(sql), `expected no embed_failed_count clause, got: ${sql}`);
    assert.ok(/NOT EXISTS/.test(sql));
    assert.ok(/entity_type = 'memory'/.test(sql));
  });

  it('unembeddedWhere includes the embed_failed_count clause once the column exists', () => {
    const db2 = makeDb();
    try {
      db2.prepare('ALTER TABLE memories ADD COLUMN embed_failed_count INTEGER').run();
      const { sql } = backfillPredicate.unembeddedWhere(db2, { alias: 'm' });
      assert.ok(/embed_failed_count/.test(sql), `expected embed_failed_count clause, got: ${sql}`);
    } finally {
      db2.close();
    }
  });

  it('a row with embed_failed_count >= max attempts is quarantined out of countUnembedded; below max it still counts', () => {
    const db2 = makeDb();
    try {
      db2.prepare('ALTER TABLE memories ADD COLUMN embed_failed_count INTEGER').run();
      const insMem = db2.prepare('INSERT INTO memories (id, content, embed_failed_count) VALUES (?, ?, ?)');

      // Quarantined: 3 failures >= default embedMaxAttempts() of 3 — excluded.
      insMem.run(101, 'a sufficiently long memory content string for quarantine', 3);
      // Still eligible: 2 failures < 3 — still counts as unembedded.
      insMem.run(102, 'another sufficiently long memory content string here', 2);

      const count = backfillPredicate.countUnembedded(db2, MODEL);
      assert.equal(count, 1, 'only id 102 (embed_failed_count=2) should count as unembedded');

      const failedCount = backfillPredicate.countEmbedFailed(db2, MODEL);
      assert.equal(failedCount, 1, 'only id 101 (embed_failed_count=3) should count as quarantined/failed');
    } finally {
      db2.close();
    }
  });
});

describe('backfill-predicate — source scan (loops/backfill.js no longer duplicates the predicate)', () => {
  const backfillJsPath = path.join(__dirname, '..', 'loops', 'backfill.js');
  const predicateModulePath = path.join(__dirname, '..', 'loops', 'backfill-predicate.js');

  it('the predicate module file exists', () => {
    assert.ok(fs.existsSync(predicateModulePath), `expected ${predicateModulePath} to exist`);
  });

  it('backfill.js requires the shared predicate module', () => {
    const src = fs.readFileSync(backfillJsPath, 'utf8');
    assert.ok(/require\(['"]\.\/backfill-predicate['"]\)/.test(src), 'expected backfill.js to require ./backfill-predicate');
    assert.ok(/unembeddedWhere/.test(src), 'expected backfill.js to call unembeddedWhere');
  });

  it('backfill.js no longer defines embeddableMemoryTotal (the old cached estimator)', () => {
    const src = fs.readFileSync(backfillJsPath, 'utf8');
    assert.ok(!/embeddableMemoryTotal/.test(src), 'embeddableMemoryTotal should be gone — replaced by backfillPredicate.embeddableTotal');
  });

  it('backfill.js contains no inline LEFT JOIN embedding_map (the old drain anti-join)', () => {
    const src = fs.readFileSync(backfillJsPath, 'utf8');
    assert.ok(!/LEFT JOIN embedding_map/.test(src), 'expected no inline LEFT JOIN embedding_map — drain must use unembeddedWhere()');
  });

  it('backfill.js contains no inline "count(*) FROM embedding_map" (checkIntegrity\'s numerator delegates to backfillPredicate.countUnembedded)', () => {
    const src = fs.readFileSync(backfillJsPath, 'utf8');
    const matches = src.match(/count\(\*\)\s+as\s+c\s+FROM\s+embedding_map/gi) || [];
    // Left exactly one survivor here: checkIntegrity's numerator, out of
    // scope. The fix replaced it with backfillPredicate.countUnembedded()
    // (memory-scoped, matching the drain/count predicate) — zero survivors now.
    assert.equal(matches.length, 0, `expected no inline "count(*) FROM embedding_map" — checkIntegrity should delegate to backfillPredicate.countUnembedded(), found ${matches.length}`);
  });

  it('ENTITY_BATCH is 100 — one entity-link tick stays well under the owner write bound', () => {
    const src = fs.readFileSync(backfillJsPath, 'utf8');
    assert.ok(/const ENTITY_BATCH = 100;/.test(src), 'expected `const ENTITY_BATCH = 100;` in loops/backfill.js');
    assert.ok(!/ENTITY_BATCH = 500/.test(src), 'no `ENTITY_BATCH = 500` may survive — the batch must be 100');
  });
});

// Source pin (the DB-backed tests live in tests-integration/backfill-integrity.test.js).
describe('backfill boot check off the main thread source pin', () => {
  it('agent.js boot no longer awaits checkIntegrity/getProgress and prints [boot-post]', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
    assert.ok(!/await backfill\.checkIntegrity\(\)/.test(src));
    assert.ok(!/backfill\.getProgress\(\)/.test(src));
    assert.ok(/backfill\.bootCheck\(\)/.test(src));
    assert.ok(/\[boot-post\] schedulerRegisterMs=/.test(src));
  });
});

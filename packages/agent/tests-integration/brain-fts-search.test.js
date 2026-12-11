'use strict';

// Regressions: searchMemories FTS5 fast path (with LIKE fallback),
// json_each alias resolution, setKv busy-fallback via the owner write queue,
// and the WAL/checkpoint pragma hygiene.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { waitFor } = require('../../../tools/wait-for');

let tempDir = null;

// External-content FTS + triggers.
function createFts(db) {
  db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(
    content, source, participants, source_channel,
    content='memories', content_rowid='rowid', tokenize='porter unicode61')`);
  db.exec(`CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
    VALUES (NEW.rowid, NEW.content, NEW.source, COALESCE(NEW.participants,''), COALESCE(NEW.source_channel,''));
  END`);
  db.exec(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`);
}

function addMemory(content, opts = {}) {
  return brain.insertMemory({
    source: opts.source || 'test',
    memory_type: opts.memory_type || 'note',
    content,
    timestamp: opts.timestamp || new Date().toISOString(),
  });
}

describe('searchMemories: FTS5 fast path with LIKE fallback', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-fts-search-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
    createFts(brain.getDb());
    addMemory('Discussed the garden roster with the club members');
    addMemory('Garden roster follow-up: seed list locked', { source: 'slack' });
    addMemory('Grocery list: milk, eggs, exampleco order for dinner');
    addMemory('Old note about the garden from last year', { timestamp: '2025-01-01T00:00:00.000Z' });
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('sets synchronous=NORMAL and a raised wal_autocheckpoint', () => {
    const db = brain.getDb();
    assert.equal(db.pragma('synchronous', { simple: true }), 1);
    assert.equal(db.pragma('wal_autocheckpoint', { simple: true }), 4000);
  });

  it('finds word matches via FTS with higher-is-better match_score', () => {
    const rows = brain.searchMemories({ query: 'garden roster' });
    assert.ok(rows.length >= 2);
    for (const row of rows) {
      assert.ok(typeof row.match_score === 'number');
      assert.ok(row.content, 'full row shape preserved');
    }
    // Both-term rows must outrank single-term rows.
    const scores = rows.map((r) => r.match_score);
    assert.deepEqual([...scores].sort((a, b) => b - a), scores);
  });

  it('applies source and since filters on the FTS path', () => {
    const slackOnly = brain.searchMemories({ query: 'garden', source: 'slack' });
    assert.ok(slackOnly.length >= 1);
    assert.ok(slackOnly.every((r) => r.source === 'slack'));

    const recentOnly = brain.searchMemories({ query: 'garden', since: '2026-01-01' });
    assert.ok(recentOnly.every((r) => r.timestamp >= '2026-01-01'));
  });

  it('falls back to LIKE for substring-inside-word queries', () => {
    // FTS tokenizes on word boundaries; "xamplec" only matches via LIKE.
    const rows = brain.searchMemories({ query: 'xamplec' });
    assert.equal(rows.length, 1);
    assert.match(rows[0].content, /exampleco/);
  });

  it('survives FTS-hostile input (quotes/operators) without throwing', () => {
    const rows = brain.searchMemories({ query: '"garden AND (roster' });
    assert.ok(Array.isArray(rows));
  });

  it('archived memories never surface on either path', () => {
    const { id } = addMemory('archived garden entry that must not appear');
    brain.getDb().prepare("UPDATE memories SET archived_at = datetime('now') WHERE id = ?").run(id);
    const rows = brain.searchMemories({ query: 'archived garden entry' });
    assert.ok(rows.every((r) => r.id !== id));
  });
});

describe('resolvePersonIdentities: alias lookup stays in SQLite', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-alias-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
    const db = brain.getDb();
    db.prepare(`INSERT INTO people (id, name, aliases) VALUES ('p1', 'Jordan Example', '["JD","jordy"]')`).run();
    db.prepare(`INSERT INTO people (id, name, aliases) VALUES ('p2', 'Broken Row', 'not-json')`).run();
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('resolves a person by alias', () => {
    const out = brain.resolvePersonIdentities('jordy');
    assert.equal(out.found, true);
    assert.equal(out.canonical, 'Jordan Example');
  });

  it('tolerates malformed alias JSON in other rows', () => {
    const out = brain.resolvePersonIdentities('JD');
    assert.equal(out.found, true);
    assert.equal(out.canonical, 'Jordan Example');
  });
});

describe('setKv: lock-busy writes defer through the owner queue instead of dropping', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-setkv-busy-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('recovers the write after a transient SQLITE_WRITE_LOCK_BUSY', async () => {
    const db = brain.getDb();
    const realPrepare = db.prepare.bind(db);
    let failures = 0;
    db.prepare = (sql) => {
      if (/INSERT INTO kv_store/.test(String(sql)) && failures === 0) {
        failures += 1;
        const err = new Error('SQLite write lock busy (simulated)');
        err.code = 'SQLITE_WRITE_LOCK_BUSY';
        throw err;
      }
      return realPrepare(sql);
    };
    try {
      assert.doesNotThrow(() => brain.setKv('busy:test:key', 'v1'));
    } finally {
      db.prepare = realPrepare;
    }
    // The deferred owner-queue write lands asynchronously. Wait on the exact
    // state the assertions below read: the resolved value IS the
    // post-condition, so there is no clock budget and no poll interval.
    const value = await waitFor(() => brain.getKv('busy:test:key'), {
      label: 'deferred owner-queue write lands',
    });
    assert.equal(value, 'v1');
    assert.equal(failures, 1);
  });

  it('non-busy errors still throw (no silent swallowing)', () => {
    const db = brain.getDb();
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/INSERT INTO kv_store/.test(String(sql))) {
        const err = new Error('disk I/O error');
        err.code = 'SQLITE_IOERR';
        throw err;
      }
      return realPrepare(sql);
    };
    try {
      assert.throws(() => brain.setKv('busy:test:key2', 'v2'), /disk I\/O error/);
    } finally {
      db.prepare = realPrepare;
    }
  });
});

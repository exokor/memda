'use strict';

// Phase 3: row-store reads (keyset/offset pagination, turns, token sum, availability
// gate) AND migration safety for EXISTING users — an old transcript_events table
// (pre-migration, no new columns) must upgrade idempotently without losing rows.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const dbModule = require('../db');
const TS = require('../lib/transcript-store');
const tempDb = require('../tests/helpers/temp-db');
const { ensureTranscriptTables, ingestJsonlFile } = TS;

function withTempDb(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  try {
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
    ensureTranscriptTables(dbModule.getDb());
    return fn({ dir, db: dbModule.getDb() });
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const line = (row) => `${JSON.stringify(row)}\n`;
const cUser = (text, uuid, ts) => ({ type: 'user', timestamp: ts, uuid, message: { role: 'user', content: [{ type: 'text', text }] } });
const cAsst = (text, ts) => ({ type: 'assistant', timestamp: ts, parentUuid: 'p', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text }] } });

function buildConvo(db, dir, n) {
  const file = path.join(dir, 's.jsonl');
  let body = '';
  for (let i = 1; i <= n; i++) {
    body += line(cUser(`prompt ${i}`, `u${i}`, `2026-06-06T10:${String(i).padStart(2, '0')}:00.000Z`));
    body += line(cAsst(`answer ${i}`, `2026-06-06T10:${String(i).padStart(2, '0')}:01.000Z`));
  }
  fs.writeFileSync(file, body);
  ingestJsonlFile(db, { filePath: file, agentSessionId: 's', ctmSessionId: 'ctm', provider: 'claude' });
}

test('Phase 3: newest-first pagination covers the full timeline with no gaps/dupes', () => {
  withTempDb('ctm-rows-read-', ({ dir, db }) => {
    buildConvo(db, dir, 10); // 20 messages, 10 turns
    assert.equal(TS.countSessionMessages(db, ['ctm']), 20);
    assert.equal(TS.sessionMessagesRowsAvailable(db, ['ctm']), true);

    // Walk pages of 7 (newest-first) and reassemble; must equal the full chronological list.
    const seen = [];
    let offset = 0, guard = 0;
    while (guard++ < 100) {
      const page = TS.getSessionMessagesPage(db, ['ctm'], { offset, limit: 7 });
      seen.unshift(...page.messages.map(m => `${m.role}:${m.text}`));
      if (!page.has_more) break;
      offset = page.next_offset;
    }
    const expected = [];
    for (let i = 1; i <= 10; i++) { expected.push(`user:prompt ${i}`, `assistant:answer ${i}`); }
    assert.deepEqual(seen, expected, 'all pages reassemble the full timeline, in order, once');
    // offset 0 returns the most recent limit.
    const head = TS.getSessionMessagesPage(db, ['ctm'], { offset: 0, limit: 2 });
    assert.deepEqual(head.messages.map(m => m.text), ['prompt 10', 'answer 10']);
    assert.equal(head.has_more, true);
  });
});

test('Phase 3: turns page groups prompt+answer and reports turn metadata', () => {
  withTempDb('ctm-rows-turns-', ({ dir, db }) => {
    buildConvo(db, dir, 5); // 5 turns
    const page = TS.getSessionTurnsPage(db, ['ctm'], { offset: 0, limit: 2 });
    assert.equal(page.page_kind, 'turns');
    assert.equal(page.total, 5);
    assert.equal(page.turn_count, 2);
    // newest 2 turns (4 and 5), chronological
    assert.deepEqual(page.messages.map(m => m.text), ['prompt 4', 'answer 4', 'prompt 5', 'answer 5']);
    assert.equal(page.has_more, true);
    assert.ok(TS.getSessionTokenSum(db, ['ctm']) > 0);
  });
});

test('Phase 3: availability gate is false for an unknown / un-migrated session', () => {
  withTempDb('ctm-rows-gate-', ({ db }) => {
    assert.equal(TS.sessionMessagesRowsAvailable(db, ['nope']), false);
    assert.deepEqual(TS.getSessionMessagesPage(db, ['nope'], {}).messages, []);
  });
});

test('Phase 4: enrichment backfill assigns turns/tokens to pre-Phase-2 rows, idempotently', () => {
  const db = new Database(':memory:');
  try {
    ensureTranscriptTables(db);
    // Simulate rows ingested by the OLD code: turn_ordinal=0, token_count=0.
    const ins = db.prepare(`INSERT INTO transcript_events
      (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, event_hash, turn_ordinal, token_count)
      VALUES ('ctm','agent','claude','/x.jsonl', ?, ?, ?, ?, ?, 0, 0)`);
    const rows = [
      ['user', '2026-01-01T00:00:00Z', 'prompt one', 'h0'],
      ['assistant', '2026-01-01T00:00:01Z', 'answer one', 'h1'],
      ['user', '2026-01-01T00:00:02Z', 'prompt two', 'h2'],
      ['assistant', '2026-01-01T00:00:03Z', 'answer two', 'h3'],
    ];
    rows.forEach((r, i) => ins.run(i, ...r));

    assert.equal(TS.findUnenrichedSessions(db).includes('agent'), true, 'session is detected as un-enriched');
    const n = TS.enrichTranscriptRowsForSession(db, 'agent');
    assert.equal(n, 4, 'all 4 rows updated');

    const got = db.prepare('SELECT role, turn_ordinal, token_count FROM transcript_events ORDER BY seq').all();
    assert.deepEqual(got.map(r => r.turn_ordinal), [1, 1, 2, 2], 'turns assigned by user boundary');
    assert.ok(got.every(r => r.token_count > 0), 'token estimates filled in');

    // Idempotent: a second run is a no-op (already enriched).
    assert.equal(TS.enrichTranscriptRowsForSession(db, 'agent'), 0, 'no re-enrichment');
    assert.equal(TS.findUnenrichedSessions(db).includes('agent'), false, 'no longer reported as un-enriched');
  } finally {
    db.close();
  }
});

test('MIGRATION: an existing pre-migration transcript_events upgrades idempotently, no row loss', () => {
  const db = new Database(':memory:');
  try {
    // Simulate an existing user's OLD schema (before the Phase 1 columns existed).
    db.exec(`
      CREATE TABLE transcript_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ctm_session_id TEXT, agent_session_id TEXT NOT NULL, provider TEXT,
        jsonl_path TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,
        timestamp TEXT, content TEXT NOT NULL, byte_start INTEGER DEFAULT 0,
        byte_end INTEGER DEFAULT 0, event_hash TEXT NOT NULL,
        metadata_json TEXT DEFAULT '{}', created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(agent_session_id, event_hash)
      );
    `);
    db.prepare(`INSERT INTO transcript_events (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, event_hash)
                VALUES ('ctm-old','agent-old','claude','/x.jsonl',0,'user','2026-01-01T00:00:00Z','legacy prompt','h1')`).run();

    const before = db.prepare("PRAGMA table_info(transcript_events)").all().map(c => c.name);
    assert.ok(!before.includes('turn_ordinal'), 'precondition: old schema lacks turn_ordinal');

    // Run the upgrade (what every existing user hits on first boot of the new code).
    ensureTranscriptTables(db);
    ensureTranscriptTables(db); // idempotent: a second run must not throw or duplicate.

    const after = db.prepare("PRAGMA table_info(transcript_events)").all().map(c => c.name);
    for (const col of ['turn_ordinal', 'token_count', 'uuid', 'parent_uuid', 'model', 'usage_json', 'content_json']) {
      assert.ok(after.includes(col), `migrated schema has ${col}`);
    }
    // The legacy row survives, with safe defaults for the new columns.
    const row = db.prepare("SELECT content, turn_ordinal, token_count FROM transcript_events WHERE event_hash='h1'").get();
    assert.equal(row.content, 'legacy prompt', 'no row loss on migration');
    assert.equal(row.turn_ordinal, 0);
    assert.equal(row.token_count, 0);
    // Reads work against the upgraded table. (sessionMessagesRowsAvailable adds a freshness
    // gate that requires a transcript_files cursor + live source file — orthogonal to this
    // migration test's synthetic row — so assert readability directly via the gate-free count.)
    assert.equal(TS.countSessionMessages(db, ['ctm-old']), 1, 'migrated legacy row is readable');
  } finally {
    db.close();
  }
});

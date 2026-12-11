'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { commitConversationBatchV2, ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { ensureTurnIndexSchema } = require('../lib/migrations/v31-conversation-turn-index');
const { migrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');
const { transcriptCursorSourceId } = require('../lib/transcript-source-identity');
const {
  listSelfLinkedConversationPartitions,
  hasSelfLinkedConversationPartition,
  adoptSelfLinkedConversationPartition,
  sweepSelfLinkedConversationPartitions,
} = require('../lib/conversation-self-link-adoption');
const { healSelfLinkedTranscriptRows } = require('../lib/transcript-store');
const { commitConversationBatchAndTranscriptCursor } = require('../lib/conversation-import/cursor-guard-owner');
const { withClonedDb } = require('./helpers/temp-db');

const V2_TABLES = [
  'conversation_projection_outbox_v2', 'conversation_turn_index_v2', 'conversation_item_placement_v2',
  'conversation_text_items_v2', 'conversation_session_generation_v2',
];
const quiet = () => {};

// Non-v2 tables: DDL copied from lib/transcript-store.js (transcript_byte_backfill_ranges)
// and lib/conversation-source-registry.js (conversation_reindex_debt).
const EXTRA_DDL = `
  CREATE TABLE IF NOT EXISTS transcript_byte_backfill_ranges (
    jsonl_path TEXT PRIMARY KEY, source_id TEXT NOT NULL, ctm_session_id TEXT NOT NULL,
    agent_session_id TEXT NOT NULL, provider TEXT NOT NULL, start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL, next_offset INTEGER NOT NULL, partial_line TEXT NOT NULL DEFAULT '',
    reset_reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS conversation_reindex_debt (
    ctm_session_id TEXT PRIMARY KEY, phase TEXT NOT NULL DEFAULT 'prepare', dirty INTEGER NOT NULL DEFAULT 1,
    stage_base INTEGER NOT NULL DEFAULT -1, total_rows INTEGER NOT NULL DEFAULT 0,
    rows_staged INTEGER NOT NULL DEFAULT 0, rows_applied INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT 'dense-order', last_error TEXT NOT NULL DEFAULT '',
    recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`;

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureTurnIndexSchema(db);
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  db.exec(EXTRA_DDL);
  return db;
}

// A real rollout stand-in: candidates point at it unless a row overrides `jsonl`.
const SOURCE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-adopt-src-')), 'rollout.jsonl');
fs.writeFileSync(SOURCE_FILE, '{}\n');
process.on('exit', () => { try { fs.rmSync(path.dirname(SOURCE_FILE), { recursive: true, force: true }); } catch (e) { void e; /* expected: best-effort tmp cleanup */ } });

function makeCore(rows) {
  const core = new Database(':memory:');
  core.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider TEXT, jsonl_path TEXT)');
  const ins = core.prepare('INSERT INTO agent_sessions VALUES (?,?,?,?)');
  for (const r of rows) ins.run(r.agent, r.owner, r.provider ?? 'codex', r.jsonl ?? SOURCE_FILE);
  return core;
}

function item(sessionId, n, overrides = {}) {
  const kind = overrides.kind || 'assistant_final';
  return {
    stableKey: `${sessionId}:${n}`, sessionId, turnId: `${sessionId}-turn-1`, kind,
    text: `text ${sessionId} ${n}`, provider: 'codex', model: null, createdAtMs: 1_000 + n,
    positionKey: String(n).padStart(4, '0'),
    provenance: kind === 'user_prompt' ? 'human' : '', ...overrides,
  };
}

function cursor(sourceId, provider = 'codex') {
  return { sourceId, provider, sourceFingerprint: 'fp', byteOffset: 100, sourceSize: 100, parserVersion: 1 };
}

// Seed a partition under `sessionId` with a base cursor and a .bak cursor.
function seedPartition(db, sessionId) {
  const base = transcriptCursorSourceId('codex', sessionId, `/x/${sessionId}.jsonl`);
  const bak = transcriptCursorSourceId('codex', sessionId, `/x/${sessionId}.jsonl.bak`);
  commitConversationBatchV2(db, {
    items: [item(sessionId, 1, { kind: 'user_prompt' }), item(sessionId, 2), item(sessionId, 3)],
    cursor: cursor(base), nowMs: 2_000,
  });
  commitConversationBatchV2(db, { items: [item(sessionId, 4)], cursor: cursor(bak), nowMs: 2_001 });
  db.prepare(`INSERT INTO transcript_byte_backfill_ranges
    (jsonl_path,source_id,ctm_session_id,agent_session_id,provider,start_offset,end_offset,next_offset)
    VALUES (?,?,?,?,?,0,10,0)`).run(`/x/${sessionId}.jsonl`, base, sessionId, sessionId, 'codex');
  db.prepare('INSERT INTO conversation_reindex_debt(ctm_session_id) VALUES (?)').run(sessionId);
  return { base, bak };
}

function seedOwner(db, ownerId) {
  commitConversationBatchV2(db, {
    items: [item(ownerId, 1, { kind: 'user_prompt' }), item(ownerId, 2), item(ownerId, 3)],
    cursor: cursor(`openai:${ownerId}`, 'openai'), nowMs: 2_100,
  });
}

function counts(db, sessionId) {
  const out = {};
  for (const t of V2_TABLES) out[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE session_id=?`).get(sessionId).n;
  return out;
}
function ownerDump(db, ownerId) {
  const out = {};
  const order = {
    conversation_text_items_v2: 'stable_key', conversation_item_placement_v2: 'stable_key',
    conversation_projection_outbox_v2: 'event_id', conversation_session_generation_v2: 'session_id',
    conversation_turn_index_v2: 'turn_id',
  };
  for (const t of V2_TABLES) out[t] = db.prepare(`SELECT * FROM ${t} WHERE session_id=? ORDER BY ${order[t]}`).all(ownerId);
  return out;
}
const dataVersion = (db) => db.pragma('data_version', { simple: true });
const totalChanges = (db) => db.prepare('SELECT total_changes() AS n').get().n;
const cursorIds = (db) => db.prepare('SELECT source_id FROM conversation_ingest_cursor_v2 ORDER BY source_id').all().map((r) => r.source_id);

function adopt(db, extra = {}) {
  return adoptSelfLinkedConversationPartition(db, {
    agentSessionId: 'thread-a', ownerCtmSessionId: 'ctm-owner', provider: 'codex', log: quiet, ...extra,
  });
}

test('adopt removes the partition, the whole-session delete marker is recorded, both cursors are gone', () => {
  const db = makeDb();
  try {
    const { base, bak } = seedPartition(db, 'thread-a');
    seedOwner(db, 'ctm-owner');
    const before = counts(db, 'thread-a');
    assert.ok(before.conversation_text_items_v2 >= 3);
    assert.ok(before.conversation_projection_outbox_v2 >= 3);
    assert.ok(before.conversation_turn_index_v2 >= 1, 'kernel maintains the turn index');
    assert.equal(before.conversation_session_generation_v2, 1);
    assert.deepEqual(cursorIds(db).filter((id) => id.includes('thread-a')).sort(), [base, bak].sort());
    const lines = [];
    const r = adopt(db, { log: (l) => lines.push(l) });
    assert.equal(r.adopted, true);
    assert.equal(r.reason, 'adopted');
    assert.equal(r.cursorsDeleted, 2);
    assert.equal(r.projectionDeleteRecorded, true);
    assert.deepEqual(r.deleted, {
      outbox: before.conversation_projection_outbox_v2, turnIndex: before.conversation_turn_index_v2,
      placements: before.conversation_item_placement_v2, textItems: before.conversation_text_items_v2,
      generation: 1, stage: 0, cutover: 0, backfillRanges: 1, reindexDebt: 1,
    });
    for (const [t, n] of Object.entries(counts(db, 'thread-a'))) assert.equal(n, 0, t);
    const marks = db.prepare('SELECT session_id, stable_key FROM conversation_projection_deletes_v2').all();
    assert.deepEqual(marks, [{ session_id: 'thread-a', stable_key: null }]);
    assert.deepEqual(cursorIds(db).filter((id) => id.includes('thread-a')), []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_reindex_debt').get().n, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[conversation-adopt\] agent=thread-a owner=ctm-owne rows=\d+ cursors=2 reason=ingest$/);
  } finally { db.close(); }
});

test('rows keyed by the owner are deep-equal before and after', () => {
  const db = makeDb();
  try {
    seedPartition(db, 'thread-a');
    seedOwner(db, 'ctm-owner');
    const before = ownerDump(db, 'ctm-owner');
    assert.ok(before.conversation_text_items_v2.length >= 3);
    assert.equal(adopt(db).adopted, true);
    assert.deepEqual(ownerDump(db, 'ctm-owner'), before);
  } finally { db.close(); }
});

test('a second adopt is a no-partition no-op that writes nothing', () => {
  const db = makeDb();
  try {
    seedPartition(db, 'thread-a');
    assert.equal(adopt(db).adopted, true);
    const dv = dataVersion(db);
    const tc = totalChanges(db);
    const r = adopt(db);
    assert.equal(r.adopted, false);
    assert.equal(r.reason, 'no-partition');
    assert.equal(dataVersion(db), dv);
    assert.equal(totalChanges(db), tc);
  } finally { db.close(); }
});

test('owner equal to the agent id or empty is owner-is-self with zero writes', () => {
  const db = makeDb();
  try {
    seedPartition(db, 'thread-a');
    const dv = dataVersion(db);
    const tc = totalChanges(db);
    for (const owner of ['thread-a', '']) {
      const r = adopt(db, { ownerCtmSessionId: owner });
      assert.equal(r.adopted, false);
      assert.equal(r.reason, 'owner-is-self');
    }
    assert.equal(dataVersion(db), dv);
    assert.equal(totalChanges(db), tc);
    assert.equal(hasSelfLinkedConversationPartition(db, 'thread-a'), true);
  } finally { db.close(); }
});

test('a failing statement rolls the whole adoption back, including the delete marker', () => {
  const db = makeDb();
  try {
    seedPartition(db, 'thread-a');
    const before = counts(db, 'thread-a');
    const cursorsBefore = cursorIds(db);
    const marksBefore = db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_deletes_v2').get().n;
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/DELETE FROM conversation_turn_index_v2/.test(sql)) throw new Error('injected turn-index failure');
      return realPrepare(sql);
    };
    assert.throws(() => adopt(db), /injected turn-index failure/);
    db.prepare = realPrepare;
    assert.deepEqual(counts(db, 'thread-a'), before);
    assert.deepEqual(cursorIds(db), cursorsBefore);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_deletes_v2').get().n, marksBefore);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_reindex_debt').get().n, 1);
  } finally { db.close(); }
});

test('sweep dry-run lists without writing; apply adopts both; self rows are never candidates', () => {
  const db = makeDb();
  const core = makeCore([
    { agent: 'thread-a', owner: 'ctm-owner-a' },
    { agent: 'thread-b', owner: 'ctm-owner-b' },
    { agent: 'thread-c', owner: 'thread-c' },
  ]);
  try {
    seedPartition(db, 'thread-a');
    seedPartition(db, 'thread-b');
    seedPartition(db, 'thread-c');
    const dv = dataVersion(db);
    const tc = totalChanges(db);
    const dry = sweepSelfLinkedConversationPartitions(db, { coreDb: core, log: quiet });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.candidates, 2);
    assert.equal(dry.adopted, 0);
    assert.deepEqual(dry.partitions.map((p) => p.agentSessionId), ['thread-a', 'thread-b']);
    assert.equal(dry.partitions[0].provider, 'codex');
    assert.equal(dataVersion(db), dv);
    assert.equal(totalChanges(db), tc);

    const applied = sweepSelfLinkedConversationPartitions(db, { coreDb: core, apply: true, log: quiet });
    assert.equal(applied.dryRun, false);
    assert.equal(applied.adopted, 2);
    assert.deepEqual(applied.skipped, []);
    assert.deepEqual(listSelfLinkedConversationPartitions(db, core), []);
    assert.equal(hasSelfLinkedConversationPartition(db, 'thread-c'), true, 'self row untouched');
    assert.deepEqual(listSelfLinkedConversationPartitions(new Database(':memory:'), core), []);
  } finally { db.close(); core.close(); }
});

test('(error): one failing partition is recorded in skipped and the sweep continues', () => {
  const db = makeDb();
  const core = makeCore([
    { agent: 'thread-a', owner: 'ctm-owner-a' },
    { agent: 'thread-b', owner: 'ctm-owner-b' },
  ]);
  try {
    seedPartition(db, 'thread-a');
    seedPartition(db, 'thread-b');
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/DELETE FROM conversation_turn_index_v2/.test(sql)) {
        const stmt = realPrepare(sql);
        return { run: (v) => { if (v === 'thread-a') throw new Error('boom-a'); return stmt.run(v); } };
      }
      return realPrepare(sql);
    };
    const r = sweepSelfLinkedConversationPartitions(db, { coreDb: core, apply: true, log: quiet });
    db.prepare = realPrepare;
    assert.equal(r.adopted, 1);
    assert.deepEqual(r.skipped, [{ agentSessionId: 'thread-a', reason: 'boom-a' }]);
    assert.equal(hasSelfLinkedConversationPartition(db, 'thread-a'), true);
    assert.equal(hasSelfLinkedConversationPartition(db, 'thread-b'), false);
  } finally { db.close(); core.close(); }
});

test('a generation row alone is a partition, and adopt clears it', () => {
  const db = makeDb();
  try {
    seedPartition(db, 'thread-a');
    for (const t of ['conversation_projection_outbox_v2', 'conversation_turn_index_v2',
      'conversation_item_placement_v2', 'conversation_text_items_v2']) {
      db.prepare(`DELETE FROM ${t} WHERE session_id='thread-a'`).run();
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_session_generation_v2 WHERE session_id='thread-a'").get().n, 1);
    assert.equal(hasSelfLinkedConversationPartition(db, 'thread-a'), true);
    assert.equal(adopt(db).adopted, true);
    assert.equal(hasSelfLinkedConversationPartition(db, 'thread-a'), false);
  } finally { db.close(); }
});

test('a candidate whose rollout is missing is listed sourcePresent:false and never adopted (no row loss)', () => {
  const db = makeDb();
  const core = makeCore([
    { agent: 'thread-a', owner: 'ctm-owner-a', jsonl: '' },
    { agent: 'thread-b', owner: 'ctm-owner-b', jsonl: '/nonexistent/rollout-b.jsonl' },
    { agent: 'thread-c', owner: 'ctm-owner-c' },
  ]);
  try {
    for (const t of ['thread-a', 'thread-b', 'thread-c']) seedPartition(db, t);
    const listed = listSelfLinkedConversationPartitions(db, core);
    assert.deepEqual(listed.map((p) => [p.agentSessionId, p.sourcePresent]),
      [['thread-a', false], ['thread-b', false], ['thread-c', true]]);
    assert.equal(listed[1].jsonlPath, '/nonexistent/rollout-b.jsonl');
    const beforeA = counts(db, 'thread-a');
    const beforeB = counts(db, 'thread-b');
    const cursorsBefore = cursorIds(db);
    const r = sweepSelfLinkedConversationPartitions(db, { coreDb: core, apply: true, log: quiet });
    assert.equal(r.adopted, 1);
    assert.deepEqual(r.skipped, [
      { agentSessionId: 'thread-a', reason: 'source-missing' },
      { agentSessionId: 'thread-b', reason: 'source-missing' },
    ]);
    assert.deepEqual(counts(db, 'thread-a'), beforeA);
    assert.deepEqual(counts(db, 'thread-b'), beforeB);
    assert.equal(hasSelfLinkedConversationPartition(db, 'thread-c'), false);
    assert.equal(cursorIds(db).filter((id) => id.includes('thread-a') || id.includes('thread-b')).length,
      cursorsBefore.filter((id) => id.includes('thread-a') || id.includes('thread-b')).length);
    // A core without the jsonl_path column: every source is unknown, nothing is adopted.
    const bare = new Database(':memory:');
    bare.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider TEXT)');
    bare.prepare('INSERT INTO agent_sessions VALUES (?,?,?)').run('thread-a', 'ctm-owner-a', 'codex');
    assert.equal(listSelfLinkedConversationPartitions(db, bare)[0].sourcePresent, false);
    bare.close();
  } finally { db.close(); core.close(); }
});

// ===========================================================================
// Transcript-owner rewrites were silent: a row's `ctm_session_id` could change under
// either writer and nothing in the log said so. Both now emit ONE line, ids only
// (first 8 chars) and a basename only -- never a directory, never any content.
// ===========================================================================
// Capture console.log around `fn` and restore it unconditionally in a finally.
function captureConsoleLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map((a) => String(a)).join(' ')); };
  try { return { value: fn(), lines }; } finally { console.log = original; }
}
const ownerLines = (lines) => lines.filter((l) => l.includes('[transcript-owner]'));

test('healSelfLinkedTranscriptRows logs exactly one [transcript-owner] re-keyed line for a self-linked row, and none when there is nothing to re-key', async () => {
  await withClonedDb(async (db) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-heal-'));
    try {
      const filePath = path.join(dir, 'rollout-self.jsonl');
      db.prepare('INSERT INTO transcript_files (jsonl_path,agent_session_id,ctm_session_id,provider) VALUES (?,?,?,?)')
        .run(filePath, 'agent-self-1', 'agent-self-1', 'codex');
      db.prepare(`INSERT INTO transcript_events (ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,content,event_hash)
        VALUES ('agent-self-1','agent-self-1','codex',?,0,'user','hello','h-1')`).run(filePath);

      const rekey = captureConsoleLog(() => healSelfLinkedTranscriptRows(db, 'agent-self-1', 'ctm-owner-1'));

      assert.deepEqual(rekey.value, { files: 1, events: 1 }, 'the two UPDATEs re-keyed one file and one event');
      const lines = ownerLines(rekey.lines);
      assert.equal(lines.length, 1, 'exactly one line for the re-key');
      assert.equal(lines[0], '[transcript-owner] re-keyed self-link agent=agent-se -> owner=ctm-owne files=1 events=1');
      // No full path, no content.
      assert.equal(lines[0].includes(dir), false, 'the log line carries no directory');
      assert.equal(lines[0].includes(filePath), false);
      assert.equal(lines[0].includes('hello'), false, 'never any transcript content');

      // Nothing left to re-key (the row is owned now) and an unknown agent: no lines either way.
      const again = captureConsoleLog(() => healSelfLinkedTranscriptRows(db, 'agent-self-1', 'ctm-owner-1'));
      assert.deepEqual(again.value, { files: 0, events: 0 });
      const unknown = captureConsoleLog(() => healSelfLinkedTranscriptRows(db, 'agent-nobody', 'ctm-owner-1'));
      assert.deepEqual(unknown.value, { files: 0, events: 0 });
      assert.deepEqual(ownerLines([...again.lines, ...unknown.lines]), [], 'a no-op heal logs nothing');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('a cursor commit that changes the owner logs exactly one line; the same owner twice and the first insert log none', async () => {
  await withClonedDb(async (db) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-cursor-'));
    try {
      const filePath = path.join(dir, 'rollout-cursor.jsonl');
      const commit = (ctmSessionId, offset) => commitConversationBatchAndTranscriptCursor(db, {
        commitBatch: () => ({ inserted: 0 }), batch: {}, guard: `guard-${offset}`,
        filePath, agentSessionId: 'agent-cursor', ctmSessionId, provider: 'codex',
        stat: { dev: 1, ino: 2, size: 10, mtimeMs: 3 }, offset, parserVersion: 1,
      });

      const first = captureConsoleLog(() => commit('agent-cursor', 1));
      assert.deepEqual(ownerLines(first.lines), [], 'the first insert has no prior row to re-key');

      const same = captureConsoleLog(() => commit('agent-cursor', 2));
      assert.deepEqual(ownerLines(same.lines), [], 'the same owner twice is not a change');

      const changed = captureConsoleLog(() => commit('ctm-owner-2', 3));
      const lines = ownerLines(changed.lines);
      assert.equal(lines.length, 1, 'exactly one line for the owner change');
      assert.equal(lines[0], '[transcript-owner] cursor commit changed owner rollout-cursor.jsonl: agent-cu -> ctm-owne');
      assert.equal(db.prepare('SELECT ctm_session_id FROM transcript_files WHERE jsonl_path=?').get(filePath).ctm_session_id, 'ctm-owner-2');
      // Basename only -- no directory, no full path, no content.
      assert.equal(lines[0].includes(dir), false, 'the log line carries no directory');
      assert.equal(lines[0].includes(filePath), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

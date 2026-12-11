'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { ensureConversationKernelTables } = require('../lib/conversation-source-registry');
const {
  auditMemdaIdentityPhantoms,
  runMemdaIdentityRekey,
  shouldReportMemdaIdentityAudit,
  formatRekeyCountLine,
  _resetRekeyCountLineForTest,
} = require('../lib/migrations/dc-memda-identity-rekey');
const { LEGACY, CURRENT } = require('create-memda/lib/brand.js');
const { createSessionIdHelpers } = require('@memda/shared/session-id.js');

function fixture() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, content_generation INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT,
      meta TEXT DEFAULT '{}',
      source_id TEXT DEFAULT '',
      source_path TEXT DEFAULT '',
      source_provider TEXT DEFAULT '',
      source_seq INTEGER DEFAULT 0,
      byte_start INTEGER DEFAULT 0,
      byte_end INTEGER DEFAULT 0,
      event_hash TEXT DEFAULT '',
      message_uuid TEXT DEFAULT '',
      parent_uuid TEXT DEFAULT '',
      parser_version INTEGER DEFAULT 0,
      source_generation INTEGER NOT NULL DEFAULT 0,
      source_event_key TEXT NOT NULL DEFAULT '',
      semantic_message_key TEXT NOT NULL DEFAULT '',
      order_key TEXT NOT NULL DEFAULT '',
      content_overflow INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'conversation',
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE TABLE session_message_rows_generations (
      ctm_session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE memda_history_projection_manifests (
      ctm_session_id TEXT PRIMARY KEY,
      projector_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      projection_epoch INTEGER NOT NULL,
      row_generation INTEGER NOT NULL,
      row_count INTEGER NOT NULL,
      prompt_count INTEGER NOT NULL,
      identity_digest TEXT NOT NULL,
      root_count INTEGER NOT NULL,
      dangling_parent_count INTEGER NOT NULL,
      cycle_count INTEGER NOT NULL,
      duplicate_identity_count INTEGER NOT NULL,
      head_uuid TEXT NOT NULL,
      built_at TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      diagnostics TEXT NOT NULL DEFAULT '',
      checkpoints TEXT NOT NULL DEFAULT ''
    );
  `);
  ensureConversationKernelTables(db);
  return db;
}

function seed(db) {
  const owner = 'owner-1';
  const phantom = `memda-${owner}`;
  const orphan = 'memda-orphan';
  db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(owner);
  const insertSource = db.prepare(`
    INSERT INTO conversation_sources
      (source_id,provider,adapter_kind,canonical_session_id,logical_session_key,lineage_group,
       generation,content_generation,source_version,observed_hwm,committed_hwm,continuation_json,
       parser_version,state)
    VALUES (?, 'memda', 'structured-projection', ?, ?, ?, 1, 1, 0, '{}', '{}', ?, 1, 'active')
  `);
  insertSource.run(`memda:${owner}`, owner, phantom, `memda:${phantom}`, '');
  insertSource.run(`memda:${phantom}`, phantom, phantom, `memda:${phantom}`, '{"consumedBytes":20}');
  insertSource.run(`memda:${orphan}`, orphan, orphan, `memda:${orphan}`, '');

  const insertMember = db.prepare(`
    INSERT INTO conversation_source_members
      (source_id,member_id,locator,member_role,generation,byte_cursor,observed_size)
    VALUES (?, 'ctm-jsonl', ?, 'active', 1, ?, ?)
  `);
  insertMember.run(`memda:${owner}`, '/tmp/owner.jsonl', 5, 5);
  insertMember.run(`memda:${phantom}`, '/tmp/phantom.jsonl', 20, 20);

  const insertRow = db.prepare(`
    INSERT INTO session_message_rows
      (ctm_session_id,message_index,role,text,timestamp,source_id,source_provider,
       source_generation,source_event_key,semantic_message_key,order_key,message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, 'memda', 1, ?, ?, ?, ?)
  `);
  insertRow.run(owner, 0, 'user', 'prompt', '2026-07-30T10:00:00Z',
    `memda:${owner}`, 'ctm-jsonl:provider:p1', 'sem-p1', '001', 'p1');
  insertRow.run(phantom, 0, 'user', 'prompt', '2026-07-30T10:00:00Z',
    `memda:${phantom}`, 'live-submit:provider:p1', 'sem-p1', '001', 'p1');
  insertRow.run(phantom, 1, 'assistant', 'answer', '2026-07-30T10:01:00Z',
    `memda:${phantom}`, 'ctm-jsonl:provider:a1', 'sem-a1', '002', 'a1');
  insertRow.run(orphan, 0, 'assistant', 'orphan', '2026-07-30T10:02:00Z',
    `memda:${orphan}`, 'ctm-jsonl:provider:o1', 'sem-o1', '003', 'o1');

  db.prepare(`
    INSERT INTO conversation_projection_state
      (ctm_session_id,projection_epoch,latest_row_hwm,semantic_count,state)
    VALUES (?, 1, 1, 1, 'ready'), (?, 3, 3, 2, 'ready')
  `).run(owner, phantom);
  db.prepare(
    "INSERT INTO conversation_reindex_debt (ctm_session_id,reason) VALUES (?, 'owner'), (?, 'phantom')",
  ).run(owner, phantom);
  db.prepare(`
    INSERT INTO conversation_update_outbox
      (ctm_session_id,latest_row_hwm,latest_message_index,projection_epoch,reason)
    VALUES (?, 1, 0, 1, 'owner'), (?, 3, 1, 3, 'phantom')
  `).run(owner, phantom);
  db.prepare(`
    INSERT INTO memda_history_projection_manifests
      (ctm_session_id,projector_version,status,projection_epoch,row_generation,row_count,
       prompt_count,identity_digest,root_count,dangling_parent_count,cycle_count,
       duplicate_identity_count,head_uuid,built_at)
    VALUES (?, 1, 'valid', 1, 1, 1, 1, 'old', 1, 0, 0, 0, 'p1', datetime('now'))
  `).run(phantom);
  return { owner, phantom, orphan };
}

test('Memda identity re-key is bounded, conservative, and idempotent', () => {
  const db = fixture();
  const ids = seed(db);
  const beforeRows = db.prepare('SELECT COUNT(*) AS n FROM session_message_rows').get().n;

  const first = runMemdaIdentityRekey(db, { maxSessionsPerRun: 32 });
  assert.equal(first.rekeyedSessions, 1);
  assert.equal(first.rekeyedRows, 2);
  assert.equal(first.collapsedTwins, 1);
  assert.equal(first.mergedSources, 1);
  assert.equal(first.orphanPhantoms, 1);

  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM session_message_rows').get().n,
    beforeRows,
    'duplicate twins are preserved as tombstones rather than deleted',
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id=?')
      .get(ids.owner).n,
    2,
  );
  assert.equal(
    db.prepare(
      "SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id LIKE 'memda-%' AND kind='conversation'",
    ).get().n,
    1,
    'only the ownerless orphan remains active under a phantom key',
  );
  const tombstone = db.prepare(
    "SELECT kind FROM session_message_rows WHERE message_uuid='p1' AND ctm_session_id!=?",
  ).get(ids.owner);
  assert.equal(tombstone.kind, 'identity-tombstone');
  assert.equal(
    db.prepare('SELECT canonical_session_id FROM conversation_sources WHERE source_id=?')
      .get(`memda:${ids.owner}`).canonical_session_id,
    ids.owner,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM conversation_sources WHERE source_id=?')
      .get(`memda:${ids.phantom}`).n,
    0,
  );
  assert.equal(
    db.prepare('SELECT ctm_session_id FROM conversation_projection_state WHERE ctm_session_id=?')
      .get(ids.owner).ctm_session_id,
    ids.owner,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM memda_history_projection_manifests WHERE ctm_session_id=?')
      .get(ids.phantom).n,
    0,
  );

  const audit = auditMemdaIdentityPhantoms(db);
  assert.equal(audit.ownedPhantomRows, 0);
  assert.equal(audit.orphanPhantomRows, 1);

  const second = runMemdaIdentityRekey(db, { maxSessionsPerRun: 32 });
  assert.equal(second.rekeyedSessions, 0);
  assert.equal(second.rekeyedRows, 0);
  assert.equal(second.collapsedTwins, 0);
  assert.equal(second.mergedSources, 0);
  db.close();
});

test('Memda phantom audit reports only after an enabled bounded migration converges', () => {
  const audit = { ownedPhantomRows: 3, ownedPhantomSessions: 1 };
  assert.equal(
    shouldReportMemdaIdentityAudit({ enabled: true, remaining: 2 }, audit),
    false,
  );
  assert.equal(
    shouldReportMemdaIdentityAudit({ enabled: false, remaining: 3 }, audit),
    false,
  );
  assert.equal(
    shouldReportMemdaIdentityAudit({ enabled: true, dryRun: true, remaining: 0 }, audit),
    false,
  );
  assert.equal(
    shouldReportMemdaIdentityAudit({ enabled: true, remaining: 0 }, audit),
    true,
  );
  assert.equal(
    shouldReportMemdaIdentityAudit({ enabled: true, remaining: 0 }, {
      ownedPhantomRows: 0,
    }),
    false,
  );
});

// ── the boot repair accepts BOTH prefixes ───────────────────────────────────────────────────────
//
// The pair is brand-table-derived (the export's REAL pair), and made DISTINCT so it bites in tools
// too, where LEGACY === CURRENT and the brand table can only name one prefix. Nothing here reads or
// writes a real data home: every case is an in-memory sqlite fixture.

const BRAND_CURRENT = CURRENT.identityPrefix;
const BRAND_CARRIED = LEGACY.identityPrefix;
const CARRIED = BRAND_CARRIED === BRAND_CURRENT ? 'carried-' : BRAND_CARRIED;
const PAIR = createSessionIdHelpers({ current: BRAND_CURRENT, legacy: CARRIED });
const OWNER = '00000000-0000-4000-8000-000000000003';
const UNKNOWN = '00000000-0000-4000-8000-000000000004';

/** A split-row pair (owner + phantom) under the caller's ids, mirroring `seed()`'s shape. */
function seedSplit(db, { ownerId, phantomId, withOwnerRow = true }) {
  if (withOwnerRow) db.prepare('INSERT INTO ctm_sessions (id) VALUES (?)').run(ownerId);
  const insertSource = db.prepare(`
    INSERT INTO conversation_sources
      (source_id,provider,adapter_kind,canonical_session_id,logical_session_key,lineage_group,
       generation,content_generation,source_version,observed_hwm,committed_hwm,continuation_json,
       parser_version,state)
    VALUES (?, 'memda', 'structured-projection', ?, ?, ?, 1, 1, 0, '{}', '{}', ?, 1, 'active')
  `);
  insertSource.run(`memda:${ownerId}`, ownerId, phantomId, `memda:${phantomId}`, '');
  insertSource.run(`memda:${phantomId}`, phantomId, phantomId, `memda:${phantomId}`, '{"consumedBytes":20}');
  const insertMember = db.prepare(`
    INSERT INTO conversation_source_members
      (source_id,member_id,locator,member_role,generation,byte_cursor,observed_size)
    VALUES (?, 'ctm-jsonl', ?, 'active', 1, ?, ?)
  `);
  insertMember.run(`memda:${ownerId}`, '/tmp/owner-split.jsonl', 5, 5);
  insertMember.run(`memda:${phantomId}`, '/tmp/phantom-split.jsonl', 20, 20);
  const insertRow = db.prepare(`
    INSERT INTO session_message_rows
      (ctm_session_id,message_index,role,text,timestamp,source_id,source_provider,
       source_generation,source_event_key,semantic_message_key,order_key,message_uuid)
    VALUES (?, ?, ?, ?, ?, ?, 'memda', 1, ?, ?, ?, ?)
  `);
  insertRow.run(ownerId, 0, 'user', 'prompt', '2026-07-30T10:00:00Z', `memda:${ownerId}`, 'ctm-jsonl:provider:p1', 'sem-p1', '001', 'p1');
  insertRow.run(phantomId, 0, 'user', 'prompt', '2026-07-30T10:00:00Z', `memda:${phantomId}`, 'live-submit:provider:p1', 'sem-p1', '001', 'p1');
  insertRow.run(phantomId, 1, 'assistant', 'answer', '2026-07-30T10:01:00Z', `memda:${phantomId}`, 'ctm-jsonl:provider:a1', 'sem-a1', '002', 'a1');
}

test('EM round 3: a CARRIED legacy split row merges exactly as a current-prefixed one', () => {
  // The same fixture run twice, once under the carried prefix and once under the current one; the
  // normalised outcome (role/kind + which ctm id owns it) and the counts must be identical.
  const run = (phantomPrefix) => {
    const db = fixture();
    const phantomId = `${phantomPrefix}${OWNER}`;
    seedSplit(db, { ownerId: OWNER, phantomId });
    _resetRekeyCountLineForTest();
    const result = runMemdaIdentityRekey(db, { maxSessionsPerRun: 32, helpers: PAIR, silent: true });
    const label = (id) => (id === OWNER ? 'owner' : (id === phantomId ? 'phantom' : id));
    const rows = db.prepare('SELECT ctm_session_id, role, kind FROM session_message_rows ORDER BY message_index, role').all()
      .map((row) => ({ session: label(row.ctm_session_id), role: row.role, kind: row.kind }));
    const sources = db.prepare('SELECT canonical_session_id FROM conversation_sources ORDER BY canonical_session_id').all()
      .map((row) => ({ canonical: label(row.canonical_session_id) }));
    db.close();
    return { result, rows, sources };
  };

  const carried = run(CARRIED);
  const current = run(BRAND_CURRENT);

  assert.equal(carried.result.matched.legacy, 1, 'the carried prefix is MATCHED (this is the ruling)');
  assert.equal(carried.result.matched.current, 0);
  assert.equal(current.result.matched.current, 1);
  assert.equal(current.result.matched.legacy, 0);
  for (const r of [carried.result, current.result]) {
    assert.equal(r.rekeyedSessions, 1);
    assert.equal(r.rekeyedRows, 2);
    assert.equal(r.orphanPhantoms, 0);
    assert.equal(r.remaining, 0);
  }
  assert.deepEqual(carried.rows, current.rows, 'same rows, same target ctm id, same tombstone');
  assert.deepEqual(carried.sources, current.sources, 'same merged sources');
});

test('EM round 3: a carried legacy id with NO bare ctm_sessions row is left byte-identical', () => {
  const db = fixture();
  const phantomId = `${CARRIED}${UNKNOWN}`;
  seedSplit(db, { ownerId: UNKNOWN, phantomId, withOwnerRow: false });
  // The repair's OWN ledger row (conversation_migration_state) is written on every run by design; the
  // carried rows, sources and members are what must not move.
  const dump = () => JSON.stringify({
    rows: db.prepare('SELECT * FROM session_message_rows ORDER BY id').all(),
    sources: db.prepare('SELECT source_id,canonical_session_id,logical_session_key,lineage_group,state FROM conversation_sources ORDER BY source_id').all(),
    members: db.prepare('SELECT * FROM conversation_source_members ORDER BY source_id').all(),
  });
  _resetRekeyCountLineForTest();
  const before = dump();

  const result = runMemdaIdentityRekey(db, { maxSessionsPerRun: 32, helpers: PAIR, silent: true });
  assert.equal(result.rekeyedRows, 0, 'nothing is moved for an ownerless carried id');
  assert.equal(result.rekeyedSessions, 0);
  assert.equal(result.matched.legacy, 1);
  assert.equal(result.orphanPhantoms, 1);
  assert.equal(dump(), before, 'every carried row/source/member is byte-identical after the repair');
  db.close();
});

test('EM round 3: the boot line is ONE counts-only line, emitted once per process', () => {
  assert.equal(
    formatRekeyCountLine({ matched: { current: 2, legacy: 1 }, rekeyedRows: 7, rekeyedSessions: 3, orphanPhantoms: 4 }),
    '[memda-identity-rekey] matched current=2 legacy=1 moved=7 sessions=3 orphan=4');
  assert.equal(
    formatRekeyCountLine({}),
    '[memda-identity-rekey] matched current=0 legacy=0 moved=0 sessions=0 orphan=0');

  const db = fixture();
  seedSplit(db, { ownerId: OWNER, phantomId: `${CARRIED}${OWNER}` });
  _resetRekeyCountLineForTest();
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    runMemdaIdentityRekey(db, { maxSessionsPerRun: 1, helpers: PAIR });
    runMemdaIdentityRekey(db, { maxSessionsPerRun: 1, helpers: PAIR });
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1, `expected one line, got ${lines.length}: ${lines.join(' | ')}`);
  assert.match(lines[0], /^\[memda-identity-rekey\] matched current=\d+ legacy=\d+ moved=\d+ sessions=\d+ orphan=\d+$/);
  db.close();
});

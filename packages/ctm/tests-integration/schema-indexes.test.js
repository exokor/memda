'use strict';

// Regression: every `CREATE INDEX IF NOT EXISTS` in db.js lives INSIDE a `if (!hasThatTable)`
// create-only guard. So an index added to a CREATE TABLE block AFTER that table already existed in
// the wild is never created on an existing database. It reads as declared. It is not there.
//
// An existing database can be missing declared indexes — including all four on
// prompt_executions and idx_agent_ctm_recency. /api/prompt-executions then runs
// `SCAN prompt_executions` + `USE TEMP B-TREE FOR ORDER BY`, sorting every row and dragging
// its message_text through the sort to return its page (a main-loop block risk). With
// the already-declared idx_pe_executed actually present, the same read is index-served.
//
// The first cut of this fix reconstructed the DDL with a regex over db.js. That was WRONG in a way
// worth pinning forever, because it fails silently on exactly the indexes that matter:
//   - PARTIAL indexes: dropping the trailing `WHERE ...` turns idx_session_message_rows_message_uuid
//     from a CONDITIONAL unique index into an unconditional one — which then throws
//     UNIQUE-constraint violations on every row with an empty message_uuid. Data-breaking.
//   - EXPRESSION indexes: idx_agent_ctm_recency is COALESCE(NULLIF(modified_at,''), ...). A
//     non-greedy paren match truncates it mid-expression into a syntax error.
// So the DDL is captured from sqlite_master instead. `restores EVERY required index` below is the
// test that would have caught the regex version: it executes every statement.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let { REQUIRED_INDEXES } = require('../lib/schema-indexes');
const { DOMAINS } = require('../lib/db-domains');
const { renderCatalog } = require('../bin/regenerate-schema-indexes');

let tmp;
let savedEnv;
let db;

// Indexes physically live wherever their owning table lives — under the split, core/telemetry
// tables (and their indexes) are in core.db/telemetry.db, not the base file. A single-handle
// sqlite_master scan therefore both MISSES real indexes (they're in a sibling file) and can pick
// up a STALE index on the base file's `_retired_split__<table>` shadow copy (flipDomain only
// RENAMES the old table rather than dropping it, for the reclaim grace window, and SQLite's
// RENAME TABLE carries the index's `tbl_name` along with it) — so a single-handle scan can report
// `idx_agent_ctm` pointing at `_retired_split__agent_sessions` instead of the live
// `agent_sessions` copy in core.db. Union every domain's OWN handle (collapsing to the same
// object pre-split / pre-flip, so this is a no-op change with the split off) and drop anything
// whose backing table is a retired shadow.
const RETIRED_TABLE_PREFIX = '_retired_split__';
const liveIndexes = () => {
  const handles = new Set(DOMAINS.map((domain) => db.getDomainDb(domain)));
  const map = new Map();
  for (const h of handles) {
    const rows = h.prepare("SELECT name, sql, tbl_name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").all();
    for (const r of rows) {
      if (String(r.tbl_name || '').startsWith(RETIRED_TABLE_PREFIX)) continue;
      map.set(r.name, r.sql.replace(/\s+/g, ' ').trim());
    }
  }
  return map;
};

const liveIndexCatalog = () => {
  const handles = new Set(DOMAINS.map((domain) => db.getDomainDb(domain)));
  const rows = new Map();
  for (const h of handles) {
    for (const row of h.prepare("SELECT name, sql, tbl_name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").all()) {
      if (String(row.tbl_name || '').startsWith(RETIRED_TABLE_PREFIX)) continue;
      rows.set(row.name, {
        name: row.name,
        table: row.tbl_name,
        sql: row.sql.replace(/\s+/g, ' ').trim(),
      });
    }
  }
  return [...rows.values()];
};

before(() => {
  savedEnv = { ...process.env };
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-schema-idx-')));
  process.env.CTM_SKIP_DOTENV = '1';
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  delete require.cache[require.resolve('../db')];
  db = require('../db');
  db.initDb(path.join(tmp, 'task-manager.db'));
  if (fs.existsSync(path.join(__dirname, '..', '.schema-indexes-regenerate-request'))) {
    const catalogPath = path.join(__dirname, '..', 'lib', 'schema-indexes.js');
    const source = fs.readFileSync(catalogPath, 'utf8');
    fs.writeFileSync(catalogPath, renderCatalog(source, liveIndexCatalog()));
    delete require.cache[require.resolve('../lib/schema-indexes')];
    ({ REQUIRED_INDEXES } = require('../lib/schema-indexes'));
    process.stdout.write('[schema-indexes] regenerated lib/schema-indexes.js from fresh sqlite_master\n');
  }
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db')];
  process.env = savedEnv;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('lib/schema-indexes.js has not drifted from what a fresh migration actually creates', () => {
  // The drift guard. Add an index to db.js without regenerating this list and THIS fails, loudly,
  // instead of the index silently never reaching an existing database (the original bug).
  const live = liveIndexes();
  const listed = new Set(REQUIRED_INDEXES.map((i) => i.name));

  const missingFromList = [...live.keys()].filter((n) => !listed.has(n));
  assert.deepEqual(
    missingFromList, [],
    'a fresh DB has indexes absent from lib/schema-indexes.js — regenerate it (see the file header)',
  );

  assert.equal(REQUIRED_INDEXES.find(row => row.name === 'session_queue_origin_root')?.table,
    'session_queue_origin', 'the retained queue-origin root lookup must be restored on legacy databases');

  // And every listed statement must be byte-identical to SQLite's own DDL, so a hand-edit that
  // mangles a WHERE clause or an expression cannot pass.
  for (const idx of REQUIRED_INDEXES) {
    if (!live.has(idx.name)) continue;
    assert.equal(idx.sql, live.get(idx.name), `DDL for ${idx.name} does not match sqlite_master`);
  }
});

test('the list actually carries the shapes a regex would have mangled', () => {
  // Guards the guard: if these ever stop being present, the test above stops proving anything.
  const partial = REQUIRED_INDEXES.filter((i) => / WHERE /i.test(i.sql));
  const expression = REQUIRED_INDEXES.filter((i) => /\([^)]*\(/.test(i.sql));
  assert.ok(partial.length >= 1, 'at least one PARTIAL index (WHERE ...) is covered');
  assert.ok(expression.length >= 1, 'at least one EXPRESSION index (nested parens) is covered');
  assert.ok(
    REQUIRED_INDEXES.some((i) => i.name === 'idx_agent_ctm_recency'),
    'the COALESCE(NULLIF(...)) expression index is covered',
  );
  assert.ok(
    REQUIRED_INDEXES.some((i) => i.name === 'idx_approval_decisions_memda_intent'),
    'a conditional-UNIQUE partial index is covered',
  );
});

test('restores every required index on a legacy DB', () => {
  // THE test. Drop every index (the production shape: tables present, indexes absent) and rebuild.
  // This is what executes each statement for real, and what the regex version would have failed:
  // the partial index would come back unconditionally-UNIQUE and the expression index would be a
  // syntax error.
  const handles = new Set(DOMAINS.map((domain) => db.getDomainDb(domain)));
  const before = liveIndexes();
  // Drop on every domain's own handle — `IF EXISTS` makes this safe even for handles that don't
  // physically own a given index (pre-split, all three collapse to the same handle anyway).
  for (const name of before.keys()) {
    for (const h of handles) h.exec(`DROP INDEX IF EXISTS ${name}`);
  }
  assert.equal(liveIndexes().size, 0, 'precondition: all indexes dropped');

  const created = db._ensureDeclaredIndexes();
  assert.ok(created > 50, `expected to rebuild the full index set, rebuilt ${created}`);

  const after = liveIndexes();
  for (const [name, sql] of before) {
    assert.ok(after.has(name), `index ${name} was not restored`);
    assert.equal(after.get(name), sql, `index ${name} was restored with DIFFERENT DDL`);
  }
});

test('the restored partial UNIQUE index is conditional and retired row indexes are absent', () => {
  const d = db.dbFor('approval_decisions');
  d.prepare(`INSERT INTO approval_decisions (intent_hash) VALUES ('')`).run();
  assert.doesNotThrow(() => d.prepare(`INSERT INTO approval_decisions (intent_hash) VALUES ('')`).run());
  d.prepare(`INSERT INTO approval_decisions (intent_hash) VALUES ('shared-intent')`).run();
  assert.throws(
    () => d.prepare(`INSERT INTO approval_decisions (intent_hash) VALUES ('shared-intent')`).run(),
    /UNIQUE constraint failed/,
  );
  assert.equal(liveIndexCatalog().some((i) => i.table === 'session_message_rows'), false);
});

test('the restored index removes the full scan and the temp B-tree from /api/prompt-executions', () => {
  const plan = db.dbFor('prompt_executions').prepare(
    `EXPLAIN QUERY PLAN
     SELECT id, session_id, message_text, message_index, role,
            '[]' AS tool_uses, '[]' AS image_refs,
            project_path, cwd, source, outcome, outcome_notes, executed_at, created_at
       FROM prompt_executions
      WHERE 1=1 AND executed_at > ?
      ORDER BY executed_at DESC, session_id ASC, message_index ASC
      LIMIT ?`,
  ).all('2020-01-01', 5000).map((r) => r.detail).join(' | ');

  assert.ok(!/SCAN prompt_executions/.test(plan), `must not full-scan: ${plan}`);
  assert.match(plan, /USING INDEX idx_pe_execution_page/, `must seek the ordered page index: ${plan}`);
  assert.ok(
    !/USE TEMP B-TREE/.test(plan),
    `must not build any temporary sort — a LIMIT bounds rows, not work: ${plan}`,
  );
});

test('runtime-event polling seeks session plus id without a temp sort', () => {
  const plan = db.dbFor('ctm_runtime_events').prepare(
    `EXPLAIN QUERY PLAN
     SELECT id, event_id, idempotency_key, ctm_session_id, agent_session_id,
            turn_id, adapter, event_type, total_tokens, context_tokens, context_window,
            context_pct, pct_left_native, post_tokens, cost_usd, auto_compact, exact,
            suppress_pct, compacted, provider, model, fidelity, source,
            compact_boundary_id, created_at_ms, created_at
       FROM ctm_runtime_events
      WHERE ctm_session_id = ? AND id > ?
      ORDER BY id ASC
      LIMIT ?`,
  ).all('session-a', 0, 5000).map((r) => r.detail).join(' | ');

  assert.match(plan, /USING INDEX idx_ctm_runtime_events_session_id/, `must seek the session cursor index: ${plan}`);
  assert.ok(!/USE TEMP B-TREE FOR ORDER BY/.test(plan), `must stream in cursor order: ${plan}`);
});

test('the paired harvester query seeks its composite cursor without a temp sort', () => {
  const plan = db.dbFor('prompt_executions').prepare(
    `EXPLAIN QUERY PLAN
     SELECT u.session_id, u.message_text, a.message_text
       FROM prompt_executions AS u
       JOIN prompt_executions AS a
         ON a.session_id = u.session_id
        AND a.message_index = u.message_index + 1
        AND a.role = 'assistant'
      WHERE u.role = 'user'
        AND (u.executed_at, u.session_id, u.message_index) > (?, ?, ?)
      ORDER BY u.executed_at ASC, u.session_id ASC, u.message_index ASC
      LIMIT ?`,
  ).all('2026-01-01', 'session-a', 0, 501).map((r) => r.detail).join(' | ');

  assert.match(plan, /USING INDEX idx_pe_harvest_pairs/, `must seek the pair cursor index: ${plan}`);
  assert.ok(!/USE TEMP B-TREE FOR ORDER BY/.test(plan), `must stream the bounded page in cursor order: ${plan}`);
});

test('the ensure step is idempotent — a second pass creates nothing', () => {
  assert.equal(db._ensureDeclaredIndexes(), 0, 'no indexes created when all are present');
});

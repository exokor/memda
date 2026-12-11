'use strict';

// Three indexes take the
// two recall statements off a full scan — migration 120 / the boot `ensures` list
// (brain/knowledge-recall-index-schema.js):
//
//   ix_knowledge_agent_scope    statement 1 (`_standingGuidanceIds`, brain/agent-memory-recall.js:647)
//   ix_knowledge_type           statement 1's memory-file disjunct
//   ix_knowledge_mf_source_id   statement 2 (`nativeOverrideFor`, brain/agent-memory-native.js:405)
//
// Statement 2's SQL is untouched. Statement 1's two INDEXED terms are re-spelled with the identical
// `CASE WHEN json_valid(k.metadata_json) THEN json_extract(...) END` text the DDL uses: an expression
// index is matched by parsed-expression equality, and the CASE is what keeps the index from throwing on
// a write whose `metadata_json` is not JSON. The CASE changes no row's visibility — see the
// comment on the statement itself.
//
// WHY THESE CASES NEED THE REAL STATEMENTS. An index can be silently unusable: SQLite's partial-index
// implication check is textual, so a predicate term that is not written literally in the query (or a
// `json_valid` added to `ix_knowledge_type`) makes the planner ignore the index while every row-level
// assertion still passes — and by the same rule a query term that does not match the index expression
// text exactly (a bare `json_extract` where the index says CASE) is ignored too. The test therefore
// captures the SQL the production code actually prepares (by wrapping `db.prepare`), and runs
// `EXPLAIN QUERY PLAN` on THAT text — never a hand-copied statement.
//
// The fixture brain is tests/helpers/temp-brain-db.js (`cloneDb`) — a byte copy of the migrated
// template, never the live data dir, no port, no sleep. Fixture ids, session ids and paths are made
// up; nothing here reads a path, a name or an id specific to one install. The 5 GB live brain is
// never opened (its 220 ms CREATE INDEX cost was measured once).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const recall = require('../brain/agent-memory-recall');
const native = require('../brain/agent-memory-native');
const createMigrationsModule = require('../brain/migrations');
const { ensureKnowledgeRecallIndexes } = require('../brain/knowledge-recall-index-schema');
const { createMigrationRunner, pragmaVersionStore } = require('@memda/shared/db-migration-runner');

const SESSION = 'fixture-recall-index-session';
const REPO = '/repo/fixture/recall-index';
const NEW_INDEXES = ['ix_knowledge_agent_scope', 'ix_knowledge_mf_source_id', 'ix_knowledge_type'];
// A prompt whose every token is policy noise: no lexical leg is built, so the recall falls through to
// the standing-guidance statement — the leg every case here must exercise.
const STOPWORD_QUERY = 'the a of and please continue';

const IDENTITIES = [
  { session_id: SESSION, repository_id: null, memory_repository_id: null, native_memory: null },
  { session_id: SESSION, repository_id: REPO, memory_repository_id: REPO, native_memory: null },
  { session_id: SESSION, repository_id: REPO },
];
const OVERRIDE_ARGS = [
  { source: 'claude-memory', source_id: 'src-1', project: '/repo/fixture/recall-index', scope: { kind: 'repository', id: REPO } },
  { source: 'claude-memory', source_id: 'src-1', project: '/repo/fixture/recall-index', scope: null },
  { source: 'codex-memory', source_id: 'src-2', project: '/repo/fixture/recall-index', scope: { kind: 'owner', id: 'owner' } },
];

let testDir = null;

const setIndexes = (db) => db.prepare(
  "SELECT name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name",
).all();
const planText = (db, planRows) => planRows.map((row) => row.detail).join(' | ');

// Wrap `db.prepare` so a real call captures every statement text (and its bound args) the production
// code prepares; the captured text is what the EXPLAIN pin below runs, so the pin can only fail when
// the production SQL loses the index.
function captureStatements(db) {
  const captured = [];
  const original = db.prepare.bind(db);
  const wrapper = (sql) => {
    const statement = original(sql);
    return new Proxy(statement, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value === 'function' && ['all', 'get', 'run', 'iterate'].includes(prop)) {
          return (...args) => { captured.push({ sql, args }); return value.apply(target, args); };
        }
        return value;
      },
    });
  };
  return {
    captured,
    run: async (fn) => {
      captured.length = 0;
      db.prepare = wrapper;
      try {
        return await fn();
      } finally {
        db.prepare = original;
      }
    },
  };
}

const standingStatement = (captured) => captured.find(
  (entry) => entry.sql.includes("FROM knowledge k") && entry.sql.includes("$.agent_memory.scope.kind"),
);
const overrideStatement = (captured) => captured.find(
  (entry) => entry.sql.includes("FROM knowledge WHERE extraction_method = 'memory-file'"),
);

// Extract statement 1's memory-file disjunct verbatim from the captured SQL, by paren
// matching — so the ix_knowledge_type pin runs the captured text, not a re-typed copy.
function extractMemoryFileDisjunct(sql) {
  const marker = "(k.extraction_method = 'memory-file'";
  const start = sql.indexOf(marker);
  if (start === -1) return null;
  let depth = 0;
  for (let index = start; index < sql.length; index += 1) {
    if (sql[index] === '(') depth += 1;
    else if (sql[index] === ')') {
      depth -= 1;
      if (depth === 0) return sql.slice(start, index + 1);
    }
  }
  return null;
}

describe('knowledge recall indexes', () => {
  let db = null;

  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-recall-indexes-'));
    db = cloneDb(testDir);
    // The cloned template already ran migration 120, so the "before" measurement needs them dropped.
    db.exec('DROP INDEX IF EXISTS ix_knowledge_agent_scope; DROP INDEX IF EXISTS ix_knowledge_type; '
      + 'DROP INDEX IF EXISTS ix_knowledge_mf_source_id;');
    const insert = db.prepare(`INSERT INTO knowledge
      (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
      VALUES (?, 'preference', 's', 'p', 'o', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'active', ?, ?)`);
    const seed = db.transaction(() => {
      // A small, explicit eligibility fixture (the ids the assertions name) plus enough background
      // rows that the planner has real statistics to work with — the same shape the 5 GB brain has.
      insert.run('note-standing-repo', 0.9, 'agent-memory', JSON.stringify({
        agent_memory: { scope: { kind: 'repository', id: REPO }, type: 'preference', policy_version: 3, scope_verified: true },
      }));
      insert.run('note-standing-session', 0.8, 'agent-memory', JSON.stringify({
        agent_memory: { scope: { kind: 'session', id: SESSION }, type: 'procedure', policy_version: 3, scope_verified: true },
      }));
      insert.run('note-native-other', 0.7, 'memory-file', JSON.stringify({
        type: 'project', source_id: 'src-3', source: 'claude-memory', source_project: '/repo/fixture/other',
      }));
      insert.run('note-override-repo', 0.6, 'memory-file', JSON.stringify({
        type: 'user', source_id: 'src-1', source: 'claude-memory', source_project: '/repo/fixture/recall-index',
        native_override: { action: 'forget', scope: { kind: 'repository', id: REPO } },
      }));
      insert.run('note-override-owner', 0.5, 'memory-file', JSON.stringify({
        type: 'feedback', source_id: 'src-2', source: 'codex-memory', source_project: '/repo/fixture/recall-index',
        native_override: { action: 'correct', scope: { kind: 'owner', id: 'owner' } },
      }));
      for (let index = 0; index < 2000; index += 1) {
        const memoryFile = index % 4 !== 3;
        const metadata = memoryFile
          ? { type: index % 2 === 0 ? 'user' : 'feedback', source_id: `bulk-${index}`, source: 'claude-memory' }
          : { agent_memory: { scope: { kind: 'agent', id: `bulk-${index}` }, type: 'reference' } };
        insert.run(`bulk-${index}`, 0.1 + (index % 7) / 10, memoryFile ? 'memory-file' : 'agent-memory', JSON.stringify(metadata));
      }
    });
    seed();
    // Real statistics, as a production brain carries them — and deliberately collected while the three
    // new indexes are still dropped, so ANALYZE leaves no sqlite_stat1 row for them. That is exactly the
    // state migration 120 returns in (CREATE INDEX does not analyze the index it just built), and the
    // state the measured plan belongs to. The planner's choice between `MULTI-INDEX OR`, a
    // scan of `idx_knowledge_status` and `SCAN k` is cost-based and stat1-sensitive; pinning the plan in
    // this state, on this fixture, is deterministic. A fixture size change can move that choice, which is
    // why the plan assertions below name the index they require instead of a fixed plan prefix.
    db.exec('ANALYZE');
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the runner may already have closed the fixture */ }
    try { fs.rmSync(testDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  });

  it('both statements return identical ids in identical order with and without the indexes', async () => {
    const runBoth = async () => {
      const recallIds = [];
      for (const identity of IDENTITIES) {
        const result = await recall.recallAgentMemory({ query: STOPWORD_QUERY, limit: 5, identity });
        recallIds.push((result.notes || []).map((note) => note.id));
      }
      const overrides = OVERRIDE_ARGS.map((args) => native.nativeOverrideFor(db, args));
      return JSON.stringify({ recallIds, overrides });
    };

    // BEFORE: the indexes are gone (dropped in `before`).
    const capture = captureStatements(db);
    const beforeRun = await capture.run(runBoth);
    const beforeStatements = capture.captured.slice();
    assert.ok(standingStatement(beforeStatements), 'statement 1 must have been prepared by the real recall path');
    assert.ok(overrideStatement(beforeStatements), 'statement 2 must have been prepared by nativeOverrideFor');

    // The oracle: the ids each production statement returns, run verbatim with its own captured params.
    const idsOf = (statement) => db.prepare(statement.sql).all(...statement.args).map((row) => row.id ?? row.metadata_json);
    const beforeIds = idsOf(standingStatement(beforeStatements));
    assert.ok(beforeIds.length > 0, 'the fixture must actually exercise statement 1 (otherwise the equality is vacuous)');

    // AFTER: create the three indexes.
    ensureKnowledgeRecallIndexes(db);

    const captureAfter = captureStatements(db);
    const afterRun = await captureAfter.run(runBoth);
    const afterStatements = captureAfter.captured.slice();

    assert.equal(afterRun, beforeRun, 'the real recall/override paths must answer identically');
    assert.deepEqual(idsOf(standingStatement(afterStatements)), beforeIds,
      'statement 1 must return the same ids in the same order with the index');
    assert.deepEqual(idsOf(overrideStatement(afterStatements)), idsOf(overrideStatement(beforeStatements)),
      'statement 2 must return the same rows with the index');

    // EXPLAIN the CAPTURED production statements.
    const statement1 = standingStatement(afterStatements);
    const statement2 = overrideStatement(afterStatements);
    const plan1 = planText(db, db.prepare(`EXPLAIN QUERY PLAN ${statement1.sql}`).all(...statement1.args));
    const plan2 = planText(db, db.prepare(`EXPLAIN QUERY PLAN ${statement2.sql}`).all(...statement2.args));

    assert.match(plan1, /ix_knowledge_agent_scope/, `statement 1 must use the agent-scope index: ${plan1}`);
    assert.doesNotMatch(plan1, /SCAN k\b|SCAN knowledge|idx_knowledge_status/,
      `statement 1 must not fall back to a scan or the status index: ${plan1}`);
    assert.match(plan2, /ix_knowledge_mf_source_id/, `statement 2 must use the source-id index: ${plan2}`);
    assert.doesNotMatch(plan2, /SCAN k\b|SCAN knowledge/,
      `statement 2 must not fall back to a scan: ${plan2}`);

    // ix_knowledge_type is pinned on statement 1's own memory-file disjunct, extracted verbatim from
    // the captured production SQL — the disjunct `_standingGuidanceIds` writes for it.
    const disjunct = extractMemoryFileDisjunct(statement1.sql);
    assert.ok(disjunct, 'statement 1 must carry the memory-file disjunct');
    const typePlan = planText(db, db.prepare(`EXPLAIN QUERY PLAN SELECT k.id FROM knowledge k WHERE ${disjunct}`).all());
    assert.match(typePlan, /ix_knowledge_type/, `the memory-file disjunct must use ix_knowledge_type: ${typePlan}`);
  });

  it('ensureKnowledgeRecallIndexes is idempotent and creates exactly the three indexes', () => {
    const first = setIndexes(db).map((row) => row.name);
    for (const name of NEW_INDEXES) assert.ok(first.includes(name), `${name} must exist after the migration`);
    const beforeSql = JSON.stringify(setIndexes(db));
    const beforeVersion = db.pragma('user_version', { simple: true });

    // Re-running the DDL is a no-op: same index set, same sql text, and no schema-version side effect.
    ensureKnowledgeRecallIndexes(db);
    assert.equal(JSON.stringify(setIndexes(db)), beforeSql, 'a second run must change nothing');
    assert.equal(db.pragma('user_version', { simple: true }), beforeVersion, 'the ensure never stamps a version');

    // The migration runner applies 120 exactly once on a brain at 119.
    const module = createMigrationsModule({});
    const steps = Object.fromEntries(Object.entries(module.MIGRATIONS)
      .map(([version, up]) => [version, { up, label: `v${version}` }]));
    const legacy = new Database(':memory:');
    try {
      legacy.exec('CREATE TABLE knowledge (id TEXT PRIMARY KEY, extraction_method TEXT, metadata_json TEXT)');
      legacy.pragma('user_version = 119');
      const runner = createMigrationRunner({
        name: 'recall-indexes-probe', migrations: steps, baseline: () => {}, versionStore: pragmaVersionStore(),
      });
      // 121 (the memory_judgments turn columns) and 123 (the delegate_route_decisions `source`
      // widening) are no-ops here: this fixture never had either table, and both migration bodies
      // probe sqlite_master before touching one.
      assert.deepEqual(runner.apply(legacy, { isFresh: false }).applied, [120, 121, 122, 123], 'the ladder must apply the tail once');
      assert.equal(legacy.pragma('user_version', { simple: true }), 123);
      assert.deepEqual(runner.apply(legacy, { isFresh: false }).applied, [], 'a second apply must be a no-op');
    } finally {
      legacy.close();
    }
  });

  it('with the indexes present, tolerated (malformed) metadata is still writable and never reachable through them', () => {
    // The two statement-1 indexes are deliberately unguarded in their PREDICATE: `ix_knowledge_agent_scope`
    // has no WHERE at all, and `ix_knowledge_type`'s predicate may name only the branch term
    // `extraction_method = 'memory-file'` — `json_valid(...)` there was measured to kill the OR-optimisation
    // outright. SQLite evaluates an index expression on EVERY write, so the DDL wraps each covered
    // expression in `CASE WHEN json_valid(...) THEN json_extract(...) END`: `json_valid` is evaluated first
    // and the CASE short-circuits, so a malformed row indexes as NULL instead of making the INSERT throw.
    // That is the write contract this test pins — the tolerance `knowledge-write-contract.test.js` requires
    // ("malformed metadata is skipped, never crashes") — and the reachability half proves the price is zero:
    // a NULL index entry is matched by no value lookup.
    ensureKnowledgeRecallIndexes(db);
    for (const name of NEW_INDEXES) {
      assert.ok(setIndexes(db).some((row) => row.name === name), `${name} must exist before the write contract is pinned`);
    }
    const sqlOf = (name) => setIndexes(db).find((row) => row.name === name).sql;
    assert.match(sqlOf('ix_knowledge_agent_scope'),
      /CASE WHEN json_valid\(metadata_json\) THEN json_extract\(metadata_json,'\$\.agent_memory\.scope\.kind'\) END/,
      'the shipped index expression must be the json_valid-guarded CASE, not a bare json_extract');

    const insert = db.prepare(`INSERT INTO knowledge
      (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
      VALUES (?, 'preference', 's', 'p', 'o', 0.5, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'active', ?, ?)`);

    // (1) The regression this DDL exists to prevent, demonstrated FIRST (before any malformed row exists to
    // make CREATE INDEX fail): with the plain expression form the identical INSERT is refused.
    db.exec('DROP INDEX IF EXISTS ix_knowledge_agent_scope; DROP INDEX IF EXISTS ix_knowledge_type;');
    db.exec("CREATE INDEX ix_knowledge_agent_scope ON knowledge(json_extract(metadata_json,'$.agent_memory.scope.kind'), json_extract(metadata_json,'$.agent_memory.scope.id'))");
    db.exec("CREATE INDEX ix_knowledge_type ON knowledge(json_extract(metadata_json,'$.type')) WHERE extraction_method = 'memory-file'");
    assert.throws(() => insert.run('write-pin-plain-form', 'memory-file', '{"source":'), (error) => {
      assert.equal(error.code, 'SQLITE_ERROR');
      assert.match(error.message, /malformed JSON/);
      return true;
    }, 'the bare expression form is the one that refuses a tolerated row');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge WHERE id = ?').get('write-pin-plain-form').n, 0,
      'the refused row must not be there');

    // (2) The shipped form: NULL and malformed are both WRITABLE, on a memory-file row and on a row of
    // another extraction_method (which `ix_knowledge_type`'s partial predicate does not cover).
    db.exec('DROP INDEX IF EXISTS ix_knowledge_agent_scope; DROP INDEX IF EXISTS ix_knowledge_type;');
    ensureKnowledgeRecallIndexes(db);
    insert.run('write-pin-null', 'memory-file', null);
    insert.run('write-pin-malformed-native', 'memory-file', '{"source":');
    insert.run('write-pin-malformed-generic', 'llm', '{"source":');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge WHERE id LIKE 'write-pin-%'").get().n, 3,
      'every tolerated write must land: the index expression may not make a bad row unwritable');

    // (3) ... and none of them is reachable through either covered index, for ANY value. Each lookup is run
    // with INDEXED BY so it cannot silently fall back to a scan, and the plan is asserted to name that
    // exact index.
    const TYPE_EXPR = "CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.type') END";
    const KIND_EXPR = "CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.agent_memory.scope.kind') END";
    const byType = `SELECT id FROM knowledge INDEXED BY ix_knowledge_type WHERE extraction_method = 'memory-file' AND (${TYPE_EXPR}) = ?`;
    const byKind = `SELECT id FROM knowledge INDEXED BY ix_knowledge_agent_scope WHERE (${KIND_EXPR}) = ?`;
    assert.match(planText(db, db.prepare(`EXPLAIN QUERY PLAN ${byType}`).all('user')), /ix_knowledge_type/,
      'the value lookup must be driven by the index it names');
    assert.match(planText(db, db.prepare(`EXPLAIN QUERY PLAN ${byKind}`).all('repository')), /ix_knowledge_agent_scope/,
      'the value lookup must be driven by the index it names');
    // Positive control: the same lookups DO find the fixture's valid rows, so "no malformed row" cannot pass
    // on a broken or empty index.
    assert.ok(db.prepare(byType).all('user').some((row) => row.id.startsWith('bulk-')),
      'the type index must still resolve a valid memory-file row');
    assert.ok(db.prepare(byKind).all('repository').some((row) => row.id === 'note-standing-repo'),
      'the scope index must still resolve a valid canonical row');

    const values = ['', 'user', 'feedback', 'project', 'reference', 'preference', 'procedure',
      'session', 'repository', 'global', 'owner', 'memory-file', 'true', 'null', '0'];
    for (const value of values) {
      assert.ok(!db.prepare(byType).all(value).some((row) => row.id.startsWith('write-pin-')),
        `ix_knowledge_type must not match ${JSON.stringify(value)} for a tolerated row`);
      assert.ok(!db.prepare(byKind).all(value).some((row) => row.id.startsWith('write-pin-')),
        `ix_knowledge_agent_scope must not match ${JSON.stringify(value)} for a tolerated row`);
    }

    db.prepare("DELETE FROM knowledge WHERE id LIKE 'write-pin-%'").run();
  });
});

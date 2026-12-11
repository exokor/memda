'use strict';

// Direct unit test for packages/agent/brain/schema.js.
//
// createTables() is the frozen schema-baseline function: it is what a FRESH
// install gets, and every reader in the codebase assumes its output. It only ever
// talks to the db through exec()/prepare(), plus three injected collaborators, so
// a recording fake handle is enough to assert what it declares and in what order —
// no SQLite, no brain.js.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const createSchemaModule = require('../brain/schema.js');

// Recording fake: captures every exec()/prepare() and the injected-collaborator
// calls, in call order, so ordering assertions are possible.
function run({ columnExists = () => true } = {}) {
  const events = [];
  const db = {
    exec: (sql) => events.push({ kind: 'exec', sql }),
    prepare: (sql) => { events.push({ kind: 'prepare', sql }); return { run: () => {} }; },
  };
  const columnProbes = [];
  const deps = {
    getDb: () => db,
    _columnExists: (d, table, column) => {
      assert.strictEqual(d, db, '_columnExists must receive the same handle getDb() returned');
      columnProbes.push([table, column]);
      return columnExists(table, column);
    },
    createTaskLedgerTables: (d) => events.push({ kind: 'createTaskLedgerTables', d }),
    ensureMemorySourceUniqueIndexOnly: (d) => events.push({ kind: 'ensureMemorySourceUniqueIndexOnly', d }),
  };
  const mod = createSchemaModule(deps);
  mod.createTables();
  const sql = events.filter((e) => e.kind === 'exec').map((e) => e.sql).join('\n');
  return { events, sql, columnProbes, db, mod };
}

describe('brain/schema.js factory contract', () => {
  it('exposes createTables and nothing else', () => {
    const mod = createSchemaModule({
      getDb: () => ({}), _columnExists: () => false,
      createTaskLedgerTables: () => {}, ensureMemorySourceUniqueIndexOnly: () => {},
    });
    assert.deepStrictEqual(Object.keys(mod), ['createTables']);
    assert.strictEqual(typeof mod.createTables, 'function');
  });

  it('fails at construction time when the deps object is missing entirely', () => {
    assert.throws(() => createSchemaModule(), TypeError);
  });

  it('resolves the db handle lazily, at createTables() time, not at factory time', () => {
    let calls = 0;
    const mod = createSchemaModule({
      getDb: () => { calls += 1; throw new Error('boom'); },
      _columnExists: () => false,
      createTaskLedgerTables: () => {}, ensureMemorySourceUniqueIndexOnly: () => {},
    });
    assert.strictEqual(calls, 0, 'the factory must not open the db');
    assert.throws(() => mod.createTables(), { message: 'boom' });
    assert.strictEqual(calls, 1);
  });
});

describe('brain/schema.js createTables declares the baseline tables', () => {
  const { sql } = run();

  it('declares the core brain tables', () => {
    for (const table of ['owner', 'memories', 'knowledge']) {
      assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${table} (`), `missing table ${table}`);
    }
  });

  it('declares the canonical conversation-ledger tables folded in from migrations 34-51', () => {
    for (const table of [
      'conversation_sessions', 'conversation_turns',
      'conversation_context_snapshots', 'conversation_attempts',
    ]) {
      assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${table} (`), `missing table ${table}`);
    }
  });

  it('gives memories the columns its readers depend on', () => {
    const memories = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS memories ('));
    const body = memories.slice(0, memories.indexOf(');'));
    for (const column of [
      'source', 'source_id', 'memory_type', 'content', 'content_raw', 'timestamp',
      'archived_at', 'consolidated_at', 'trigger_hint', 'embed_failed_count',
    ]) {
      assert.match(body, new RegExp(`\\b${column}\\b`), `memories is missing ${column}`);
    }
  });

  it('emits only idempotent DDL — a re-run on a live DB must be a no-op', () => {
    const statements = sql.split(';').map((s) => s.trim()).filter((s) => /^CREATE\b/i.test(s));
    assert.ok(statements.length > 80, `expected the full baseline, saw ${statements.length}`);
    for (const stmt of statements) {
      assert.match(stmt, /^CREATE (TABLE|VIEW|TRIGGER|VIRTUAL TABLE|(UNIQUE )?INDEX) IF NOT EXISTS/i,
        `non-idempotent DDL in the schema baseline: ${stmt.slice(0, 90)}`);
    }
  });
});

describe('brain/schema.js createTables column-guarded indexes', () => {
  const GUARDED = [
    ['chat_messages', 'session_seq'],
    ['knowledge', 'object_entity_id'],
    ['knowledge', 'subject_entity_id'],
    ['memories', 'consolidated_at'],
    ['memories', 'dedup_group'],
    ['memories', 'domain'],
    ['memories', 'topic'],
    ['memories', 'occurred_at_ms'],
    ['memories', 'archived_at'],
    ['eval_benchmark_runs', 'dataset_version'],
    ['eval_benchmark_runs', 'trusted'],
    ['pending_questions', 'digest_delivered_at'],
    ['conversation_turns', 'parent_turn_id'],
    ['conversation_turns', 'source_message_id'],
    ['conversation_attempts', 'source_message_id'],
    ['conversation_turns', 'origin_turn_id'],
    ['conversation_attempts', 'origin_attempt_id'],
  ];

  it('probes exactly the guarded (table, column) pairs, in order', () => {
    const { columnProbes } = run();
    assert.deepStrictEqual(columnProbes, GUARDED);
  });

  it('creates one index per guarded pair when the column exists', () => {
    const { events } = run({ columnExists: () => true });
    const prepared = events.filter((e) => e.kind === 'prepare');
    assert.strictEqual(prepared.length, GUARDED.length);
    for (const e of prepared) {
      assert.match(e.sql.trim(), /^CREATE (UNIQUE )?INDEX IF NOT EXISTS/,
        `guarded statement should be an index: ${e.sql.slice(0, 60)}`);
    }
  });

  it('creates NO index when the guarded column is absent (legacy pre-migration DB)', () => {
    // The guard exists because creating these unconditionally crashes
    // createTables() itself on a DB whose owning migration has not run yet.
    const { events } = run({ columnExists: () => false });
    assert.strictEqual(events.filter((e) => e.kind === 'prepare').length, 0);
  });

  it('guards each index independently — one missing column does not suppress the rest', () => {
    const { events } = run({ columnExists: (table, column) => !(table === 'memories' && column === 'domain') });
    const prepared = events.filter((e) => e.kind === 'prepare');
    assert.strictEqual(prepared.length, GUARDED.length - 1);
    assert.ok(!prepared.some((e) => e.sql.includes('idx_memories_domain')));
    assert.ok(prepared.some((e) => e.sql.includes('idx_memories_topic')));
  });

  it('the consolidation-pending index stays partial (its WHERE clause is the point)', () => {
    const { events } = run();
    const idx = events.find((e) => e.kind === 'prepare' && e.sql.includes('idx_memories_consolidation_pending'));
    assert.ok(idx, 'idx_memories_consolidation_pending must be created when consolidated_at exists');
    assert.match(idx.sql, /WHERE archived_at IS NULL AND consolidated_at IS NULL/);
  });
});

describe('brain/schema.js createTables delegation', () => {
  it('delegates the memory-source unique index and the task ledger, once each, with the same handle', () => {
    const { events, db } = run();
    const delegated = events.filter((e) => e.kind !== 'exec' && e.kind !== 'prepare');
    assert.deepStrictEqual(delegated.map((e) => e.kind),
      ['ensureMemorySourceUniqueIndexOnly', 'createTaskLedgerTables']);
    for (const e of delegated) assert.strictEqual(e.d, db);
  });

  it('delegates only AFTER its own DDL has run', () => {
    const { events } = run();
    const firstDelegate = events.findIndex((e) => e.kind === 'ensureMemorySourceUniqueIndexOnly');
    const lastExec = events.map((e) => e.kind).lastIndexOf('exec');
    assert.ok(lastExec < firstDelegate,
      'the task-ledger/unique-index helpers must not run before the baseline tables exist');
  });
});

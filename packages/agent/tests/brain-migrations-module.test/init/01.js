'use strict';
const S = require('../state');
const pnoop = require('../parts/01-noop');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');



// Direct unit test for packages/agent/brain/migrations.js.
//
// The migrations ladder is the single most dangerous data structure in the brain:
// a duplicated key, a non-integer key, a step that isn't callable, or a
// SCHEMA_INVARIANTS row pointing at a migration that doesn't exist all fail
// SILENTLY at runtime (PRAGMA user_version marches past a step nobody ran).
// Those are structural facts about the module, so they're asserted here directly
// against createMigrationsModule() — no database, no brain.js.

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; S.beforeEach = __split_t.beforeEach; }




S.createMigrationsModule = require('../../../brain/migrations.js');
// The standalone Memda
// release schema authority — byte-identical copy of the canonical repo-root pair, required here
// exactly as packages/agent/brain/migrations.js requires it. No app module, no native dependency.
{ const __split_t = require('@memda/shared/release-contract'); S.assertMigrationRegistry = __split_t.assertMigrationRegistry; S.releaseSchemaContract = __split_t.releaseSchemaContract; }

S.mod = S.createMigrationsModule(pnoop.makeDeps());

S.describe('brain/migrations.js factory contract', () => {
  S.it('returns exactly the documented surface', () => {
    assert.deepStrictEqual(Object.keys(S.mod).sort(), [
      'MIGRATIONS',
      'PROJECT_JOURNAL_OPEN_WORK_LIMIT',
      'SCHEMA_INVARIANTS',
      'SCHEMA_VERSION',
      'createTaskLedgerTables',
      'ensureModelFactsSeeded',
      'healExecutionShapedSkillTriggers',
    ]);
  });

  S.it('fails at construction time when the deps object is missing entirely', () => {
    assert.throws(() => S.createMigrationsModule(), TypeError);
  });
});

S.describe('brain/migrations.js MIGRATIONS ladder shape', () => {
  const keys = Object.keys(S.mod.MIGRATIONS);

  S.it('every key is a positive integer', () => {
    for (const key of keys) {
      assert.match(key, /^[1-9][0-9]*$/, `migration key "${key}" is not a positive integer`);
    }
  });

  S.it('every step is a callable taking the db handle', () => {
    for (const [key, step] of Object.entries(S.mod.MIGRATIONS)) {
      assert.strictEqual(typeof step, 'function', `migration ${key} is not a function`);
      assert.ok(step.length >= 1, `migration ${key} must accept the db handle`);
    }
  });

  S.it('has no duplicate versions and no gaps from 1..SCHEMA_VERSION', () => {
    const numbers = keys.map(Number).sort((a, b) => a - b);
    assert.strictEqual(new Set(numbers).size, numbers.length, 'duplicate migration version');
    assert.strictEqual(numbers[0], 1, 'ladder must start at 1');
    for (let i = 0; i < numbers.length; i += 1) {
      assert.strictEqual(numbers[i], i + 1, `gap in the migration ladder at ${i + 1}`);
    }
  });

  S.it('SCHEMA_VERSION equals the highest migration in the ladder', () => {
    // The comment on SCHEMA_VERSION says "bump on every migration addition".
    // A ladder step above SCHEMA_VERSION would never run on an up-to-date DB.
    const highest = Math.max(...keys.map(Number));
    assert.strictEqual(S.mod.SCHEMA_VERSION, highest);
    assert.ok(Number.isInteger(S.mod.SCHEMA_VERSION));
  });

  S.it('includes the canonical turn-ledger and agent-run shadow migrations', () => {
    assert.ok(S.mod.SCHEMA_VERSION >= 63, `expected SCHEMA_VERSION >= 63, got ${S.mod.SCHEMA_VERSION}`);
    assert.equal(typeof S.mod.MIGRATIONS[60], 'function');
    assert.equal(typeof S.mod.MIGRATIONS[61], 'function');
    assert.equal(typeof S.mod.MIGRATIONS[62], 'function');
  });

  S.it('carries main 80 (rate canonicalize) and knowledge graph 81 (search schema) 82 (date indexes) and 83 (superseded_by index)', () => {
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    for (const v of [80, 81, 82, 83]) assert.equal(typeof S.mod.MIGRATIONS[v], 'function');
    assert.match(String(S.mod.MIGRATIONS[80]), /canonicalizeStoredRates/);
    assert.match(String(S.mod.MIGRATIONS[81]), /ensureKnowledgeSearchSchema/);
    assert.match(String(S.mod.MIGRATIONS[82]), /idx_knowledge_first_seen[\s\S]*idx_knowledge_last_confirmed/);
    assert.match(String(S.mod.MIGRATIONS[83]), /idx_knowledge_superseded_by[\s\S]*WHERE superseded_by IS NOT NULL/);
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 81 && row.table === 'knowledge_fts'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 81 && row.table === 'knowledge_recall'));
  });

  S.it('adds migration 76 for append-only worker capability evidence', () => {
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.equal(typeof S.mod.MIGRATIONS[75], 'function');
    assert.equal(typeof S.mod.MIGRATIONS[76], 'function');
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 75
      && row.table === 'worker_route_capabilities' && row.column === 'capabilities_json'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 76
      && row.table === 'worker_route_capability_evidence' && row.column === 'evidence_json'));
  });

  S.it('PROJECT_JOURNAL_OPEN_WORK_LIMIT is a positive integer', () => {
    assert.ok(Number.isInteger(S.mod.PROJECT_JOURNAL_OPEN_WORK_LIMIT));
    assert.ok(S.mod.PROJECT_JOURNAL_OPEN_WORK_LIMIT > 0);
  });
});

S.describe('brain/migrations.js release schema authority', () => {
  S.it('derives SCHEMA_VERSION from the canonical release metadata', () => {
    // Read the canonical ladder top from the data file itself (packages/shared/release-schema.json) rather
    // than re-typing the number, so a later bump does not have to touch this file: the point of the
    // test is that the contract adapter AND the module both land on the file's own last version.
    const memdaVersions = require('@memda/shared/release-schema.json').domains.memda.versions;
    const canonicalTop = memdaVersions[memdaVersions.length - 1];
    assert.strictEqual(S.releaseSchemaContract().targets.memda, canonicalTop);
    assert.strictEqual(S.releaseSchemaContract().targets.memda, S.mod.SCHEMA_VERSION);
    assert.strictEqual(S.mod.SCHEMA_VERSION, canonicalTop);
  });

  S.it('validates the actual MIGRATIONS object it returns, without executing a step', () => {
    const calls = [];
    const deps = {};
    for (const name of Object.keys(pnoop.makeDeps())) deps[name] = () => { calls.push(name); };

    const built = S.createMigrationsModule(deps);
    const keysBefore = Object.keys(built.MIGRATIONS).map(Number).sort((a, b) => a - b);
    const returned = S.assertMigrationRegistry('memda', built.MIGRATIONS);

    assert.deepStrictEqual(calls, [], 'constructing the factory must not call an injected migration helper');
    // The validated registry is handed straight back — there is no separate ladder descriptor, so
    // the target comes from the released metadata plus the factory's own SCHEMA_VERSION instead.
    assert.strictEqual(returned, built.MIGRATIONS, 'the validated registry is the object the factory returns');
    assert.strictEqual(S.releaseSchemaContract().targets.memda, built.SCHEMA_VERSION);
    assert.strictEqual(built.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.strictEqual(Math.max(...Object.keys(returned).map(Number)), S.releaseSchemaContract().targets.memda, 'the highest step survives validation');
    assert.deepStrictEqual(Object.keys(returned).map(Number).sort((a, b) => a - b), keysBefore,
      'validation adds or removes no ladder version');
  });

  S.it('asserts its own registry through the real adapter, on the object it returns', () => {
    const { built, seen } = pnoop.builtWithInstrumentedContract();

    assert.strictEqual(seen.length, 1, 'the factory must validate exactly once per construction');
    assert.strictEqual(seen[0].domain, 'memda');
    assert.strictEqual(seen[0].steps, built.MIGRATIONS, 'the validated registry must be the returned object');
    assert.strictEqual(seen[0].options, undefined);
    assert.strictEqual(built.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.strictEqual(typeof built.MIGRATIONS[S.releaseSchemaContract().targets.memda], "function", 'the highest step survives validation');
  });
});

S.describe('brain/migrations.js SCHEMA_INVARIANTS shape', () => {
  S.it('is a non-empty array of {migration, table, column} triples', () => {
    assert.ok(Array.isArray(S.mod.SCHEMA_INVARIANTS));
    assert.ok(S.mod.SCHEMA_INVARIANTS.length > 0);
    for (const inv of S.mod.SCHEMA_INVARIANTS) {
      assert.deepStrictEqual(Object.keys(inv).sort(), ['column', 'migration', 'table'],
        `unexpected invariant keys: ${JSON.stringify(inv)}`);
      assert.strictEqual(typeof inv.table, 'string');
      assert.strictEqual(typeof inv.column, 'string');
      assert.ok(inv.table.length > 0 && inv.column.length > 0);
    }
  });

  S.it('every invariant names a migration that actually exists in the ladder', () => {
    // This is the whole point of the belt: ensureSchema() re-runs
    // MIGRATIONS[inv.migration] when the column is missing. An invariant naming
    // a version with no step would throw "not a function" on a degraded DB —
    // exactly the situation the belt exists to recover from.
    for (const inv of S.mod.SCHEMA_INVARIANTS) {
      assert.strictEqual(typeof S.mod.MIGRATIONS[inv.migration], 'function',
        `SCHEMA_INVARIANTS names migration ${inv.migration} which has no ladder step`);
    }
  });

  S.it('has no duplicate (migration, table, column) rows', () => {
    const seen = new Set();
    for (const inv of S.mod.SCHEMA_INVARIANTS) {
      const key = `${inv.migration}|${inv.table}|${inv.column}`;
      assert.ok(!seen.has(key), `duplicate schema invariant ${key}`);
      seen.add(key);
    }
  });

  S.it('pins the invariants the memory/coding-journal readers depend on', () => {
    const has = (migration, table, column) => S.mod.SCHEMA_INVARIANTS.some(
      (i) => i.migration === migration && i.table === table && i.column === column);
    assert.ok(has(43, 'memories', 'trigger_hint'), 'recall-hint column invariant');
    assert.ok(has(47, 'memories', 'consolidated_at'), 'consolidation cursor invariant');
    assert.ok(has(59, 'memories', 'embed_failed_count'), 'embed-failure convergence invariant');
  });
});

S.describe('brain/migrations.js createTaskLedgerTables', () => {
  function run() {
    const execs = [];
    S.createMigrationsModule(pnoop.makeDeps()).createTaskLedgerTables({ exec: (sql) => execs.push(sql) });
    return execs.join('\n');
  }

  // The task-ledger DDL (`task_runs`,
  // `task_notifications`, and now `task_events` too — migration 99) is gone from
  // this helper, so it creates only the canonical turn-ledger tables.
  S.it('creates the canonical turn-ledger tables in one exec', () => {
    const sql = run();
    for (const table of [
      'turn_events', 'turn_snapshots', 'turn_event_outbox',
    ]) {
      assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `missing table ${table}`);
    }
  });

  S.it('is idempotent-by-construction: every DDL statement is IF NOT EXISTS', () => {
    const sql = run();
    const statements = sql.split(';').map((s) => s.trim()).filter((s) => /^CREATE\b/i.test(s));
    assert.ok(statements.length >= 10, `expected the full ledger DDL, saw ${statements.length}`);
    for (const stmt of statements) {
      assert.match(stmt, /^CREATE (TABLE|VIRTUAL TABLE|TRIGGER|(UNIQUE )?INDEX) IF NOT EXISTS/i,
        `non-idempotent DDL: ${stmt.slice(0, 80)}`);
    }
  });

  // The `idx_task_runs_*` index test is deleted with the
  // table (migration 97). The `idx_task_events_*` index test is deleted with
  // `task_events` (migration 99) — this helper creates no task-ledger DDL at all.

  S.it('uses only exec() — never prepare() — so it is safe inside a runner step', () => {
    const d = { exec: () => {}, prepare: () => { throw new Error('prepare must not be used'); } };
    assert.doesNotThrow(() => S.createMigrationsModule(pnoop.makeDeps()).createTaskLedgerTables(d));
  });
});

S.describe('migration 75 worker route capability storage', () => {
  S.it('creates the table in a fresh brain schema', () => {
    const db = new Database(':memory:');
    try {
      const { createTables } = require('../../../brain/schema')({
        getDb: () => db,
        _columnExists: (d, table, column) => d.pragma(`table_info(${table})`).some((row) => row.name === column),
        createTaskLedgerTables: S.mod.createTaskLedgerTables,
        ensureMemorySourceUniqueIndexOnly: () => {},
      });
      createTables();
      assert.ok(db.pragma('table_info(worker_route_capabilities)').length > 0);
    } finally {
      db.close();
    }
  });

  S.it('creates the table on an upgraded database and is safe to rerun', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE model_providers (id TEXT PRIMARY KEY)');
      db.prepare('INSERT INTO model_providers (id) VALUES (?)').run('provider-a');
      S.mod.MIGRATIONS[75](db);
      S.mod.MIGRATIONS[75](db);
      const columns = db.pragma('table_info(worker_route_capabilities)').map((column) => column.name);
      assert.deepEqual(columns, [
        'provider_id', 'model_id', 'harness', 'state', 'revision', 'expires_at',
        'capabilities_json', 'evidence_json', 'created_at', 'updated_at',
      ]);
      const insert = db.prepare(`INSERT INTO worker_route_capabilities
        (provider_id, model_id, harness, state, revision, expires_at, capabilities_json, evidence_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const values = ['provider-a', 'vendor/model-1', 'codex-cli', 'observed', 1,
        '2099-01-01T00:00:00.000Z', JSON.stringify({ generation_protocol: 'openai-chat', count_tokens_mode: 'local-estimate',
          max_output_tokens: null, reasoning_field: null, effort_params: null }), '{}'];
      insert.run(...values);
      assert.throws(() => insert.run('provider-a', 'vendor/model-2', 'codex-cli', 'conformant', 1,
        '2099-01-01T00:00:00.000Z', '{"headers":{"authorization":"secret"}}', '{}'), /sensitive fields/);
      assert.throws(() => insert.run('provider-a', 'vendor/model-3', 'codex-cli', 'made-up', 1,
        '2099-01-01T00:00:00.000Z', '{"generation_protocol":"openai-chat","count_tokens_mode":"upstream","max_output_tokens":null,"reasoning_field":null,"effort_params":null}', '{}'), /CHECK constraint/);
    } finally {
      db.close();
    }
  });

  S.it('migration 76 backfills an existing revision-75 row exactly once', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE model_providers (id TEXT PRIMARY KEY);
        INSERT INTO model_providers (id) VALUES ('provider-a');
        CREATE TABLE worker_route_capabilities (
          provider_id TEXT NOT NULL, model_id TEXT NOT NULL, harness TEXT NOT NULL,
          state TEXT NOT NULL, revision INTEGER NOT NULL, expires_at TEXT NOT NULL,
          capabilities_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY (provider_id, model_id, harness)
        );`);
      db.prepare(`INSERT INTO worker_route_capabilities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('provider-a', 'vendor/model', 'codex-cli', 'observed', 7, '2099-01-01T00:00:00.000Z', '{}', '{"source":"operator"}', 'created', 'updated');
      S.mod.MIGRATIONS[76](db);
      S.mod.MIGRATIONS[76](db);
      const rows = db.prepare('SELECT provider_id, model_id, harness, revision, state, evidence_json, recorded_at FROM worker_route_capability_evidence').all();
      assert.deepEqual(rows, [{ provider_id: 'provider-a', model_id: 'vendor/model', harness: 'codex-cli',
        revision: 7, state: 'observed', evidence_json: '{"source":"operator"}', recorded_at: 'updated' }]);
    } finally {
      db.close();
    }
  });
});

S.describe('brain/migrations.js migration 78 (conversation subscriber schema)', () => {
  S.it('is DDL-only, rerun-safe, and creates both tables, the extract index and the memories column', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT)');
      S.mod.MIGRATIONS[78](db);
      S.mod.MIGRATIONS[78](db);
      const names = (type) => db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type).map((row) => row.name);
      assert.ok(names('table').includes('conversation_projection_extraction_v2'));
      assert.ok(names('table').includes('conversation_subscriber_desired_v2'));
      assert.ok(names('index').includes('conversation_projection_v2_extract'));
      const columns = db.prepare('PRAGMA table_info(memories)').all().map((row) => row.name);
      assert.equal(columns.filter((name) => name === 'extraction_attempts').length, 1);
    } finally {
      db.close();
    }
  });
});

S.describe('brain/migrations.js migration 79 (retire the coding transcript parsers)', () => {
  function seededDb() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT UNIQUE);
      CREATE TABLE skill_executions (id TEXT PRIMARY KEY, skill_id TEXT REFERENCES skills(id));
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY, source TEXT, memory_type TEXT, timestamp TEXT, ingested_at TEXT,
        archived_at TEXT, consolidated_at TEXT
      );
      CREATE INDEX idx_memories_consolidation_cursor ON memories(timestamp ASC, id ASC)
        WHERE archived_at IS NULL
          AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
            OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
              AND memory_type IN ('coding_session_user_message')));
      CREATE INDEX idx_memories_consolidation_pending ON memories(ingested_at ASC, id ASC)
        WHERE archived_at IS NULL AND consolidated_at IS NULL
          AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
            OR (source = 'memda-diary' AND memory_type = 'agent_diary')
            OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
              AND memory_type IN ('coding_session_user_message')));
      INSERT INTO skills VALUES ('s1', 'scan-ctm-sessions'), ('s2', 'weekly-reflection');
      INSERT INTO skill_executions VALUES ('e1', 's1'), ('e2', 's2');
    `);
    return db;
  }

  const indexSql = (db, name) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)?.sql || '';

  S.it('deletes the scan-ctm-sessions skill and its executions, and rebuilds both indexes without the *-jsonl disjunct; rerun is harmless', () => {
    const db = seededDb();
    try {
      db.pragma('foreign_keys = ON');
      assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
      S.mod.MIGRATIONS[79](db);
      S.mod.MIGRATIONS[79](db);
      assert.deepEqual(db.prepare('SELECT name FROM skills').all(), [{ name: 'weekly-reflection' }]);
      assert.deepEqual(db.prepare('SELECT id FROM skill_executions').all(), [{ id: 'e2' }]);
      for (const name of ['idx_memories_consolidation_cursor', 'idx_memories_consolidation_pending']) {
        const sql = indexSql(db, name);
        assert.ok(sql, `${name} exists`);
        assert.doesNotMatch(sql, /jsonl/, `${name} keeps no *-jsonl disjunct`);
        assert.match(sql, /memda-coding/);
      }
      assert.match(indexSql(db, 'idx_memories_consolidation_pending'), /memda-diary/);
    } finally {
      db.close();
    }
  });
});

// The `ensureMcpToolsCacheSchema` helper (and its
// mcp_tools_cache / mcp_scan_meta DDL assertions) is deleted — migration 97 drops
// both tables. The migration-97 proofs live in tests/brain-migration-97.test.js.

S.describe('brain/migrations.js healExecutionShapedSkillTriggers', () => {
  S.it('short-circuits with {healed: 0} when no legacy agent/script rows exist', () => {
    const prepared = [];
    const d = {
      prepare(sql) { prepared.push(sql); return { all: () => [] }; },
      transaction() { throw new Error('must not open a transaction when there is nothing to heal'); },
    };
    assert.deepStrictEqual(S.mod.healExecutionShapedSkillTriggers(d, []), { healed: 0 });
    assert.strictEqual(prepared.length, 1, 'only the legacy-row probe should be prepared');
    assert.ok(prepared[0].includes("trigger_type IN ('agent', 'script')"));
  });

  S.it('rewrites each legacy row from its on-disk entry and counts the changes', () => {
    const updates = [];
    const d = {
      prepare(sql) {
        if (sql.includes('SELECT id, name')) {
          return { all: () => [{ id: 's1', name: 'alpha' }, { id: 's2', name: 'beta' }] };
        }
        return {
          run: (...args) => { updates.push(args); return { changes: 1 }; },
        };
      },
      transaction: (fn) => fn,
    };
    const entries = [
      { name: 'alpha', trigger: { type: 'interval', minutes: 60 } },
      { name: 'beta', trigger: { type: 'nonsense-type' } },
    ];
    assert.deepStrictEqual(S.mod.healExecutionShapedSkillTriggers(d, entries), { healed: 2 });

    // alpha keeps its declared trigger type and carries its non-type config through.
    assert.strictEqual(updates[0][0], 'interval');
    assert.deepStrictEqual(JSON.parse(updates[0][1]), { minutes: 60 });
    assert.strictEqual(updates[0][2], 's1');
    // beta's unknown type degrades to manual with no config, rather than being left
    // on the retired 'agent'/'script' shape.
    assert.deepStrictEqual(updates[1], ['manual', null, 's2']);
  });

  S.it('does not count rows the UPDATE did not actually change', () => {
    const d = {
      prepare(sql) {
        if (sql.includes('SELECT id, name')) return { all: () => [{ id: 's1', name: 'alpha' }] };
        return { run: () => ({ changes: 0 }) };
      },
      transaction: (fn) => fn,
    };
    assert.deepStrictEqual(S.mod.healExecutionShapedSkillTriggers(d, []), { healed: 0 });
  });
});

// Migration 77 folds the
// three-source routing tables into ONE stored list on a real (in-memory) SQLite handle.
S.describe('brain/migrations.js migration 77 (fallback-list-seed-once)', () => {
  const Database = require('better-sqlite3');
  const migrate77 = S.mod.MIGRATIONS[77];

  function freshDb({ withSeededAt = false } = {}) {
    const d = new Database(':memory:');
    d.exec(`
      CREATE TABLE model_providers (id TEXT PRIMARY KEY);
      CREATE TABLE model_routing_policies (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'smart', inputs_generation INTEGER,
        ${withSeededAt ? 'seeded_at TEXT,' : ''} updated_at TEXT
      );
      CREATE TABLE model_routing_policy_routes (
        policy_id TEXT NOT NULL REFERENCES model_routing_policies(id) ON DELETE CASCADE,
        source TEXT NOT NULL, route_order INTEGER NOT NULL, provider_id TEXT, provider_type TEXT NOT NULL,
        runtime_type TEXT, role TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(policy_id, source, route_order)
      );
    `);
    return d;
  }
  function addRoute(d, source, order, providerId, providerType, runtimeType, enabled = 1) {
    d.prepare('INSERT INTO model_routing_policy_routes (policy_id, source, route_order, provider_id, provider_type, runtime_type, role, enabled) VALUES (?,?,?,?,?,?,?,?)')
      .run('default', source, order, providerId, providerType, runtimeType, order === 1 ? 'primary' : 'fallback', enabled);
  }
  const effective = (d) => d.prepare("SELECT route_order AS o, provider_id AS p, runtime_type AS r, role FROM model_routing_policy_routes WHERE source = 'effective' ORDER BY route_order").all();

  S.it('folds a 3-source DB into one list: dead ids dropped, duplicates collapsed, disabled rows absent, renumbered, stamped', () => {
    const d = freshDb();
    try {
      for (const id of ['anthropic-default', 'deepseek-default']) d.prepare('INSERT INTO model_providers (id) VALUES (?)').run(id);
      d.prepare("INSERT INTO model_routing_policies (id) VALUES ('default')").run();
      addRoute(d, 'generated', 1, 'anthropic-default', 'anthropic', 'anthropic');
      addRoute(d, 'generated', 2, 'moonshot-default', 'moonshot', 'moonshot');
      addRoute(d, 'user', 1, 'moonshot-default', 'moonshot', 'moonshot', 0);
      addRoute(d, 'effective', 1, 'anthropic-default', 'anthropic', 'anthropic');
      addRoute(d, 'effective', 2, 'moonshot-default', 'moonshot', 'moonshot'); // provider row is gone
      addRoute(d, 'effective', 3, 'deepseek-default', 'deepseek', 'deepseek');
      addRoute(d, 'effective', 4, 'deepseek-default', 'deepseek', 'deepseek'); // duplicate identity
      addRoute(d, 'effective', 5, null, 'claude-cli', 'claude-cli');              // CLI route: identity = runtime_type
      addRoute(d, 'effective', 6, 'anthropic-default', 'anthropic', 'anthropic', 0); // disabled row

      migrate77(d);

      assert.deepStrictEqual(effective(d), [
        { o: 1, p: 'anthropic-default', r: 'anthropic', role: 'primary' },
        { o: 2, p: 'deepseek-default', r: 'deepseek', role: 'fallback' },
        { o: 3, p: null, r: 'claude-cli', role: 'fallback' },
      ]);
      assert.strictEqual(d.prepare("SELECT COUNT(*) AS c FROM model_routing_policy_routes WHERE source != 'effective'").get().c, 0);
      assert.ok(d.prepare("SELECT seeded_at FROM model_routing_policies WHERE id = 'default'").get().seeded_at, 'seeded_at stamped');

      const stamp = d.prepare("SELECT seeded_at FROM model_routing_policies WHERE id = 'default'").get().seeded_at;
      migrate77(d); // idempotent: a rerun re-folds the clean list to itself
      assert.deepStrictEqual(effective(d).map((r) => r.p), ['anthropic-default', 'deepseek-default', null]);
      assert.strictEqual(d.prepare("SELECT seeded_at FROM model_routing_policies WHERE id = 'default'").get().seeded_at, stamp);
    } finally { d.close(); }
  });

  S.it('leaves an empty list unseeded (a fresh install seeds later) and tolerates an existing seeded_at column', () => {
    const empty = freshDb();
    const already = freshDb({ withSeededAt: true });
    try {
      empty.prepare("INSERT INTO model_routing_policies (id) VALUES ('default')").run();
      migrate77(empty);
      assert.strictEqual(empty.prepare("SELECT seeded_at FROM model_routing_policies WHERE id = 'default'").get().seeded_at, null);
      already.prepare("INSERT INTO model_routing_policies (id) VALUES ('default')").run();
      migrate77(already); // ALTER is guarded: must not throw "duplicate column"
      assert.strictEqual(already.prepare("SELECT seeded_at FROM model_routing_policies WHERE id = 'default'").get().seeded_at, null);
    } finally { empty.close(); already.close(); }
  });

  S.it('registers seeded_at in the schema invariants next to migration 67', () => {
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 77 && row.table === 'model_routing_policies' && row.column === 'seeded_at'));
  });
});

// Migration 86
// creates delegate_model_prefs and folds the retired model_defaults 'delegated_worker' row into
// default:claude / default:codex (lane routed) for each agent the row's route can serve, then deletes it.
S.describe('brain/migrations.js migration 86 (delegate_model_prefs; delegated_worker retired)', () => {
  function legacyDb() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE model_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, base_url TEXT, api_key_encrypted TEXT,
        custom_headers TEXT, auth_method TEXT DEFAULT 'api_key', enabled INTEGER DEFAULT 1);
      CREATE TABLE model_registry (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL, display_name TEXT NOT NULL, enabled INTEGER DEFAULT 1);
      CREATE TABLE model_defaults (task_type TEXT PRIMARY KEY, model_registry_id TEXT REFERENCES model_registry(id),
        strategy TEXT DEFAULT 'single', quorum_size INTEGER DEFAULT 1, updated_at TEXT DEFAULT (datetime('now')));
    `);
    const provider = db.prepare('INSERT INTO model_providers (id, name, type, base_url) VALUES (?, ?, ?, ?)');
    provider.run('anthropic-direct', 'Anthropic', 'anthropic', 'https://api.anthropic.com');
    provider.run('zai-default', 'Z.ai', 'zai', 'https://api.z.ai/v1');
    provider.run('gemini-direct', 'Gemini', 'google', 'https://generativelanguage.googleapis.com');
    const model = db.prepare('INSERT INTO model_registry (id, provider_id, model_id, display_name) VALUES (?, ?, ?, ?)');
    model.run('anthropic-direct:claude-haiku-4-5', 'anthropic-direct', 'claude-haiku-4-5', 'Claude Haiku 4.5');
    model.run('zai-default:glm-5.2', 'zai-default', 'glm-5.2', 'GLM 5.2');
    model.run('gemini-direct:gemini-3', 'gemini-direct', 'gemini-3', 'Gemini 3');
    return db;
  }
  const setDefault = (db, id) => db.prepare("INSERT OR REPLACE INTO model_defaults (task_type, model_registry_id) VALUES ('delegated_worker', ?)").run(id);
  const prefs = (db) => db.prepare('SELECT scope_key, lane, model, route_id, display FROM delegate_model_prefs ORDER BY scope_key').all();
  const retired = (db) => db.prepare("SELECT 1 FROM model_defaults WHERE task_type = 'delegated_worker'").get();

  S.it('is registered as the last step and creates an empty table on a database with no delegated_worker row', () => {
    assert.equal(typeof S.mod.MIGRATIONS[86], 'function');
    assert.match(String(S.mod.MIGRATIONS[86]), /migrateDelegatedWorkerDefault/);
    const db = legacyDb();
    try {
      S.mod.MIGRATIONS[86](db);
      assert.deepEqual(prefs(db), []);
      assert.throws(() => db.prepare("INSERT INTO delegate_model_prefs (scope_key, lane, updated_at) VALUES ('global', 'native', 'x')").run(), /CHECK/);
      assert.throws(() => db.prepare("INSERT INTO delegate_model_prefs (scope_key, lane, updated_at) VALUES ('default:claude', 'bogus', 'x')").run(), /CHECK/);
    } finally { db.close(); }
  });

  S.it('migrates a route that serves both agents into default:claude and default:codex, then deletes the row', () => {
    const db = legacyDb();
    try {
      setDefault(db, 'zai-default:glm-5.2');
      S.mod.MIGRATIONS[86](db);
      assert.deepEqual(prefs(db), [
        { scope_key: 'default:claude', lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', display: 'GLM 5.2' },
        { scope_key: 'default:codex', lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', display: 'GLM 5.2' },
      ]);
      assert.equal(retired(db), undefined);
    } finally { db.close(); }
  });

  S.it('migrates only into the agents the route can serve (anthropic serves claude, not codex)', () => {
    const db = legacyDb();
    try {
      setDefault(db, 'anthropic-direct:claude-haiku-4-5');
      S.mod.MIGRATIONS[86](db);
      assert.deepEqual(prefs(db).map((r) => r.scope_key), ['default:claude']);
      assert.equal(retired(db), undefined);
    } finally { db.close(); }
  });

  S.it('migrates nothing for a null, stale or unroutable default, but still deletes the row', () => {
    for (const id of [null, 'gone:model', 'gemini-direct:gemini-3']) {
      const db = legacyDb();
      try {
        db.pragma('foreign_keys = OFF');
        setDefault(db, id);
        S.mod.MIGRATIONS[86](db);
        assert.deepEqual(prefs(db), [], String(id));
        assert.equal(retired(db), undefined, String(id));
      } finally { db.close(); }
    }
  });

  S.it('is idempotent and never overwrites a default the user already set', () => {
    const db = legacyDb();
    try {
      S.mod.MIGRATIONS[86](db);
      db.prepare("INSERT INTO delegate_model_prefs (scope_key, lane, model, updated_at) VALUES ('default:claude', 'native', 'opus', 'x')").run();
      setDefault(db, 'zai-default:glm-5.2');
      S.mod.MIGRATIONS[86](db);
      const first = prefs(db);
      assert.deepEqual(first.map((r) => [r.scope_key, r.lane, r.model]), [['default:claude', 'native', 'opus'], ['default:codex', 'routed', 'glm-5.2']]);
      S.mod.MIGRATIONS[86](db);
      assert.deepEqual(prefs(db), first);
    } finally { db.close(); }
  });
});

// The delegate_model_prefs store.
S.store = require('../../../brain/delegate-model-prefs-store');
{ const __split_t = require('../../../llm/delegate-vendor-default'); S.VENDOR_DEFAULT = __split_t.VENDOR_DEFAULT; }
S.prefsDb = undefined;
S.clear = () => S.prefsDb.exec('DELETE FROM delegate_model_prefs');
S.code = (fn) => { try { fn(); } catch (err) { return err.code; } return null; };

S.describe('delegate_model_prefs store: putDelegatePref validation', () => {
  S.before(() => {
    S.prefsDb = new Database(':memory:');
    require('../../../brain/model-identity-migration').ensureModelIdentitySchema(S.prefsDb);
  });
  S.after(() => { S.prefsDb.close(); });

  S.it('accepts the three scope shapes and rejects anything else', () => {
    S.clear();
    for (const scope_key of ['default:claude', 'default:codex', 'session:11111111-2222-4333-8444-555555555555']) {
      assert.equal(S.store.putDelegatePref(S.prefsDb, { scope_key, lane: 'native', model: 'm' }).scope_key, scope_key);
    }
    for (const scope_key of ['', 'default:gemini', 'default:', 'session:', 'session:a b', 'global', 'session:' + 'x'.repeat(161), null, undefined, 7]) {
      assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { scope_key, lane: 'native', model: 'm' })), 'delegate_pref_invalid', String(scope_key));
    }
  });

  S.it('validates the lane and the model per lane', () => {
    S.clear();
    const base = { scope_key: 'default:claude' };
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'bogus', model: 'm' })), 'delegate_pref_invalid');
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'routed', model: '' })), 'delegate_pref_invalid');
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'routed' })), 'delegate_pref_invalid');
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'native', model: '  ' })), 'delegate_pref_invalid');
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'inherit', model: 'sonnet' })), 'delegate_pref_invalid');
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'native', model: 5 })), 'delegate_pref_invalid');
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'native', model: 'm', display: 'x'.repeat(201) })), 'delegate_pref_invalid');
    assert.equal(S.code(() => S.store.putDelegatePref(S.prefsDb, null)), 'delegate_pref_invalid');
    assert.deepEqual(S.prefsDb.prepare('SELECT * FROM delegate_model_prefs').all(), [], 'a rejected write stores nothing');
    assert.equal(S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'inherit', model: '' }).lane, 'inherit');
    assert.equal(S.store.putDelegatePref(S.prefsDb, { ...base, lane: 'inherit' }).model, '');
  });

  S.it('upserts one row per scope, keeps route/identity only on the routed lane, and stamps updated_at', () => {
    S.clear();
    const first = S.store.putDelegatePref(S.prefsDb, {
      scope_key: 'default:codex', lane: 'routed', model: 'glm-5.2', identity_id: 'zai/glm-5.2', route_id: 'zai-default', display: 'GLM 5.2',
    }, { now: () => '2026-10-08T00:00:00.000Z' });
    assert.deepEqual(first, {
      scope_key: 'default:codex', lane: 'routed', model: 'glm-5.2', identity_id: 'zai/glm-5.2', route_id: 'zai-default', display: 'GLM 5.2', effort: '', updated_at: '2026-10-08T00:00:00.000Z',
    });
    const second = S.store.putDelegatePref(S.prefsDb, { scope_key: 'default:codex', lane: 'native', model: 'gpt-5.6-terra', identity_id: 'ignored', route_id: 'ignored' });
    assert.equal(second.lane, 'native');
    assert.equal(second.identity_id, '');
    assert.equal(second.route_id, '');
    assert.equal(S.prefsDb.prepare('SELECT COUNT(*) AS n FROM delegate_model_prefs').get().n, 1);
    assert.deepEqual(S.store.getDelegatePref(S.prefsDb, 'default:codex'), second);
    assert.equal(S.store.getDelegatePref(S.prefsDb, 'default:claude'), null);
  });

  S.it('deleteDelegatePref removes one scope and reports how many', () => {
    S.clear();
    S.store.putDelegatePref(S.prefsDb, { scope_key: 'default:claude', lane: 'native', model: 'opus' });
    assert.deepEqual(S.store.deleteDelegatePref(S.prefsDb, 'default:claude'), { ok: true, deleted: 1 });
    assert.deepEqual(S.store.deleteDelegatePref(S.prefsDb, 'default:claude'), { ok: true, deleted: 0 });
  });
});

S.describe('delegate_model_prefs store: effectiveDelegatePref ladder', () => {
  S.before(() => {
    S.prefsDb = new Database(':memory:');
    require('../../../brain/model-identity-migration').ensureModelIdentitySchema(S.prefsDb);
  });
  S.after(() => { S.prefsDb.close(); });

  const SESSION = 'sess-1';
  S.it('falls to the vendor default when nothing is stored, per agent', () => {
    S.clear();
    for (const agent of ['claude', 'codex']) {
      const { effective, ladder } = S.store.effectiveDelegatePref(S.prefsDb, { ctmSessionId: SESSION, agent });
      assert.deepEqual(effective, { lane: 'native', model: S.VENDOR_DEFAULT[agent].model, route_id: '', identity_id: '', display: '', effort: '', source: 'vendor' });
      assert.deepEqual(ladder.map((r) => [r.rung, r.value === null]), [['session', true], ['default', true], ['vendor', false]]);
    }
  });

  S.it('prefers the session pick, then the agent default; other agents and other sessions do not leak', () => {
    S.clear();
    S.store.putDelegatePref(S.prefsDb, { scope_key: 'default:claude', lane: 'routed', model: 'glm-5.2', route_id: 'zai-default', display: 'GLM 5.2' });
    S.store.putDelegatePref(S.prefsDb, { scope_key: `session:${SESSION}`, lane: 'native', model: 'opus' });
    S.store.putDelegatePref(S.prefsDb, { scope_key: 'session:other', lane: 'native', model: 'haiku' });

    const withSession = S.store.effectiveDelegatePref(S.prefsDb, { ctmSessionId: SESSION, agent: 'claude' });
    assert.equal(withSession.effective.source, 'session');
    assert.equal(withSession.effective.model, 'opus');
    assert.equal(withSession.ladder.find((r) => r.rung === 'default').value.model, 'glm-5.2');

    const noSession = S.store.effectiveDelegatePref(S.prefsDb, { agent: 'claude' });
    assert.equal(noSession.effective.source, 'default');
    assert.equal(noSession.effective.route_id, 'zai-default');

    const codex = S.store.effectiveDelegatePref(S.prefsDb, { ctmSessionId: 'nobody', agent: 'codex' });
    assert.equal(codex.effective.source, 'vendor');
    assert.equal(codex.effective.model, S.VENDOR_DEFAULT.codex.model);
  });

  S.it('an invalid session id reads as no session pick', () => {
    S.clear();
    assert.equal(S.store.effectiveDelegatePref(S.prefsDb, { ctmSessionId: 'has space', agent: 'claude' }).effective.source, 'vendor');
  });
});

// The global model_defaults worker row is retired. 'delegated_worker' ALSO names a CTM
// identity-refusal code, so a hit must BIND the literal to the retired task; comments never count.
S.describe('retired delegated_worker default', () => {
  const MEMDA_ROOT = path.resolve(S.__dirname, '..');
  const SKIP_DIRS = new Set(['node_modules', 'docs', 'tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'eval', '.git', 'dist', 'build']);
  const ALLOWED = new Set(['brain/delegate-model-prefs-store.js', 'http/model-task-default-route.js']);
  const RETIRED = 'delegated_worker';
  const TABLE = /model_defaults|\btask_type\b/;
  // Comments are not code: the repo's own masker blanks `//…`, `/*…*/` and HTML comments while
  // preserving quoted, template and REGEX contexts (tools/lib/lint-mask.js#stripComments).
  const { stripComments } = require('../../../../../tools/lib/lint-mask');
  // The retired task's literal in ANY of the three constant quote styles (a `"delegated_worker"` API
  // argument and JSON's {"taskType":"delegated_worker"} are the same usage as `'delegated_worker'`),
  // and its key bare or quoted.
  const LIT = "['\"`]delegated_worker['\"`]";
  const KEY = "(?:task_type|taskType|['\"`](?:task_type|taskType)['\"`])";
  // The shapes that BIND the literal to the RETIRED task: a task_type/taskType field or comparison, a
  // model/task *Default* or *ForTask* API call, or SQL naming the model_defaults table. The source is
  // whitespace-flattened first, so a binding split across lines still matches; a bare literal (a CTM
  // refusal constant or reason) matches nothing here.
  const BINDS = [
    new RegExp(`${KEY}\\s*[:=]\\s*${LIT}`),
    new RegExp(`${KEY}\\s*[!=]==?\\s*${LIT}`),
    new RegExp(`[A-Za-z_$][\\w$]*Defaults?\\s*\\(\\s*${LIT}`),
    new RegExp(`[A-Za-z_$][\\w$]*(?:Model|Task)For(?:Task|Model|Route|Agent)\\s*\\(\\s*${LIT}`),
    new RegExp(`model_defaults[^;]{0,200}${LIT}`),
    new RegExp(`${LIT}[^;]{0,200}model_defaults`),
  ];

  // True when this source READS or WRITES the retired task. The raw fast-precheck is kept, but the
  // literal must still exist AFTER comment-stripping: a comment-only mention beside unrelated
  // model_defaults text is prose, not a reader.
  function retiredTaskHit(source) {
    if (!source.includes(RETIRED)) return false;
    const code = stripComments(source);
    if (!code.includes(RETIRED)) return false;
    const flat = code.replace(/\s+/g, ' ');
    if (BINDS.some((re) => re.test(flat))) return true;
    // A bare literal in a file that also names the retired table is a reappearance, not a refusal.
    return TABLE.test(flat);
  }

  function* productFiles(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) yield* productFiles(path.join(dir, entry.name));
      } else if (/\.(js|json|html)$/.test(entry.name)) {
        yield path.join(dir, entry.name);
      }
    }
  }

  S.it('only the migration and the retired-task 400 read or write the retired task', () => {
    // productFiles is a GENERATOR: Node 22+ gives it Iterator helpers (.filter/.map return lazy
    // iterators, not arrays), so it is materialized before filtering — otherwise the comparison below
    // holds an Iterator and fails even with zero hits.
    const hits = [...productFiles(MEMDA_ROOT)].filter((f) => retiredTaskHit(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(hits.map((f) => path.relative(MEMDA_ROOT, f)).filter((f) => !ALLOWED.has(f)), [], 'a reader or writer of the retired default crept back');
  });

  S.it('scanner: identity refusals and comments pass; a read/write/reappearance is caught', () => {
    for (const [source, expected] of [
      ["const REFUSALS = Object.freeze(['delegated_worker', 'child_identity']);", false],
      ["return { ok: false, reason: 'delegated_worker' };", false],
      ["if (code === 'delegated_worker') return 'refused';", false],
      ["/* delegated_worker is retired */\nconst x = 1;", false],
      ["// the retired delegated_worker row is folded\nconst sql = 'SELECT COUNT(*) FROM model_defaults WHERE task_type = ?';", false],
      ["const u = 'http://example.test/x'; // delegated_worker\ndb.prepare('SELECT COUNT(*) FROM model_defaults').get();", false],
      ["db.prepare(\"DELETE FROM model_defaults WHERE task_type = 'delegated_worker'\").run();", true],
      ["const row = { task_type: 'delegated_worker' };", true],
      ["if (body.taskType === 'delegated_worker') { return 400; }", true],
      ["const r = brain.getModelDefault('delegated_worker');", true],
      ["brain.setModelDefault('delegated_worker', 'opus');", true],
      ["const r = resolveModelForTask('delegated_worker', route);", true],
      ["const r = brain.setModelDefault(\n  'delegated_worker',\n  'opus',\n);", true],
      ["const row = {\n  taskType: 'delegated_worker',\n};", true],
      ["const TASK = 'delegated_worker';\ndb.prepare('SELECT * FROM model_defaults WHERE task_type = ?').get(TASK);", true],
      // A `//` inside a string must not blank the code after it (the stripper respects quotes).
      ["const u = 'http://x'; db.prepare(\"DELETE FROM model_defaults WHERE task_type = 'delegated_worker'\").run();", true],
      ["const u = 'http://x'; // delegated_worker only here", false],
      ["const re = /\\/\\//; const f = (u) => u; db.prepare(\"DELETE FROM model_defaults WHERE task_type = 'delegated_worker'\").run();", true],
      ["const r = brain.getModelDefault(\"delegated_worker\");", true],
      ["const r = brain.getModelDefault(`delegated_worker`);", true],
      ["const cfg = {\"taskType\":\"delegated_worker\"};", true],
      ["const cfg = {'taskType': `delegated_worker`};", true],
    ]) assert.equal(retiredTaskHit(source), expected, JSON.stringify(source));
  });

  S.it('migration 86 deletes the retired row once it has been folded', () => {
    const src = fs.readFileSync(path.join(MEMDA_ROOT, 'brain/delegate-model-prefs-store.js'), 'utf8');
    assert.match(src, /DELETE FROM model_defaults WHERE task_type = 'delegated_worker'/);
  });
});

// Migration 87 adds delegate_model_prefs.effort ('' = the model default).
S.describe('brain/migrations.js migration 87 (delegate_model_prefs.effort)', () => {
  const cols = (db) => db.prepare('PRAGMA table_info(delegate_model_prefs)').all().map((r) => r.name);
  const SQL_86 = `CREATE TABLE delegate_model_prefs (
    scope_key TEXT PRIMARY KEY CHECK (scope_key IN ('default:claude','default:codex') OR scope_key LIKE 'session:_%'),
    lane TEXT NOT NULL CHECK (lane IN ('native','routed','inherit')), model TEXT NOT NULL DEFAULT '',
    identity_id TEXT NOT NULL DEFAULT '', route_id TEXT NOT NULL DEFAULT '', display TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL)`;

  S.it('is registered, bumps the schema version and is an invariant', () => {
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.equal(typeof S.mod.MIGRATIONS[87], 'function');
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 87 && row.table === 'delegate_model_prefs' && row.column === 'effort'));
  });

  S.it('adds the column to a version-86 table, keeps existing rows with effort empty, and reruns harmlessly', () => {
    const db = new Database(':memory:');
    try {
      db.exec(SQL_86);
      db.prepare("INSERT INTO delegate_model_prefs (scope_key, lane, model, updated_at) VALUES ('default:claude', 'native', 'opus', 'x')").run();
      assert.ok(!cols(db).includes('effort'));
      S.mod.MIGRATIONS[87](db);
      S.mod.MIGRATIONS[87](db);
      assert.equal(cols(db).filter((c) => c === 'effort').length, 1);
      assert.equal(db.prepare('SELECT effort FROM delegate_model_prefs').get().effort, '');
    } finally { db.close(); }
  });

  S.it('a fresh schema already carries the column and the migration is a no-op', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      require('../../../brain/model-identity-migration').ensureModelIdentitySchema(db);
      assert.ok(cols(db).includes('effort'));
      S.mod.MIGRATIONS[87](db);
      S.mod.MIGRATIONS[87](db);
      assert.equal(cols(db).filter((c) => c === 'effort').length, 1);
    } finally { db.close(); }
  });
});

// An
// OpenCode lead resolves its delegate pick on the SAME ladder as Claude/Codex, so the stored rung
// `default:opencode` has to be a legal `scope_key`. SQLite cannot ALTER a CHECK, so migration 102
// REBUILDS the table from its own stored DDL inside one transaction -- the v87 `effort` column and
// every other column, ordinal position and constraint ride along untouched (the recreate text IS the
// stored DDL, only widened).
S.describe('brain/migrations.js migration 102 (delegate_model_prefs admits default:opencode)', () => {
  const cols = (db) => db.prepare('PRAGMA table_info(delegate_model_prefs)').all().map((r) => r.name);
  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegate_model_prefs'").get().sql;
  // The v86/v87-era DDL: the claude/codex-only scope_key CHECK (v86) plus the effort column v87
  // added. A pre-102 database carries exactly this text, whatever the migration order that built it.
  const SQL_PRE_102 = `CREATE TABLE delegate_model_prefs (
    scope_key TEXT PRIMARY KEY CHECK (scope_key IN ('default:claude','default:codex') OR scope_key LIKE 'session:_%'),
    lane TEXT NOT NULL CHECK (lane IN ('native','routed','inherit')), model TEXT NOT NULL DEFAULT '',
    identity_id TEXT NOT NULL DEFAULT '', route_id TEXT NOT NULL DEFAULT '', display TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)`;
  const SEED = [
    ['default:claude', 'native', 'opus', 'id-1', 'route-1', 'Opus', 'high', '2026-10-01T00:00:00.000Z'],
    ['session:sess-1', 'routed', 'worker-alias', 'id-2', 'route-2', 'Worker', '', '2026-10-02T00:00:00.000Z'],
  ];
  const insertSeed = (db) => {
    const insert = db.prepare(`INSERT INTO delegate_model_prefs
      (scope_key, lane, model, identity_id, route_id, display, effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of SEED) insert.run(...row);
  };

  S.it('is registered at the released ladder head', () => {
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.equal(typeof S.mod.MIGRATIONS[102], 'function');
  });

  S.it('rebuild preserves every row and column, and admits default:opencode only', () => {
    const db = new Database(':memory:');
    try {
      db.exec(SQL_PRE_102);
      insertSeed(db);
      const before = db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all();
      const columns = cols(db);

      S.mod.MIGRATIONS[102](db);

      assert.deepEqual(db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all(), before,
        'row count AND every column value survive the rebuild');
      assert.deepEqual(cols(db), columns, 'no column is added, dropped or reordered');
      assert.match(tableSql(db),
        /CHECK \(scope_key IN \('default:claude','default:codex','default:opencode'\) OR scope_key LIKE 'session:_%'\)/);
      assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%__v101'").get().n, 0,
        'the rename staging table is dropped');

      db.prepare(`INSERT INTO delegate_model_prefs (scope_key, lane, model, updated_at)
        VALUES ('default:opencode', 'inherit', '', 'x')`).run();
      assert.equal(db.prepare("SELECT lane FROM delegate_model_prefs WHERE scope_key = 'default:opencode'").get().lane, 'inherit');
      assert.throws(() => db.prepare(`INSERT INTO delegate_model_prefs (scope_key, lane, model, updated_at)
        VALUES ('default:gemini', 'native', 'm', 'x')`).run(), /CHECK constraint failed/,
      'the widened CHECK admits exactly one more literal');
    } finally { db.close(); }
  });

  S.it('idempotent: a second run writes nothing and leaves the DDL byte-identical', () => {
    const db = new Database(':memory:');
    try {
      db.exec(SQL_PRE_102);
      insertSeed(db);
      S.mod.MIGRATIONS[102](db);
      const sql = tableSql(db);
      const rows = db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all();
      S.mod.MIGRATIONS[102](db);
      assert.equal(tableSql(db), sql, 'a table that already admits opencode is left byte-for-byte alone');
      assert.deepEqual(db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all(), rows);
    } finally { db.close(); }
  });

  S.it('is a no-op on a fresh schema, whose CREATE already admits opencode', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      require('../../../brain/model-identity-migration').ensureModelIdentitySchema(db);
      const sql = tableSql(db);
      assert.match(sql, /'default:opencode'/);
      S.mod.MIGRATIONS[102](db);
      assert.equal(tableSql(db), sql, 'an already-widened table is never rebuilt');
    } finally { db.close(); }
  });

  S.it('leaves migration 86 (delegated_worker retirement) exactly as it was', () => {
    assert.equal(typeof S.mod.MIGRATIONS[86], 'function');
    assert.match(String(S.mod.MIGRATIONS[86]), /migrateDelegatedWorkerDefault/);
    assert.equal(S.mod.MIGRATIONS[86].length >= 1, true);
  });
});

// A DeepSeek Harness
// (dsh) lead delegates on the SAME ladder as Claude/Codex/OpenCode -- brain/delegate-model-prefs-store
// keys its AGENTS on 'dsh' -- so the stored rung `default:dsh` has to be a legal `scope_key`. Migration
// 103 is migration 102's rebuild one literal further: the input is the v102 DDL and SQLite cannot ALTER
// a CHECK, so the table is REBUILT from its own stored DDL inside one transaction, carrying every
// column, ordinal position and constraint (including v87's `effort`) untouched.
S.describe('brain/migrations.js migration 103 (delegate_model_prefs admits default:dsh)', () => {
  const cols = (db) => db.prepare('PRAGMA table_info(delegate_model_prefs)').all().map((r) => r.name);
  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegate_model_prefs'").get().sql;
  // The v102 DDL A pre-103 database carries: the effort column (v87) plus the scope_key CHECK
  // migration 102 widened to admit opencode.
  const SQL_PRE_103 = `CREATE TABLE delegate_model_prefs (
    scope_key TEXT PRIMARY KEY CHECK (scope_key IN ('default:claude','default:codex','default:opencode') OR scope_key LIKE 'session:_%'),
    lane TEXT NOT NULL CHECK (lane IN ('native','routed','inherit')), model TEXT NOT NULL DEFAULT '',
    identity_id TEXT NOT NULL DEFAULT '', route_id TEXT NOT NULL DEFAULT '', display TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)`;
  const SEED = [
    ['default:claude', 'native', 'opus', 'id-1', 'route-1', 'Opus', 'high', '2026-10-01T00:00:00.000Z'],
    ['default:opencode', 'inherit', '', '', '', '', '', '2026-10-03T00:00:00.000Z'],
    ['session:sess-1', 'routed', 'worker-alias', 'id-2', 'route-2', 'Worker', '', '2026-10-02T00:00:00.000Z'],
  ];
  const insertSeed = (db) => {
    const insert = db.prepare(`INSERT INTO delegate_model_prefs
      (scope_key, lane, model, identity_id, route_id, display, effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of SEED) insert.run(...row);
  };

  S.it('is registered at the released ladder head', () => {
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.equal(typeof S.mod.MIGRATIONS[103], 'function');
  });

  S.it('rebuild preserves every row and column, and admits default:dsh only', () => {
    const db = new Database(':memory:');
    try {
      db.exec(SQL_PRE_103);
      insertSeed(db);
      const before = db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all();
      const columns = cols(db);

      S.mod.MIGRATIONS[103](db);

      assert.deepEqual(db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all(), before,
        'row count AND every column value survive the rebuild');
      assert.deepEqual(cols(db), columns, 'no column is added, dropped or reordered');
      assert.match(tableSql(db),
        /CHECK \(scope_key IN \('default:claude','default:codex','default:opencode','default:dsh'\) OR scope_key LIKE 'session:_%'\)/);
      assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%__v102'").get().n, 0,
        'the rename staging table is dropped');

      db.prepare(`INSERT INTO delegate_model_prefs (scope_key, lane, model, updated_at)
        VALUES ('default:dsh', 'native', 'example-model', 'x')`).run();
      assert.equal(db.prepare("SELECT model FROM delegate_model_prefs WHERE scope_key = 'default:dsh'").get().model,
        'example-model');
      assert.throws(() => db.prepare(`INSERT INTO delegate_model_prefs (scope_key, lane, model, updated_at)
        VALUES ('default:bogus', 'native', 'm', 'x')`).run(), /CHECK constraint failed/,
      'the widened CHECK admits exactly one more literal');
    } finally { db.close(); }
  });

  S.it('idempotent: a second run writes nothing and leaves the DDL byte-identical', () => {
    const db = new Database(':memory:');
    try {
      db.exec(SQL_PRE_103);
      insertSeed(db);
      S.mod.MIGRATIONS[103](db);
      const sql = tableSql(db);
      const rows = db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all();
      S.mod.MIGRATIONS[103](db);
      assert.equal(tableSql(db), sql, 'a table that already admits dsh is left byte-for-byte alone');
      assert.deepEqual(db.prepare('SELECT * FROM delegate_model_prefs ORDER BY scope_key').all(), rows);
    } finally { db.close(); }
  });

  S.it('is a no-op on a fresh schema, whose CREATE already admits dsh', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      require('../../../brain/model-identity-migration').ensureModelIdentitySchema(db);
      const sql = tableSql(db);
      assert.match(sql, /'default:dsh'/);
      S.mod.MIGRATIONS[103](db);
      assert.equal(tableSql(db), sql, 'an already-widened table is never rebuilt');
    } finally { db.close(); }
  });

  S.it('is a no-op when the table is absent, and refuses a DDL it does not recognise', () => {
    const empty = new Database(':memory:');
    const foreign = new Database(':memory:');
    try {
      assert.doesNotThrow(() => S.mod.MIGRATIONS[103](empty), 'an absent table is a no-op, not a thrown migration');
      assert.equal(empty.prepare('SELECT count(*) AS n FROM sqlite_master').get().n, 0, 'an absent table performs no DDL');
      foreign.exec(`CREATE TABLE delegate_model_prefs (
        scope_key TEXT PRIMARY KEY CHECK (scope_key IN ('default:claude') OR scope_key LIKE 'session:_%'),
        lane TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', identity_id TEXT NOT NULL DEFAULT '',
        route_id TEXT NOT NULL DEFAULT '', display TEXT NOT NULL DEFAULT '',
        effort TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)`);
      assert.throws(() => S.mod.MIGRATIONS[103](foreign),
        /migration 103: delegate_model_prefs.scope_key has no claude\/codex\/opencode CHECK to widen/);
      assert.match(tableSql(foreign), /CHECK \(scope_key IN \('default:claude'\) OR/,
        'a refused rebuild leaves the foreign table alone');
    } finally { empty.close(); foreign.close(); }
  });
});

// Migration 122 adds the nullable `judge_method` column to memory_judgments — which judge
// ('single' today's one-call judge, 'agentic' the inject-arm agentic judge) produced a stored verdict;
// NULL = a legacy row written before the column existed. Same shape as 115/116/121: one DDL function
// shared by the ladder step and the boot ensures entry, one invariant row per column, PRAGMA-guarded
// rerun idempotence.
S.describe('brain/migrations.js migration 122 (memory judgments judge method)', () => {
  const { ensureMemoryJudgmentsJudgeMethodColumn } = require('../../../brain/mcp-usage-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const columns = (db) => db.prepare('PRAGMA table_info(memory_judgments)').all().map((row) => row.name);

  S.it('is registered as the ladder tail, invariant-backed, and shares the ensures DDL function', () => {
    assert.equal(typeof S.mod.MIGRATIONS[122], 'function');
    assert.strictEqual(S.mod.MIGRATIONS[122], ensureMemoryJudgmentsJudgeMethodColumn);
    assert.equal(Math.max(...Object.keys(S.mod.MIGRATIONS).map(Number)), 123, 'the ladder tail is 123 (measured rung widens delegate_route_decisions.source)');
    assert.equal(S.mod.SCHEMA_VERSION, 123);
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 122
      && row.table === 'memory_judgments' && row.column === 'judge_method'),
    "migration 122's judge_method invariant must be composed in");
  });

  S.it('adds the column on a brain at 121 with its CHECK and rerun idempotence', () => {
    const db = new Database(':memory:');
    try {
      // A brain at 121: migration 115's own DDL already created the ledger, without judge_method.
      S.mod.MIGRATIONS[115](db);
      assert.equal(columns(db).includes('judge_method'), false);

      S.mod.MIGRATIONS[122](db);
      assert.ok(columns(db).includes('judge_method'));

      // The column-level CHECK rides the ADD COLUMN: an out-of-set value is refused, NULL stays legal
      // (the first row below leaves it NULL, which every pre-122 caller produces).
      const insert = db.prepare(`INSERT INTO memory_judgments
        (receipt_id, note_id, judge, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at, judge_method)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      insert.run('r1', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-29T00:00:00Z', null);
      insert.run('r2', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-29T00:00:00Z', 'single');
      insert.run('r3', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-29T00:00:00Z', 'agentic');
      assert.throws(() => insert.run('r4', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-29T00:00:00Z', 'committee'),
        /CHECK constraint failed/);
      assert.deepEqual(db.prepare('SELECT judge_method FROM memory_judgments WHERE receipt_id = ?').get('r1'),
        { judge_method: null });

      const before = JSON.stringify(db.prepare('PRAGMA table_info(memory_judgments)').all());
      S.mod.MIGRATIONS[122](db);
      S.mod.MIGRATIONS[122](db);
      assert.equal(JSON.stringify(db.prepare('PRAGMA table_info(memory_judgments)').all()), before,
        'a rerun changes no column definition');
    } finally {
      db.close();
    }
  });

  S.it('the boot ensures list carries the fresh-install entry and runs that same DDL function', () => {
    const ensures = brainSchemaEnsures({
      conversationProjectionV2: { ensureConversationProjectionV2() {} },
      ensureModelFactsSeeded() {},
      ensureUsageSchema() {},
    });
    const entry = ensures.find((candidate) => candidate.label === 'memory-judgments-judge-method');
    assert.ok(entry, 'the ensures list must carry the memory-judgments-judge-method entry');
    // It ALTERs behind a prepared PRAGMA probe, so it needs a real handle (not a bare exec stub):
    // run it on a table migration 115 created and assert the column lands with one identical shape.
    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[115](fresh);
      S.mod.MIGRATIONS[115](upgraded);
      entry.run(fresh);
      S.mod.MIGRATIONS[122](upgraded);
      assert.deepEqual(columns(fresh), columns(upgraded),
        'the fresh and upgraded paths must produce one identical column set');
      assert.ok(columns(fresh).includes('judge_method'));
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});

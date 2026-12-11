'use strict';
const S = require('../state');
const pnoop = require('../parts/01-noop');
const assert = require('node:assert');
const Database = require('better-sqlite3');



// Delegate-followups brain-successors: migration 88 nulls the 16,061 dangling knowledge.superseded_by
// pointers the live brain carries (the only FK violations in the file). NULL is the
// only repair that keeps status='superseded' and valid_to intact -- the columns every
// reader filters on -- and it is DML only, so no persistence-format surface changes.
S.describe('brain/migrations.js migration 88 (knowledge.superseded_by dangling-pointer repair)', () => {
  // The real knowledge DDL carries the self-referencing FK; the migration must be
  // exercised against it (brain/schema.js createTables is not usable here because
  // it creates dozens of sibling tables; a minimal carrier of the same FK is enough).
  const SQL_KNOWLEDGE = `CREATE TABLE knowledge (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    valid_to TEXT,
    superseded_by TEXT REFERENCES knowledge(id)
  )`;

  function buildDb({ fkOn = true } = {}) {
    const db = new Database(':memory:');
    if (fkOn) db.pragma('foreign_keys = ON');
    db.exec(SQL_KNOWLEDGE);
    return db;
  }

  function seedDangling(db) {
    db.prepare('INSERT INTO knowledge (id, status, valid_to) VALUES (?, ?, ?)').run('k1', 'superseded', '2026-01-01T00:00:00Z');
    db.prepare('INSERT INTO knowledge (id, status, valid_to) VALUES (?, ?, ?)').run('k2', 'active', null);
    db.prepare('INSERT INTO knowledge (id, status, valid_to) VALUES (?, ?, ?)').run('k3', 'superseded', '2026-02-01T00:00:00Z');
    // k4 points at k1 (a live parent, fine); k2 and k3 point at deleted ids (dangling).
    db.prepare('INSERT INTO knowledge (id, status, valid_to, superseded_by) VALUES (?, ?, ?, ?)').run('k4', 'superseded', '2026-03-01T00:00:00Z', 'k1');
    // Dangling pointers are only representable with FK enforcement OFF.
    db.pragma('foreign_keys = OFF');
    db.prepare('INSERT INTO knowledge (id, status, valid_to, superseded_by) VALUES (?, ?, ?, ?)').run('k5', 'superseded', '2026-04-01T00:00:00Z', 'gone-1');
    db.prepare('INSERT INTO knowledge (id, status, valid_to, superseded_by) VALUES (?, ?, ?, ?)').run('k6', 'superseded', '2026-05-01T00:00:00Z', 'gone-2');
    db.prepare('INSERT INTO knowledge (id, status, valid_to, superseded_by) VALUES (?, ?, ?, ?)').run('k7', 'superseded', '2026-06-01T00:00:00Z', 'k1');
    db.pragma('foreign_keys = ON');
  }

  S.it('is registered and bumps the schema version', () => {
    assert.equal(typeof S.mod.MIGRATIONS[88], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
  });

  S.it('nulls dangling superseded_by pointers, leaves status/valid_to untouched, self-checks, and reruns clean', () => {
    const db = buildDb();
    try {
      seedDangling(db);
      const before = db.prepare("SELECT id, status, valid_to, superseded_by FROM knowledge ORDER BY id").all();
      // The wall-clock bound that stood here (`ms < 5000`) is deleted: the row-by-row
      // assertions below and the rerun-clean assertion are the proof that migration 88
      // completes on the 7-row fixture, and the tier hang guard covers a hang.
      S.mod.MIGRATIONS[88](db);

      const after = db.prepare("SELECT id, status, valid_to, superseded_by FROM knowledge ORDER BY id").all();
      assert.deepEqual(after.map((r) => r.id), ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7']);
      for (const row of after) {
        const prior = before.find((b) => b.id === row.id);
        assert.equal(row.status, prior.status, `${row.id} status must be untouched`);
        assert.equal(row.valid_to, prior.valid_to, `${row.id} valid_to must be untouched`);
      }
      // Only the two dangling pointers were nulled; k4 and k7 still name k1.
      assert.equal(after.find((r) => r.id === 'k5').superseded_by, null);
      assert.equal(after.find((r) => r.id === 'k6').superseded_by, null);
      assert.equal(after.find((r) => r.id === 'k4').superseded_by, 'k1');
      assert.equal(after.find((r) => r.id === 'k7').superseded_by, 'k1');
      // The in-migration self-check: pragma_foreign_key_check('knowledge') must be empty.
      assert.deepEqual(db.prepare("SELECT * FROM pragma_foreign_key_check('knowledge')").all(), []);

      // Rerun: the body changes 0 rows and does not throw.
      const changes = db.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by IS NOT NULL AND superseded_by NOT IN (SELECT id FROM knowledge)').run().changes;
      assert.equal(changes, 0, 'a second run must find nothing to repair');
      S.mod.MIGRATIONS[88](db);
    } finally { db.close(); }
  });

  S.it('an already-clean knowledge table passes untouched (fresh-DB shape)', () => {
    const db = buildDb();
    try {
      db.prepare('INSERT INTO knowledge (id) VALUES (\'k1\')').run();
      db.prepare('INSERT INTO knowledge (id, superseded_by) VALUES (?, ?)').run('k2', 'k1');
      const before = db.prepare('SELECT id, superseded_by FROM knowledge ORDER BY id').all();
      S.mod.MIGRATIONS[88](db);
      const after = db.prepare('SELECT id, superseded_by FROM knowledge ORDER BY id').all();
      assert.deepEqual(after, before, 'no pointer and no row may change');
    } finally { db.close(); }
  });

  S.it('a fixture with no knowledge table is skipped, not an error', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE other (id TEXT PRIMARY KEY)');
      S.mod.MIGRATIONS[88](db); // must not throw
      assert.equal(db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'other'").get().c, 1);
    } finally { db.close(); }
  });
});

// Model-picker: delegate effort -- store validation, ladder, HTTP round trip.
S.describe('delegate_model_prefs effort', () => {
  const { Readable } = require('node:stream');
  const store = require('../../../brain/delegate-model-prefs-store');
  const { handleDelegatePrefAdminRoute } = require('../../../http/model-delegate-pref-admin');
  const { foldDelegateLadder } = require('../../../llm/delegate-vendor-default');
  let db;
  S.before(() => { db = new Database(':memory:'); db.pragma('foreign_keys = ON'); require('../../../brain/model-identity-migration').ensureModelIdentitySchema(db); });
  S.after(() => { db.close(); });
  const put = (row) => store.putDelegatePref(db, row);
  const reset = () => db.prepare('DELETE FROM delegate_model_prefs').run();
  S.beforeEach(reset);

  S.it('store: effort round-trips per lane and defaults to empty', () => {
    assert.equal(put({ scope_key: 'default:claude', lane: 'native', model: 'opus' }).effort, '');
    assert.equal(put({ scope_key: 'default:claude', lane: 'native', model: 'opus', effort: 'max' }).effort, 'max');
    assert.equal(put({ scope_key: 'session:s1', lane: 'routed', model: 'glm-5.2', route_id: 'zai', effort: 'xhigh' }).effort, 'xhigh');
    assert.equal(put({ scope_key: 'default:claude', lane: 'native', model: 'opus' }).effort, '', 'a rewrite without effort clears it');
  });

  S.it('store: invalid effort combinations are rejected', () => {
    const bad = (row, re) => assert.throws(() => put(row), (err) => err.code === 'delegate_pref_invalid' && re.test(err.message));
    bad({ scope_key: 'default:claude', lane: 'inherit', effort: 'high' }, /effort: must be empty for lane inherit/);
    bad({ scope_key: 'default:claude', lane: 'native', model: 'opus', effort: 'turbo' }, /effort: must be one of/);
    bad({ scope_key: 'session:s1', lane: 'routed', model: 'glm', effort: 'max' }, /effort: must be one of low, medium, high, xhigh/);
    bad({ scope_key: 'default:codex', lane: 'routed', model: 'glm', effort: 'high' }, /routed Codex default/);
    assert.equal(put({ scope_key: 'default:codex', lane: 'native', model: 'gpt-5.6-terra', effort: 'high' }).effort, 'high');
  });

  S.it('ladder: effective and rungs carry effort; the vendor rung is empty', () => {
    put({ scope_key: 'default:claude', lane: 'native', model: 'opus', effort: 'high' });
    const out = store.effectiveDelegatePref(db, { agent: 'claude' });
    assert.equal(out.effective.effort, 'high');
    assert.equal(out.effective.source, 'default');
    assert.equal(out.ladder.find((r) => r.rung === 'default').value.effort, 'high');
    assert.equal(out.ladder.find((r) => r.rung === 'vendor').value.effort, '');
    assert.equal(foldDelegateLadder({}, 'codex').effective.effort, '');
  });

  async function call(method, { body, query = '' } = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    let status; let payload;
    const res = {
      writeHead(s) { status = s; }, setHeader() {}, end(text) { payload = text ? JSON.parse(text) : null; },
    };
    const handled = await handleDelegatePrefAdminRoute({
      req, res, p: '/api/models/delegate-prefs', m: method, url: new URL(`http://x/api/models/delegate-prefs${query}`),
      brainApi: { getDb: () => db },
    });
    assert.ok(handled !== null);
    return { status, payload };
  }

  S.it('http: PUT carries effort, GET returns it, an invalid combination is 400', async () => {
    const ok = await call('PUT', { body: { scope_key: 'default:claude', lane: 'native', model: 'opus', effort: 'xhigh' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.row.effort, 'xhigh');
    const got = await call('GET', { query: '?agent=claude' });
    assert.equal(got.payload.effective.effort, 'xhigh');
    const bad = await call('PUT', { body: { scope_key: 'default:claude', lane: 'inherit', effort: 'low' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.payload.error, 'delegate_pref_invalid');
  });

});

// Migration 89 is the instrumentation
// migration — skill_executions.error_class/artifact_path, memories.occurred_at_ms
// (+ its index), the mcp_tool_usage counter table, a 5,000-rowid batched backfill,
// and two data repairs (test-fixture tasks out; slack-mentions tasks paused, which
// is what stops the live 30-second failure loop). Every step is table-optional and
// idempotent: the ladder also runs against partial hand-built fixtures.
S.describe('brain/migrations.js migration 89 (surface-redesign instrumentation + task repairs)', () => {
  function buildDb() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE skill_executions (
        id TEXT PRIMARY KEY, skill_id TEXT, status TEXT NOT NULL, memories_created INTEGER DEFAULT 0,
        duration_ms INTEGER, model TEXT, created_at TEXT, decision_reason TEXT
      );
      CREATE TABLE memories (id TEXT PRIMARY KEY, timestamp TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, skill TEXT, status TEXT NOT NULL DEFAULT 'pending');
    `);
    return db;
  }

  const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  const statusOf = (db, id) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id)?.status;

  S.it('is registered and bumps the schema version', () => {
    assert.equal(typeof S.mod.MIGRATIONS[89], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 89
      && row.table === 'memories' && row.column === 'occurred_at_ms'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 89
      && row.table === 'skill_executions' && row.column === 'error_class'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 89
      && row.table === 'mcp_tool_usage' && row.column === 'day'));
  });

  S.it('deletes the test-slack fixtures and pauses slack-mentions work, twice without changing anything', () => {
    const db = buildDb();
    const seed = db.prepare('INSERT INTO tasks (id, title, skill, status) VALUES (?, ?, ?, ?)');
    seed.run('test-slack-1', 'fixture one', 'slack-mentions', 'pending');
    seed.run('test-slack-2', 'fixture two', 'slack-mentions', 'pending');
    seed.run('slack-live', 'real slack work', 'slack-mentions', 'pending');
    seed.run('slack-running', 'running slack work', 'slack-mentions', 'running');
    seed.run('calendar', 'calendar sync', 'calendar-sync', 'pending');

    S.mod.MIGRATIONS[89](db);
    assert.deepEqual(db.prepare('SELECT id FROM tasks ORDER BY id').all().map((r) => r.id),
      ['calendar', 'slack-live', 'slack-running']);
    assert.equal(statusOf(db, 'slack-live'), 'paused');
    assert.equal(statusOf(db, 'slack-running'), 'paused');
    assert.equal(statusOf(db, 'calendar'), 'pending', 'other skills are untouched');

    // Idempotent: a second run finds nothing to delete and nothing left to pause.
    S.mod.MIGRATIONS[89](db);
    assert.deepEqual(db.prepare('SELECT id FROM tasks ORDER BY id').all().map((r) => r.id),
      ['calendar', 'slack-live', 'slack-running']);
    assert.equal(statusOf(db, 'slack-live'), 'paused');
  });

  S.it('skips silently when the fixture has no tasks/skill_executions/memories table', () => {
    const db = new Database(':memory:');
    try {
      assert.doesNotThrow(() => S.mod.MIGRATIONS[89](db));
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'mcp_tool_usage'").get(),
        'mcp_tool_usage is unconditional — nothing to lose by creating it');
    } finally { db.close(); }
  });

  S.it('adds the instrumentation columns and table once, and reruns as a no-op', () => {
    const db = buildDb();
    S.mod.MIGRATIONS[89](db);
    assert.ok(columnsOf(db, 'skill_executions').includes('error_class'));
    assert.ok(columnsOf(db, 'skill_executions').includes('artifact_path'));
    assert.ok(columnsOf(db, 'memories').includes('occurred_at_ms'));
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_occurred'").get());
    assert.deepEqual(columnsOf(db, 'mcp_tool_usage').sort(),
      ['calls', 'client', 'day', 'errors', 'tool', 'total_ms']);

    const before = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'skill_executions'").get().sql;
    S.mod.MIGRATIONS[89](db); // second run: PRAGMA-guarded, so the DDL text is untouched
    assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'skill_executions'").get().sql, before);
  });

  S.it('parses ISO and RFC-2822 timestamps, leaves garbage NULL, and backfills 12,001 rows in 3 batches', () => {
    const db = buildDb();
    const insert = db.prepare('INSERT INTO memories (id, timestamp) VALUES (?, ?)');
    insert.run('m-iso', '2026-01-01T00:00:00Z');
    insert.run('m-rfc', 'Wed, 22 Apr 2026 10:00:00 -0700');
    insert.run('m-bad', 'yesterday-ish');
    db.transaction(() => {
      for (let i = 0; i < 11998; i += 1) insert.run(`bulk-${i}`, '2026-02-02T00:00:00Z');
    })();

    // Count the migration's transactions: one per batch (fixture partial-Proxy so
    // the handle stays a real better-sqlite3 Database underneath).
    let batches = 0;
    const dbProxy = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return (fn) => { batches += 1; return target.transaction(fn); };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const logged = [];
    const realLog = console.log;
    console.log = (...args) => { logged.push(args.join(' ')); };
    try {
      S.mod.MIGRATIONS[89](dbProxy);
    } finally {
      console.log = realLog;
    }

    assert.equal(batches, 3, '12,001 rows at 5,000 per batch is exactly 3 transactions');
    assert.ok(logged.some((line) => line.includes('backfilled 12000 memories.occurred_at_ms (1 unparseable)')),
      `expected the backfill summary line; got: ${JSON.stringify(logged)}`);
    const ms = (id) => db.prepare('SELECT occurred_at_ms AS m FROM memories WHERE id = ?').get(id).m;
    assert.equal(ms('m-iso'), Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(ms('m-rfc'), Date.parse('Wed, 22 Apr 2026 10:00:00 -0700'));
    assert.equal(ms('m-bad'), null, 'an unparseable timestamp stays NULL rather than guessing');
    assert.equal(db.prepare('SELECT count(*) AS c FROM memories WHERE occurred_at_ms IS NULL').get().c, 1);
  });

  S.it('scopes the db-optimize memories_fts_update trigger to the indexed columns, so the backfill never re-tokenizes', () => {
    const db = new Database(':memory:');
    try {
      // The live shape scripts/db-optimize/migrate.js installs: external-content FTS5 and an
      // UPDATE trigger with no column list.
      db.exec(`
        CREATE TABLE memories (id TEXT PRIMARY KEY, timestamp TEXT, content TEXT, source TEXT, participants TEXT, source_channel TEXT);
        CREATE VIRTUAL TABLE memories_fts USING fts5(content, source, participants, source_channel, content='memories', content_rowid='rowid');
        CREATE TRIGGER memories_fts_update AFTER UPDATE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content, source, participants, source_channel)
          VALUES('delete', OLD.rowid, OLD.content, OLD.source, COALESCE(OLD.participants,''), COALESCE(OLD.source_channel,''));
          INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
          VALUES (NEW.rowid, NEW.content, NEW.source, COALESCE(NEW.participants,''), COALESCE(NEW.source_channel,''));
        END;
      `);
      db.prepare("INSERT INTO memories (id, timestamp, content, source) VALUES ('m1', '2026-01-01T00:00:00Z', 'alpha words', 'slack')").run();
      db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
      // total_changes() counts trigger writes too: the unscoped trigger turns this one-row
      // backfill into 9 changes (FTS delete + insert segments), the scoped one leaves it at 1.
      const totalChanges = () => db.prepare('SELECT total_changes() AS t').get().t;
      const before = totalChanges();
      S.mod.MIGRATIONS[89](db);
      assert.equal(totalChanges() - before, 1, 'the backfill wrote the one memories row and nothing in FTS');
      const triggerSql = () => db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memories_fts_update'").get().sql;
      assert.match(triggerSql(), /AFTER UPDATE OF content, source, participants, source_channel ON memories BEGIN/);
      assert.equal(db.prepare('SELECT occurred_at_ms AS m FROM memories').get().m, Date.parse('2026-01-01T00:00:00Z'));
      const hits = (word) => db.prepare('SELECT count(*) AS c FROM memories_fts WHERE memories_fts MATCH ?').get(word).c;
      assert.equal(hits('alpha'), 1, 'the backfill left the FTS index intact');

      // A content edit still re-indexes through the scoped trigger.
      db.prepare("UPDATE memories SET content = 'beta words' WHERE id = 'm1'").run();
      assert.equal(hits('beta'), 1);
      assert.equal(hits('alpha'), 0);

      const scoped = triggerSql();
      S.mod.MIGRATIONS[89](db);
      assert.equal(triggerSql(), scoped, 'a second run leaves an already-scoped trigger alone');
    } finally { db.close(); }
  });
});

// Migration 90 adds the Inbox — one record, inbox_items,
// that answers "what needs me?" (brain/inbox-store.js is its only writer).
S.describe('brain/migrations.js migration 90 (inbox_items)', () => {
  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inbox_items'").get()?.sql || '';
  const indexSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_state'").get()?.sql || '';
  const columns = (db) => db.prepare('PRAGMA table_info(inbox_items)').all().map((r) => r.name);

  S.it('is registered, bumps the schema version, and is invariant-backed on the table itself', () => {
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.equal(typeof S.mod.MIGRATIONS[90], 'function');
    // The invariant names a COLUMN on inbox_items. It must never name the index:
    // _columnExists probes with `SELECT <col> FROM <table> LIMIT 0`, and SQLite
    // rejects an index name there ("no such table"), which would make every boot
    // believe the migration never ran.
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 90 && row.table === 'inbox_items' && row.column === 'id'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 90 && row.table === 'inbox_items' && row.column === 'state'));
    assert.equal(S.mod.SCHEMA_INVARIANTS.some((row) => row.table === 'idx_inbox_state'), false);
  });

  S.it('creates the table, the state index and the CHECK constraints, twice over', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[90](db);
      assert.deepEqual(columns(db), ['id', 'kind', 'title', 'body', 'source_ref', 'thread_id',
        'priority', 'state', 'dedupe_key', 'payload_json', 'created_at_ms', 'updated_at_ms']);
      assert.match(tableSql(db), /kind IN \('job_result','job_paused','slack_message','approval','connection'\)/);
      assert.match(tableSql(db), /state IN \('unread','read','done','dismissed'\)/);
      assert.match(tableSql(db), /dedupe_key TEXT NOT NULL UNIQUE/);
      // The index carries the paging key too (state, then newest-first, then the
      // id tie-break the "<ms>:<id>" cursor compares on).
      assert.match(indexSql(db), /ON inbox_items\(state, created_at_ms DESC, id DESC\)/);

      // Idempotent: a second run finds everything already there and changes no
      // DDL text (the shared runner re-runs a migration whenever an invariant
      // probe fails, so this path is reachable on a real boot).
      const before = tableSql(db);
      S.mod.MIGRATIONS[90](db);
      assert.equal(tableSql(db), before);
      assert.deepEqual(columns(db), ['id', 'kind', 'title', 'body', 'source_ref', 'thread_id',
        'priority', 'state', 'dedupe_key', 'payload_json', 'created_at_ms', 'updated_at_ms']);
    } finally { db.close(); }
  });

  S.it('accepts only the five kinds and four states', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[90](db);
      const insert = (id, kind, state) => db.prepare(
        'INSERT INTO inbox_items (id, kind, title, state, dedupe_key, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 1, 1)'
      ).run(id, kind, 'x', state, id);
      for (const kind of ['job_result', 'job_paused', 'slack_message', 'approval', 'connection']) {
        assert.doesNotThrow(() => insert('ok-' + kind, kind, 'unread'));
      }
      for (const state of ['read', 'done', 'dismissed']) {
        assert.doesNotThrow(() => insert('ok-state-' + state, 'approval', state));
      }
      assert.throws(() => insert('bad-kind', 'nope', 'unread'), /CHECK constraint failed/);
      assert.throws(() => insert('bad-state', 'approval', 'nope'), /CHECK constraint failed/);
      // dedupe_key is the store's idempotency key.
      assert.throws(() => insert('ok-approval', 'approval', 'unread'), /UNIQUE constraint failed/);
    } finally { db.close(); }
  });
});

// Migration 91 adds the Jobs record — ONE table pair
// (jobs + job_runs) replacing the two legacy engines (loops/tasks.js runDueTasks
// and skills/skill-planner.js runDueSkills), plus the one-time data migration of
// the legacy rows (brain/job-store.js migrateLegacyScheduledWork; its behaviour
// over a synthetic fixture is tests-integration/jobs-migration.test.js).
S.describe('brain/migrations.js migration 91 (jobs + job_runs)', () => {
  const tableSql = (db, name) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql || '';
  const columns = (db, name) => db.prepare(`PRAGMA table_info(${name})`).all().map((r) => r.name);

  S.it('is registered and invariant-backed on both tables', () => {
    assert.equal(typeof S.mod.MIGRATIONS[91], 'function');
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 91 && row.table === 'jobs' && row.column === 'id'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 91 && row.table === 'job_runs' && row.column === 'id'));
  });

  S.it('creates both tables, their due/listing indexes, and is safe to rerun', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[91](db);
      assert.ok(columns(db, 'jobs').includes('legacy_ref'), 'legacy_ref is what makes the data migration idempotent');
      assert.ok(columns(db, 'job_runs').includes('artifact_path'));
      assert.match(tableSql(db, 'jobs'), /trigger_kind TEXT NOT NULL/);
      assert.match(tableSql(db, 'job_runs'), /REFERENCES jobs\(id\) ON DELETE CASCADE/);
      assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_jobs_due'").get().sql, /ON jobs\(enabled, next_run_at_ms\)/);

      const jobsSql = tableSql(db, 'jobs');
      S.mod.MIGRATIONS[91](db);
      assert.equal(tableSql(db, 'jobs'), jobsSql, 'a rerun changes no DDL text');
    } finally { db.close(); }
  });

  S.it('migrates nothing on a fresh install with no legacy tables', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[91](db);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_runs').get().n, 0);
    } finally { db.close(); }
  });
});

// Migration 92 adds the outward-action record pair —
// `action_policies` (the owner's standing per-capability, per-target decision)
// and `approvals` (ONE durable row per action awaiting a decision). DDL only, so
// the whole state machine is exercised by tests-integration/approvals.test.js;
// what is pinned HERE is the DDL itself: the shape of the idempotency key
// (a PARTIAL unique index on the open row, never a column UNIQUE) and rerun
// idempotence.
S.describe('brain/migrations.js migration 92 (action_policies + approvals)', () => {
  const tableSql = (db, name) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql || '';
  const columns = (db, name) => db.prepare(`PRAGMA table_info(${name})`).all().map((r) => r.name);
  const indexSql = (db, name) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)?.sql || '';

  S.it('is registered and invariant-backed on both tables', () => {
    assert.equal(typeof S.mod.MIGRATIONS[92], 'function');
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 92 && row.table === 'action_policies' && row.column === 'id'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 92 && row.table === 'approvals' && row.column === 'state'));
  });

  S.it('creates both tables, their indexes, and is safe to rerun', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[92](db);
      assert.ok(columns(db, 'action_policies').includes('target_pattern'));
      assert.ok(columns(db, 'approvals').includes('envelope_json'));
      assert.match(tableSql(db, 'action_policies'), /decision TEXT NOT NULL CHECK \(decision IN \('allow','ask','deny'\)\)/);
      assert.match(tableSql(db, 'approvals'), /state TEXT NOT NULL CHECK \(state IN \('pending','approved','rejected','expired','sent','failed'\)\)/);
      assert.match(indexSql(db, 'idx_approvals_state'), /ON approvals\(state, created_at_ms DESC\)/);

      const policiesSql = tableSql(db, 'action_policies');
      const approvalsSql = tableSql(db, 'approvals');
      S.mod.MIGRATIONS[92](db);
      assert.equal(tableSql(db, 'action_policies'), policiesSql, 'a rerun changes no DDL text');
      assert.equal(tableSql(db, 'approvals'), approvalsSql, 'a rerun changes no DDL text');
    } finally { db.close(); }
  });

  S.it('the idempotency key is a PARTIAL unique index, so only the OPEN row is constrained', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[92](db);
      // The column itself must NOT be UNIQUE: `domain:payloadHash` carries no time
      // component, so a column UNIQUE would forbid ever re-sending the same text.
      assert.doesNotMatch(tableSql(db, 'approvals'), /idempotency_key TEXT NOT NULL UNIQUE/);
      assert.match(indexSql(db, 'idx_approvals_pending_key'), /WHERE state = 'pending'/);

      const insert = (id, state) => db.prepare(`
        INSERT INTO approvals (id, capability, target, envelope_json, origin, state, idempotency_key,
          created_at_ms, decided_at_ms, expires_at_ms, result_json)
        VALUES (?, 'mail.send', 'user@example.com', '{}', 'chat:t', ?, 'memda:abc', 1, NULL, 2, NULL)
      `).run(id, state);

      insert('apr_1', 'pending');
      // A second OPEN row with the same key is refused...
      assert.throws(() => insert('apr_2', 'pending'), /UNIQUE constraint failed/);
      // ...but once the first row is terminal the key is free again, which is the
      // whole point of scoping the index to `state = 'pending'`.
      db.prepare("UPDATE approvals SET state = 'sent' WHERE id = 'apr_1'").run();
      insert('apr_3', 'pending');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending'").get().n, 1);
    } finally { db.close(); }
  });

  S.it('migrates nothing on a fresh install', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[92](db);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM action_policies').get().n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approvals').get().n, 0);
    } finally { db.close(); }
  });
});

// Migration 93 adds the Connections record —
// `connections`, ONE row per integration kind. DDL only, so the store's
// state machine is exercised by tests-integration/connections.test.js; what is pinned HERE is
// the DDL itself: the CHECK vocabularies every reader branches on, and rerun
// idempotence (the invariant-repair path in brain.js re-runs the step).
S.describe('brain/migrations.js migration 93 (connections)', () => {
  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connections'").get()?.sql || '';
  const columns = (db) => db.prepare('PRAGMA table_info(connections)').all().map((r) => r.name);

  S.it('is registered and invariant-backed on the table itself', () => {
    assert.equal(typeof S.mod.MIGRATIONS[93], 'function');
    // The invariants name COLUMNS on `connections`. They must never name an index:
    // _columnExists probes with `SELECT <col> FROM <table> LIMIT 0`, and SQLite
    // cannot read a column off an index name, so an index invariant would re-run
    // migration 93 on every boot.
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 93 && row.table === 'connections' && row.column === 'kind'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 93 && row.table === 'connections' && row.column === 'state'));
  });

  S.it('creates the record with its CHECK vocabularies, and is safe to rerun', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[93](db);
      assert.ok(columns(db).includes('last_ok_at_ms'));
      assert.ok(columns(db).includes('detail_json'));
      // The kind CHECK admits github (the fifth kind). A database that predates it is
      // rebuilt by migration 109 — see the migration-109 block at the end of this file.
      assert.match(tableSql(db), /kind TEXT PRIMARY KEY CHECK \(kind IN \('slack','gmail','calendar','mcp_gateway','github'\)\)/);
      assert.match(tableSql(db), /state TEXT NOT NULL CHECK \(state IN \('ok','degraded','reconnect_required','disabled','unknown'\)\)/);
      assert.match(tableSql(db), /detail_json TEXT NOT NULL DEFAULT '\{\}'/);

      const before = tableSql(db);
      S.mod.MIGRATIONS[93](db);
      assert.equal(tableSql(db), before, 'a rerun changes no DDL text');
    } finally { db.close(); }
  });

  S.it('enforces one row per kind and the state vocabulary', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[93](db);
      const insert = (kind, state) => db.prepare(
        'INSERT INTO connections (kind, state, updated_at_ms) VALUES (?, ?, 1)',
      ).run(kind, state);
      insert('slack', 'ok');
      // ONE row per kind — the PK is what makes the record a single authority.
      assert.throws(() => insert('slack', 'degraded'), /UNIQUE constraint failed/);
      assert.throws(() => insert('gmail', 'connected'), /CHECK constraint failed/);
      assert.throws(() => insert('telegram', 'ok'), /CHECK constraint failed/);
      insert('gmail', 'unknown');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connections').get().n, 2);
    } finally { db.close(); }
  });

  S.it('migrates nothing on a fresh install', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[93](db);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connections').get().n, 0);
    } finally { db.close(); }
  });
});

// Migration 94 adds the Slack inbound page-walk record
// (`slack_cursors`) and seeds the ONE system job that drives it. What is pinned
// HERE is the DDL + the seed's shape and idempotence; the full run behaviour is
// covered by tests-integration/slack-inbound.test.js.
S.describe('brain/migrations.js migration 94 (slack inbound)', () => {
  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'slack_cursors'").get()?.sql || '';

  S.it('is registered and invariant-backed', () => {
    assert.equal(typeof S.mod.MIGRATIONS[94], 'function');
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 94 && row.table === 'slack_cursors' && row.column === 'team_id'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 94 && row.table === 'slack_cursors' && row.column === 'lane'));
  });

  S.it('creates the cursor record with its lane vocabulary, and is safe to rerun', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, action_kind TEXT, action_ref TEXT, config_json TEXT, trigger_kind TEXT, trigger_spec TEXT, delivery TEXT, requires_connection TEXT, enabled INTEGER, timeout_ms INTEGER, next_run_at_ms INTEGER, source TEXT, created_at_ms INTEGER, updated_at_ms INTEGER)');
      S.mod.MIGRATIONS[94](db);
      assert.match(tableSql(db), /lane TEXT NOT NULL CHECK \(lane IN \('mentions','dms','history'\)\)/);
      assert.match(tableSql(db), /PRIMARY KEY \(team_id, channel_id, lane\)/);
      const before = tableSql(db);
      const jobsBefore = db.prepare('SELECT * FROM jobs').all();
      S.mod.MIGRATIONS[94](db);
      assert.equal(tableSql(db), before, 'a rerun changes no DDL text');
      assert.deepEqual(db.prepare('SELECT * FROM jobs').all(), jobsBefore, 'a rerun changes no job row');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'system-slack-inbound'").get().n, 1);
    } finally { db.close(); }
  });

  S.it('does not drop slack_inbound_events (that is migration 97)', () => {
    const source = require('node:fs').readFileSync(require('node:path').join(S.__dirname, '..', 'brain', 'migrations.js'), 'utf8');
    const step = source.slice(source.indexOf('94: (d) => {'), source.indexOf('94: (d) => {') + 200);
    assert.doesNotMatch(step, /slack_inbound_events/);
  });
});

// Migration 95 adds the chat thread record (`chat_threads`)
// plus per-message sources and stop reason, and backfills one thread per session.
// The backfill's behaviour is covered by tests-integration/chat-threads.test.js;
// what is pinned HERE is registration and the invariant rows.
S.describe('brain/migrations.js migration 95 (chat threads)', () => {
  S.it('is registered and invariant-backed', () => {
    assert.equal(typeof S.mod.MIGRATIONS[95], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    for (const [table, column] of [['chat_threads', 'id'], ['chat_threads', 'kind'], ['chat_messages', 'context_sources_json'], ['chat_messages', 'stop_reason']]) {
      assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 95 && row.table === table && row.column === column), `${table}.${column}`);
    }
  });
});

// Migration 96 is the skills cleanup — archived
// skills and their executions are DELETED, and the schedule keys are stripped
// from every surviving skill's trigger_config. Data-only, so there is no
// invariant row to pin; registration and the highest-step pin are what is
// asserted here, plus the key set itself.
S.describe('brain/migrations.js migration 96 (skills cleanup)', () => {
  // 96 is no longer the ladder tail (97 is, and
  // tests/brain-migration-97.test.js pins that), so registration is what stays here.
  S.it('is registered', () => {
    assert.equal(typeof S.mod.MIGRATIONS[96], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
  });

  S.it('pins the schedule-key set the strip removes (skills/skill-schedule.js grammar)', () => {
    assert.deepEqual(require('../../../skills/skill-schedule').SKILL_SCHEDULE_CONFIG_KEYS.slice().sort(), [
      'at', 'cron', 'every', 'expression', 'intervalSeconds', 'interval_ms',
      'interval_seconds', 'intervalMs', 'kind', 'normalized_schedule',
      'schedule', 'schedule_schema_version', 'timeZone',
    ].sort());
  });

  // Archived skills + their executions → 0 rows; a live skill keeps its
  // identity but loses every schedule key; a second run writes nothing.
  function seededDb() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE skills (
        id TEXT PRIMARY KEY, name TEXT UNIQUE, description TEXT,
        trigger_type TEXT, trigger_config TEXT, enabled INTEGER,
        archived_at TEXT, archive_reason TEXT
      );
      CREATE TABLE skill_executions (id TEXT PRIMARY KEY, skill_id TEXT REFERENCES skills(id));
      INSERT INTO skills VALUES
        ('s1', 'borrowed-a', 'x', 'interval', '{"interval_ms":300000}', 0, '2026-07-30T15:35:30.000Z', 'borrowed_never_run'),
        ('s2', 'borrowed-b', 'x', 'interval', '{"interval_ms":60000}', 0, '2026-07-30T15:35:30.000Z', 'borrowed_never_run'),
        ('s3', 'manual-gone', 'x', 'manual', NULL, 0, '2026-08-01T00:00:00.000Z', 'manual_archive'),
        ('s4', 'live-skill', 'y', 'interval',
          '{"interval_ms":3600000,"schedule":"every 1h","cron":"0 * * * *","timeZone":"UTC","normalized_schedule":{"kind":"interval"},"schedule_schema_version":1,"keep_me":"yes"}',
          1, NULL, NULL);
      INSERT INTO skill_executions VALUES
        ('e1', 's1'), ('e2', 's2'), ('e3', 's3'), ('e4', 's4');
    `);
    return db;
  }

  S.it('deletes archived skills and their executions, strips schedule keys, and re-runs as a no-op', () => {
    const db = seededDb();
    try {
      db.pragma('foreign_keys = ON');

      S.mod.MIGRATIONS[96](db);

      assert.equal(
        db.prepare('SELECT count(*) AS n FROM skills WHERE archived_at IS NOT NULL').get().n, 0,
        'no archived skill rows remain',
      );
      assert.deepEqual(
        db.prepare('SELECT id FROM skills ORDER BY id').all().map((row) => row.id), ['s4'],
        'only the live skill survives',
      );
      assert.deepEqual(
        db.prepare('SELECT id FROM skill_executions ORDER BY id').all().map((row) => row.id), ['e4'],
        'the archived skills executions — and no live ones — are gone',
      );
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM skill_executions WHERE skill_id NOT IN (SELECT id FROM skills)').get().n, 0,
        'no orphaned executions remain',
      );

      const live = db.prepare('SELECT trigger_config, trigger_type FROM skills WHERE id = ?').get('s4');
      assert.deepEqual(JSON.parse(live.trigger_config), { keep_me: 'yes' },
        'every schedule key is gone; a non-schedule key survives');
      assert.equal(live.trigger_type, 'interval',
        'trigger_type is not rewritten — migration 96 is data-only and the declared invocation type stays as authored');

      // Idempotent: the second run has nothing left to delete or strip.
      const before = db.prepare('SELECT id, trigger_config FROM skills ORDER BY id').all();
      S.mod.MIGRATIONS[96](db);
      assert.deepEqual(db.prepare('SELECT id, trigger_config FROM skills ORDER BY id').all(), before);
      assert.equal(db.prepare('SELECT count(*) AS n FROM skill_executions').get().n, 1);
    } finally {
      db.close();
    }
  });

  S.it('a config that loses every key becomes NULL, and malformed JSON is left alone', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT UNIQUE, trigger_config TEXT, archived_at TEXT);
        CREATE TABLE skill_executions (id TEXT PRIMARY KEY, skill_id TEXT);
        INSERT INTO skills VALUES
          ('s1', 'only-schedule', '{"interval_ms":5000}', NULL),
          ('s2', 'not-json', 'every 30m', NULL),
          ('s3', 'array-json', '["interval_ms"]', NULL);
      `);
      S.mod.MIGRATIONS[96](db);
      assert.equal(db.prepare('SELECT trigger_config FROM skills WHERE id = ?').get('s1').trigger_config, null);
      assert.equal(db.prepare('SELECT trigger_config FROM skills WHERE id = ?').get('s2').trigger_config, 'every 30m');
      assert.equal(db.prepare('SELECT trigger_config FROM skills WHERE id = ?').get('s3').trigger_config, '["interval_ms"]');
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Migration 43 must not fire the baseline-created recall UPDATE
// trigger against an unpopulated external-content index.
//
// The failure this pins: initDb() runs brain/schema.js createTables() on EVERY
// non-fresh boot BEFORE the ladder. createTables() creates
// memories_recall_hints_fts and memories_recall_hints_ai/ad/au with
// IF NOT EXISTS -- on a legacy database the content table has no trigger_hint
// column yet and the external-content index was never enrolled, so migration
// 43's backfill UPDATE fires memories_recall_hints_au against rows the index
// does not hold. SQLite answers SQLITE_CORRUPT_VTAB ("database disk image is
// malformed") and the whole step aborts (a legacy snapshot that reaches v42
// then fails when v43 runs).
// ---------------------------------------------------------------------------

S.RECALL_HINT_TRIGGERS = ['memories_recall_hints_ad', 'memories_recall_hints_ai', 'memories_recall_hints_au'];

// The pre-43 `memories` shape: brain/schema.js's own column list minus every
// column a LATER migration ALTERs onto the table (trigger_hint 43,
// consolidated_at 47, embed_failed_count 59, occurred_at_ms 89). This is the
// table a legacy brain actually carries when createTables() runs on it.


S.describe('brain/migrations.js migration 43 (recall hints) — eager-baseline enrollment', () => {
  S.it('a populated legacy brain that already ran the baseline createTables() migrates and enrolls', () => {
    const db = pnoop.legacyMemoriesDb();
    try {
      pnoop.runBaselineCreateTables(db);
      // The eager-baseline state this regression is about: the FTS table and all
      // three triggers exist, the content table still has no trigger_hint column,
      // and the index holds nothing.
      assert.deepEqual(pnoop.triggerNames(db), S.RECALL_HINT_TRIGGERS, 'baseline creates the three recall triggers');
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'memories_recall_hints_fts'").get(), 'baseline creates the FTS table');
      assert.ok(!pnoop.memoryColumns(db).includes('trigger_hint'), 'a legacy memories table has no trigger_hint before migration 43');

      const before = pnoop.memoryIdentityRow(db);
      S.mod.MIGRATIONS[43](db);

      assert.deepEqual(pnoop.memoryColumns(db).filter((name) => name === 'trigger_hint'), ['trigger_hint'],
        'the column is added exactly once');
      const after = pnoop.recallHintRow(db);
      assert.deepEqual(after, [
        { id: 'm-badjson', content: 'bad json body', metadata: 'not json at all', timestamp: '2026-01-03T00:00:00.000Z', trigger_hint: '' },
        { id: 'm-emptyhint', content: 'empty hint body', metadata: '{"trigger_hint":null}', timestamp: '2026-01-05T00:00:00.000Z', trigger_hint: '' },
        { id: 'm-hint', content: 'deploy runbook body', metadata: '{"trigger_hint":"deploy checklist"}', timestamp: '2026-01-01T00:00:00.000Z', trigger_hint: 'deploy checklist' },
        { id: 'm-null', content: 'null metadata body', metadata: null, timestamp: '2026-01-04T00:00:00.000Z', trigger_hint: '' },
        { id: 'm-plain', content: 'plain body', metadata: '{"other":1}', timestamp: '2026-01-02T00:00:00.000Z', trigger_hint: '' },
      ]);
      assert.deepEqual(after.map(({ id, content, metadata, timestamp }) => ({ id, content, metadata, timestamp })), before,
        'id/content/metadata/timestamp are retained exactly');
      assert.deepEqual(pnoop.triggerNames(db), S.RECALL_HINT_TRIGGERS, 'exactly the original three triggers remain');
      pnoop.assertFtsIndexMatchesContent(db);
      assert.deepEqual(pnoop.matchIds(db, 'deploy'), ['m-hint'], 'FTS MATCH returns the extracted hint');
      assert.deepEqual(pnoop.matchIds(db, 'body'), [], 'unhinted rows are not searchable');
    } finally {
      db.close();
    }
  });

  S.it('replaying migration 43 on an enrolled brain changes nothing', () => {
    const db = pnoop.legacyMemoriesDb();
    try {
      pnoop.runBaselineCreateTables(db);
      S.mod.MIGRATIONS[43](db);
      const enrolled = pnoop.recallHintRow(db);
      assert.deepEqual(pnoop.matchIds(db, 'deploy'), ['m-hint']);

      S.mod.MIGRATIONS[43](db);
      S.mod.MIGRATIONS[43](db);

      assert.deepEqual(pnoop.recallHintRow(db), enrolled, 'replay leaves trigger_hint values untouched');
      assert.deepEqual(pnoop.memoryColumns(db).filter((name) => name === 'trigger_hint'), ['trigger_hint'], 'no duplicate column');
      assert.deepEqual(pnoop.triggerNames(db), S.RECALL_HINT_TRIGGERS, 'no duplicate triggers (the dropped one is recreated)');
      pnoop.assertFtsIndexMatchesContent(db);
      assert.deepEqual(pnoop.matchIds(db, 'deploy'), ['m-hint'], 'MATCH results survive replay');
    } finally {
      db.close();
    }
  });

  S.it('a stale/empty pre-existing index is rebuilt from the content table, not trusted', () => {
    const db = pnoop.legacyMemoriesDb();
    try {
      pnoop.runBaselineCreateTables(db);
      // Rows 1..5 exist in the content table; the index claims a hit for rowid 1
      // and a phantom rowid 99 that no memory owns -- exactly the stale shape an
      // index enrolled before the column existed can carry.
      db.prepare("INSERT INTO memories_recall_hints_fts(rowid, trigger_hint) VALUES (1, 'stale-value'), (99, 'phantom')").run();
      assert.deepEqual(pnoop.matchIds(db, 'stale'), ['m-hint'], 'the fixture really does carry a stale entry');

      S.mod.MIGRATIONS[43](db);

      pnoop.assertFtsIndexMatchesContent(db);
      assert.deepEqual(pnoop.matchIds(db, 'stale'), [], 'the rebuild drops the stale entry');
      assert.deepEqual(pnoop.matchIds(db, 'deploy'), ['m-hint'], 'the rebuild enrolls the real value');
    } finally {
      db.close();
    }
  });

  S.it('a failure inside the runner transaction rolls back the drop, the column and the backfill', () => {
    const db = pnoop.legacyMemoriesDb();
    try {
      pnoop.runBaselineCreateTables(db);
      // The runner wraps step + version bump in one transaction; this is
      // that transaction, with a failure injected after the step body.
      const rollback = db.transaction(() => {
        S.mod.MIGRATIONS[43](db);
        throw new Error('injected post-step failure');
      });

      assert.throws(() => rollback(), /injected post-step failure/);

      assert.deepEqual(pnoop.triggerNames(db), S.RECALL_HINT_TRIGGERS,
        'the dropped UPDATE trigger is restored by the rollback');
      assert.ok(!pnoop.memoryColumns(db).includes('trigger_hint'),
        'the added column is rolled back with the failing transaction');
      assert.deepEqual(pnoop.memoryIdentityRow(db).map((row) => row.content),
        ['bad json body', 'empty hint body', 'deploy runbook body', 'null metadata body', 'plain body']);
    } finally {
      db.close();
    }
  });

  S.it('a genuine SQL fault propagates instead of being swallowed', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY)');
      assert.throws(() => S.mod.MIGRATIONS[43](db), /no such table: memories/);
    } finally {
      db.close();
    }
  });

  S.it('backfills a legacy brain that never ran the baseline FTS DDL (direct v43)', () => {
    const db = pnoop.legacyMemoriesDb();
    try {
      const result = S.mod.MIGRATIONS[43](db);
      assert.equal(result, undefined);
      assert.deepEqual(pnoop.triggerNames(db), S.RECALL_HINT_TRIGGERS);
      pnoop.assertFtsIndexMatchesContent(db);
      assert.deepEqual(pnoop.matchIds(db, 'deploy'), ['m-hint']);
    } finally {
      db.close();
    }
  });
});

// Migration 109 widens `connections.kind` with the fifth kind, `github`. SQLite cannot
// ALTER a CHECK, so an existing four-kind table is REBUILT — rename the old table away, create
// the new one under its FINAL name, copy every row, drop the old one. What is pinned here is the
// step's registration, its shared-DDL identity with the boot `ensures` entry, and the
// whitespace-normalized text the fresh path produces; row-level byte-for-byte preservation and
// the index/trigger carry-over are exercised in tests-integration/connections.test.js.
S.describe('brain/migrations.js migration 109 (connections.kind admits github)', () => {
  const { ensureGithubConnectionSchema, GITHUB_CONNECTIONS_DDL } = require('../../../brain/github-connection-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connections'").get()?.sql || '';
  const normalized = (sql) => String(sql).replace(/\s+/g, ' ').trim();
  // SQLite stores a CREATE TABLE statement WITHOUT its `IF NOT EXISTS` clause (and quotes the
  // name of a RENAMED table), so the module's source literal is not literally what
  // sqlite_master holds. Deriving the stored text from a scratch database keeps this honest.
  function storedDdl() {
    const scratch = new Database(':memory:');
    try {
      scratch.exec(GITHUB_CONNECTIONS_DDL);
      return tableSql(scratch);
    } finally { scratch.close(); }
  }
  const LEGACY_DDL = `CREATE TABLE IF NOT EXISTS connections (
      kind TEXT PRIMARY KEY CHECK (kind IN ('slack','gmail','calendar','mcp_gateway')),
      state TEXT NOT NULL CHECK (state IN ('ok','degraded','reconnect_required','disabled','unknown')),
      last_ok_at_ms INTEGER, last_error TEXT, last_error_at_ms INTEGER,
      detail_json TEXT NOT NULL DEFAULT '{}', updated_at_ms INTEGER NOT NULL
    )`;

  S.it('is registered in the ladder, is invariant-backed, and shares the boot entry', () => {
    assert.equal(typeof S.mod.MIGRATIONS[109], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.strictEqual(S.mod.MIGRATIONS[109], ensureGithubConnectionSchema);
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 109
      && row.table === 'connections' && row.column === 'kind'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 109
      && row.table === 'connections' && row.column === 'state'));

    const ensures = brainSchemaEnsures({
      conversationProjectionV2: { ensureConversationProjectionV2() {} },
      ensureModelFactsSeeded() {},
      ensureUsageSchema() {},
    });
    const entry = ensures.find((candidate) => candidate.label === 'github-connection-schema');
    assert.ok(entry, 'the ensures list must carry the github-connection-schema entry');
    // A brand-new database runs `baseline + stamp` and never replays a migration body, so this
    // list is the one vehicle the fresh path and the upgrade path share.
    const executed = [];
    entry.run({ exec: (sql) => executed.push(sql), prepare: () => ({ get: () => null }) });
    assert.equal(executed.length, 1, 'a missing table is created under its final name');
  });

  S.it('rebuilds a four-kind table into the fresh path DDL text, accepts github, and is idempotent', () => {
    const legacy = new Database(':memory:');
    const fresh = new Database(':memory:');
    try {
      legacy.exec(LEGACY_DDL);
      assert.equal(ensureGithubConnectionSchema(legacy), 1, 'a four-kind table is rebuilt');
      assert.equal(normalized(tableSql(legacy)), normalized(storedDdl()));
      const before = tableSql(legacy);
      assert.equal(ensureGithubConnectionSchema(legacy), 0, 'the widened CHECK is a no-op');
      assert.equal(tableSql(legacy), before, 'a rerun changes no DDL text');
      legacy.prepare('INSERT INTO connections (kind, state, updated_at_ms) VALUES (?, ?, 1)').run('github', 'ok');

      // The fresh path (brain/schema.js#ensureConnectionTables, executed by createTables()) must
      // land on the same text the rebuild produces; createTables is exercised for real in
      // tests-integration/migration-baseline-parity.test.js.
      fresh.exec(GITHUB_CONNECTIONS_DDL);
      assert.equal(normalized(tableSql(fresh)), normalized(tableSql(legacy)));
    } finally {
      legacy.close();
      fresh.close();
    }
  });
});

// Migration 110 is
// the projection's two honest-unknown provenance columns plus the NON-UNIQUE assertion-fingerprint
// index. It was RENUMBERED 109 -> 110 in the integration merge: main had already landed migration
// 109 for the GitHub `connections.kind` rebuild above, and the two features COMPOSE in one ladder
// instead of one displacing the other. This block pins that both owning modules keep their own
// step and their own invariant rows, and that the boot `ensures` list carries both entries in the
// load-bearing order (the memory ALTERs need the projection table the entry above creates).
S.describe('brain/migrations.js migration 110 (agent-memory integrity)', () => {
  const { ensureAgentMemoryIntegritySchema } = require('../../../brain/agent-memory-integrity-schema');
  const { ensureGithubConnectionSchema } = require('../../../brain/github-connection-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  S.it('is the ladder tail beside github 109, is invariant-backed, and shares the boot entry', () => {
    assert.equal(typeof S.mod.MIGRATIONS[110], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.strictEqual(S.mod.MIGRATIONS[110], ensureAgentMemoryIntegritySchema);
    // The composition must not have displaced github's step: both owning modules are present.
    assert.equal(typeof S.mod.MIGRATIONS[109], 'function');
    assert.strictEqual(S.mod.MIGRATIONS[109], ensureGithubConnectionSchema);
    assert.notStrictEqual(S.mod.MIGRATIONS[109], S.mod.MIGRATIONS[110]);
    for (const column of ['provenance', 'authority_json']) {
      assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 110
        && row.table === 'conversation_projection_v2' && row.column === column),
      `migration 110 must own the conversation_projection_v2.${column} invariant`);
    }
    // Github's 109 invariant pair survives the same composition (external migration-invariants
    // spreads both families).
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 109
      && row.table === 'connections' && row.column === 'kind'));
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 109
      && row.table === 'connections' && row.column === 'state'));

    const ensures = brainSchemaEnsures({
      conversationProjectionV2: { ensureConversationProjectionV2() {} },
      ensureModelFactsSeeded() {},
      ensureUsageSchema() {},
    });
    const labels = ensures.map((candidate) => candidate.label);
    const entry = ensures.find((candidate) => candidate.label === 'agent-memory-integrity-schema');
    assert.ok(entry, 'the ensures list must carry the agent-memory-integrity-schema entry');
    assert.ok(labels.includes('github-connection-schema'),
      'the github-connection-schema entry must survive beside the memory entry');
    assert.ok(labels.indexOf('agent-memory-integrity-schema') > labels.indexOf('conversation-projection-v2'),
      'the memory integrity ensure must stay AFTER conversation-projection-v2, whose table its ALTERs target');

    // Additive-only: on a database with no projection/knowledge tables the entry writes nothing.
    const executed = [];
    entry.run({
      exec: (sql) => executed.push(sql),
      prepare: () => ({ all: () => [], get: () => null, run: () => {} }),
    });
    assert.deepEqual(executed, [], 'a database without the target tables is left alone, not guessed at');
  });
});

// Migration 108
// adds `mcp_tool_outcomes` — the semantic outcome bucket that sits beside migration 89's
// legacy `mcp_tool_usage` totals, so "the RPC succeeded" and "the domain answered usefully"
// are two independent numbers. The ladder step and the boot `ensures` entry share ONE DDL
// function (brain/mcp-usage-schema.js), so what is pinned here is that shared identity, the
// primary-key shape every reader groups on, and rerun idempotence.
S.describe('brain/migrations.js migration 108 (mcp tool outcomes)', () => {
  const { ensureMcpToolOutcomesSchema } = require('../../../brain/mcp-usage-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mcp_tool_outcomes'").get()?.sql || '';
  const columns = (db) => db.prepare('PRAGMA table_info(mcp_tool_outcomes)').all().map((row) => row.name);

  // Historical migrations 108 and 109 are BELOW the current ladder tail now — this pins that the step is
  // still registered and invariant-backed, not that it is the head.
  S.it('is registered in the ladder and is invariant-backed on the table itself', () => {
    assert.equal(typeof S.mod.MIGRATIONS[108], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 108
      && row.table === 'mcp_tool_outcomes' && row.column === 'day'));
    // The invariant names a COLUMN, never an index: SQLite cannot SELECT from an index
    // name, so an index invariant would re-run migration 108 on every boot.
    assert.equal(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 108 && row.column === 'id'), false);
  });

  S.it('the ladder step IS the shared DDL function the boot ensures path calls', () => {
    assert.strictEqual(S.mod.MIGRATIONS[108], ensureMcpToolOutcomesSchema);
  });

  S.it('creates the record on an upgraded database with its PK and defaults, and reruns harmlessly', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[108](db);
      assert.match(tableSql(db), /PRIMARY KEY \(day, tool, client, surface, outcome, reason\)/);
      assert.match(tableSql(db), /reason TEXT NOT NULL DEFAULT ''/);
      assert.match(tableSql(db), /calls INTEGER NOT NULL DEFAULT 0/);
      assert.match(tableSql(db), /total_ms INTEGER NOT NULL DEFAULT 0/);
      const before = tableSql(db);
      S.mod.MIGRATIONS[108](db);
      S.mod.MIGRATIONS[108](db);
      assert.equal(tableSql(db), before, 'a rerun changes no DDL text');
      assert.deepEqual(columns(db), ['day', 'tool', 'client', 'surface', 'outcome', 'reason', 'calls', 'total_ms']);

      const insert = db.prepare('INSERT INTO mcp_tool_outcomes (day,tool,client,surface,outcome) VALUES (?,?,?,?,?)');
      insert.run('2026-11-08', 'search_memories', 'claude', 'explicit', 'ok');
      assert.throws(() => insert.run('2026-11-08', 'search_memories', 'claude', 'explicit', 'ok'),
        /UNIQUE constraint failed/, 'one row per (day,tool,client,surface,outcome,reason)');
      insert.run('2026-11-08', 'search_memories', 'claude', 'explicit', 'degraded');
      assert.deepEqual(db.prepare("SELECT reason, calls, total_ms FROM mcp_tool_outcomes WHERE outcome = 'ok'").get(),
        { reason: '', calls: 0, total_ms: 0 });
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_tool_outcomes').get().n, 2);
    } finally {
      db.close();
    }
  });

  S.it('the boot ensures list carries the fresh-install entry and runs that same DDL function', () => {
    // A brand-new database runs `baseline + stamp` and never replays a migration body, so
    // brain/schema-ensures.js is the one vehicle the fresh path and the upgrade path share.
    const ensures = brainSchemaEnsures({
      conversationProjectionV2: { ensureConversationProjectionV2() {} },
      ensureModelFactsSeeded() {},
      ensureUsageSchema() {},
    });
    const entry = ensures.find((candidate) => candidate.label === 'mcp-tool-outcomes-schema');
    assert.ok(entry, 'the ensures list must carry the mcp_tool_outcomes entry');
    const executed = [];
    entry.run({ exec: (sql) => executed.push(sql) });
    assert.match(executed.join('\n'), /CREATE TABLE IF NOT EXISTS mcp_tool_outcomes/);

    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      ensureMcpToolOutcomesSchema(fresh);
      S.mod.MIGRATIONS[108](upgraded);
      assert.equal(tableSql(fresh), tableSql(upgraded),
        'the fresh and upgraded paths must produce one identical shape');
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});

// Migration
// 111 adds `memory_read_member_outcomes` — the durable per-member memory-read ledger, so a
// fan-out member's refusal (members were refused with `internal_caller_proof_required`)
// leaves a row instead of only process memory. Same shape as the 108 block above: the ladder step
// and the boot `ensures` entry share ONE DDL function (brain/mcp-usage-schema.js), so what is
// pinned here is that shared identity, the primary-key shape the writer's ON CONFLICT targets, the
// SCHEMA_INVARIANTS row, and rerun idempotence on a brain at 110.
S.describe('brain/migrations.js migration 111 (memory read member outcomes)', () => {
  const { ensureMemoryReadMemberOutcomesSchema } = require('../../../brain/mcp-usage-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_read_member_outcomes'").get()?.sql || '';
  const columns = (db) => db.prepare('PRAGMA table_info(memory_read_member_outcomes)').all().map((row) => row.name);

  S.it('is registered below the ladder tail, invariant-backed, and shares the ensures DDL function', () => {
    assert.equal(typeof S.mod.MIGRATIONS[111], 'function');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 111
      && row.table === 'memory_read_member_outcomes' && row.column === 'day'));
    // The invariant names a COLUMN, never an index: SQLite cannot SELECT from an index name, so an
    // index invariant would re-run migration 111 on every boot.
    assert.equal(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 111 && row.column === 'id'), false);
    assert.strictEqual(S.mod.MIGRATIONS[111], ensureMemoryReadMemberOutcomesSchema);
  });

  S.it('applies on a brain at 110 with its PK and defaults, and reruns harmlessly', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[111](db);
      assert.match(tableSql(db), /PRIMARY KEY \(day, operation, member, role, outcome, code\)/);
      assert.match(tableSql(db), /code TEXT NOT NULL DEFAULT ''/);
      assert.match(tableSql(db), /calls INTEGER NOT NULL DEFAULT 0/);
      assert.match(tableSql(db), /total_ms INTEGER NOT NULL DEFAULT 0/);
      const before = tableSql(db);
      S.mod.MIGRATIONS[111](db);
      S.mod.MIGRATIONS[111](db);
      assert.equal(tableSql(db), before, 'a rerun changes no DDL text');
      assert.deepEqual(columns(db),
        ['day', 'operation', 'member', 'role', 'outcome', 'code', 'calls', 'total_ms']);

      const insert = db.prepare('INSERT INTO memory_read_member_outcomes (day,operation,member,role,outcome,code) VALUES (?,?,?,?,?,?)');
      insert.run('2026-01-15', 'memory.search', 'peer-a', 'peer', 'ok', '');
      assert.throws(() => insert.run('2026-01-15', 'memory.search', 'peer-a', 'peer', 'ok', ''),
        /UNIQUE constraint failed/, 'one row per (day,operation,member,role,outcome,code)');
      // The same member with a DIFFERENT code is its own row — that is what makes the ledger able to
      // report "peer-a succeeded AND peer-a was refused" in one day.
      insert.run('2026-01-15', 'memory.search', 'peer-a', 'peer', 'refused', 'member_unavailable');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_read_member_outcomes').get().n, 2);
      assert.deepEqual(db.prepare('SELECT calls, total_ms FROM memory_read_member_outcomes WHERE code = ?').get(''),
        { calls: 0, total_ms: 0 });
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
    const entry = ensures.find((candidate) => candidate.label === 'memory-read-member-outcomes-schema');
    assert.ok(entry, 'the ensures list must carry the memory_read_member_outcomes entry');
    const executed = [];
    entry.run({ exec: (sql) => executed.push(sql) });
    assert.match(executed.join('\n'), /CREATE TABLE IF NOT EXISTS memory_read_member_outcomes/);

    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      ensureMemoryReadMemberOutcomesSchema(fresh);
      S.mod.MIGRATIONS[111](upgraded);
      assert.equal(tableSql(fresh), tableSql(upgraded),
        'the fresh and upgraded paths must produce one identical shape');
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});

// Migration
// 116 adds `memory_note_exposure` — one additive counter per (day, surface, note_id, proof), so the
// report can say which notes recall actually returned and how often a note repeated inside one
// session. Same shape as the 108 and 111 blocks above: the ladder step and the boot `ensures` entry
// share ONE DDL function (brain/mcp-usage-schema.js), so what is pinned here is that shared identity,
// the primary-key shape the writer's ON CONFLICT targets, WITHOUT ROWID, the SCHEMA_INVARIANTS row,
// and rerun idempotence on a brain at 115. (This migration originally claimed 114; an earlier change had
// already registered model-defaults-choice there, and 115 is the memory-judgments ledger.)
S.describe('brain/migrations.js migration 116 (memory note exposure)', () => {
  const { ensureMemoryNoteExposureSchema } = require('../../../brain/mcp-usage-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_note_exposure'").get()?.sql || '';
  const columns = (db) => db.prepare('PRAGMA table_info(memory_note_exposure)').all().map((row) => row.name);

  S.it('is registered as the ladder tail, invariant-backed, and shares the ensures DDL function', () => {
    assert.equal(typeof S.mod.MIGRATIONS[116], 'function');
    assert.equal(Math.max(...Object.keys(S.mod.MIGRATIONS).map(Number)), 123, 'the ladder tail is 123 (measured rung widens delegate_route_decisions.source)');
    assert.equal(S.mod.SCHEMA_VERSION, S.releaseSchemaContract().targets.memda);
    assert.equal(S.mod.SCHEMA_VERSION, 123);
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 116
      && row.table === 'memory_note_exposure' && row.column === 'day'));
    // The invariant names a COLUMN, never an index: SQLite cannot SELECT from an index name, so an
    // index invariant would re-run migration 116 on every boot.
    assert.equal(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 116 && row.column === 'returned'), false);
    assert.strictEqual(S.mod.MIGRATIONS[116], ensureMemoryNoteExposureSchema);
  });

  S.it('applies on a brain at 115 with its PK, WITHOUT ROWID and rerun idempotence', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[116](db);
      assert.match(tableSql(db), /PRIMARY KEY \(day, surface, note_id, proof\)/);
      assert.match(tableSql(db), /WITHOUT ROWID/);
      assert.match(tableSql(db), /returned INTEGER NOT NULL DEFAULT 0/);
      assert.match(tableSql(db), /repeat_returned INTEGER NOT NULL DEFAULT 0/);
      assert.match(tableSql(db), /last_returned_at TEXT NOT NULL/);
      assert.deepEqual(columns(db),
        ['day', 'surface', 'note_id', 'proof', 'returned', 'repeat_returned', 'last_returned_at']);

      const before = tableSql(db);
      S.mod.MIGRATIONS[116](db);
      S.mod.MIGRATIONS[116](db);
      assert.equal(tableSql(db), before, 'a rerun changes no DDL text');

      const insert = db.prepare('INSERT INTO memory_note_exposure (day,surface,note_id,proof,last_returned_at) VALUES (?,?,?,?,?)');
      insert.run('2026-11-18', 'explicit', 'note-a', 'file', '2026-11-18T00:00:00.000Z');
      assert.throws(() => insert.run('2026-11-18', 'explicit', 'note-a', 'file', '2026-11-18T00:00:01.000Z'),
        /UNIQUE constraint failed/, 'one row per (day,surface,note_id,proof)');
      // The same note under a DIFFERENT proof is its own row — that is what makes the report able to
      // split a day's returns by how the note was admitted.
      insert.run('2026-11-18', 'explicit', 'note-a', 'stamp', '2026-11-18T00:00:02.000Z');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_note_exposure').get().n, 2);
      assert.deepEqual(db.prepare('SELECT returned, repeat_returned FROM memory_note_exposure WHERE proof = ?').get('file'),
        { returned: 0, repeat_returned: 0 });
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
    const entry = ensures.find((candidate) => candidate.label === 'memory-note-exposure-schema');
    assert.ok(entry, 'the ensures list must carry the memory_note_exposure entry');
    const executed = [];
    entry.run({ exec: (sql) => executed.push(sql) });
    assert.match(executed.join('\n'), /CREATE TABLE IF NOT EXISTS memory_note_exposure/);

    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      ensureMemoryNoteExposureSchema(fresh);
      S.mod.MIGRATIONS[116](upgraded);
      assert.equal(tableSql(fresh), tableSql(upgraded),
        'the fresh and upgraded paths must produce one identical shape');
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});

// Migration 115
// adds the memory judge's verdict ledger, `memory_judgments`. Same shape as the 108/111/116 blocks
// above: the ladder step and the boot `ensures` entry share ONE DDL function
// (brain/mcp-usage-schema.js `ensureMemoryJudgmentsSchema`), so what is pinned here is that shared
// identity, the (receipt_id, note_id, judge) primary key the writer's INSERT OR REPLACE targets,
// WITHOUT ROWID, the SCHEMA_INVARIANTS row, and rerun idempotence on a fresh brain. (The DDL is
// independent of any earlier rung, so the fixture starts from an empty database rather than
// replaying migration 114, which is model-defaults-choice and needs a model_defaults table.)
S.describe('brain/migrations.js migration 115 (memory judgments)', () => {
  const { ensureMemoryJudgmentsSchema } = require('../../../brain/mcp-usage-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_judgments'").get()?.sql || '';
  const columns = (db) => db.prepare('PRAGMA table_info(memory_judgments)').all().map((row) => row.name);

  S.it('is invariant-backed and shares the ensures DDL function', () => {
    assert.equal(typeof S.mod.MIGRATIONS[115], 'function');
    assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 115
      && row.table === 'memory_judgments' && row.column === 'receipt_id'));
    assert.strictEqual(S.mod.MIGRATIONS[115], ensureMemoryJudgmentsSchema);
  });

  S.it('applies on a fresh brain with its PK, WITHOUT ROWID and rerun idempotence', () => {
    const db = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[115](db);
      assert.match(tableSql(db), /PRIMARY KEY \(receipt_id, note_id, judge\)/);
      assert.match(tableSql(db), /WITHOUT ROWID/);
      assert.match(tableSql(db), /judge\s+TEXT NOT NULL CHECK \(judge IN \('model','owner'\)\)/);
      assert.match(tableSql(db), /injected_at_ms\s+INTEGER NOT NULL/);
      assert.deepEqual(columns(db), [
        'receipt_id', 'note_id', 'judge', 'relevance', 'usage', 'needed', 'owner_correction',
        'arm', 'rank', 'score', 'job_kind', 'judge_model', 'rubric_version', 'session_id',
        'prompt_id', 'injected_at_ms', 'judged_at',
      ]);

      const before = tableSql(db);
      S.mod.MIGRATIONS[115](db);
      S.mod.MIGRATIONS[115](db);
      assert.equal(tableSql(db), before, 'a rerun changes no DDL text');

      // The writer's statement (loops/brain-custom-writes.js `recordMemoryJudgments`) is INSERT OR
      // REPLACE, so a second row for the same (receipt, note, judge) REPLACES instead of raising —
      // that is what makes the primary key below the right conflict target.
      const insert = db.prepare(`INSERT OR REPLACE INTO memory_judgments
        (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
         job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      insert.run('r1', 'n1', 'model', 'relevant', 'used', null, null, 'inject', 1, 1, 'recall', 'm', 1, 's', 'p', 1, '2026-11-19T00:00:00Z');
      insert.run('r1', 'n1', 'model', 'partial', 'ignored', null, null, 'inject', 1, 1, 'recall', 'm', 1, 's', 'p', 1, '2026-11-19T00:01:00Z');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_judgments').get().n, 1);
      assert.equal(db.prepare("SELECT relevance FROM memory_judgments WHERE receipt_id = 'r1'").get().relevance, 'partial',
        'the second write replaced the first row');
      // A DIFFERENT judge for the same shown note is its own row — that is what makes the owner
      // agreement pairing possible.
      insert.run('r1', 'n1', 'owner', 'relevant', null, null, null, 'inject', 1, 1, 'recall', 'm', 1, 's', 'p', 1, '2026-11-19T00:02:00Z');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_judgments').get().n, 2);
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
    const entry = ensures.find((candidate) => candidate.label === 'memory-judgments-schema');
    assert.ok(entry, 'the ensures list must carry the memory_judgments entry');
    const executed = [];
    entry.run({ exec: (sql) => executed.push(sql) });
    assert.match(executed.join('\n'), /CREATE TABLE IF NOT EXISTS memory_judgments/);

    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      ensureMemoryJudgmentsSchema(fresh);
      S.mod.MIGRATIONS[115](upgraded);
      assert.equal(tableSql(fresh), tableSql(upgraded),
        'the fresh and upgraded paths must produce one identical shape');
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});

// Migration 120 carries
// the three recall indexes, sharing ONE DDL function with the boot `ensures` list
// (brain/knowledge-recall-index-schema.js) so the fresh and the upgrade path cannot drift. Same shape
// as the 113/116 blocks above; index-only, so there is deliberately no SCHEMA_INVARIANTS row.
S.describe('brain/migrations.js migration 120 (knowledge recall indexes)', () => {
  const { ensureKnowledgeRecallIndexes } = require('../../../brain/knowledge-recall-index-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const indexNames = (db) => db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'ix_knowledge_%' ORDER BY name",
  ).all().map((row) => row.name);

  S.it('is registered as the ladder tail, index-only, and shares the ensures DDL function', () => {
    assert.equal(typeof S.mod.MIGRATIONS[120], 'function');
    assert.strictEqual(S.mod.MIGRATIONS[120], ensureKnowledgeRecallIndexes);
    assert.equal(Math.max(...Object.keys(S.mod.MIGRATIONS).map(Number)), 123, 'the ladder tail is 123 (measured rung widens delegate_route_decisions.source)');
    // The invariant names a COLUMN, never an index: SQLite cannot SELECT from an index name, so an
    // index invariant could never verify and would re-run migration 120 on every boot.
    assert.equal(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 120), false);
  });

  S.it('the boot ensures list carries the fresh-install entry and runs that same DDL function', () => {
    const ensures = brainSchemaEnsures({
      conversationProjectionV2: { ensureConversationProjectionV2() {} },
      ensureModelFactsSeeded() {},
      ensureUsageSchema() {},
    });
    const entry = ensures.find((candidate) => candidate.label === 'knowledge-recall-index-schema');
    assert.ok(entry, 'the ensures list must carry the knowledge-recall-index-schema entry');
    const executed = [];
    entry.run({
      exec: (sql) => executed.push(sql),
      prepare: () => ({ all: () => [{ name: 'metadata_json' }] }),
    });
    assert.match(executed.join('\n'), /CREATE INDEX IF NOT EXISTS ix_knowledge_agent_scope/);

    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      fresh.exec('CREATE TABLE knowledge (id TEXT PRIMARY KEY, extraction_method TEXT, metadata_json TEXT)');
      upgraded.exec('CREATE TABLE knowledge (id TEXT PRIMARY KEY, extraction_method TEXT, metadata_json TEXT)');
      entry.run(fresh);
      S.mod.MIGRATIONS[120](upgraded);
      assert.deepEqual(indexNames(fresh), indexNames(upgraded),
        'the fresh and upgraded paths must produce one identical index set');
      assert.deepEqual(indexNames(fresh), [
        'ix_knowledge_agent_scope', 'ix_knowledge_mf_source_id', 'ix_knowledge_type',
      ]);
      // Every index reads metadata_json: a knowledge table that lost the column (the v54 desync) is
      // skipped, not a boot-crashing "no such column" — the v54 invariant owns that report.
      const desynced = new Database(':memory:');
      try {
        desynced.exec('CREATE TABLE knowledge (id TEXT PRIMARY KEY, extraction_method TEXT)');
        assert.doesNotThrow(() => entry.run(desynced));
        assert.deepEqual(indexNames(desynced), []);
      } finally {
        desynced.close();
      }
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});

// Migration 121 adds the nullable
// turn-level need columns to memory_judgments. Same shape as 115/116: one DDL function shared by the ladder
// step and the boot ensures entry, one invariant row per column, PRAGMA-guarded rerun idempotence.
S.describe('brain/migrations.js migration 121 (memory judgments turn columns)', () => {
  const { ensureMemoryJudgmentsTurnColumns } = require('../../../brain/mcp-usage-schema');
  const { brainSchemaEnsures } = require('../../../brain/schema-ensures');

  const columns = (db) => db.prepare('PRAGMA table_info(memory_judgments)').all().map((row) => row.name);

  S.it('is registered as the ladder tail, invariant-backed, and shares the ensures DDL function', () => {
    assert.equal(typeof S.mod.MIGRATIONS[121], 'function');
    assert.strictEqual(S.mod.MIGRATIONS[121], ensureMemoryJudgmentsTurnColumns);
    assert.equal(Math.max(...Object.keys(S.mod.MIGRATIONS).map(Number)), 123, 'the ladder tail is 123 (measured rung widens delegate_route_decisions.source)');
    assert.equal(S.mod.SCHEMA_VERSION, 123);
    for (const column of ['needed_first', 'pool_source']) {
      assert.ok(S.mod.SCHEMA_INVARIANTS.some((row) => row.migration === 121
        && row.table === 'memory_judgments' && row.column === column),
      `migration 121's ${column} invariant must be composed in`);
    }
  });

  S.it('adds both columns on a brain at 120 with their CHECKs and rerun idempotence', () => {
    const db = new Database(':memory:');
    try {
      // A brain at 120: migration 115's own DDL already created the ledger, without the turn columns.
      S.mod.MIGRATIONS[115](db);
      assert.deepEqual(columns(db).filter((c) => c === 'needed_first' || c === 'pool_source'), []);

      S.mod.MIGRATIONS[121](db);
      assert.ok(columns(db).includes('needed_first'));
      assert.ok(columns(db).includes('pool_source'));

      // The column-level CHECK rides the ADD COLUMN: an out-of-set value is refused, NULL stays legal
      // (the row below leaves both NULL), and a NULL-written row is what every pre-121 caller produces.
      const insert = db.prepare(`INSERT INTO memory_judgments
        (receipt_id, note_id, judge, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at, needed_first, pool_source)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      insert.run('r1', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-27T00:00:00Z', null, null);
      insert.run('r2', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-27T00:00:00Z', 'yes', 'in_context');
      assert.throws(() => insert.run('r3', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-27T00:00:00Z', 'maybe', 'in_context'),
        /CHECK constraint failed/);
      assert.throws(() => insert.run('r4', '', 'model', 'inject', 3, 's', 'p', 1, '2026-11-27T00:00:00Z', 'yes', 'sometime'),
        /CHECK constraint failed/);
      assert.deepEqual(db.prepare('SELECT needed_first, pool_source FROM memory_judgments WHERE receipt_id = ?').get('r1'),
        { needed_first: null, pool_source: null });

      const before = JSON.stringify(db.prepare('PRAGMA table_info(memory_judgments)').all());
      S.mod.MIGRATIONS[121](db);
      S.mod.MIGRATIONS[121](db);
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
    const entry = ensures.find((candidate) => candidate.label === 'memory-judgments-turn-columns');
    assert.ok(entry, 'the ensures list must carry the memory-judgments-turn-columns entry');
    // It ALTERs behind a prepared PRAGMA probe, so it needs a real handle (not a bare exec stub):
    // run it on a table migration 115 created and assert both columns land with one identical shape.
    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      S.mod.MIGRATIONS[115](fresh);
      S.mod.MIGRATIONS[115](upgraded);
      entry.run(fresh);
      S.mod.MIGRATIONS[121](upgraded);
      assert.deepEqual(columns(fresh), columns(upgraded),
        'the fresh and upgraded paths must produce one identical column set');
      assert.ok(columns(fresh).includes('needed_first'));
      assert.ok(columns(fresh).includes('pool_source'));
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});

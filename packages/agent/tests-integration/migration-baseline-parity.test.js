'use strict';

// Proves brain.js's baseline (createTables())
// alone reproduces the exact schema that the old fresh-install path — createTables()
// followed by a full replay of every migration body (1..SCHEMA_VERSION) — used to
// produce. This is what makes it safe for a fresh initDb() to run baseline()+stamp
// (zero migration bodies) instead of the old 56-migration replay.
//
// A = createTables()+stamp via the shared runner ({isFresh:true}, through the real
//     brain.initDb() on an empty temp dir — the NEW fresh-install path).
// B = createTables()+full migration replay from version 0, via the test-only seam
//     brain.__testing.__applyMigrationsForTest() against a raw handle (mirrors every pre-consolidation
//     initDb() call for a from-0 database — the OLD fresh-install path).
//
// Never touches ~/.memda/data or ports 3456/3457 — every DB here is a fresh temp-dir
// file, and MEMDA_DATA_DIR is overridden so the runner's pre-migration backup
// (VACUUM INTO) never lands in the user's real data dir either.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
// The canonical ladder top, read from packages/shared/release-schema.json through its adapter, so a later
// bump does not have to touch this file (the boot target below is the CURRENT released tail).
const { releaseSchemaContract } = require('@memda/shared/release-contract');

let brain;
let dataDirForBackups;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  dataDirForBackups = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parity-datadir-'));
  process.env.MEMDA_DATA_DIR = dataDirForBackups;
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(dataDirForBackups, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function normalizedSchemaDump(d) {
  return d.prepare(`
    SELECT type, name, sql FROM sqlite_master
     WHERE sql IS NOT NULL
     ORDER BY type, name
  `).all().map((row) => ({ ...row, sql: String(row.sql).replace(/\s+/g, ' ').trim() }));
}

function buildBaselineDb() {
  const dir = tmpDir('memda-parity-baseline-');
  const dbPath = path.join(dir, 'brain.db');
  brain.initDb(dbPath); // empty temp dir -> isFresh:true -> baseline()+stamp, zero migration bodies
  const dump = normalizedSchemaDump(brain.getDb());
  brain.closeDb(true);
  fs.rmSync(dir, { recursive: true, force: true });
  return dump;
}

// The ladder's GENESIS precondition. Migration 1 ALTERs
// `tasks` (four addCol()s plus `idx_tasks_source`) — a table only the pre-consolidation
// createTables() ever created, and the frozen ladder bodies 1..96 cannot be edited
// to tolerate its absence. Side B models an UPGRADED brain: one whose genesis put
// `tasks` on disk and then walked 1..97. So the fixture restores exactly what the
// ladder's first step still reads. Migration 97 then DROPs it, which is why B's
// final dump carries no `tasks` and still equals A — and why this pairing stays
// load-bearing: delete migration 97 and the diff names table:tasks as onlyInB.
//
// Only `tasks` is needed: it is the one retired table any ladder body 1..96
// touches (verified by grepping `packages/agent/brain/migrations.js` for the table names --
// migration 30 used to build the surviving `task_events` too, but a later change removed that
// DDL from createTaskLedgerTables and retires the table in migration 99, so the
// replay side creates nothing the baseline does not). The DDL below is the
// the old `tasks` table as the live brain had it (same fixture text as
// tests-integration/jobs-migration.test.js, itself a read-only `.schema` dump):
// migration 1 addCol()s skill/skill_config/source/source_ref and creates
// idx_tasks_source, migration 89 (already `_hasTable`-guarded) UPDATEs status/skill,
// and migration 91's `SELECT * ... ORDER BY created_at, id` reads all of it.
const LEGACY_GENESIS_DDL = Object.freeze([`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
    status TEXT DEFAULT 'pending', priority TEXT DEFAULT 'normal', type TEXT DEFAULT 'once',
    schedule TEXT, due_at TEXT, started_at TEXT, completed_at TEXT, result TEXT, error TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    execution TEXT, script TEXT, next_run_at TEXT, last_run_at TEXT, run_count INTEGER DEFAULT 0,
    checkpoint TEXT, skill TEXT, skill_config TEXT, source TEXT DEFAULT 'system', source_ref TEXT
  )`]);

function buildReplayDb() {
  const dir = tmpDir('memda-parity-replay-');
  const dbPath = path.join(dir, 'brain.db');
  const raw = new Database(dbPath);
  raw.pragma('foreign_keys = ON');
  for (const sql of LEGACY_GENESIS_DDL) raw.exec(sql);
  brain.__testing.__applyMigrationsForTest(raw);
  const dump = normalizedSchemaDump(raw);
  raw.close();
  fs.rmSync(dir, { recursive: true, force: true });
  return dump;
}

function diffDumps(dumpA, dumpB) {
  const keyOf = (r) => `${r.type}:${r.name}`;
  const mapA = new Map(dumpA.map((r) => [keyOf(r), r.sql]));
  const mapB = new Map(dumpB.map((r) => [keyOf(r), r.sql]));
  const onlyInA = [...mapA.keys()].filter((k) => !mapB.has(k));
  const onlyInB = [...mapB.keys()].filter((k) => !mapA.has(k));
  const differing = [...mapA.keys()].filter((k) => mapB.has(k) && mapA.get(k) !== mapB.get(k))
    .map((k) => ({ key: k, a: mapA.get(k), b: mapB.get(k) }));
  return { onlyInA, onlyInB, differing };
}

test('baseline()+stamp (fresh install) == createTables()+full migration replay (schema parity)', () => {
  const dumpA = buildBaselineDb();
  const dumpB = buildReplayDb();
  const { onlyInA, onlyInB, differing } = diffDumps(dumpA, dumpB);

  if (onlyInA.length || onlyInB.length || differing.length) {
    const lines = [
      onlyInA.length ? `only in baseline (A): ${onlyInA.join(', ')}` : null,
      onlyInB.length ? `only in full replay (B): ${onlyInB.join(', ')}` : null,
      ...differing.map((d) => `differs for ${d.key}:\n  A: ${d.a}\n  B: ${d.b}`),
    ].filter(Boolean);
    assert.fail(
      `baseline (createTables()) and full migration replay produced different schemas — ` +
      `fix by adding the migration's effect to createTables(), never by weakening this test.\n` +
      lines.join('\n')
    );
  }

  assert.deepEqual(dumpA, dumpB);
});

// `connections` gained a fifth kind, `github`. The fresh path (createTables()) carries
// the widened CHECK, but a database that already walked migration 93 carries the OLD four-kind
// CHECK and needs migration 109's rebuild. This proves the two ends meet: the upgraded table's
// normalized sqlite_master text is the fresh baseline's, not merely "a table of the same shape".
//
// Same LEGACY_GENESIS_DDL trick as the replay side above: the fixture hands the ladder a database
// that is already what a pre-consolidation boot left on disk, then walks every remaining migration body
// (createTables() is an IF-NOT-EXISTS no-op for the table the fixture pre-created).
const LEGACY_FOUR_KIND_CONNECTIONS = `CREATE TABLE IF NOT EXISTS connections (
    kind TEXT PRIMARY KEY CHECK (kind IN ('slack','gmail','calendar','mcp_gateway')),
    state TEXT NOT NULL CHECK (state IN ('ok','degraded','reconnect_required','disabled','unknown')),
    last_ok_at_ms INTEGER,
    last_error TEXT,
    last_error_at_ms INTEGER,
    detail_json TEXT NOT NULL DEFAULT '{}',
    updated_at_ms INTEGER NOT NULL
  )`;

test('a four-kind connections table upgraded through the ladder equals the fresh baseline', () => {
  const dir = tmpDir('memda-parity-github-');
  const dbPath = path.join(dir, 'brain.db');
  const raw = new Database(dbPath);
  raw.pragma('foreign_keys = ON');
  let upgradedSql;
  let rows;
  try {
    raw.exec(LEGACY_FOUR_KIND_CONNECTIONS);
    raw.prepare('INSERT INTO connections (kind, state, last_ok_at_ms, detail_json, updated_at_ms) VALUES (?,?,?,?,?)')
      .run('slack', 'ok', 1000, '{"team_id":"T0FIXTURE","nested":{"a":[1,2]}}', 1000);
    raw.prepare('INSERT INTO connections (kind, state, last_error, last_error_at_ms, detail_json, updated_at_ms) VALUES (?,?,?,?,?,?)')
      .run('mcp_gateway', 'degraded', 'unreachable', 2000, '{"servers":2}', 2000);
    brain.__testing.__applyMigrationsForTest(raw);
    upgradedSql = normalizedSchemaDump(raw)
      .find((row) => row.type === 'table' && row.name === 'connections').sql;
    rows = raw.prepare('SELECT kind, state, detail_json FROM connections ORDER BY kind').all();
  } finally {
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const freshSql = buildBaselineDb().find((row) => row.type === 'table' && row.name === 'connections').sql;
  assert.equal(upgradedSql, freshSql, 'the rebuilt table text must be the fresh-install text');
  assert.match(upgradedSql, /'github'/);
  assert.deepEqual(rows, [
    { kind: 'mcp_gateway', state: 'degraded', detail_json: '{"servers":2}' },
    { kind: 'slack', state: 'ok', detail_json: '{"team_id":"T0FIXTURE","nested":{"a":[1,2]}}' },
  ], 'every pre-existing row survives the rebuild unchanged');
});

// Integration merge: main landed migration 109 for the GitHub
// `connections.kind` rebuild while the memory-integrity projection columns had to move to 110. A
// genuine pre-merge database can therefore be in EITHER v109 shape — or still at v108 — and every
// one of them must boot forward to 110 carrying BOTH features with every pre-existing row retained:
//   - github 109: five-kind `connections`, but neither the projection columns NOR the
//     `knowledge_agent_assertion` expression index yet;
//   - memory 109: the columns AND the index exist, but `connections` is still the four-kind record;
//   - v108: neither feature — this walks BOTH ladder steps (109 then 110) in one boot.
// The github half reaches a v109 database through the runner's `ensures` list
// (github-connection-schema), which runs on every apply; for v108 it is migration 109 itself. The
// memory half is migration 110 (plus its own ensure entry, on the fresh path).
const LEGACY_SHAPES = Object.freeze([
  { label: 'github-109', from: 109, fiveKindConnections: true, memoryColumns: false },
  { label: 'memory-109', from: 109, fiveKindConnections: false, memoryColumns: true },
  { label: 'pre-both-v108', from: 108, fiveKindConnections: false, memoryColumns: false },
]);

// Migration 110's assertion-fingerprint index lives on `knowledge`, which is a DIFFERENT
// table from the projection columns above. A fixture that only drops the two projection columns would
// leave the index behind and make "the upgrade created the index" pass without proving anything, so
// the memory-less shapes drop it too and the pre-boot precondition below pins its absence.
function indexOnKnowledge(db, name) {
  return db.prepare("PRAGMA index_list('knowledge')").all().find((row) => row.name === name);
}

function buildLegacyShape(shape) {
  const dir = tmpDir(`memda-parity-${shape.label}-`);
  // `cloneDb` hands back a copy of a template that already walked the whole ladder (built ONCE per
  // process and cached), so shaping a fixture costs a file copy instead of another full brain.initDb().
  // Required lazily: the helper loads brain.js at require time, which must happen AFTER test.before()
  // configured MEMDA_DATA_DIR. The forward upgrade under test still goes through the real
  // brain.initDb(dbPath) in the test body below.
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  cloneDb(dir, { brainModule: brain });
  brain.closeDb(true);
  const dbPath = path.join(dir, 'brain.db');
  const d = new Database(dbPath);
  try {
    d.prepare('INSERT INTO connections (kind, state, detail_json, updated_at_ms) VALUES (?,?,?,?)')
      .run('slack', 'ok', '{"team_id":"T0FIXTURE"}', 1000);
    d.prepare(`INSERT INTO conversation_projection_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provider, created_at_ms, position_key)
        VALUES ('k-legacy', 'session-1', 'turn-1', 'user_prompt', 'kept across the forward boot', ?, 'ctm', 1000, '0001')`)
      .run(Buffer.from('hash-legacy'));
    if (!shape.memoryColumns) {
      d.prepare('ALTER TABLE conversation_projection_v2 DROP COLUMN provenance').run();
      d.prepare('ALTER TABLE conversation_projection_v2 DROP COLUMN authority_json').run();
      // The index is the OTHER half of migration 110; a genuine pre-110 database carried neither, so
      // drop it as well or the post-boot existence assertion is vacuous for this shape.
      d.exec('DROP INDEX IF EXISTS knowledge_agent_assertion');
    }
    if (!shape.fiveKindConnections) {
      d.exec('ALTER TABLE connections RENAME TO connections_legacy');
      d.exec(LEGACY_FOUR_KIND_CONNECTIONS);
      d.exec(`INSERT INTO connections (kind, state, last_ok_at_ms, last_error, last_error_at_ms, detail_json, updated_at_ms)
              SELECT kind, state, last_ok_at_ms, last_error, last_error_at_ms, detail_json, updated_at_ms FROM connections_legacy`);
      d.exec('DROP TABLE connections_legacy');
    }
    // Precondition, asserted BEFORE the forward boot: the fixture is genuinely in the modelled legacy
    // shape, so the post-boot memory-half assertions cannot pass vacuously.
    assert.equal(!!indexOnKnowledge(d, 'knowledge_agent_assertion'), shape.memoryColumns,
      `${shape.label}: the assertion index must ${shape.memoryColumns ? 'exist' : 'be absent'} before the forward boot`);
    d.pragma(`user_version = ${shape.from}`);
  } finally {
    d.close();
  }
  return { dir, dbPath };
}

for (const shape of LEGACY_SHAPES) {
  test(`integration merge: a ${shape.label} database boots to 110 with BOTH features and its rows`, () => {
    const freshConnectionsSql = buildBaselineDb()
      .find((row) => row.type === 'table' && row.name === 'connections').sql;
    const { dir, dbPath } = buildLegacyShape(shape);
    try {
      brain.initDb(dbPath);
      const d = brain.getDb();
      assert.equal(d.pragma('user_version', { simple: true }), releaseSchemaContract().targets.memda, 'the forward boot must land on the canonical ladder top');
      assert.equal(brain.SCHEMA_VERSION, releaseSchemaContract().targets.memda);

      // github half: the five-kind CHECK, byte-equal to the fresh baseline's table text.
      const connectionsSql = normalizedSchemaDump(d)
        .find((row) => row.type === 'table' && row.name === 'connections').sql;
      assert.match(connectionsSql, /'github'/,
        'the github rebuild must have run (or the table already carried github)');
      assert.equal(connectionsSql, freshConnectionsSql,
        'the connections table must equal the fresh-install text after the boot, not merely be "github-capable"');

      // memory half: the honest-unknown provenance columns and the non-unique expression index on
      // `knowledge`. github-109/v108 had that index REMOVED by the fixture, so its presence here is
      // real work by the forward boot (migration 110 / its ensure entry), not a template leftover.
      const columns = d.prepare('PRAGMA table_info(conversation_projection_v2)').all().map((row) => row.name);
      assert.ok(columns.includes('provenance') && columns.includes('authority_json'), columns.join(','));
      const assertionIndex = indexOnKnowledge(d, 'knowledge_agent_assertion');
      assert.ok(assertionIndex, 'the assertion-fingerprint index must exist after the forward boot');
      assert.equal(assertionIndex.unique, 0,
        'the assertion index is deliberately NON-unique (a replica write must not be rejected)');

      // Rows retained on both sides, and the upgrade grants no owner authority to the historical row.
      assert.deepEqual(d.prepare('SELECT kind, state, detail_json FROM connections ORDER BY kind').all(),
        [{ kind: 'slack', state: 'ok', detail_json: '{"team_id":"T0FIXTURE"}' }],
        'the connections row must survive the forward boot');
      assert.deepEqual(
        d.prepare('SELECT stable_key, text, provenance, authority_json FROM conversation_projection_v2').all(),
        [{ stable_key: 'k-legacy', text: 'kept across the forward boot', provenance: '', authority_json: '{}' }],
        'the projection row keeps its text and acquires no authority');
    } finally {
      try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('revert-verify: removing a createTables() column-add makes the parity test fail, naming it', () => {
  // Prove the parity test is load-bearing: temporarily strip a column that
  // createTables() only carries because migration 52 (folded into baseline)
  // added it, rebuild the baseline dump, and confirm the diff names the
  // exact table that regressed.
  const dir = tmpDir('memda-parity-revert-');
  const dbPath = path.join(dir, 'brain.db');
  const raw = new Database(dbPath);
  raw.exec(`
    CREATE TABLE conversation_events (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, session_seq INTEGER NOT NULL,
      event_type TEXT NOT NULL, entity_type TEXT, entity_id TEXT, source_key TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const dumpA = normalizedSchemaDump(raw); // missing the 23 conversation_events columns migration 52 adds
  raw.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const dumpB = buildReplayDb();
  const { differing, onlyInB } = diffDumps(dumpA, dumpB);
  const regressed = differing.find((d) => d.key === 'table:conversation_events');
  assert.ok(regressed, `expected the diff to name table:conversation_events as differing; onlyInB=${JSON.stringify(onlyInB)}`);
});

test('fresh initDb() lands at SCHEMA_VERSION with zero migration bodies executed', () => {
  const dir = tmpDir('memda-parity-fresh-count-');
  const dbPath = path.join(dir, 'brain.db');
  const calls = [];
  const spiedVersions = [1, 20, 40, 52, 56];
  try {
    for (const v of spiedVersions) {
      brain.__testing.__setMigrationForTest(v, () => { calls.push(v); });
    }
    brain.initDb(dbPath);
    assert.deepEqual(calls, [], 'no migration body should run on a fresh install');
    assert.equal(
      brain.getDb().pragma('user_version', { simple: true }),
      brain.SCHEMA_VERSION,
      'fresh install must stamp SCHEMA_VERSION directly'
    );
  } finally {
    brain.__testing.__resetMigrationsForTest();
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Per-task-class delegate default: migration 117
// widens the delegate_model_prefs scope_key CHECK to the CLASS rungs (`default:<agent>:<class>`,
// generated from the store's own AGENTS x TASK_CLASSES lists). The two ends must meet exactly as the
// github/`connections.kind` pair above: a database that stopped at 116 carries the four-literal CHECK
// and has to be REBUILT (SQLite cannot ALTER a CHECK), while a brand-new one carries the widened text
// from brain/model-identity-migration.js's ensureModelIdentitySchema.
//
// The user-visible defect 117 closes: the store's grammar (isValidScopeKey) already accepts
// `default:codex:review`, so the write reached SQLite and was refused by the OLD constraint with
// SQLITE_CONSTRAINT_CHECK (an HTTP 500 through the admin route). `session:<id>:<class>` never hit
// this, because the CHECK's `LIKE 'session:_%'` term is a prefix glob.
const PRE_117_DELEGATE_PREFS_DDL = `CREATE TABLE IF NOT EXISTS delegate_model_prefs (
    scope_key    TEXT PRIMARY KEY CHECK (scope_key IN ('default:claude','default:codex','default:opencode','default:dsh') OR scope_key LIKE 'session:_%'),
    lane         TEXT NOT NULL CHECK (lane IN ('native','routed','inherit')),
    model        TEXT NOT NULL DEFAULT '',
    identity_id  TEXT NOT NULL DEFAULT '',
    route_id     TEXT NOT NULL DEFAULT '',
    display      TEXT NOT NULL DEFAULT '',
    effort       TEXT NOT NULL DEFAULT '',
    updated_at   TEXT NOT NULL
  )`;

// Both halves are driven on RAW handles (no brain.initDb() in a test body): the ladder half
// hands the registered step a genuine v116 table, the fresh half hands the store the exact DDL an
// empty-dir boot ships. What pairs them is the text equality below, which is the whole point of this
// file: the ladder's rebuild and the fresh-install baseline must be the SAME table definition.
test('the 117 ladder step rebuilds a v116 delegate_model_prefs and then admits default:codex:review', () => {
  const store = require('../brain/delegate-model-prefs-store');
  // Composing the module is itself the registry proof: createMigrationsModule() runs
  // assertMigrationRegistry() against packages/shared/release-schema.json's canonical ladder, so a step that
  // were not registered at the new tail throws here instead of silently never running.
  const { MIGRATIONS, SCHEMA_VERSION } = require('../brain/migrations.js')({});
  const classRow = { scope_key: 'default:codex:review', lane: 'native', model: 'reader-1' };
  const dir = tmpDir('memda-parity-f1-class-');
  const raw = new Database(path.join(dir, 'brain.db'));
  try {
    assert.equal(SCHEMA_VERSION, releaseSchemaContract().targets.memda, 'SCHEMA_VERSION is the canonical ladder top');
    assert.equal(typeof MIGRATIONS[117], 'function', 'the widening step is registered at 117');
    // A genuine v116 table: the four-literal CHECK every database that has not walked 117 carries.
    raw.exec(PRE_117_DELEGATE_PREFS_DDL);
    raw.prepare("INSERT INTO delegate_model_prefs (scope_key, lane, model, updated_at) VALUES ('default:claude','native','opus','2026-11-01T00:00:00.000Z')").run();
    // The pre-fix failure, demonstrated: the store accepts the key, SQLite's CHECK refuses it.
    assert.throws(() => store.putDelegatePref(raw, classRow), /CHECK constraint failed/,
      'a v116 table must refuse the class rung — this is the defect migration 117 closes');

    MIGRATIONS[117](raw);

    const tableSql = normalizedSchemaDump(raw).find((row) => row.type === 'table' && row.name === 'delegate_model_prefs').sql;
    // buildBaselineDb() boots a real empty-dir brain (baseline()+stamp), so this is the fresh-install
    // text itself, not a hand-written copy of it.
    const freshTableSql = buildBaselineDb()
      .find((row) => row.type === 'table' && row.name === 'delegate_model_prefs').sql;
    assert.match(tableSql, /'default:codex:review'/, 'the rebuild must enumerate the class rungs');
    assert.equal(tableSql, freshTableSql,
      'the rebuilt table text must be the fresh-install text, not merely "class-capable"');
    MIGRATIONS[117](raw); // rerun idempotence: the widened literals already match, so nothing is rebuilt
    assert.equal(normalizedSchemaDump(raw).find((row) => row.type === 'table' && row.name === 'delegate_model_prefs').sql,
      freshTableSql, 'a second run must leave the widened table alone');
    assert.equal(store.putDelegatePref(raw, classRow).scope_key, 'default:codex:review', 'and the write now succeeds');
    assert.deepEqual(raw.prepare('SELECT scope_key, lane, model FROM delegate_model_prefs ORDER BY scope_key').all(), [
      { scope_key: 'default:claude', lane: 'native', model: 'opus' },
      { scope_key: 'default:codex:review', lane: 'native', model: 'reader-1' },
    ], 'every pre-existing row survives the rebuild');
    // An unknown class token is not a scope key at all, so the store refuses it before SQLite
    // is ever reached — migration 117 must not have made the constraint permissive.
    assert.throws(() => store.putDelegatePref(raw, { scope_key: 'default:codex:bogus', lane: 'native', model: 'x' }),
      /scope_key: must be session:/, 'a non-enum class token stays invalid');
  } finally {
    try { raw.close(); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh install (baseline + stamp) admits default:codex:review with no migration body', () => {
  const store = require('../brain/delegate-model-prefs-store');
  // The DDL an empty-dir boot ships: createTables() -> ensureModelIdentitySchema. No migration body
  // runs on a fresh install, so this text is the ONLY thing that admits the class rung there.
  const freshTableSql = buildBaselineDb()
    .find((row) => row.type === 'table' && row.name === 'delegate_model_prefs').sql;
  assert.match(freshTableSql, /'default:codex:review'/, 'the fresh-install DDL enumerates the class rungs');
  const raw = new Database(':memory:');
  try {
    raw.exec(freshTableSql);
    assert.equal(store.putDelegatePref(raw, { scope_key: 'default:codex:review', lane: 'native', model: 'reader-1' }).scope_key,
      'default:codex:review', 'the fresh-install DDL carries the same widened CHECK');
    assert.equal(store.putDelegatePref(raw, { scope_key: 'session:sess-f1:review', lane: 'native', model: 'reader-2' }).scope_key,
      'session:sess-f1:review', 'the session class rung was always admitted and still is');
    assert.throws(() => store.putDelegatePref(raw, { scope_key: 'default:codex:bogus', lane: 'native', model: 'x' }),
      /scope_key: must be session:/, 'and the fresh DDL is no more permissive than the ladder rebuild');
  } finally {
    try { raw.close(); } catch { /* expected: best-effort teardown */ }
  }
});

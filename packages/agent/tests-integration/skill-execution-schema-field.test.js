'use strict';
/**
 * skill execution mode as a schema field.
 *
 * Verifies:
 *   - migration 2 adds the `execution` column with backfill
 *     (script for INTERNAL_SKILL: prompt_templates, agent otherwise)
 *   - insertSkill defaults execution from the prompt_template when caller
 *     omits it (back-compat) and persists explicit values
 *   - skill-planner dispatches based on skill.execution === 'script'
 *     even when prompt_template is empty (forward path)
 *   - skill-planner still falls through the legacy INTERNAL_SKILL: marker
 *     when execution is missing (back-compat for un-migrated rows)
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir;
let brain;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-exec-schema-'));
  // This file's v1-shaped-DB test drives a
  // genuinely pending migration through initDb(), which can trigger the
  // shared runner's pre-migration backup (VACUUM INTO) — keyed off
  // MEMDA_DATA_DIR at brain.js require-time, not off the DB path. Override
  // it so that never lands in the user's real ~/.memda/data/backups.
  process.env.MEMDA_DATA_DIR = tmpDir;
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));
});

after(() => {
  try { brain.closeDb(); } catch {}
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
  // Clean the skills table so each test starts fresh.
  try { brain.getDb().prepare('DELETE FROM skills').run(); } catch {}
});

describe('schema migration', () => {
  test('skills table has the execution column', () => {
    const cols = brain.getDb()
      .prepare("PRAGMA table_info('skills')")
      .all();
    const exec = cols.find(c => c.name === 'execution');
    assert.ok(exec, `expected skills.execution column; got: ${cols.map(c => c.name).join(', ')}`);
    assert.equal(exec.type.toUpperCase(), 'TEXT');
  });

  test('user_version reflects bumped schema (>= 2)', () => {
    const v = brain.getDb().pragma('user_version', { simple: true });
    assert.ok(v >= 2, `expected user_version >= 2; got ${v}`);
  });
});

describe('insertSkill execution field', () => {
  test('persists explicit execution=script', () => {
    const { id } = brain.insertSkill({
      name: 'memda-explicit-script',
      description: 'fixture',
      trigger_type: 'interval',
      trigger_config: JSON.stringify({ interval_ms: 60000 }),
      prompt_template: '',
      execution: 'script',
    });
    const row = brain.getSkill(id);
    assert.equal(row.execution, 'script');
  });

  test('persists explicit execution=agent', () => {
    const { id } = brain.insertSkill({
      name: 'memda-explicit-agent',
      description: 'fixture',
      trigger_type: 'interval',
      trigger_config: JSON.stringify({ interval_ms: 60000 }),
      prompt_template: 'Say hi',
      execution: 'agent',
    });
    const row = brain.getSkill(id);
    assert.equal(row.execution, 'agent');
  });

  test('back-compat: derives execution=script from INTERNAL_SKILL: prompt_template', () => {
    const { id } = brain.insertSkill({
      name: 'memda-legacy-internal',
      description: 'legacy fixture',
      trigger_type: 'interval',
      trigger_config: JSON.stringify({ interval_ms: 60000 }),
      prompt_template: 'INTERNAL_SKILL:memda-legacy-internal',
      // No execution field provided.
    });
    const row = brain.getSkill(id);
    assert.equal(row.execution, 'script');
  });

  test('back-compat: defaults execution=agent for non-INTERNAL_SKILL prompt_templates', () => {
    const { id } = brain.insertSkill({
      name: 'memda-default-agent',
      description: 'agent fixture',
      trigger_type: 'interval',
      trigger_config: JSON.stringify({ interval_ms: 60000 }),
      prompt_template: 'Some Claude prompt template here.',
      // No execution field provided.
    });
    const row = brain.getSkill(id);
    assert.equal(row.execution, 'agent');
  });
});

describe('forward dispatch by execution column', () => {
  test('the executor dispatches on execution=script even with an empty prompt_template', () => {
    // Moved forward dispatch out of skills/skill-planner.js (whose
    // interval engine runDueSkills was deleted) into jobs/skill-executor.js,
    // which the ONE `jobs` scheduler job reaches. The execution column is still
    // the primary discriminator, so the assertion follows it there.
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'jobs', 'skill-executor.js'),
      'utf8'
    );
    assert.match(src, /skill\.execution === 'script'/,
      'jobs/skill-executor.js should check skill.execution === "script" as the primary discriminator');
    // Back-compat fallback to prompt_template prefix is preserved — now in the
    // record layer (brain.js's insertSkill), which derives the column for
    // un-migrated rows.
    const brainSrc = fs.readFileSync(path.join(__dirname, '..', 'brain.js'), 'utf8');
    assert.match(brainSrc, /prompt_template\.startsWith\('INTERNAL_SKILL:'\)/,
      'brain.js should keep the prompt_template fallback for un-migrated rows');
  });
});

describe('migration 2 backfill', () => {
  test('an existing INTERNAL_SKILL: row gets execution=script after migration', () => {
    // Insert via raw SQL (bypassing insertSkill's helpful default) to simulate
    // an old DB row where execution was not yet set.
    const { randomUUID: uuidv4 } = require('node:crypto');
    const id = uuidv4();
    brain.getDb().prepare(`
      INSERT INTO skills (id, name, prompt_template, execution)
      VALUES (?, ?, ?, NULL)
    `).run(id, 'memda-pre-migration-internal', 'INTERNAL_SKILL:memda-pre-migration-internal');

    // Re-run migration 2 idempotently.
    const d = brain.getDb();
    d.prepare(
      "UPDATE skills SET execution = 'script' WHERE execution IS NULL AND prompt_template LIKE 'INTERNAL_SKILL:%'"
    ).run();
    d.prepare(
      "UPDATE skills SET execution = 'agent' WHERE execution IS NULL"
    ).run();

    const row = brain.getSkill(id);
    assert.equal(row.execution, 'script',
      'pre-migration INTERNAL_SKILL: row should be backfilled to execution=script');
  });

  test('an existing non-INTERNAL_SKILL row gets execution=agent after migration', () => {
    const { randomUUID: uuidv4 } = require('node:crypto');
    const id = uuidv4();
    brain.getDb().prepare(`
      INSERT INTO skills (id, name, prompt_template, execution)
      VALUES (?, ?, ?, NULL)
    `).run(id, 'memda-pre-migration-agent', 'Say hi');

    const d = brain.getDb();
    d.prepare(
      "UPDATE skills SET execution = 'script' WHERE execution IS NULL AND prompt_template LIKE 'INTERNAL_SKILL:%'"
    ).run();
    d.prepare(
      "UPDATE skills SET execution = 'agent' WHERE execution IS NULL"
    ).run();

    const row = brain.getSkill(id);
    assert.equal(row.execution, 'agent');
  });
});

describe('migration 2 end-to-end (catches the ADD COLUMN ... DEFAULT bug)', () => {
  // The earlier `migration 2 backfill` tests bypassed the ALTER TABLE step
  // entirely -- they inserted execution=NULL rows manually and ran the
  // UPDATEs. That hid a real bug: an `ADD COLUMN ... DEFAULT 'agent'`
  // stamps every existing row with the default at ALTER time, so the
  // `IS NULL` backfill no-ops and 100% of legacy skills end up wrongly
  // categorized as 'agent'. This test runs the real ALTER + UPDATE
  // sequence against a v1-shaped DB and asserts the resulting distribution.

  test('runs migration 2 from a v1 DB with mixed rows and backfills correctly', () => {
    const { randomUUID: uuidv4 } = require('node:crypto');
    const Database = require('better-sqlite3');
    const v1DbPath = path.join(tmpDir, 'v1-shaped-brain.db');
    try { fs.unlinkSync(v1DbPath); } catch {}
    const d = new Database(v1DbPath);
    try {
      // Build a v1-shaped skills table (no execution column).
      const ddl = "CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, tool_definitions TEXT, trigger_type TEXT DEFAULT 'interval', trigger_config TEXT, prompt_template TEXT, enabled INTEGER DEFAULT 1, success_count INTEGER DEFAULT 0, failure_count INTEGER DEFAULT 0, last_run TEXT, last_result TEXT, created_at TEXT DEFAULT (datetime('now')))";
      d.prepare(ddl).run();
      const insert = d.prepare("INSERT INTO skills (id, name, prompt_template) VALUES (?, ?, ?)");
      insert.run(uuidv4(), 'legacy-internal-1', 'INTERNAL_SKILL:legacy-internal-1');
      insert.run(uuidv4(), 'legacy-internal-2', 'INTERNAL_SKILL:legacy-internal-2');
      insert.run(uuidv4(), 'legacy-internal-3', 'INTERNAL_SKILL:legacy-internal-3');
      insert.run(uuidv4(), 'legacy-agent-1', 'Some Claude prompt for an agent skill');
      insert.run(uuidv4(), 'legacy-agent-2', 'Another agent prompt template');
      d.pragma('user_version = 1');
      d.close();

      // Apply migration 2 by re-opening this DB through brain.initDb. brain
      // closes the previous handle and runs runMigrations(d, 1, SCHEMA_VERSION).
      const origPath = brain.getDb().name;
      brain.closeDb();
      brain.initDb(v1DbPath);

      const result = brain.getDb().prepare(
        "SELECT execution, COUNT(*) AS n FROM skills GROUP BY execution ORDER BY execution"
      ).all();
      const distribution = Object.fromEntries(result.map(r => [r.execution, r.n]));
      assert.deepEqual(distribution, { agent: 2, script: 3 },
        `migration 2 should backfill 3 INTERNAL_SKILL: rows -> 'script' and 2 agent prompts -> 'agent'; got: ${JSON.stringify(distribution)}`);

      // Restore the test brain handle so other tests can keep using it.
      brain.closeDb();
      brain.initDb(origPath);
    } finally {
      try { d.close(); } catch {}
    }
  });
});

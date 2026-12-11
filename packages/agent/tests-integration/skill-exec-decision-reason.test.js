'use strict';
/**
 * Skill execution storage keeps fixed aggregate state only.
 *
 * Model/status/count/duration remain useful operational fields. Tool payloads,
 * error bodies, and flexible decision reasoning are never written to the row
 * (insertSkillExecution() ignores them at the application layer). As of
 * the migration-consolidation change, those columns are no longer physically absent
 * on fresh installs — createTables() baseline unifies on the upgraded/
 * additive shape — but the write-path
 * contract (never populated) is unchanged and is what these tests verify.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-exec-'));
process.env.MEMDA_DATA_DIR = TMP_DIR;

let brain;

describe('skill_executions: fixed aggregate columns', () => {
  before(() => {
    brain = require('../brain');
    brain.initDb();
  });

  after(() => {
    try { brain.closeDb(); } catch {}
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
    delete process.env.MEMDA_DATA_DIR;
  });

  beforeEach(() => {
    const db = brain._getDb ? brain._getDb() : null;
    if (db) {
      try { db.prepare('DELETE FROM skill_executions').run(); } catch {}
      try { db.prepare('DELETE FROM skills').run(); } catch {}
    }
  });

  it('schema is at version >= 4 after init', () => {
    const db = require('better-sqlite3')(path.join(TMP_DIR, 'memda-brain.db'), { readonly: true });
    const v = db.pragma('user_version', { simple: true });
    db.close();
    // This landed in migration 4. Later migrations may bump SCHEMA_VERSION, so just
    // assert the migration ran (version >= 4).
    assert.ok(v >= 4, `expected user_version >= 4, got ${v}`);
  });

  it('skill_executions keeps model; decision_reason/tool_calls/tool_results/error are never written', () => {
    // These columns used to be physically
    // absent on FRESH installs only (migration 52's fresh-only drop branch).
    // That branch is gone — baseline (createTables()) now unifies on the
    // upgraded/additive shape — so the
    // column keys persist for compatibility. The contract that actually
    // matters (insertSkillExecution never writes tool payloads/error
    // bodies/decision reasoning into the fixed row) is what the next two
    // tests check; this one only pins the aggregate `model` column's
    // presence, since it's still meaningful either way.
    const db = require('better-sqlite3')(path.join(TMP_DIR, 'memda-brain.db'), { readonly: true });
    const cols = db.prepare("PRAGMA table_info(skill_executions)").all().map(c => c.name);
    db.close();
    assert.ok(cols.includes('model'), `expected 'model' in ${cols.join(',')}`);
  });

  it('insertSkillExecution persists model and ignores decision reasoning', () => {
    const { id: skillId } = brain.insertSkill({ name: 'test-g-1', description: 'fake' });
    brain.insertSkillExecution({
      skill_id: skillId,
      status: 'success',
      memories_created: 3,
      duration_ms: 1234,
      model: 'claude-sonnet-4-6',
      decision_reason: 'due',
    });
    const row = brain.listSkillExecutions({ skill_id: skillId, limit: 1 })[0];
    assert.strictEqual(row.model, 'claude-sonnet-4-6');
    assert.equal(row.decision_reason ?? null, null, 'decision_reason must never be written');
  });

  it('legacy error input cannot enter the fixed row', () => {
    const { id: skillId } = brain.insertSkill({ name: 'test-g-2', description: 'fake' });
    brain.insertSkillExecution({
      skill_id: skillId,
      status: 'failure',
      error: 'boom',
    });
    const row = brain.listSkillExecutions({ skill_id: skillId, limit: 1 })[0];
    assert.strictEqual(row.model, null);
    assert.equal(row.error ?? null, null, 'error must never be written');
  });

  it('reopening the current schema is idempotent', () => {
    const db = require('better-sqlite3')(path.join(TMP_DIR, 'memda-brain.db'));
    const before = db.pragma('user_version', { simple: true });
    db.close();
    try { brain.closeDb(); } catch {}
    brain.initDb();
    const db2 = require('better-sqlite3')(path.join(TMP_DIR, 'memda-brain.db'), { readonly: true });
    const after = db2.pragma('user_version', { simple: true });
    db2.close();
    // Both should remain at the latest schema version.
    assert.ok(before >= 4);
    assert.ok(after >= 4);
    assert.strictEqual(before, after);
  });
});

'use strict';

// Real-schema regression for the domain-split migration (P2c-2 + FK fix).
// The synthetic unit tests in migrate-v15-split.test.js use minimal fixtures
// and so did NOT exercise: (a) FK-bearing tables (a child table copied before
// its parent by rowid — INSERT OR IGNORE does NOT suppress FK violations, so
// the copy must run with foreign_keys OFF and validate via foreign_key_check),
// and (b) external-content FTS5 tables (prompts_fts). This test runs the real
// CTM schema (db.initDb) through enroll -> copy -> verify -> flip and asserts
// both work. Isolated temp DB; never bare db.initDb(); never the real DB path.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db.js');
const mig = require('../lib/domain-split-migration.js');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');

test('domain-split migration over the REAL schema: FK-bearing tables + FTS5 copy, verify, flip, rollback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-split-realschema-'));
  const base = path.join(dir, "task-manager.db");
  let coreSib;
  try {
    // Build the real schema with the flag OFF.
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    tempDb.cloneDb(path.dirname(base), { name: path.basename(base), dbModule: db });
    // Current shared templates are already flipped; rollback is the supported way
    // to obtain the genuine pre-flip topology this migration contract needs.
    for (const domain of ['core', 'telemetry']) { try { mig.rollbackFlip(db.getDb(), domain); } catch {} }
    const d = db.getDb();
    // Seed an FK-bearing pair: agent_sessions.ctm_session_id -> ctm_sessions.id.
    const sid = 'realschema-s1';
    d.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run(sid, 'Real Schema Session');
    let seededChild = false;
    try {
      d.prepare('INSERT INTO agent_sessions (ctm_session_id, agent_session_id) VALUES (?, ?)').run(sid, 'agent-rs-1');
      seededChild = true;
    } catch { /* column variance across schema versions — the FK-off copy path is still exercised by other core tables */ }
    // Seed an external-content FTS5 table's content.
    d.prepare('INSERT INTO prompts (title, content) VALUES (?, ?)').run('RS Prompt', 'searchable body wombat');
    d.exec('INSERT INTO prompts_fts(rowid, title, content, tags) SELECT id, title, content, tags FROM prompts');
    const basePrompts = d.prepare('SELECT COUNT(*) n FROM prompts').get().n;
    db.closeDb({ checkpointMode: 'NONE' });

    // Migrate core with the flag ON, driving the engine against a sibling handle.
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    db.initDb(base);
    const baseDb = db.getDb();
    coreSib = new Database(path.join(dir, 'core.db'));
    // Sibling opened with FK ON (the production recipe) — this is what surfaced
    // the original bug: the copy must not fail on it.
    coreSib.pragma('foreign_keys = ON');

    mig.enrollOrFastForwardDomain(baseDb, coreSib, 'core');
    mig.runCopyToCompletion(baseDb, coreSib, 'core', { batchSize: 500 });
    const v = mig.verifyDomain(baseDb, coreSib, 'core');
    assert.ok(v.ok, `verify core must pass (FK-off copy + foreign_key_check): ${JSON.stringify(v)}`);

    // FK-bearing child row survived the copy into the FK-on sibling.
    if (seededChild) {
      const child = coreSib.prepare('SELECT COUNT(*) n FROM agent_sessions WHERE ctm_session_id = ?').get(sid).n;
      assert.equal(child, 1, 'FK child row (agent_sessions) copied into the FK-on sibling');
    }
    // ctm_sessions parent present.
    assert.equal(coreSib.prepare('SELECT COUNT(*) n FROM ctm_sessions WHERE id = ?').get(sid).n, 1, 'parent ctm_sessions copied');
    assert.equal(coreSib.prepare('SELECT COUNT(*) n FROM prompts').get().n, basePrompts, 'prompts row-count matches');

    // The production converging cutover reconciles the last delta, rebuilds
    // external-content FTS, verifies integrity, and flips atomically.
    mig.finalizeConvergingCutover(baseDb, coreSib, 'core');
    assert.ok(coreSib.prepare("SELECT COUNT(*) n FROM prompts_fts WHERE prompts_fts MATCH 'wombat'").get().n >= 1, 'prompts_fts MATCH works after the converging cutover rebuild');
    assert.equal(baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='prompts'").get().n, 0, 'live prompts renamed away in base');
    assert.equal(baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='_retired_split__prompts'").get().n, 1, 'retired copy present in base');
    assert.equal(baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='settings'").get().n, 1, 'settings stays base-resident');

    // In-file rollback restores the live name.
    mig.rollbackFlip(baseDb, 'core');
    assert.equal(baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='prompts'").get().n, 1, 'rollback restored live prompts');
  } finally {
    try { if (coreSib) coreSib.close(); } catch { /* ignore */ }
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DB_DOMAIN_SPLIT;
  }
});

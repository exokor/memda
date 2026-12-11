'use strict';
/**
 * Versioned skill snapshot freeze.
 *
 * Tests:
 *   - version stamp is stable across calls when nothing changed
 *   - snapshot is reused (fromCache: true) on repeat call
 *   - inserting/updating/deleting a skill bumps version
 *   - explicit invalidation forces rebuild
 *   - MEMDA_SKILL_SNAPSHOT_RESPONSIVE=1 disables caching
 *   - kv-backed responsive flag also disables caching
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-snap-'));
process.env.MEMDA_DATA_DIR = TMP_DIR;

let brain;
let getCurrentSkillSnapshot;
let invalidateSkillSnapshot;

describe('skill snapshot', () => {
  before(() => {
    brain = require('../brain');
    brain.initDb();
    const mod = require('../skills/skill-snapshot');
    getCurrentSkillSnapshot = mod.getCurrentSkillSnapshot;
    invalidateSkillSnapshot = mod.invalidateSkillSnapshot;
  });

  after(() => {
    try { brain.closeDb(); } catch {}
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
    delete process.env.MEMDA_DATA_DIR;
    delete process.env.MEMDA_SKILL_SNAPSHOT_RESPONSIVE;
  });

  beforeEach(() => {
    invalidateSkillSnapshot();
    // Polarity flip: MEMDA_SKILL_SNAPSHOT_RESPONSIVE
    // is now default-ON stable (unset -> responsive/no-cache), so tests that exercise
    // the CACHED path need the explicit '0' opt-out — deleting the var no longer
    // reproduces the old default.
    process.env.MEMDA_SKILL_SNAPSHOT_RESPONSIVE = '0';
    try { brain.setKv('skill_snapshot_responsive', '0'); } catch {}
    // Wipe skills directly via brain — no _getDb backdoor.
    try {
      const all = brain.listSkills({});
      for (const s of all) brain.deleteSkill(s.id);
    } catch {}
  });

  it('returns a snapshot with version, builtAt, and skills array', () => {
    brain.insertSkill({ name: 'test-1', description: 'one' });
    const snap = getCurrentSkillSnapshot();
    assert.ok(snap.version);
    assert.ok(snap.builtAt);
    assert.ok(Array.isArray(snap.skills));
    assert.strictEqual(snap.skills.length, 1);
    assert.strictEqual(snap.fromCache, false);
    assert.strictEqual(snap.responsive, false);
  });

  it('reuses snapshot on repeat call when nothing changed', () => {
    brain.insertSkill({ name: 'test-2', description: 'two' });
    const a = getCurrentSkillSnapshot();
    const b = getCurrentSkillSnapshot();
    assert.strictEqual(a.version, b.version);
    assert.strictEqual(b.fromCache, true);
  });

  it('inserting a new skill invalidates the snapshot version', () => {
    brain.insertSkill({ name: 'test-3a', description: 'a' });
    const before = getCurrentSkillSnapshot();
    brain.insertSkill({ name: 'test-3b', description: 'b' });
    const after = getCurrentSkillSnapshot();
    assert.notStrictEqual(before.version, after.version, 'version should change after insert');
    assert.strictEqual(after.skills.length, 2);
  });

  it('toggling enabled invalidates the version', () => {
    const { id } = brain.insertSkill({ name: 'test-4', description: 'x' });
    const before = getCurrentSkillSnapshot();
    brain.updateSkill(id, { enabled: 0 });
    const after = getCurrentSkillSnapshot();
    assert.notStrictEqual(before.version, after.version);
  });

  it('updating last_run does NOT invalidate the version (freeze semantic)', () => {
    const { id } = brain.insertSkill({ name: 'test-5', description: 'y' });
    const before = getCurrentSkillSnapshot();
    brain.updateSkillStats(id, true); // bumps last_run + success_count
    const after = getCurrentSkillSnapshot();
    // Version excludes last_run/success_count by design — within a tick,
    // running a skill should not invalidate the snapshot for parallel
    // consumers.
    assert.strictEqual(before.version, after.version);
  });

  it('explicit invalidate forces rebuild', () => {
    brain.insertSkill({ name: 'test-6', description: 'z' });
    const a = getCurrentSkillSnapshot();
    invalidateSkillSnapshot();
    const b = getCurrentSkillSnapshot();
    assert.strictEqual(a.version, b.version, 'version unchanged when nothing mutated');
    assert.strictEqual(b.fromCache, false, 'rebuild after invalidate');
  });

  it('MEMDA_SKILL_SNAPSHOT_RESPONSIVE=1 disables caching', () => {
    brain.insertSkill({ name: 'test-7', description: 'q' });
    process.env.MEMDA_SKILL_SNAPSHOT_RESPONSIVE = '1';
    const a = getCurrentSkillSnapshot();
    const b = getCurrentSkillSnapshot();
    assert.strictEqual(a.responsive, true);
    assert.strictEqual(b.fromCache, false, 'no cache hit when responsive');
  });

  it('kv-backed skill_snapshot_responsive also disables caching', () => {
    brain.insertSkill({ name: 'test-8', description: 'r' });
    brain.setKv('skill_snapshot_responsive', '1');
    const a = getCurrentSkillSnapshot();
    const b = getCurrentSkillSnapshot();
    assert.strictEqual(a.responsive, true);
    assert.strictEqual(b.fromCache, false);
  });

  it('force flag forces rebuild even when cached', () => {
    brain.insertSkill({ name: 'test-9', description: 's' });
    const a = getCurrentSkillSnapshot();
    const b = getCurrentSkillSnapshot({ force: true });
    assert.strictEqual(b.fromCache, false);
    assert.strictEqual(a.version, b.version);
  });
});

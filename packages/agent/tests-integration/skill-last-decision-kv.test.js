'use strict';
/**
 * Integration test for the kv-backed last-decision store.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-last-dec-'));
process.env.MEMDA_DATA_DIR = TMP_DIR;

let brain;

describe('brain.recordSkillLastDecision / getSkillLastDecision / listSkillLastDecisions', () => {
  before(() => {
    brain = require('../brain');
    brain.initDb();
  });

  after(() => {
    try { brain.closeDb(); } catch {}
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
    delete process.env.MEMDA_DATA_DIR;
  });

  it('returns null for unknown skill', () => {
    assert.strictEqual(brain.getSkillLastDecision('nonexistent'), null);
  });

  it('persists and retrieves a decision', () => {
    brain.recordSkillLastDecision('test-skill', { decision: 'skip', reason: 'backed_off', details: { next_allowed_at: '2026-04-25T12:05:00Z' } });
    const got = brain.getSkillLastDecision('test-skill');
    assert.strictEqual(got.decision, 'skip');
    assert.strictEqual(got.reason, 'backed_off');
    assert.deepStrictEqual(got.details, { next_allowed_at: '2026-04-25T12:05:00Z' });
    assert.ok(got.ts);
  });

  it('overwrites prior decision (most-recent semantics)', () => {
    brain.recordSkillLastDecision('test-skill', { decision: 'skip', reason: 'not_due' });
    brain.recordSkillLastDecision('test-skill', { decision: 'run', reason: 'due' });
    const got = brain.getSkillLastDecision('test-skill');
    assert.strictEqual(got.decision, 'run');
    assert.strictEqual(got.reason, 'due');
  });

  it('listSkillLastDecisions returns all entries', () => {
    brain.recordSkillLastDecision('a', { decision: 'run', reason: 'due' });
    brain.recordSkillLastDecision('b', { decision: 'skip', reason: 'disabled' });
    const all = brain.listSkillLastDecisions();
    assert.ok('a' in all);
    assert.ok('b' in all);
    assert.strictEqual(all.b.reason, 'disabled');
  });

  it('handles invalid skillName gracefully', () => {
    assert.doesNotThrow(() => brain.recordSkillLastDecision(null, { decision: 'run', reason: 'due' }));
    assert.doesNotThrow(() => brain.recordSkillLastDecision('', { decision: 'run', reason: 'due' }));
  });
});

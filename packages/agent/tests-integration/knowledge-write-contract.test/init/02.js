'use strict';
const S = require('../state');
const pk = require('../parts/01-k');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');



S.describe('knowledge write contract and read bounds', () => {
  S.before(() => {
    S.testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-kg-contract-'));
    S.brain.closeDb();
    S.cloneDb(S.testDir, { name: 'brain.db', brainModule: S.brain });
  });
  S.after(() => {
    S.brain.closeDb();
    fs.rmSync(S.testDir, { recursive: true, force: true });
  });

  S.it('insertKnowledge rejects a category outside the contract', () => {
    assert.throws(() => S.brain.insertKnowledge(pk.k({ category: 'milestone' })), /invalid knowledge category/);
  });

  S.it('every valid category inserts, and the extractor exports the same list', () => {
    assert.deepEqual(S.extractor.VALID_CATEGORIES, S.VALID_CATEGORIES);
    assert.ok(S.VALID_CATEGORIES.includes('decision'));
    for (const category of S.VALID_CATEGORIES) {
      assert.ok(S.brain.insertKnowledge(pk.k({ category, subject: `cat-${category}` })).id);
    }
  });

  S.it('normalizeKnowledgeCategory maps legacy names', () => {
    assert.equal(S.normalizeKnowledgeCategory('rule'), 'preference');
    assert.equal(S.normalizeKnowledgeCategory('fact'), 'work');
    assert.equal(S.normalizeKnowledgeCategory('decision'), 'decision');
    for (const n of ['observation', 'social', 'admin', 'general', 'interaction', 'knowledge', 'system', 'milestone', 'problem', 'emotional', 'zzz', undefined]) {
      assert.equal(S.normalizeKnowledgeCategory(n), 'work');
    }
  });

  S.it('findKnowledge defaults to 100 and clamps limit to 1..500', () => {
    for (let i = 0; i < 150; i++) S.brain.insertKnowledge(pk.k({ subject: 'bulk', predicate: `p${i}` }));
    assert.equal(S.brain.findKnowledge({ subject: 'bulk' }).length, 100);
    assert.equal(S.brain.findKnowledge({ subject: 'bulk', limit: 9999 }).length, 150);
    assert.equal(S.brain.findKnowledge({ subject: 'bulk', limit: 0 }).length, 100);
    assert.equal(S.brain.findKnowledge({ subject: 'bulk', limit: -5 }).length, 1);
    assert.equal(S.brain.findKnowledge({ subject: 'bulk', limit: 7 }).length, 7);
  });

  S.it('getKnowledgeTimeline returns newest first and honours limit', () => {
    for (const day of [1, 2, 3]) {
      S.brain.insertKnowledge(pk.k({ subject: 'tl', predicate: `d${day}`, valid_from: `2026-01-0${day}T00:00:00Z` }));
    }
    const rows = S.brain.getKnowledgeTimeline('tl');
    assert.equal(rows[0].predicate, 'd3');
    assert.equal(rows[2].predicate, 'd1');
    assert.equal(S.brain.getKnowledgeTimeline('tl', { limit: 2 }).length, 2);
  });

  // The shared-agent-memory feature contracts register their original nested
  // describes here, in their original order, so the suite keeps ONE node:test
  // runner and ONE brain clone/cleanup lifecycle (the before/after above).
  require('../parts/agent-notes').register(S);
  require('../parts/agent-audit').register(S);
  require('../parts/agent-audit-cli').register(S);
});
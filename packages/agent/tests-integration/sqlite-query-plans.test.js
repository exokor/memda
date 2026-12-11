'use strict';

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const brain = require('../brain');
const {
  ENTITY_REFERENCE_COUNTS_SQL,
  assertExpectedPlan,
} = require('../lib/sqlite-query-plans');

test('entity reference aggregate uses both entity indexes and no knowledge scan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-query-plan-'));
  try {
    brain.initDb(path.join(dir, 'brain.db'));
    const db = brain.getDb();
    db.pragma('optimize=0x10002');
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${ENTITY_REFERENCE_COUNTS_SQL}`).all(1000);
    const result = assertExpectedPlan('entityReferenceCounts', plan);
    assert.match(result.detail, /idx_knowledge_subject_entity/);
    assert.match(result.detail, /idx_knowledge_object_entity/);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('knowledge lexical search scans knowledge_fts and joins knowledge by rowid, never a knowledge table scan', () => {
  const { lexicalSelectSql, buildFilters } = require('../brain/knowledge-search');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-query-plan-kfts-'));
  try {
    brain.initDb(path.join(dir, 'brain.db'));
    const db = brain.getDb();
    const filters = buildFilters({ categories: ['technical'], minConfidence: 0.5, asOf: '2026-01-01', status: 'active' });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${lexicalSelectSql(filters.sql)}`)
      .all('"deploy"', ...filters.params, 50).map((r) => r.detail);
    assert.ok(plan.some((d) => /VIRTUAL TABLE INDEX .*knowledge_fts|SCAN knowledge_fts/i.test(d)), plan.join(' | '));
    assert.ok(plan.some((d) => /SEARCH k USING INTEGER PRIMARY KEY \(rowid=\?\)/i.test(d)), plan.join(' | '));
    assert.ok(!plan.some((d) => /^SCAN k\b/i.test(d)), plan.join(' | '));
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

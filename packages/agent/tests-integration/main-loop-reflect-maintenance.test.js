'use strict';

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { updateEntityConfidence } = require('../extraction/entity-normalizer');

describe('main-loop reflect maintenance', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reflect-maintenance-'));
    brain.initDb(path.join(dir, 'brain.db'));
  });

  afterEach(() => {
    try { brain.closeDb(true); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('computes entity reference counts in one set-based query', () => {
    const subject = brain.insertEntity({ canonical_name: 'Subject Tool', entity_type: 'tool' });
    const object = brain.insertEntity({ canonical_name: 'Object Tool', entity_type: 'tool' });
    const unused = brain.insertEntity({ canonical_name: 'Unused Tool', entity_type: 'tool' });
    const onboarding = brain.insertEntity({
      canonical_name: 'Onboarding Person',
      entity_type: 'person',
      properties: JSON.stringify({ confidence: 0.92, confidence_source: 'onboarding' }),
    });

    for (let index = 0; index < 3; index += 1) {
      const row = brain.insertKnowledge({
        category: 'work', subject: `subject-${index}`, predicate: 'uses', object: `object-${index}`,
      });
      brain.updateKnowledgeEntityLinks(row.id, subject.id, object.id);
    }
    const onboardingRow = brain.insertKnowledge({
      category: 'work', subject: 'owner', predicate: 'knows', object: 'onboarding',
    });
    brain.updateKnowledgeEntityLinks(onboardingRow.id, onboarding.id, null);

    const result = updateEntityConfidence({ limit: 1000 });
    const subjectAfter = brain.getEntity(subject.id);
    const objectAfter = brain.getEntity(object.id);
    const unusedAfter = brain.getEntity(unused.id);
    const onboardingAfter = brain.getEntity(onboarding.id);

    assert.equal(result.referenceQueryCount, 1);
    assert.equal(result.scannedEntities, 4);
    assert.equal(JSON.parse(subjectAfter.properties).ref_count, 3);
    assert.equal(JSON.parse(objectAfter.properties).ref_count, 3);
    assert.equal(unusedAfter.properties, null);
    assert.equal(JSON.parse(onboardingAfter.properties).confidence, 0.92);
  });

  it('decays at most the configured row budget and resumes from a durable cursor', () => {
    const now = Date.parse('2026-07-21T12:00:00.000Z');
    for (let index = 0; index < 5; index += 1) {
      const inserted = brain.insertMemory({
        source: 'test', source_id: `memory-${index}`, memory_type: 'observation',
        content: `old memory ${index}`, timestamp: '2026-01-01T00:00:00.000Z', importance: 0.8,
      });
      brain.getDb().prepare('UPDATE memories SET last_accessed = ? WHERE id = ?')
        .run('2026-01-01T00:00:00.000Z', inserted.id);
    }

    const first = brain.decayImportance({ maxRows: 2, now });
    const second = brain.decayImportance({ maxRows: 2, now });
    const third = brain.decayImportance({ maxRows: 2, now });
    const fourth = brain.decayImportance({ maxRows: 2, now });

    assert.equal(first.processed, 2);
    assert.equal(second.processed, 2);
    assert.equal(third.processed, 1);
    assert.equal(third.hasMore, false);
    assert.equal(fourth.processed, 0, 'completed epoch must not revisit the corpus');
    assert.equal(fourth.completedEpoch, '2026-07-21');

    const values = brain.getDb().prepare('SELECT importance FROM memories ORDER BY rowid').all();
    assert.ok(values.every((row) => Math.abs(row.importance - 0.76) < 0.000001));

    brain.closeDb(true);
    brain.initDb(path.join(dir, 'brain.db'));
    const afterRestart = brain.decayImportance({ maxRows: 2, now });
    assert.equal(afterRestart.processed, 0, 'cursor completion must survive process restart');
  });
});

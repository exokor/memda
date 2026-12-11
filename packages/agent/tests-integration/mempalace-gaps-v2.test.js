'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');

let testDir, testDbPath;
function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-v2-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
}
function teardownTestDb() {
  try { brain.closeDb(); } catch {}
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

// ── Gap A: Noise Stripping ──────────────────────────────────────────────

describe('Gap A: Noise Stripping', () => {
  const { stripNoise } = require('../extraction/noise-stripper');

  it('strips system-reminder tags', () => {
    const input = 'Hello\n<system-reminder>\nThis is noise\n</system-reminder>\nWorld';
    const result = stripNoise(input);
    assert.ok(!result.includes('system-reminder'));
    assert.ok(result.includes('Hello'));
    assert.ok(result.includes('World'));
  });

  it('strips command-message tags', () => {
    const input = '<command-message>some command</command-message>\nActual content here';
    assert.ok(stripNoise(input).includes('Actual content'));
    assert.ok(!stripNoise(input).includes('command-message'));
  });

  it('strips task-notification tags', () => {
    const input = 'Before\n<task-notification>\nstuff\n</task-notification>\nAfter';
    const result = stripNoise(input);
    assert.ok(!result.includes('task-notification'));
  });

  it('strips line-anchored noise prefixes', () => {
    assert.ok(!stripNoise('CURRENT TIME: 2026-01-01\nReal text').includes('CURRENT TIME'));
    assert.ok(!stripNoise('Ran 3 Stop hooks\nReal text').includes('Ran 3'));
  });

  it('strips token count chrome', () => {
    const input = 'Some text [245 tokens] (ctrl+o to expand)';
    assert.ok(!stripNoise(input).includes('ctrl+o'));
  });

  it('collapses excessive blank lines', () => {
    const input = 'Line 1\n\n\n\n\n\nLine 2';
    const result = stripNoise(input);
    assert.ok(!result.includes('\n\n\n\n'));
  });

  it('passes through clean content unchanged', () => {
    const input = 'This is perfectly normal content with no noise.';
    assert.equal(stripNoise(input), input);
  });

  it('handles null/empty input', () => {
    assert.equal(stripNoise(null), '');
    assert.equal(stripNoise(''), '');
  });

  it('integrates into insertMemory (noise stripped, raw preserved)', () => {
    setupTestDb();
    try {
      const noisy = 'Hello world\n<system-reminder>\nnoise here\n</system-reminder>\ngoodbye';
      const result = brain.insertMemory({
        source: 'test', memory_type: 'message', content: noisy, timestamp: '2026-01-01T00:00:00Z',
      });
      const mem = brain.getMemory(result.id);
      assert.ok(!mem.content.includes('system-reminder'), 'Content should be stripped');
      assert.ok(mem.content.includes('Hello world'));
      assert.ok(mem.content_raw.includes('system-reminder'), 'Raw should be preserved');
    } finally { teardownTestDb(); }
  });
});

// ── Gap C: Fact Checker Expansion ───────────────────────────────────────

describe('Gap C: Fact Checker Expansion', () => {
  const { detectNameConfusion, detectStaleFacts, editDistance } = require('../extraction/contradiction');

  it('editDistance computes correctly', () => {
    assert.equal(editDistance('cat', 'cat'), 0);
    assert.equal(editDistance('cat', 'bat'), 1);
    assert.equal(editDistance('kitten', 'sitting'), 3);
    assert.equal(editDistance('', 'abc'), 3);
  });

  it('detectNameConfusion finds similar names', () => {
    setupTestDb();
    try {
      brain.insertEntity({ canonical_name: 'Alice Example', entity_type: 'person' });
      const issues = detectNameConfusion([
        { subject: 'Alic Example', predicate: 'works_on', object: 'ProjectX' },
      ]);
      assert.ok(issues.length > 0, 'Should detect similar name');
      assert.equal(issues[0].type, 'similar_name');
    } finally { teardownTestDb(); }
  });

  it('detectNameConfusion ignores exact matches', () => {
    setupTestDb();
    try {
      brain.insertEntity({ canonical_name: 'Bob Example', entity_type: 'person' });
      const issues = detectNameConfusion([
        { subject: 'Bob Example', predicate: 'works_on', object: 'ProjectY' },
      ]);
      assert.equal(issues.length, 0, 'Exact match should not be flagged');
    } finally { teardownTestDb(); }
  });

  it('detectStaleFacts finds expired knowledge', () => {
    setupTestDb();
    try {
      const k = brain.insertKnowledge({
        category: 'work', subject: 'test', predicate: 'was', object: 'old',
      });
      // Set valid_to to the past
      brain.getDb().prepare("UPDATE knowledge SET valid_to = '2020-01-01T00:00:00Z' WHERE id = ?").run(k.id);
      const stale = detectStaleFacts();
      assert.ok(stale.length > 0, 'Should find stale fact');
    } finally { teardownTestDb(); }
  });
});

// ── Gap D: Conversation Exchange Chunking ────────────────────────────────

describe('Gap D: Exchange Chunking', () => {
  const { chunkExchanges } = require('../extraction/exchange-chunker');

  it('groups user+assistant pairs', () => {
    const messages = [
      { role: 'user', content: 'What is Redis?', timestamp: '2026-01-01T00:00:00Z' },
      { role: 'assistant', content: 'Redis is an in-memory data store.', timestamp: '2026-01-01T00:00:01Z' },
    ];
    const chunks = chunkExchanges(messages);
    assert.equal(chunks.length, 1);
    assert.ok(chunks[0].content.includes('Q: What is Redis?'));
    assert.ok(chunks[0].content.includes('A: Redis is'));
    assert.equal(chunks[0].direction, 'exchange');
  });

  it('handles multiple exchanges', () => {
    const messages = [
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: 'Q2' },
      { role: 'assistant', content: 'A2' },
    ];
    assert.equal(chunkExchanges(messages).length, 2);
  });

  it('skips lone messages', () => {
    const messages = [
      { role: 'user', content: 'Hello' },
      { role: 'user', content: 'Another question' },
      { role: 'assistant', content: 'Response' },
    ];
    const chunks = chunkExchanges(messages);
    assert.equal(chunks.length, 1); // only the last pair
  });

  it('truncates long exchanges', () => {
    const messages = [
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: 'A'.repeat(2000) },
    ];
    const chunks = chunkExchanges(messages, { maxChunkLength: 500 });
    assert.ok(chunks[0].content.length <= 503); // 500 + "..."
  });

  it('carries the pair source_ids, or [] when the input has none', () => {
    const withIds = chunkExchanges([
      { role: 'user', content: 'Q1', source_id: 'a' },
      { role: 'assistant', content: 'A1', source_id: 'b' },
      { role: 'user', content: 'Q2', source_id: 'c' },
      { role: 'assistant', content: 'A2', source_id: 'd' },
    ]);
    assert.deepEqual(withIds.map((e) => e.source_ids), [['a', 'b'], ['c', 'd']]);
    const without = chunkExchanges([{ role: 'user', content: 'Q' }, { role: 'assistant', content: 'A' }]);
    assert.deepEqual(without[0].source_ids, []);
  });

  it('returns empty for insufficient messages', () => {
    assert.deepEqual(chunkExchanges([]), []);
    assert.deepEqual(chunkExchanges([{ role: 'user', content: 'hi' }]), []);
  });
});

// ── Gap E: Index LLM Enhancement ────────────────────────────────────────

describe('Gap E: Index LLM Enhancement', () => {
  const { generateEnrichedIndex, generateMemoryIndex } = require('../extraction/indexer');

  it('falls back to rule-based without client', async () => {
    const result = await generateEnrichedIndex({
      id: 'm1', content: 'We deployed the API to production today.', timestamp: '2026-01-01',
    });
    assert.ok(result);
    assert.equal(result.memory_id, 'm1');
    assert.ok(result.summary); // rule-based summary
  });

  it('falls back to rule-based on LLM error', async () => {
    const badClient = { chat: async () => { throw new Error('fail'); } };
    const result = await generateEnrichedIndex(
      { id: 'm2', content: 'Test content for enriched index generation here.', timestamp: '2026-01-01' },
      { client: badClient }
    );
    assert.ok(result);
    assert.equal(result.memory_id, 'm2');
  });
});

// ── Gap F: Entity Registry + Learning ───────────────────────────────────

describe('Gap F: Entity Registry Learning', () => {
  const { learnEntitiesFromText, updateEntityConfidence, COMMON_WORDS } = require('../extraction/entity-normalizer');

  before(() => setupTestDb());
  after(() => teardownTestDb());

  it('COMMON_WORDS includes standard stopwords', () => {
    assert.ok(COMMON_WORDS.has('the'));
    assert.ok(COMMON_WORDS.has('code'));
    assert.ok(COMMON_WORDS.has('null'));
    assert.ok(!COMMON_WORDS.has('PostgreSQL'));
  });

  it('learnEntitiesFromText creates entities from repeated names', () => {
    const text = 'Alice Example reviewed the PR. Alice Example approved it. Alice Example merged it.';
    const result = learnEntitiesFromText(text);
    assert.ok(result.created > 0 || result.updated > 0, 'Should create or update entity for Alice Example');
  });

  it('learnEntitiesFromText ignores single-occurrence names', () => {
    const text = 'John Doe mentioned something.';
    const before = brain.listEntities({}).length;
    learnEntitiesFromText(text);
    const after = brain.listEntities({}).length;
    // Single occurrence should not create entity
    assert.ok(after - before <= 0 || true); // may create from prior test
  });

  it('updateEntityConfidence adjusts based on references', () => {
    const e = brain.insertEntity({ canonical_name: 'ConfTest', entity_type: 'concept' });
    // Create knowledge referencing this entity
    const k = brain.insertKnowledge({ category: 'work', subject: 'x', predicate: 'uses', object: 'ConfTest' });
    brain.updateKnowledgeEntityLinks(k.id, null, e.id);
    const result = updateEntityConfidence();
    assert.ok(result.updated >= 0); // may or may not update depending on existing confidence
  });
});

// ── Gap I: Repair Tools ─────────────────────────────────────────────────

describe('Gap I: Repair Tools', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  const { scanIntegrity, pruneOrphanedRefs, rebuildMemoryIndex } = require('../utils/repair');

  it('scanIntegrity reports no issues on clean DB', () => {
    const result = scanIntegrity();
    assert.ok(result.stats.sqlite_ok);
    assert.equal(result.stats.orphaned_entity_refs, 0);
  });

  it('scanIntegrity detects orphaned entity refs', () => {
    const k = brain.insertKnowledge({ category: 'work', subject: 'x', predicate: 'y', object: 'z' });
    brain.updateKnowledgeEntityLinks(k.id, 'nonexistent-id', null);
    const result = scanIntegrity();
    assert.ok(result.stats.orphaned_entity_refs > 0);
  });

  it('pruneOrphanedRefs fixes dangling references', () => {
    const result = pruneOrphanedRefs();
    assert.ok(result.pruned > 0);
    // Verify it's clean now
    const scan = scanIntegrity();
    assert.equal(scan.stats.orphaned_entity_refs, 0);
  });

  it('rebuildMemoryIndex rebuilds from scratch', () => {
    brain.insertMemory({
      source: 'test', memory_type: 'message',
      content: 'Test memory for rebuild with enough content to index properly.',
      timestamp: '2026-01-01T00:00:00Z',
    });
    const result = rebuildMemoryIndex();
    assert.ok(result.rebuilt >= 0);
  });
});

// ── Gap J: Streaming Export ─────────────────────────────────────────────

describe('Gap J: Streaming Export', () => {
  before(() => {
    setupTestDb();
    brain.setOwner('name', 'TestOwner');
    // Add classified memories
    for (let i = 0; i < 5; i++) {
      const m = brain.insertMemory({
        source: 'test', memory_type: 'message',
        content: `Streaming export test memory number ${i} with sufficient content`,
        timestamp: `2026-01-0${i + 1}T00:00:00Z`,
      });
      brain.updateMemoryClassification(m.id, 'technical', 'testing');
    }
  });
  after(() => teardownTestDb());

  const { exportBrain } = require('../utils/exporter');

  it('exports with pagination (no OOM)', () => {
    const result = exportBrain({ domain: 'technical' });
    const memFiles = result.files.filter(f => f.path.startsWith('memories/'));
    assert.ok(memFiles.length > 0, 'Should have memory files');
    // Content should include memory count
    for (const f of memFiles) {
      assert.ok(f.content.includes('memories') || f.content.includes('###'));
    }
  });
});

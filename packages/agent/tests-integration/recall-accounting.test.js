'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const brain = require('../brain');
const {
  recallReceiptId,
  recalledMemoryIds,
  scheduleMemoryRecall,
} = require('../memory/recall-accounting');

test('recall accounting selects only bounded journal and diary memory ids', () => {
  const rows = [
    { id: 'journal', memory_type: 'coding_journal' },
    { memory_id: 'segment', memory_type: 'coding_journal_segment' },
    { id: 'diary', memory_type: 'agent_diary' },
    { id: 'ordinary', memory_type: 'email' },
    { id: 'journal', memory_type: 'coding_journal' },
  ];
  assert.deepEqual(recalledMemoryIds(rows), ['journal', 'segment', 'diary']);
  assert.equal(
    recallReceiptId('search_memories', ['journal'], 120_000),
    recallReceiptId('search_memories', ['journal'], 179_999),
  );
  assert.notEqual(
    recallReceiptId('search_memories', ['journal'], 120_000),
    recallReceiptId('search_memories', ['journal'], 180_000),
  );
});

test('a journal returned by MCP recall survives the stale archive cutoff', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-recall-accounting-'));
  try {
    brain.initDb(path.join(dir, 'brain.db'));
    const inserted = brain.insertMemory({
      source: 'memda-coding', source_id: 'recalled-journal', memory_type: 'coding_journal',
      content: 'recalled evidence', metadata: '{}', timestamp: '2026-05-01T00:00:00.000Z',
    });
    const client = {
      markMemoriesRecalled(ids) {
        return Promise.resolve({ touched: brain.touchMemories(ids) });
      },
    };
    const recall = scheduleMemoryRecall([
      { id: inserted.id, memory_type: 'coding_journal' },
    ], { client, toolName: 'search_memories', nowMs: Date.parse('2026-07-16T00:00:00Z') });
    assert.equal(recall.scheduled, true);
    await recall.promise;

    const cutoff = '2026-06-16T00:00:00.000Z';
    assert.deepEqual(brain.listStaleUnrecalledJournals(cutoff, { limit: 100 }), []);
    assert.equal(brain.archiveMemoryIfUnrecalled(inserted.id, {
      cutoff, archivedAt: '2026-07-16T00:00:00.000Z', reason: 'unrecalled_30d',
    }), null);
    assert.equal(brain.getMemory(inserted.id).archived_at, null);
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

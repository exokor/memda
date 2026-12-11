const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { createSessionIngestService } = require('../memory/session-ingest-service');
const { SourceAdapterBase } = require('../sources/base');
const {
  replaySource,
  scanIntegrity,
  scanMemoryIndexIntegrity,
  scanSourceIntegrity,
} = require('../utils/repair');

let testDir;

function writeJsonl(filePath, events) {
  fs.writeFileSync(filePath, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
}

describe('source memory repair and privacy hardening', () => {
  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repair-source-'));
    brain.initDb(path.join(testDir, 'brain.db'));
  });

  afterEach(() => {
    try { brain.closeDb(true); } catch {}
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('detects missing source metadata and missing source index rows', () => {
    const inserted = brain.insertMemory({
      source: 'codex-jsonl',
      source_id: 'codex:repair:u1:message',
      memory_type: 'coding_session_user_message',
      content: 'Repair scan should flag this coding memory without raw source metadata.',
      metadata: JSON.stringify({ sourceId: 'codex:repair' }),
      timestamp: '2026-04-29T10:00:00.000Z',
    });
    assert.ok(inserted);

    const sourceScan = scanSourceIntegrity({ sourceId: 'codex:repair' });
    assert.ok(sourceScan.issues.some((issue) => issue.type === 'source_missing_raw_ref'));

    const indexScan = scanMemoryIndexIntegrity();
    assert.ok(indexScan.issues.some((issue) => issue.type === 'memory_index_missing' && issue.ids.includes(inserted.id)));

    const full = scanIntegrity();
    assert.ok(full.stats.source_issues >= 1);
    assert.ok(full.stats.memory_index_issues >= 1);
  });

  it('detects orphaned source index rows', () => {
    brain.insertMemoryIndex({
      memory_id: 'missing-memory-id',
      summary: 'orphaned index row',
      key_topics: JSON.stringify(['orphaned']),
      timestamp: '2026-04-29T10:00:00.000Z',
    });

    const scan = scanMemoryIndexIntegrity();
    assert.ok(scan.issues.some((issue) => issue.type === 'memory_index_orphan'));
  });

  it('rejects source privacy downgrades on re-ingest', async () => {
    // Coding transcripts no longer ingest through Memda, so the generic branch is driven
    // by a stub plaintext-style source adapter injected through the registry seam.
    class StubNoteAdapter extends SourceAdapterBase {
      static schema = {
        adapterId: 'note-stub', version: '1.0.0', supportsIncremental: false,
        defaultPrivacyClass: 'pii_potential', declaredTransformations: [], fields: {},
      };

      async *ingest({ source }) {
        yield {
          type: 'memory_record', sourceId: source.sourceId, sourceFile: source.uri, itemId: 'n1',
          memoryType: 'note', role: 'user', content: 'Sensitive local note',
          timestamp: '2026-04-29T10:00:01.000Z', privacyClass: source.privacyClass, metadata: {},
        };
      }
    }
    const service = createSessionIngestService({
      brain,
      registry: { instantiate: (id) => (id === 'note-stub' ? new StubNoteAdapter() : null) },
    });
    const source = {
      adapterId: 'note-stub',
      uri: path.join(testDir, 'note.txt'),
      sourceFile: path.join(testDir, 'note.txt'),
      sourceId: 'note:privacy-downgrade',
    };

    const first = await service.ingestSource({ ...source, privacyClass: 'sensitive' });
    assert.equal(first.inserted, 1);

    const second = await service.ingestSource({ ...source, privacyClass: 'internal' });
    assert.equal(second.inserted, 0);
    assert.equal(second.rejected, 1);
    assert.match(second.diagnostics[0].message, /privacy downgrade/);
  });

  it('repairing a coding source resets the CTM subscriber to a fresh snapshot walk instead of re-parsing', async () => {
    const { readSubscriberState, STATE_KEY } = require('../memory/conversation-subscriber');
    const filePath = path.join(testDir, 'codex.jsonl');
    writeJsonl(filePath, [{ type: 'response_item', payload: { item: { id: 'u1', role: 'user', content: 'x' } } }]);
    brain.setKv(STATE_KEY, JSON.stringify({
      epoch: 'e1', event_cursor: 5, delete_cursor: 2,
      bootstrap: { state: 'done', after_key: '', started_event_id: 5, started_delete_id: 2 },
    }));

    assert.equal(readSubscriberState(brain).bootstrap.state, 'done');
    const result = await replaySource({ adapterId: 'codex-jsonl', uri: filePath, sourceId: 'codex:repair', dryRun: false });
    assert.equal(result.resetSubscriberBootstrap, true);
    assert.equal(result.inserted, 0);
    assert.equal(readSubscriberState(brain).bootstrap.state, 'pending');
    assert.equal(brain.listMemories({ source: 'codex-jsonl' }).length, 0, 'no memory row was written');
  });

  it('replays a source adapter in dry-run repair mode', async () => {
    const filePath = path.join(testDir, 'codex.jsonl');
    writeJsonl(filePath, [
      {
        type: 'response_item',
        timestamp: '2026-04-29T10:00:01.000Z',
        payload: { item: { id: 'u1', role: 'user', content: 'Rebuild source adapter replay' } },
      },
    ]);

    const result = await replaySource({
      adapterId: 'codex-jsonl',
      uri: filePath,
      sourceId: 'codex:repair-replay',
      dryRun: true,
    });
    assert.equal(result.dryRun, true);
    assert.equal(result.sourceId, 'codex:repair-replay');
    assert.ok(result.memoryRecords >= 1);
  });
});

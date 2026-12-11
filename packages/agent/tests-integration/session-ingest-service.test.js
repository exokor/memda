'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSessionIngestService, toBrainMemory } = require('../memory/session-ingest-service');
const { SourceAdapterBase } = require('../sources/base');

// A plaintext-style source adapter: the generic (non-coding) branch of the service still ingests it.
class StubPlaintextAdapter extends SourceAdapterBase {
  static schema = {
    adapterId: 'plaintext-stub',
    version: '1.0.0',
    supportsIncremental: false,
    defaultPrivacyClass: 'pii_potential',
    declaredTransformations: [],
    fields: {},
  };

  async *ingest({ source }) {
    yield {
      type: 'memory_record',
      sourceId: source.sourceId,
      sourceFile: source.uri,
      itemId: 'note-1',
      memoryType: 'note',
      role: 'user',
      content: 'A plain note',
      timestamp: '2026-04-29T10:00:00.000Z',
      privacyClass: source.privacyClass,
      metadata: {},
    };
  }
}

const stubRegistry = { instantiate: (id) => (id === 'plaintext-stub' ? new StubPlaintextAdapter() : null) };

describe('session ingest service', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-ingest-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // CTM is the only coding-transcript parser.
  for (const adapterId of ['claude-code-jsonl', 'codex-jsonl', 'gemini-jsonl', 'opencode-jsonl', 'memda-jsonl']) {
    it(`refuses ${adapterId} with CODING_SESSION_INGEST_RETIRED before reading the file, dry run or not`, async () => {
      const fakeBrain = createFakeBrain();
      const service = createSessionIngestService({ brain: fakeBrain });
      for (const dryRun of [false, true]) {
        await assert.rejects(
          service.ingestSource({ adapterId, uri: path.join(tmpDir, 'missing.jsonl'), sourceId: 'x:retired' }, { dryRun }),
          (err) => err.code === 'CODING_SESSION_INGEST_RETIRED'
            && /CTM change feed/.test(err.message),
        );
      }
      assert.equal(fakeBrain.memories.length, 0);
    });
  }

  it('ingests a non-coding source through the generic memory branch', async () => {
    const fakeBrain = createFakeBrain();
    const service = createSessionIngestService({ brain: fakeBrain, registry: stubRegistry });
    const result = await service.ingestSource({
      adapterId: 'plaintext-stub',
      uri: path.join(tmpDir, 'note.txt'),
      sourceId: 'plain:note',
    });

    assert.equal(result.inserted, 1);
    assert.equal(fakeBrain.memories.length, 1);
    assert.equal(fakeBrain.memories[0].source, 'plaintext-stub');
    assert.equal(fakeBrain.memories[0].source_id, 'plain:note:note-1');
    assert.equal(fakeBrain.projections.length, 0);
  });

  it('enforces privacy floor before writing memory records', async () => {
    const fakeBrain = createFakeBrain();
    const service = createSessionIngestService({ brain: fakeBrain, registry: stubRegistry });
    const result = await service.ingestSource({
      adapterId: 'plaintext-stub',
      uri: path.join(tmpDir, 'note.txt'),
      sourceId: 'plain:private',
      privacyClass: 'secrets_possible',
    }, { privacyFloor: 'pii_potential' });

    assert.equal(result.inserted, 0);
    assert.equal(result.rejected, 1);
    assert.equal(fakeBrain.memories.length, 0);
  });

  it('dry run parses a non-coding source and writes nothing', async () => {
    const fakeBrain = createFakeBrain();
    const service = createSessionIngestService({ brain: fakeBrain, registry: stubRegistry });
    const result = await service.ingestSource({
      adapterId: 'plaintext-stub', uri: path.join(tmpDir, 'note.txt'), sourceId: 'plain:dry',
    }, { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.memoryRecords, 1);
    assert.equal(fakeBrain.memories.length, 0);
  });

  it('maps individual records to existing brain memory shape', () => {
    const mapped = toBrainMemory({
      sourceId: 's',
      sourceFile: '/tmp/s.jsonl',
      itemId: 'i',
      role: 'assistant',
      memoryType: 'coding_session_assistant_message',
      content: 'done',
      contentRaw: 'done',
      transforms: ['newline_normalize'],
      ingestMode: 'whole_record',
      privacyClass: 'internal',
      timestamp: '2026-04-29T10:00:00.000Z',
      metadata: { cwd: '/repo', gitBranch: 'main' },
    }, 'memda-jsonl');

    assert.equal(mapped.source, 'memda-jsonl');
    assert.equal(mapped.source_id, 's:i');
    assert.equal(mapped.direction, 'observed');
    assert.equal(mapped.subject, 'main');
    assert.ok(JSON.parse(mapped.metadata).transforms.includes('newline_normalize'));
  });

  function createFakeBrain() {
    const seen = new Map();
    const memories = [];
    const projections = [];
    return {
      memories,
      projections,
      commitConversationProjectionV2(items) {
        let inserted = 0;
        let corrected = 0;
        for (const item of items) {
          const previous = seen.get(item.stableKey);
          if (!previous) {
            seen.set(item.stableKey, item.text);
            projections.push(item);
            inserted += 1;
          } else if (previous !== item.text) {
            seen.set(item.stableKey, item.text);
            const index = projections.findIndex((candidate) => candidate.stableKey === item.stableKey);
            projections[index] = item;
            corrected += 1;
          }
        }
        return {
          result: inserted ? 'new' : (corrected ? 'corrected' : 'noop'),
          inserted,
          corrected,
          placementChanged: 0,
          metadataChanged: 0,
        };
      },
      insertMemory(memory) {
        memories.push(memory);
        return { id: `m${memories.length}` };
      },
    };
  }
});

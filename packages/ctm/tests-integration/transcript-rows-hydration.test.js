'use strict';

// Proves the row read path is LOSSLESS: a message larger than the inline row cap is
// bounded in the stored row, but hydratePageMessages re-reads the source JSONL by byte
// offset and restores the FULL content — so reviewing history via rows shows complete
// messages, identical to the blob/JSONL path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const TS = require('../lib/transcript-store');
const { hydratePageMessages } = require('../lib/jsonl-range-reader');
const tempDb = require('../tests/helpers/temp-db');

function withTempDb(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  try {
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
    TS.ensureTranscriptTables(dbModule.getDb());
    return fn({ dir, db: dbModule.getDb() });
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const line = (row) => `${JSON.stringify(row)}\n`;

function ingestToEof(db, options, maxSlices = 100) {
  let result;
  let slices = 0;
  do {
    result = TS.ingestJsonlFile(db, options);
    slices += 1;
  } while (result.partial && slices < maxSlices);
  assert.equal(result?.partial || false, false, `ingest did not converge within ${maxSlices} slices`);
  return result;
}

test('row read path is lossless: hydration restores a message larger than the inline cap', () => {
  withTempDb('ctm-hydrate-', ({ dir, db }) => {
    const bigText = `head-${'X'.repeat(384 * 1024)}-tail`;
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file,
      line({ type: 'user', timestamp: '2026-06-06T10:00:00.000Z', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }) +
      line({ type: 'assistant', timestamp: '2026-06-06T10:00:01.000Z', parentUuid: 'p', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: bigText }] } }));

    ingestToEof(db, { filePath: file, agentSessionId: 's', ctmSessionId: 'ctm', provider: 'claude' });

    const page = TS.getSessionMessagesPage(db, ['ctm'], { offset: 0, limit: 10 });
    // The stored row is a bounded head/tail preview with an explicit recovery marker.
    const rowAsst = page.messages.find(m => m.role === 'assistant');
    assert.match(rowAsst.text, /content omitted; load full content to view/);
    assert.match(rowAsst.text, /^head-/);
    assert.match(rowAsst.text, /-tail$/);
    assert.ok(Buffer.byteLength(rowAsst.text, 'utf8') <= 256 * 1024);

    // Hydration restores the FULL message from the JSONL byte offset.
    const full = hydratePageMessages(page._rows, page.messages);
    const fullAsst = full.find(m => m.role === 'assistant');
    assert.ok(fullAsst, 'assistant message hydrated');
    const fullText = String(fullAsst.text || fullAsst.content || '');
    assert.equal(fullText, bigText, 'hydrated text is byte-identical to the source message');
    assert.ok(!fullText.includes('content omitted'), 'hydrated text is not the inline preview');
  });
});

test('hydration falls back to lightweight rows when the source file is gone (no throw)', () => {
  withTempDb('ctm-hydrate-fallback-', ({ dir, db }) => {
    const file = path.join(dir, 'gone.jsonl');
    fs.writeFileSync(file,
      line({ type: 'user', timestamp: '2026-06-06T10:00:00.000Z', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }));
    ingestToEof(db, { filePath: file, agentSessionId: 's2', ctmSessionId: 'ctm2', provider: 'claude' });
    const page = TS.getSessionMessagesPage(db, ['ctm2'], { offset: 0, limit: 10 });
    fs.rmSync(file); // simulate the JSONL having been moved/deleted
    const full = hydratePageMessages(page._rows, page.messages);
    assert.deepEqual(full.map(m => m.text), page.messages.map(m => m.text), 'degrades to the row text, never throws');
  });
});

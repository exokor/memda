'use strict';

/*
 * Proof that
 * IMessageAdapter.reconcile() flows unsends/edits through loops/ingest.js's
 * runOnce() into the two new owner RPCs (ingestTombstoneMemory /
 * ingestUpdateMemoryContent), never deleting a memory row and never
 * duplicating exchange rows.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain.js');
const ingest = require('../loops/ingest');
const IMessageAdapter = require('../adapters/imessage');
const reader = require('../lib/imessage/chat-db-reader');
const { buildChatDbFixture } = require('../tests/fixtures/imessage-chat-db');
const { encodeSummaryInfoForTest } = require('../tests/fixtures/bplist-encoder-for-test');
const { encodeAttributedBodyForTest } = require('../lib/imessage/typedstream-text');

let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-adapter-reconcile-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: db may already be closed by a prior test */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function getMemoryBySourceId(sourceId) {
  return brain.getDb().prepare('SELECT * FROM memories WHERE source = ? AND source_id = ?').get('imessage', sourceId);
}

describe('IMessageAdapter.reconcile() -> ingest.runOnce', () => {
  describe('unsend tombstones the memory without deleting the row', () => {
    let dbPath;
    let chatDb;
    let adapter;

    before(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-reconcile-5a-'));
      const rows = [{ rowid: 1, guid: 'unsend-guid-1', text: 'oops sent this', date: 700000000, handle_id: 1, chatRowid: 10 }];
      const chats = [{ rowid: 10, guid: 'chat-5a', chat_identifier: '+15555550100', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550100', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      chatDb = built.db;
      dbPath = built.dbPath;

      adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      adapter.name = 'imessage-ac5a';
      await ingest.runOnce([adapter]); // tick 1: plain ingest

      const before_ = getMemoryBySourceId('unsend-guid-1');
      assert.ok(before_, 'row must be ingested before the unsend');
      assert.equal(before_.content, 'oops sent this');

      // Simulate an unsend: date_edited set, is_empty=1, text/attributedBody cleared.
      chatDb.prepare('UPDATE message SET date_edited = ?, is_empty = 1, attributedBody = NULL, text = NULL WHERE ROWID = 1')
        .run(900000000000000000);

      await ingest.runOnce([adapter]); // tick 2: poll sees 0 new rows, reconcile tombstones
    });

    after(() => { adapter.close(); chatDb.close(); });

    it('content becomes [unsent], metadata.unsent=1, importance=0, row still present', () => {
      const m = getMemoryBySourceId('unsend-guid-1');
      assert.ok(m, 'the memory row must still exist -- never deleted');
      assert.equal(m.content, '[unsent]');
      const metadata = JSON.parse(m.metadata);
      assert.equal(metadata.unsent, 1);
      assert.equal(m.importance, 0);
    });
  });

  describe('an edit rewrites content from message_summary_info', () => {
    let dbPath;
    let chatDb;
    let adapter;

    before(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-reconcile-5b-'));
      const rows = [{ rowid: 1, guid: 'edit-guid-1', text: 'original text', date: 700000000, handle_id: 1, chatRowid: 10 }];
      const chats = [{ rowid: 10, guid: 'chat-5b', chat_identifier: '+15555550111', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550111', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      chatDb = built.db;
      dbPath = built.dbPath;

      adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      adapter.name = 'imessage-ac5b';
      await ingest.runOnce([adapter]); // tick 1: plain ingest

      const before_ = getMemoryBySourceId('edit-guid-1');
      assert.ok(before_, 'row must be ingested before the edit');

      const typedstream = encodeAttributedBodyForTest('edited text');
      const summaryInfo = encodeSummaryInfoForTest(typedstream);
      chatDb.prepare('UPDATE message SET date_edited = ?, message_summary_info = ? WHERE ROWID = 1')
        .run(900000000000000000, summaryInfo);

      await ingest.runOnce([adapter]); // tick 2: poll sees 0 new rows, reconcile rewrites content
    });

    after(() => { adapter.close(); chatDb.close(); });

    it("content equals the ec['0'] entry's decoded text; metadata.edited=true; extraction_status=pending", () => {
      const m = getMemoryBySourceId('edit-guid-1');
      assert.ok(m, 'the memory row must still exist');
      assert.equal(m.content, 'edited text');
      const metadata = JSON.parse(m.metadata);
      assert.equal(metadata.edited, true);
      assert.equal(m.extraction_status, 'pending');
    });
  });

  describe('idempotent re-scan is a true no-op', () => {
    it('re-scanning an already-applied edit does not reset extraction_status or touch content', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-reconcile-5e-edit-'));
      const rows = [{ rowid: 1, guid: 'edit-guid-5e', text: 'original', date: 700000000, handle_id: 1, chatRowid: 10 }];
      const chats = [{ rowid: 10, guid: 'chat-5e', chat_identifier: '+15555550144', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550144', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      const chatDb = built.db;
      const adapter = new IMessageAdapter({ dbPath: built.dbPath, platform: 'darwin', reader });
      adapter.name = 'imessage-ac5e-edit';
      try {
        await ingest.runOnce([adapter]); // tick 1: plain ingest

        const typedstream = encodeAttributedBodyForTest('edited once');
        const summaryInfo = encodeSummaryInfoForTest(typedstream);
        chatDb.prepare('UPDATE message SET date_edited = ?, message_summary_info = ? WHERE ROWID = 1')
          .run(900000000000000000, summaryInfo);

        await ingest.runOnce([adapter]); // tick 2: reconcile applies the edit
        const afterEdit = getMemoryBySourceId('edit-guid-5e');
        assert.equal(afterEdit.content, 'edited once');
        assert.equal(afterEdit.extraction_status, 'pending');

        // Simulate the think loop having already extracted this memory.
        brain.getDb().prepare("UPDATE memories SET extraction_status = 'done' WHERE id = ?").run(afterEdit.id);

        // Fixture unchanged from tick 2 -- the trailing rescan window re-selects
        // the same edited row again.
        await ingest.runOnce([adapter]); // tick 3: no-op re-scan

        const afterRescan = getMemoryBySourceId('edit-guid-5e');
        assert.equal(afterRescan.content, 'edited once', 'content must not change on a no-op re-scan');
        assert.equal(afterRescan.extraction_status, 'done', 'an unchanged re-scan must NOT reset extraction_status back to pending');
      } finally {
        adapter.close();
        chatDb.close();
      }
    });

    it('a second ingestTombstoneMemory pass on an already-tombstoned row reports changes:0', () => {
      const { ingestTombstoneMemory } = require('../loops/brain-custom-writes');
      const id = require('node:crypto').randomUUID();
      brain.getDb().prepare(`
        INSERT INTO memories (id, source, source_id, memory_type, direction, content, importance, timestamp, ingested_at)
        VALUES (?, 'imessage', 'tombstone-guid-5e', 'message_received', 'inbound', 'will be unsent', 0.5, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
      `).run(id);

      const first = ingestTombstoneMemory('imessage', 'tombstone-guid-5e');
      assert.equal(first.changes, 1, 'first tombstone pass must write');

      const second = ingestTombstoneMemory('imessage', 'tombstone-guid-5e');
      assert.equal(second.changes, 0, 'second tombstone pass on an already-tombstoned row must be a no-op');
    });
  });

  describe('100 untouched rows -> 0 reconcile RPCs, last_rescan_at still advances', () => {
    let dbPath;
    let chatDb;
    let adapter;
    let tombstoneCalls;
    let updateCalls;

    before(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-reconcile-5c-'));
      const rows = [];
      for (let i = 1; i <= 100; i++) {
        rows.push({ rowid: i, guid: `untouched-${i}`, text: `message ${i}`, date: 700000000 + i, handle_id: 1, chatRowid: 10 });
      }
      const chats = [{ rowid: 10, guid: 'chat-5c', chat_identifier: '+15555550122', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550122', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      chatDb = built.db;
      dbPath = built.dbPath;

      adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      adapter.name = 'imessage-ac5c';
      await ingest.runOnce([adapter]); // tick 1: ingest all 100, nothing edited yet

      tombstoneCalls = 0;
      updateCalls = 0;
      const originalReconcile = adapter.reconcile.bind(adapter);
      adapter.reconcile = (ctx) => originalReconcile({
        tombstone: (...args) => { tombstoneCalls += 1; return ctx?.tombstone?.(...args); },
        updateContent: (...args) => { updateCalls += 1; return ctx?.updateContent?.(...args); },
      });
    });

    after(() => { adapter.close(); chatDb.close(); });

    it('issues 0 tombstone/update RPCs and persists an advanced last_rescan_at', async () => {
      const cpBefore = brain.getCheckpoint('ingest:imessage-ac5c');
      const rescanBefore = cpBefore ? JSON.parse(cpBefore.metadata || '{}').last_rescan_at : null;

      await ingest.runOnce([adapter]); // tick 2: poll sees 0 new rows, reconcile scans 100 untouched rows

      assert.equal(tombstoneCalls, 0, 'no row was edited or unsent -- 0 tombstone RPCs');
      assert.equal(updateCalls, 0, '0 update RPCs');

      const cpAfter = brain.getCheckpoint('ingest:imessage-ac5c');
      assert.ok(cpAfter, 'checkpoint must exist');
      const metadata = JSON.parse(cpAfter.metadata);
      assert.ok(metadata.last_rescan_at, 'last_rescan_at must be persisted in checkpoint metadata');
      if (rescanBefore) assert.ok(metadata.last_rescan_at >= rescanBefore, 'last_rescan_at must advance (or stay current) across ticks');
    });
  });

  describe('exchange-row count is unchanged across 5 reconcile ticks', () => {
    let dbPath;
    let chatDb;
    let adapter;

    before(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-reconcile-5d-'));
      const rows = [
        { rowid: 1, guid: 'exch-guid-1', text: 'are you free later', date: 700000000, is_from_me: 1, handle_id: 1, chatRowid: 10 },
        { rowid: 2, guid: 'exch-guid-2', text: 'yes after 5', date: 700000100, is_from_me: 0, handle_id: 1, chatRowid: 10, thread_originator_guid: 'exch-guid-1' },
      ];
      const chats = [{ rowid: 10, guid: 'chat-5d', chat_identifier: '+15555550133', display_name: 'chat-5d', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550133', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      chatDb = built.db;
      dbPath = built.dbPath;

      adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      adapter.name = 'imessage-ac5d';
      await ingest.runOnce([adapter]); // tick 1: ingest + exchange-chunk the pair
    });

    after(() => { adapter.close(); chatDb.close(); });

    it('5 more reconcile-only ticks add 0 exchange rows', async () => {
      const countExchanges = () => brain.getDb()
        .prepare("SELECT COUNT(*) AS n FROM memories WHERE memory_type = 'exchange' AND source_channel = 'chat-5d'")
        .get().n;

      const before_ = countExchanges();
      for (let i = 0; i < 5; i++) {
        // eslint-disable-next-line no-await-in-loop
        await ingest.runOnce([adapter]);
      }
      const after_ = countExchanges();
      assert.equal(after_, before_, 'exchange row count must not grow across reconcile-only ticks');
    });
  });
});

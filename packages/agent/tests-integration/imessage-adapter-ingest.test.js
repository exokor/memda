'use strict';

/*
 * The iMessage memory-source contracts + load meta-test —
 * end-to-end proof that adapters/imessage.js flows real chat.db rows through
 * loops/ingest.js's existing chunked-transaction path into the brain, exactly
 * as the "Slack adapter is dead code" finding says no adapter
 * had ever proven before.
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
const { closePollAdapters } = require('../lib/scheduler-worker-jobs');

let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-adapter-ingest-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: db may already be closed by a prior test */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Builds `count` plain, fully-eligible messages (no tapbacks/unsends/OTP/junk
// chat) so a fixture's row count == its eligible/memory count exactly, which
// is what the per-tick numbers assume.
function buildPlainRows(count, { startRowid = 1, chatRowid = 10, handleId = 1, service = 'iMessage', baseDate = 700000000 } = {}) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    const rowid = startRowid + i;
    rows.push({
      rowid,
      guid: `plain-${rowid}`,
      text: `message body ${rowid}`,
      date: baseDate + rowid,
      is_from_me: i % 2,
      service,
      handle_id: handleId,
      chatRowid,
    });
  }
  return rows;
}

describe('IMessageAdapter -> ingest.runOnce', () => {
  describe('backfill batching + idempotence', () => {
    let dbPath;
    let adapter;

    before(() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-fixture-'));
      const rows = buildPlainRows(4500);
      const chats = [{ rowid: 10, guid: 'chat-backfill', chat_identifier: '+15555550100', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550100', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      built.db.close();
      dbPath = built.dbPath;
      adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      // Distinct checkpoint namespace per describe block -- ingest.js keys the
      // checkpoint on adapter.name, and every IMessageAdapter defaults to
      // 'imessage' (like backlogAdapter.name in ingest.test.js).
      adapter.name = 'imessage-ac1b';
    });

    it('ticks 1-3 insert 2000/2000/500, tick 4 inserts 0; checkpoint tracks max_rowid', async () => {
      const r1 = await ingest.runOnce([adapter]);
      assert.equal(r1.memoriesIngested, 2000);
      const r2 = await ingest.runOnce([adapter]);
      assert.equal(r2.memoriesIngested, 2000);
      const r3 = await ingest.runOnce([adapter]);
      assert.equal(r3.memoriesIngested, 500);

      const cp = brain.getCheckpoint('ingest:imessage-ac1b');
      assert.ok(cp, 'adapter checkpoint should exist');
      assert.ok(cp.last_memory_at, 'last_memory_at should be set');
      const metadata = JSON.parse(cp.metadata);
      assert.equal(metadata.max_rowid, 4500, 'checkpoint max_rowid should equal fixture max ROWID');

      const r4 = await ingest.runOnce([adapter]);
      assert.equal(r4.memoriesIngested, 0);
    });

    it('ten more ticks insert 0 memories and add 0 exchange rows', async () => {
      const before_ = brain.listMemories({ memoryType: 'exchange' }).length;
      for (let i = 0; i < 10; i++) {
        const r = await ingest.runOnce([adapter]);
        assert.equal(r.memoriesIngested, 0);
      }
      const after_ = brain.listMemories({ memoryType: 'exchange' }).length;
      assert.equal(after_, before_, 'exchange row count must not grow on empty ticks');
    });

    after(() => { adapter.close(); });
  });

  describe('loadCursor(checkpoint) on a fresh instance skips already-seen rows', () => {
    let dbPath;

    before(() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-fixture-1d-'));
      const rows = buildPlainRows(10, { startRowid: 1 });
      const chats = [{ rowid: 10, guid: 'chat-1d', chat_identifier: '+15555550111', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550111', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      built.db.close();
      dbPath = built.dbPath;
    });

    it('poll() returns [] when the saved checkpoint already covers the fixture', async () => {
      const first = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      const firstMemories = await first.poll(null, {});
      assert.equal(firstMemories.length, 10);
      const savedCheckpoint = first.cursorState();
      first.close();

      const second = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      second.loadCursor(savedCheckpoint);
      const secondMemories = await second.poll(null, {});
      assert.deepStrictEqual(secondMemories, []);
      second.close();
    });
  });

  describe('row mapping + exchange chunking', () => {
    let dbPath;
    let adapter;

    before(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-fixture-1e-'));
      const rows = [
        // outbound then inbound in the same chat -> exchange pair.
        { rowid: 1, guid: 'e-guid-1', text: 'hey are you free later', date: 700000000, is_from_me: 1, handle_id: 1, chatRowid: 20 },
        { rowid: 2, guid: 'e-guid-2', text: 'yeah after 5', date: 700000100, is_from_me: 0, handle_id: 1, chatRowid: 20, thread_originator_guid: 'e-guid-1' },
      ];
      const chats = [{ rowid: 20, guid: 'chat-e', chat_identifier: null, display_name: 'Friend Group', participantHandleRowids: [1, 2] }];
      const handles = [{ rowid: 1, id: '+15555550122', service: 'iMessage' }, { rowid: 2, id: 'friend2@example.com', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      built.db.close();
      dbPath = built.dbPath;
      adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      // Distinct checkpoint namespace -- see the block's comment above.
      adapter.name = 'imessage-ac1e';
      await ingest.runOnce([adapter]);
    });

    after(() => { adapter.close(); });

    // brain.listMemories() has no source_id filter, and this file shares one
    // brain db across every describe block (all with source='imessage'), so
    // look the row up by its unique source_id directly rather than risk
    // picking up an unrelated fixture's row via a `[m] = listMemories(...)`
    // that happens to sort first.
    function getMemoryBySourceId(sourceId) {
      return brain.getDb().prepare('SELECT * FROM memories WHERE source = ? AND source_id = ?').get('imessage', sourceId);
    }

    it('inbound row maps field-by-field', () => {
      const m = getMemoryBySourceId('e-guid-2');
      assert.ok(m, 'expected the inbound row to be ingested');
      assert.equal(m.source, 'imessage');
      assert.equal(m.source_id, 'e-guid-2');
      assert.equal(m.source_channel, 'Friend Group');
      assert.equal(m.direction, 'inbound');
      assert.equal(m.content, 'yeah after 5');
      assert.equal(m.subject, 'reply:e-guid-1');

      const participants = JSON.parse(m.participants);
      assert.ok(Array.isArray(participants));
      assert.deepStrictEqual(participants, ['+15555550122']);

      const metadata = JSON.parse(m.metadata);
      assert.equal(metadata.decode, 'text');
      assert.equal(metadata.is_group, true);
      assert.equal(metadata.reply_to_guid, 'e-guid-1');
      assert.equal(metadata.rowid, 2);
      assert.equal(metadata.edited, false);
    });

    it('outbound row maps direction/memory_type', () => {
      const m = getMemoryBySourceId('e-guid-1');
      assert.ok(m, 'expected the outbound row to be ingested');
      assert.equal(m.memory_type, 'message_sent');
      assert.equal(m.direction, 'outbound');
      assert.deepStrictEqual(JSON.parse(m.participants), ['me']);
    });

    it('exchange rows exist for the outbound-then-inbound pair', () => {
      const exchanges = brain.getDb()
        .prepare("SELECT * FROM memories WHERE memory_type = 'exchange' AND source_channel = 'Friend Group'")
        .all();
      assert.ok(exchanges.length > 0, 'expected at least one exchange row for chat-e');
    });
  });

  describe('services config filters SMS in/out', () => {
    let dbPath;

    before(() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-fixture-1f-'));
      const rows = [
        { rowid: 1, guid: 'svc-imsg-1', text: 'imessage row', date: 700000000, handle_id: 1, service: 'iMessage', chatRowid: null },
        { rowid: 2, guid: 'svc-sms-1', text: 'sms row', date: 700000100, handle_id: 2, service: 'SMS', chatRowid: null },
      ];
      const handles = [{ rowid: 1, id: '+15555550133', service: 'iMessage' }, { rowid: 2, id: '+15555550144', service: 'SMS' }];
      const built = buildChatDbFixture({ dir, rows, chats: [], handles });
      built.db.close();
      dbPath = built.dbPath;
    });

    it('services:["iMessage"] excludes the SMS row', async () => {
      const adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader, services: ['iMessage'] });
      const memories = await adapter.poll(null, {});
      adapter.close();
      assert.equal(memories.length, 1);
      assert.equal(memories[0].source_id, 'svc-imsg-1');
    });

    it('default services include both iMessage and SMS', async () => {
      const adapter = new IMessageAdapter({ dbPath: dbPath.replace('chat.db', 'chat.db'), platform: 'darwin', reader });
      // Fresh adapter instance (its own cursor at 0) reads the same fixture.
      const memories = await adapter.poll(null, {});
      adapter.close();
      const ids = memories.map(m => m.source_id).sort();
      assert.deepStrictEqual(ids, ['svc-imsg-1', 'svc-sms-1']);
    });
  });

  describe('health signal on probe failure, other adapters unaffected', () => {
    it('probeChatDb failure -> 5 polls return [], health.code=eperm, onHealth called once', async () => {
      let healthCalls = 0;
      const fakeReader = {
        DEFAULT_DB_PATH: '/fake/chat.db',
        BATCH_ROWS: 2000,
        probeChatDb: () => ({ ok: false, path: '/fake/chat.db', code: 'eperm', detail: 'permission denied' }),
        openChatDb: () => { throw new Error('should not be called'); },
        selectMessagesAfter: () => { throw new Error('should not be called'); },
        resolveText: () => ({ text: null, decode: 'none' }),
        isOtpOrShortCode: () => false,
        chatLabel: () => ({ label: 'x', isGroup: false, participants: [] }),
        appleDateToIso: () => null,
      };
      const adapter = new IMessageAdapter({
        dbPath: '/fake/chat.db',
        platform: 'darwin',
        reader: fakeReader,
        onHealth: () => { healthCalls += 1; },
      });

      for (let i = 0; i < 5; i++) {
        // eslint-disable-next-line no-await-in-loop
        const memories = await adapter.poll(null, {});
        assert.deepStrictEqual(memories, []);
      }

      assert.equal(adapter.cursorState().health.code, 'eperm');
      assert.equal(healthCalls, 1, 'onHealth must fire at most once per adapter instance');
    });

    it('a failing imessage adapter does not block a second working adapter in the same runOnce', async () => {
      const failingAdapter = new IMessageAdapter({
        dbPath: '/fake/does-not-exist-imessage.db',
        platform: 'darwin',
        reader: {
          DEFAULT_DB_PATH: '/fake/does-not-exist-imessage.db',
          BATCH_ROWS: 2000,
          probeChatDb: () => ({ ok: false, path: '/fake/does-not-exist-imessage.db', code: 'missing' }),
        },
      });
      // Distinct checkpoint namespace -- see the block's comment above.
      failingAdapter.name = 'imessage-ac1g';
      const workingAdapter = {
        name: 'ctm-like-fake',
        async poll() {
          return [{
            source: 'ctm-like', source_id: 'ctm-like-001', memory_type: 'message_received',
            direction: 'inbound', content: 'working adapter memory', timestamp: '2026-03-25T00:00:00Z',
          }];
        },
      };

      const result = await ingest.runOnce([failingAdapter, workingAdapter]);
      assert.equal(result.memoriesIngested, 1);
      const memories = brain.listMemories({ source: 'ctm-like' });
      assert.ok(memories.some(m => m.source_id === 'ctm-like-001'));
    });

    it('a hung adapter is abandoned at the per-adapter cap, the next adapter still ingests, and the late completion writes nothing', async () => {
      const hungSeen = { signal: null };
      let releaseHungPoll;
      const hungAdapter = {
        name: 'hung-ac7c',
        poll(_since, ctx) {
          hungSeen.signal = ctx && ctx.signal;
          return new Promise((resolve) => { releaseHungPoll = resolve; });
        },
      };
      const workingAdapter = {
        name: 'after-hung-ac7c',
        async poll() {
          return [{
            source: 'after-hung', source_id: 'after-hung-001', memory_type: 'message_received',
            direction: 'inbound', content: 'ingested after the hung adapter', timestamp: '2026-03-26T00:00:00Z',
          }];
        },
      };
      brain.upsertCheckpoint('ingest:hung-ac7c', { last_memory_at: '2026-01-01T00:00:00Z', metadata: JSON.stringify({ seeded: true }) });
      const before = brain.getCheckpoint('ingest:hung-ac7c');

      const result = await ingest.runOnce([hungAdapter, workingAdapter], { adapterCapMs: 1000 });
      assert.equal(result.memoriesIngested, 1, 'the second adapter ran and its item was ingested');
      assert.ok(brain.listMemories({ source: 'after-hung' }).some((m) => m.source_id === 'after-hung-001'));
      assert.equal(hungSeen.signal.aborted, true, 'the abandoned adapter is told to stop through its poll signal');
      assert.deepEqual(brain.getCheckpoint('ingest:hung-ac7c'), before, 'the hung adapter checkpoint did not advance');
      const aggregate = JSON.parse(brain.getCheckpoint('ingest').metadata);
      assert.match(aggregate.adapters['hung-ac7c'].error, /abandoned/);

      // The poll finally completes AFTER the next tick's work: it must not insert, reconcile or checkpoint.
      releaseHungPoll([{
        source: 'late-hung', source_id: 'late-hung-001', memory_type: 'message_received',
        direction: 'inbound', content: 'late result of the abandoned poll', timestamp: '2026-03-27T00:00:00Z',
      }]);
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(brain.listMemories({ source: 'late-hung' }).length, 0, 'a late poll result is never inserted');
      assert.deepEqual(brain.getCheckpoint('ingest:hung-ac7c'), before, 'a late completion never writes the checkpoint');
    });

    it('an abandoned adapter whose body is still in flight is skipped by the next tick, then runs normally once it settles', async () => {
      let pollCalls = 0;
      let releaseFirstPoll;
      const slowAdapter = {
        name: 'slow-g2',
        poll() {
          pollCalls += 1;
          if (pollCalls === 1) return new Promise((resolve) => { releaseFirstPoll = resolve; });
          return Promise.resolve([{
            source: 'slow-g2', source_id: 'slow-g2-tick3', memory_type: 'message_received',
            direction: 'inbound', content: 'tick three', timestamp: '2026-04-03T00:00:00Z',
          }]);
        },
      };
      const siblingFor = (n) => ({
        name: 'sibling-g2',
        async poll() {
          return [{
            source: 'sibling-g2', source_id: `sibling-g2-${n}`, memory_type: 'message_received',
            direction: 'inbound', content: `sibling ${n}`, timestamp: `2026-04-0${n}T00:00:00Z`,
          }];
        },
      });
      brain.upsertCheckpoint('ingest:slow-g2', { last_memory_at: '2026-01-01T00:00:00Z', metadata: JSON.stringify({ seeded: true }) });
      const seeded = brain.getCheckpoint('ingest:slow-g2');

      // Tick 1: slow adapter abandoned, sibling ingests.
      const t1 = await ingest.runOnce([slowAdapter, siblingFor(1)], { adapterCapMs: 1000 });
      assert.equal(t1.memoriesIngested, 1);
      assert.equal(pollCalls, 1);

      // Tick 2 (first poll still unreleased): no second poll, sibling still ingests, result says in flight.
      const t2 = await ingest.runOnce([slowAdapter, siblingFor(2)], { adapterCapMs: 1000 });
      assert.equal(pollCalls, 1, 'the abandoned adapter is not polled again while its previous run is in flight');
      assert.equal(t2.memoriesIngested, 1, 'the sibling still ingests');
      const agg2 = JSON.parse(brain.getCheckpoint('ingest').metadata);
      assert.match(agg2.adapters['slow-g2'].error, /previous run still in flight/);
      assert.deepEqual(brain.getCheckpoint('ingest:slow-g2'), seeded);

      // The first poll resolves late: guard() means it writes nothing.
      releaseFirstPoll([{
        source: 'late-g2', source_id: 'late-g2-001', memory_type: 'message_received',
        direction: 'inbound', content: 'late', timestamp: '2026-04-09T00:00:00Z',
      }]);
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(brain.listMemories({ source: 'late-g2' }).length, 0);
      assert.deepEqual(brain.getCheckpoint('ingest:slow-g2'), seeded);

      // Tick 3: it runs again and its checkpoint advances to tick 3's value (no stale overwrite).
      const t3 = await ingest.runOnce([slowAdapter, siblingFor(3)], { adapterCapMs: 1000 });
      assert.equal(pollCalls, 2);
      assert.equal(t3.memoriesIngested, 2);
      assert.equal(brain.getCheckpoint('ingest:slow-g2').last_memory_at, '2026-04-03T00:00:00Z');
    });
  });

  describe('close() closes the underlying db handle via closePollAdapters', () => {
    it('closePollAdapters invokes adapter.close(), which closes the fake db', async () => {
      let closed = false;
      const fakeDb = { close: () => { closed = true; } };
      const fakeReader = {
        DEFAULT_DB_PATH: '/fake/chat.db',
        BATCH_ROWS: 2000,
        probeChatDb: () => ({ ok: true, path: '/fake/chat.db', sizeBytes: 1 }),
        openChatDb: () => fakeDb,
        selectMessagesAfter: () => [],
      };
      const adapter = new IMessageAdapter({ dbPath: '/fake/chat.db', platform: 'darwin', reader: fakeReader });
      await adapter.poll(null, {}); // opens (and caches) fakeDb
      assert.equal(closed, false);

      await closePollAdapters([adapter]);
      assert.equal(closed, true, 'closePollAdapters must call adapter.close(), which closes the db handle');
    });
  });

  describe('Load meta-test: 25k rows, mixed exclusions, gaps, concurrent appends', () => {
    let dbPath;
    let expectedGuids;

    before(() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imessage-fixture-load-'));
      const rows = [];
      const eligibleGuids = new Set();
      let rowid = 1;
      const ELIGIBLE = 25000;
      let eligibleWritten = 0;
      let sinceGap = 0;
      let iteration = 0; // BUG FIX: must be independent of eligibleWritten -- rolling on
      // eligibleWritten itself froze `roll` at 0 forever whenever the first roll landed
      // in a non-incrementing branch (tapback/unsent), turning this into an infinite loop.

      while (eligibleWritten < ELIGIBLE) {
        // 40 ROWID gaps spread across the run: skip a rowid every ~625 eligible rows.
        if (sinceGap >= Math.floor(ELIGIBLE / 40) && rowid % 7 === 0) {
          rowid += 1; // gap: this rowid is simply never inserted.
          sinceGap = 0;
        }

        const roll = iteration % 100;
        iteration += 1;
        if (roll < 5) {
          // 5% tapback -- excluded by SQL filter, never a memory, cursor still advances.
          rows.push({ rowid, guid: `tapback-${rowid}`, text: 'Loved "x"', associated_message_type: 2000, date: 800000000 + rowid, handle_id: 1, chatRowid: 30 });
        } else if (roll < 7) {
          // 2% unsend -- excluded by SQL filter.
          rows.push({ rowid, guid: `unsent-${rowid}`, text: null, date_edited: 800000000 + rowid, is_empty: 1, date: 800000000 + rowid, handle_id: 1, chatRowid: 30 });
        } else {
          const guid = `load-${rowid}`;
          rows.push({ rowid, guid, text: `load message ${rowid}`, date: 800000000 + rowid, is_from_me: rowid % 2, handle_id: 1, chatRowid: 30 });
          eligibleGuids.add(guid);
          eligibleWritten += 1;
        }
        rowid += 1;
        sinceGap += 1;
      }

      // 200 late-arriving rows: higher ROWID, older date than surrounding rows.
      for (let i = 0; i < 200; i++) {
        const guid = `late-${rowid}`;
        rows.push({ rowid, guid, text: `late arrival ${i}`, date: 1, handle_id: 1, chatRowid: 30 });
        eligibleGuids.add(guid);
        rowid += 1;
      }

      const chats = [{ rowid: 30, guid: 'chat-load', chat_identifier: '+15555550199', participantHandleRowids: [1] }];
      const handles = [{ rowid: 1, id: '+15555550199', service: 'iMessage' }];
      const built = buildChatDbFixture({ dir, rows, chats, handles });
      built.db.close();
      dbPath = built.dbPath;
      expectedGuids = eligibleGuids;
    });

    it('backfills all eligible rows exactly once, respects the per-tick cap, and keeps pace under concurrent appends', async () => {
      const adapter = new IMessageAdapter({ dbPath, platform: 'darwin', reader });
      // Distinct checkpoint namespace -- see the block's comment above.
      adapter.name = 'imessage-load';
      const appendDb = new Database(dbPath);
      appendDb.pragma('journal_mode = WAL');
      let nextAppendRowid = 1_000_000;

      function appendRows(n) {
        const insertMessage = appendDb.prepare(`INSERT INTO message
          (ROWID, guid, text, date, is_from_me, service, item_type, associated_message_type, handle_id)
          VALUES (?, ?, ?, ?, 0, 'iMessage', 0, 0, 1)`);
        const insertJoin = appendDb.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (30, ?)');
        for (let i = 0; i < n; i++) {
          const rid = nextAppendRowid++;
          const guid = `append-${rid}`;
          insertMessage.run(rid, guid, `appended ${rid}`, 900000000 + rid);
          insertJoin.run(rid);
          expectedGuids.add(guid);
        }
      }

      let totalInserted = 0;
      let ticks = 0;
      const MAX_TICKS = 50;
      // Only append concurrently for a bounded number of ticks, then stop --
      // otherwise there is always 50 more unseen rows and the tick loop can
      // never observe a 0-insert steady state (the whole point of this test).
      const APPEND_TICKS = 5;
      let lastResult = { memoriesIngested: -1 };

      while (ticks < MAX_TICKS) {
        if (ticks < APPEND_TICKS) appendRows(50);
        const t0 = Date.now();
        // eslint-disable-next-line no-await-in-loop
        lastResult = await ingest.runOnce([adapter]);
        const elapsedMs = Date.now() - t0;
        // Per-tick wall time is logged, not asserted (test hygiene: wall-clock
        // deltas are inherently load-sensitive and must not gate pass/fail).
        console.log(`[imessage load meta-test] tick ${ticks}: inserted=${lastResult.memoriesIngested} elapsedMs=${elapsedMs}`);
        assert.ok(lastResult.memoriesIngested <= 2000, `per-tick insert cap violated: ${lastResult.memoriesIngested}`);
        totalInserted += lastResult.memoriesIngested;
        ticks += 1;
        if (lastResult.memoriesIngested === 0) break;
      }

      assert.equal(lastResult.memoriesIngested, 0, 'must reach a 0-insert steady state within MAX_TICKS');

      const memories = brain.listMemories({ source: 'imessage' });
      const seenGuids = memories.map(m => m.source_id);
      const seenSet = new Set(seenGuids);
      assert.equal(seenGuids.length, seenSet.size, 'every eligible guid must be present exactly once (no duplicate ingests)');
      for (const guid of expectedGuids) {
        assert.ok(seenSet.has(guid), `expected eligible guid missing: ${guid}`);
      }

      const cp = brain.getCheckpoint('ingest:imessage-load');
      const metadata = JSON.parse(cp.metadata);
      const maxRowidInDb = appendDb.prepare('SELECT MAX(ROWID) AS m FROM message').get().m;
      assert.equal(metadata.max_rowid, maxRowidInDb, 'checkpoint cursor must equal the final max ROWID');

      appendDb.close();
      adapter.close();
    });
  });
});

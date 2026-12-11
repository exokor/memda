'use strict';

// brain/inbox-store.js is the ONLY writer of
// `inbox_items` (migration 90). This drives the real store against a real SQLite
// handle created by the real migration DDL — no hand-copied schema, so a drift
// between migrations.js and the store's statements fails here.
//
// The table is created by MIGRATIONS[90] rather than brain/schema.js createTables
// (which builds ~130 sibling tables this file has no use for); the parity
// between the two DDL sites is asserted by tests-integration/migration-baseline-parity.test.js
// and tests-integration/brain.test.js's table list.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const createMigrationsModule = require('../brain/migrations.js');
const createInboxStoreModule = require('../brain/inbox-store.js');

const noop = () => {};
// brain/migrations.js takes the seven ladder helpers brain.js owns as deps; none
// of them is on migration 90's path, so noops are the honest stand-in here (the
// same deps objects tests/brain-migrations-module.test.js uses).
const migrations = createMigrationsModule({
  backfillChatMessageParents: noop,
  backfillDefaultBenchmarkProvidersForDb: noop,
  backfillOllamaCodingModelCapabilitiesForDb: noop,
  detectRuleHostHygiene: () => null,
  pruneUnsupportedCloudModelRegistryRowsForDb: noop,
  sweepModelRegistryAnomalies: noop,
  ensureMemorySourceUniqueIndex: noop,
});

let db;
let store;

function makeStore(handle) {
  return createInboxStoreModule({ getDb: () => handle });
}

function count(sql, ...params) {
  return db.prepare(sql).get(...params).n;
}

function codeOf(fn) {
  try { fn(); } catch (error) { return error.code; }
  return null;
}

before(() => {
  db = new Database(':memory:');
  migrations.MIGRATIONS[90](db);
  store = makeStore(db);
});

after(() => { db.close(); });

beforeEach(() => { db.exec('DELETE FROM inbox_items'); });

describe('inbox-store addInboxItem', () => {
  it('a second add with the same dedupeKey is a no-op that returns the first row', () => {
    const first = store.addInboxItem({ kind: 'slack_message', title: 'Ping from a teammate', dedupeKey: 'slack:C1:1' }, { now: () => 1000 });
    assert.equal(first.created, true);
    assert.match(first.item.id, /^inb_[0-9a-f]{16}$/);
    assert.equal(first.item.state, 'unread');
    assert.equal(first.item.created_at_ms, 1000);
    assert.deepEqual(first.item.payload, {});

    const second = store.addInboxItem({ kind: 'job_result', title: 'DIFFERENT title wins nothing', dedupeKey: 'slack:C1:1' }, { now: () => 2000 });
    assert.equal(second.created, false);
    assert.equal(second.item.id, first.item.id, 'both calls return the same id');
    assert.equal(second.item.title, 'Ping from a teammate', 'the stored row wins, not the replayed one');
    assert.equal(count('SELECT COUNT(*) AS n FROM inbox_items'), 1);
    assert.equal(second.item.created_at_ms, 1000, 'the original timestamps survive');
  });

  it('truncates title to 200 and body to 8,000 characters, ellipsis included', () => {
    const { item } = store.addInboxItem({
      kind: 'job_result',
      title: 'T'.repeat(250),
      body: 'B'.repeat(9000),
      dedupeKey: 'truncate:1',
    }, { now: () => 5 });
    assert.equal(item.title.length, 200);
    assert.equal(item.title.slice(-1), '…');
    assert.equal(item.title, 'T'.repeat(199) + '…');
    assert.equal(item.body.length, 8000);
    assert.equal(item.body.slice(-1), '…');
    assert.equal(item.body, 'B'.repeat(7999) + '…');
    // Short values are untouched — no ellipsis sneaks in.
    const short = store.addInboxItem({ kind: 'connection', title: 'ok', body: 'fine', dedupeKey: 'truncate:2' });
    assert.equal(short.item.title, 'ok');
    assert.equal(short.item.body, 'fine');
  });

  it('an invalid kind and an empty/absent dedupeKey both throw invalid_inbox_item', () => {
    for (const kind of ['', 'nope', 'job', null, undefined]) {
      assert.equal(codeOf(() => store.addInboxItem({ kind, title: 'x', dedupeKey: 'k:' + String(kind) })), 'invalid_inbox_item', `kind ${String(kind)}`);
    }
    for (const dedupeKey of ['', '   ', null, undefined, 7]) {
      assert.equal(codeOf(() => store.addInboxItem({ kind: 'approval', title: 'x', dedupeKey })), 'invalid_inbox_item', `dedupeKey ${String(dedupeKey)}`);
    }
    assert.equal(count('SELECT COUNT(*) AS n FROM inbox_items'), 0, 'a rejected write stores nothing');
  });

  it('round-trips payload as an object and degrades malformed JSON to {}', () => {
    const { item } = store.addInboxItem({
      kind: 'approval', title: 'Approve deploy', sourceRef: 'run:42', threadId: 'th-1', priority: 1,
      payload: { run_id: 42, nested: { ok: true } }, dedupeKey: 'approval:42',
    });
    assert.deepEqual(item.payload, { run_id: 42, nested: { ok: true } });
    assert.equal(item.source_ref, 'run:42');
    assert.equal(item.thread_id, 'th-1');
    assert.equal(item.priority, 1);

    db.prepare("UPDATE inbox_items SET payload_json = 'not json' WHERE id = ?").run(item.id);
    const listed = store.listInboxItems();
    assert.deepEqual(listed.items[0].payload, {});
  });
});

describe('inbox-store listInboxItems', () => {
  function seed() {
    const rows = [
      { kind: 'job_result', title: 'low-open', dedupeKey: 'l1', at: 100 },
      { kind: 'job_result', title: 'high-open', dedupeKey: 'l2', at: 200, priority: 1 },
      { kind: 'approval', title: 'approval-open', dedupeKey: 'l3', at: 300 },
      { kind: 'slack_message', title: 'newer-open', dedupeKey: 'l4', at: 400 },
    ];
    for (const row of rows) {
      store.addInboxItem(
        { kind: row.kind, title: row.title, dedupeKey: row.dedupeKey, priority: row.priority || 0 },
        { now: () => row.at }
      );
    }
    const done = store.addInboxItem({ kind: 'job_result', title: 'already-done', dedupeKey: 'd1' }, { now: () => 500 });
    store.setInboxState(done.item.id, 'done', { now: () => 501 });
  }

  it('defaults to unread+read, newest first — priority is styling, never an order key', () => {
    seed();
    const everything = store.listInboxItems({ limit: 50 });
    assert.deepEqual(everything.items.map((i) => i.title), ['newer-open', 'approval-open', 'high-open', 'low-open']);
    assert.equal(everything.next_before, null, 'a short page never advertises more');
    assert.equal(everything.items.some((i) => i.title === 'already-done'), false, 'done rows are not in the default view');
  });

  it('a priority=1 item older than a priority=0 item comes after it', () => {
    store.addInboxItem({ kind: 'approval', title: 'urgent but older', dedupeKey: 'prio:1', priority: 1 }, { now: () => 100 });
    store.addInboxItem({ kind: 'connection', title: 'ordinary but newer', dedupeKey: 'prio:2' }, { now: () => 200 });
    const page = store.listInboxItems({ limit: 50 });
    assert.deepEqual(page.items.map((i) => i.title), ['ordinary but newer', 'urgent but older']);
  });

  it('the "<ms>:<id>" cursor walks older rows without skipping or repeating them', () => {
    for (const [title, at] of [['oldest', 100], ['middle', 200], ['newest', 300]]) {
      store.addInboxItem({ kind: 'connection', title, dedupeKey: 'page:' + title }, { now: () => at });
    }
    const first = store.listInboxItems({ limit: 2 });
    assert.deepEqual(first.items.map((i) => i.title), ['newest', 'middle']);
    assert.equal(first.next_before, `200:${first.items[1].id}`, 'next_before is "<created_at_ms>:<id>" of the last row');

    const second = store.listInboxItems({ limit: 2, before: first.next_before });
    assert.deepEqual(second.items.map((i) => i.title), ['oldest']);
    assert.equal(second.next_before, null, 'a short page ends the walk');

    const third = store.listInboxItems({ limit: 2, before: `100:${second.items[0].id}` });
    assert.deepEqual(third.items, [], 'nothing is older than the oldest row');
    assert.equal(third.next_before, null);
  });

  it('three items sharing one created_at_ms are paged limit=1 exactly once each, id DESC', () => {
    // A bare-ms cursor re-served or skipped two of these; the id tie-break is why
    // the cursor is composite.
    for (const id of ['inb_aaa', 'inb_bbb', 'inb_ccc']) {
      db.prepare(`INSERT INTO inbox_items
        (id, kind, title, body, source_ref, thread_id, priority, state, dedupe_key, payload_json, created_at_ms, updated_at_ms)
        VALUES (?, 'connection', ?, '', NULL, NULL, 0, 'unread', ?, '{}', 7000, 7000)`)
        .run(id, 'same-ms ' + id, 'same:' + id);
    }
    const seen = [];
    let cursor = null;
    let guard = 0;
    do {
      const page = store.listInboxItems({ limit: 1, before: cursor });
      assert.equal(page.items.length, 1);
      seen.push(page.items[0].id);
      cursor = page.next_before;
      guard += 1;
    } while (cursor && guard < 10);
    assert.deepEqual(seen, ['inb_ccc', 'inb_bbb', 'inb_aaa'], 'id DESC within the shared millisecond');
    assert.equal(cursor, null, 'the third page exactly exhausts the rows');
    assert.equal(guard, 3);
  });

  it('next_before is null when the page exactly exhausts the rows', () => {
    for (const [title, at] of [['a', 100], ['b', 200]]) {
      store.addInboxItem({ kind: 'connection', title, dedupeKey: 'exact:' + title }, { now: () => at });
    }
    const exact = store.listInboxItems({ limit: 2 });
    assert.deepEqual(exact.items.map((i) => i.title), ['b', 'a']);
    assert.equal(exact.next_before, null, 'two rows, limit 2: nothing more exists, so no cursor');

    const half = store.listInboxItems({ limit: 1 });
    assert.match(half.next_before, /^200:inb_[0-9a-f]{16}$/);
  });

  it('a malformed cursor throws invalid_inbox_cursor instead of silently paging from zero', () => {
    seed();
    for (const before of ['', 'nonsense', '2000', ':inb_1', '2000:', 2000, {}]) {
      assert.equal(codeOf(() => store.listInboxItems({ before })), 'invalid_inbox_cursor', `before ${JSON.stringify(before)}`);
    }
    // Absent/null is "no cursor", not an error.
    assert.equal(codeOf(() => store.listInboxItems({ before: null })), null);
    assert.equal(codeOf(() => store.listInboxItems()), null);
    // A well-formed cursor is exclusive: the row at 400 (newer than the cursor's
    // millisecond) is out, and the walk resumes from 300 / older.
    const resumed = store.listInboxItems({ before: '300:inb_whatever' });
    assert.equal(resumed.items.some((i) => i.title === 'newer-open'), false);
  });

  it('state and kind filters are applied server-side', () => {
    seed();
    assert.deepEqual(store.listInboxItems({ state: ['done'] }).items.map((i) => i.title), ['already-done']);
    assert.deepEqual(store.listInboxItems({ state: ['unread', 'read', 'done'] }).items.length, 5);
    assert.deepEqual(store.listInboxItems({ kind: 'job_result' }).items.map((i) => i.title),
      ['high-open', 'low-open']);
    assert.deepEqual(store.listInboxItems({ kind: 'approval' }).items.map((i) => i.title), ['approval-open']);
    assert.equal(codeOf(() => store.listInboxItems({ state: ['bogus'] })), 'invalid_inbox_item');
    assert.equal(codeOf(() => store.listInboxItems({ kind: 'bogus' })), 'invalid_inbox_item');
  });

  it('clamps limit to 1..200', () => {
    seed();
    assert.equal(store.listInboxItems({ limit: 0 }).items.length, 1);
    assert.equal(store.listInboxItems({ limit: -5 }).items.length, 1);
    assert.equal(store.listInboxItems({ limit: 5000 }).items.length, 4, 'only the four open rows exist');
    for (let i = 0; i < 205; i += 1) store.addInboxItem({ kind: 'connection', title: 'fill ' + i, dedupeKey: 'fill:' + i });
    assert.equal(count("SELECT COUNT(*) AS n FROM inbox_items WHERE state IN ('unread','read')"), 209);
    assert.equal(store.listInboxItems({ limit: 5000 }).items.length, 200);
  });
});

describe('inbox-store setInboxState + inboxSummary', () => {
  it('setInboxState returns null for an unknown id and validates the state', () => {
    assert.equal(store.setInboxState('inb_deadbeefdeadbeef', 'read'), null);
    const { item } = store.addInboxItem({ kind: 'job_paused', title: 'paused job', dedupeKey: 's1' }, { now: () => 10 });
    assert.equal(codeOf(() => store.setInboxState(item.id, 'nope')), 'invalid_inbox_item');
    const read = store.setInboxState(item.id, 'read', { now: () => 20 });
    assert.equal(read.state, 'read');
    assert.equal(read.updated_at_ms, 20);
    assert.equal(read.created_at_ms, 10, 'created_at_ms is never rewritten');
  });

  it('unread→read→done keeps inboxSummary().unread equal to the raw COUNT, and approvals_pending counts only open approvals', () => {
    const sqlUnread = () => count("SELECT COUNT(*) AS n FROM inbox_items WHERE state = 'unread'");
    const sqlApprovals = () => count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'approval' AND state IN ('unread','read')");

    const job = store.addInboxItem({ kind: 'job_result', title: 'job', dedupeKey: 'b1' }, { now: () => 1 });
    const approval = store.addInboxItem({ kind: 'approval', title: 'approve', dedupeKey: 'b2' }, { now: () => 2 });
    const other = store.addInboxItem({ kind: 'slack_message', title: 'slack', dedupeKey: 'b3' }, { now: () => 3 });

    assert.deepEqual(store.inboxSummary(), { unread: 3, approvals_pending: 1 });
    assert.equal(store.inboxSummary().unread, sqlUnread());
    assert.equal(store.inboxSummary().approvals_pending, sqlApprovals());

    store.setInboxState(job.item.id, 'read');
    assert.equal(store.inboxSummary().unread, 2);
    assert.equal(store.inboxSummary().unread, sqlUnread());
    assert.deepEqual(store.inboxSummary(), { unread: 2, approvals_pending: 1 });

    store.setInboxState(job.item.id, 'done');
    assert.equal(store.inboxSummary().unread, 2, 'the job was already read; unread counts approval + slack');
    assert.equal(store.inboxSummary().unread, sqlUnread());
    assert.equal(store.inboxSummary().approvals_pending, sqlApprovals());

    // The approval leaving the open set is what drops approvals_pending; a
    // non-approval item changing state never moves it.
    store.setInboxState(approval.item.id, 'read');
    assert.deepEqual(store.inboxSummary(), { unread: 1, approvals_pending: 1 });
    assert.equal(store.inboxSummary().approvals_pending, sqlApprovals());

    store.setInboxState(approval.item.id, 'dismissed');
    assert.deepEqual(store.inboxSummary(), { unread: 1, approvals_pending: 0 });
    assert.equal(store.inboxSummary().approvals_pending, sqlApprovals());
    assert.equal(store.inboxSummary().unread, sqlUnread());

    store.setInboxState(other.item.id, 'read');
    assert.deepEqual(store.inboxSummary(), { unread: 0, approvals_pending: 0 });
    assert.equal(store.inboxSummary().unread, sqlUnread());
  });
});

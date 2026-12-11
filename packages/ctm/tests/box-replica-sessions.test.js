'use strict';

// @test-inputs: ../lib/box-replica-sessions.js ../workers/box-replica-sessions-worker.js ../lib/box-replica-read.js

// The coordinator's SESSION READ over the box-DB replicas.
//
//   A box's replica core.db `ctm_sessions` titles are findable by title, labelled with its
//          `box_name` and `as_of`.
//   A conversation in the replica task-manager.db with NO `ctm_sessions` row is listed with a
//          title (`session_titles.title` when present, else the first visible `user_prompt`, marked
//          `title_source: 'first_prompt'`).
//   Every replica result carries an integer `as_of_ms` and an ISO `as_of`.
//   Fleet  a box whose live leg failed/timed out gets its replica rows instead; a live row wins for
//          the same session id; `MEMDA_BOX_DB_REPLICA=0` means no replica rows — those cases (and the
//          route's) live in tests/fleet-session-lists.test.js.
//   Page   `readReplicaSessionPage` returns one session's items with `as_of`, bounded.
//
// The replica DBs are in-memory better-sqlite3 handles built from THIS repo's DDL (never a guessed
// column), and `openReplica` is injected — so no file, no worker and no real box is touched. Every
// fixture value is synthetic.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const sessions = require('../lib/box-replica-sessions');
const worker = require('../workers/box-replica-sessions-worker');
// The fleet replica leg (lib/fleet-session-lists.js) and the route (lib/api/pool-replica-sessions.js)
// are exercised in tests/fleet-session-lists.test.js — their edges into this file are what put it over
// the test-reach hub ratchet, so this file loads only the replica readers.

const BOX_UUID = 'aaaaaaaa-1111-4111-8111-111111111111';
const BOX_NAME = 'test-box-a';
const AS_OF_MS = 1_700_000_000_000;

// --- replica fixtures (real DDL) ----------------------------------------------------------------

/** The core.db replica: `ctm_sessions` (lib/migrations/v1-schema-split.js:18) ± `session_titles`. */
function coreReplica({ sessions: rows = [], titles = null } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      title TEXT DEFAULT '',
      title_source TEXT DEFAULT '',
      title_status TEXT DEFAULT '',
      title_status_reason TEXT DEFAULT '',
      title_updated_at TEXT,
      user_renamed INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  const ins = db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)');
  for (const row of rows) ins.run(row.id, row.title);
  if (titles) {
    db.exec('CREATE TABLE session_titles (session_id TEXT PRIMARY KEY, title TEXT DEFAULT \'\');');
    const it = db.prepare('INSERT INTO session_titles (session_id, title) VALUES (?, ?)');
    for (const row of titles) it.run(row.session_id, row.title);
  }
  return db;
}

/** The task-manager.db replica: `conversation_text_items_v2` + placements (lib/conversation-store-v2.js). */
function taskReplica({ items = [], messages = [] } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE conversation_text_items_v2 (
      item_id INTEGER PRIMARY KEY,
      stable_key TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (
        'user_prompt', 'context_note', 'assistant_final', 'assistant_progress', 'assistant_reasoning',
        'reasoning_hidden', 'activity_summary', 'assistant_progress_summary', 'assistant_context_summary'
      )),
      text TEXT NOT NULL CHECK (length(text) > 0 OR kind = 'reasoning_hidden'),
      content_hash BLOB NOT NULL,
      provenance TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL,
      model TEXT,
      source_event_digest TEXT NOT NULL DEFAULT '',
      provider_message_digest TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      content_version INTEGER NOT NULL DEFAULT 1,
      updated_at_ms INTEGER,
      UNIQUE (session_id, stable_key)
    ) STRICT;
    CREATE TABLE conversation_item_placement_v2 (
      session_id TEXT NOT NULL,
      stable_key TEXT NOT NULL,
      position_key TEXT NOT NULL,
      visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
      PRIMARY KEY (session_id, stable_key),
      UNIQUE (session_id, position_key)
    ) WITHOUT ROWID, STRICT;
    CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY,
      ctm_session_id TEXT,
      message_index INTEGER,
      role TEXT,
      content TEXT,
      created_at INTEGER
    );
  `);
  let itemId = 0;
  const insItem = db.prepare(`INSERT INTO conversation_text_items_v2
    (item_id, stable_key, session_id, turn_id, kind, text, content_hash, provider, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insPlace = db.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, ?)');
  for (const item of items) {
    itemId += 1;
    insItem.run(itemId, item.stable_key, item.session_id, item.turn_id || 't1', item.kind, item.text, Buffer.from([1, 2, 3]), item.provider || 'claude', item.created_at_ms || AS_OF_MS);
    insPlace.run(item.session_id, item.stable_key, item.position_key, item.visible === 0 ? 0 : 1);
  }
  const insMsg = db.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)');
  for (const m of messages) insMsg.run(m.session_id, m.message_index, m.role, m.content, 0);
  return db;
}

/** An `openReplica(boxUuid, dbName)` over one box's two fixture handles. */
function opener({ core = null, task = null } = {}) {
  return (boxUuid, dbName) => {
    if (dbName === 'core.db' && core) return core;
    if (dbName === 'task-manager.db' && task) return task;
    const err = new Error('no_replica');
    err.code = 'unknown_db';
    throw err;
  };
}

const REPLICA = { box_uuid: BOX_UUID, box_name: BOX_NAME, as_of_ms: AS_OF_MS };

// --- search and label -------------------------------------------------------

test('a replica ctm_sessions title is found and labelled with box_name and as_of', () => {
  const core = coreReplica({ sessions: [{ id: 'test-session-1', title: 'Test session one' }] });
  const boxes = sessions.searchReplicaSessions({
    replicas: [REPLICA], openReplica: opener({ core }), query: 'session one', limit: 20, nowMs: AS_OF_MS,
  });
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].box_uuid, BOX_UUID);
  assert.equal(boxes[0].box_name, BOX_NAME);
  assert.equal(boxes[0].as_of_ms, AS_OF_MS);
  assert.equal(boxes[0].as_of, new Date(AS_OF_MS).toISOString());
  const [row] = boxes[0].rows;
  assert.equal(row.sessionId, 'test-session-1');
  assert.equal(row.title, 'Test session one');
  assert.equal(row.source, 'replica');
  assert.equal(row.box_uuid, BOX_UUID);
  assert.equal(row.box_name, BOX_NAME);
  assert.equal(row.as_of_ms, AS_OF_MS, 'an integer as_of_ms on every row');
  assert.equal(row.as_of, new Date(AS_OF_MS).toISOString(), 'an ISO as_of on every row');
  assert.equal(row._live, false);
});

test('a task-manager conversation with NO ctm_sessions row is listed (first user_prompt title)', () => {
  const core = coreReplica({ sessions: [] });
  const task = taskReplica({ items: [
    { stable_key: 'k2', session_id: 'test-session-orphan', kind: 'assistant_final', text: 'reply', position_key: 'b', created_at_ms: AS_OF_MS },
    { stable_key: 'k1', session_id: 'test-session-orphan', kind: 'user_prompt', text: 'Find the parser bug in the loader', position_key: 'a', created_at_ms: AS_OF_MS },
  ] });
  const boxes = sessions.searchReplicaSessions({
    replicas: [REPLICA], openReplica: opener({ core, task }), query: 'parser bug', limit: 20, nowMs: AS_OF_MS,
  });
  assert.equal(boxes.length, 1);
  const [row] = boxes[0].rows;
  assert.equal(row.sessionId, 'test-session-orphan');
  assert.equal(row.title, 'Find the parser bug in the loader');
  assert.equal(row.title_source, 'first_prompt');
});

test('session_titles.title wins for a conversation with no ctm_sessions row', () => {
  const core = coreReplica({ sessions: [], titles: [{ session_id: 'test-session-orphan', title: 'Named elsewhere' }] });
  const task = taskReplica({ items: [
    { stable_key: 'k1', session_id: 'test-session-orphan', kind: 'user_prompt', text: 'ignored first prompt', position_key: 'a' },
  ] });
  const [box] = sessions.searchReplicaSessions({
    replicas: [REPLICA], openReplica: opener({ core, task }), query: '', limit: 20, nowMs: AS_OF_MS,
  });
  assert.equal(box.rows[0].title, 'Named elsewhere');
  assert.equal(box.rows[0].title_source, 'title');
});

test('an invisible first prompt is skipped in favour of the first VISIBLE one', () => {
  const core = coreReplica({ sessions: [] });
  const task = taskReplica({ items: [
    { stable_key: 'h', session_id: 'test-session-h', kind: 'user_prompt', text: 'hidden prompt', position_key: 'a', visible: 0 },
    { stable_key: 'v', session_id: 'test-session-h', kind: 'user_prompt', text: 'visible prompt', position_key: 'b' },
  ] });
  const [box] = sessions.searchReplicaSessions({
    replicas: [REPLICA], openReplica: opener({ core, task }), query: 'visible', limit: 20, nowMs: AS_OF_MS,
  });
  assert.equal(box.rows[0].title, 'visible prompt');
});

test('searchReplicaSessions: an empty query lists, a non-match lists nothing, an unopenable replica is empty', () => {
  const core = coreReplica({ sessions: [{ id: 'test-session-1', title: 'Alpha' }, { id: 'test-session-2', title: 'Beta' }] });
  const open = opener({ core });
  assert.equal(sessions.searchReplicaSessions({ replicas: [REPLICA], openReplica: open, query: '', limit: 20, nowMs: AS_OF_MS })[0].rows.length, 2);
  assert.equal(sessions.searchReplicaSessions({ replicas: [REPLICA], openReplica: open, query: 'zzz', limit: 20, nowMs: AS_OF_MS }).length, 0);
  const missing = sessions.searchReplicaSessions({ replicas: [REPLICA], openReplica: opener({}), query: '', limit: 20, nowMs: AS_OF_MS });
  assert.deepEqual(missing, [], 'a box with no replica file contributes nothing');
});

test('bounds: at most MAX_ROWS_PER_BOX rows are returned per box', () => {
  const rows = Array.from({ length: 260 }, (_, i) => ({ id: `test-session-${i}`, title: `item ${i}` }));
  const core = coreReplica({ sessions: rows });
  const boxes = sessions.searchReplicaSessions({ replicas: [REPLICA], openReplica: opener({ core }), query: 'item', limit: 1000, nowMs: AS_OF_MS });
  assert.equal(sessions.MAX_ROWS_PER_BOX, 200);
  assert.equal(boxes[0].rows.length, 200);
});

test('an unknown as_of_ms (null/undefined/\'\') labels the row with now, never the 1970 epoch', () => {
  // `_intOr(null, null)` used to answer 0 (`Number(null)` is 0, which is finite), so the
  // "unknown as_of means now" fallbacks never fired and every label read 1970-01-01T00:00:00.000Z.
  const core = coreReplica({ sessions: [{ id: 'test-session-1', title: 'Alpha' }] });
  const open = opener({ core });
  for (const unknown of [null, undefined, '']) {
    const [box] = sessions.searchReplicaSessions({
      replicas: [{ box_uuid: BOX_UUID, box_name: BOX_NAME, as_of_ms: unknown }],
      openReplica: open, query: '', limit: 20, nowMs: AS_OF_MS,
    });
    assert.equal(box.as_of_ms, AS_OF_MS, `an as_of_ms of ${JSON.stringify(unknown)} falls back to now`);
    assert.equal(box.as_of, new Date(AS_OF_MS).toISOString());
    assert.equal(box.rows[0].as_of_ms, AS_OF_MS, 'the row carries the same now stamp');
    assert.notEqual(box.rows[0].as_of, '1970-01-01T00:00:00.000Z');
  }
  // findReplicaSession's own as_of fallback is the same rule — the located box is stamped now.
  const found = sessions.findReplicaSession({
    replicas: [{ box_uuid: BOX_UUID, box_name: BOX_NAME, as_of_ms: null }],
    openReplica: open, sessionId: 'test-session-1', nowMs: AS_OF_MS,
  });
  assert.equal(found.as_of_ms, AS_OF_MS, 'an unknown stamp resolves the box with a now as_of, not 0');
  assert.equal(found.as_of, new Date(AS_OF_MS).toISOString());
});

// --- readReplicaSessionPage ---------------------------------------------------------------------

test('readReplicaSessionPage: returns one session\'s items with as_of, in position order', () => {
  const task = taskReplica({ items: [
    { stable_key: 'k2', session_id: 'test-session-1', kind: 'assistant_final', text: 'the reply', position_key: 'b', created_at_ms: AS_OF_MS },
    { stable_key: 'k1', session_id: 'test-session-1', kind: 'user_prompt', text: 'the question', position_key: 'a', created_at_ms: AS_OF_MS },
    { stable_key: 'k9', session_id: 'test-session-other', kind: 'user_prompt', text: 'other', position_key: 'a' },
  ] });
  const page = sessions.readReplicaSessionPage({
    boxUuid: BOX_UUID, boxName: BOX_NAME, asOfMs: AS_OF_MS, sessionId: 'test-session-1',
    openReplica: opener({ task }), offset: 0, limit: 50,
  });
  assert.equal(page.ok, true);
  assert.equal(page.found, true);
  assert.equal(page.box_name, BOX_NAME);
  assert.equal(page.as_of_ms, AS_OF_MS);
  assert.equal(page.as_of, new Date(AS_OF_MS).toISOString());
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((it) => it.text), ['the question', 'the reply'], 'position_key order');
  assert.deepEqual(page.items.map((it) => it.role), ['user', 'assistant']);
  assert.deepEqual(page.messages, page.items, 'messages is the envelope alias memda_get_session reads');
  assert.equal(page.sessions.length, 1);
});

test('readReplicaSessionPage: a miss is found:false, and an unopenable replica never throws', () => {
  const miss = sessions.readReplicaSessionPage({
    boxUuid: BOX_UUID, boxName: BOX_NAME, asOfMs: AS_OF_MS, sessionId: 'test-session-none',
    openReplica: opener({ task: taskReplica({ items: [] }) }), offset: 0, limit: 50,
  });
  assert.equal(miss.found, false);
  assert.deepEqual(miss.items, []);
  const broken = sessions.readReplicaSessionPage({
    boxUuid: BOX_UUID, boxName: BOX_NAME, sessionId: 'x', openReplica: opener({}), offset: 0, limit: 50,
  });
  assert.equal(broken.found, false);
});

test('readReplicaSessionPage: the page limit is capped at MAX_PAGE_LIMIT', () => {
  assert.equal(sessions.MAX_PAGE_LIMIT, 200);
  const task = taskReplica({ items: [{ stable_key: 'k1', session_id: 's', kind: 'user_prompt', text: 'x', position_key: 'a' }] });
  const page = sessions.readReplicaSessionPage({
    boxUuid: BOX_UUID, sessionId: 's', openReplica: opener({ task }), offset: 0, limit: 100_000,
  });
  assert.equal(page.limit, 200);
});

test('readReplicaSessionPage clamps the offset at MAX_PAGE_OFFSET (envelope and SQL bound value)', () => {
  assert.equal(sessions.MAX_PAGE_OFFSET, 100_000);
  const items = [];
  for (let i = 0; i < 3; i += 1) {
    items.push({ session_id: 'test-session-1', stable_key: `k${i}`, kind: 'user_prompt', text: `m${i}`, position_key: `p${i}` });
  }
  const task = taskReplica({ items });

  // The envelope echoes the clamp: `offset` in the answer IS the value the SQL is bound with.
  const page = sessions.readReplicaSessionPage({
    boxUuid: BOX_UUID, boxName: BOX_NAME, sessionId: 'test-session-1',
    openReplica: opener({ task }), offset: 1e12, limit: 50,
  });
  assert.equal(page.offset, sessions.MAX_PAGE_OFFSET, 'a huge ?offset= is clamped, never passed through');
  assert.deepEqual(page.items, [], 'the clamped offset is past the end of this fixture, so the page is empty');
  assert.equal(page.found, true, 'the session still exists — only its page is past the end');

  // ...and the value actually bound into `LIMIT ? OFFSET ?` is the clamped one, not the raw 1e12.
  const bound = [];
  const spy = { prepare: (sql) => ({ all: (...params) => { bound.push({ sql, params }); return []; } }) };
  sessions.readReplicaSessionPage({
    boxUuid: BOX_UUID, sessionId: 'test-session-1', openReplica: opener({ task: spy }), offset: 1e12, limit: 50,
  });
  const paged = bound.find((call) => call.sql.includes('OFFSET ?'));
  assert.ok(paged, 'the items query binds an OFFSET parameter');
  assert.equal(paged.params[2], sessions.MAX_PAGE_OFFSET, 'the SQL OFFSET parameter is the clamp');
});

// --- a pending call's timer is disarmed when the worker goes away --------------------------

/** A Worker double: records handlers, lets the test emit `exit`/`error`, and captures postMessage. */
function fakeWorkerClass() {
  const worker = {
    handlers: new Map(),
    posts: [],
    on(event, fn) { const list = worker.handlers.get(event) || []; list.push(fn); worker.handlers.set(event, list); return worker; },
    emit(event, arg) { for (const fn of worker.handlers.get(event) || []) fn(arg); },
    postMessage(message) { worker.posts.push(message); },
    unref() {},
    terminate() { worker.terminated = true; },
  };
  return worker;
}

test('a worker exit, and a stop(), disarm every pending call timer', async () => {
  const cleared = [];
  const fake = fakeWorkerClass();
  const client = sessions.createReplicaSessionsClient({
    WorkerClass: function WorkerClass() { return fake; },
    callTimeoutMs: 1000,
    setTimeoutFn: () => ({ fakeTimer: true }),
    clearTimeoutFn: (timer) => { cleared.push(timer); },
  });

  const call = client.page({ session_id: 'test-session-1' });
  assert.equal(client.status().pending, 1, 'the call is in flight');
  assert.equal(cleared.length, 0, 'its timer is still armed while the worker is alive');

  fake.emit('exit', 1);
  await assert.rejects(call, /exited with code 1/);
  assert.equal(client.status().pending, 0, 'the worker exit rejected the pending call');
  assert.equal(cleared.length, 1, 'the exit path cleared the pending call\'s timer');

  // stop() is the other path into the same rejection helper and must disarm too.
  const call2 = client.page({ session_id: 'test-session-2' });
  client.stop();
  await assert.rejects(call2, /stopped/);
  assert.equal(cleared.length, 2, 'stop() cleared the second call\'s timer');
});

// --- the worker dispatch ------------------------------------------------------------------------

test('worker dispatchToSessions: search, page and find route through the core, an unknown op is bad_op', () => {
  const core = { search: (body) => ({ searched: body.query }), page: (body) => ({ paged: body.session_id }), find: (body) => ({ found: body.session_id }) };
  assert.deepEqual(worker.dispatchToSessions(core, 'search', { query: 'q' }), { searched: 'q' });
  assert.deepEqual(worker.dispatchToSessions(core, 'page', { session_id: 's' }), { paged: 's' });
  assert.deepEqual(worker.dispatchToSessions(core, 'find', { session_id: 's' }), { found: 's' });
  assert.deepEqual(worker.dispatchToSessions(core, 'nope', {}), { ok: false, error_code: 'bad_op' });
});

// --- findReplicaSession (the caller does not know the box) ---------------------------------------

test('findReplicaSession: resolves the box from core.db ctm_sessions, and carries box_name/as_of', () => {
  const core = coreReplica({ sessions: [{ id: 'test-session-1', title: 'Test session one' }] });
  const found = sessions.findReplicaSession({ replicas: [REPLICA], openReplica: opener({ core }), sessionId: 'test-session-1', nowMs: AS_OF_MS });
  assert.equal(found.box_uuid, BOX_UUID);
  assert.equal(found.box_name, BOX_NAME);
  assert.equal(found.as_of_ms, AS_OF_MS);
  assert.equal(found.as_of, new Date(AS_OF_MS).toISOString());
});

test('findReplicaSession: resolves the box from task-manager.db items when there is no ctm_sessions row', () => {
  const task = taskReplica({ items: [{ session_id: 'test-session-2', stable_key: 'k1', item_id: 1, kind: 'user_prompt', text: 'hello', position_key: 'k1' }] });
  const found = sessions.findReplicaSession({ replicas: [REPLICA], openReplica: opener({ task }), sessionId: 'test-session-2' });
  assert.equal(found.box_uuid, BOX_UUID);
});

test('findReplicaSession: an unknown id, an empty id and an unopenable replica are all null', () => {
  const core = coreReplica({ sessions: [{ id: 'test-session-1', title: 'Test session one' }] });
  assert.equal(sessions.findReplicaSession({ replicas: [REPLICA], openReplica: opener({ core }), sessionId: 'test-session-unknown' }), null);
  assert.equal(sessions.findReplicaSession({ replicas: [REPLICA], openReplica: opener({ core }), sessionId: '' }), null);
  assert.equal(sessions.findReplicaSession({ replicas: [REPLICA], openReplica: () => { throw new Error('no_replica'); }, sessionId: 'test-session-1' }), null);
  assert.equal(sessions.findReplicaSession({ replicas: [], openReplica: opener({ core }), sessionId: 'test-session-1' }), null);
});

test('findReplicaSession: the first replica that HAS it wins, and a core-less replica falls through', () => {
  const empty = { box_uuid: 'aaaaaaaa-2222-4222-8222-222222222222', box_name: 'test-box-b', as_of_ms: AS_OF_MS };
  const core = coreReplica({ sessions: [{ id: 'test-session-1', title: 'Test session one' }] });
  const openReplica = (boxUuid, dbName) => opener({ core: boxUuid === BOX_UUID ? core : null })(boxUuid, dbName);
  const found = sessions.findReplicaSession({ replicas: [empty, REPLICA], openReplica, sessionId: 'test-session-1' });
  assert.equal(found.box_uuid, BOX_UUID, 'the box that actually has the session is the one returned');
});

test('findLiveReplicaSession: asks the worker for the box; a worker fault and a blank id are null', async () => {
  const client = { find: async (body) => ({ box: body.session_id === 'test-session-1' ? { box_uuid: BOX_UUID, box_name: BOX_NAME, as_of_ms: AS_OF_MS, as_of: new Date(AS_OF_MS).toISOString() } : null }) };
  const hit = await sessions.findLiveReplicaSession({ sessionId: 'test-session-1', boxes: [REPLICA], client });
  assert.equal(hit.box_uuid, BOX_UUID);
  assert.equal(await sessions.findLiveReplicaSession({ sessionId: 'test-session-unknown', boxes: [REPLICA], client }), null);
  assert.equal(await sessions.findLiveReplicaSession({ sessionId: '', boxes: [REPLICA], client }), null);
  assert.equal(await sessions.findLiveReplicaSession({ sessionId: 'test-session-1', boxes: [REPLICA], client: { find: async () => { throw new Error('worker dead'); } } }), null, 'a dead worker is a miss, never a throw');
  assert.equal(await sessions.findLiveReplicaSession({ sessionId: 'test-session-1', boxes: [], client }), null);
});

// --- listReplicaBoxes: the core handle is INJECTED, never required -------------------------------

/** A stand-in for the coordinator core handle: it answers the two ledger reads by SQL shape. */
function fakeCoreDb({ stateRows = [], nameRows = [] } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      calls.push(sql);
      return { all: () => (/box_db_replica_state/.test(sql) ? stateRows : nameRows) };
    },
  };
}

test('listReplicaBoxes uses the INJECTED core handle for the ledger and the box name', async () => {
  // A real replica file on disk (the ledger row alone is not enough: file_present must be true), and
  // the ledger/name reads come from the injected handle — this module never requires the db module.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-replica-boxes-'));
  try {
    fs.mkdirSync(path.join(dir, 'box-replicas', BOX_UUID), { recursive: true });
    fs.writeFileSync(path.join(dir, 'box-replicas', BOX_UUID, 'core.db'), Buffer.from([0]));
    const fake = fakeCoreDb({
      stateRows: [{ box_uuid: BOX_UUID, db_name: 'core.db', snapshot_at_ms: AS_OF_MS, outcome: 'applied' }],
      nameRows: [{ box_uuid: BOX_UUID, display_name: BOX_NAME }],
    });
    let getDbCalls = 0;
    const boxes = await sessions.listReplicaBoxes({ dataDir: dir, getDb: () => { getDbCalls += 1; return fake; } });
    assert.equal(getDbCalls, 1, 'the injected getter is consulted once');
    assert.ok(fake.calls.some((sql) => /box_db_replica_state/.test(sql)), 'the ledger SELECT ran on the injected handle');
    assert.deepEqual(boxes, [{ box_uuid: BOX_UUID, box_name: BOX_NAME, as_of_ms: AS_OF_MS }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with NO injected getter and no shared getter, listReplicaBoxes reads an empty ledger (no db module is loaded)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-replica-boxes-'));
  try {
    fs.mkdirSync(path.join(dir, 'box-replicas', BOX_UUID), { recursive: true });
    fs.writeFileSync(path.join(dir, 'box-replicas', BOX_UUID, 'core.db'), Buffer.from([0]));
    // No getDb and no shared getter: the ledger is unreadable, so there are no boxes — the existing
    // fault behaviour (this module never requires the db module).
    assert.deepEqual(await sessions.listReplicaBoxes({ dataDir: dir }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a throwing getter is an empty ledger, never a failed list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-replica-boxes-'));
  try {
    fs.mkdirSync(path.join(dir, 'box-replicas', BOX_UUID), { recursive: true });
    fs.writeFileSync(path.join(dir, 'box-replicas', BOX_UUID, 'core.db'), Buffer.from([0]));
    assert.deepEqual(await sessions.listReplicaBoxes({ dataDir: dir, getDb: () => { throw new Error('no db yet'); } }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the SHARED core-handle getter (set once at boot by the route's register) ---------------------

test('with no getDb, listReplicaBoxes uses the SHARED getter set by setCoreDbGetter', async () => {
  // In production nothing injects `getDb` into the fleet leg; api/pool-replica-sessions.register()
  // installs the coordinator's handle into this module once, and `_coreDb` falls back to it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-replica-boxes-'));
  try {
    fs.mkdirSync(path.join(dir, 'box-replicas', BOX_UUID), { recursive: true });
    fs.writeFileSync(path.join(dir, 'box-replicas', BOX_UUID, 'core.db'), Buffer.from([0]));
    const fake = fakeCoreDb({
      stateRows: [{ box_uuid: BOX_UUID, db_name: 'core.db', snapshot_at_ms: AS_OF_MS, outcome: 'applied' }],
      nameRows: [{ box_uuid: BOX_UUID, display_name: BOX_NAME }],
    });
    sessions.setCoreDbGetter(() => fake);
    assert.deepEqual(
      await sessions.listReplicaBoxes({ dataDir: dir }),
      [{ box_uuid: BOX_UUID, box_name: BOX_NAME, as_of_ms: AS_OF_MS }],
      'the shared getter stands in for a missing `getDb`',
    );
    // A non-function clears it, so the unset state is restorable (and the test above stays honest).
    sessions.setCoreDbGetter(null);
    assert.deepEqual(await sessions.listReplicaBoxes({ dataDir: dir }), [], 'clearing the getter restores the empty-ledger fault');
  } finally {
    sessions.setCoreDbGetter(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

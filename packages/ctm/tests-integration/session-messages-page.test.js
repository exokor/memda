'use strict';

// Parity + correctness for lib/session-messages-page (the off-thread Conversation/Review page
// reader) and the read-pool 'getSessionMessagesPage' worker op. The shared module mirrors
// db.js getSessionMessagesPage/TurnPage; the worker must return byte-identical pages to an
// in-process call so moving the fetch off the main loop can never change the rendered page.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const smp = require('../lib/session-messages-page');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { ensureMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');

let tmpDir = '';
let dbPath = '';
let pool = null;
const SID = 'sess-parity';

// The legacy `session_message_rows` (+ its generations/
// projection-state/manifest sidecar tables) fixture this file used to build is retired -- v23
// dropped the table and db.js refuses its DDL, so lib/session-messages-page.js reads v2 only
// now. Rebuilt as a v2 store: two HUMAN turns (rows 0 and 3, per the kind='user_prompt' &&
// provenance='human' predicate), with the old "skill body" (row 2) and "subagent prompt"
// (row 5) rows now stored as `context_note` -- subagent prompts were retired as turn starts
// everywhere (per the storage decision), so both are CONTEXT belonging to the turn they
// follow, not turns of their own. `ctm_sessions`/`agent_sessions` are unrelated to the row
// store and stay as they were.
before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-smp-'));
  dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  ensureConversationStoreV2(db);
  db.exec(`
  CREATE TABLE ctm_sessions (
    id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT, created_at TEXT
  );
  CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, project_path TEXT, title TEXT,
    first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
    git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
    updated_at TEXT, created_at TEXT, hostname TEXT, provider TEXT, model_provider TEXT,
    model TEXT, import_parser_version INTEGER, compact_bak_size INTEGER, tokens_total INTEGER,
    tokens_ctx INTEGER, tokens_window INTEGER, tokens_exact INTEGER, tokens_breakdown TEXT,
    tokens_updated_at TEXT
  );
  INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at)
  VALUES ('${SID}', '/tmp/parity', '/tmp/parity', 'Parity conversation', '2026-01-01T00:00:00Z');
  INSERT INTO agent_sessions (
    agent_session_id, ctm_session_id, project_path, first_message, last_user_content,
    user_msg_count, modified_at, provider
  ) VALUES ('agent-${SID}', '${SID}', '/tmp/parity', 'first question', 'second question', 3,
    '2026-01-01T00:00:05Z', 'claude');`);
  const rowSpecs = [
    { text: 'first question', kind: 'user_prompt', provenance: 'human', turnId: 'row-0' },
    { text: 'an answer', kind: 'assistant_final', provenance: '', turnId: 'row-0' },
    { text: 'Base directory for this skill: /x/y', kind: 'context_note', provenance: 'skill_load', turnId: 'row-0' },
    { text: 'second question', kind: 'user_prompt', provenance: 'human', turnId: 'row-3' },
    { text: 'another answer', kind: 'assistant_final', provenance: '', turnId: 'row-3' },
    { text: 'subagent prompt', kind: 'context_note', provenance: 'subagent', turnId: 'row-3' },
  ];
  commitConversationBatchV2(db, {
    items: rowSpecs.map((spec, index) => ({
      stableKey: `row-${index}`,
      sessionId: SID,
      turnId: spec.turnId,
      kind: spec.kind,
      provenance: spec.provenance,
      text: spec.text,
      provider: 'claude',
      model: null,
      createdAtMs: Date.parse(`2026-01-01T00:00:0${index}Z`),
      positionKey: `order-${index}`,
    })),
    cursor: {
      sourceId: `claude:${SID}`, provider: 'claude', sourceFingerprint: `fingerprint:${SID}`,
      byteOffset: 6, sourceSize: 6, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: SID,
    nowMs: Date.parse('2026-01-01T00:00:05Z'),
  });
  db.close();
  pool = createReadPoolClient({ size: 2, requestTimeoutMs: 10000 });
  await pool.start();
});

after(async () => {
  if (pool) await pool.close();
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

function v2WindowFixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'window-v2-'));
  const file = path.join(dir, 'task-manager.db');
  const db = new Database(file);
  t.after(() => db.close());
  // The existing file teardown closes the read pool before removing tmpDir,
  // including its cached readonly handles for these fixture databases.
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = 'window-v2';
  const generation = 7;
  const item = (index, id = sessionId) => ({
    stableKey: `${id}-item-${index}`,
    sessionId: id,
    turnId: `${id}-turn-${Math.floor(index / 3)}`,
    kind: index % 3 === 0 ? 'user_prompt' : index % 3 === 1 ? 'assistant_final' : 'context_note',
    provenance: index % 3 === 0 ? 'human' : index % 3 === 1 ? '' : 'peer',
    text: index === 0 ? 'p'.repeat(2400) : `${id} text ${index}`,
    provider: 'memda', model: null, createdAtMs: 1000 + index,
    positionKey: String(index).padStart(6, '0'),
  });
  const append = (items, id = sessionId) => {
    const end = Math.max(...items.map(row => row.createdAtMs));
    const result = commitConversationBatchV2(db, {
      items,
      cursor: { sourceId: `memda:${id}`, provider: 'memda', sourceFingerprint: `fp:${id}`,
        byteOffset: end, sourceSize: end, parserVersion: 1 },
      nowMs: end,
    });
    assert.strictEqual(result.inserted, items.length, 'every fixture item is admitted by the real v2 store');
  };
  const activate = (id, count) => db.prepare(`INSERT INTO conversation_session_cutover_v2
    (session_id,source_id,state,import_generation,verified_source_fingerprint,verified_source_size,
     verified_parser_version,verified_visible_count,verified_visible_digest,updated_at_ms,activated_at_ms)
    VALUES (?,?,'active',?,?,?,?,?,?,?,?)`).run(
    id, `memda:${id}`, generation, `fp:${id}`, 1011, 1, count, `proof:${id}`, 1011, 1011,
  );
  append(Array.from({ length: 12 }, (_, index) => item(index)));
  activate(sessionId, 12);
  const read = (options = {}) => smp.getSelectedMemdaHistoryWindow(db, { sessionId, ...options });
  const assertWorkerParity = async (options, page) => {
    const worker = await pool.request('getMemdaHistoryWindow', { dbPath: file, sessionId, ...options });
    assert.deepStrictEqual(worker, JSON.parse(JSON.stringify(page)), 'actual read-pool and selected reader wire fields agree');
  };
  return { db, file, sessionId, generation, item, append, activate, read, assertWorkerParity };
}

function historyReadSnapshotFixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'history-snapshot-'));
  const file = path.join(dir, 'task-manager.db');
  const writer = new Database(file);
  t.after(() => writer.close());
  writer.pragma('journal_mode = WAL');
  ensureConversationStoreV2(writer);
  ensureMemdaHistoryCutoverV2(writer);
  const sessionId = 'history-snapshot';
  const items = Array.from({ length: 3 }, (_, index) => ({
    stableKey: `snapshot-item-${index}`, sessionId, turnId: 'snapshot-turn',
    kind: index === 0 ? 'user_prompt' : 'assistant_final',
    provenance: index === 0 ? 'human' : '', text: `snapshot text ${index}`,
    provider: 'memda', model: null, createdAtMs: 1000 + index,
    positionKey: String(index).padStart(6, '0'),
  }));
  commitConversationBatchV2(writer, {
    items,
    cursor: { sourceId: `memda:${sessionId}`, provider: 'memda', sourceFingerprint: 'snapshot-fp',
      byteOffset: 3, sourceSize: 3, parserVersion: 2 },
    snapshotComplete: true, snapshotSessionId: sessionId, nowMs: 1002,
  });
  writer.prepare(`INSERT INTO conversation_session_cutover_v2
    (session_id, source_id, state, import_generation, updated_at_ms, activated_at_ms)
    VALUES (?, ?, 'active', 7, 1002, 1002)`).run(sessionId, `memda:${sessionId}`);
  const reader = new Database(file, { readonly: true });
  t.after(() => reader.close());
  const hideLast = writer.transaction(() => {
    const changed = writer.prepare(`UPDATE conversation_item_placement_v2 SET visible=0
      WHERE session_id=? AND stable_key=?`).run(sessionId, items[2].stableKey);
    assert.strictEqual(changed.changes, 1);
  });
  const visibleCount = (db) => db.prepare(`SELECT COUNT(*) AS n
    FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1`).get(sessionId).n;
  return { reader, writer, sessionId, items, hideLast, visibleCount };
}

// Observe the real canonical COUNT result, then let the second connection commit
// before the reader continues. Every other SQLite statement runs unchanged.
function afterHistoryCount(db, countOrdinal, onCount) {
  let counts = 0;
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql) => {
        const statement = target.prepare(sql);
        if (!/SELECT COUNT\(\*\) AS n\s+FROM conversation_text_items_v2 i/.test(sql)) return statement;
        return new Proxy(statement, {
          get(prepared, method) {
            const value = Reflect.get(prepared, method, prepared);
            if (method === 'get') return (...args) => {
              const result = value.apply(prepared, args);
              if (++counts === countOrdinal) onCount(result);
              return result;
            };
            return typeof value === 'function' ? value.bind(prepared) : value;
          },
        });
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const snapshotHistoryReaders = [
  { name: 'getSelectedMemdaHistoryWindow', countOrdinal: 2 },
  { name: 'getMemdaHistoryWindowV2', countOrdinal: 1 },
  { name: 'getMemdaHistoryDelta', countOrdinal: 2 },
];

for (const { name, countOrdinal } of snapshotHistoryReaders) {
  test(`${name}: count and rows share a WAL read snapshot across a concurrent writer commit`, (t) => {
    const f = historyReadSnapshotFixture(t);
    const original = smp.getSelectedMemdaHistoryWindow(f.reader, { sessionId: f.sessionId, limit: 60 });
    const options = { sessionId: f.sessionId, limit: 60, generation: original.generation,
      after: original.messages[0].historyRowUuid, projectionEpoch: original.projection.epoch,
      orderingEpoch: original.projection.orderingEpoch };
    let countResult;
    let transactionHeld;
    const observedDb = afterHistoryCount(f.reader, countOrdinal, (result) => {
      countResult = result.n;
      transactionHeld = f.reader.inTransaction;
      f.hideLast();
      assert.strictEqual(f.writer.inTransaction, false, 'the writer committed during the reader call');
      assert.strictEqual(f.visibleCount(f.writer), 2, 'the writer sees its committed two-row state');
    });
    const page = smp[name](observedDb, options);
    assert.strictEqual(countResult, 3, 'the actual canonical count completed before the write');
    assert.strictEqual(page.total, 3, 'the response retains the counted three-row snapshot');
    const expected = name === 'getMemdaHistoryDelta' ? f.items.slice(1) : f.items;
    assert.deepStrictEqual(page.messages.map(row => row.historyRowUuid), expected.map(row => row.stableKey),
      'subsequent row reads see the same state as the real count');
    assert.strictEqual(transactionHeld, true, 'the exported reader owns a SQLite transaction');
    assert.strictEqual(f.reader.inTransaction, false, 'the helper releases its transaction');
    if (name === 'getMemdaHistoryDelta') {
      assert.strictEqual(page.mode, 'append');
      assert.strictEqual(page.watermarkStale, false, 'the original real anchor remains usable');
    }
    const fresh = smp[name](f.reader, options);
    assert.strictEqual(fresh.total, 2, 'a fresh call observes the writer commit');
    const freshExpected = name === 'getMemdaHistoryDelta' ? f.items.slice(1, 2) : f.items.slice(0, 2);
    assert.deepStrictEqual(fresh.messages.map(row => row.historyRowUuid), freshExpected.map(row => row.stableKey));
  });

  test(`${name}: a thrown read releases the helper-owned transaction and preserves the error`, (t) => {
    const f = historyReadSnapshotFixture(t);
    const failure = new Error('controlled history count failure');
    let transactionHeld;
    const observedDb = afterHistoryCount(f.reader, 1, () => {
      transactionHeld = f.reader.inTransaction;
      throw failure;
    });
    assert.throws(() => smp[name](observedDb, { sessionId: f.sessionId }), error => error === failure);
    assert.strictEqual(f.reader.inTransaction, false, 'automatic rollback releases the failed snapshot');
    f.hideLast();
    assert.strictEqual(f.visibleCount(f.reader), 2, 'no failed snapshot remains pinned');
    assert.strictEqual(transactionHeld, true, 'the failure occurred inside the helper-owned transaction');
  });
}

test('selected history reader preserves an existing caller-owned SQLite read transaction', (t) => {
  const f = historyReadSnapshotFixture(t);
  f.reader.exec('BEGIN DEFERRED');
  try {
    assert.strictEqual(f.visibleCount(f.reader), 3, 'the caller establishes its earlier read snapshot');
    f.hideLast();
    assert.strictEqual(f.visibleCount(f.writer), 2, 'the independent WAL writer committed');
    const page = smp.getSelectedMemdaHistoryWindow(f.reader, { sessionId: f.sessionId, limit: 60 });
    assert.strictEqual(page.total, 3);
    assert.deepStrictEqual(page.messages.map(row => row.historyRowUuid), f.items.map(row => row.stableKey));
    assert.strictEqual(f.reader.inTransaction, true, 'only the caller may end its transaction');
  } finally {
    f.reader.exec('ROLLBACK');
  }
  assert.strictEqual(f.reader.inTransaction, false);
  assert.strictEqual(smp.getSelectedMemdaHistoryWindow(f.reader, { sessionId: f.sessionId }).total, 2);
});

test('actual v2 history page query seeks the session index and executes one bounded row read', async (t) => {
  const f = v2WindowFixture(t);
  const queries = [];
  const observedDb = new Proxy(f.db, {
    get(target, property) {
      if (property === 'prepare') return (sql) => {
        const statement = target.prepare(sql);
        return new Proxy(statement, {
          get(prepared, method) {
            const value = Reflect.get(prepared, method, prepared);
            if (method === 'all' || method === 'get') return (...args) => {
              const result = value.apply(prepared, args);
              queries.push({ sql, method, args, count: Array.isArray(result) ? result.length : null });
              return result;
            };
            return typeof value === 'function' ? value.bind(prepared) : value;
          },
        });
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const page = smp.getSelectedMemdaHistoryWindow(observedDb, { sessionId: f.sessionId, limit: 4 });
  const rowReads = queries.filter(query => /SELECT i\.item_id/.test(query.sql));
  assert.strictEqual(rowReads.length, 1, 'the actual reader does not materialize all history before paging');
  const query = rowReads[0];
  assert.match(query.sql, /ORDER BY p\.position_key,i\.stable_key LIMIT \? OFFSET \?/);
  assert.deepStrictEqual(query.args, [f.sessionId, 4, 8]);
  assert.strictEqual(query.count, 4);
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.args).map(row => row.detail).join('\n');
  assert.match(plan, /SEARCH p USING (?:COVERING )?(?:INDEX|PRIMARY KEY).*session_id=\?/i,
    'the statement actually executed by the reader uses a session-scoped placement lookup');
  assert.deepStrictEqual(page.messages.map(row => row.stableKey), [8, 9, 10, 11].map(index => f.item(index).stableKey));
  await f.assertWorkerParity({ limit: 4 }, page);
});

// A turn is owned by a HUMAN prompt, and the
// provenance that says so was decided at ingest. This predicate reads that
// verdict; it no longer re-derives one from the text (the four regexes are
// gone), so an unstamped row owns no turn and a harness row -- skill body,
// subagent prompt, task notification -- never starts one.
test('isTurnStart: only a human-provenance prompt starts a turn', () => {
  assert.equal(smp.isTurnStart({ role: 'user', provenance: 'human', text: 'hi' }), true);
  assert.equal(smp.isTurnStart({ kind: 'user_prompt', provenance: 'human', text: 'hi' }), true);
  assert.equal(smp.isTurnStart({ role: 'user', text: 'hi' }), false, 'unstamped: no verdict, no turn');
  assert.equal(smp.isTurnStart({ role: 'assistant', text: 'hi' }), false);
  assert.equal(smp.isTurnStart({
    role: 'user', provenance: 'skill_load', text: 'Base directory for this skill: /x',
  }), false);
  assert.equal(smp.isTurnStart({
    role: 'user', provenance: 'subagent', metadata: { sourceKind: 'subagent' }, text: 'sub',
  }), false);
  assert.equal(smp.isTurnStart({ role: 'user', provenance: 'task_notification', text: 'done' }), false);
  assert.equal(smp.isTurnStart({ kind: 'context_note', provenance: 'harness_context', text: 'x' }), false);
});

test('getMessagesPage: newest-first offset window + total/has_more', () => {
  const db = new Database(dbPath, { readonly: true });
  const p0 = smp.getMessagesPage(db, { sessionId: SID, offset: 0, limit: 2 });
  assert.equal(p0.total, 6);
  assert.equal(p0.messages.length, 2);
  assert.deepEqual(p0.messages.map((m) => m.text), ['another answer', 'subagent prompt']); // last 2 by index
  assert.equal(p0.has_more, true);
  const p1 = smp.getMessagesPage(db, { sessionId: SID, offset: 2, limit: 2 });
  assert.deepEqual(p1.messages.map((m) => m.text), ['Base directory for this skill: /x/y', 'second question']);
  db.close();
});

// _v2RowToMessage's wire shape (lib/session-messages-page.js)
// is leaner than the legacy messageRowToObject shape this used to pin -- stableKey/positionKey/
// recordKey (`conversation-v2:<key>`) in place of historyRowUuid/historyIndex/orderKey/
// recordKey (`row:<key>`), and no `metadata` field at all (that was messageRowToObject's
// tcol:1 unwrap, which v2 rows never carry). This is the module's own pre-existing v2 shape,
// unchanged except for the added `provenance`/`kind` fields.
test('canonical row, array, and turn readers preserve durable row identity and order metadata', () => {
  const db = new Database(dbPath, { readonly: true });
  try {
    const pages = [
      smp.getMessagesPage(db, { sessionId: SID, offset: 0, limit: 6 }).messages,
      smp.getMessagesArray(db, { sessionId: SID }),
      smp.getMessagesTurnPage(db, { sessionId: SID, offset: 0, limit: 10 }).messages,
    ];
    for (const messages of pages) {
      assert.equal(messages.length, 6);
      assert.deepEqual(messages.map((message) => message.stableKey),
        ['row-0', 'row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
      assert.deepEqual(messages.map((message) => message.positionKey),
        ['order-0', 'order-1', 'order-2', 'order-3', 'order-4', 'order-5']);
      assert.deepEqual(messages.map((message) => message.recordKey),
        ['conversation-v2:row-0', 'conversation-v2:row-1', 'conversation-v2:row-2',
          'conversation-v2:row-3', 'conversation-v2:row-4', 'conversation-v2:row-5']);
      assert.deepEqual(messages.map((message) => message.kind),
        ['user_prompt', 'assistant_final', 'context_note', 'user_prompt', 'assistant_final', 'context_note']);
    }
    assert.equal(pages[2][5].provenance, 'subagent');
  } finally {
    db.close();
  }
});

// A row imported from a tail slice
// before the head lane stored its prompt gets turn_id='setup' even though it sits AFTER a
// user_prompt in position order. The read-time
// half re-derives ownership to the nearest preceding prompt for every read path; a setup row
// BEFORE the first prompt stays untouched. Separate mini fixture (own temp DB, closed in
// t.after) so it doesn't interact with the shared before()/after() v2 store above.
test('every v2 read path derives a post-prompt setup row\'s turn owner, applies presentation, and leaves a pre-prompt setup row untouched', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-smp-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const dbFile = path.join(dir, 'messages.db');
  const db = new Database(dbFile);
  t.after(() => db.close());
  ensureConversationStoreV2(db);
  const SETUP_SID = 'sess-setup-owner';
  const rowSpecs = [
    // pre-prompt setup row: must stay 'setup'
    { text: 'pre-prompt context', kind: 'context_note', provenance: 'harness_context', turnId: 'setup' },
    { text: 'the prompt', kind: 'user_prompt', provenance: 'human', turnId: 'turn-A' },
    // post-prompt setup rows carrying the producer labels the read boundary must strip too
    { text: '[Reasoning]\nsetup-owned reasoning body', kind: 'assistant_reasoning', provenance: '', turnId: 'setup' },
    { text: '[Memda failed] Brain query service unavailable', kind: 'assistant_progress_summary', provenance: '', turnId: 'setup' },
    { text: 'the answer', kind: 'assistant_final', provenance: '', turnId: 'turn-A' },
  ];
  commitConversationBatchV2(db, {
    items: rowSpecs.map((spec, index) => ({
      stableKey: `s-${index}`,
      sessionId: SETUP_SID,
      turnId: spec.turnId,
      kind: spec.kind,
      provenance: spec.provenance,
      text: spec.text,
      provider: 'memda',
      model: null,
      createdAtMs: Date.parse(`2026-02-01T00:00:0${index}Z`),
      positionKey: `pos-${index}`,
    })),
    cursor: {
      sourceId: `memda:${SETUP_SID}`, provider: 'memda', sourceFingerprint: `fingerprint:${SETUP_SID}`,
      byteOffset: 6, sourceSize: 6, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: SETUP_SID,
    nowMs: Date.parse('2026-02-01T00:00:05Z'),
  });

  const assertDerived = (messages, label) => {
    const preRow = messages.find((m) => m.stableKey === 's-0');
    assert.equal(preRow.turnId, 'setup', `${label}: pre-prompt setup row stays 'setup'`);
    assert.equal(preRow.metadata.turnIdDerived, undefined, `${label}: pre-prompt row is not flagged derived`);

    const reasoningRow = messages.find((m) => m.stableKey === 's-2');
    assert.equal(reasoningRow.turnId, 'turn-A', `${label}: post-prompt setup row derives the preceding prompt's turn id`);
    assert.equal(reasoningRow.metadata.turnId, 'turn-A', `${label}: metadata.turnId is also the derived id`);
    assert.equal(reasoningRow.metadata.turnIdDerived, true, `${label}: derived flag is set`);
    // Presentation is ALSO applied on this same read path (the label is stripped).
    assert.equal(reasoningRow.text, 'setup-owned reasoning body', `${label}: reasoning label stripped`);
    assert.equal(reasoningRow.metadata.reasoning.redacted, false, `${label}: reasoning metadata present`);

    const noticeRow = messages.find((m) => m.stableKey === 's-3');
    assert.equal(noticeRow.turnId, 'turn-A', `${label}: notice row is also derived`);
    assert.equal(noticeRow.text, 'Brain query service unavailable', `${label}: terminal label stripped`);
    assert.deepEqual(noticeRow.metadata.terminal, { status: 'failed', message: 'Brain query service unavailable' }, `${label}: terminal metadata`);
  };

  // Census: all 5 read paths apply presentation + turn-owner derivation.
  assertDerived(smp.getMessagesPage(db, { sessionId: SETUP_SID, offset: 0, limit: 10 }).messages, 'flat page');
  assertDerived(smp.getMessagesTurnPage(db, { sessionId: SETUP_SID, offset: 0, limit: 10 }).messages, 'turn page');
  assertDerived(smp.getMessagesRecent(db, { sessionId: SETUP_SID, limit: 10 }).messages, 'recent');
  assertDerived(smp.getMemdaHistoryWindowV2(db, { sessionId: SETUP_SID, offset: 0, limit: 10, authoritative: true }).messages, 'history window');
  assertDerived(smp.getMessagesArray(db, { sessionId: SETUP_SID }), 'canonical array');
});

// This pinned a legacy-only edge case -- a `session_message_rows` row
// with a NULL text column. v2's STRICT schema makes that state unrepresentable by construction
// (`text TEXT NOT NULL CHECK (length(text) > 0 OR kind = 'reasoning_hidden')`,
// lib/conversation-store-v2.js), so there is no v2 equivalent fixture to port this to.
// NULL-text fallback was a legacy-storage-only state. The v2 STRICT/NOT NULL
// schema and the executed durable-identity tests above own the current contract.

test('selected v2 history returns bounded latest rows and the compact human prompt index', async (t) => {
  const f = v2WindowFixture(t);
  const page = f.read({ limit: 4 });
  assert.strictEqual(page.total, 12);
  assert.strictEqual(page.messages.length, 4);
  assert.strictEqual(page.windowStart, 8);
  assert.strictEqual(page.windowEnd, 12);
  assert.strictEqual(page.hasMore, true);
  assert.strictEqual(page.hasMoreNewer, false);
  assert.strictEqual(page.authoritative, true);
  assert.strictEqual(page.sourceAuthority, 'v2');
  assert.strictEqual(page.generation, f.generation);
  assert.ok(page.olderCursor);
  assert.strictEqual(page.newerCursor, null);
  assert.strictEqual(page.promptCount, 4);
  assert.deepStrictEqual(page.promptEntries.map(row => row.historyIndex), [0, 3, 6, 9]);
  assert.deepStrictEqual(page.promptEntries.map(row => row.historyRowUuid), [0, 3, 6, 9].map(index => f.item(index).stableKey));
  assert.strictEqual(page.promptEntries[0].content, 'p'.repeat(2000), 'prompt navigation carries a preview, not the full 2400-character text');
  assert.ok(page.promptEntries.every(row => row.content.length <= 2000));
  await f.assertWorkerParity({ limit: 4 }, page);
});

test('selected v2 around navigation carries symmetric cursors back to the current tail', async (t) => {
  const f = v2WindowFixture(t);
  const options = { around: f.item(6).stableKey, limit: 5 };
  const around = f.read(options);
  assert.deepStrictEqual(around.messages.map(row => row.stableKey), [4, 5, 6, 7, 8].map(index => f.item(index).stableKey));
  assert.strictEqual(around.windowStart, 4);
  assert.strictEqual(around.windowEnd, 9);
  assert.strictEqual(around.hasMore, true);
  assert.strictEqual(around.hasMoreNewer, true);
  assert.ok(around.olderCursor);
  assert.ok(around.newerCursor);
  await f.assertWorkerParity(options, around);
  const older = f.read({ before: around.olderCursor, limit: 5 });
  assert.deepStrictEqual(older.messages.map(row => row.stableKey), [0, 1, 2, 3].map(index => f.item(index).stableKey));
  await f.assertWorkerParity({ before: around.olderCursor, limit: 5 }, older);
  const newer = f.read({ afterCursor: around.newerCursor, limit: 5 });
  assert.deepStrictEqual(newer.messages.map(row => row.stableKey), [9, 10, 11].map(index => f.item(index).stableKey));
  assert.strictEqual(newer.windowEnd, 12);
  assert.strictEqual(newer.hasMoreNewer, false);
  assert.strictEqual(newer.newerCursor, null);
  await f.assertWorkerParity({ afterCursor: around.newerCursor, limit: 5 }, newer);
});

test('selected v2 around navigation refuses a missing anchor without returning a healthy page', async (t) => {
  const f = v2WindowFixture(t);
  const options = { around: 'missing-stable-key', limit: 5 };
  const page = f.read(options);
  assert.deepStrictEqual(page.messages, []);
  assert.strictEqual(page.cursorStale, true);
  assert.strictEqual(page.error, 'cursor_stale');
  assert.strictEqual(page.expiredReason, 'anchor_missing');
  assert.strictEqual(page.reanchorStableKey, options.around);
  assert.strictEqual(page.resume.mode, 'replace');
  assert.strictEqual(page.total, 12);
  assert.strictEqual(page.authoritative, true);
  assert.strictEqual(page.olderCursor, null);
  assert.strictEqual(page.newerCursor, null);
  await f.assertWorkerParity(options, page);
});

test('Memda watermark rehydrate returns only newer rows when the projection epoch matches', async () => {
  const db = new Database(dbPath, { readonly: true });
  const local = smp.getMemdaHistoryDelta(db, {
    sessionId: SID,
    after: 'row-3',
    projectionEpoch: 1,
    limit: 60,
  });
  db.close();
  assert.equal(local.mode, 'append');
  assert.equal(local.watermarkStale, false);
  assert.deepEqual(local.messages.map((message) => message.historyRowUuid), ['row-4', 'row-5']);
  assert.deepEqual(local.promptEntries, []);
  assert.equal(local.total, 6);
  // v2's projection epoch is always 0 now (no manifest/generation
  // concept left to resolve -- see _memdaProjectionSnapshot).
  assert.equal(local.projection.epoch, 0);

  const viaPool = await pool.request('getMemdaHistoryWindow', {
    dbPath,
    sessionId: SID,
    after: 'row-3',
    projectionEpoch: 1,
    limit: 60,
  });
  assert.deepEqual(viaPool, local, 'worker watermark delta uses the shared reader');
});

test('Memda watermark rehydrate rejects a missing anchor but serves a differing projectionEpoch', () => {
  const db = new Database(dbPath, { readonly: true });
  try {
    const missingAnchor = smp.getMemdaHistoryDelta(db, { sessionId: SID, after: 'missing-row', projectionEpoch: 1, limit: 60 });
    assert.equal(missingAnchor.mode, 'replace');
    assert.equal(missingAnchor.watermarkStale, true);
    assert.equal(missingAnchor.error, 'cursor_expired');
    assert.equal(missingAnchor.expiredReason, 'anchor_missing');
    assert.deepEqual(missingAnchor.messages, []);
    assert.equal(missingAnchor.resume.mode, 'replace');
    assert.equal(missingAnchor.resume.total, missingAnchor.total);

    // A differing projectionEpoch ALONE is no longer a refusal — the anchor ('row-3')
    // resolves fine, so this now serves the newer rows with epochAdvanced:true instead of an
    // empty watermark-stale reply.
    const epochMismatch = smp.getMemdaHistoryDelta(db, { sessionId: SID, after: 'row-3', projectionEpoch: 99, limit: 60 });
    assert.equal(epochMismatch.mode, 'append');
    assert.equal(epochMismatch.watermarkStale, false);
    assert.equal(epochMismatch.epochAdvanced, true);
    assert.deepEqual(epochMismatch.messages.map((message) => message.historyRowUuid), ['row-4', 'row-5']);

    // v2's projection.epoch is always 0 now, so a caller must pass
    // projectionEpoch:0 (not the legacy fixture's resolved epoch of 1) to be "not advanced".
    const paged = smp.getMemdaHistoryDelta(db, {
      sessionId: SID,
      after: 'row-3',
      projectionEpoch: 0,
      limit: 1,
    });
    assert.equal(paged.mode, 'append');
    assert.equal(paged.watermarkStale, false);
    assert.equal(paged.epochAdvanced, false);
    assert.equal(paged.hasMoreNewer, true);
    assert.equal(paged.newerRemaining, 1);
    assert.deepEqual(paged.messages.map((message) => message.historyRowUuid), ['row-4']);
  } finally {
    db.close();
  }
});

// The delta lane accepts an orderingEpoch equal to the current one, and treats
// orderingEpoch:0 (the caller declining to fence) as no fence at all — SID's fixture ordering
// epoch is 4 (set in the top-level before()).
test('an append delta is served when orderingEpoch matches or is omitted (0)', () => {
  const db = new Database(dbPath, { readonly: true });
  try {
    // v2's projection.orderingEpoch is always 0 now (no manifest/
    // ordering-epoch concept left to resolve), so "matches" means orderingEpoch:0, not the
    // legacy fixture's ordering_epoch=4.
    const matching = smp.getMemdaHistoryDelta(db, {
      sessionId: SID, after: 'row-3', projectionEpoch: 1, orderingEpoch: 0, limit: 60,
    });
    assert.equal(matching.mode, 'append');
    assert.equal(matching.watermarkStale, false);
    assert.deepEqual(matching.messages.map((m) => m.historyRowUuid), ['row-4', 'row-5']);

    const unfenced = smp.getMemdaHistoryDelta(db, {
      sessionId: SID, after: 'row-3', projectionEpoch: 1, orderingEpoch: 0, limit: 60,
    });
    assert.equal(unfenced.mode, 'append');
    assert.equal(unfenced.watermarkStale, false);
  } finally {
    db.close();
  }
});

// A caller that sends NO projectionEpoch (0) has not "advanced"
// anything -- there is nothing it advanced FROM. epochAdvanced must require expectedEpoch > 0,
// not just a raw mismatch (the fixture's resolved epoch is 1, so the old
// `projection.epoch !== expectedEpoch` formula alone would wrongly read 1 !== 0 as advanced).
test('projectionEpoch:0 is served with epochAdvanced:false, not treated as advanced', () => {
  const db = new Database(dbPath, { readonly: true });
  try {
    const result = smp.getMemdaHistoryDelta(db, {
      sessionId: SID, after: 'row-3', projectionEpoch: 0, limit: 60,
    });
    assert.equal(result.mode, 'append');
    assert.equal(result.watermarkStale, false);
    assert.equal(result.epochAdvanced, false);
    assert.deepEqual(result.messages.map((m) => m.historyRowUuid), ['row-4', 'row-5']);
  } finally {
    db.close();
  }
});

// An orderingEpoch mismatch is the ONE case in the delta lane that refuses on epoch
// alone (identity/order rewrites a plain projection-epoch bump does not represent).
test("a mismatched orderingEpoch is refused as 'ordering_changed' with the full resume shape", () => {
  const db = new Database(dbPath, { readonly: true });
  try {
    const result = smp.getMemdaHistoryDelta(db, {
      sessionId: SID, after: 'row-3', projectionEpoch: 1, orderingEpoch: 999, limit: 60,
    });
    assert.equal(result.mode, 'replace');
    assert.equal(result.cursorStale, true);
    assert.equal(result.error, 'cursor_expired');
    assert.equal(result.expiredReason, 'ordering_changed');
    assert.equal(result.watermarkStale, false, 'ordering_changed does not imply watermarkStale');
    assert.deepEqual(result.messages, []);
    assert.equal(result.resume.mode, 'replace');
    assert.equal(result.resume.projectionEpoch, result.projection.epoch);
    assert.equal(result.resume.orderingEpoch, result.projection.orderingEpoch);
    assert.equal(result.resume.newestKey, 'row-5', 'the newest row in the fixture');
    assert.equal(result.resume.total, result.total);
  } finally {
    db.close();
  }
});

// Every reply the delta/window/v2 lanes can produce with
// cursorStale === true carries the full five-key resume envelope.
// The "legacy cursor lane" (_staleMemdaCursorResponse, reached only
// through the now-deleted getMemdaHistoryWindow) is retired -- only the delta lane's two
// resume-shape cases survive.
test('every cursorStale reply across the delta lanes carries the full resume shape', () => {
  const db = new Database(dbPath, { readonly: true });
  const assertResumeShape = (result, label) => {
    assert.equal(result.cursorStale, true, `${label}: cursorStale`);
    assert.ok(result.resume, `${label}: resume present`);
    for (const key of ['mode', 'projectionEpoch', 'orderingEpoch', 'newestKey', 'total']) {
      assert.ok(Object.prototype.hasOwnProperty.call(result.resume, key), `${label}: resume.${key}`);
    }
  };
  try {
    // delta lane: anchor missing
    assertResumeShape(
      smp.getMemdaHistoryDelta(db, { sessionId: SID, after: 'missing-row', projectionEpoch: 1, limit: 60 }),
      'delta anchor_missing',
    );
    // delta lane: ordering_changed
    assertResumeShape(
      smp.getMemdaHistoryDelta(db, { sessionId: SID, after: 'row-3', projectionEpoch: 1, orderingEpoch: 999, limit: 60 }),
      'delta ordering_changed',
    );
  } finally {
    db.close();
  }
});

// All four of these pinned getMemdaHistoryWindow-only
// mechanics -- legacy v1/v2 cursor envelope decode/backward-paging, the projection-manifest
// inline-repair snapshot, and dense-index NEGATIVE message_index recovery (a legacy
// message_index quirk with no v2 analog: v2 orders by position_key, never message_index).
// getMemdaHistoryWindow is deleted (v23 dropped the `session_message_rows` table it read; db.js
// refuses its DDL) and the manifest machinery it fed into is deleted with it (see
// _memdaProjectionSnapshot, tests/memda-projection-snapshot-truth.test.js).
test('selected v2 backward cursor keeps its original rows after a pure tail append', async (t) => {
  const f = v2WindowFixture(t);
  const tail = f.read({ limit: 4 });
  const options = { before: tail.olderCursor, limit: 4 };
  const before = f.read(options);
  assert.deepStrictEqual(before.messages.map(row => row.stableKey), [4, 5, 6, 7].map(index => f.item(index).stableKey));
  f.append([12, 13, 14].map(index => f.item(index)));
  const after = f.read(options);
  assert.strictEqual(after.total, 15);
  assert.strictEqual(after.generation, tail.generation);
  assert.strictEqual(after.cursorStale, false);
  assert.deepStrictEqual(after.messages, before.messages, 'appending rows never shifts the stable-key anchored page');
  assert.strictEqual(after.windowStart, before.windowStart);
  assert.strictEqual(after.windowEnd, before.windowEnd);
  assert.strictEqual(after.olderCursor, before.olderCursor);
  await f.assertWorkerParity(options, after);
});

test('selected v2 cursor rejects foreign sessions and changed cutover generations', async (t) => {
  const f = v2WindowFixture(t);
  const tail = f.read({ limit: 4 });
  const same = f.read({ before: tail.olderCursor, limit: 4, preferRichProjection: true });
  assert.strictEqual(same.cursorStale, false, 'an unchanged current generation remains readable');
  const otherId = 'other-v2-window';
  f.append(Array.from({ length: 6 }, (_, index) => f.item(index, otherId)), otherId);
  f.activate(otherId, 6);
  const foreignOptions = { sessionId: otherId, before: tail.olderCursor, limit: 4 };
  const foreign = f.read(foreignOptions);
  assert.deepStrictEqual(foreign.messages, []);
  assert.strictEqual(foreign.cursorStale, true);
  assert.strictEqual(foreign.expiredReason, 'generation_changed');
  assert.strictEqual(foreign.total, 6, 'the foreign session genuinely has readable rows that cannot be reached through this cursor');
  await f.assertWorkerParity(foreignOptions, foreign);
  f.db.prepare('UPDATE conversation_session_cutover_v2 SET import_generation=? WHERE session_id=?').run(f.generation + 1, f.sessionId);
  const options = { before: tail.olderCursor, limit: 4 };
  const changed = f.read(options);
  assert.deepStrictEqual(changed.messages, []);
  assert.strictEqual(changed.cursorStale, true);
  assert.strictEqual(changed.expiredReason, 'generation_changed');
  assert.strictEqual(changed.generation, f.generation + 1);
  assert.strictEqual(changed.resume.mode, 'replace');
  await f.assertWorkerParity(options, changed);
});

// Inline manifest repair and provisionally negative legacy message_index values
// belonged to the deleted storage/index machinery. Current v2 cursor refusal and
// placement-based identity are asserted above without rebuilding those states.

test('cold-source epoch-0 cursor pages remain stable before row admission', () => {
  const history = Array.from({ length: 7 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `source-${index}`,
    uuid: index === 2 ? undefined : `source-uuid-${index}`,
  }));
  const tail = smp.getMemdaSourceHistoryWindow(history, {
    sessionId: SID,
    limit: 5,
  });
  assert.deepEqual(tail.messages.map((message) => message.content), ['source-2', 'source-3', 'source-4', 'source-5', 'source-6']);
  assert.deepEqual(tail.messages.map((message) => message.historyRowUuid), [
    'memda-source:2',
    'source-uuid-3',
    'source-uuid-4',
    'source-uuid-5',
    'source-uuid-6',
  ]);
  assert.equal(tail.windowStart, 2);
  assert.ok(tail.olderCursor);
  assert.equal(smp.decodeMemdaHistoryCursor(tail.olderCursor).beforeMessageUuid, 'memda-source:2');

  // Appending a live tail cannot move the page anchored before source-2.
  history.push({ role: 'assistant', content: 'source-7', uuid: 'source-uuid-7' });
  const older = smp.getMemdaSourceHistoryWindow(history, {
    sessionId: SID,
    before: tail.olderCursor,
    limit: 5,
  });
  assert.deepEqual(older.messages.map((message) => message.content), ['source-0', 'source-1']);
  assert.equal(older.windowStart, 0);
});

test('cold-source history supports durable around and forward cursor windows', () => {
  const history = Array.from({ length: 9 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `source-${index}`,
    uuid: index === 4 ? undefined : `source-uuid-${index}`,
  }));
  const around = smp.getMemdaSourceHistoryWindow(history, {
    sessionId: SID,
    around: 'memda-source:4',
    limit: 5,
  });
  assert.deepEqual(around.messages.map((message) => message.content), [
    'source-2', 'source-3', 'source-4', 'source-5', 'source-6',
  ]);
  assert.equal(around.windowStart, 2);
  assert.equal(around.windowEnd, 7);
  assert.equal(around.hasMore, true);
  assert.equal(around.hasMoreNewer, true);
  assert.ok(around.olderCursor);
  assert.ok(around.newerCursor);

  const newer = smp.getMemdaSourceHistoryWindow(history, {
    sessionId: SID,
    afterCursor: around.newerCursor,
    limit: 5,
  });
  assert.deepEqual(newer.messages.map((message) => message.content), ['source-7', 'source-8']);
  assert.equal(newer.windowStart, 7);
  assert.equal(newer.windowEnd, 9);
  assert.equal(newer.hasMoreNewer, false);
  assert.equal(newer.newerCursor, null);
});

test('cold-source cursor and transport fields reject stale input without dropping metadata', () => {
  const history = [{ role: 'user', content: 'one', uuid: 'one' }];
  const wrongEpoch = smp.encodeMemdaHistoryCursor({ v: 1, s: SID, u: 'one', e: 9 });
  const stale = smp.getMemdaSourceHistoryWindow(history, {
    sessionId: SID,
    before: wrongEpoch,
    limit: 1,
  });
  assert.equal(stale.cursorStale, true);
  assert.equal(stale.error, 'cursor_stale');
  assert.equal(smp.decodeMemdaHistoryCursor('x'.repeat(2049)), null);

  assert.deepEqual(smp.memdaHistoryPageFields({
    olderCursor: null,
    newerCursor: 'next-page',
    hasMoreNewer: true,
    windowStart: 4,
    windowEnd: 8,
    firstMessageIndex: null,
    lastMessageIndex: 12,
    cursorStale: true,
    projection: { valid: false, status: 'invalid' },
    error: 'cursor_stale',
  }), {
    olderCursor: null,
    newerCursor: 'next-page',
    hasMoreNewer: true,
    windowStart: 4,
    windowEnd: 8,
    firstMessageIndex: null,
    lastMessageIndex: 12,
    cursorStale: true,
    projection: { valid: false, status: 'invalid' },
    error: 'cursor_stale',
  });
});

// Only the two HUMAN prompts (idx 0, 3) own a
// turn. The skill body (idx 2) and the subagent prompt (idx 5) are harness rows:
// they stay in the page -- they are context, not noise to drop -- but they belong
// to the human turn they follow rather than opening one of their own.
test('getMessagesTurnPage: human prompts at [0,3] → 2 turns, slices newest', () => {
  const db = new Database(dbPath, { readonly: true });
  const all = smp.getMessagesTurnPage(db, { sessionId: SID, offset: 0, limit: 50 });
  assert.equal(all.page_kind, 'turns');
  assert.equal(all.total, 2, 'two turns: [0,3), [3,6)');
  assert.equal(all.turn_count, 2);
  // newest single turn = the second human prompt and everything after it.
  const newest = smp.getMessagesTurnPage(db, { sessionId: SID, offset: 0, limit: 1 });
  assert.equal(newest.turn_count, 1);
  assert.deepEqual(newest.messages.map((m) => m.text),
    ['second question', 'another answer', 'subagent prompt']);
  assert.equal(newest.has_more, true);
  assert.equal(newest.total_messages, 6);
  // _v2MessagesTurnPage has no first_message_index/end_message_index
  // fields -- those were legacy message_index-positional bounds; v2 groups by turn_id/
  // position_key instead (first_turn_index/last_turn_index, already asserted via turn_count).
  db.close();
});

test('parseJsonlTail worker op == in-process lib tail parse (durable-tail parity)', async () => {
  const { _parseJsonlTailIntoMessages } = require('../lib/jsonl-conversation-parser');
  const jsonlPath = path.join(tmpDir, 'live.jsonl');
  const lines = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'tail question' }, timestamp: '2026-02-01T00:00:00Z', uuid: 'u1' }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'tail answer' }] }, timestamp: '2026-02-01T00:00:01Z', uuid: 'a1' }),
  ];
  fs.writeFileSync(jsonlPath, lines.join('\n') + '\n');
  const size = fs.statSync(jsonlPath).size;
  const maxBytes = 1024 * 1024;

  const local = [];
  _parseJsonlTailIntoMessages(jsonlPath, size, local, { maxBytes });
  const viaPool = await pool.request('parseJsonlTail', { path: jsonlPath, size, maxBytes });
  assert.ok(Array.isArray(viaPool.messages), 'worker returns a messages array');
  assert.deepEqual(viaPool.messages, local, 'worker tail parse == in-process lib tail parse');
});

test('projectSessionMessagesPage worker op == in-process module (merge + exclude parity)', async () => {
  const proj = require('../lib/session-messages-projection');
  const base = [
    { role: 'user', text: 'first question', timestamp: '2026-01-01T00:00:00Z', uuid: 'u1' },
    { role: 'assistant', text: 'first answer', timestamp: '2026-01-01T00:00:01Z', uuid: 'a1' },
    { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'second question', timestamp: '2026-01-01T00:00:02Z', uuid: 'u2', turnId: 'turn-2' },
  ];
  // A live stream tail that appends a new assistant turn.
  const streamEvents = [
    { role: 'assistant', kind: 'assistant_progress_summary', text: 'streamed tail answer', timestamp: '2026-01-01T00:00:03Z', eventId: 'e1', source: 'session-stream', live: true, activeTurnId: 'turn-2', turnId: 'turn-2' },
  ];
  // Hide-list exclusion: drop 'first answer' by text hash (text-only match, no timestamp).
  const exclusionRows = [{ role: 'assistant', text_hash: proj.sessionMessageTextHash('first answer'), timestamp: '' }];
  const inputs = { baseMessages: base, streamEvents, skipStreamTail: false, exclusionRows, filterCodexSynthetic: false, imageManifests: null };

  const local = proj.projectSessionMessagesPage(inputs);
  const viaPool = await pool.request('projectSessionMessagesPage', inputs);
  assert.deepEqual(viaPool, local, 'worker projection == in-process projection (byte-identical)');
  // sanity: exclusion dropped one base message; the stream tail added one.
  assert.equal(local.visibleBaseCount, 2, "'first answer' excluded from base (3 -> 2)");
  assert.ok(local.visibleMergedCount >= local.visibleBaseCount, 'merged (base+tail) >= base');
  assert.ok(local.messages.some((m) => m.text === 'streamed tail answer'), 'stream tail merged in');
  assert.ok(!local.messages.some((m) => m.text === 'first answer'), 'excluded message absent from output');
});

test('projectSessionMessagesPage: skipStreamTail bypasses the merge (parity)', async () => {
  const proj = require('../lib/session-messages-projection');
  const base = [{ role: 'user', text: 'q', timestamp: '2026-01-01T00:00:00Z' }];
  const inputs = { baseMessages: base, streamEvents: [{ role: 'assistant', text: 'ignored', timestamp: 't', eventId: 'e' }], skipStreamTail: true, exclusionRows: [], filterCodexSynthetic: false, imageManifests: null };
  const local = proj.projectSessionMessagesPage(inputs);
  const viaPool = await pool.request('projectSessionMessagesPage', inputs);
  assert.deepEqual(viaPool, local);
  assert.equal(local.streamEventCount, 0, 'skipStreamTail => no merge, no stream events counted');
  assert.equal(local.messages.length, 1, 'tail ignored');
});

test('read-pool worker op returns IDENTICAL pages to the in-process shared call (parity)', async () => {
  const db = new Database(dbPath, { readonly: true });
  for (const mode of ['messages', 'turns']) {
    const local = mode === 'turns'
      ? smp.getMessagesTurnPage(db, { sessionId: SID, offset: 0, limit: 2 })
      : smp.getMessagesPage(db, { sessionId: SID, offset: 0, limit: 2 });
    const viaPool = await pool.request('getSessionMessagesPage', { dbPath, sessionId: SID, offset: 0, limit: 2, mode });
    assert.deepEqual(viaPool, local, `worker op == in-process for mode=${mode}`);
  }
  db.close();
});

test('getSessionMessagesArray worker op framed result == in-process shared array', async () => {
  const db = new Database(dbPath, { readonly: true });
  const local = smp.getMessagesArray(db, { sessionId: SID });
  db.close();
  const got = await pool.request('getSessionMessagesArray', { dbPath, sessionId: SID });
  assert.ok(Array.isArray(got), 'worker framed transport reconstructs the array');
  assert.deepEqual(got, local, 'worker array == in-process shared getMessagesArray');
  assert.equal(got.length, 6, 'all 6 seeded rows, position_key ASC');
  assert.equal(got[0].text, 'first question');
  // A context_note row is role:'user' now, not 'system' --
  // and v2 messages carry provenance, not a legacy `metadata` blob.
  assert.equal(got[5].role, 'user');
  assert.equal(got[5].provenance, 'subagent');
});

test('getSessionMessagesArray worker op: unknown session → empty array', async () => {
  const got = await pool.request('getSessionMessagesArray', { dbPath, sessionId: 'no-such-session' });
  assert.deepEqual(got, []);
});

test('bulk export op reads, filters, and renders finished response bytes', async () => {
  const got = await pool.request('buildSessionExportResponse', {
    dbPath,
    rowSourceId: SID,
    format: 'json',
    exclusionRows: [],
    filterCodexSynthetic: false,
    meta: {
      sessionName: 'Parity conversation',
      sessionId: SID,
      projectPath: '/tmp/parity',
      createdAt: '2026-01-01T00:00:00Z',
    },
  });
  assert.ok(Buffer.isBuffer(got?.__resultBuffer));
  const exported = JSON.parse(got.__resultBuffer.toString('utf8'));
  assert.equal(exported.session.id, SID);
  assert.equal(exported.session.name, 'Parity conversation');
  // A harness row is CONTEXT, not noise -- the
  // skill body is kept and exported like any other row instead of being dropped
  // by a text regex. It simply owns no turn (see the turn-page test above).
  assert.equal(exported.message_count, 6);
  assert.deepEqual(exported.messages.map((message) => message.text), [
    'first question',
    'an answer',
    'Base directory for this skill: /x/y',
    'second question',
    'another answer',
    'subagent prompt',
  ]);

  const missing = await pool.request('buildSessionExportResponse', {
    dbPath,
    rowSourceId: 'no-such-session',
    format: 'json',
    meta: { sessionId: 'no-such-session' },
  });
  assert.deepEqual(missing, { empty: true });
});

test('getCanonicalConversationResponse returns one worker-built legacy response buffer', async () => {
  const raw = await pool.request('getCanonicalConversationResponse', { dbPath, sessionId: SID });
  assert.ok(raw && Buffer.isBuffer(raw.__resultBuffer));
  const conversation = JSON.parse(raw.__resultBuffer.toString('utf8'));
  assert.equal(conversation.ctm_session_id, SID);
  assert.equal(conversation.messages_len, 6);
  assert.equal(JSON.parse(conversation.messages).length, 6);

  const missing = await pool.request('getCanonicalConversationResponse', { dbPath, sessionId: 'missing' });
  assert.ok(Buffer.isBuffer(missing.__resultBuffer));
  assert.equal(missing.__resultBuffer.length, 0, 'empty buffer distinguishes not-found from saturation');
});

test('getSessionMessagesRecent uses a bounded descending query without COUNT', async () => {
  const page = await pool.request('getSessionMessagesRecent', { dbPath, sessionId: SID, limit: 3 });
  assert.deepEqual(page.messages.map((message) => message.text), ['second question', 'another answer', 'subagent prompt']);
  assert.equal(page.messages.length, 3);
});

test('getMessagesRecent never prepares COUNT or an unbounded row query', () => {
  const db = new Database(dbPath, { readonly: true });
  const prepared = [];
  const originalPrepare = db.prepare;
  db.prepare = function prepareSpy(sql, ...args) {
    prepared.push(String(sql));
    return originalPrepare.call(this, sql, ...args);
  };
  try {
    const page = smp.getMessagesRecent(db, { sessionId: SID, limit: 2 });
    assert.equal(page.messages.length, 2);
    assert.ok(prepared.every((sql) => !/COUNT\s*\(/i.test(sql)), 'recent preview has no COUNT');
    // The v2 branch orders by p.position_key DESC, not the legacy
    // message_index DESC.
    assert.ok(prepared.some((sql) => /ORDER BY p\.position_key DESC LIMIT \?/i.test(sql)));
  } finally {
    db.close();
  }
});

// Foundation: the bounded page reader windows by ROW POSITION (ORDER BY message_index ASC,
// positional LIMIT/OFFSET), so a NON-DENSE store (message_index gaps — the shape of a giant session
// that spans a wide index range) windows
// IDENTICALLY to its dense re-indexing. This is what makes it safe to serve stale/non-dense giants
// from the bounded page instead of the O(rows) cache/JSONL ladder: same rows in, same window out.
test('getMessagesPage/TurnPage are message_index-GAP-agnostic (non-dense == dense re-index)', () => {
  const gapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-smp-gap-'));
  const gapDbPath = path.join(gapDir, 'gap.db');
  const wdb = new Database(gapDbPath);
  wdb.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ctm_session_id TEXT NOT NULL, message_index INTEGER NOT NULL, role TEXT, text TEXT,
    timestamp TEXT, meta TEXT, source_path TEXT DEFAULT '', byte_start INTEGER DEFAULT 0,
    byte_end INTEGER DEFAULT 0, message_uuid TEXT DEFAULT '', order_key TEXT NOT NULL DEFAULT '',
    UNIQUE(ctm_session_id, message_index));`);
  const ins = wdb.prepare('INSERT INTO session_message_rows (ctm_session_id, message_index, role, text, timestamp, meta) VALUES (?,?,?,?,?,?)');
  // The SAME six logical messages, seeded once with GAPPED indices (tool/meta events consumed the
  // skipped indices — never became rows) and once DENSE. A wide, rounded max index stands in for a giant.
  const logical = [
    ['user', 'q1', '2026-01-01T00:00:00Z'],
    ['assistant', 'a1', '2026-01-01T00:00:01Z'],
    ['user', 'q2', '2026-01-01T00:00:02Z'],
    ['assistant', 'a2', '2026-01-01T00:00:03Z'],
    ['user', 'q3', '2026-01-01T00:00:04Z'],
    ['assistant', 'a3', '2026-01-01T00:00:05Z'],
  ];
  const gapIdx = [0, 7, 15, 512, 4096, 8000]; // non-contiguous, minIndex 0, maxIndex 8000
  logical.forEach(([role, text, ts], i) => ins.run('gap', gapIdx[i], role, text, ts, null));
  logical.forEach(([role, text, ts], i) => ins.run('dense', i, role, text, ts, null));
  wdb.close();

  const db = new Database(gapDbPath, { readonly: true });
  try {
    for (const [off, lim] of [[0, 2], [2, 2], [0, 6], [4, 10]]) {
      const g = smp.getMessagesPage(db, { sessionId: 'gap', offset: off, limit: lim });
      const d = smp.getMessagesPage(db, { sessionId: 'dense', offset: off, limit: lim });
      assert.deepEqual(g.messages.map((m) => m.text), d.messages.map((m) => m.text),
        `getMessagesPage window identical for gapped vs dense (offset=${off} limit=${lim})`);
      assert.equal(g.total, d.total, 'total is a COUNT(*), independent of index gaps');
      assert.equal(g.has_more, d.has_more, 'has_more derives from positional window, not index value');
    }
    // Turn detection also scans the ordered rows positionally — gaps must not change turn boundaries.
    const gt = smp.getMessagesTurnPage(db, { sessionId: 'gap', offset: 0, limit: 50 });
    const dt = smp.getMessagesTurnPage(db, { sessionId: 'dense', offset: 0, limit: 50 });
    assert.equal(gt.total, dt.total, 'same turn count for gapped vs dense');
    assert.deepEqual(gt.messages.map((m) => m.text), dt.messages.map((m) => m.text),
      'turn-page messages identical for gapped vs dense');
  } finally {
    db.close();
    try { fs.rmSync(gapDir, { recursive: true, force: true }); } catch {}
  }
});

// Source guard: the Conversation API has one bounded row-backed serving path.
test('source guard: stale row-backed responses never enter the retired cache ladder', () => {
  // shard: apiSessionMessages moved to lib/api/session-messages.js; read server.js plus that
  // module (deps prefix stripped) and bound the slice at the module's next declaration.
  const src = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
    + require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js')))
      .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
  const start = src.indexOf('async function apiSessionMessages(');
  const end = src.indexOf('\nasync function _computePromptMessagesFromFreshestSource', start);
  assert.ok(start >= 0 && end > start);
  const handler = src.slice(start, end);
  assert.match(handler, /_buildSessionMessagesPageResponseFromRowsOffThread/);
  assert.doesNotMatch(handler, /_fetchSessionMessagesArrayOffThread|sendMessages|conversation-cache|jsonl/);
});

// The legacy `session_message_rows.kind` sidecar column
// ('conversation'/'activity', bolted on with an ALTER TABLE) this test built is retired along
// with the table -- v2's kind vocabulary is the 9-kind DURABLE_KINDS set (user_prompt,
// context_note, assistant_final, assistant_progress, assistant_reasoning, reasoning_hidden,
// activity_summary, assistant_progress_summary, assistant_context_summary), which every v2
// row already carries by construction (see packages/shared/conversation-admission.js) -- there is no
// separate "sidecar kind" concept left to preserve/exclude. The provenance-and-kind-aware
// prompt-entry filter this test's "exclude them from prompts" half cared about is covered by
// the promptEntries fix pinned in "Memda watermark rehydrate returns only newer rows".
// The separate legacy sidecar column is retired; the executed v2 kind/provenance,
// setup-owner and watermark tests above retain its live presentation obligations.

// getMemdaHistoryDelta (append-mode / watermark reads -- the row-store
// refetch a client's conversation-updated push triggers mid-turn) used to reply with NO
// sourceAuthority/authoritative/catchingUp fields, unlike createMemdaHistorySourceSelection's
// full-window reply (lib/memda-history-source-selection.js). Without a stamp,
// _memdaRowHistoryForCtmId's cutover early-return branch (server.js) never recognized an
// append-mode delta as self-proving and fell through to the legacy row/file-size freshness
// gate, which false-positives 'freshness_gate' on a growing jsonl during any running turn.
// The legacy `session_message_rows` (+ its manifest/
// generation/projection-state sidecars) fixture this test used to seed is retired -- v23
// dropped the table and db.js refuses its DDL, so getMemdaHistoryDelta is v2-only now.
// `seedSession` seeds v2 items instead; `_memdaDeltaCutoverAuthorityFields`
// (lib/session-messages-page.js) is untouched here -- its 'v2'/'legacy'
// sourceAuthority stamp is a pure function of the cutover STATE label, not of which store
// actually holds data, so the expected labels below are unchanged even though there is no
// readable legacy store behind the 'legacy' stamp any more.
test('Memda watermark delta stamps the cutover authority exactly like the full-window reader', () => {
  const { ensureMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-smp-delta-authority-'));
  const cutoverDbPath = path.join(dir, 'task-manager.db');
  const cdb = new Database(cutoverDbPath);
  try {
    ensureConversationStoreV2(cdb);
    ensureMemdaHistoryCutoverV2(cdb);

    const seedSession = (sessionId) => {
      commitConversationBatchV2(cdb, {
        items: [
          {
            stableKey: `${sessionId}-row-0`, sessionId, turnId: `${sessionId}-row-0`,
            kind: 'user_prompt', provenance: 'human', text: 'q1', provider: 'memda', model: null,
            createdAtMs: 1_767_225_600_000, positionKey: 'order-0',
          },
          {
            stableKey: `${sessionId}-row-1`, sessionId, turnId: `${sessionId}-row-0`,
            kind: 'assistant_final', provenance: '', text: 'a1', provider: 'memda', model: null,
            createdAtMs: 1_767_225_601_000, positionKey: 'order-1',
          },
        ],
        cursor: {
          sourceId: `memda:${sessionId}`, provider: 'memda', sourceFingerprint: `fp-${sessionId}`,
          byteOffset: 2, sourceSize: 2, parserVersion: 2,
        },
        snapshotComplete: true,
        snapshotSessionId: sessionId,
        nowMs: 1_767_225_601_000,
      });
    };

    // ACTIVE cutover -> 'v2': createMemdaHistorySourceSelection uses 'v2' as the
    // active-state default and upgrades to 'structured-projection' only when a rich projection is
    // proven for the exact cursor -- which a bounded forward delta never proves. Stamping
    // 'structured-projection' here made catchUpKind() (memda-history-hydration.js) return 'none',
    // so server.js served a LAGGING delta as fully settled instead of catching up.
    const activeSid = 'sess-cutover-active';
    seedSession(activeSid);
    cdb.prepare(`INSERT INTO conversation_session_cutover_v2
      (session_id, source_id, state, import_generation, updated_at_ms)
      VALUES (?, ?, 'active', 3, 1000)`).run(activeSid, `memda:${activeSid}`);
    const activeDelta = smp.getMemdaHistoryDelta(cdb, {
      sessionId: activeSid, after: `${activeSid}-row-0`, projectionEpoch: 1, limit: 60,
    });
    assert.equal(activeDelta.watermarkStale, false, 'sanity: the fence must actually resolve');
    assert.equal(activeDelta.sourceAuthority, 'v2');
    assert.equal(activeDelta.authoritative, true);
    assert.equal(activeDelta.catchingUp, false);
    assert.equal(activeDelta.degraded, false);
    assert.equal(activeDelta.generation, 3);
    assert.equal(activeDelta.migrationReason, '');

    // A stale-watermark reply on the SAME active session must keep its recovery signal AND
    // carry the same authority stamp (the P11 double-read branch checks watermarkStale first).
    const activeStale = smp.getMemdaHistoryDelta(cdb, {
      sessionId: activeSid, after: 'missing-watermark', projectionEpoch: 1, limit: 60,
    });
    assert.equal(activeStale.watermarkStale, true);
    assert.equal(activeStale.error, 'cursor_expired');
    assert.equal(activeStale.expiredReason, 'anchor_missing');
    assert.equal(activeStale.sourceAuthority, 'v2');

    // Non-active (import-incomplete) cutover -> 'legacy', mirroring the wrapper's legacy branch.
    const migratingSid = 'sess-cutover-migrating';
    seedSession(migratingSid);
    cdb.prepare(`INSERT INTO conversation_session_cutover_v2
      (session_id, source_id, state, import_generation, updated_at_ms)
      VALUES (?, ?, 'migrating', 1, 1000)`).run(migratingSid, `memda:${migratingSid}`);
    const migratingDelta = smp.getMemdaHistoryDelta(cdb, {
      sessionId: migratingSid, after: `${migratingSid}-row-0`, projectionEpoch: 1, limit: 60,
    });
    assert.equal(migratingDelta.sourceAuthority, 'legacy');
    assert.equal(migratingDelta.authoritative, true);
    assert.equal(migratingDelta.catchingUp, true);
    assert.equal(migratingDelta.degraded, false);
    assert.equal(migratingDelta.migrationReason, 'v2_cutover_migrating');

    // No cutover row at all (a session that never enrolled) -> defaults to 'legacy',
    // catchingUp:false, exactly like createMemdaHistorySourceSelection's 'legacy' state default.
    const noCutoverSid = 'sess-cutover-none';
    seedSession(noCutoverSid);
    const noCutoverDelta = smp.getMemdaHistoryDelta(cdb, {
      sessionId: noCutoverSid, after: `${noCutoverSid}-row-0`, projectionEpoch: 1, limit: 60,
    });
    assert.equal(noCutoverDelta.sourceAuthority, 'legacy');
    assert.equal(noCutoverDelta.catchingUp, false);
    assert.equal(noCutoverDelta.migrationReason, '');
  } finally {
    cdb.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// A retired test originally proved a DISTINCTION: the v2-lane window's projection epoch
// came from the legacy manifest table (`memda_history_projection_manifests`), a different
// number space than the cutover's `import_generation` -- and
// that the two must agree so a delta lane accepts the window's watermark. The manifest
// machinery is deleted entirely: _memdaProjectionSnapshot's v2
// branch always reports epoch:0/orderingEpoch:0 (see tests/memda-projection-snapshot-truth.test.js),
// so there is no separate manifest-epoch number space left to distinguish from the cutover
// generation -- the two-lanes-must-agree property this test proved is now vacuously true (both
// lanes read the SAME always-0 epoch). Retired rather than rewritten to assert a tautology.
// Separate manifest epochs are retired. The executed projection-snapshot truth
// and window/delta authority tests own the current zero-epoch contract.

// A v2/structured window stamps every message's
// historyRowUuid as its v2 stable_key (_v2HistoryMessage), which is a DIFFERENT digest than
// the legacy row store's message_uuid used to be. Once a session's cutover is active, the
// client's remembered `after` watermark is a v2 stable_key.
// The legacy row store this fixture used to seed alongside
// v2 is retired -- v23 dropped the
// table and db.js refuses its DDL, and getMemdaHistoryDelta no longer has a legacy uuid anchor
// path to try at all (it is v2-anchor-only now), so there is nothing left to be disjoint FROM.
function v2AnchorFixture() {
  const { ensureMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
  const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-smp-v2-anchor-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  const sessionId = 'sess-v2-anchor';
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);

  const commit = (items) => commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `memda:${sessionId}`, provider: 'memda', sourceFingerprint: `fp:${sessionId}`,
      byteOffset: 100, sourceSize: 100, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: sessionId,
    nowMs: 1_700_000_100_000,
  });
  const item0 = {
    stableKey: 'v2-anchor-0', sessionId, turnId: 'turn-0', kind: 'user_prompt', provenance: 'human',
    text: 'v2 question 0', provider: 'memda', model: 'fixture',
    createdAtMs: 1_700_000_000_000, positionKey: 'pos-000000',
  };
  const item1 = {
    stableKey: 'v2-anchor-1', sessionId, turnId: 'turn-0', kind: 'assistant_final',
    text: 'v2 answer 0', provider: 'memda', model: 'fixture',
    createdAtMs: 1_700_000_000_001, positionKey: 'pos-000001',
  };
  commit([item0, item1]);
  db.prepare(`INSERT INTO conversation_session_cutover_v2
    (session_id, source_id, state, import_generation, updated_at_ms, activated_at_ms)
    VALUES (?, ?, 'active', 7, 1000, 1000)`).run(sessionId, `memda:${sessionId}`);

  // "two newer items are placed" AFTER the client's remembered newest visible stable_key.
  // commitConversationBatchV2's snapshotComplete:true treats each call as the FULL current
  // state for the session -- anything omitted is tombstoned (visible:0) -- so this batch
  // must be cumulative, not just the two new items.
  commit([item0, item1, {
    stableKey: 'v2-anchor-2', sessionId, turnId: 'turn-1', kind: 'user_prompt', provenance: 'human',
    text: 'v2 question 1', provider: 'memda', model: 'fixture',
    createdAtMs: 1_700_000_000_002, positionKey: 'pos-000002',
  }, {
    stableKey: 'v2-anchor-3', sessionId, turnId: 'turn-1', kind: 'assistant_final',
    text: 'v2 answer 1', provider: 'memda', model: 'fixture',
    createdAtMs: 1_700_000_000_003, positionKey: 'pos-000003',
  }]);

  return { db, dir, sessionId };
}

test('an append watermark that is a v2 stable_key resolves and serves the v2 forward page', () => {
  const { db, dir, sessionId } = v2AnchorFixture();
  try {
    const delta = smp.getMemdaHistoryDelta(db, {
      sessionId, after: 'v2-anchor-1', projectionEpoch: 8101, limit: 60,
    });
    assert.equal(delta.mode, 'append');
    assert.equal(delta.watermarkStale, false);
    assert.equal(delta.cursorStale, undefined, 'no cursorStale on a served page');
    assert.equal(delta.error, undefined);
    assert.equal(delta.sourceAuthority, 'v2');
    assert.deepEqual(delta.messages.map((m) => m.historyRowUuid), ['v2-anchor-2', 'v2-anchor-3']);
  } finally {
    db.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('v2-stable_key resolution still fences on ordering epoch, and an unknown key on both paths is anchor_missing', () => {
  const { db, dir, sessionId } = v2AnchorFixture();
  try {
    const orderingMismatch = smp.getMemdaHistoryDelta(db, {
      sessionId, after: 'v2-anchor-1', projectionEpoch: 8101, orderingEpoch: 999, limit: 60,
    });
    assert.equal(orderingMismatch.error, 'cursor_expired');
    assert.equal(orderingMismatch.expiredReason, 'ordering_changed');
    assert.deepEqual(orderingMismatch.messages, []);

    const unknown = smp.getMemdaHistoryDelta(db, {
      sessionId, after: 'not-a-real-identity-anywhere', projectionEpoch: 8101, limit: 60,
    });
    assert.equal(unknown.error, 'cursor_expired');
    assert.equal(unknown.expiredReason, 'anchor_missing');
    assert.equal(unknown.watermarkStale, true);
  } finally {
    db.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// The legacy message_uuid anchor path this pinned (tried
// FIRST, before the v2-stable_key fallback) is deleted from getMemdaHistoryDelta entirely --
// the v2 stable_key lookup is the ONLY anchor path left (see lib/session-messages-page.js).
// A legacy-shaped watermark like 'legacy-row-0' now simply fails to resolve as a v2 stable_key
// and returns anchor_missing, which the case above already pins via its "unknown key" case.
// The legacy UUID delta lookup is retired. The case above executes the current
// stable-key lookup and verifies that unknown identities refuse with anchor_missing.

// _memdaHistoryDeltaFromV2Anchor unconditionally restamps whatever
// getMemdaHistoryWindowV2 returns as mode:'append'/watermarkStale:false -- an unservable v2
// page (getMemdaHistoryWindowV2's own cursor-generation refusal) would be relabelled a
// healthy served append with zero rows and NO expiry signal at all. Reproduce the refusal
// through the real anchor path by mutating the cutover generation between the anchor read
// (the v2Anchor stable_key lookup) and the page read (the fresh cursor round-trip inside
// _memdaHistoryDeltaFromV2Anchor) to a value the v2 cursor codec cannot round-trip
// (Number.isSafeInteger fails) -- the exact shape a genuine cutover-generation drift between
// those two reads would produce.
test('a v2-anchor page whose cutover generation drifted to an un-round-trippable value refuses with cursor_expired, not a zero-row healthy append', () => {
  const { db, dir, sessionId } = v2AnchorFixture();
  try {
    db.prepare(`UPDATE conversation_session_cutover_v2 SET import_generation = ? WHERE session_id = ?`)
      .run(9007199254740993, sessionId);
    const delta = smp.getMemdaHistoryDelta(db, {
      sessionId, after: 'v2-anchor-1', projectionEpoch: 8101, limit: 60,
    });
    assert.equal(delta.error, 'cursor_expired');
    assert.equal(delta.expiredReason, 'generation_changed');
    assert.ok(delta.resume, 'a resume block is present');
    assert.deepEqual(delta.messages, []);
    assert.notEqual(delta.mode, 'append', 'must not be relabelled a healthy served append');
  } finally {
    db.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ===========================================================================
// H1b-v2 SQL namespace observation for the Memda history PAGE producer (append-only).
//
// lib/session-messages-page.js gains ONE concrete entry point,
// `getMemdaHistoryPage(db, options, context)`. The optional THIRD argument is the caller's
// immutable bootstrap identity ({ serverBootId }), captured once through the EXISTING
// lib/read-pool-history-context.js leaf before any SQL; together with the trimmed
// options.sessionId and the constant view 'memda-messages-v2' it forms the getter context for
// the EXISTING persisted-namespace getter (lib/history-view-proof-reader.js). The getter runs on
// the SAME caller-owned (owned deferred or borrowed) snapshot as the content -- the delta reader
// (getMemdaHistoryDelta) when `options.after` is truthy, else the selected-window reader
// (getSelectedMemdaHistoryWindow) -- so one response describes one set of SQLite bytes.
//
// It adds ONE own conditional field: `historyViewProof` on a served page, or
// `resumeHistoryViewProof` on a cursor/watermark expiry target. A missing or transitional
// persisted namespace keeps the real content with an own null; a missing/invalid third argument
// keeps today's EXACT page and prepares no identity SQL. This is persisted-namespace syntax for
// the bytes actually read -- never source completeness, resident continuity or raw-source
// authority.
//
// NOTE: these cases assert the FUTURE interface -- `getMemdaHistoryPage` does not exist on this
// base, so each direct case asserts the export BEFORE calling it (one deliberate failing
// assertion, never an accidental TypeError). Nothing is fabricated: real migrations, real writer
// commits through commitConversationBatchV2 and the caller's own SQLite handles (no seeded
// UUID/lifetime/counter, no bare db.initDb()).
// ===========================================================================

const { migrateToV36: h1bV2MigrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');

const H1B_V2_PROOF_KEYS_FOR_TEST = [
  'version', 'serverBootId', 'storeEpoch', 'canonicalSessionId',
  'view', 'population', 'historyLifetimeId', 'orderingRevision',
];
const H1B_V2_OBSERVATION_FIELDS_FOR_TEST = [
  'historyViewProof', 'historyViewProofError', 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
];
const H1B_V2_BOOT_A_FOR_TEST = '11111111-1111-4111-8111-111111111111';
const H1B_V2_BOOT_B_FOR_TEST = '22222222-2222-4222-8222-222222222222';
const H1B_V2_VIEW_FOR_TEST = 'memda-messages-v2';
const H1B_V2_OTHER_SID_FOR_TEST = 'h1b-v2-mutated-caller-options-sid';

// The real v36 migration births the store epoch; the fixture's own commit already birthed the
// session's generation row (revision two) and its random history lifetime. Nothing is seeded.
function h1bV2MigrateNamespaceForTest(writer) {
  h1bV2MigrateToV36({ getDb: () => writer, setSchemaVersion: () => {} });
}

// The assertion oracle: the real persisted namespace read back through native SQL.
function h1bV2PersistedNamespaceForTest(reader, sessionId) {
  return reader.prepare(
    'SELECT epoch,'
    + ' (SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?) AS lifetime,'
    + ' (SELECT CAST(generation AS TEXT) FROM conversation_session_generation_v2 WHERE session_id=?) AS revision'
    + ' FROM conversation_store_epoch_v2 WHERE id=1',
  ).get(sessionId, sessionId);
}

function h1bV2ExpectedProofForTest({ serverBootId, sessionId, persisted }) {
  return {
    version: 1,
    serverBootId,
    storeEpoch: persisted.epoch,
    canonicalSessionId: sessionId,
    view: H1B_V2_VIEW_FOR_TEST,
    population: 'materialized',
    historyLifetimeId: persisted.lifetime,
    orderingRevision: persisted.revision,
  };
}

function h1bV2AssertServedProofForTest(page, expectedProof, label) {
  assert.strictEqual(Object.hasOwn(page, 'historyViewProof'), true, `${label}: a served page carries an own historyViewProof`);
  assert.strictEqual(Object.hasOwn(page, 'resumeHistoryViewProof'), false, `${label}: a served page never carries the expiry target`);
  assert.strictEqual(Object.hasOwn(page, 'historyViewProofError'), false, `${label}: a successful observation carries no failure marker`);
  assert.strictEqual(Object.hasOwn(page, 'resumeHistoryViewProofError'), false, `${label}: a successful observation carries no expiry marker`);
  assert.strictEqual(Object.isFrozen(page.historyViewProof), true, `${label}: the proof is a frozen DTO`);
  assert.deepStrictEqual(Object.keys(page.historyViewProof), H1B_V2_PROOF_KEYS_FOR_TEST,
    `${label}: exactly the eight persisted scalars, in order`);
  assert.deepStrictEqual({ ...page.historyViewProof }, expectedProof,
    `${label}: the real persisted SQL values under the captured boot`);
}

function h1bV2AssertTargetProofForTest(page, expectedProof, label) {
  assert.strictEqual(Object.hasOwn(page, 'resumeHistoryViewProof'), true, `${label}: the expiry target carries an own resumeHistoryViewProof`);
  assert.strictEqual(Object.hasOwn(page, 'historyViewProof'), false, `${label}: an expiry target never claims resident proof`);
  assert.strictEqual(Object.hasOwn(page, 'historyViewProofError'), false, `${label}: a qualified target is not an observation failure`);
  assert.strictEqual(Object.hasOwn(page, 'resumeHistoryViewProofError'), false, `${label}: a qualified target is not an observation failure`);
  assert.strictEqual(Object.isFrozen(page.resumeHistoryViewProof), true, `${label}: the target proof is a frozen DTO`);
  assert.deepStrictEqual(Object.keys(page.resumeHistoryViewProof), H1B_V2_PROOF_KEYS_FOR_TEST,
    `${label}: exactly the eight persisted scalars, in order`);
  assert.deepStrictEqual({ ...page.resumeHistoryViewProof }, expectedProof,
    `${label}: the real persisted SQL values under the captured boot`);
}

// Observe (never rewrite) the caller's handle and optionally fail ONE statement. The optional
// `beforeThrow()` hook lets the TEST mutate native state (for example roll back the CALLER's own
// transaction) immediately before the injected error; production only ever sees the failure.
// No production source is read or parsed here, and no fake generation/proof is minted.
function h1bV2ObservedReaderForTest(target, fault = null) {
  const statements = [];
  const wrapped = new Proxy(target, {
    get(db, key) {
      if (key === 'prepare') return (sql) => {
        statements.push(String(sql));
        // INJECTED fault: a controlled statement failure, never native corruption/locking proof.
        if (fault && fault.matches.test(String(sql))) {
          if (typeof fault.beforeThrow === 'function') fault.beforeThrow();
          throw fault.error;
        }
        return target.prepare(sql);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { wrapped, prepared: (pattern) => statements.filter((sql) => pattern.test(sql)) };
}

// A real writer correction: a v2 batch that changes an existing row's content. It advances the
// session's canonical revision (generation + 1) while keeping the born history lifetime -- the
// only mutation this batch needs, and no fabricated namespace SQL.
function h1bV2CorrectItemForTest(f, index, text, byteOffset) {
  const result = commitConversationBatchV2(f.writer, {
    items: [{ ...f.items[index], text }],
    cursor: {
      sourceId: `memda:${f.sessionId}`, provider: 'memda', sourceFingerprint: 'snapshot-fp',
      byteOffset, sourceSize: byteOffset, parserVersion: 2,
    },
    nowMs: 1000 + byteOffset,
  });
  assert.strictEqual(result.corrected, 1, 'the real writer committed exactly one content correction');
}

test('H1b-v2 page observation: selected page, prompts and proof share one real WAL snapshot, the active-cutover delta lane reports that same revision, and expiry targets carry only the resume proof', (t) => {
  assert.strictEqual(typeof smp.getMemdaHistoryPage, 'function',
    'lib/session-messages-page.js must export the concrete getMemdaHistoryPage(db, options, context) producer');
  const f = historyReadSnapshotFixture(t);
  h1bV2MigrateNamespaceForTest(f.writer);
  const persisted = h1bV2PersistedNamespaceForTest(f.reader, f.sessionId);
  assert.strictEqual(persisted.revision, '2', 'a real first commit births revision two');
  assert.match(persisted.epoch, /^[0-9a-f]{32}$/, 'the real v36 migration persisted a store epoch');
  assert.match(persisted.lifetime, /^[0-9a-f]{32}$/, 'the real commit born a history lifetime');
  const callerOptions = { sessionId: f.sessionId, limit: 60 };
  const callerContext = { serverBootId: H1B_V2_BOOT_A_FOR_TEST };
  const interleave = { counted: null, transactionHeld: null, writerCommitted: null };

  // The real canonical COUNT runs first; the interleave then commits a real correction on the
  // independent writer connection and mutates the CALLER's OWN options and context objects, after
  // the producer's pre-SQL capture of both the trimmed sessionId and the bootstrap identity. The
  // mutated options object is the one this call was handed, so the capture is what has to hold --
  // the page/proof below must still describe the ORIGINAL actual session, not the mutated value.
  const observedDb = afterHistoryCount(f.reader, 2, (result) => {
    interleave.counted = result.n;
    interleave.transactionHeld = f.reader.inTransaction;
    h1bV2CorrectItemForTest(f, 2, 'snapshot text 2 corrected', 4);
    interleave.writerCommitted = f.writer.inTransaction === false;
    callerContext.serverBootId = H1B_V2_BOOT_B_FOR_TEST;
    callerOptions.sessionId = H1B_V2_OTHER_SID_FOR_TEST;
  });
  const page = smp.getMemdaHistoryPage(observedDb, callerOptions, callerContext);

  assert.strictEqual(interleave.counted, 3, 'the actual canonical count completed before the correction');
  assert.strictEqual(interleave.transactionHeld, true, 'the producer owns a deferred SQLite snapshot');
  assert.strictEqual(interleave.writerCommitted, true, 'the independent WAL writer committed during the read');
  assert.strictEqual(f.reader.inTransaction, false, 'the producer releases its own snapshot');
  assert.strictEqual(callerContext.serverBootId, H1B_V2_BOOT_B_FOR_TEST, 'the caller really mutated its own object');
  assert.strictEqual(callerOptions.sessionId, H1B_V2_OTHER_SID_FOR_TEST,
    'the caller really mutated its own options object to a different session id');

  assert.strictEqual(page.sourceAuthority, 'v2');
  assert.strictEqual(page.generation, 7);
  assert.strictEqual(page.cursorStale, false);
  assert.strictEqual(page.total, 3, 'the response retains the counted three-row snapshot');
  assert.deepStrictEqual(page.messages.map((message) => message.historyRowUuid),
    ['snapshot-item-0', 'snapshot-item-1', 'snapshot-item-2']);
  assert.deepStrictEqual(page.messages.map((message) => message.text),
    ['snapshot text 0', 'snapshot text 1', 'snapshot text 2'],
    'the page keeps the bytes its own snapshot read');
  assert.deepStrictEqual(page.promptEntries.map((row) => row.historyRowUuid), ['snapshot-item-0'],
    'the prompt index comes from the same snapshot as the page');
  h1bV2AssertServedProofForTest(page, h1bV2ExpectedProofForTest({
    serverBootId: H1B_V2_BOOT_A_FOR_TEST, sessionId: f.sessionId, persisted,
  }), 'interleaved page');
  assert.strictEqual(page.historyViewProof.canonicalSessionId, f.sessionId,
    'the page and its proof describe the pre-SQL captured session id, never the mutated caller value');

  // The writer really reached revision three; a FRESH call (new statement, no pinned snapshot)
  // observes the corrected row and the advanced revision under its own captured boot.
  const writerState = h1bV2PersistedNamespaceForTest(f.writer, f.sessionId);
  assert.strictEqual(writerState.revision, '3', 'the writer actually reached revision three');
  assert.strictEqual(writerState.lifetime, persisted.lifetime, 'a content correction keeps the born history lifetime');
  assert.strictEqual(
    f.writer.prepare('SELECT text FROM conversation_text_items_v2 WHERE stable_key=?').get('snapshot-item-2').text,
    'snapshot text 2 corrected');
  const fresh = smp.getMemdaHistoryPage(f.reader, { sessionId: f.sessionId, limit: 60 },
    { serverBootId: H1B_V2_BOOT_B_FOR_TEST });
  assert.strictEqual(fresh.messages[2].text, 'snapshot text 2 corrected');
  assert.strictEqual(fresh.messages[2].historyRowUuid, 'snapshot-item-2');
  h1bV2AssertServedProofForTest(fresh, h1bV2ExpectedProofForTest({
    serverBootId: H1B_V2_BOOT_B_FOR_TEST, sessionId: f.sessionId, persisted: { ...persisted, revision: '3' },
  }), 'later snapshot');

  // The DELTA lane (options.after truthy) runs the SAME owned snapshot around getMemdaHistoryDelta
  // plus the optional getter, so its content and its proof also describe one revision while a
  // second real correction lands mid-read. This fixture activates its cutover row, so the delta
  // really is the v2 authority (_memdaDeltaCutoverAuthorityFields) -- a legacy no-cutover delta is
  // the separate negative compatibility arm asserted in tests-integration/read-pool.test.js.
  const deltaInterleave = { counted: null, transactionHeld: null, writerCommitted: null };
  const deltaDb = afterHistoryCount(f.reader, 2, (result) => {
    deltaInterleave.counted = result.n;
    deltaInterleave.transactionHeld = f.reader.inTransaction;
    h1bV2CorrectItemForTest(f, 1, 'snapshot text 1 corrected', 5);
    deltaInterleave.writerCommitted = f.writer.inTransaction === false;
  });
  const delta = smp.getMemdaHistoryPage(deltaDb, {
    sessionId: f.sessionId, after: f.items[0].stableKey, projectionEpoch: 0, limit: 60,
  }, { serverBootId: H1B_V2_BOOT_A_FOR_TEST });
  assert.strictEqual(deltaInterleave.counted, 3);
  assert.strictEqual(deltaInterleave.transactionHeld, true, 'the delta lane owns the same deferred snapshot');
  assert.strictEqual(deltaInterleave.writerCommitted, true);
  assert.strictEqual(f.reader.inTransaction, false, 'the delta lane releases its snapshot too');
  assert.strictEqual(delta.mode, 'append');
  assert.strictEqual(delta.watermarkStale, false);
  assert.strictEqual(delta.epochAdvanced, false);
  assert.strictEqual(delta.cursorStale, undefined, 'a served append carries no cursorStale');
  assert.strictEqual(delta.sourceAuthority, 'v2');
  assert.strictEqual(delta.generation, 7);
  assert.strictEqual(delta.total, 3);
  assert.deepStrictEqual(delta.messages.map((message) => message.historyRowUuid),
    ['snapshot-item-1', 'snapshot-item-2']);
  assert.deepStrictEqual(delta.messages.map((message) => message.text),
    ['snapshot text 1', 'snapshot text 2 corrected'], 'the delta keeps the revision-three bytes');
  assert.strictEqual(h1bV2PersistedNamespaceForTest(f.writer, f.sessionId).revision, '4',
    'the writer reached revision four during the delta read');
  h1bV2AssertServedProofForTest(delta, h1bV2ExpectedProofForTest({
    serverBootId: H1B_V2_BOOT_A_FOR_TEST, sessionId: f.sessionId, persisted: { ...persisted, revision: '3' },
  }), 'interleaved delta');

  // Expiry targets: a real missing anchor is an honest miss (empty messages), so it carries ONLY
  // the resume target -- never a resident proof and never a failure marker.
  const persistedFour = { ...persisted, revision: '4' };
  const anchorMissing = smp.getMemdaHistoryPage(f.reader, {
    sessionId: f.sessionId, after: 'missing-stable-key', projectionEpoch: 0, limit: 60,
  }, { serverBootId: H1B_V2_BOOT_A_FOR_TEST });
  assert.strictEqual(anchorMissing.cursorStale, true);
  assert.strictEqual(anchorMissing.error, 'cursor_expired');
  assert.strictEqual(anchorMissing.expiredReason, 'anchor_missing');
  assert.strictEqual(anchorMissing.watermarkStale, true);
  assert.strictEqual(anchorMissing.sourceAuthority, 'v2');
  assert.deepStrictEqual(anchorMissing.messages, []);
  assert.strictEqual(anchorMissing.resume.mode, 'replace');
  assert.strictEqual(anchorMissing.resume.newestKey, 'snapshot-item-2');
  h1bV2AssertTargetProofForTest(anchorMissing, h1bV2ExpectedProofForTest({
    serverBootId: H1B_V2_BOOT_A_FOR_TEST, sessionId: f.sessionId, persisted: persistedFour,
  }), 'delta anchor_missing target');

  const aroundMissing = smp.getMemdaHistoryPage(f.reader, {
    sessionId: f.sessionId, around: 'missing-stable-key', limit: 60,
  }, { serverBootId: H1B_V2_BOOT_A_FOR_TEST });
  assert.strictEqual(aroundMissing.cursorStale, true);
  assert.strictEqual(aroundMissing.error, 'cursor_stale');
  assert.strictEqual(aroundMissing.expiredReason, 'anchor_missing');
  assert.strictEqual(aroundMissing.reanchorStableKey, 'missing-stable-key');
  assert.strictEqual(aroundMissing.sourceAuthority, 'v2');
  assert.deepStrictEqual(aroundMissing.messages, []);
  h1bV2AssertTargetProofForTest(aroundMissing, h1bV2ExpectedProofForTest({
    serverBootId: H1B_V2_BOOT_A_FOR_TEST, sessionId: f.sessionId, persisted: persistedFour,
  }), 'selected around_missing target');
});

test('H1b-v2 page compatibility: a missing/invalid caller context keeps the exact old page and prepares no identity SQL, and a real unqualified namespace keeps content with an own null proof', (t) => {
  assert.strictEqual(typeof smp.getMemdaHistoryPage, 'function',
    'lib/session-messages-page.js must export the concrete getMemdaHistoryPage(db, options, context) producer');
  const f = historyReadSnapshotFixture(t);
  h1bV2MigrateNamespaceForTest(f.writer);
  const bootA = H1B_V2_BOOT_A_FOR_TEST;
  const options = { sessionId: f.sessionId, limit: 60 };
  const plain = smp.getSelectedMemdaHistoryWindow(f.reader, options);
  assert.strictEqual(plain.total, 3);

  const noContext = smp.getMemdaHistoryPage(f.reader, options);
  assert.deepStrictEqual(noContext, plain, 'an absent third argument serves the exact old page');

  const accessorContext = {};
  Object.defineProperty(accessorContext, 'serverBootId', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('an accessor context is never read'); },
  });
  const invalidContexts = [
    ['undefined', undefined],
    ['null', null],
    ['non-uuid string', 'not-a-uuid'],
    ['number', 42],
    ['array', [bootA]],
    ['empty object', {}],
    ['short uuid', { serverBootId: 'x' }],
    ['accessor property', accessorContext],
    ['inherited field', Object.create({ serverBootId: bootA })],
  ];
  // The same native observation also proves the negative: no identity SQL is prepared for any of
  // these, and the positive control below sees the real getter SQL through the SAME wrapper.
  const observed = h1bV2ObservedReaderForTest(f.reader);
  for (const [label, invalid] of invalidContexts) {
    const page = smp.getMemdaHistoryPage(observed.wrapped, options, invalid);
    assert.deepStrictEqual(page, plain, `an invalid third context (${label}) keeps the exact old page`);
    for (const field of H1B_V2_OBSERVATION_FIELDS_FOR_TEST) {
      assert.strictEqual(Object.hasOwn(page, field), false, `${label}: no own ${field}`);
    }
  }
  const forgedOptions = smp.getMemdaHistoryPage(observed.wrapped, {
    ...options,
    serverBootId: bootA,
    historyReaderContext: { serverBootId: bootA },
    requestedHistoryViewProof: { view: 'forged', population: 'absent' },
    historyViewProof: { view: 'forged', population: 'absent' },
  });
  assert.deepStrictEqual(forgedOptions, plain, 'request lookalikes alone never author a proof');
  assert.strictEqual(observed.prepared(/conversation_store_epoch_v2/).length, 0,
    'no captured context prepares no namespace getter SQL');

  const qualified = smp.getMemdaHistoryPage(observed.wrapped, options, { serverBootId: bootA });
  h1bV2AssertServedProofForTest(qualified, h1bV2ExpectedProofForTest({
    serverBootId: bootA, sessionId: f.sessionId, persisted: h1bV2PersistedNamespaceForTest(f.reader, f.sessionId),
  }), 'counter control');
  assert.ok(observed.prepared(/conversation_store_epoch_v2/).length > 0,
    'the same native observation sees the real getter SQL when a context is known');

  // A real, valid context over a namespace that is missing or transitional: the real content is
  // still served, the proof is an OWN null, and no fixed failure marker is minted -- ordinary
  // unqualified persisted state is not an observation failure.
  const unqualifiedVariants = [
    { name: 'missing-epoch-relation', prepare: (writer) => writer.exec('DROP TABLE conversation_store_epoch_v2') },
    { name: 'missing-epoch-row', prepare: (writer) => writer.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run() },
    {
      name: 'missing-generation-row',
      prepare: (writer, sessionId) => writer.prepare('DELETE FROM conversation_session_generation_v2 WHERE session_id=?').run(sessionId),
    },
    {
      name: 'transitional-empty-lifetime',
      prepare: (writer, sessionId) => writer.prepare("UPDATE conversation_session_generation_v2 SET history_lifetime_id='' WHERE session_id=?").run(sessionId),
    },
  ];
  for (const variant of unqualifiedVariants) {
    const unqualified = historyReadSnapshotFixture(t);
    h1bV2MigrateNamespaceForTest(unqualified.writer);
    variant.prepare(unqualified.writer, unqualified.sessionId);
    const page = smp.getMemdaHistoryPage(unqualified.reader, options, { serverBootId: bootA });
    assert.strictEqual(page.total, 3, `${variant.name}: real content is still served`);
    assert.strictEqual(page.sourceAuthority, 'v2', `${variant.name}: real source authority is retained`);
    assert.strictEqual(page.generation, 7);
    assert.deepStrictEqual(page.messages.map((message) => message.historyRowUuid),
      ['snapshot-item-0', 'snapshot-item-1', 'snapshot-item-2'], `${variant.name}: real row bytes are retained`);
    assert.strictEqual(Object.hasOwn(page, 'historyViewProof'), true,
      `${variant.name}: an unqualified namespace reports its own proof field`);
    assert.strictEqual(page.historyViewProof, null,
      `${variant.name}: null -- never an absent-population claim or a new row identity`);
    assert.strictEqual(Object.hasOwn(page, 'historyViewProofError'), false,
      `${variant.name}: ordinary unqualified persisted state is not an observation failure`);
    assert.strictEqual(Object.hasOwn(page, 'resumeHistoryViewProof'), false, `${variant.name}: no expiry target`);
  }
});

test('H1b-v2 page getter fault: a non-abort namespace failure keeps the exact content with the fixed public marker, while a lost caller snapshot rethrows the same sentinel and a content SQL fault keeps its old throw path', (t) => {
  assert.strictEqual(typeof smp.getMemdaHistoryPage, 'function',
    'lib/session-messages-page.js must export the concrete getMemdaHistoryPage(db, options, context) producer');
  const f = historyReadSnapshotFixture(t);
  h1bV2MigrateNamespaceForTest(f.writer);
  const bootA = H1B_V2_BOOT_A_FOR_TEST;
  const options = { sessionId: f.sessionId, limit: 60 };
  const context = { serverBootId: bootA };
  const expectedRowKeys = ['snapshot-item-0', 'snapshot-item-1', 'snapshot-item-2'];

  // (a) A controlled NON-missing fault in the OPTIONAL getter, after eligible content: the page
  // stays usable, reports its own null plus the fixed marker, and the ORIGINAL error is reported
  // through the existing module-local sink under its fixed scope. Test isolation for the EXISTING
  // sink flag (the sink logs unless CTM_ERROR_SINK is exactly '0') and for console.warn; both are
  // restored by registered teardown.
  const priorErrorSinkFlag = process.env.CTM_ERROR_SINK;
  t.after(() => {
    if (priorErrorSinkFlag === undefined) delete process.env.CTM_ERROR_SINK;
    else process.env.CTM_ERROR_SINK = priorErrorSinkFlag;
  });
  process.env.CTM_ERROR_SINK = '1';
  const warnArgs = [];
  t.mock.method(console, 'warn', (...args) => {
    warnArgs.push(args);
    if (String(args[0]).includes('history-view-observation')) {
      throw new Error('a throwing logger must not change the page outcome');
    }
  });
  const injectedGetterFault = Object.assign(
    new Error('injected namespace read failure token=supersecretvalue'),
    { code: 'SQLITE_READONLY' },
  );
  const faulted = h1bV2ObservedReaderForTest(f.reader, {
    matches: /conversation_store_epoch_v2/,
    error: injectedGetterFault,
  });
  const faultPage = smp.getMemdaHistoryPage(faulted.wrapped, options, context);
  assert.strictEqual(faultPage.sourceAuthority, 'v2', 'a getter fault does not turn usable content into an error');
  assert.strictEqual(faultPage.total, 3);
  assert.strictEqual(faultPage.generation, 7);
  assert.deepStrictEqual(faultPage.messages.map((message) => message.historyRowUuid), expectedRowKeys);
  assert.deepStrictEqual(faultPage.promptEntries.map((row) => row.historyRowUuid), ['snapshot-item-0']);
  assert.strictEqual(Object.hasOwn(faultPage, 'historyViewProof'), true);
  assert.strictEqual(faultPage.historyViewProof, null, 'a failed observation reports its own null, never a fabricated proof');
  assert.strictEqual(faultPage.historyViewProofError, 'namespace_read_failed');
  assert.strictEqual(Object.hasOwn(faultPage, 'resumeHistoryViewProof'), false);
  const faultJson = JSON.stringify(faultPage);
  assert.strictEqual(faultJson.includes('supersecretvalue'), false, 'no raw fault text reaches the public envelope');
  assert.strictEqual(faultJson.includes('injected namespace read failure'), false, 'no raw fault message reaches the public envelope');
  assert.strictEqual(faultJson.includes('SQLITE_READONLY'), false, 'no raw driver code reaches the public envelope');
  assert.strictEqual(faulted.prepared(/conversation_store_epoch_v2/).length, 1, 'the optional getter ran exactly once');
  assert.strictEqual(f.reader.inTransaction, false, 'the owned snapshot is released even on the absorbed fault');

  const report = warnArgs.map((args) => String(args[0])).find((line) => line.includes('history-view-observation'));
  assert.ok(report, 'the module-local error sink reports the getter fault under its fixed scope');
  assert.match(report,
    /^\[error-sink:session-messages-page\] history-view-observation: injected namespace read failure token=<redacted> \(SQLITE_READONLY, x\d+\)$/,
    'the report names the fixed scope and the ORIGINAL controlled code, with credential text redacted');

  // A REAL native missing-anchor expiry read through the SAME faulting handle: the cursor/watermark
  // refusal is preserved exactly (empty content, cursor_expired/anchor_missing), the observed
  // TARGET is an own null plus the corresponding fixed marker, and NO served historyViewProof /
  // historyViewProofError is minted on a miss. No second sink line is asserted: the module-local
  // sink rate-limits repeats of the same fingerprint, and this case is about the target shape.
  const faultedExpiry = smp.getMemdaHistoryPage(faulted.wrapped, {
    sessionId: f.sessionId, after: 'missing-stable-key', projectionEpoch: 0, limit: 60,
  }, context);
  assert.strictEqual(faultedExpiry.cursorStale, true, 'the expiry refusal is preserved under a getter fault');
  assert.strictEqual(faultedExpiry.error, 'cursor_expired');
  assert.strictEqual(faultedExpiry.expiredReason, 'anchor_missing');
  assert.strictEqual(faultedExpiry.sourceAuthority, 'v2');
  assert.deepStrictEqual(faultedExpiry.messages, [], 'an expiry still serves no rows');
  assert.strictEqual(faultedExpiry.resume.mode, 'replace');
  assert.strictEqual(Object.hasOwn(faultedExpiry, 'resumeHistoryViewProof'), true,
    'the failed target observation reports its own field');
  assert.strictEqual(faultedExpiry.resumeHistoryViewProof, null,
    'a failed target observation reports its own null, never a fabricated target');
  assert.strictEqual(faultedExpiry.resumeHistoryViewProofError, 'namespace_read_failed');
  assert.strictEqual(Object.hasOwn(faultedExpiry, 'historyViewProof'), false,
    'an expiry target never claims a served proof, fault or not');
  assert.strictEqual(Object.hasOwn(faultedExpiry, 'historyViewProofError'), false,
    'an expiry target never claims the served failure marker');
  assert.strictEqual(faulted.prepared(/conversation_store_epoch_v2/).length, 2,
    'the optional getter really ran on the expiry target too, and failed the same way');
  assert.strictEqual(f.reader.inTransaction, false, 'the expiry read releases its snapshot as well');

  // Contrast: a fault in the real CONTENT SQL keeps the unchanged old throw path -- the optional
  // getter is the only failure this producer absorbs.
  const injectedContentFault = Object.assign(new Error('injected content read failure'), { code: 'SQLITE_READONLY' });
  const contentFault = h1bV2ObservedReaderForTest(f.reader, {
    matches: /FROM conversation_text_items_v2/,
    error: injectedContentFault,
  });
  assert.throws(
    () => smp.getMemdaHistoryPage(contentFault.wrapped, options, context),
    (error) => error === injectedContentFault,
    'a content SQL fault propagates unchanged out of the producer',
  );
  assert.strictEqual(f.reader.inTransaction, false, 'a failed content read leaves no transaction pinned');

  // (b) A borrowed CALLER transaction, already open, whose optional getter fails: the TEST is the
  // one that performs the real ROLLBACK inside the injection hook. Production must merely observe
  // that the snapshot is gone and rethrow the SAME error -- never reopen the caller's transaction,
  // never roll it back itself, and never downgrade it to the fixed marker.
  const sentinel = Object.assign(new Error('injected borrowed proof failure'), { code: 'SQLITE_READONLY' });
  const borrowed = { transactionsAtFault: [], testRollbacks: 0 };
  const abortReader = h1bV2ObservedReaderForTest(f.reader, {
    matches: /conversation_store_epoch_v2/,
    error: sentinel,
    beforeThrow: () => {
      borrowed.transactionsAtFault.push(f.reader.inTransaction);
      // The TEST owns this rollback: production never rolls back the caller's transaction.
      if (f.reader.inTransaction) f.reader.exec('ROLLBACK');
      borrowed.testRollbacks += 1;
    },
  });

  // In-test contrast: the same borrowed snapshot with no fault keeps the transaction OPEN and
  // still gets its proof.
  f.reader.exec('BEGIN DEFERRED');
  try {
    const control = smp.getMemdaHistoryPage(f.reader, options, context);
    h1bV2AssertServedProofForTest(control, h1bV2ExpectedProofForTest({
      serverBootId: bootA, sessionId: f.sessionId, persisted: h1bV2PersistedNamespaceForTest(f.reader, f.sessionId),
    }), 'borrowed control');
    assert.strictEqual(f.reader.inTransaction, true, 'the success path leaves the borrowed transaction open');
  } finally {
    if (f.reader.inTransaction) f.reader.exec('ROLLBACK');
  }

  f.reader.exec('BEGIN DEFERRED');
  const borrowedOpenBeforeAbort = f.reader.inTransaction;
  let thrown = null;
  try {
    smp.getMemdaHistoryPage(abortReader.wrapped, options, context);
  } catch (error) {
    thrown = error;
  }
  assert.strictEqual(borrowedOpenBeforeAbort, true, 'the caller really held an open native transaction before the abort');
  assert.deepStrictEqual(borrowed.transactionsAtFault, [true],
    'the injected fault fired while the caller transaction was still active');
  assert.strictEqual(borrowed.testRollbacks, 1, 'the TEST rolled the caller transaction back exactly once');
  assert.strictEqual(thrown, sentinel, 'the SAME sentinel error identity propagates out of the producer');
  assert.strictEqual(abortReader.prepared(/conversation_store_epoch_v2/).length, 1,
    'the optional getter really ran exactly once before the abort');
  assert.strictEqual(f.reader.inTransaction, false, 'the producer never mints a new transaction on the caller handle');

  // The TEST's rollback left the real persisted namespace and content untouched, and an unfaulted
  // read of the same handle still serves content with its proof.
  assert.strictEqual(h1bV2PersistedNamespaceForTest(f.writer, f.sessionId).revision, '2',
    'the TEST rollback left the real persisted revision untouched');
  const recovered = smp.getMemdaHistoryPage(f.reader, options, context);
  assert.strictEqual(recovered.total, 3);
  assert.deepStrictEqual(recovered.messages.map((message) => message.historyRowUuid), expectedRowKeys);
  h1bV2AssertServedProofForTest(recovered, h1bV2ExpectedProofForTest({
    serverBootId: bootA, sessionId: f.sessionId, persisted: h1bV2PersistedNamespaceForTest(f.reader, f.sessionId),
  }), 'post-abort read');
});

test('H1b-v2 raw source positive control: the real source-window reader and the existing pure wire helper carry no namespace observation metadata', () => {
  const history = Array.from({ length: 5 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `h1b-source-${index}`,
    uuid: `h1b-source-uuid-${index}`,
  }));
  // Request-side lookalikes: a raw source window is not the SQL page producer and is never
  // annotated, no matter what the requester asks for.
  const window = smp.getMemdaSourceHistoryWindow(history, {
    sessionId: SID,
    limit: 3,
    serverBootId: H1B_V2_BOOT_A_FOR_TEST,
    historyViewProof: { view: 'forged', population: 'absent' },
  });
  assert.deepStrictEqual(window.messages.map((message) => message.content),
    ['h1b-source-2', 'h1b-source-3', 'h1b-source-4']);
  assert.strictEqual(window.windowStart, 2);
  assert.strictEqual(window.windowEnd, 5);
  assert.strictEqual(window.cursorStale, false);
  for (const field of H1B_V2_OBSERVATION_FIELDS_FOR_TEST) {
    assert.strictEqual(Object.hasOwn(window, field), false, `the real raw source window carries no own ${field}`);
  }

  const fields = smp.memdaHistoryPageFields(window);
  for (const field of H1B_V2_OBSERVATION_FIELDS_FOR_TEST) {
    assert.strictEqual(Object.hasOwn(fields, field), false, `a raw page's wire fields carry no ${field}`);
  }
  assert.strictEqual(fields.windowStart, 2);
  assert.strictEqual(fields.windowEnd, 5);
  assert.strictEqual(fields.olderCursor, window.olderCursor);
  assert.strictEqual(fields.newerCursor, window.newerCursor);
  assert.strictEqual(fields.hasMoreNewer, false);
  assert.strictEqual(fields.cursorStale, undefined, 'cursorStale only passes when strictly true');

  // The wire helper's new contract: only an OWN observation property is copied -- absent stays
  // absent (above), own null stays null, and request-side lookalikes/spread fields never pass.
  assert.strictEqual(Object.hasOwn(smp.memdaHistoryPageFields({}), 'historyViewProof'), false);
  assert.strictEqual(Object.hasOwn(smp.memdaHistoryPageFields({ cursorStale: false }), 'historyViewProof'), false);
  const ownNull = smp.memdaHistoryPageFields({
    historyViewProof: null,
    resumeHistoryViewProof: null,
    historyViewProofError: null,
    resumeHistoryViewProofError: null,
  });
  assert.deepStrictEqual(ownNull, {
    historyViewProof: null,
    resumeHistoryViewProof: null,
    historyViewProofError: null,
    resumeHistoryViewProofError: null,
  }, 'own null stays null -- an unqualified namespace is not an absent field');
  const proof = h1bV2ExpectedProofForTest({
    serverBootId: H1B_V2_BOOT_A_FOR_TEST,
    sessionId: SID,
    persisted: { epoch: 'a'.repeat(32), lifetime: 'b'.repeat(32), revision: '3' },
  });
  assert.deepStrictEqual(smp.memdaHistoryPageFields({ historyViewProof: proof }),
    { historyViewProof: proof }, 'an own proof passes through unchanged');
  // The qualifier is OWN, not mere absence: the SAME four observation properties, inherited only
  // through the prototype chain, are never copied -- while the own-field control beside them is.
  const inheritedObservation = Object.create({
    historyViewProof: proof,
    historyViewProofError: 'namespace_read_failed',
    resumeHistoryViewProof: proof,
    resumeHistoryViewProofError: 'namespace_read_failed',
  });
  assert.deepStrictEqual(smp.memdaHistoryPageFields(inheritedObservation), {},
    'inherited-only observation fields are never copied (an own data property is required)');
  assert.deepStrictEqual(smp.memdaHistoryPageFields({
    historyViewProofError: 'namespace_read_failed',
    resumeHistoryViewProofError: 'namespace_read_failed',
  }), {
    historyViewProofError: 'namespace_read_failed',
    resumeHistoryViewProofError: 'namespace_read_failed',
  }, 'the same fields, own, are copied -- proving the OWN qualifier rather than absence');
  assert.deepStrictEqual(smp.memdaHistoryPageFields({
    requestedHistoryViewProof: { view: 'forged', population: 'absent' },
    serverBootId: H1B_V2_BOOT_A_FOR_TEST,
    historyReaderContext: { serverBootId: H1B_V2_BOOT_A_FOR_TEST },
    unrelatedSpread: 'must not pass',
  }), {}, 'requested proof/boot hints and arbitrary spread fields are never promoted');
});

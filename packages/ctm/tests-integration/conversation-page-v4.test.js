'use strict';

// Conversation-view turn-addressed history contract v4 (turn-paged) over the 40-turn
// fixture. Turns are delivered whole and exactly once, hidden reasoning is folded away,
// oversized turns elide their middle and serve it through entries=, and `around` / outline
// address turns directly.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { buildConversationPageV4 } = require('../lib/conversation-page-v4');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { buildTurnsFixture } = require('../tests/fixtures/conversation-turns-40');
const { installDocument, reviewConvParity } = require('../tests/helpers/mr-dom-shim');
const { testFetch } = require('../../../tools/test-http');

let tmpDir;
let fixture;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-turns40-v4-'));
  fixture = await buildTurnsFixture({ tmpDir });
});

test.after(() => {
  try { require('../db').closeDb(); } catch { /* expected: fixture may have failed before opening */ }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function page(opts) {
  return buildConversationPageV4(fixture.db, { sessionId: fixture.sessionId, ...opts });
}

function createWalInterleaveWorld(t, name, rows) {
  const dir = fs.mkdtempSync(path.join(tmpDir, `${name}-`));
  const dbPath = path.join(dir, 'task-manager.db');
  let writer;
  let reader;
  t.after(() => {
    try { if (reader?.open) reader.close(); }
    finally { try { if (writer?.open) writer.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); } }
  });
  writer = new Database(dbPath);
  writer.pragma('journal_mode = WAL');
  ensureConversationStoreV2(writer);
  const sessionId = `${name}-session`;
  const cursor = { sourceId: `memda:${sessionId}`, provider: 'memda', sourceFingerprint: 'synthetic', byteOffset: 1, sourceSize: 1, parserVersion: 2 };
  const batch = (items, nowMs) => commitConversationBatchV2(writer, {
    items: items.map((row, i) => ({
      stableKey: row.stableKey, sessionId, turnId: row.turnId, kind: row.kind, text: row.text,
      provenance: row.provenance || '', provider: 'memda', model: '', createdAtMs: 1_000 + i, positionKey: row.positionKey,
    })),
    cursor,
    nowMs,
  });
  batch(rows, 1_000);
  reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  return { writer, reader, sessionId, batch, dbPath };
}

function interleaveAfterStatementGet(reader, matches, afterGet) {
  let injected = false;
  const wrapped = new Proxy(reader, {
    get(target, key) {
      if (key === 'prepare') return (sql) => {
        const statement = target.prepare(sql);
        if (!matches(sql)) return statement;
        return new Proxy(statement, {
          get(st, property) {
            if (property === 'get') return (...args) => {
              const result = st.get(...args);
              if (!injected) {
                injected = true;
                afterGet();
              }
              return result;
            };
            const value = st[property];
            return typeof value === 'function' ? value.bind(st) : value;
          },
        });
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { wrapped, injected: () => injected };
}

function assertPageInvariants(p) {
  assert.equal(p.contractVersion, 4);
  assert.ok(!(p.turns.length === 0 && p.hasOlder), 'turns:[] must never claim hasOlder');
  assert.equal(Object.hasOwn(p, 'olderCursor'), p.hasOlder);
  assert.equal(Object.hasOwn(p, 'newerCursor'), p.hasNewer);
}

test('contract walk over the 40-turn fixture delivers each turn exactly once, both directions', () => {
  assert.equal(fixture.turnCount, 40);
  const seen = new Map();
  let p = page({ limitTurns: 5 });
  let pages = 0;
  for (;;) {
    assertPageInvariants(p);
    assert.equal(p.status, 'ready');
    assert.equal(p.turnCount, 40);
    for (const turn of p.turns) {
      assert.ok(!seen.has(turn.turnId), `turn ${turn.turnId} delivered twice`);
      seen.set(turn.turnId, turn.ordinal);
    }
    pages += 1;
    assert.ok(pages < 50, 'the walk must terminate');
    if (!p.hasOlder) break;
    p = page({ limitTurns: 5, before: p.olderCursor });
  }
  assert.equal(seen.size, 40);
  assert.equal(p.hasOlder, false);
  assert.equal(Object.hasOwn(p, 'olderCursor'), false);
  assert.deepEqual([...seen.values()].sort((a, b) => a - b), [...Array(40).keys()]);

  // newer direction from the oldest turn
  const forward = new Set();
  let q = page({ limitTurns: 7, around: '0' });
  for (let guard = 0; guard < 50; guard += 1) {
    assertPageInvariants(q);
    for (const turn of q.turns) forward.add(turn.turnId);
    if (!q.hasNewer) break;
    q = page({ limitTurns: 7, after: q.newerCursor });
  }
  assert.equal(forward.size, 40);
  assert.equal(q.hasNewer, false);
});

test('every turn carries firstPositionKey + cursor; a resident edge turn\'s cursor is a valid before=/after= edge', () => {
  const all = [];
  let p = page({ limitTurns: 50 });
  all.push(...p.turns);
  assert.equal(all.length, 40);
  for (const turn of all) {
    assert.equal(typeof turn.firstPositionKey, 'string');
    assert.equal(turn.cursor, `${turn.firstPositionKey}|${turn.turnId}|2`);
  }
  const ids = all.map(turn => turn.turnId);
  // before=<cursor of the oldest resident turn> returns exactly the preceding turns.
  const resident = all.slice(20);
  const before = page({ limitTurns: 5, before: resident[0].cursor });
  assert.deepEqual(before.turns.map(turn => turn.turnId), ids.slice(15, 20));
  assert.equal(before.olderCursor, before.turns[0].cursor);
  // after=<cursor of the newest resident turn> returns exactly the following ones.
  const upto = all.slice(0, 20);
  const after = page({ limitTurns: 5, after: upto[upto.length - 1].cursor });
  assert.deepEqual(after.turns.map(turn => turn.turnId), ids.slice(20, 25));
  assert.equal(after.newerCursor, after.turns[after.turns.length - 1].cursor);
});

test('around resolves by turn id and by ordinal with limitTurns/2 neighbours each side', () => {
  const byOrdinal = page({ around: '15', limitTurns: 6 });
  assert.deepEqual(byOrdinal.turns.map((t) => t.ordinal), [12, 13, 14, 15, 16, 17, 18]);
  assert.equal(byOrdinal.hasOlder, true);
  assert.equal(byOrdinal.hasNewer, true);
  const byId = page({ around: fixture.turnIds[15], limitTurns: 6 });
  assert.deepEqual(byId.turns.map((t) => t.turnId), byOrdinal.turns.map((t) => t.turnId));
  assert.equal(page({ around: 'no-such-turn' }).status, 'invalid_request');
});

test('hidden reasoning is never serialized and its counts sum to the stored total', () => {
  const stored = fixture.db.prepare(
    "SELECT count(*) AS n FROM conversation_text_items_v2 WHERE session_id = ? AND kind = 'reasoning_hidden'",
  ).get(fixture.sessionId).n;
  assert.ok(stored > 0);
  let counted = 0;
  const seenKinds = new Set();
  const p = page({ limitTurns: 50 });
  assert.equal(p.turns.length, 40);
  for (const turn of p.turns) {
    counted += Number(turn.hiddenReasoningCount || 0);
    for (const entry of turn.entries) {
      seenKinds.add(entry.kind);
      if (entry.kind === 'answer') counted += entry.hiddenReasoningCount;
    }
  }
  assert.equal(counted, stored);
  assert.ok(!JSON.stringify(p).includes('reasoning_hidden'));
  assert.ok(![...seenKinds].some((k) => k === 'reasoning_hidden'));
  // consecutive answer rows fold; the last answer of every turn with answers is final
  const turn1 = p.turns[1];
  const answers = turn1.entries.filter((e) => e.kind === 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].final, true);
  assert.ok(answers[0].stableKeys.length >= 2);
  assert.equal(answers[0].text.split('\n\n').length, answers[0].stableKeys.length);
  assert.equal(answers[0].hiddenReasoningCount, 1);
  assert.equal(turn1.prompt.provenance, 'human');
  assert.ok(turn1.entries.some((e) => e.kind === 'context_note'));
});

test('the 900-row turn elides its middle and entries= returns exactly the elided entries', () => {
  const p = page({ around: '7', limitTurns: 1, maxBytes: 4096 });
  const turn = p.turns[0];
  assert.equal(turn.ordinal, 7);
  assert.ok(turn.elided, 'the oversized turn is elided');
  assert.ok(turn.prompt && turn.prompt.text.includes('turn 7'));
  const answers = turn.entries.filter((e) => e.kind === 'answer');
  assert.equal(answers.length, 1, 'only the last answer stays');
  assert.equal(answers[0].final, true);
  assert.ok(turn.entries.some((e) => e.kind === 'context_note'), 'every context note stays');
  const follow = buildConversationPageV4(fixture.db, { sessionId: fixture.sessionId, entries: turn.elided.entriesCursor });
  assert.equal(follow.contractVersion, 4);
  assert.equal(follow.turnId, turn.turnId);
  assert.equal(follow.entries.length, turn.elided.count);
  const rows = follow.entries.reduce((n, e) => n + e.stableKeys.length, 0) + answers[0].stableKeys.length;
  assert.equal(rows, 900, 'kept + elided answer rows cover all 900 rows');
  // unbounded request: no elision
  assert.equal(page({ around: '7', limitTurns: 1 }).turns[0].elided, undefined);
  // a byte-bounded multi-turn page still returns whole turns
  const wide = page({ limitTurns: 50, maxBytes: 4096 });
  assert.equal(wide.turns.length, 40);
  assert.ok(wide.turns.find((t) => t.ordinal === 7).elided);
  assert.equal(page({ entries: 'no-such-turn|x' }).status, 'invalid_request');
});

test('compaction turn, queued-second-prompt turn and setup-less kinds', () => {
  const compaction = page({ around: '20', limitTurns: 2 }).turns.find((t) => t.ordinal === 20);
  assert.equal(compaction.kind, 'compaction');
  const summary = compaction.entries.find((e) => e.kind === 'assistant_context_summary');
  assert.ok(summary);
  assert.equal(summary.truncated, false);
  // Turn 12 holds an AUTOMATIC compaction summary: it stays a human turn with its prompt and the
  // summary as an ordinary entry (the client renders it inline).
  const auto = page({ around: '12', limitTurns: 2 }).turns.find((t) => t.ordinal === 12);
  assert.equal(auto.kind, 'human');
  assert.ok(auto.prompt);
  assert.ok(auto.entries.some((e) => e.kind === 'assistant_context_summary'));
  const queued = page({ around: '30', limitTurns: 2 }).turns.find((t) => t.ordinal === 30);
  assert.equal(queued.rowCount, 1);
  assert.ok(queued.prompt);
  assert.deepEqual(queued.entries, []);
  assert.equal(Object.hasOwn(queued, 'elided'), false);
});

test('a summary is flagged truncated when it ends with the marker or is exactly the legacy 8,192-char cap', () => {
  const stable = fixture.db.prepare(
    "SELECT stable_key, text FROM conversation_text_items_v2 WHERE session_id=? AND kind='assistant_context_summary' ORDER BY stable_key LIMIT 1",
  ).get(fixture.sessionId);
  const flagFor = (text) => {
    fixture.db.prepare('UPDATE conversation_text_items_v2 SET text=? WHERE session_id=? AND stable_key=?')
      .run(text, fixture.sessionId, stable.stable_key);
    const entries = page({ around: '20', limitTurns: 30 }).turns.flatMap((t) => t.entries || []);
    return entries.find((e) => e.stableKey === stable.stable_key).truncated;
  };
  try {
    assert.equal(flagFor('y'.repeat(8192)), true, 'legacy capped row not yet backfilled');
    assert.equal(flagFor(`${'y'.repeat(65536)} [\u2026truncated]`), true, 'explicit marker');
    assert.equal(flagFor('y'.repeat(20000)), false, 'a long summary under the new cap is complete');
    assert.equal(flagFor('y'.repeat(100)), false);
  } finally {
    fixture.db.prepare('UPDATE conversation_text_items_v2 SET text=? WHERE session_id=? AND stable_key=?')
      .run(stable.text, fixture.sessionId, stable.stable_key);
  }
});

test('outline, generation fencing, syncing status and generating flag', () => {
  const p = page({ outline: true, limitTurns: 3 });
  assert.equal(p.outline.length, 40);
  assert.deepEqual(Object.keys(p.outline[0]).sort(), ['kind', 'ordinal', 'promptPreview', 'startedAtMs', 'turnId']);
  assert.equal(page({ limitTurns: 3 }).outline, undefined);
  assert.equal(p.generation, '2');
  assert.equal(p.rowHwm.indexSpace, 'global-item-id');
  assert.ok(p.rowHwm.maxRowId >= 0);
  assert.equal(p.turns[2].generating, undefined);
  assert.equal(page({ limitTurns: 3, sessionGenerating: true }).turns[2].generating, true);
  assert.equal(page({ limitTurns: 3, around: '3', sessionGenerating: true }).turns.some((t) => t.generating), false);
  assert.equal(page({ freshness: { fresh: false } }).status, 'syncing');
  assert.equal(page({ freshness: { fresh: true } }).status, 'ready');

  assert.ok(p.olderCursor.endsWith('|2'));
  const stale = p.olderCursor.replace(/\|2$/, '|9');
  assert.deepEqual(page({ before: stale, resident: 4 }), {
    contractVersion: 4, status: 'range-invalidated', generation: '2', reprimeAround: 4,
  });
  assert.equal(page({ before: 'garbage' }).status, 'invalid_request');
  assert.equal(page({ before: p.olderCursor, after: p.olderCursor }).status, 'invalid_request');
  // a cursor without the generation segment is accepted unfenced
  const bare = p.olderCursor.split('|').slice(0, 2).join('|');
  assert.equal(page({ before: bare, limitTurns: 3 }).turns.length, 3);
});

test('worker entry returns bytes with status metadata, and { error } instead of throwing', () => {
  const { runWorkerOp } = require('../lib/conversation-page-v4');
  const ok = runWorkerOp(fixture.db, { sessionId: fixture.sessionId, limitTurns: 2 });
  assert.equal(JSON.parse(ok.body).turns.length, 2);
  assert.equal(ok.metadata.status, 'ready');
  assert.equal(runWorkerOp(fixture.db, { sessionId: fixture.sessionId, before: 'x|y' }).metadata.status, 'ready');
  assert.equal(runWorkerOp(fixture.db, { sessionId: fixture.sessionId, before: 'bad' }).metadata.status, 'invalid_request');
  const failedDb = new Proxy(fixture.db, {
    get(target, key) {
      if (key === 'prepare') return () => { throw Object.assign(new Error('boom'), { code: 'SQLITE_READONLY' }); };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const failed = runWorkerOp(failedDb, { sessionId: 's' });
  assert.deepEqual(failed, { error: { code: 'SQLITE_READONLY', message: 'boom' } });
});

test('v4 preserves signed64 generation bytes in pages, cursors, fencing, and worker JSON', (t) => {
  const world = createWalInterleaveWorld(t, 'v4-signed64-generation', [
    { stableKey: 'prompt-old', turnId: 'turn-old', kind: 'user_prompt', provenance: 'human', text: 'old prompt', positionKey: 'p0' },
    { stableKey: 'answer-old', turnId: 'turn-old', kind: 'assistant_final', text: 'old answer', positionKey: 'p1' },
    { stableKey: 'prompt-new', turnId: 'turn-new', kind: 'user_prompt', provenance: 'human', text: 'new prompt', positionKey: 'p2' },
    { stableKey: 'answer-new', turnId: 'turn-new', kind: 'assistant_final', text: 'new answer', positionKey: 'p3' },
  ]);
  const setGeneration = (generation) => {
    world.writer.prepare('UPDATE conversation_session_generation_v2 SET generation=? WHERE session_id=?')
      .run(BigInt(generation), world.sessionId);
  };
  const emittedCursors = (result) => [
    ...result.turns.map((turn) => turn.cursor), result.olderCursor, result.newerCursor,
  ].filter(Boolean);
  const assertExactPage = (result, generation) => {
    assert.equal(result.contractVersion, 4);
    assert.equal(result.status, 'ready');
    assert.equal(result.generation, generation);
    assert.ok(emittedCursors(result).length > 0);
    for (const cursor of emittedCursors(result)) assert.equal(cursor.split('|').at(-1), generation);
  };
  const { runWorkerOp } = require('../lib/conversation-page-v4');

  for (const generation of ['2', '9007199254740992', '9007199254740993', '9223372036854775807']) {
    setGeneration(generation);
    const oldAround = buildConversationPageV4(world.reader, { sessionId: world.sessionId, around: 'turn-old', limitTurns: 1 });
    const newAround = buildConversationPageV4(world.reader, { sessionId: world.sessionId, around: 'turn-new', limitTurns: 1 });
    assertExactPage(oldAround, generation);
    assertExactPage(newAround, generation);
    assert.equal(oldAround.newerCursor, oldAround.turns[0].cursor);
    assert.equal(newAround.olderCursor, newAround.turns[0].cursor);
    assert.deepEqual(
      buildConversationPageV4(world.reader, { sessionId: world.sessionId, before: newAround.turns[0].cursor, limitTurns: 1 }).turns.map((turn) => turn.turnId),
      ['turn-old'],
    );
    assert.deepEqual(
      buildConversationPageV4(world.reader, { sessionId: world.sessionId, after: oldAround.turns[0].cursor, limitTurns: 1 }).turns.map((turn) => turn.turnId),
      ['turn-new'],
    );
    for (const around of ['turn-old', 'turn-new']) {
      const worker = runWorkerOp(world.reader, { sessionId: world.sessionId, around, limitTurns: 1 });
      assert.equal(worker.metadata.contractVersion, 4);
      assert.equal(worker.metadata.status, 'ready');
      assertExactPage(JSON.parse(worker.body), generation);
    }
  }

  setGeneration('9007199254740992');
  const old = buildConversationPageV4(world.reader, { sessionId: world.sessionId, limitTurns: 1 });
  assert.equal(old.generation, '9007199254740992');
  setGeneration('9007199254740993');
  for (const key of ['before', 'after']) {
    assert.deepEqual(buildConversationPageV4(world.reader, { sessionId: world.sessionId, [key]: old.turns[0].cursor }), {
      contractVersion: 4, status: 'range-invalidated', generation: '9007199254740993', reprimeAround: 0,
    });
  }
  const worker = runWorkerOp(world.reader, { sessionId: world.sessionId, limitTurns: 1 });
  assert.equal(worker.metadata.status, 'ready');
  assert.equal(JSON.parse(worker.body).generation, '9007199254740993');
});

test('a missing turn index on a read-only handle is a typed turn_index_missing, never a write attempt', () => {
  const Database = require('better-sqlite3');
  const { runWorkerOp } = require('../lib/conversation-page-v4');
  const TurnIndex = require('../lib/conversation-turn-index');
  const dbPath = fixture.db.name;
  fixture.db.prepare('DELETE FROM conversation_turn_index_v2 WHERE session_id = ?').run(fixture.sessionId);
  fixture.db.pragma('wal_checkpoint(TRUNCATE)');
  const ro = new Database(dbPath, { readonly: true });
  try {
    assert.equal(ro.readonly, true);
    assert.throws(
      () => buildConversationPageV4(ro, { sessionId: fixture.sessionId }),
      (err) => err.code === 'turn_index_missing',
    );
    assert.equal(runWorkerOp(ro, { sessionId: fixture.sessionId }).error.code, 'turn_index_missing');
    // healing on the writer handle makes the same read-only read succeed
    TurnIndex.ensureTurnIndex(fixture.db, fixture.sessionId);
    assert.equal(buildConversationPageV4(ro, { sessionId: fixture.sessionId, limitTurns: 50 }).turns.length, 40);
  } finally {
    ro.close();
  }
});

test('v4 holds generation, cursors, and folded content in one WAL snapshot across a writer correction', (t) => {
  const world = createWalInterleaveWorld(t, 'v4-generation-snapshot', [
    { stableKey: 'prompt', turnId: 'turn', kind: 'user_prompt', provenance: 'human', text: 'before prompt', positionKey: 'p0' },
    { stableKey: 'answer', turnId: 'turn', kind: 'assistant_final', text: 'before answer', positionKey: 'p1' },
  ]);
  const interleave = interleaveAfterStatementGet(
    world.reader,
    (sql) => /FROM conversation_session_generation_v2 WHERE session_id = \?/.test(sql),
    () => world.batch([{ stableKey: 'answer', turnId: 'turn', kind: 'assistant_final', text: 'after answer', positionKey: 'p1' }], 1_001),
  );

  const result = buildConversationPageV4(interleave.wrapped, { sessionId: world.sessionId });

  assert.equal(interleave.injected(), true, 'the writer correction follows a real generation result');
  assert.equal(world.writer.prepare('SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?').get(world.sessionId).generation, 3);
  assert.equal(result.generation, '2');
  assert.equal(result.turns[0].cursor, 'p0|turn|2');
  assert.equal(result.turns[0].entries[0].text, 'before answer');
});

test('v4 entries keeps an elidable reasoning row observed with its turn bounds during a writer rekey', (t) => {
  const world = createWalInterleaveWorld(t, 'v4-entries-snapshot', [
    { stableKey: 'prompt', turnId: 'turn', kind: 'user_prompt', provenance: 'human', text: 'prompt', positionKey: 'p0' },
    { stableKey: 'reasoning', turnId: 'turn', kind: 'assistant_reasoning', text: 'reasoning before move', positionKey: 'p1' },
    { stableKey: 'answer', turnId: 'turn', kind: 'assistant_final', text: 'final answer', positionKey: 'p2' },
  ]);
  const interleave = interleaveAfterStatementGet(
    world.reader,
    (sql) => /SELECT \* FROM conversation_turn_index_v2 WHERE session_id = \? AND turn_id = \?/.test(sql),
    () => world.batch([{ stableKey: 'reasoning', turnId: 'turn', kind: 'assistant_reasoning', text: 'reasoning before move', positionKey: 'p3' }], 1_001),
  );

  const result = buildConversationPageV4(interleave.wrapped, { sessionId: world.sessionId, entries: 'turn|p1' });

  assert.equal(interleave.injected(), true, 'the writer rekey follows the real turn-index result');
  const writerState = world.writer.prepare(
    'SELECT p.position_key,g.generation FROM conversation_item_placement_v2 p JOIN conversation_session_generation_v2 g ON g.session_id=p.session_id WHERE p.session_id=? AND p.stable_key=?',
  ).get(world.sessionId, 'reasoning');
  assert.deepEqual(writerState, { position_key: 'p3', generation: 3 });
  assert.deepEqual(result.entries, [{
    kind: 'assistant_reasoning', stableKey: 'reasoning', text: 'reasoning before move', createdAtMs: 1_001,
  }]);
});

test('v4 borrows an already-owned deferred transaction without committing or closing it', (t) => {
  const world = createWalInterleaveWorld(t, 'v4-owned-transaction', [
    { stableKey: 'prompt', turnId: 'turn', kind: 'user_prompt', provenance: 'human', text: 'before prompt', positionKey: 'p0' },
    { stableKey: 'answer', turnId: 'turn', kind: 'assistant_final', text: 'before answer', positionKey: 'p1' },
  ]);
  world.reader.exec('BEGIN DEFERRED');
  const interleave = interleaveAfterStatementGet(
    world.reader,
    (sql) => /FROM conversation_session_generation_v2 WHERE session_id = \?/.test(sql),
    () => world.batch([{ stableKey: 'answer', turnId: 'turn', kind: 'assistant_final', text: 'after answer', positionKey: 'p1' }], 1_001),
  );
  try {
    const result = buildConversationPageV4(interleave.wrapped, { sessionId: world.sessionId });
    assert.equal(interleave.injected(), true);
    assert.equal(result.turns[0].entries[0].text, 'before answer');
    assert.equal(world.reader.inTransaction, true, 'the caller retains its transaction');
    assert.equal(world.reader.prepare('SELECT text FROM conversation_text_items_v2 WHERE stable_key=?').get('answer').text, 'before answer');
  } finally {
    if (world.reader.inTransaction) world.reader.exec('COMMIT');
  }
  const independent = new Database(world.dbPath, { readonly: true, fileMustExist: true });
  t.after(() => independent.close());
  assert.equal(independent.prepare('SELECT text FROM conversation_text_items_v2 WHERE stable_key=?').get('answer').text, 'after answer');
});

// the Review page and the Conversation tab render the same TurnRecords through the same
// builder and card renderer. Every turn of every v4 page of the fixture must produce the same text,
// card classes and badge row on the Review string path as on the Conversation DOM path.
test('parity: every turn of the 40-turn fixture renders identically on the Review and Conversation paths', () => {
  if (typeof globalThis.escHtml !== 'function') {
    globalThis.escHtml = (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  installDocument();
  const MR = require('../public/js/message-renderer.js');
  const seen = [];
  let cursor;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = buildConversationPageV4(fixture.db, {
      sessionId: fixture.sessionId, limitTurns: 12, ...(cursor ? { before: cursor } : {}),
    });
    const ctx = { runtimeLive: false, latestTurnId: cursor ? '' : String(page.turns[page.turns.length - 1].turnId), importState: 'in_sync', sessionId: fixture.sessionId };
    for (const turn of MR.buildTurns(page.turns, ctx)) {
      const parity = reviewConvParity(MR, turn, ctx);
      assert.equal(parity.strText, parity.domText, `${turn.key}: text content`);
      assert.deepEqual(parity.strClasses, parity.domClasses, `${turn.key}: card classes`);
      assert.equal(parity.strBadges, parity.domBadges, `${turn.key}: badge row`);
      seen.push(turn.key);
    }
    if (!page.hasOlder) break;
    cursor = page.olderCursor;
  }
  assert.equal(new Set(seen).size, 40, 'all 40 turns compared, none twice');
});

// ---- later fix wave ------------------------------------------------------------------
function commitSyntheticSession(sessionId, rows) {
  const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
  return commitConversationBatchV2(fixture.db, {
    items: rows.map((r, i) => ({
      stableKey: `${sessionId}-${r.key}`, sessionId, turnId: r.turn, kind: r.kind, text: r.text,
      provenance: r.provenance || (r.kind === 'user_prompt' ? 'human' : ''), provider: 'memda', model: '',
      createdAtMs: 1_000 + i, positionKey: `p${String(i).padStart(4, '0')}`,
    })),
    cursor: { sourceId: `memda:${sessionId}`, provider: 'memda', sourceFingerprint: 'fp', byteOffset: 1, sourceSize: 1, parserVersion: 2 },
  });
}

test('an assistant_progress_summary row is served as a non-elidable notice entry with its parsed status', () => {
  const sessionId = 'v4-notice-session';
  commitSyntheticSession(sessionId, [
    { key: 'u1', turn: 't-fail', kind: 'user_prompt', text: 'run the deploy' },
    { key: 'n1', turn: 't-fail', kind: 'assistant_progress_summary', text: '[Memda failed] provider returned 400' },
    { key: 'u2', turn: 't-plain', kind: 'user_prompt', text: 'again' },
    { key: 'n2', turn: 't-plain', kind: 'assistant_progress_summary', text: 'free-form progress note' },
  ]);
  const p = buildConversationPageV4(fixture.db, { sessionId, limitTurns: 10, maxBytes: 1 });
  assert.equal(p.turns.length, 2);
  const failed = p.turns[0];
  assert.deepEqual(failed.entries, [{
    kind: 'notice', stableKey: `${sessionId}-n1`, text: 'provider returned 400', createdAtMs: 1001, status: 'failed',
  }]);
  assert.equal(failed.rowCount, 2);
  assert.equal(Object.hasOwn(failed, 'elided'), false, 'a notice is never elided, even under a 1-byte page budget');
  const plain = p.turns[1].entries[0];
  assert.equal(plain.kind, 'notice');
  assert.equal(plain.text, 'free-form progress note');
  assert.equal(Object.hasOwn(plain, 'status'), false);
});

test('notice parity: a served notice entry renders identically on the Review and Conversation paths', () => {
  if (typeof globalThis.escHtml !== 'function') {
    globalThis.escHtml = (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  installDocument();
  const MR = require('../public/js/message-renderer.js');
  const sessionId = 'v4-notice-parity-session';
  commitSyntheticSession(sessionId, [
    { key: 'u1', turn: 't-fail', kind: 'user_prompt', text: 'run the deploy' },
    { key: 'n1', turn: 't-fail', kind: 'assistant_progress_summary', text: '[Memda blocked] approval required for rm' },
  ]);
  const page = buildConversationPageV4(fixture.db, { sessionId, limitTurns: 10 });
  const ctx = { runtimeLive: false, latestTurnId: 't-fail', importState: 'in_sync', sessionId };
  const turn = MR.buildTurns(page.turns, ctx)[0];
  const parity = reviewConvParity(MR, turn, ctx);
  assert.equal(parity.strText, parity.domText);
  assert.deepEqual(parity.strClasses, parity.domClasses);
  assert.match(parity.domText, /Memda Blocked/);
  assert.match(parity.domText, /approval required for rm/);
  assert.ok(parity.domClasses.some(list => String(list).includes('conversation-notice')) || /conversation-notice/.test(JSON.stringify(parity.domClasses)));
});

test('only the missing-table case defaults the generation; BUSY / corrupt errors surface', () => {
  const failing = (err) => ({ prepare(sql) {
    if (/conversation_session_generation_v2/.test(sql)) throw err;
    return fixture.db.prepare(sql);
  }, readonly: false, transaction: fixture.db.transaction.bind(fixture.db) });
  const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  assert.throws(() => buildConversationPageV4(failing(busy), { sessionId: fixture.sessionId }), /locked/);
  const missing = new Error('no such table: conversation_session_generation_v2');
  assert.equal(buildConversationPageV4(failing(missing), { sessionId: fixture.sessionId, limitTurns: 2 }).generation, '2');
});

// ===========================================================================
// H1b-v4 native namespace observation (append-only runtime contracts).
//
// The v4 builder gains an OPTIONAL THIRD `historyReaderContext` (`{ serverBootId }`)
// captured ONCE through the existing lib/read-pool-history-context.js leaf BEFORE any
// SQL. A known context makes the builder run the EXISTING persisted-namespace getter
// (lib/history-view-proof-reader.js) on the SAME borrowed snapshot and emit its result
// as an own `historyViewProof` -- or `resumeHistoryViewProof` on a range-invalidated
// target. A missing/transitional namespace keeps the real content/status and reports
// its own `null`. An absent/invalid third context keeps today's EXACT body + metadata
// shape and prepares no getter SQL. Request payload/opts lookalikes never carry
// authority. Only the OPTIONAL getter fault is absorbed by the composition; every
// content/cursor/transaction fault keeps its unchanged old throw path.
//
// NOTE: these cases assert the FUTURE interface. Until the producer composition lands
// they are expected RED. Nothing here is fabricated: real migrations, real writer
// commits and the caller's own SQLite handle (no seeded UUID/lifetime/counter).
// ===========================================================================

const { migrateToV36: h1bV4MigrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');
const { waitFor: h1bV4WaitFor } = require('../../../tools/wait-for');

const H1B_V4_PROOF_KEYS_FOR_TEST = [
  'version', 'serverBootId', 'storeEpoch', 'canonicalSessionId',
  'view', 'population', 'historyLifetimeId', 'orderingRevision',
];
const H1B_V4_BOOT_A_FOR_TEST = '11111111-1111-4111-8111-111111111111';
const H1B_V4_BOOT_B_FOR_TEST = '22222222-2222-4222-8222-222222222222';
const H1B_V4_ROWS_FOR_TEST = [
  { stableKey: 'prompt', turnId: 'turn-one', kind: 'user_prompt', provenance: 'human', text: 'proof prompt', positionKey: 'p0' },
  { stableKey: 'reasoning', turnId: 'turn-one', kind: 'assistant_reasoning', text: 'proof reasoning', positionKey: 'p1' },
  { stableKey: 'answer', turnId: 'turn-one', kind: 'assistant_final', text: 'proof answer', positionKey: 'p2' },
];

function h1bV4WorldForTest(t, name) {
  const world = createWalInterleaveWorld(t, name, H1B_V4_ROWS_FOR_TEST.map((row) => ({ ...row })));
  // The real v36 migration births the store epoch; the real batch commit above births the
  // session's generation row (and its random history lifetime). Nothing is seeded by hand.
  h1bV4MigrateToV36({ getDb: () => world.writer, setSchemaVersion: () => {} });
  return world;
}

// The real persisted namespace (store epoch + this session's born lifetime + exact decimal
// revision) read through native SQL -- the assertion oracle, never a test-supplied value.
function h1bV4PersistedNamespaceForTest(writer, sessionId) {
  return writer.prepare(
    'SELECT epoch,'
    + ' (SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?) AS lifetime,'
    + ' (SELECT CAST(generation AS TEXT) FROM conversation_session_generation_v2 WHERE session_id=?) AS revision'
    + ' FROM conversation_store_epoch_v2 WHERE id=1',
  ).get(sessionId, sessionId);
}

function h1bV4ExpectedProofForTest({ serverBootId, sessionId, persisted }) {
  return {
    version: 1,
    serverBootId,
    storeEpoch: persisted.epoch,
    canonicalSessionId: sessionId,
    view: 'conversation-v4',
    population: 'materialized',
    historyLifetimeId: persisted.lifetime,
    orderingRevision: persisted.revision,
  };
}

function h1bV4AssertOwnProofForTest(page, expectedProof, label) {
  assert.ok(Object.hasOwn(page, 'historyViewProof'), `${label}: a known captured context adds own historyViewProof`);
  assert.equal(Object.hasOwn(page, 'resumeHistoryViewProof'), false, `${label}: a served page never carries the invalidation target`);
  assert.equal(Object.hasOwn(page, 'historyViewProofError'), false, `${label}: a successful observation carries no failure marker`);
  const proof = page.historyViewProof;
  assert.equal(Object.isFrozen(proof), true, `${label}: the proof is a frozen DTO`);
  assert.deepEqual(Object.keys(proof), H1B_V4_PROOF_KEYS_FOR_TEST, `${label}: exactly the eight persisted scalars, in order`);
  assert.deepEqual({ ...proof }, expectedProof, `${label}: the real persisted SQL values`);
}

// The SERIALIZED worker body is an ordinary JSON object: `JSON.stringify`/`JSON.parse` cannot
// carry property freeze or identity across the wire, so the transferred bytes are checked for
// the exact conditional shape and scalar types -- never for Object.isFrozen. Freeze and object
// identity stay asserted on the direct builder DTO and on the direct worker metadata above.
function h1bV4AssertSerializedProofForTest(body, expectedProof, label) {
  assert.ok(Object.hasOwn(body, 'historyViewProof'), `${label}: the transferred body carries the conditional proof`);
  assert.equal(Object.hasOwn(body, 'resumeHistoryViewProof'), false, `${label}: a served body never carries the invalidation target`);
  assert.equal(Object.hasOwn(body, 'historyViewProofError'), false, `${label}: a successful observation carries no failure marker`);
  const proof = body.historyViewProof;
  assert.equal(Object.isFrozen(proof), false,
    `${label}: a JSON-decoded proof is an ordinary non-frozen object -- freeze is not a wire property`);
  assert.equal(Array.isArray(proof), false, `${label}: the serialized proof is the plain object, never an array`);
  assert.deepEqual(Object.keys(proof), H1B_V4_PROOF_KEYS_FOR_TEST, `${label}: exactly the eight persisted scalars, in order`);
  assert.equal(typeof proof.version, 'number', `${label}: version survives the wire as a number`);
  assert.equal(proof.version, 1, `${label}: version is the literal one`);
  for (const key of ['serverBootId', 'storeEpoch', 'canonicalSessionId', 'view', 'population', 'historyLifetimeId', 'orderingRevision']) {
    assert.equal(typeof proof[key], 'string', `${label}: ${key} survives the wire as a plain string`);
  }
  assert.deepEqual({ ...proof }, expectedProof, `${label}: the real persisted SQL values`);
}

// Observe (never rewrite) the caller's handle: record what production actually prepared,
// and optionally fail one statement. A fault may carry an OPTIONAL `beforeThrow()` hook so the
// TEST can mutate native state (for example roll back the CALLER's own transaction) immediately
// before the injected error; production only ever sees the failure and rethrows it unchanged.
// No production source is read or parsed here.
function h1bV4ObservedReaderForTest(target, fault = null) {
  const statements = [];
  const wrapped = new Proxy(target, {
    get(db, key) {
      if (key === 'prepare') return (sql) => {
        statements.push(String(sql));
        // INJECTED fault: a controlled statement failure, never native BUSY/corruption proof.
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

// The persisted namespace shape, used to prove a read never rewrites/repopulates it.
function h1bV4NamespaceShapeForTest(world) {
  const epochTable = world.writer.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='conversation_store_epoch_v2'",
  ).get().n === 1;
  return {
    epochTable,
    epochRows: epochTable ? world.writer.prepare('SELECT count(*) AS n FROM conversation_store_epoch_v2').get().n : 0,
    sessionRow: world.writer.prepare(
      'SELECT CAST(generation AS TEXT) AS revision, history_lifetime_id AS lifetime'
      + ' FROM conversation_session_generation_v2 WHERE session_id=?',
    ).get(world.sessionId) || null,
  };
}

test('H1b-v4 native proof: page, outline and entries carry the frozen eight-scalar namespace proof and invalidation carries only resumeHistoryViewProof', (t) => {
  const { runWorkerOp } = require('../lib/conversation-page-v4');
  const world = h1bV4WorldForTest(t, 'v4-history-proof');
  const context = { serverBootId: H1B_V4_BOOT_A_FOR_TEST };
  const persisted = h1bV4PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(persisted.revision, '2', 'a real first commit births revision two');
  assert.match(persisted.lifetime, /^[0-9a-f]{32}$/, 'the real committed history lifetime is persisted');
  assert.match(persisted.epoch, /^[0-9a-f]{32}$/, 'the real v36 migration persisted a store epoch');
  const expectedProof = h1bV4ExpectedProofForTest({
    serverBootId: H1B_V4_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted,
  });

  const normal = buildConversationPageV4(world.reader, { sessionId: world.sessionId, limitTurns: 2 }, context);
  assert.equal(normal.contractVersion, 4);
  assert.equal(normal.status, 'ready');
  assert.equal(normal.generation, '2');
  assert.deepEqual(normal.turns.map((turn) => turn.turnId), ['turn-one']);
  assert.equal(normal.turns[0].prompt.text, 'proof prompt');
  assert.deepEqual(normal.turns[0].entries.map((entry) => entry.kind), ['assistant_reasoning', 'answer']);
  assert.equal(normal.turns[0].cursor, 'p0|turn-one|2');
  h1bV4AssertOwnProofForTest(normal, expectedProof, 'normal page');

  const outline = buildConversationPageV4(world.reader, { sessionId: world.sessionId, outline: true, limitTurns: 2 }, context);
  assert.equal(outline.outline.length, 1);
  assert.equal(outline.outline[0].turnId, 'turn-one');
  h1bV4AssertOwnProofForTest(outline, expectedProof, 'outline page');

  const entries = buildConversationPageV4(world.reader, { sessionId: world.sessionId, entries: 'turn-one|p1' }, context);
  assert.deepEqual(entries.entries, [{
    kind: 'assistant_reasoning', stableKey: 'reasoning', text: 'proof reasoning', createdAtMs: 1_001,
  }]);
  h1bV4AssertOwnProofForTest(entries, expectedProof, 'entries page');

  world.reader.exec('BEGIN DEFERRED');
  try {
    const borrowed = buildConversationPageV4(world.reader, { sessionId: world.sessionId, limitTurns: 2 }, context);
    h1bV4AssertOwnProofForTest(borrowed, expectedProof, 'borrowed transaction');
    assert.equal(world.reader.inTransaction, true, 'the borrowed caller transaction stays open');
  } finally {
    if (world.reader.inTransaction) world.reader.exec('ROLLBACK');
  }

  const worker = runWorkerOp(world.reader, { sessionId: world.sessionId, limitTurns: 2 }, context);
  const workerBody = JSON.parse(worker.body);
  assert.equal(worker.metadata.contractVersion, 4);
  assert.equal(worker.metadata.status, 'ready');
  assert.equal(worker.metadata.reason, '');
  // The worker metadata is a direct, non-serialized object: its proof keeps the frozen DTO.
  h1bV4AssertOwnProofForTest(worker.metadata, expectedProof, 'worker metadata');
  // The transferred body is an ordinary JSON object -- assert its exact conditional
  // shape and scalar types there instead of the frozen identity.
  h1bV4AssertSerializedProofForTest(workerBody, expectedProof, 'worker body');
  assert.deepEqual(worker.metadata.historyViewProof, workerBody.historyViewProof,
    'the serialized body and the metadata carry the same conditional proof');
  assert.deepEqual(Object.keys(worker.metadata).sort(), ['contractVersion', 'historyViewProof', 'reason', 'status'],
    'the worker metadata keeps its old keys and adds only the conditional proof');

  // A real second writer commit advances the persisted revision; the reader's emitted cursor
  // is now fenced out, and the answer is an observed TARGET, never resident adoption.
  world.batch([{ stableKey: 'answer', turnId: 'turn-one', kind: 'assistant_final', text: 'proof answer corrected', positionKey: 'p2' }], 1_001);
  const invalidated = buildConversationPageV4(
    world.reader,
    { sessionId: world.sessionId, before: normal.turns[0].cursor, limitTurns: 2, resident: 3 },
    context,
  );
  assert.equal(invalidated.status, 'range-invalidated');
  assert.equal(invalidated.generation, '3');
  assert.equal(invalidated.reprimeAround, 3);
  assert.equal(Object.hasOwn(invalidated, 'historyViewProof'), false, 'an invalidation target never claims resident proof');
  assert.equal(Object.hasOwn(invalidated, 'historyViewProofError'), false, 'a qualified target is not an observation failure');
  assert.deepEqual(Object.keys(invalidated).sort(),
    ['contractVersion', 'generation', 'reprimeAround', 'resumeHistoryViewProof', 'status']);
  assert.equal(Object.isFrozen(invalidated.resumeHistoryViewProof), true);
  assert.deepEqual({ ...invalidated.resumeHistoryViewProof }, { ...expectedProof, orderingRevision: '3' },
    'the target names the current persisted namespace under the captured boot');

  const staleWorker = runWorkerOp(world.reader, { sessionId: world.sessionId, before: normal.turns[0].cursor, limitTurns: 2 }, context);
  const staleBody = JSON.parse(staleWorker.body);
  assert.equal(staleWorker.metadata.status, 'range-invalidated');
  assert.equal(staleWorker.metadata.reason, '');
  assert.equal(Object.hasOwn(staleWorker.metadata, 'historyViewProof'), false);
  assert.deepEqual(staleWorker.metadata.resumeHistoryViewProof, staleBody.resumeHistoryViewProof,
    'the invalidation target is conditional in both body and metadata');

  // Invalid-request early paths keep their old shape and mint no proof.
  assert.deepEqual(buildConversationPageV4(world.reader, { sessionId: '   ' }, context),
    { contractVersion: 4, status: 'invalid_request', reason: 'missing_session_id' });
  assert.deepEqual(buildConversationPageV4(world.reader, { sessionId: world.sessionId, before: 'garbage' }, context),
    { contractVersion: 4, status: 'invalid_request', reason: 'invalid_cursor' });
});

test('H1b-v4 WAL interleave: the reader keeps its own revision and the pre-mutation captured boot while a real second connection reaches revision three', (t) => {
  const world = h1bV4WorldForTest(t, 'v4-history-proof-interleave');
  const persistedBefore = h1bV4PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(persistedBefore.revision, '2');
  const context = { serverBootId: H1B_V4_BOOT_A_FOR_TEST };
  const interleave = interleaveAfterStatementGet(
    world.reader,
    (sql) => /FROM conversation_session_generation_v2 WHERE session_id = \?/.test(sql),
    () => {
      // Real second-connection correction on the writer handle ...
      world.batch([{ stableKey: 'answer', turnId: 'turn-one', kind: 'assistant_final', text: 'proof answer corrected', positionKey: 'p2' }], 1_001);
      // ... and a caller mutation of its OWN third-argument object, after capture.
      context.serverBootId = H1B_V4_BOOT_B_FOR_TEST;
    },
  );

  const result = buildConversationPageV4(interleave.wrapped, { sessionId: world.sessionId, limitTurns: 2 }, context);

  assert.equal(interleave.injected(), true, 'the correction follows a real generation result');
  assert.equal(context.serverBootId, H1B_V4_BOOT_B_FOR_TEST, 'the caller really mutated its own context object');
  assert.equal(result.status, 'ready');
  assert.equal(result.generation, '2');
  assert.equal(result.turns[0].cursor, 'p0|turn-one|2');
  assert.equal(result.turns[0].entries[1].text, 'proof answer');
  h1bV4AssertOwnProofForTest(result, h1bV4ExpectedProofForTest({
    serverBootId: H1B_V4_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted: persistedBefore,
  }), 'interleaved page');

  const writerState = world.writer.prepare(
    'SELECT CAST(generation AS TEXT) AS revision FROM conversation_session_generation_v2 WHERE session_id=?',
  ).get(world.sessionId);
  assert.equal(writerState.revision, '3', 'the writer actually reached revision three');
  assert.equal(world.writer.prepare('SELECT text FROM conversation_text_items_v2 WHERE stable_key=?').get('answer').text,
    'proof answer corrected');

  // The world's OWN reader is reused for the later snapshot: its earlier statement snapshot
  // has ended (SQLite autocommit), so a fresh statement observes revision three. No extra
  // handle is acquired, so no teardown can be registered after the world's root deletion and
  // no cleanup error needs excusing.
  const laterPage = buildConversationPageV4(world.reader, { sessionId: world.sessionId, limitTurns: 2 },
    { serverBootId: H1B_V4_BOOT_B_FOR_TEST });
  assert.equal(laterPage.generation, '3');
  assert.equal(laterPage.turns[0].cursor, 'p0|turn-one|3');
  assert.equal(laterPage.turns[0].entries[1].text, 'proof answer corrected');
  h1bV4AssertOwnProofForTest(laterPage, h1bV4ExpectedProofForTest({
    serverBootId: H1B_V4_BOOT_B_FOR_TEST, sessionId: world.sessionId, persisted: { ...persistedBefore, revision: '3' },
  }), 'later snapshot');
});

test('H1b-v4 legacy and unqualified namespaces: no context keeps the exact old shape and prepares no getter SQL, an unqualified namespace keeps content with an own null proof, and only the optional getter fault is absorbed', (t) => {
  const { runWorkerOp } = require('../lib/conversation-page-v4');
  const world = h1bV4WorldForTest(t, 'v4-history-legacy');
  const validContext = { serverBootId: H1B_V4_BOOT_A_FOR_TEST };
  const expectedProof = h1bV4ExpectedProofForTest({
    serverBootId: H1B_V4_BOOT_A_FOR_TEST,
    sessionId: world.sessionId,
    persisted: h1bV4PersistedNamespaceForTest(world.writer, world.sessionId),
  });

  // (a) No / invalid third context: the EXACT old page + worker metadata, and no getter SQL.
  const plainPage = buildConversationPageV4(world.reader, { sessionId: world.sessionId, limitTurns: 2 });
  const observed = h1bV4ObservedReaderForTest(world.reader);
  const noContext = buildConversationPageV4(observed.wrapped, { sessionId: world.sessionId, limitTurns: 2 });
  assert.deepEqual(noContext, plainPage, 'an absent third context serves the exact old page');
  for (const invalid of ['not-a-uuid', null, 42, [], Object.create({ serverBootId: H1B_V4_BOOT_A_FOR_TEST })]) {
    const page = buildConversationPageV4(observed.wrapped, { sessionId: world.sessionId, limitTurns: 2 }, invalid);
    assert.deepEqual(page, plainPage, `an invalid third context (${JSON.stringify(invalid)}) keeps the exact old page`);
    assert.equal(Object.hasOwn(page, 'historyViewProof'), false, 'no context means no own proof field');
    assert.equal(Object.hasOwn(page, 'resumeHistoryViewProof'), false, 'no context means no own target field');
  }
  const plainWorker = runWorkerOp(world.reader, { sessionId: world.sessionId, limitTurns: 2 });
  assert.deepEqual(plainWorker.metadata, { contractVersion: 4, status: 'ready', reason: '' });
  assert.deepEqual(runWorkerOp(observed.wrapped, { sessionId: world.sessionId, limitTurns: 2 }), plainWorker,
    'an absent third context keeps the exact old worker envelope');
  const forgedLookalikes = runWorkerOp(observed.wrapped, {
    sessionId: world.sessionId,
    limitTurns: 2,
    serverBootId: H1B_V4_BOOT_B_FOR_TEST,
    historyReaderContext: { serverBootId: H1B_V4_BOOT_B_FOR_TEST },
    requestedHistoryViewProof: { serverBootId: H1B_V4_BOOT_B_FOR_TEST, view: 'forged', population: 'absent' },
  });
  assert.deepEqual(forgedLookalikes.metadata, { contractVersion: 4, status: 'ready', reason: '' },
    'payload lookalikes alone never become the emitted proof');
  assert.equal(observed.prepared(/conversation_store_epoch_v2/).length, 0,
    'no captured context prepares no namespace getter SQL');

  // Positive control: the same observation DOES see the real getter SQL for a known context.
  const qualified = buildConversationPageV4(observed.wrapped, { sessionId: world.sessionId, limitTurns: 2 }, validContext);
  h1bV4AssertOwnProofForTest(qualified, expectedProof, 'counter control');
  assert.ok(observed.prepared(/conversation_store_epoch_v2/).length > 0,
    'the same native observation sees the real getter SQL when a context is known');

  // (b) A real, valid context over a namespace that is missing or transitional: the real
  // content/status stay usable, the proof is an own null, and the read rewrites nothing.
  const unqualifiedVariants = [
    { name: 'missing-epoch-relation', prepare: (w) => w.writer.exec('DROP TABLE conversation_store_epoch_v2') },
    { name: 'missing-epoch-row', prepare: (w) => w.writer.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run() },
    { name: 'missing-generation-row', prepare: (w) => w.writer.prepare('DELETE FROM conversation_session_generation_v2 WHERE session_id=?').run(w.sessionId) },
    { name: 'transitional-empty-lifetime', prepare: (w) => w.writer.prepare("UPDATE conversation_session_generation_v2 SET history_lifetime_id='' WHERE session_id=?").run(w.sessionId) },
  ];
  for (const variant of unqualifiedVariants) {
    const unqualified = h1bV4WorldForTest(t, `v4-history-unqualified-${variant.name}`);
    variant.prepare(unqualified);
    const shapeBefore = h1bV4NamespaceShapeForTest(unqualified);
    const page = buildConversationPageV4(unqualified.reader, { sessionId: unqualified.sessionId, limitTurns: 2 }, validContext);
    assert.equal(page.contractVersion, 4, `${variant.name}: real content is still served`);
    assert.equal(page.status, 'ready', `${variant.name}: real status is retained`);
    assert.equal(page.generation, '2');
    assert.equal(page.turns[0].prompt.text, 'proof prompt');
    assert.equal(page.turns[0].entries[1].text, 'proof answer');
    assert.ok(Object.hasOwn(page, 'historyViewProof'), `${variant.name}: an unqualified namespace reports its own proof field`);
    assert.strictEqual(page.historyViewProof, null, `${variant.name}: null -- never an absent-population claim or new row identity`);
    assert.equal(Object.hasOwn(page, 'historyViewProofError'), false,
      `${variant.name}: ordinary unqualified persisted state is not an observation failure`);
    assert.deepEqual(h1bV4NamespaceShapeForTest(unqualified), shapeBefore,
      `${variant.name}: serving a page never rewrites or repopulates the namespace`);
  }

  // (c) A controlled NON-missing fault in the OPTIONAL getter, after eligible content: the
  // page stays usable, reports its own null plus the fixed marker, and the ORIGINAL error is
  // reported through the existing module-local sink under its fixed name/scope.
  const faulted = h1bV4WorldForTest(t, 'v4-history-getter-fault');
  const injectedGetterFault = Object.assign(
    new Error('injected namespace read failure token=supersecretvalue'),
    { code: 'SQLITE_READONLY' },
  );
  const faultReader = h1bV4ObservedReaderForTest(faulted.reader, {
    matches: /conversation_store_epoch_v2/,
    error: injectedGetterFault,
  });
  // Test isolation for the EXISTING module-local sink flag: the sink logs unless
  // CTM_ERROR_SINK is exactly '0', so an inherited '0' would silently drop the diagnostic this
  // case asserts. Force the flag for this fault and restore the exact prior value afterwards
  // (deleting it when it was undefined). The restore is registered BEFORE the mutation.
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
  const faultPage = buildConversationPageV4(faultReader.wrapped, { sessionId: faulted.sessionId, limitTurns: 2 }, validContext);
  assert.equal(faultPage.contractVersion, 4);
  assert.equal(faultPage.status, 'ready', 'a getter fault does not turn usable content into an error');
  assert.equal(faultPage.generation, '2');
  assert.equal(faultPage.turns[0].prompt.text, 'proof prompt');
  assert.equal(faultPage.turns[0].entries[1].text, 'proof answer');
  assert.ok(Object.hasOwn(faultPage, 'historyViewProof'));
  assert.strictEqual(faultPage.historyViewProof, null, 'a failed observation reports its own null, never a fabricated proof');
  assert.equal(faultPage.historyViewProofError, 'namespace_read_failed');
  assert.equal(Object.hasOwn(faultPage, 'resumeHistoryViewProof'), false);
  const faultJson = JSON.stringify(faultPage);
  assert.equal(faultJson.includes('supersecretvalue'), false, 'no raw fault text reaches the public envelope');
  assert.equal(faultJson.includes('injected namespace read failure'), false, 'no raw fault message reaches the public envelope');
  assert.equal(faultJson.includes('SQLITE_READONLY'), false, 'no raw driver code reaches the public envelope');

  const faultWorker = runWorkerOp(faultReader.wrapped, { sessionId: faulted.sessionId, limitTurns: 2 }, validContext);
  const faultBody = JSON.parse(faultWorker.body);
  assert.equal(faultWorker.metadata.status, 'ready');
  assert.equal(faultWorker.metadata.historyViewProof, null);
  assert.equal(faultWorker.metadata.historyViewProofError, 'namespace_read_failed');
  assert.equal(faultBody.historyViewProofError, faultWorker.metadata.historyViewProofError,
    'body and metadata carry the same fixed marker');

  const faultedInvalidation = buildConversationPageV4(
    faultReader.wrapped,
    { sessionId: faulted.sessionId, before: 'p0|turn-one|9', limitTurns: 2, resident: 1 },
    validContext,
  );
  assert.equal(faultedInvalidation.status, 'range-invalidated');
  assert.equal(faultedInvalidation.resumeHistoryViewProof, null);
  assert.equal(faultedInvalidation.resumeHistoryViewProofError, 'namespace_read_failed',
    'an invalidation target carries the analogous fixed marker');
  assert.equal(Object.hasOwn(faultedInvalidation, 'historyViewProofError'), false);

  const report = warnArgs.map((args) => String(args[0])).find((line) => line.includes('history-view-observation'));
  assert.ok(report, 'the module-local error sink reports the getter fault under its fixed scope');
  assert.match(report,
    /^\[error-sink:conversation-page-v4\] history-view-observation: injected namespace read failure token=<redacted> \(SQLITE_READONLY, x1\)$/,
    'the report names the fixed scope and the ORIGINAL controlled code, with credential text redacted');

  // (d) The contrast: a fault in the real content SQL keeps the unchanged old throw/error path.
  const injectedContentFault = Object.assign(new Error('injected content read failure'), { code: 'SQLITE_READONLY' });
  const contentFaultReader = h1bV4ObservedReaderForTest(faulted.reader, {
    matches: /FROM conversation_text_items_v2/,
    error: injectedContentFault,
  });
  assert.throws(
    () => buildConversationPageV4(contentFaultReader.wrapped, { sessionId: faulted.sessionId, limitTurns: 2 }, validContext),
    (error) => error === injectedContentFault,
    'a content SQL fault propagates unchanged out of the builder',
  );
  assert.deepEqual(
    runWorkerOp(contentFaultReader.wrapped, { sessionId: faulted.sessionId, limitTurns: 2 }, validContext),
    { error: { code: 'SQLITE_READONLY', message: 'injected content read failure' } },
    'a content SQL fault keeps the unchanged old worker error envelope',
  );
});

test('H1b-v4 borrowed-transaction abort: the TEST rolls the caller transaction back, the composition only observes the snapshot loss and rethrows the SAME error identity', (t) => {
  const { runWorkerOp } = require('../lib/conversation-page-v4');
  const world = h1bV4WorldForTest(t, 'v4-history-borrowed-abort');
  const context = { serverBootId: H1B_V4_BOOT_A_FOR_TEST };
  const persisted = h1bV4PersistedNamespaceForTest(world.writer, world.sessionId);
  const expectedProof = h1bV4ExpectedProofForTest({
    serverBootId: H1B_V4_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted,
  });
  // INJECTED fault: the OPTIONAL namespace getter throws AFTER the real content read succeeded.
  // The native BEGIN belongs to the CALLER, so the TEST is the one that performs the actual
  // ROLLBACK in `beforeThrow()`; production merely observes the snapshot
  // loss and rethrow this exact error. Production never issues a rollback of the caller's
  // transaction, and this hook performs no assertions.
  const sentinel = Object.assign(
    new Error('injected borrowed proof failure'),
    { code: 'SQLITE_READONLY' },
  );
  const observed = { nativeTransactionsAtFault: [], testRollbacks: 0 };
  const faultReader = h1bV4ObservedReaderForTest(world.reader, {
    matches: /conversation_store_epoch_v2/,
    error: sentinel,
    beforeThrow: () => {
      observed.nativeTransactionsAtFault.push(world.reader.inTransaction);
      // The TEST owns this rollback: production never rolls back the caller's transaction.
      if (world.reader.inTransaction) world.reader.exec('ROLLBACK');
      observed.testRollbacks += 1;
    },
  });

  // In-test contrast: the SAME world with no fault keeps the borrowed transaction OPEN.
  world.reader.exec('BEGIN DEFERRED');
  try {
    const control = buildConversationPageV4(world.reader, { sessionId: world.sessionId, limitTurns: 2 }, context);
    h1bV4AssertOwnProofForTest(control, expectedProof, 'borrowed control');
    assert.equal(world.reader.inTransaction, true, 'the success path still leaves the borrowed transaction open');
  } finally {
    if (world.reader.inTransaction) world.reader.exec('ROLLBACK');
  }

  // The aborting case: a real caller BEGIN is open and the proof SELECT fails. The TEST rolls
  // that borrowed transaction back inside the injection hook; the composition must reject the
  // snapshot loss and rethrow the SAME error -- never the absorbed optional-getter fault.
  world.reader.exec('BEGIN DEFERRED');
  const borrowedOpenBeforeAbort = world.reader.inTransaction;
  let thrown = null;
  try {
    buildConversationPageV4(faultReader.wrapped, { sessionId: world.sessionId, limitTurns: 2 }, context);
  } catch (error) {
    thrown = error;
  }
  assert.equal(borrowedOpenBeforeAbort, true, 'the caller really held an open native transaction before the abort');
  assert.deepEqual(observed.nativeTransactionsAtFault, [true],
    'the injected fault fired while the caller transaction was still active');
  assert.equal(observed.testRollbacks, 1, 'the TEST rolled the caller transaction back exactly once');
  assert.strictEqual(thrown, sentinel, 'the SAME sentinel error identity propagates out of the builder');
  assert.equal(world.reader.inTransaction, false,
    'the borrowed transaction is closed afterwards, and the composition is never the one that rolls it back');
  assert.equal(faultReader.prepared(/conversation_store_epoch_v2/).length, 1,
    'the optional getter really ran exactly once before the abort');

  // No success downgrade and no error-marker downgrade: the worker envelope keeps the
  // unchanged old error shape with the ORIGINAL controlled code, and no body/proof/marker.
  // A NEW borrowed transaction is begun explicitly for this second abort control; the same
  // TEST hook rolls that one back too.
  world.reader.exec('BEGIN DEFERRED');
  const borrowedOpenBeforeWorkerAbort = world.reader.inTransaction;
  const envelope = runWorkerOp(faultReader.wrapped, { sessionId: world.sessionId, limitTurns: 2 }, context);
  assert.equal(borrowedOpenBeforeWorkerAbort, true, 'the worker-path control also ran inside a real caller transaction');
  assert.deepEqual(observed.nativeTransactionsAtFault, [true, true],
    'both injected faults fired inside an active caller transaction');
  assert.equal(observed.testRollbacks, 2, 'the TEST rolled back the second borrowed transaction too');
  assert.deepEqual(Object.keys(envelope), ['error'], 'a proof abort is reported only as the old error envelope');
  assert.equal(envelope.error.code, 'SQLITE_READONLY', 'the worker error keeps the ORIGINAL controlled code');
  assert.equal(envelope.error.message, 'injected borrowed proof failure');
  assert.equal(Object.hasOwn(envelope, 'body'), false);
  assert.equal(Object.hasOwn(envelope.error, 'historyViewProof'), false);
  assert.equal(Object.hasOwn(envelope.error, 'historyViewProofError'), false);
  assert.equal(world.reader.inTransaction, false, 'the error path never mints a new transaction on the caller handle');

  // The TEST's rollback left the real persisted namespace untouched, and an unfaulted read of
  // the same handle still serves real content (i.e. the abort did not fence the caller handle).
  assert.equal(h1bV4PersistedNamespaceForTest(world.writer, world.sessionId).revision, '2',
    'the TEST rollback left the real persisted revision untouched');
  const recovered = buildConversationPageV4(world.reader, { sessionId: world.sessionId, limitTurns: 2 }, context);
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.turns[0].prompt.text, 'proof prompt');
  h1bV4AssertOwnProofForTest(recovered, expectedProof, 'post-abort read');
});

test('H1b-v4 actual HTTP: a real server boot serves the captured boot and the copied database namespace for a synthetic canonical session', async (t) => {
  const { startServer } = require('../tests/helpers/server-fixture');
  const dbModule = require('../db');
  const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  // The TEST owns every acquired handle through this object, which is created BEFORE the
  // cleanup is registered and before any acquisition. A failure part-way through acquisition
  // therefore still leaves the already-acquired owners reachable for real teardown.
  const resources = {
    root: '',
    readers: new Set(),
    servers: new Set(),
    writer: null,
    writerAcquisitionUncertain: false,
    serverAcquisitionUncertain: false,
  };
  let cleaned = false;

  const waitForServerGroupAbsent = (server) => h1bV4WaitFor(() => {
    try {
      process.kill(-server.pid, 0);
      return false;
    } catch (error) {
      if (error?.code === 'ESRCH') return true;
      throw error;
    }
  }, { intervalMs: 25, label: `server group ${server.pid} absence` });

  const cleanup = async () => {
    if (cleaned) return;
    const errors = [];
    for (const reader of [...resources.readers]) {
      try {
        reader.close();
        if (reader.open) throw new Error('the synthetic v4 HTTP reader is still open after close()');
        resources.readers.delete(reader);
      } catch (error) { errors.push(error); }
    }
    for (const server of [...resources.servers]) {
      try {
        await server.stop();
        await waitForServerGroupAbsent(server);
        resources.servers.delete(server);
      } catch (error) { errors.push(error); }
    }
    // Retain the exact writer reference until its native open===false is OBSERVED; a close
    // error leaves the reference in place and keeps the root.
    if (resources.writer) {
      try {
        if (resources.writer.open) resources.writer.close();
        if (resources.writer.open) {
          errors.push(new Error('the synthetic v4 HTTP seeded writer is still open after close()'));
        } else {
          resources.writer = null;
          resources.writerAcquisitionUncertain = false;
        }
      } catch (error) { errors.push(error); }
    }
    if (resources.writerAcquisitionUncertain) {
      errors.push(new Error('preserving the synthetic v4 HTTP root: the seeded writer ownership is unknown'));
    }
    if (resources.serverAcquisitionUncertain) {
      errors.push(new Error('preserving the synthetic v4 HTTP root: server acquisition ownership is unknown'));
    }
    try {
      const resolvedRoot = path.resolve(resources.root);
      const insideTmp = resolvedRoot.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`);
      // Zero errors, every acquired reader/server/writer provably closed, and no acquisition
      // uncertainty -- otherwise the root is retained and the failure stays visible.
      if (resources.root && errors.length === 0 && resources.readers.size === 0 && resources.servers.size === 0
        && resources.writer === null && !resources.writerAcquisitionUncertain
        && !resources.serverAcquisitionUncertain && insideTmp) {
        fs.rmSync(resolvedRoot, { recursive: true, force: true });
      } else if (resources.root) {
        errors.push(new Error('preserving the synthetic v4 HTTP root: an owned reader, writer or server group did not close cleanly'));
      }
    } catch (error) { errors.push(error); }
    // A failed cleanup is never marked cleaned, so retained owners can be retried.
    if (errors.length) throw new AggregateError(errors, 'synthetic v4 HTTP fixture cleanup failed');
    cleaned = true;
  };
  // Registered before acquiring the root, the copies, the writer or the server.
  t.after(cleanup);

  resources.root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v4-history-http-'));
  // A SEPARATE synthetic domain set, produced with the installed driver's own awaited backup
  // API from the canonical module's live handles (firehose/core/telemetry). No live WAL file is
  // copied, and the existing fixture module/authority is neither closed nor replaced.
  const backups = [
    ['task-manager.db', dbModule.getDomainDb('firehose')],
    ['core.db', dbModule.getDomainDb('core')],
    ['telemetry.db', dbModule.getDomainDb('telemetry')],
  ];
  for (const [name, handle] of backups) {
    const destination = path.join(resources.root, name);
    const progress = await handle.backup(destination);
    assert.equal(Number(progress?.remainingPages || 0), 0, `the native backup of ${name} completed`);
    assert.equal(fs.existsSync(destination), true, `the native backup created ${name}`);
  }

  // The writer is registered as an owned resource BEFORE it is used, and its acquisition
  // uncertainty is cleared only once its native open===false has actually been observed.
  resources.writerAcquisitionUncertain = true;
  const seededWriter = new Database(path.join(resources.root, 'task-manager.db'));
  resources.writer = seededWriter;
  commitConversationBatchV2(seededWriter, {
    items: [
      { stableKey: 'canonical-prompt-1', sessionId, turnId: 'canonical-turn-1', kind: 'user_prompt', text: 'Synthetic canonical prompt one.', provenance: 'human', provider: 'claude', model: '', createdAtMs: 1_700_200_000_000, positionKey: 'p0000' },
      { stableKey: 'canonical-answer-1', sessionId, turnId: 'canonical-turn-1', kind: 'assistant_final', text: 'Synthetic canonical answer one.', provenance: '', provider: 'claude', model: 'claude-fixture', createdAtMs: 1_700_200_000_001, positionKey: 'p0001' },
      { stableKey: 'canonical-prompt-2', sessionId, turnId: 'canonical-turn-2', kind: 'user_prompt', text: 'Synthetic canonical prompt two.', provenance: 'human', provider: 'claude', model: '', createdAtMs: 1_700_200_000_002, positionKey: 'p0002' },
      { stableKey: 'canonical-answer-2', sessionId, turnId: 'canonical-turn-2', kind: 'assistant_final', text: 'Synthetic canonical answer two.', provenance: '', provider: 'claude', model: 'claude-fixture', createdAtMs: 1_700_200_000_003, positionKey: 'p0003' },
    ],
    cursor: {
      sourceId: `claude:${sessionId}`, provider: 'claude', sourceFingerprint: 'synthetic-canonical',
      byteOffset: 4, sourceSize: 4, parserVersion: 2,
    },
    nowMs: 1_700_200_000_100,
  });
  assert.equal(
    seededWriter.prepare('SELECT count(*) AS n FROM conversation_text_items_v2 WHERE session_id=?').get(sessionId).n,
    4,
    'the real batch commit persisted the four synthetic canonical rows',
  );
  seededWriter.pragma('wal_checkpoint(TRUNCATE)');
  seededWriter.close();
  assert.equal(seededWriter.open, false, 'the seeded canonical writer really closed before any server boot');
  resources.writer = null;
  resources.writerAcquisitionUncertain = false;

  const persistedReader = new Database(path.join(resources.root, 'task-manager.db'), { readonly: true, fileMustExist: true });
  resources.readers.add(persistedReader);
  const persisted = h1bV4PersistedNamespaceForTest(persistedReader, sessionId);
  assert.match(persisted.epoch, /^[0-9a-f]{32}$/, 'the copied database carries its persisted store epoch');
  assert.match(persisted.lifetime, /^[0-9a-f]{32}$/, 'the real commit born a history lifetime');
  assert.equal(persisted.revision, '2');

  // The fixture's own default readiness bound is used -- no test-local timeout override.
  resources.serverAcquisitionUncertain = true;
  const server = await startServer({ dataDir: resources.root, env: { CTM_DB_DOMAIN_SPLIT: '1', CTM_CONVERSATION_V3: '1' } });
  resources.servers.add(server);
  resources.serverAcquisitionUncertain = false;

  const pingResponse = await testFetch(`${server.url}/api/diagnostics/client-health/ping`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(pingResponse.status, 200, 'the real diagnostic endpoint answers');
  const diagnostic = await pingResponse.json();
  assert.match(diagnostic.serverBootId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    'the real boot identity is a lowercase uuid');

  const pageUrl = `${server.url}/api/session/messages?id=${sessionId}&conversationContract=4&limitTurns=2`;
  const pageResponse = await testFetch(pageUrl, { signal: AbortSignal.timeout(20_000) });
  assert.equal(pageResponse.status, 200, 'the real v4 route serves the synthetic canonical session');
  const page = await pageResponse.json();
  assert.equal(page.contractVersion, 4);
  assert.ok(['ready', 'syncing'].includes(page.status), `expected the served status, saw ${page.status}`);
  assert.equal(page.turnCount, 2);
  assert.deepEqual(page.turns.map((turn) => turn.turnId), ['canonical-turn-1', 'canonical-turn-2']);
  assert.equal(page.turns[0].prompt.text, 'Synthetic canonical prompt one.');
  assert.equal(page.turns[1].prompt.text, 'Synthetic canonical prompt two.');
  assert.equal(page.turns[1].entries[0].text, 'Synthetic canonical answer two.');

  assert.ok(Object.hasOwn(page, 'historyViewProof'), 'the served bytes carry an own historyViewProof');
  const served = page.historyViewProof;
  assert.ok(served && typeof served === 'object' && !Array.isArray(served),
    'a known server-supplied reader context serves the proof object itself, never a marker');
  assert.equal(served.version, 1);
  assert.equal(served.serverBootId, diagnostic.serverBootId, 'the served proof names the boot the real diagnostic endpoint reports');
  assert.equal(served.storeEpoch, persisted.epoch);
  assert.equal(served.historyLifetimeId, persisted.lifetime);
  assert.equal(served.orderingRevision, persisted.revision);
  assert.equal(served.canonicalSessionId, sessionId);
  assert.equal(served.view, 'conversation-v4');
  assert.equal(served.population, 'materialized');
  assert.deepEqual(Object.keys(served).sort(), [...H1B_V4_PROOF_KEYS_FOR_TEST].sort());

  const repeatedResponse = await testFetch(pageUrl, { signal: AbortSignal.timeout(20_000) });
  assert.equal(repeatedResponse.status, 200);
  const repeated = await repeatedResponse.json();
  assert.deepEqual(repeated.historyViewProof, served, 'a repeated native request serves the same namespace observation');
  assert.deepEqual(repeated.turns.map((turn) => turn.turnId), page.turns.map((turn) => turn.turnId));

  // - V3 SQL namespace observation ---
  // Inserted AFTER every original V4 assertion above and BEFORE the teardown below: the SAME real
  // server boot, the SAME copied native database, the SAME diagnostic boot, the SAME copied-database
  // persisted-namespace oracle and the already-registered cleanup. No new server, world, fixture or
  // import is added; the only old setup change pins V3 on. These assertions are TESTS-FIRST:
  // the missing own historyViewProof is their causal RED, and the four canonical records are asserted
  // first so the failure is attributable to the absent observation rather than to the content.
  const v3Url = `${server.url}/api/session/messages?id=${sessionId}&conversationContract=3&mode=messages&limit=20`;
  const v3Response = await testFetch(v3Url, { signal: AbortSignal.timeout(20_000) });
  assert.equal(v3Response.status, 200, 'the same real route serves the contract-3 SQL page');
  const v3Page = await v3Response.json();
  assert.equal(v3Page.contractVersion, 3);
  assert.ok(['ready', 'syncing'].includes(v3Page.result.status),
    `expected the served v3 status, saw ${v3Page.result.status}`);
  assert.deepEqual(v3Page.records.map((record) => record.historyRowUuid),
    ['canonical-prompt-1', 'canonical-answer-1', 'canonical-prompt-2', 'canonical-answer-2'],
    'the four seeded canonical rows are served in order');
  assert.deepEqual(v3Page.records.map((record) => record.text), [
    'Synthetic canonical prompt one.', 'Synthetic canonical answer one.',
    'Synthetic canonical prompt two.', 'Synthetic canonical answer two.',
  ], 'the served v3 text is the exact seeded canonical content');
  assert.equal(v3Page.requestedSessionId, sessionId);

  assert.ok(Object.hasOwn(v3Page, 'historyViewProof'), 'the served v3 bytes carry an own historyViewProof');
  const v3Served = v3Page.historyViewProof;
  assert.ok(v3Served && typeof v3Served === 'object' && !Array.isArray(v3Served),
    'a known server-supplied reader context serves the proof object itself, never a marker');
  assert.equal(v3Served.version, 1);
  assert.equal(v3Served.serverBootId, diagnostic.serverBootId,
    'the served v3 proof names the boot the real diagnostic endpoint reports');
  assert.equal(v3Served.storeEpoch, persisted.epoch);
  assert.equal(v3Served.historyLifetimeId, persisted.lifetime);
  assert.equal(v3Served.orderingRevision, persisted.revision);
  assert.equal(v3Served.canonicalSessionId, sessionId);
  assert.equal(v3Served.view, 'conversation-v3', 'the v3 observation names its own view, not the v4 one');
  assert.equal(v3Served.population, 'materialized');
  assert.deepEqual(Object.keys(v3Served).sort(), [...H1B_V4_PROOF_KEYS_FOR_TEST].sort());
  assert.equal(Object.hasOwn(v3Page, 'resumeHistoryViewProof'), false);
  assert.equal(Object.hasOwn(v3Page, 'historyViewProofError'), false);

  const repeatedV3Response = await testFetch(v3Url, { signal: AbortSignal.timeout(20_000) });
  assert.equal(repeatedV3Response.status, 200);
  const repeatedV3 = await repeatedV3Response.json();
  assert.deepEqual(repeatedV3.historyViewProof, v3Served, 'a repeated v3 request serves the same namespace observation');
  assert.deepEqual(repeatedV3.records.map((record) => record.historyRowUuid),
    v3Page.records.map((record) => record.historyRowUuid), 'and the same canonical content');

  // - V2 SQL namespace observation ---
  // Marked insertion, placed AFTER every original V4 assertion and after the V3 block above, and
  // BEFORE the teardown below. It reuses the SAME real server boot, the SAME copied native database,
  // the SAME diagnostic boot, the SAME copied-database persisted-namespace oracle and the
  // already-registered cleanup. No new server, world, fixture, import or environment variable is
  // added: V2 is simply what the route selects when conversationContract is OMITTED. The four
  // canonical records are asserted first, so a failure below is attributable to the absent V2
  // observation rather than to the content or the route.
  const v2Url = `${server.url}/api/session/messages?id=${sessionId}&mode=messages&limit=20`;
  const v2Response = await testFetch(v2Url, { signal: AbortSignal.timeout(20_000) });
  assert.equal(v2Response.status, 200, 'the same real route serves the default contract-2 SQL page');
  const v2Page = await v2Response.json();
  assert.equal(v2Page.contractVersion, 2, 'omitting conversationContract selects the V2 producer');
  assert.ok(['ok', 'degraded'].includes(v2Page.result.status),
    `expected an eligible completed v2 status, saw ${v2Page.result.status}`);
  assert.equal(v2Page.sourceAuthority, 'v2',
    'the route selected the real v2 store for this exact row count');
  assert.deepEqual(v2Page.messages.map((message) => message.recordKey),
    ['conversation-v2:canonical-prompt-1', 'conversation-v2:canonical-answer-1',
      'conversation-v2:canonical-prompt-2', 'conversation-v2:canonical-answer-2'],
    'the four seeded canonical rows are served in order under the V2 record-key namespace');
  assert.deepEqual(v2Page.messages.map((message) => message.text), [
    'Synthetic canonical prompt one.', 'Synthetic canonical answer one.',
    'Synthetic canonical prompt two.', 'Synthetic canonical answer two.',
  ], 'the served V2 text is the exact seeded canonical content');
  assert.equal(v2Page.streamEventCount, 0, 'the V2 HTTP payload consumes no live stream event');

  assert.ok(Object.hasOwn(v2Page, 'historyViewProof'), 'the served V2 bytes carry an own historyViewProof');
  const v2Served = v2Page.historyViewProof;
  assert.ok(v2Served && typeof v2Served === 'object' && !Array.isArray(v2Served),
    'a known server-supplied reader context serves the proof object itself, never a marker');
  assert.equal(v2Served.version, 1);
  assert.equal(v2Served.serverBootId, diagnostic.serverBootId,
    'the served v2 proof names the boot the real diagnostic endpoint reports');
  assert.equal(v2Served.storeEpoch, persisted.epoch);
  assert.equal(v2Served.historyLifetimeId, persisted.lifetime);
  assert.equal(v2Served.orderingRevision, persisted.revision);
  assert.equal(v2Served.canonicalSessionId, sessionId);
  assert.equal(v2Served.view, 'conversation-v2', 'the v2 observation names its own view');
  assert.equal(v2Served.population, 'materialized');
  assert.deepEqual(Object.keys(v2Served).sort(), [...H1B_V4_PROOF_KEYS_FOR_TEST].sort());
  assert.equal(Object.hasOwn(v2Page, 'resumeHistoryViewProof'), false, 'a served page carries no target');
  assert.equal(Object.hasOwn(v2Page, 'historyViewProofError'), false, 'nor a failure marker');

  const repeatedV2Response = await testFetch(v2Url, { signal: AbortSignal.timeout(20_000) });
  assert.equal(repeatedV2Response.status, 200);
  const repeatedV2 = await repeatedV2Response.json();
  assert.deepEqual(repeatedV2.historyViewProof, v2Served,
    'a repeated v2 request serves the same namespace observation');
  assert.deepEqual(repeatedV2.messages.map((message) => message.recordKey),
    v2Page.messages.map((message) => message.recordKey), 'and the same canonical content');

  await server.stop();
  await waitForServerGroupAbsent(server);
  resources.servers.delete(server);
  await cleanup();
});

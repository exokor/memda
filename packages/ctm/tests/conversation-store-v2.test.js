'use strict';

// The durable store persists
// a provenance for user rows, accepts an empty reasoning_hidden row, and skips
// a Codex resume child's replay of a provider message it already holds.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
  readConversationItemsV2,
} = require('../lib/conversation-store-v2');

const Database = loadSqliteDriver({ source: 'conversation-store-v2-test' });

const SESSION = 's-1';

function watcherObservation(filePath = '/live.jsonl') {
  const stat = (exists, state, size) => ({ exists, state, size, mtimeMs: 2000, birthtimeMs: 1000 });
  return { results: [{ filePath, projectPath: '/work', parsed: null, observation: {
    available: true, live: stat(true, 'plain', 10), bak: { path: `${filePath}.bak`, ...stat(false, 'missing', 0) },
    fileSize: 10, compactBakSize: 0, modifiedAt: '1970-01-01T00:00:02.000Z', verifiedCandidateIds: [], predecessorAgentId: null,
  } }] };
}

test('main Claude watcher preparation uses the existing metadata op with routed worker inputs and validates unavailable observations', async () => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const calls = [];
  let reply = watcherObservation();
  const reads = createMainTranscriptReads({ getDbPath: () => '/db', getHomeDir: () => '/home', getClaudeConfigDir: () => '/config',
    getTimeoutMs: () => 4321, runReadPoolOp: async (...args) => { calls.push(args); if (reply instanceof Error) throw reply; return reply; } });
  const input = { items: [{ filePath: '/live.jsonl', sessionId: 'agent', projectEntry: 'entry', projectDir: '/projects/entry' }],
    watcher: { kind: 'new', candidates: [{ ctmSessionId: 'ctm', cwd: '/work', createdAt: 1000 }] } };
  assert.deepEqual(await reads.observeClaudeWatcher(input), reply.results[0]);
  assert.equal(calls[0][0], 'parseSessionMetaBatch');
  assert.deepEqual(calls[0][1], { ...input, dbPath: '/db', homeDir: '/home', claudeConfigDir: '/config' });
  assert.deepEqual(calls[0][2], { timeoutMs: 4321, heavy: true });
  for (const bad of [null, {}, new Error('worker down'), { results: [] }, watcherObservation('/wrong'),
    { results: [{ ...watcherObservation().results[0], observation: { available: false } }] },
    { results: [{ ...watcherObservation().results[0], observation: { ...watcherObservation().results[0].observation,
      bak: { exists: false, state: 'error', size: 0, mtimeMs: 0, birthtimeMs: 0 } } }] }]) {
    reply = bad;
    assert.equal(await reads.observeClaudeWatcher(input), null, 'incomplete/error observations cannot seed a missing backup');
  }
});

test('main project preparation chunks existing metadata op at5000 and requires exact complete project correspondence', async () => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const calls = [];
  let bad = false;
  const reads = createMainTranscriptReads({ getDbPath: () => '/db', getHomeDir: () => '/home', getClaudeConfigDir: () => '/config',
    getTimeoutMs: () => 123, runReadPoolOp: async (op, payload, options) => {
      calls.push([op, payload, options]);
      return { results: [], projects: payload.projectEntries.map((entry) => ({ projectEntry: entry.projectEntry,
        projectPath: bad ? '' : `/work/${entry.projectEntry}` })) };
    } });
  const items = Array.from({ length: 5001 }, (_, i) => ({ projectEntry: `entry-${i}`, projectDir: `/projects/${i}` }));
  const result = await reads.prepareProjectEntries(items);
  assert.equal(result.length, 5001);
  assert.deepEqual(calls.map((call) => call[1].projectEntries.length), [5000, 1]);
  assert.equal(calls.every((call) => call[0] === 'parseSessionMetaBatch' && call[1].dbPath === '/db'
    && call[1].homeDir === '/home' && call[1].claudeConfigDir === '/config' && call[2].heavy === true), true);
  bad = true;
  await assert.rejects(reads.prepareProjectEntries(items.slice(0, 1)), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
});

function freshDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cstore-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  ensureConversationStoreV2(db);
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

let seq = 0;
function item(overrides = {}) {
  seq += 1;
  return {
    stableKey: `key-${seq}`,
    sessionId: SESSION,
    turnId: 'turn-1',
    kind: 'assistant_final',
    text: `body ${seq}`,
    provenance: '',
    provider: 'openai',
    model: null,
    createdAtMs: 1_700_000_000_000 + seq,
    positionKey: String(seq).padStart(6, '0'),
    ...overrides,
  };
}

function cursor(overrides = {}) {
  seq += 1;
  return {
    sourceId: 'openai:rollout',
    provider: 'openai',
    sourceFingerprint: `fp-${seq}`,
    byteOffset: seq,
    sourceSize: 10_000,
    parserVersion: 1,
    ...overrides,
  };
}

test('provenance is persisted for user rows and read back on the item', (t) => {
  const db = freshDb(t);
  commitConversationBatchV2(db, {
    items: [
      item({ kind: 'user_prompt', provenance: 'human', text: 'the ask' }),
      item({ kind: 'context_note', provenance: 'peer', text: 'a relay' }),
      item({ kind: 'assistant_reasoning', text: 'weighing options' }),
      item({ kind: 'reasoning_hidden', text: '' }),
      item({ kind: 'assistant_progress', text: 'still working' }),
    ],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });
  const rows = db.prepare(
    'SELECT kind,provenance,text FROM conversation_text_items_v2 ORDER BY item_id',
  ).all();
  assert.deepEqual(rows, [
    { kind: 'user_prompt', provenance: 'human', text: 'the ask' },
    { kind: 'context_note', provenance: 'peer', text: 'a relay' },
    { kind: 'assistant_reasoning', provenance: '', text: 'weighing options' },
    { kind: 'reasoning_hidden', provenance: '', text: '' },
    { kind: 'assistant_progress', provenance: '', text: 'still working' },
  ]);
  const read = readConversationItemsV2(db, { sessionId: SESSION });
  assert.equal(read.find((r) => r.kind === 'context_note').provenance, 'peer');
  assert.equal(read.find((r) => r.kind === 'assistant_final' || r.kind === 'reasoning_hidden').provenance, '');
});

test('a resume child replaying a stored provider message is skipped and counted', (t) => {
  const db = freshDb(t);
  const digest = 'a'.repeat(64);
  const parent = commitConversationBatchV2(db, {
    items: [item({ kind: 'user_prompt', provenance: 'human', text: 'shared ask', providerMessageDigest: digest })],
    cursor: cursor({ sourceId: 'openai:parent' }),
    nowMs: 1_700_000_000_000,
  });
  assert.equal(parent.inserted, 1);
  assert.equal(parent.replayDeduped, 0);

  // The child rollout re-emits the same provider message under its own stable key.
  const child = commitConversationBatchV2(db, {
    items: [
      item({ kind: 'user_prompt', provenance: 'human', text: 'shared ask', providerMessageDigest: digest }),
      item({ kind: 'assistant_final', text: 'new answer', providerMessageDigest: 'b'.repeat(64) }),
    ],
    cursor: cursor({ sourceId: 'openai:child' }),
    nowMs: 1_700_000_001_000,
  });
  assert.equal(child.replayDeduped, 1);
  assert.equal(child.inserted, 1);
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE provider_message_digest=?").get(digest).n),
    1,
  );
});

test('re-committing the same item still corrects it — its own stored row is not a replay', (t) => {
  const db = freshDb(t);
  const digest = 'c'.repeat(64);
  const first = item({ kind: 'assistant_final', text: 'draft', providerMessageDigest: digest });
  commitConversationBatchV2(db, { items: [first], cursor: cursor(), nowMs: 1_700_000_000_000 });
  const corrected = commitConversationBatchV2(db, {
    items: [{ ...first, text: 'final' }],
    cursor: cursor(),
    nowMs: 1_700_000_002_000,
  });
  assert.equal(corrected.replayDeduped, 0);
  assert.equal(corrected.corrected, 1);
  assert.equal(db.prepare('SELECT text FROM conversation_text_items_v2 WHERE stable_key=?').get(first.stableKey).text, 'final');
});

test('two items in ONE batch sharing a digest persist once, earliest position wins', (t) => {
  const db = freshDb(t);
  const digest = 'd'.repeat(64);
  // A resume child can replay a message the parent contributes to the same
  // batch; the stored-row probe cannot see either of them yet.
  const result = commitConversationBatchV2(db, {
    items: [
      item({ kind: 'assistant_final', text: 'shared answer', providerMessageDigest: digest, positionKey: '000900' }),
      item({ kind: 'assistant_final', text: 'shared answer', providerMessageDigest: digest, positionKey: '000100' }),
    ],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });
  assert.equal(result.replayDeduped, 1);
  assert.equal(result.inserted, 1);
  const rows = db.prepare('SELECT position_key FROM conversation_item_placement_v2').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].position_key, '000100', 'the earliest position key is the copy that is kept');
});

test('the replay probe is correct across its chunk boundary', (t) => {
  const db = freshDb(t);
  // The probe chunks its IN (…) list at 500 placeholders so a big first ingest
  // cannot hit SQLite's variable ceiling. 600 digests means two chunks, so a
  // slicing error would silently miss every digest past the first chunk.
  const COUNT = 600;
  const digests = Array.from({ length: COUNT }, (_, i) => i.toString(16).padStart(64, '0'));
  const parent = commitConversationBatchV2(db, {
    items: digests.map((digest, i) => item({
      kind: 'assistant_final', text: `body ${i}`, providerMessageDigest: digest,
    })),
    cursor: cursor({ sourceId: 'openai:parent' }),
    nowMs: 1_700_000_000_000,
  });
  assert.equal(parent.inserted, COUNT);
  assert.equal(parent.replayDeduped, 0);

  // The child replays all of them under fresh stable keys: every one must be
  // recognised, including the 100 that live in the second chunk.
  const child = commitConversationBatchV2(db, {
    items: digests.map((digest, i) => item({
      kind: 'assistant_final', text: `body ${i}`, providerMessageDigest: digest,
    })),
    cursor: cursor({ sourceId: 'openai:child' }),
    nowMs: 1_700_000_001_000,
  });
  assert.equal(child.replayDeduped, COUNT);
  assert.equal(child.inserted, 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n), COUNT);
});

test('items with no provider digest never take the replay path', (t) => {
  const db = freshDb(t);
  const result = commitConversationBatchV2(db, {
    items: [item({ text: 'a' }), item({ text: 'b' })],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });
  assert.equal(result.replayDeduped, 0);
  assert.equal(result.inserted, 2);
});

// ---------------------------------------------------------------------------
// (conversation-view turn-addressed history): the per-session turn index is
// maintained inside the one store writer. The oracle below is the test's OWN
// from-scratch derivation over the visible items; it shares no code with
// lib/conversation-turn-index.js.
// ---------------------------------------------------------------------------
const turnIndex = require('../lib/conversation-turn-index');

function deriveTurnIndex(db, sessionId) {
  const rows = db.prepare(`
    SELECT i.turn_id, i.kind, i.provenance, i.text, i.stable_key, i.created_at_ms, p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
     ORDER BY p.position_key
  `).all(sessionId);
  const byTurn = new Map();
  for (const row of rows) {
    if (!byTurn.has(row.turn_id)) byTurn.set(row.turn_id, []);
    byTurn.get(row.turn_id).push(row);
  }
  const out = [];
  for (const [turnId, list] of byTurn) {
    const prompt = list.find((r) => r.kind === 'user_prompt');
    // 'compaction' ONLY when the turn's prompt IS the compact command; a human turn that merely
    // contains automatic-compaction summaries stays 'human'.
    const compaction = list.some((r) => r.kind === 'user_prompt' && /^\/compact(\s|$)/.test(r.text.trim().toLowerCase()))
      || (!prompt && list.some((r) => r.provenance === 'local_command'
        && r.text.toLowerCase().includes('/compact')));
    const clear = list.some((r) => r.kind === 'user_prompt' && /^\/clear(\s|$)/.test(r.text.trim().toLowerCase()))
      || (!prompt && list.some((r) => r.provenance === 'local_command'
        && r.text.toLowerCase().includes('/clear')));
    out.push({
      turnId,
      kind: turnId === 'setup' ? 'setup' : (compaction ? 'compaction' : (clear ? 'clear' : 'human')),
      firstPositionKey: list[0].position_key,
      lastPositionKey: list[list.length - 1].position_key,
      promptStableKey: prompt ? prompt.stable_key : null,
      rowCount: list.length,
      byteCount: list.reduce((n, r) => n + r.text.length, 0),
      startedAtMs: Math.min(...list.map((r) => Number(r.created_at_ms))),
      endedAtMs: Math.max(...list.map((r) => Number(r.created_at_ms))),
    });
  }
  return out.sort((a, b) => (a.firstPositionKey < b.firstPositionKey ? -1 : a.firstPositionKey > b.firstPositionKey ? 1
    : (a.turnId < b.turnId ? -1 : 1)));
}

function storedTurnIndex(db, sessionId) {
  return turnIndex.selectTurnsAfter(db, sessionId, null, 100_000)
    .map(({ sessionId: _s, ...rest }) => rest);
}

function assertIndexMatchesDerivation(db, sessionId, label) {
  assert.deepEqual(storedTurnIndex(db, sessionId), deriveTurnIndex(db, sessionId), label);
}

let turnSeq = 0;
function turnItem(overrides = {}) {
  turnSeq += 1;
  return item({ sessionId: 'ti-1', positionKey: `p${String(turnSeq).padStart(6, '0')}`, ...overrides });
}
function commitTurnItems(db, items, extra = {}) {
  return commitConversationBatchV2(db, { items, cursor: cursor({ sourceId: 'ti:src' }), nowMs: 1_700_000_100_000, ...extra });
}

test('turn index: an insert batch builds one row per turn (setup, human, compaction kinds, prompt key, counts)', (t) => {
  const db = freshDb(t);
  const setup = turnItem({ turnId: 'setup', kind: 'context_note', provenance: 'harness_context', text: 'harness' });
  const p1 = turnItem({ turnId: 'A', kind: 'user_prompt', provenance: 'human', text: 'hello   there' });
  const a1 = turnItem({ turnId: 'A', text: 'answer one' });
  const p2 = turnItem({ turnId: 'B', kind: 'user_prompt', provenance: 'human', text: '  /Compact ' });
  const p3 = turnItem({ turnId: 'C', kind: 'context_note', provenance: 'local_command', text: '<command-name>/compact</command-name>' });
  const p4 = turnItem({ turnId: 'D', kind: 'user_prompt', provenance: 'human', text: 'plain' });
  const s4 = turnItem({ turnId: 'D', kind: 'assistant_context_summary', text: 'summary body' });
  const s5 = turnItem({ turnId: 'E', kind: 'assistant_context_summary', text: 'orphan summary' });
  commitTurnItems(db, [setup, p1, a1, p2, p3, p4, s4, s5]);
  const rows = storedTurnIndex(db, 'ti-1');
  assert.deepEqual(rows.map((r) => [r.turnId, r.kind, r.rowCount]),
    [['setup', 'setup', 1], ['A', 'human', 2], ['B', 'compaction', 1], ['C', 'compaction', 1],
      ['D', 'human', 2], ['E', 'human', 1]]); // D: human prompt + auto-compaction summary stays human
  assert.equal(rows[1].promptStableKey, p1.stableKey);
  assert.equal(rows[1].byteCount, 'hello   there'.length + 'answer one'.length);
  assert.equal(rows[0].promptStableKey, null);
  assertIndexMatchesDerivation(db, 'ti-1', 'insert batch');
  assert.equal(turnIndex.turnCount(db, 'ti-1'), 6);
  assert.equal(turnIndex.turnOrdinal(db, 'ti-1', 'B'), 2);
  assert.equal(turnIndex.turnOrdinal(db, 'ti-1', 'nope'), null);
  const outline = turnIndex.selectOutline(db, 'ti-1');
  assert.equal(outline[1].promptPreview, 'hello there');
  assert.equal(outline[4].ordinal, 4);
  assert.equal(outline[4].kind, 'human');
});

test('turn index: `/compact <args>` is a compaction turn; `/compacting` and mid-text mentions are not', (t) => {
  const db = freshDb(t);
  const prompts = ['/compact focus on the parser', '/compact\tfocus', '/compact\nfocus', '  /COMPACT  ', '/compacting now', 'please /compact', '/compactx'];
  commitTurnItems(db, prompts.map((text, n) => turnItem({ turnId: `K${n}`, kind: 'user_prompt', provenance: 'human', text })));
  assert.deepEqual(storedTurnIndex(db, 'ti-1').map((r) => r.kind),
    ['compaction', 'compaction', 'compaction', 'compaction', 'human', 'human', 'human']);
  assertIndexMatchesDerivation(db, 'ti-1', '/compact with arguments');
});

test('turn index: `/clear` (prompt text or a local_command note) is a clear turn; `/clearing` and mid-text mentions are not', (t) => {
  const db = freshDb(t);
  const prompts = ['/clear', '  /CLEAR  ', '/clear\nnow', '/clear later', '/clearing now', 'please /clear', '/clearx'];
  const items = prompts.map((text, n) => turnItem({ turnId: `K${n}`, kind: 'user_prompt', provenance: 'human', text }));
  items.push(turnItem({ turnId: 'N', kind: 'context_note', provenance: 'local_command', text: '<command-name>/clear</command-name>' }));
  items.push(turnItem({ turnId: 'P', kind: 'user_prompt', provenance: 'human', text: 'do the work' }));
  items.push(turnItem({ turnId: 'P', kind: 'context_note', provenance: 'local_command', text: '<command-name>/clear</command-name>' }));
  commitTurnItems(db, items);
  assert.deepEqual(storedTurnIndex(db, 'ti-1').map((r) => r.kind),
    ['clear', 'clear', 'clear', 'clear', 'human', 'human', 'human', 'clear', 'human']);
  assertIndexMatchesDerivation(db, 'ti-1', '/clear turns');
});

test('turn index: an append-only batch rebuilds only the touched turns; a re-own rebuilds the whole session', (t) => {
  const db = freshDb(t);
  const seedItems = [];
  for (let n = 0; n < 6; n += 1) seedItems.push(turnItem({ turnId: `S${n}`, kind: 'user_prompt', provenance: 'human', text: `seed ${n}` }));
  commitTurnItems(db, seedItems);
  const sqlLog = [];
  const spy = new Proxy(db, { get(target, prop) {
    if (prop === 'prepare') return (sql) => { sqlLog.push(String(sql)); return target.prepare(sql); };
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const rebuildStatements = () => sqlLog.filter((sql) => /INSERT INTO conversation_turn_index_v2/.test(sql));

  // append: one answer into an existing turn + one brand-new turn
  commitConversationBatchV2(spy, {
    items: [turnItem({ turnId: 'S2', text: 'late answer' }), turnItem({ turnId: 'S9', kind: 'user_prompt', provenance: 'human', text: 'new turn' })],
    cursor: cursor({ sourceId: 'ti:src' }), nowMs: 1_700_000_200_000,
  });
  assert.equal(rebuildStatements().length, 1);
  assert.match(rebuildStatements()[0], /i\.turn_id IN \(\?,\?\)/, 'scoped to the touched turn ids');
  assertIndexMatchesDerivation(db, 'ti-1', 'append-only scoped rebuild');
  assert.equal(storedTurnIndex(db, 'ti-1').find((r) => r.turnId === 'S2').rowCount, 2);

  // a re-own (existing row changes turn) is NOT insert-only: whole-session rebuild
  sqlLog.length = 0;
  commitConversationBatchV2(spy, {
    items: [{ ...seedItems[0], turnId: 'S3' }],
    cursor: cursor({ sourceId: 'ti:src' }), nowMs: 1_700_000_300_000,
  });
  assert.equal(rebuildStatements().length, 1);
  assert.doesNotMatch(rebuildStatements()[0], /i\.turn_id IN/, 'whole-session rebuild');
  assertIndexMatchesDerivation(db, 'ti-1', 're-own whole rebuild');
});

test('turn index: read helpers page by keyset in both directions and around a turn', (t) => {
  const db = freshDb(t);
  const items = [];
  for (let n = 0; n < 10; n += 1) {
    items.push(turnItem({ turnId: `T${n}`, kind: 'user_prompt', provenance: 'human', text: `prompt ${n} ${'x'.repeat(200)}` }));
  }
  commitTurnItems(db, items);
  const ids = (rows) => rows.map((r) => r.turnId);
  const newest = turnIndex.selectTurnsBefore(db, 'ti-1', null, 3);
  assert.deepEqual(ids(newest), ['T7', 'T8', 'T9']);
  const older = turnIndex.selectTurnsBefore(db, 'ti-1', { positionKey: newest[0].firstPositionKey, turnId: 'T7' }, 3);
  assert.deepEqual(ids(older), ['T4', 'T5', 'T6']);
  const oldest = turnIndex.selectTurnsAfter(db, 'ti-1', null, 2);
  assert.deepEqual(ids(oldest), ['T0', 'T1']);
  const newer = turnIndex.selectTurnsAfter(db, 'ti-1', { positionKey: oldest[1].firstPositionKey, turnId: 'T1' }, 2);
  assert.deepEqual(ids(newer), ['T2', 'T3']);
  assert.deepEqual(ids(turnIndex.selectTurnsAround(db, 'ti-1', { turnId: 'T5' }, 2)), ['T3', 'T4', 'T5', 'T6', 'T7']);
  assert.deepEqual(ids(turnIndex.selectTurnsAround(db, 'ti-1', { ordinal: 0 }, 2)), ['T0', 'T1', 'T2']);
  assert.deepEqual(turnIndex.selectTurnsAround(db, 'ti-1', { turnId: 'missing' }, 2), []);
  assert.equal(turnIndex.selectOutline(db, 'ti-1')[0].promptPreview.length, 120);
  assert.deepEqual(turnIndex.selectTurnsBefore(db, 'other', null, 3), []);
});

test('turn index: re-own (metadata path), correction, coalesce, replay-drop and delete each leave the index equal to a fresh derivation', (t) => {
  const db = freshDb(t);
  const p1 = turnItem({ turnId: 'A', kind: 'user_prompt', provenance: 'human', text: 'first' });
  const a1 = turnItem({ turnId: 'A', text: 'reply', providerMessageDigest: 'e'.repeat(64) });
  const p2 = turnItem({ turnId: 'B', kind: 'user_prompt', provenance: 'human', text: 'second' });
  commitTurnItems(db, [p1, a1, p2]);
  assertIndexMatchesDerivation(db, 'ti-1', 'seed');

  // re-own: the reply moves from turn A to turn B through updateItemMetadata
  commitTurnItems(db, [{ ...a1, turnId: 'B' }]);
  assertIndexMatchesDerivation(db, 'ti-1', 're-own');
  assert.equal(storedTurnIndex(db, 'ti-1').find((r) => r.turnId === 'B').rowCount, 2);

  // correction: text change moves byte_count
  commitTurnItems(db, [{ ...a1, turnId: 'B', text: 'a much longer corrected reply' }]);
  assertIndexMatchesDerivation(db, 'ti-1', 'correct');

  // replay-drop: a different key carrying the same provider digest is skipped; index unchanged
  const before = storedTurnIndex(db, 'ti-1');
  const dropped = commitTurnItems(db, [turnItem({ turnId: 'B', text: 'replayed', providerMessageDigest: 'e'.repeat(64) })]);
  assert.equal(dropped.replayDeduped, 1);
  assert.deepEqual(storedTurnIndex(db, 'ti-1'), before);
  assertIndexMatchesDerivation(db, 'ti-1', 'replay-drop');

  // coalesce: with the legacy-migration cursor present, an equivalent item under a new key is re-keyed onto the stored row
  db.prepare(`INSERT INTO conversation_ingest_cursor_v2
    (source_id,provider,source_fingerprint,byte_offset,source_size,parser_version,accepted_digest,updated_at_ms)
    VALUES ('migration:session_message_rows:v2','openai','fp',0,0,1,x'00',9999999999999)`).run();
  const stored = db.prepare('SELECT created_at_ms FROM conversation_text_items_v2 WHERE stable_key=?').get(p2.stableKey);
  commitTurnItems(db, [{ ...p2, stableKey: 'coalesce-twin', turnId: 'C', createdAtMs: Number(stored.created_at_ms) }]);
  assertIndexMatchesDerivation(db, 'ti-1', 'coalesce');
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM conversation_text_items_v2 WHERE text='second'").get().n), 1);

  // delete: removing the only prompt of a turn drops or reshapes its row
  commitTurnItems(db, [], { removals: [{ sessionId: 'ti-1', stableKey: p1.stableKey }] });
  assertIndexMatchesDerivation(db, 'ti-1', 'delete');
  assert.ok(!storedTurnIndex(db, 'ti-1').some((r) => r.turnId === 'A'), 'turn A left with no visible row is gone');
});

test('turn index: a noop batch and a batch for another session do not touch this session\'s rows', (t) => {
  const db = freshDb(t);
  commitTurnItems(db, [turnItem({ turnId: 'A', kind: 'user_prompt', provenance: 'human', text: 'x' })]);
  const stamp = db.prepare('SELECT updated_at_ms FROM conversation_turn_index_v2 WHERE session_id=?').get('ti-1').updated_at_ms;
  commitConversationBatchV2(db, {
    items: [item({ sessionId: 'ti-2', turnId: 'Z', kind: 'user_prompt', provenance: 'human', text: 'other', positionKey: 'q1' })],
    cursor: cursor({ sourceId: 'ti:other' }),
    nowMs: 1_800_000_000_000,
  });
  assert.equal(db.prepare('SELECT updated_at_ms FROM conversation_turn_index_v2 WHERE session_id=?').get('ti-1').updated_at_ms, stamp);
  assert.equal(turnIndex.turnCount(db, 'ti-2'), 1);
});

test('turn index: ensureTurnIndex lazily rebuilds a session that has items but no index rows', (t) => {
  const db = freshDb(t);
  commitTurnItems(db, [
    turnItem({ turnId: 'A', kind: 'user_prompt', provenance: 'human', text: 'x' }),
    turnItem({ turnId: 'B', kind: 'user_prompt', provenance: 'human', text: 'y' }),
  ]);
  db.exec('DELETE FROM conversation_turn_index_v2');
  assert.equal(turnIndex.turnCount(db, 'ti-1'), 0);
  assert.deepEqual(turnIndex.ensureTurnIndex(db, 'ti-1'), { rebuilt: true, turns: 2 });
  assert.deepEqual(turnIndex.ensureTurnIndex(db, 'ti-1'), { rebuilt: false, turns: 0 });
  assert.deepEqual(turnIndex.ensureTurnIndex(db, 'empty-session'), { rebuilt: false, turns: 0 });
  assertIndexMatchesDerivation(db, 'ti-1', 'lazy rebuild');
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

test('META: 200 seeded random writer operations keep the turn index equal to a fresh derivation, with a concurrent reader walking selectTurnsBefore between operations', (t) => {
  const db = freshDb(t);
  db.pragma('journal_mode = WAL');
  const reader = new Database(db.name, { readonly: true });
  t.after(() => { try { reader.close(); } catch { /* already closed */ } });
  db.prepare(`INSERT INTO conversation_ingest_cursor_v2
    (source_id,provider,source_fingerprint,byte_offset,source_size,parser_version,accepted_digest,updated_at_ms)
    VALUES ('migration:session_message_rows:v2','openai','fp',0,0,1,x'00',99999999999999)`).run();

  const rnd = mulberry32(0x5eed1234);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const sessions = ['meta-a', 'meta-b'];
  const turnNames = ['setup', 'T0', 'T1', 'T2', 'T3', 'T4', 'T5'];
  const live = []; // {stableKey, sessionId, turnId, kind, provenance, text, positionKey, createdAtMs, providerMessageDigest}
  const usedPositions = new Set();
  const opCounts = {};
  let clock = 1_700_000_000_000;
  let keySeq = 0;

  const freshPosition = () => {
    let p;
    do { p = `m${String(Math.floor(rnd() * 900_000) + 1).padStart(7, '0')}`; } while (usedPositions.has(p));
    usedPositions.add(p);
    return p;
  };
  const newItem = () => {
    keySeq += 1; clock += 1;
    const roll = rnd();
    let kind = 'assistant_final'; let provenance = ''; let text = `t${keySeq} ${'w'.repeat(Math.floor(rnd() * 40) + 1)}`;
    if (roll < 0.3) { kind = 'user_prompt'; provenance = 'human'; }
    else if (roll < 0.35) { kind = 'user_prompt'; provenance = 'human'; text = '/compact'; }
    else if (roll < 0.4) { kind = 'context_note'; provenance = 'local_command'; text = '<command-name>/compact</command-name>'; }
    else if (roll < 0.45) kind = 'assistant_context_summary';
    else if (roll < 0.5) { kind = 'reasoning_hidden'; text = ''; }
    return {
      stableKey: `meta-${keySeq}`, sessionId: pick(sessions), turnId: pick(turnNames), kind, provenance, text,
      provider: 'openai', model: null, createdAtMs: clock, positionKey: freshPosition(),
      providerMessageDigest: rnd() < 0.3 ? String(keySeq).padStart(64, 'a') : '',
    };
  };
  const commit = (items, removals = []) => commitConversationBatchV2(db, {
    items, removals, cursor: cursor({ sourceId: 'meta:src' }), nowMs: clock,
  });
  const admitted = (entry) => { live.push(entry); };

  const operations = {
    insert() {
      const items = Array.from({ length: 1 + Math.floor(rnd() * 4) }, newItem);
      const info = commit(items);
      // digest-carrying items may be dropped as replays: only track what actually landed
      for (const it of items) {
        const row = db.prepare('SELECT 1 FROM conversation_text_items_v2 WHERE stable_key=?').get(it.stableKey);
        if (row) admitted(it); else usedPositions.delete(it.positionKey);
      }
      return info;
    },
    reown() {
      if (!live.length) return null;
      const target = pick(live);
      target.turnId = pick(turnNames);
      return commit([target]);
    },
    correct() {
      const candidates = live.filter((e) => e.kind !== 'reasoning_hidden');
      if (!candidates.length) return null;
      const target = pick(candidates);
      target.text = `${target.text} +${keySeq += 1}`;
      return commit([target]);
    },
    move() {
      if (!live.length) return null;
      const target = pick(live);
      target.positionKey = freshPosition();
      return commit([target]);
    },
    delete() {
      if (!live.length) return null;
      const at = Math.floor(rnd() * live.length);
      const [target] = live.splice(at, 1);
      return commit([], [{ sessionId: target.sessionId, stableKey: target.stableKey }]);
    },
    coalesce() {
      if (!live.length) return null;
      const target = pick(live);
      keySeq += 1;
      return commit([{ ...target, stableKey: `twin-${keySeq}`, turnId: pick(turnNames) }]);
    },
    replayDrop() {
      const withDigest = live.filter((e) => e.providerMessageDigest);
      if (!withDigest.length) return null;
      const target = pick(withDigest);
      const twin = newItem();
      twin.sessionId = target.sessionId;
      twin.providerMessageDigest = target.providerMessageDigest;
      usedPositions.delete(twin.positionKey);
      twin.positionKey = freshPosition();
      const info = commit([twin]);
      assert.equal(info.replayDeduped, 1);
      usedPositions.delete(twin.positionKey);
      return info;
    },
  };
  const names = Object.keys(operations);

  const assertInvariant = (label) => {
    for (const sessionId of sessions) {
      assertIndexMatchesDerivation(db, sessionId, `${label} ${sessionId}`);
      // the concurrent read-only connection walks the whole history newest -> oldest
      const expected = deriveTurnIndex(db, sessionId);
      const walked = [];
      let edge = null;
      for (let guard = 0; guard < 100; guard += 1) {
        const page = turnIndex.selectTurnsBefore(reader, sessionId, edge, 3);
        if (!page.length) break;
        walked.unshift(...page);
        edge = { positionKey: page[0].firstPositionKey, turnId: page[0].turnId };
      }
      assert.deepEqual(walked.map((r) => r.turnId), expected.map((r) => r.turnId), `${label} ${sessionId} walk`);
      assert.equal(turnIndex.turnCount(reader, sessionId), expected.length, `${label} ${sessionId} count`);
      expected.forEach((row, ordinal) => {
        assert.equal(turnIndex.turnOrdinal(reader, sessionId, row.turnId), ordinal, `${label} ${sessionId} ordinal`);
      });
    }
  };

  for (let step = 0; step < 200; step += 1) {
    const name = step < 20 ? 'insert' : pick(names);
    const result = operations[name]();
    if (result !== null) opCounts[name] = (opCounts[name] || 0) + 1;
    assertInvariant(`step ${step} ${name}`);
  }
  for (const name of names) assert.ok((opCounts[name] || 0) > 0, `the seeded run exercised ${name}`);
});

// The walk below reads SOURCE TEXT, so a writer that spells its table through a module constant would be
// invisible to it. Normalise the identifier constants the custody module builds its SQL from (no other
// lib/ file writes this way), so "every writer is on the list" stays a real claim about writers rather
// than a claim about a spelling.
const SCHEMA_TABLE_CONSTANTS = [
  [/\$\{ITEMS_TABLE\}/g, 'conversation_text_items_v2'],
  [/\$\{PLACEMENT_TABLE\}/g, 'conversation_item_placement_v2'],
];
const ITEM_TABLE_WRITE = /(DELETE FROM|UPDATE|INSERT (?:OR \w+ )?INTO)\s+conversation_(?:text_items|item_placement)_v2\b/;
function sourceWithSchemaTables(source) {
  return SCHEMA_TABLE_CONSTANTS.reduce((text, [pattern, literal]) => text.replace(pattern, literal), source);
}

test('turn index: every writer of the conversation item tables rebuilds (or, for a whole-session delete, clears) the index', () => {
  const root = path.join(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  for (const rel of [
    'lib/conversation-store-v2.js', // (commit, re-own, coalesce, replay-drop, removals)
    'lib/prompt-purge-v2.js', // Purge
    'lib/migrations/v25-conversation-provenance.js', // rederiveTurnOwnership / backfillSetupTurnOwners
  ]) {
    const calls = rel === 'lib/conversation-store-v2.js' ? /refreshTurnIndexAfterBatch\(/ : /rebuildTurnIndexForSessions\(/;
    assert.match(read(rel), calls, `${rel} must rebuild the turn index`);
  }
  assert.match(read('lib/delete-ctm-session-saga.js'), /conversation_turn_index_v2/, 'session delete clears the index');
  // every other lib/ file that names the item/placement tables in a write is on the list above (or is a one-shot migration);
  // v25 writes through a templated table name, so it is pinned by the explicit list above instead
  const writers = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith('.js')
        && ITEM_TABLE_WRITE.test(sourceWithSchemaTables(read(rel)))) writers.push(rel);
    }
  };
  walk('lib');
  assert.deepEqual(writers.sort(), [
    // METADATA-ONLY writer: the authority_json UPDATE, reached solely through the exported
    // apply helper (its narrow pins are the next test — it is NOT asked to rebuild the turn index).
    'lib/conversation-origin-custody.js',
    'lib/conversation-store-v2.js',
    'lib/migrations/v27-purge-activity-summary.js', // pre-v31 one-shot: v31's backfill runs after it
    'lib/prompt-purge-v2.js',
  ]);
});

// The custody module is a METADATA-ONLY writer of the item table, classified here
// by NAME instead of by widening the content-writer rules above (a content writer must rebuild the turn
// index; a metadata-only UPDATE has no turn ownership to rebuild). The pin is deliberately narrow: the
// real exported apply helper is the only door, the module owns exactly one raw statement, that statement
// writes the two METADATA columns alone — the authority document and its retained peer receipt — and the
// store calls it inside its own transaction BEFORE the outbox loop and the per-origin clock stamp that
// publish the change.
test('custody writer: the metadata-only item writer is pinned to the authority column and runs before outbox/clock', () => {
  const root = path.join(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const custody = read('lib/conversation-origin-custody.js');
  const store = read('lib/conversation-store-v2.js');

  assert.match(custody, /module\.exports = \{[\s\S]*?\n  applyConversationOriginCustody,/,
    'the module must export the apply helper');
  assert.match(store, /require\('\.\/conversation-origin-custody'\)/,
    'the store must reach the metadata write through that module');
  assert.doesNotMatch(store, /SET authority_json/,
    'the store must never write the authority column itself: the exported helper is the only door');
  const rawWrites = custody.match(/\b(DELETE FROM|UPDATE|INSERT (?:OR \w+ )?INTO)\s+(\$\{[A-Z_]+\}|conversation_[a-z_0-9]+)/g) || [];
  assert.deepEqual(rawWrites, ['UPDATE ${ITEMS_TABLE}'], 'the metadata writer owns exactly one raw statement');
  assert.deepEqual(custody.match(/\bSET\b[^\n]*/g), ['SET ${AUTHORITY_COLUMN} = ?, ${PEER_COLUMN} = ?'],
    'that statement writes the two metadata columns only (proof + retained peer receipt) — no content column is ever set here');
  const call = store.indexOf('applyConversationOriginCustody(db,');
  assert.ok(call > 0, 'the store must call the exported custody helper');
  assert.ok(call < store.indexOf('insertOutbox.run('), 'custody must be applied before the outbox loop');
  assert.ok(call < store.indexOf('stampConversationBatchClock(db,'), 'custody must be applied before the clock stamp');
});

// --- Conversation change feed ----
// Pure feed/deletes tests over the same temp-db fixture style as the rest of
// this file: one better-sqlite3 handle per test, closed in t.after.

const { migrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');
const {
  readConversationChanges,
  readConversationItemsSnapshot,
  ackConversationChanges,
  FEED_MAX_DELETES,
} = require('../lib/conversation-change-feed');
const { recordProjectionDeletes } = require('../lib/conversation-projection-deletes');

function feedDb(t) {
  const db = freshDb(t);
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  return db;
}

const ITEM_KEYS = ['createdAtMs', 'kind', 'model', 'positionKey', 'provenance', 'provider', 'sessionId', 'stableKey', 'text', 'turnId'];

test('feed: one event per projectable row, ten-key items, cursor drains to max_event_id', (t) => {
  const db = feedDb(t);
  commitConversationBatchV2(db, {
    items: [
      item({ stableKey: 'k-user', kind: 'user_prompt', provenance: 'human', positionKey: '000001' }),
      item({ stableKey: 'k-final', kind: 'assistant_final', positionKey: '000002' }),
      item({ stableKey: 'k-summary', kind: 'assistant_progress_summary', positionKey: '000003' }),
      // non-projectable and inserted LAST so its outbox row holds max_event_id —
      // the drained cursor must jump over it, not stop at the last event.
      item({ stableKey: 'k-reasoning', kind: 'assistant_reasoning', positionKey: '000004' }),
    ],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });

  const page = readConversationChanges(db, { afterEventId: 0 });
  // assistant_reasoning is stored + outboxed but not projectable — filtered out of events.
  assert.equal(page.ok, true);
  assert.equal(page.events.length, 3);
  assert.equal(page.deletes.length, 0);
  assert.equal(page.more_deletes, false);
  for (const event of page.events) {
    assert.equal(event.change_kind, 'new');
    assert.deepEqual(Object.keys(event.item).sort(), ITEM_KEYS);
  }
  // The non-projectable outbox row sits above the last returned event, so the
  // drain must jump the cursor to max_event_id or paging would loop forever.
  assert.equal(page.next_event_id, page.max_event_id);
  assert.ok(page.next_event_id > page.events[page.events.length - 1].event_id);
  assert.equal(page.has_more, false);
  assert.match(page.epoch, /^[0-9a-f]{32}$/);

  // A second read from the drained cursor sees nothing.
  const next = readConversationChanges(db, { afterEventId: page.next_event_id });
  assert.equal(next.events.length, 0);
  assert.equal(next.has_more, false);
});

test('feed: byte_limit isolates a 600 KiB row and paging returns every row exactly once', (t) => {
  const db = feedDb(t);
  const big = 'x'.repeat(600 * 1024);
  const rows = [item({ stableKey: 'k-big', kind: 'assistant_final', text: big, positionKey: '000001' })];
  for (let i = 1; i <= 50; i++) {
    rows.push(item({
      stableKey: `k-small-${String(i).padStart(2, '0')}`,
      kind: 'assistant_final',
      text: `small body ${i}`,
      positionKey: String(i + 1).padStart(6, '0'),
    }));
  }
  commitConversationBatchV2(db, { items: rows, cursor: cursor(), nowMs: 1_700_000_000_000 });

  const first = readConversationChanges(db, { afterEventId: 0, limit: 200, byteLimit: 524288 });
  assert.equal(first.events.length, 1, 'the oversized row is alone in its page');
  assert.equal(first.events[0].stable_key, 'k-big');
  assert.ok(JSON.stringify(first).length < 1048576, 'page stays under the 1 MiB result cap');
  assert.equal(first.has_more, true);

  const seen = new Map();
  for (const event of first.events) seen.set(event.stable_key, (seen.get(event.stable_key) || 0) + 1);
  let afterEventId = first.next_event_id;
  for (let guard = 0; guard < 100; guard++) {
    const page = readConversationChanges(db, { afterEventId, limit: 10, byteLimit: 524288 });
    for (const event of page.events) seen.set(event.stable_key, (seen.get(event.stable_key) || 0) + 1);
    afterEventId = page.next_event_id;
    if (!page.has_more) break;
  }
  assert.equal(seen.size, 51);
  for (const [key, count] of seen) assert.equal(count, 1, `${key} returned exactly once`);
  assert.equal(afterEventId, first.max_event_id);
});

test('feed: a turn_id-only change enqueues one corrected event; a no-op ingest enqueues nothing', (t) => {
  const db = feedDb(t);
  const base = {
    stableKey: 'k-meta', kind: 'user_prompt', provenance: 'human',
    text: 'unchanged body', positionKey: '000001', createdAtMs: 1_700_000_000_000,
  };
  commitConversationBatchV2(db, { items: [item(base)], cursor: cursor(), nowMs: 1_700_000_000_000 });
  const drained = readConversationChanges(db, { afterEventId: 0 });
  assert.equal(drained.has_more, false);
  const afterFirst = drained.next_event_id;

  // Same text, same kind — only turn_id changes: updateItemMetadata's IS NOT
  // WHERE reports changes>0 and the metadata-only path enqueues 'corrected'.
  commitConversationBatchV2(db, {
    items: [item({ ...base, turnId: 'turn-2' })],
    cursor: cursor(),
    nowMs: 1_700_000_100_000,
  });
  const corrected = readConversationChanges(db, { afterEventId: afterFirst });
  assert.equal(corrected.events.length, 1);
  assert.equal(corrected.events[0].change_kind, 'corrected');
  assert.equal(corrected.events[0].item.turnId, 'turn-2');
  assert.equal(corrected.has_more, false);

  // Identical re-ingest: no event at all.
  commitConversationBatchV2(db, {
    items: [item({ ...base, turnId: 'turn-2' })],
    cursor: cursor(),
    nowMs: 1_700_000_200_000,
  });
  const noop = readConversationChanges(db, { afterEventId: corrected.next_event_id });
  assert.equal(noop.events.length, 0);
  assert.equal(noop.has_more, false);
});

test('feed: ack publishes everything, then prunes all but the MAX(event_id) row', (t) => {
  const db = feedDb(t);
  commitConversationBatchV2(db, {
    items: [
      item({ stableKey: 'k-a', kind: 'user_prompt', provenance: 'human', positionKey: '000001' }),
      item({ stableKey: 'k-b', kind: 'assistant_final', positionKey: '000002' }),
      item({ stableKey: 'k-c', kind: 'assistant_final', positionKey: '000003' }),
    ],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });
  const drained = readConversationChanges(db, { afterEventId: 0 });
  const outboxRows = db.prepare('SELECT COUNT(*) c FROM conversation_projection_outbox_v2').get().c;
  assert.ok(outboxRows >= 3);

  const t0 = 1_700_000_300_000;
  const first = ackConversationChanges(db, {
    eventId: drained.max_event_id, deleteId: drained.max_delete_id, nowMs: t0,
  });
  assert.equal(first.ok, true);
  assert.equal(first.published_events, outboxRows);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM conversation_projection_outbox_v2 WHERE published_at_ms IS NULL').get().c, 0);

  const t1 = t0 + 8 * 24 * 3600 * 1000; // 8 days later, past the 7-day retention
  const second = ackConversationChanges(db, {
    eventId: drained.max_event_id, deleteId: drained.max_delete_id, nowMs: t1,
  });
  assert.equal(second.published_events, 0);
  assert.equal(second.pruned_events, outboxRows - 1);
  const survivors = db.prepare('SELECT event_id FROM conversation_projection_outbox_v2').all();
  assert.equal(survivors.length, 1);
  assert.equal(Number(survivors[0].event_id), drained.max_event_id);

  // The epoch row survives the prune untouched — it is not in outbox scope at all.
  assert.match(readConversationChanges(db, { afterEventId: 0 }).epoch, /^[0-9a-f]{32}$/);
});

test('feed: more_deletes=true pages the delete backlog alone and carries no events', (t) => {
  const db = feedDb(t);
  commitConversationBatchV2(db, {
    items: [item({ stableKey: 'k-x', kind: 'user_prompt', provenance: 'human', positionKey: '000001' })],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });
  const insert = db.prepare(
    'INSERT INTO conversation_projection_deletes_v2(session_id, stable_key, deleted_at_ms) VALUES (?, ?, ?)',
  );
  // One transaction, not 5,001 autocommits: each autocommit is an fsync, which is far too slow to do
  // per row.
  db.transaction(() => { for (let i = 0; i <= FEED_MAX_DELETES; i++) insert.run('s-1', `k-${i}`, 1); })();
  const page = readConversationChanges(db, { afterEventId: 0, afterDeleteId: 0 });
  assert.equal(page.more_deletes, true);
  assert.equal(page.deletes.length, FEED_MAX_DELETES);
  assert.equal(page.events.length, 0, 'no events may be applied ahead of an older delete');
  assert.equal(page.has_more, true);
  const followUp = readConversationChanges(db, { afterEventId: 0, afterDeleteId: page.next_delete_id });
  assert.equal(followUp.more_deletes, false);
  assert.equal(followUp.deletes.length, 1);
  assert.equal(followUp.events.length, 1, 'events flow again once the delete backlog drains');
});

test('feed snapshot: items carry stableKey/sessionId (regression: aliased columns) and page by after_key', (t) => {
  const db = feedDb(t);
  commitConversationBatchV2(db, {
    items: [
      item({ stableKey: 'k-a', kind: 'user_prompt', provenance: 'human', positionKey: '000001' }),
      item({ stableKey: 'k-b', kind: 'assistant_final', positionKey: '000002' }),
    ],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });
  // Hide one placement: snapshots expose only visible rows.
  db.prepare("UPDATE conversation_item_placement_v2 SET visible = 0 WHERE stable_key = 'k-b'").run();

  const page = readConversationItemsSnapshot(db, { afterKey: '' });
  assert.equal(page.ok, true);
  assert.equal(page.items.length, 1);
  // Generation-1 defect: the snapshot SQL aliases t.stable_key AS stableKey, and the
  // mapper read row.stable_key — both keys must be present and consistent.
  assert.equal(page.items[0].stableKey, 'k-a');
  assert.equal(page.items[0].sessionId, SESSION);
  assert.deepEqual(Object.keys(page.items[0]).sort(), ITEM_KEYS);
  assert.equal(page.next_after_key, 'k-a');
  assert.equal(page.has_more, false);
  assert.match(page.epoch, /^[0-9a-f]{32}$/);
});

test('recordProjectionDeletes: null = whole session, array = one row per key, empty array = nothing', (t) => {
  const db = feedDb(t);
  assert.equal(recordProjectionDeletes(db, { sessionId: 's-1', nowMs: 5 }), 1);
  assert.equal(recordProjectionDeletes(db, { sessionId: 's-1', stableKeys: ['a', 'b'], nowMs: 5 }), 2);
  assert.equal(recordProjectionDeletes(db, { sessionId: 's-1', stableKeys: [], nowMs: 5 }), 0);
  const rows = db.prepare('SELECT session_id, stable_key, deleted_at_ms FROM conversation_projection_deletes_v2 ORDER BY delete_id').all();
  assert.deepEqual(rows.map((row) => row.stable_key), [null, 'a', 'b']);
  assert.equal(rows.every((row) => row.session_id === 's-1' && row.deleted_at_ms === 5), true);
});

/* ------------------------------------------------------------------------------------------------
 * Folded from tests/conversation-held-vector.test.js:
 * the conversation store's SHIPPABLE high-water (`heldVector`) beside its seen-through one —
 * the same store (`ensureConversationStoreV2`) and the same writer (`commitConversationBatchV2`)
 * this file already drives; rationale in lib/conversation-store-v2.js.
 * ---------------------------------------------------------------------------------------------- */
//
// The conversation store's SHIPPABLE high-water beside its seen-through one.
//
// The conversation clock has the same hazard fixed for the brain: ONE clock row
// per `stable_key`, RE-STAMPED in place on every re-write (`ON CONFLICT(stable_key) DO UPDATE SET
// origin_instance_id=…, origin_seq=…`). A re-stamp — a newer local write, or a peer change this
// node applied — moves that row off the (origin, origin_seq) it first carried, leaving that seq
// carried by NO row: a HOLE in the origin's stream. `conversation_vv` keeps counting past it, so at
// a TOP hole the seen-through vector sits above anything a peer walk can be served and the
// coordinator switch's drain check waits `draining` forever.
//
// `readConversationVector(db, { includeHeldVector: true })` ADDS `heldVector` — per origin
// MAX(conversation_item_clock.origin_seq) — over the SAME origin selection `vector` answered. The
// flag is OPT-IN: this read is on the feed's hot path and the aggregate walks the whole clock index,
// so a caller that does not ask keeps the byte-identical legacy object, key for key.
//
// Written RED first: before the fix, `readConversationVector(db, { includeHeldVector: true })
// .heldVector` is `undefined`.
//
// TIER — unit. Nothing here binds a port, spawns a process or opens a FILE-backed store: the store
// under test is `new Database(':memory:')` built by the store's own `ensureConversationStoreV2`, and
// no `db.js` / server / `api-*` module is required, so tools/classify-test-tier.js tags this file
// `unit` (`requires-sqlite-module` alone is not an integration signal). The route half — the
// facts route publishing `shippable.conversation` — is covered in
// tests-integration/coordinator-switch-api.test.js, where the router fixtures live.

const SqliteDatabase = require('better-sqlite3');

const conversationStore = require('../lib/conversation-store-v2');
const conversationSync = require('../lib/conversation-sync');

const OWN = 'conv-own-1234';
const PEER = 'conv-peer-5678';
const HELD_SESSION = 'sess-7o';
const T0 = 1_700_000_000_000;
// The legacy answer, key for key: what every caller that does not ask for the observation gets.
const LEGACY_KEYS = ['instanceId', 'seedDone', 'vector'];

/** A REAL conversation store on its own in-memory handle, with OWN as its identity row. */
function freshStore(instanceId = OWN) {
  const db = new SqliteDatabase(':memory:');
  db.exec(`
    CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  `);
  db.prepare('INSERT INTO instance_identity(instance_id, created_at, host_fingerprint, source) VALUES (?,?,?,?)')
    .run(instanceId, new Date(T0).toISOString(), 'fp', 'test');
  conversationStore.ensureConversationStoreV2(db);
  return db;
}

/** The opt-in read — the shape the coordinator switch's facts call asks for. */
const readHeld = (db, options) => conversationSync.readConversationVector(db, { ...(options || {}), includeHeldVector: true });

function clockRow(db, stableKey) {
  return db.prepare(
    'SELECT origin_instance_id, origin_seq FROM conversation_item_clock WHERE stable_key = ?',
  ).get(stableKey);
}

/** The store's replication seam: the SENDER's (origin, seq) is kept for the named keys. */
function restampFromPeer(db, itemToRestamp, originSeq, nowMs) {
  return conversationStore.commitConversationBatchV2(db, {
    items: [{ ...itemToRestamp, text: `peer-renamed ${originSeq}` }],
    cursor: cursor(),
    replication: { origin: PEER, originSeqByKey: { [itemToRestamp.stableKey]: originSeq } },
    nowMs,
  });
}

test('own seq 5 re-stamped by a peer leaves vector[own]=5 above heldVector[own]=4', () => {
  const db = freshStore();
  try {
    // Five local writes: the store's writer allocates own-origin seqs 1..5 and raises conversation_vv.
    const items = [1, 2, 3, 4, 5].map(() => item());
    const written = conversationStore.commitConversationBatchV2(db, { items, cursor: cursor(), nowMs: T0 });
    assert.equal(written.inserted, 5, JSON.stringify(written));
    const ownSeqs = db.prepare(
      'SELECT stable_key, origin_seq FROM conversation_item_clock WHERE origin_instance_id = ? ORDER BY origin_seq ASC',
    ).all(OWN);
    assert.deepEqual(ownSeqs.map((row) => Number(row.origin_seq)), [1, 2, 3, 4, 5],
      `five clock rows under this origin: saw ${JSON.stringify(ownSeqs)}`);
    const before = readHeld(db);
    assert.equal(before.vector[OWN], 5, 'five writes seen from this origin');
    assert.equal(before.heldVector[OWN], 5, 'with no hole yet, held equals seen');

    // A PEER change to the very key that carries own seq 5: the replication seam keeps the SENDER's
    // origin/seq, so the one clock row for that key moves onto (PEER, 9) — own seq 5 is now carried
    // by no row at all. That is the top hole.
    restampFromPeer(db, items[4], 9, T0 + 1_000);
    const moved = clockRow(db, items[4].stableKey);
    assert.equal(moved.origin_instance_id, PEER, 'the row now carries the peer origin');
    assert.equal(Number(moved.origin_seq), 9, 'at the seq the peer sent');
    assert.equal(Number(db.prepare('SELECT max_seq FROM conversation_vv WHERE origin_instance_id = ?').get(OWN).max_seq), 5,
      'conversation_vv is NOT lowered by the re-stamp — this is the seq a receiver can never reach');

    const read = readHeld(db);
    assert.equal(read.vector[OWN], 5, 'conversation_vv keeps counting');
    assert.equal(read.heldVector[OWN], 4, 'no row still carries own seq 5, so 4 is what this node can ship');
    assert.ok(read.heldVector[OWN] <= read.vector[OWN], 'the shippable high-water never exceeds the seen-through one');
    assert.equal(read.heldVector[PEER], 9, 'the peer origin is held through its own seq');
    assert.equal(read.vector[PEER], 9, 'and seen through the same seq');
    // The four other keys keep their own-origin seqs 1..4, which is what makes 4 the maximum.
    assert.deepEqual(read.heldVector, { [OWN]: 4, [PEER]: 9 });
  } finally {
    db.close();
  }
});

test('heldVector is OPT-IN — the plain call keeps the legacy key set exactly', () => {
  const db = freshStore();
  try {
    conversationStore.commitConversationBatchV2(db, { items: [item()], cursor: cursor(), nowMs: T0 });

    const plain = conversationSync.readConversationVector(db);
    assert.deepEqual(Object.keys(plain).sort(), LEGACY_KEYS,
      'a caller that does not ask for the observation gets the byte-identical legacy object');
    assert.equal(Object.prototype.hasOwnProperty.call(plain, 'heldVector'), false);
    assert.equal(plain.heldVector, undefined, 'no heldVector key at all — not undefined-valued, absent');
    assert.deepEqual(plain.vector, { [OWN]: 1 });

    // Asking for it is the only difference: `vector` itself is untouched by the extra read.
    const asked = readHeld(db);
    assert.deepEqual(Object.keys(asked).sort(), [...LEGACY_KEYS, 'heldVector'].sort());
    assert.deepEqual(asked.heldVector, { [OWN]: 1 });
    assert.deepEqual(asked.vector, plain.vector);
    assert.equal(asked.instanceId, plain.instanceId);
    assert.equal(asked.seedDone, plain.seedDone);

    // An explicit `false` is not an observation either — it is the legacy answer verbatim.
    const declined = conversationSync.readConversationVector(db, { includeHeldVector: false });
    assert.deepEqual(Object.keys(declined).sort(), LEGACY_KEYS);
    assert.deepEqual(declined, plain);
  } finally {
    db.close();
  }
});

test('a selector narrows heldVector the same way it narrows vector', () => {
  const db = freshStore();
  try {
    const items = [item(), item()];
    conversationStore.commitConversationBatchV2(db, { items, cursor: cursor(), nowMs: T0 });
    restampFromPeer(db, items[1], 7, T0 + 1_000);

    const read = readHeld(db);
    assert.deepEqual(read.vector, { [OWN]: 2, [PEER]: 7 });
    assert.deepEqual(read.heldVector, { [OWN]: 1, [PEER]: 7 });

    assert.deepEqual(readHeld(db, { originInstanceId: OWN }).heldVector, { [OWN]: 1 });
    assert.deepEqual(readHeld(db, { originInstanceId: PEER }).heldVector, { [PEER]: 7 });
    assert.deepEqual(readHeld(db, { scope: 'local-origin' }).heldVector, { [OWN]: 1 });
    // An absent origin is a valid selection with nothing in it — {} either way, never a refusal.
    assert.deepEqual(readHeld(db, { originInstanceId: 'conv-absent' }).heldVector, {});
    assert.deepEqual(readHeld(db, { originInstanceId: 'conv-absent' }).vector, {});
    // The selector keys are still the only selector keys: the new one rode along unnoticed.
    assert.deepEqual(conversationSync.parseOriginSelector({ includeHeldVector: true }), null);
  } finally {
    db.close();
  }
});

test('an unaddressable origin is never part of what this node can ship', () => {
  const db = freshStore();
  try {
    conversationStore.commitConversationBatchV2(db, { items: [item()], cursor: cursor(), nowMs: T0 });
    db.prepare(`INSERT INTO conversation_item_clock
        (stable_key, session_id, origin_instance_id, origin_seq, updated_at_ms, deleted)
      VALUES ('legacy-key', ?, '', 41, ?, 0)`).run(HELD_SESSION, T0);
    const read = readHeld(db);
    assert.equal(Object.prototype.hasOwnProperty.call(read.heldVector, ''), false,
      "the feed never ships origin '', so it is not shippable coverage");
    assert.deepEqual(read.heldVector, { [OWN]: 1 });
  } finally {
    db.close();
  }
});

// Memda's
// AI-paste shingle index reads assistant finals newest-first, and with only the session_id-led
// keys the store used to carry, that plans as `SCAN conversation_text_items_v2` plus
// `USE TEMP B-TREE FOR ORDER BY` over every row of every kind — a full scan on a large store,
// costly on Memda's only event-loop thread. Pin the plan to the partial
// index so DDL drift fails here instead of on the pack's request path.
//
// The index is a v97 boot-ensures migration (lib/migrations/v97-assistant-final-time-index.js),
// not store DDL: lib/conversation-store-v2.js is a ratcheted lazy store sitting at its
// ddl-outside-runner ceiling, so the migration is the sanctioned home for the statement.
// `freshStore()` builds the store on its own handle, exactly as `_createTablesInner` does; the
// boot catalog then runs the same ensure on that handle, so applying it here models the
// production composition.
test('the assistant-finals window and delta reads seek the partial time index', () => {
  const db = freshStore();
  try {
    const { ensureAssistantFinalTimeIndex } = require('../lib/migrations/v97-assistant-final-time-index');
    ensureAssistantFinalTimeIndex({ getDb: () => db });
    const planFor = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all('1700000000000', 200)
      .map((row) => String(row.detail)).join(' | ');

    // The window build (getAgentTextIndex asks with sinceMs=0; the pack asks a 30d window).
    const windowPlan = planFor(
      `SELECT text FROM conversation_text_items_v2
        WHERE kind = 'assistant_final' AND created_at_ms >= ?
        ORDER BY created_at_ms DESC LIMIT ?`);
    // The delta form.
    const deltaPlan = planFor(
      `SELECT text FROM conversation_text_items_v2
        WHERE kind = 'assistant_final' AND created_at_ms > ?
        ORDER BY created_at_ms DESC LIMIT ?`);

    for (const [label, plan] of [['window', windowPlan], ['delta', deltaPlan]]) {
      assert.match(plan, /conversation_text_items_v2_assistant_final_time/,
        `${label}: must seek the partial assistant-finals index: ${plan}`);
      assert.ok(!/SCAN conversation_text_items_v2/.test(plan),
        `${label}: must not full-scan the table: ${plan}`);
      assert.ok(!/TEMP B-TREE/.test(plan),
        `${label}: must not build a temporary sort: ${plan}`);
    }
  } finally {
    db.close();
  }
});

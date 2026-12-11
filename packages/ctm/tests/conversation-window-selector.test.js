'use strict';

// The turn-keyed timeline store (mergeTurns / mergeLiveRow / turnWindow / verdicts) and the window
// selector that slices its turns (turn-addressed history).

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const Timeline = require('../public/js/conversation-timeline-store');
const Selector = require('../public/js/conversation-window-selector');

function turn(ordinal, options = {}) {
  const key = String(ordinal).padStart(5, '0');
  return {
    turnId: options.turnId || `t${key}`, ordinal, kind: options.kind || 'human',
    firstPositionKey: options.positionKey || `${key}|a`,
    ...(options.noCursor ? {} : { cursor: `${options.positionKey || `${key}|a`}|${options.turnId || `t${key}`}|7` }),
    startedAtMs: 1000 + ordinal, endedAtMs: 1000 + ordinal, rowCount: 2, byteCount: 10,
    ...(options.noPrompt ? {} : { prompt: { stableKey: `p${key}`, text: options.promptText || `prompt ${ordinal}`, createdAtMs: 1000 + ordinal, provenance: 'human' } }),
    entries: options.entries || [{
      kind: 'answer', stableKeys: [`a${key}`], text: `answer ${ordinal}`, createdAtMs: 1001 + ordinal,
      final: true, hiddenReasoningCount: 0,
    }],
  };
}

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => turn(from + index));
const ids = turns => turns.map(item => item.turnId);
const make = (options) => Timeline.createConversationTimeline('s', options);

describe('timeline store: mergeTurns', () => {
  test('upserts whole turns in ordinal order and bumps the version of a replaced turn', () => {
    const store = make();
    const first = store.mergeTurns([turn(2), turn(1)], { direction: 'prime', generation: '2' });
    assert.deepEqual(first.changed.sort(), ['t00001', 't00002']);
    assert.deepEqual(ids(store.turnWindow()), ['t00001', 't00002'], 'sorted by ordinal, not arrival');
    assert.equal(store.turnById('t00001').version, 1);
    const grown = { ...turn(2), rowCount: 5, byteCount: 99, entries: [...turn(2).entries, { kind: 'context_note', stableKey: 'n', provenance: 'x', text: 'n', createdAtMs: 9 }] };
    const again = store.mergeTurns([turn(1), grown], { direction: 'prime', generation: '2' });
    assert.deepEqual(again.changed, ['t00002'], 'the unchanged turn is not reported');
    assert.equal(store.turnById('t00001').version, 1);
    assert.equal(store.turnById('t00002').version, 2);
    assert.equal(store.turnById('t00002').entries.length, 2, 'replaced as served, not merged');
  });

  // Every TurnRecord carries its own cursor: an edge turn addresses before/after directly, whatever
  // its ordinal. The page-remembered olderCursor/newerCursor is only a fallback for a turn without one.
  test('the resident edge turn\'s own cursor addresses the edge; remembered page cursors are a fallback only', () => {
    const store = make();
    store.mergeTurns(range(3, 5), { direction: 'prime', generation: '7' });
    assert.equal(store.oldestCursor(), '00003|a|t00003|7');
    assert.equal(store.newestCursor(), '00005|a|t00005|7');
    store.mergeTurns(range(1, 2), { direction: 'older', generation: '7' });
    assert.equal(store.oldestCursor(), '00001|a|t00001|7');
    store.mergeTurns(range(0, 0), { direction: 'older', generation: '7' });
    assert.equal(store.oldestCursor(), '00000|a|t00000|7', 'no ordinal arithmetic, even at ordinal 0');
    const evicting = make({ maxResidentTurns: 3 });
    evicting.mergeTurns(range(1, 5), { direction: 'prime', generation: '7' });
    assert.equal(evicting.oldestCursor(), '00003|a|t00003|7', 'the evicted end still has its own cursor');
    const legacy = make();
    const bare = range(3, 5).map(item => { const copy = { ...item }; delete copy.cursor; return copy; });
    const result = legacy.mergeTurns(bare, {
      direction: 'prime', generation: '7', olderCursor: 'k3|t00003|7', newerCursor: 'k5|t00005|7',
    });
    assert.equal(result.oldest, 'k3|t00003|7');
    assert.equal(legacy.oldestCursor(), 'k3|t00003|7', 'falls back to the page-remembered cursor');
    assert.equal(legacy.newestCursor(), 'k5|t00005|7');
    legacy.mergeTurns([turn(2, { noCursor: true })], { direction: 'older', generation: '7' });
    assert.equal(legacy.oldestCursor(), null, 'never a guessed ordinal address');
  });

  test('hasOlder() is a server verdict only: unknown is true, a short page never ends it', () => {
    const store = make();
    assert.equal(store.hasOlder(), true, 'initially null, treated as true');
    store.mergeTurns([turn(9)], { direction: 'prime', generation: '2' });
    assert.equal(store.hasOlder(), true, 'a one-turn page with no verdict says nothing');
    store.mergeTurns([turn(9)], { direction: 'prime', generation: '2', hasOlder: true });
    assert.equal(store.hasOlder(), true);
    store.mergeTurns([turn(8)], { direction: 'older', generation: '2', hasOlder: false });
    assert.equal(store.hasOlder(), false);
    assert.equal(store.atBeginning(), true);
  });

  test('a page that does not contain the oldest resident turn cannot speak for the older edge', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', hasOlder: false });
    store.mergeTurns(range(3, 5), { direction: 'newer', generation: '2', hasOlder: true, hasNewer: false });
    assert.equal(store.hasOlder(), false);
    assert.equal(store.hasNewer(), false);
  });

  test('a prime that jumps past unseen turns drops the old run instead of leaving a hole', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', hasOlder: false });
    const result = store.mergeTurns(range(10, 11), { direction: 'prime', generation: '2', hasOlder: true });
    assert.deepEqual(ids(store.turnWindow()), ['t00010', 't00011']);
    assert.ok(result.changed.includes('t00001'), 'the dropped turns are reported so the projection removes them');
    assert.equal(store.hasOlder(), true, 'the page holds the oldest resident turn now');
  });

  test('a contiguous prime keeps the older turns', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2' });
    store.mergeTurns(range(3, 5), { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(store.turnWindow()), ['t00001', 't00002', 't00003', 't00004', 't00005']);
  });

  test('a new generation resets on prime and rejects older/newer pages', () => {
    const store = make();
    store.mergeTurns(range(1, 2), { direction: 'prime', generation: '2' });
    const rejected = store.mergeTurns([turn(0)], { direction: 'older', generation: '3' });
    assert.equal(rejected.rejected, 'generation-mismatch');
    assert.deepEqual(rejected.changed, []);
    assert.equal(store.turnWindow().length, 2);
    const reset = store.mergeTurns(range(5, 6), { direction: 'prime', generation: '3' });
    assert.equal(reset.reset, true);
    assert.deepEqual(ids(store.turnWindow()), ['t00005', 't00006']);
    assert.equal(store.diagnostics().generation, '3');
  });

  test('evicts beyond 400 turns from the end farthest from the anchor and restores that edge verdict', () => {
    const tail = make();
    tail.mergeTurns(range(0, 449), { direction: 'prime', generation: '2', hasOlder: false });
    assert.equal(tail.turnWindow({ maxTurns: 1000 }).length, 400);
    assert.equal(tail.turnWindow()[0].turnId, 't00050', 'default anchor is the tail: the oldest go');
    assert.equal(tail.hasOlder(), true, 'eviction invalidates the older verdict');
    assert.equal(tail.diagnostics().evictedTurnCount, 50);

    const anchored = make();
    anchored.mergeTurns(range(0, 449), { direction: 'prime', generation: '2', hasOlder: false, hasNewer: false, anchorTurnId: 't00010' });
    assert.equal(anchored.turnWindow()[0].turnId, 't00000', 'reading near the top: the newest are evicted');
    assert.equal(anchored.hasNewer(), true);
    assert.equal(anchored.hasOlder(), false);
  });

  test('a durable turn replaces the provisional turn that carries its prompt row', () => {
    const store = make();
    store.mergeTurns(range(1, 2), { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: '', stableKey: 'p00003', kind: 'user_prompt', provenance: 'human', text: 'prompt 3', createdAtMs: 5000 });
    assert.equal(store.turnWindow().length, 3);
    const merged = store.mergeTurns([turn(3)], { direction: 'prime', generation: '2' });
    assert.equal(store.turnWindow().length, 3, 'no twin');
    assert.ok(merged.changed.length >= 1);
    assert.equal(store.turnWindow()[2].turnId, 't00003');
    assert.equal(store.turnWindow()[2].provisional, undefined);
  });

  test('a second identical prompt is not swallowed by an already-resident durable twin', () => {
    const store = make();
    store.mergeTurns([turn(1, { promptText: 'continue' })], { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: '', stableKey: 'live-2', kind: 'user_prompt', provenance: 'human', text: 'continue', createdAtMs: 3000 });
    store.mergeTurns([turn(1, { promptText: 'continue' })], { direction: 'prime', generation: '2' });
    assert.equal(store.turnWindow().length, 2, 'the resident durable turn is not new to the store, so it cannot claim the live one');
  });
});

describe('timeline store: mergeLiveRow', () => {
  const answer = (key, text, extra = {}) => ({ turnId: 't00001', stableKey: key, kind: 'assistant_progress', provenance: '', text, createdAtMs: 9000, ...extra });

  test('an unknown turnId creates the turn; a human prompt becomes its prompt', () => {
    const store = make();
    const result = store.mergeLiveRow({ turnId: 'new-turn', stableKey: 'p1', kind: 'user_prompt', provenance: 'human', text: 'hello', positionKey: '5|a', createdAtMs: 5 });
    assert.deepEqual([result.turnId, result.changed], ['new-turn', true]);
    const created = store.turnById('new-turn');
    assert.deepEqual([created.kind, created.prompt.text, created.entries.length], ['human', 'hello', 0]);
    assert.equal(created.version, 1);
  });

  test('a promptless unknown row creates a promptless turn keyed by its own turnId', () => {
    const store = make();
    store.mergeLiveRow(answer('a1', 'orphan', { turnId: 'orphan-turn', positionKey: '9|a' }));
    const created = store.turnById('orphan-turn');
    assert.equal(created.prompt, null);
    assert.equal(created.entries[0].text, 'orphan');
  });

  test('an assistant row folds into the last answer entry, joined by a blank line, and bumps the version', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    const before = store.turnById('t00001').version;
    const result = store.mergeLiveRow(answer('live-a', 'second part'));
    assert.equal(result.changed, true);
    const folded = store.turnById('t00001');
    assert.equal(folded.entries.length, 1, 'one continuous answer, no seam');
    assert.equal(folded.entries[0].text, 'answer 1\n\nsecond part');
    assert.deepEqual(folded.entries[0].stableKeys, ['a00001', 'live-a']);
    assert.equal(folded.entries[0].final, true);
    assert.equal(folded.version, before + 1);
    assert.equal(folded.rowCount, 3);
  });

  test('a streaming re-delivery of a live part replaces it in place; a server-folded key is a duplicate', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow(answer('live-a', 'par'));
    store.mergeLiveRow(answer('live-a', 'partial text'));
    assert.equal(store.turnById('t00001').entries[0].text, 'answer 1\n\npartial text');
    assert.equal(store.mergeLiveRow(answer('live-a', 'partial text')).changed, false);
    const dup = store.mergeLiveRow(answer('a00001', 'answer 1'));
    assert.equal(dup.changed, false, 'the server already folded this row');
  });

  test('a chunk at the server cap is sealed: the next row starts a new answer entry', () => {
    const store = make();
    const chunk = { ...turn(1), entries: [{
      kind: 'answer', stableKeys: Array.from({ length: 64 }, (_, index) => `k${index}`), text: 'x', createdAtMs: 1, final: true, hiddenReasoningCount: 0,
    }] };
    store.mergeTurns([chunk], { direction: 'prime', generation: '2' });
    store.mergeLiveRow(answer('live-b', 'next chunk'));
    const entries = store.turnById('t00001').entries;
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map(entry => entry.final), [false, true], 'only the last answer is final');
  });

  test('a non-answer entry ends the run: the next answer starts a new entry', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 'r1', kind: 'assistant_reasoning', text: 'thinking', createdAtMs: 1 });
    store.mergeLiveRow(answer('live-c', 'after thinking'));
    assert.deepEqual(store.turnById('t00001').entries.map(entry => entry.kind), ['answer', 'assistant_reasoning', 'answer']);
  });

  test('reasoning_hidden increments the last answer, else the turn', () => {
    const store = make();
    store.mergeTurns([turn(1), turn(2, { entries: [] })], { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 'h1', kind: 'reasoning_hidden', text: '', createdAtMs: 1 });
    store.mergeLiveRow({ turnId: 't00002', stableKey: 'h2', kind: 'reasoning_hidden', text: '', createdAtMs: 1 });
    assert.equal(store.turnById('t00001').entries[0].hiddenReasoningCount, 1);
    assert.equal(store.turnById('t00002').hiddenReasoningCount, 1);
  });

  test('context notes and summaries become entries; a non-human user_prompt is a context note', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 'c1', kind: 'context_note', provenance: 'hook', text: 'note', createdAtMs: 1 });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 'c2', kind: 'user_prompt', provenance: 'system', text: 'sys', createdAtMs: 2 });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 's1', kind: 'assistant_context_summary', text: 'sum', createdAtMs: 3 });
    assert.deepEqual(store.turnById('t00001').entries.slice(1).map(entry => entry.kind), ['context_note', 'context_note', 'assistant_context_summary']);
    assert.equal(store.mergeLiveRow({ turnId: 't00001', stableKey: 'c1', kind: 'context_note', text: 'note' }).changed, false);
  });

  test('a row with no turnId attaches to the latest turn; a human prompt with none opens a new turn after it', () => {
    const store = make();
    store.mergeTurns(range(1, 2), { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: '', stableKey: 'x1', kind: 'assistant_progress', text: 'tail text', createdAtMs: 1 });
    assert.equal(store.turnById('t00002').entries[0].text, 'answer 2\n\ntail text');
    store.mergeLiveRow({ turnId: '', stableKey: 'np', kind: 'user_prompt', provenance: 'human', text: 'next question', createdAtMs: 2 });
    const window = store.turnWindow();
    assert.equal(window.length, 3);
    assert.equal(window[2].prompt.text, 'next question');
    assert.equal(window[2].provisional, true);
    assert.equal(window[1].prompt.text, 'prompt 2', 'ordered after the resident tail');
  });

  test('every merge that changes a turn bumps its version exactly once', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    const versions = [store.turnById('t00001').version];
    for (const key of ['l1', 'l2', 'l3']) {
      store.mergeLiveRow(answer(key, key));
      versions.push(store.turnById('t00001').version);
    }
    assert.deepEqual(versions, [1, 2, 3, 4]);
  });

  test('hydrateEntry replaces the served text of the entry that owns the key', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    assert.equal(store.hydrateEntry('a00001', 'FULL'), true);
    assert.equal(store.turnById('t00001').entries[0].text, 'FULL');
    assert.equal(store.hydrateEntry('p00001', 'FULL PROMPT'), true);
    assert.equal(store.turnById('t00001').prompt.text, 'FULL PROMPT');
    assert.equal(store.hydrateEntry('nope', 'x'), false);
  });
});

describe('timeline store: turnWindow and adapters', () => {
  test('turnWindow slices the newest turns, or centres on an anchor turn', () => {
    const store = make();
    store.mergeTurns(range(0, 99), { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(store.turnWindow({ maxTurns: 3 })), ['t00097', 't00098', 't00099']);
    assert.deepEqual(ids(store.turnWindow({ maxTurns: 5, anchorTurnId: 't00050' })), ['t00048', 't00049', 't00050', 't00051', 't00052']);
    assert.deepEqual(ids(store.turnWindow({ maxTurns: 5, anchorTurnId: 't00000' })), ['t00000', 't00001', 't00002', 't00003', 't00004']);
    assert.deepEqual(ids(store.turnWindow({ maxTurns: 3, anchorTurnId: 'missing' })), ['t00097', 't00098', 't00099']);
  });

  test('expandEntries merges the fetched elided entries back by time, drops the elision note and survives a re-read', () => {
    const store = make();
    const elided = { ...turn(1), rowCount: 9, byteCount: 90, elided: { count: 2, bytes: 40, entriesCursor: 't00001|00001b' }, entries: [
      { kind: 'context_note', stableKey: 'n', provenance: 'x', text: 'kept note', createdAtMs: 30 },
      { kind: 'answer', stableKeys: ['z'], text: 'final answer', createdAtMs: 50, final: true, hiddenReasoningCount: 0 },
    ] };
    store.mergeTurns([elided], { direction: 'prime', generation: '2' });
    const versionBefore = store.turnById('t00001').version;
    assert.equal(store.expandEntries('t00001', [
      { kind: 'assistant_reasoning', stableKey: 'r', text: 'thinking', createdAtMs: 10 },
      { kind: 'answer', stableKeys: ['a'], text: 'early answer', createdAtMs: 40, final: false, hiddenReasoningCount: 0 },
    ]), true);
    const expanded = store.turnById('t00001');
    assert.equal(expanded.elided, undefined, 'the elision note is gone');
    assert.deepEqual(expanded.entries.map(entry => entry.stableKey || entry.stableKeys[0]), ['r', 'n', 'a', 'z']);
    assert.ok(expanded.version > versionBefore);
    // A catch-up re-read of the SAME rows must not collapse what the user expanded.
    store.mergeTurns([elided], { direction: 'prime', generation: '2' });
    assert.equal(store.turnById('t00001').entries.length, 4, 're-read of unchanged rows keeps the expansion');
    assert.equal(store.expandEntries('t00001', []), false, 'nothing left to expand');
  });
});

describe('window selector: slices turns', () => {
  test('tail selection is bounded to 400 turns and reports the edge verdicts', () => {
    const store = make();
    store.mergeTurns(range(0, 449), { direction: 'prime', generation: '2', hasOlder: false });
    const window = Selector.selectConversationWindow(store, { followTail: true });
    assert.equal(Selector.MAX_RENDERED_TURNS, 400);
    assert.equal(window.turns.length, 400);
    assert.equal(window.hasOlder, true);
    assert.equal(window.hasNewer, false);
    assert.equal(window.gap, undefined);
  });

  test('a smaller maxTurns slices the tail', () => {
    const store = make();
    store.mergeTurns(range(0, 9), { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(Selector.selectConversationWindow(store, { maxTurns: 3 }).turns), ['t00007', 't00008', 't00009']);
  });

  test('an anchored selection retains the anchor turn and is centred on it', () => {
    const store = make();
    store.mergeTurns(range(0, 99), { direction: 'prime', generation: '2' });
    const window = Selector.selectConversationWindow(store, { maxTurns: 5, anchorTurnId: 't00040', messageId: 'a00040', pixelOffset: 12 });
    assert.deepEqual(ids(window.turns), ['t00038', 't00039', 't00040', 't00041', 't00042']);
    assert.deepEqual([window.anchor.turnId, window.anchor.messageId, window.anchor.pixelOffset], ['t00040', 'a00040', 12]);
  });

  test('followTail ignores the anchor; an unknown anchor falls back to the tail', () => {
    const store = make();
    store.mergeTurns(range(0, 99), { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(Selector.selectConversationWindow(store, { maxTurns: 2, anchorTurnId: 't00003', followTail: true }).turns), ['t00098', 't00099']);
    assert.deepEqual(ids(Selector.selectConversationWindow(store, { maxTurns: 2, anchorTurnId: 'gone' }).turns), ['t00098', 't00099']);
  });

  test('live and provisional turns need no sort: they are already in store order', () => {
    const store = make();
    store.mergeTurns(range(1, 2), { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: '', stableKey: 'lp', kind: 'user_prompt', provenance: 'human', text: 'q', createdAtMs: 1 });
    const window = Selector.selectConversationWindow(store, {});
    assert.equal(window.turns.at(-1).prompt.text, 'q', 'a live turn is the newest, never index 0');
  });
});

// Timeline store: detached windows, streamed partial -> final, adjacency, live parts.
describe('timeline store: detached window', () => {
  test('a detached tail re-read that does not touch the window records newer activity and drops nothing', () => {
    const store = make({ maxResidentTurns: 10 });
    store.mergeTurns(range(50, 59), { direction: 'around', generation: '2', hasOlder: true, hasNewer: true });
    assert.equal(store.hasNewer(), true);
    const result = store.mergeTurns(range(990, 999), { direction: 'prime', generation: '2', detached: true, hasNewer: false, turnCount: 1000 });
    assert.equal(result.detached, true);
    assert.equal(result.newerAvailable, true);
    assert.deepEqual(ids(store.turnWindow()), range(50, 59).map(item => item.turnId), 'the resident window is untouched');
    assert.equal(store.hasNewer(), true, 'the newer edge still has history');
  });

  test('without the detached flag the same prime replaces the window (tail behaviour is unchanged)', () => {
    const store = make({ maxResidentTurns: 10 });
    store.mergeTurns(range(50, 59), { direction: 'around', generation: '2', hasOlder: true, hasNewer: true });
    store.mergeTurns(range(990, 999), { direction: 'prime', generation: '2', hasNewer: false });
    assert.deepEqual(ids(store.turnWindow()), range(990, 999).map(item => item.turnId));
  });

  test('a detached tail page that touches the window merges in place and keeps the older turns', () => {
    const store = make();
    store.mergeTurns(range(1, 12), { direction: 'prime', generation: '2', hasNewer: false });
    const grown = { ...turn(12), rowCount: 9, endedAtMs: 5000 };
    const result = store.mergeTurns([...range(13, 20), grown], { direction: 'prime', generation: '2', detached: true, hasNewer: false });
    assert.equal(result.detached, undefined);
    assert.equal(store.turnWindow().length, 20, 'no resident turn was dropped');
    assert.equal(store.turnById('t00012').rowCount, 9, 'the running turn still updates');
  });

  test('a detached prime against an empty store is a normal prime', () => {
    const store = make();
    const result = store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', detached: true });
    assert.equal(result.detached, undefined);
    assert.equal(store.turnWindow().length, 3);
  });

  test('evict never removes the anchor turn, whichever end is farthest', () => {
    const store = make({ maxResidentTurns: 5 });
    store.mergeTurns(range(1, 5), { direction: 'prime', generation: '2', hasNewer: false });
    store.mergeLiveRow({ turnId: 'live-new', stableKey: 'p', kind: 'user_prompt', provenance: 'human', text: 'q', createdAtMs: 9000 }, { anchorTurnId: 't00001' });
    assert.ok(store.turnById('t00001'), 'the turn being read survived');
    assert.equal(store.turnWindow().length, 5);
    const only = make({ maxResidentTurns: 3 });
    only.mergeTurns(range(1, 3), { direction: 'prime', generation: '2' });
    only.mergeLiveRow({ turnId: 'n', stableKey: 'k', kind: 'user_prompt', provenance: 'human', text: 'q', createdAtMs: 9000 }, { anchorTurnId: 't00001' });
    assert.ok(only.turnById('t00001'));
  });
});

describe('timeline store: streamed partial then final', () => {
  const long = 'The quick brown fox jumps over the lazy dog. '.repeat(8);
  const live = (key, text, kind = 'assistant_progress') => ({ turnId: 't00001', stableKey: key, kind, text, createdAtMs: 9000 });

  test('a final whose text extends a live partial replaces it: the text appears once', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow(live('live:hash:1', long));
    store.mergeLiveRow(live('m-final', `${long}And the final sentence.`, 'assistant_final'));
    const text = store.turnById('t00001').entries[0].text;
    assert.equal(text.split(long).length - 1, 1, 'the partial occurs exactly once');
    assert.ok(text.endsWith('And the final sentence.'));
    assert.equal(store.turnById('t00001').entries.length, 1);
    assert.ok(store.turnById('t00001').entries[0].stableKeys.includes('m-final'));
  });

  test('an identical re-delivery under another key is not stacked, and a shorter stale partial never shrinks the final', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow(live('m-final', `${long}END`, 'assistant_final'));
    store.mergeLiveRow(live('late-partial', long));
    assert.equal(store.turnById('t00001').entries[0].text, `answer 1\n\n${long}END`);
    store.mergeLiveRow(live('again', `${long}END`, 'assistant_final'));
    assert.equal(store.turnById('t00001').entries[0].text.split(`${long}END`).length - 1, 1);
  });

  test('short unrelated texts still stack (the 200 char floor)', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow(live('l1', 'ok'));
    store.mergeLiveRow(live('l2', 'ok then more'));
    assert.equal(store.turnById('t00001').entries[0].text, 'answer 1\n\nok\n\nok then more');
  });

  test('a SERVED partial (durable progress row) is replaced by the live final that extends it', () => {
    const store = make();
    const served = { ...turn(1), entries: [{ kind: 'answer', stableKeys: ['prog'], text: long, createdAtMs: 1002, final: true, hiddenReasoningCount: 0 }] };
    store.mergeTurns([served], { direction: 'prime', generation: '2' });
    store.mergeLiveRow(live('fin', `${long}tail`, 'assistant_final'));
    assert.equal(store.turnById('t00001').entries[0].text, `${long}tail`);
  });
});

describe('timeline store: adjacency and live parts across pages', () => {
  test('an older page requested from a cursor that is no longer the resident edge is rejected as not-adjacent', () => {
    const store = make();
    store.mergeTurns(range(900, 905), { direction: 'prime', generation: '2' });
    const staleCursor = store.oldestCursor();
    store.mergeTurns(range(50, 61), { direction: 'around', generation: '2', hasOlder: true, hasNewer: true });
    const result = store.mergeTurns(range(890, 899), { direction: 'older', generation: '2', requestedCursor: staleCursor });
    assert.equal(result.rejected, 'not-adjacent');
    assert.deepEqual(ids(store.turnWindow()), range(50, 61).map(item => item.turnId), 'nothing landed beside the jump window');
    const ok = store.mergeTurns(range(40, 49), { direction: 'older', generation: '2', requestedCursor: store.oldestCursor() });
    assert.equal(ok.rejected, undefined);
    assert.equal(store.turnWindow().length, 22);
  });

  test('the same check guards the newer edge', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', hasNewer: true });
    const stale = store.newestCursor();
    store.mergeTurns(range(20, 22), { direction: 'around', generation: '2', hasNewer: true });
    assert.equal(store.mergeTurns(range(4, 6), { direction: 'newer', generation: '2', requestedCursor: stale }).rejected, 'not-adjacent');
  });

  test('a page read before a live row does not drop it; a later page that carries the key releases it', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 'live-9', kind: 'assistant_progress', text: 'fresh words', createdAtMs: 9000 });
    assert.equal(store.turnById('t00001').entries[0].text, 'answer 1\n\nfresh words');
    const stale = { ...turn(1), rowCount: 3, byteCount: 99, endedAtMs: 1500 };
    store.mergeTurns([stale], { direction: 'prime', generation: '2' });
    assert.equal(store.turnById('t00001').entries[0].text, 'answer 1\n\nfresh words', 'the live row is re-folded after the served entries');
    const durable = { ...turn(1), rowCount: 4, byteCount: 120, endedAtMs: 9000,
      entries: [{ kind: 'answer', stableKeys: ['a00001', 'live-9'], text: 'answer 1\n\nfresh words', createdAtMs: 9000, final: true, hiddenReasoningCount: 0 }] };
    store.mergeTurns([durable], { direction: 'prime', generation: '2' });
    assert.equal(store.turnById('t00001').entries[0].text, 'answer 1\n\nfresh words');
    assert.equal(store.turnById('t00001').entries[0]._liveParts, undefined, 'released: the served turn owns the text');
  });

  test('a live part OLDER than the served turn\'s last entry is not resurrected', () => {
    const store = make();
    store.mergeTurns([turn(1)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 'live-old', kind: 'assistant_progress', text: 'stale words', createdAtMs: 1100 });
    const newer = { ...turn(1), rowCount: 3, endedAtMs: 8000 };
    store.mergeTurns([newer], { direction: 'prime', generation: '2' });
    assert.equal(store.turnById('t00001').entries[0].text, 'answer 1');
  });

  test('a durable prompt re-delivered live without a turnId opens no second card; an old answer key stays in its turn', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2' });
    const before = store.turnWindow().length;
    const result = store.mergeLiveRow({ turnId: '', stableKey: 'p00003', kind: 'user_prompt', provenance: 'human', text: 'prompt 3', createdAtMs: 9000 });
    assert.equal(result.changed, false);
    assert.equal(store.turnWindow().length, before);
    store.mergeLiveRow({ turnId: '', stableKey: 'a00001', kind: 'assistant_final', text: 'answer 1', createdAtMs: 9000 });
    assert.equal(store.turnById('t00003').entries[0].text, 'answer 3', 'not folded into the latest turn');
  });

  test('a live row for a non-resident OLDER turn is dropped, not minted as a bottom card', () => {
    const store = make();
    store.mergeTurns(range(50, 52), { direction: 'prime', generation: '2' });
    const result = store.mergeLiveRow({ turnId: 'old-turn', stableKey: 'x', kind: 'assistant_final', text: 'old words', createdAtMs: 100 });
    assert.equal(result.changed, false);
    assert.equal(result.dropped, 'non-resident-turn');
    assert.equal(store.turnById('old-turn'), null);
    const fresh = store.mergeLiveRow({ turnId: 'brand-new', stableKey: 'y', kind: 'assistant_final', text: 'new words', createdAtMs: 999999 });
    assert.equal(fresh.changed, true, 'a genuinely new turn still appears');
  });
});

// ---------------------------------------------------------------------------------------------
// Isolated store candidate.
//
// `store.createCandidate()` does not exist in the store yet. The declared API is: a FROZEN handle
// `{ store, isCurrent, commit, discard }` whose `store` is a branch facade over the ORIGINAL sixteen
// methods (no nested createCandidate). Preparation touches only the branch's own maps/order/scalars
// and clone-before-write records; every successful parent `assertMutable` attempt mints a fresh
// opaque token OBJECT (compared by identity, never a counter) that invalidates open candidates,
// reads do not. Nothing below writes production code
// and no case asserts beyond the plan's stated contract (arbitrary nested metadata is deliberately
// NOT asserted detached; there is no deep-clone promise).
// ---------------------------------------------------------------------------------------------

const CANDIDATE_MUTATORS = ['mergeTurns', 'mergeLiveRow', 'hydrateEntry', 'expandEntries', 'resetGeneration'];
const DISPOSED_ERROR = /conversation timeline is disposed/;

function storeSnapshot(store) {
  return {
    diagnostics: store.diagnostics(),
    ids: ids(store.turnWindow()),
    oldest: store.oldestCursor(),
    newest: store.newestCursor(),
    oldestOrdinal: store.oldestOrdinal(),
    hasOlder: store.hasOlder(),
    hasNewer: store.hasNewer(),
    atBeginning: store.atBeginning(),
    refs: new Map(store.turnWindow().map(item => [item.turnId, item])),
  };
}

function assertStoreUnchanged(store, before, label) {
  assert.deepEqual(store.diagnostics(), before.diagnostics, `${label}: diagnostics`);
  assert.deepEqual(ids(store.turnWindow()), before.ids, `${label}: resident turn ids`);
  assert.equal(store.oldestCursor(), before.oldest, `${label}: oldest cursor`);
  assert.equal(store.newestCursor(), before.newest, `${label}: newest cursor`);
  assert.equal(store.oldestOrdinal(), before.oldestOrdinal, `${label}: oldest ordinal`);
  assert.equal(store.hasOlder(), before.hasOlder, `${label}: older verdict`);
  assert.equal(store.hasNewer(), before.hasNewer, `${label}: newer verdict`);
  assert.equal(store.atBeginning(), before.atBeginning, `${label}: beginning verdict`);
  for (const [turnId, record] of before.refs) {
    assert.equal(store.turnById(turnId), record, `${label}: ${turnId} is still the same record object`);
  }
}

// A terminal branch (committed, discarded or disposed) accepts no writes and its own dispose stays
// the existing idempotent no-op.
function assertBranchSealed(branch, label) {
  for (const name of CANDIDATE_MUTATORS) {
    assert.throws(() => branch[name](), DISPOSED_ERROR, `${label}: ${name} throws the disposed error`);
  }
  assert.doesNotThrow(() => branch.dispose(), `${label}: dispose is still a no-op`);
  assert.doesNotThrow(() => branch.dispose(), `${label}: dispose stays a no-op the second time`);
}

// Seed: three turns with two fallback-cursor-bearing turns (no cursor of their own, so their
// address comes from the page-remembered map) plus a known untouched third that keeps its own
// cursor. Verdicts and turnCount are not the defaults, and a re-serve of the oldest bumps it to v2.
function cursorSeededStore(options = {}) {
  const store = make(options);
  store.mergeTurns([turn(2, { noCursor: true }), turn(3, { noCursor: true }), turn(4)], {
    direction: 'prime', generation: '7', olderCursor: 'fb02|t00002|7', newerCursor: 'fb04|t00004|7',
    hasOlder: false, hasNewer: true, turnCount: 42,
  });
  store.mergeTurns([{ ...turn(2, { noCursor: true }), rowCount: 5, endedAtMs: 2000 }], {
    direction: 'prime', generation: '7',
  });
  return store;
}

describe('candidate store: preparation isolation and identity', () => {
  test('a candidate prepares a contiguous state change and the parent state is unchanged until commit', () => {
    const store = cursorSeededStore();
    const before = storeSnapshot(store);
    const facade = store;
    const untouched = before.refs.get('t00004');

    const candidate = store.createCandidate();
    const branch = candidate.store;
    assert.equal(candidate.isCurrent(), true, 'a fresh candidate is current');
    assert.equal(typeof branch.createCandidate, 'undefined', 'the branch facade has no nested candidate factory');

    // Change an existing turn with a REAL re-serve (rowCount moves the coarse turn digest) and move
    // both edge verdicts plus turnCount in the same page, which holds the resident oldest turn.
    const prepared = branch.mergeTurns([
      { ...turn(2, { noCursor: true }), rowCount: 5, endedAtMs: 2000 },
      { ...turn(3, { noCursor: true }), rowCount: 9, endedAtMs: 2500 },
      turn(4),
    ], { direction: 'prime', generation: '7', hasOlder: true, hasNewer: false, turnCount: 77 });
    assert.deepEqual(prepared.changed, ['t00003']);
    assert.equal(branch.turnById('t00003').rowCount, 9);
    assert.equal(branch.turnById('t00003').version, 2);
    assert.equal(branch.turnById('t00002').version, 2, 'an unchanged re-served turn is not rewritten');

    // Add a contiguous turn and take the newer edge from the page-remembered cursor.
    branch.mergeTurns([turn(5, { noCursor: true })], {
      direction: 'prime', generation: '7', newerCursor: 'fb05|t00005|7',
    });
    assert.deepEqual(ids(branch.turnWindow()), ['t00002', 't00003', 't00004', 't00005']);
    assert.equal(branch.diagnostics().turnCount, 77);
    assert.equal(branch.diagnostics().olderVerdict, true);
    assert.equal(branch.diagnostics().newerVerdict, false);

    // Nothing the parent owns moved. The mutation token is an opaque object compared by identity, so
    // there is no counter here to compare; versionSequence is asserted only to show it is NOT the token.
    assertStoreUnchanged(store, before, 'before commit');
    assert.equal(store.turnById('t00002').rowCount, 5, 'the seeded fallback turn still has its served rows');
    assert.equal(store.turnById('t00003').rowCount, 2, 'the branch rewrite never reached the parent');
    assert.equal(store.turnById('t00003').version, 1);
    assert.equal(store.diagnostics().turnCount, 42);
    assert.equal(store.diagnostics().versionSequence, before.diagnostics.versionSequence);

    const preparedChanged = branch.turnById('t00003');
    assert.equal(candidate.commit(), true, 'a current candidate commits');

    // The parent adopts the prepared state, keeps its facade identity, and reuses the exact objects.
    assert.equal(typeof facade.createCandidate, 'function', 'the parent facade is still the parent, not the branch');
    assert.deepEqual(ids(facade.turnWindow()), ['t00002', 't00003', 't00004', 't00005']);
    assert.equal(store.turnById('t00003'), preparedChanged, 'the changed record is the branch record, not a replay');
    assert.equal(store.turnById('t00004'), untouched, 'an untouched record keeps its identity');
    assert.equal(store.turnById('t00002').version, 2);
    assert.equal(store.turnById('t00003').rowCount, 9);
    assert.equal(store.turnById('t00005').version, 1);
    assert.equal(store.diagnostics().turnCount, 77);
    assert.equal(store.diagnostics().olderVerdict, true);
    assert.equal(store.diagnostics().newerVerdict, false);
    assert.equal(store.diagnostics().lifecycle, 'active', 'the parent stays a live store');
    assert.equal(store.oldestCursor(), 'fb02|t00002|7', 'the page fallback for the older edge came across');
    assert.equal(store.newestCursor(), 'fb05|t00005|7', 'and so did the newer one');

    assert.equal(branch.diagnostics().lifecycle, 'disposed', 'the committed branch is terminal');
    assert.equal(candidate.isCurrent(), false, 'a committed handle is no longer current');
    assert.equal(candidate.commit(), false, 'a second commit is refused');
    assert.equal(candidate.discard(), false, 'a committed handle cannot be discarded');
    assertBranchSealed(branch, 'committed branch');
    assert.equal(branch.turnById('t00003'), preparedChanged, 'branch reads still work after terminalization');
    assert.equal(branch.turnById('t00003').rowCount, 9, 'dispose on a terminal branch preserved its state');

    const afterCommit = storeSnapshot(store);
    assertStoreUnchanged(store, afterCommit, 'after branch terminalization');

    // The parent keeps mutating normally.
    store.mergeLiveRow({ turnId: 't00005', stableKey: 'post-commit', kind: 'assistant_progress', text: 'after commit', createdAtMs: 9500 });
    assert.ok(store.turnById('t00005').entries[0].text.endsWith('after commit'));
    assert.equal(store.diagnostics().lifecycle, 'active');
  });

  test('an eviction on the branch never evicts from the parent', () => {
    const store = make({ maxResidentTurns: 3 });
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', hasOlder: false, hasNewer: false, turnCount: 5 });
    const before = storeSnapshot(store);

    const candidate = store.createCandidate();
    candidate.store.mergeTurns(range(4, 6), { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(candidate.store.turnWindow()), ['t00004', 't00005', 't00006']);
    assert.equal(candidate.store.diagnostics().evictedTurnCount, 3);
    assert.equal(candidate.store.hasOlder(), true, 'the branch edge verdict moved with its eviction');
    assertStoreUnchanged(store, before, 'eviction');

    assert.equal(candidate.commit(), true);
    assert.deepEqual(ids(store.turnWindow()), ['t00004', 't00005', 't00006']);
    assert.equal(store.diagnostics().evictedTurnCount, 3);
    assert.equal(store.diagnostics().residentTurnCount, 3);
  });

  test('a prime that jumps past unseen turns removes on the branch only', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', hasOlder: false });
    const before = storeSnapshot(store);

    const candidate = store.createCandidate();
    const result = candidate.store.mergeTurns(range(90, 91), { direction: 'prime', generation: '2', hasOlder: true });
    assert.deepEqual(ids(candidate.store.turnWindow()), ['t00090', 't00091']);
    assert.ok(result.changed.includes('t00001'), 'the dropped run is reported');
    assertStoreUnchanged(store, before, 'removal');

    assert.equal(candidate.commit(), true);
    assert.deepEqual(ids(store.turnWindow()), ['t00090', 't00091']);
  });

  test('a branch merge that only rewrites an order item\'s sortKey is not aliased into the parent', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2' });
    const before = storeSnapshot(store);
    assert.equal(store.turnById('t00003').ordinal, 3);

    const candidate = store.createCandidate();
    // An `older` page skips the non-contiguous drop, so this really rewrites the EXISTING order
    // item's sortKey (3 -> 0). A `prime` would instead have dropped the other turns and hidden it.
    const result = candidate.store.mergeTurns([{ ...turn(3), ordinal: 0, rowCount: 9 }], { direction: 'older', generation: '2' });
    assert.deepEqual(result.changed, ['t00003']);
    assert.deepEqual(ids(candidate.store.turnWindow()), ['t00003', 't00001', 't00002']);
    assert.equal(candidate.store.turnById('t00003').ordinal, 0);
    assert.equal(candidate.store.turnById('t00003').rowCount, 9);
    assert.equal(store.turnById('t00003').ordinal, 3, 'the parent record never saw ordinal 0');
    assertStoreUnchanged(store, before, 'order-item isolation');

    assert.equal(candidate.discard(), true);

    // The positive half, and the reason the snapshot above is not enough: an order array built with
    // slice() keeps the SAME item objects, so a leaked sortKey of 0 would leave the parent's array
    // looking unchanged while corrupting its later sort and non-contiguous drop.
    store.mergeTurns([turn(4)], { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(store.turnWindow()), ['t00001', 't00002', 't00003', 't00004']);
    assert.equal(store.turnById('t00003').ordinal, 3);
  });
});

describe('candidate store: discard is a whole-state no-op on the parent', () => {
  const seed = (options) => {
    const store = make(options);
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', hasOlder: false, hasNewer: true, turnCount: 5 });
    return store;
  };
  // Both edge addresses come only from the page-remembered fallback maps, so a branch that shares
  // (rather than copies) those Map containers is detectable: clearing them on the branch would take
  // the parent's edges with them.
  const fallbackSeeded = () => {
    const store = make();
    store.mergeTurns([turn(1, { noCursor: true }), turn(2), turn(3, { noCursor: true })], {
      direction: 'prime', generation: '2', olderCursor: 'fb01|t00001|2', newerCursor: 'fb03|t00003|2',
      hasOlder: false, hasNewer: true, turnCount: 5,
    });
    return store;
  };
  const arms = [
    ['a generation-changing replacement prime', () => seed(), branch => {
      const result = branch.mergeTurns(range(80, 81), { direction: 'prime', generation: '9' });
      assert.equal(result.reset, true);
      assert.equal(branch.diagnostics().generation, '9');
    }],
    ['a full generation reset over copied edge fallback maps', fallbackSeeded, (branch, parent) => {
      assert.equal(parent.oldestCursor(), 'fb01|t00001|2', 'the parent older edge is a page fallback');
      assert.equal(parent.newestCursor(), 'fb03|t00003|2', 'the parent newer edge is a page fallback');
      branch.resetGeneration();
      assert.equal(branch.diagnostics().generation, null);
      assert.equal(branch.diagnostics().generationResetCount, 1);
      assert.equal(branch.oldestCursor(), null, 'the reset cleared the BRANCH cursor maps');
      assert.equal(branch.newestCursor(), null);
      assert.equal(parent.oldestCursor(), 'fb01|t00001|2', 'the parent cursor maps are separate containers');
      assert.equal(parent.newestCursor(), 'fb03|t00003|2');
    }],
    ['a provisional live turn', () => seed(), branch => {
      branch.mergeLiveRow({ turnId: '', stableKey: 'q-1', kind: 'user_prompt', provenance: 'human', text: 'next question', createdAtMs: 5000 });
      assert.equal(branch.diagnostics().provisionalCount, 1);
    }],
    ['an eviction past the resident cap', () => seed({ maxResidentTurns: 3 }), branch => {
      branch.mergeTurns(range(4, 5), { direction: 'prime', generation: '2' });
      assert.equal(branch.diagnostics().evictedTurnCount, 2);
    }],
    ['a hydration write', () => seed(), branch => {
      assert.equal(branch.hydrateEntry('a00001', 'FULL TEXT'), true);
      assert.equal(branch.turnById('t00001').entries[0].text, 'FULL TEXT');
    }],
  ];

  for (const [name, makeSeed, act] of arms) {
    test(`discard after ${name} leaves the parent exactly as it was`, () => {
      const store = makeSeed();
      assert.equal(store.diagnostics().lifecycle, 'active');
      const before = storeSnapshot(store);

      const candidate = store.createCandidate();
      act(candidate.store, store);
      assert.notDeepEqual(candidate.store.diagnostics(), store.diagnostics(), `${name}: the branch really diverged`);

      assert.equal(candidate.discard(), true, 'the first discard terminalizes the branch');
      assert.equal(candidate.discard(), false, 'a second discard is refused');
      assert.equal(candidate.store.diagnostics().lifecycle, 'disposed');
      assertBranchSealed(candidate.store, `${name}: discarded branch`);
      assertStoreUnchanged(store, before, `${name}: parent after discard`);
      assert.equal(candidate.isCurrent(), false);
      assert.equal(candidate.commit(), false);

      store.mergeLiveRow({ turnId: 't00002', stableKey: 'post', kind: 'assistant_progress', text: 'after discard', createdAtMs: 9500 });
      assert.ok(store.turnById('t00002').entries[0].text.endsWith('after discard'), `${name}: the parent still mutates`);
    });
  }
});

describe('candidate store: any supported parent mutator attempt invalidates', () => {
  const seedWorld = () => {
    const store = make();
    store.mergeTurns(range(1, 2), { direction: 'prime', generation: '2', hasOlder: false, hasNewer: true, turnCount: 12 });
    return store;
  };
  const seedElided = () => {
    const store = make();
    store.mergeTurns([
      turn(1),
      { ...turn(2), rowCount: 9, byteCount: 90, elided: { count: 1, bytes: 20, entriesCursor: 't00002|00001b' } },
    ], { direction: 'prime', generation: '2', hasOlder: false, hasNewer: true, turnCount: 12 });
    return store;
  };
  // [name, seed, intervention, versionSequence is untouched by this path]
  const arms = [
    ['mergeTurns: an unchanged re-read', seedWorld, store => {
      const result = store.mergeTurns([turn(1), turn(2)], { direction: 'prime', generation: '2' });
      assert.deepEqual(result.changed, []);
    }, true],
    ['mergeTurns: a rejected older page of another generation', seedWorld, store => {
      const result = store.mergeTurns([turn(0)], { direction: 'older', generation: '9' });
      assert.equal(result.rejected, 'generation-mismatch');
    }, true],
    ['mergeTurns: a verdict-only re-read', seedWorld, store => {
      store.mergeTurns([turn(1), turn(2)], { direction: 'prime', generation: '2', hasOlder: true });
      assert.equal(store.hasOlder(), true);
    }, true],
    ['mergeLiveRow: a duplicate row', seedWorld, store => {
      const result = store.mergeLiveRow({ turnId: 't00001', stableKey: 'a00001', kind: 'assistant_progress', text: 'answer 1', createdAtMs: 1002 });
      assert.equal(result.changed, false);
    }, true],
    ['mergeLiveRow: a changed row', seedWorld, store => {
      const result = store.mergeLiveRow({ turnId: 't00002', stableKey: 'live-2', kind: 'assistant_progress', text: 'more', createdAtMs: 9000 });
      assert.equal(result.changed, true);
    }, false],
    ['hydrateEntry: a missing key', seedWorld, store => {
      assert.equal(store.hydrateEntry('nope', 'x'), false);
    }, true],
    ['hydrateEntry: the served text again', seedWorld, store => {
      assert.equal(store.hydrateEntry('a00001', 'answer 1'), true);
    }, false],
    ['hydrateEntry: real new text', seedWorld, store => {
      assert.equal(store.hydrateEntry('a00001', 'REPLACED TEXT'), true);
      assert.equal(store.turnById('t00001').entries[0].text, 'REPLACED TEXT');
    }, false],
    ['expandEntries: a turn with nothing elided', seedWorld, store => {
      assert.equal(store.expandEntries('t00001', []), false);
    }, true],
    ['expandEntries: real fetched rows', seedElided, store => {
      assert.equal(store.expandEntries('t00002', [
        { kind: 'answer', stableKeys: ['x'], text: 'x', createdAtMs: 50, final: true, hiddenReasoningCount: 0 },
      ]), true);
    }, false],
    ['resetGeneration', seedWorld, store => {
      store.resetGeneration();
    }, true],
    ['dispose', seedWorld, store => {
      store.dispose();
    }, true],
    ['mergeTurns: a throwing incoming getter', seedWorld, store => {
      const sentinel = new Error('the parent input refused to be read');
      const boom = turn(1);
      Object.defineProperty(boom, 'rowCount', { enumerable: true, configurable: true, get() { throw sentinel; } });
      assert.throws(() => store.mergeTurns([boom], { direction: 'prime', generation: '2' }), error => error === sentinel);
    }, true],
  ];

  for (const [name, makeSeed, intervene, versionUnchanged] of arms) {
    test(`${name} on the parent invalidates the open candidate`, () => {
      const store = makeSeed();
      const versionBefore = store.diagnostics().versionSequence;
      const candidate = store.createCandidate();
      candidate.store.mergeTurns([turn(50, { noCursor: true })], { direction: 'prime', generation: '2' });
      assert.equal(candidate.isCurrent(), true, 'a branch-local write does not invalidate its own handle');

      intervene(store);
      if (versionUnchanged) {
        assert.equal(store.diagnostics().versionSequence, versionBefore,
          'this path never moves versionSequence, so the token cannot be the version counter');
      }
      const after = storeSnapshot(store);

      assert.equal(candidate.isCurrent(), false, 'the parent mutator attempt invalidated the candidate');
      assert.equal(candidate.commit(), false, 'a stale candidate cannot commit');
      assert.equal(candidate.store.diagnostics().lifecycle, 'disposed', 'the refused branch is terminal');
      assertBranchSealed(candidate.store, `${name}: refused branch`);
      assertStoreUnchanged(store, after, `${name}: parent not overwritten`);
    });
  }

  test('reads on the parent and the branch never invalidate a candidate', () => {
    const store = seedWorld();
    const candidate = store.createCandidate();
    store.diagnostics();
    store.turnWindow();
    store.turnWindow({ maxTurns: 1, anchorTurnId: 't00001' });
    store.turnById('t00001');
    store.turnIdForKey('a00001');
    store.oldestCursor();
    store.newestCursor();
    store.oldestOrdinal();
    store.hasOlder();
    store.hasNewer();
    store.atBeginning();
    candidate.store.diagnostics();
    candidate.store.turnWindow();
    candidate.store.turnById('t00001');
    candidate.store.oldestCursor();
    candidate.store.newestCursor();
    candidate.store.turnIdForKey('p00001');
    assert.equal(candidate.isCurrent(), true, 'pure reads leave the candidate current');
    assert.equal(candidate.commit(), true);
  });

  test('creating siblings is not a mutation, and the first commit invalidates the others', () => {
    const store = seedWorld();
    const before = storeSnapshot(store);
    const first = store.createCandidate();
    const second = store.createCandidate();
    const third = store.createCandidate();
    assert.equal(first.isCurrent(), true, 'creating another candidate cannot invalidate an open one');
    assert.equal(second.isCurrent(), true);
    assert.equal(third.isCurrent(), true);

    // A candidate that is abandoned instead of committed must not move the parent's token either --
    // this checks the parent itself, not just the other handles' diagnostics.
    const abandoned = store.createCandidate();
    abandoned.store.mergeTurns([turn(7)], { direction: 'prime', generation: '2' });
    assert.equal(abandoned.discard(), true);
    assertStoreUnchanged(store, before, 'abandoning a candidate');
    assert.equal(first.isCurrent(), true, 'a sibling discard is not a parent mutation');
    assert.equal(second.isCurrent(), true);
    assert.equal(third.isCurrent(), true);

    first.store.mergeTurns([{ ...turn(1), rowCount: 5 }], { direction: 'prime', generation: '2' });
    assert.equal(second.isCurrent(), true, 'a sibling branch write is not a parent mutation');

    assert.equal(first.commit(), true);
    assert.equal(store.turnById('t00001').rowCount, 5);
    for (const [label, candidate] of [['second', second], ['third', third]]) {
      assert.equal(candidate.isCurrent(), false, `${label} is stale after the first commit`);
      assert.equal(candidate.commit(), false, `${label} cannot commit`);
      assert.equal(candidate.store.diagnostics().lifecycle, 'disposed', `${label} is terminal`);
    }
    assert.equal(store.diagnostics().lifecycle, 'active');
  });
});

describe('candidate store: clone-before-write on nested containers', () => {
  test('branch writes never touch the parent prompt, entries, live parts or elision', () => {
    const long = 'The quick brown fox jumps over the lazy dog. '.repeat(6);
    const elided = {
      ...turn(2), rowCount: 9, byteCount: 90,
      elided: { count: 2, bytes: 40, entriesCursor: 't00002|00001b' },
      entries: [
        { kind: 'context_note', stableKey: 'n', provenance: 'x', text: 'kept note', createdAtMs: 30 },
        { kind: 'answer', stableKeys: ['z'], text: 'final answer', createdAtMs: 50, final: true, hiddenReasoningCount: 0 },
      ],
    };
    const store = make();
    store.mergeTurns([turn(1), elided, turn(3)], { direction: 'prime', generation: '2' });
    store.mergeLiveRow({ turnId: 't00001', stableKey: 'live-a', kind: 'assistant_progress', text: 'par', createdAtMs: 9000 });

    const parentTurn = store.turnById('t00001');
    const parentEntries = parentTurn.entries;
    const parentEntry = parentEntries[0];
    const parentKeys = parentEntry.stableKeys;
    const parentParts = parentEntry._liveParts;
    const parentPart = parentParts[0];
    const parentPrompt = parentTurn.prompt;
    const parentElidedTurn = store.turnById('t00002');
    const parentElidedEntries = parentElidedTurn.entries;
    const parentElision = parentElidedTurn.elided;
    const untouched = store.turnById('t00003');
    const before = storeSnapshot(store);

    assert.equal(parentEntry.text, 'answer 1\n\npar');
    assert.deepEqual(parentKeys, ['a00001', 'live-a']);
    assert.equal(parentPart.text, 'par');

    const candidate = store.createCandidate();
    const branch = candidate.store;

    // 1. a real streaming re-delivery of the same part key, 2. a longer same-run text under a new
    //    key, 3. hidden reasoning, 4. prompt hydration, 5. entries expansion with a same-time row.
    branch.mergeLiveRow({ turnId: 't00001', stableKey: 'live-a', kind: 'assistant_progress', text: 'partial text', createdAtMs: 9500 });
    branch.mergeLiveRow({ turnId: 't00001', stableKey: 's1', kind: 'assistant_progress', text: long, createdAtMs: 9600 });
    branch.mergeLiveRow({ turnId: 't00001', stableKey: 's2', kind: 'assistant_final', text: `${long}And the final sentence.`, createdAtMs: 9700 });
    branch.mergeLiveRow({ turnId: 't00001', stableKey: 'h1', kind: 'reasoning_hidden', text: '', createdAtMs: 9800 });
    assert.equal(branch.hydrateEntry('p00001', 'FULL PROMPT'), true);
    assert.equal(branch.expandEntries('nope', []), false);
    assert.equal(branch.expandEntries('t00002', [
      { kind: 'assistant_reasoning', stableKey: 'r', text: 'thinking', createdAtMs: 30 },
      { kind: 'answer', stableKeys: ['a'], text: 'early answer', createdAtMs: 40, final: false, hiddenReasoningCount: 0 },
    ]), true);

    const branchTurn = branch.turnById('t00001');
    const branchEntry = branchTurn.entries[0];
    assert.notEqual(branchTurn, parentTurn, 'the branch works on its own record');
    assert.notEqual(branchTurn.entries, parentEntries, 'a fresh entries array');
    assert.notEqual(branchEntry, parentEntry, 'a fresh entry');
    assert.notEqual(branchEntry.stableKeys, parentKeys, 'a fresh stable-key list');
    assert.notEqual(branchEntry._liveParts, parentParts, 'a fresh live-part list');
    assert.notEqual(branchEntry._liveParts[0], parentPart, 'a fresh live part');
    assert.notEqual(branchTurn.prompt, parentPrompt, 'a fresh prompt object');
    assert.equal(branchTurn.prompt.text, 'FULL PROMPT');
    assert.deepEqual(branchEntry.stableKeys, ['a00001', 'live-a', 's2'], 'the superseded part key was retired on the branch');
    assert.equal(branchEntry.text.split(long).length - 1, 1, 'the streamed text appears exactly once on the branch');
    assert.ok(branchEntry.text.endsWith('And the final sentence.'));
    assert.equal(branchEntry.hiddenReasoningCount, 1);
    assert.deepEqual(branch.turnById('t00002').entries.map(entry => entry.stableKey || entry.stableKeys[0]), ['r', 'n', 'a', 'z']);
    assert.equal(branch.turnById('t00002').elided, undefined);

    // The parent's nested containers and values are all exactly what they were.
    assert.equal(parentTurn.entries, parentEntries);
    assert.equal(parentEntry.text, 'answer 1\n\npar');
    assert.equal(parentEntry._liveParts, parentParts);
    assert.equal(parentPart.text, 'par');
    assert.equal(parentPart.key, 'live-a');
    assert.equal(parentEntry.stableKeys, parentKeys);
    assert.deepEqual(parentKeys, ['a00001', 'live-a']);
    assert.equal(parentEntry.hiddenReasoningCount, 0);
    assert.equal(parentTurn.prompt, parentPrompt);
    assert.equal(parentPrompt.text, 'prompt 1');
    assert.equal(parentElidedTurn.entries, parentElidedEntries);
    assert.equal(parentElidedTurn.elided, parentElision);
    assert.equal(parentElidedEntries.length, 2);
    assert.equal(store.turnById('t00002'), parentElidedTurn, 'the parent record itself is untouched');
    assertStoreUnchanged(store, before, 'before commit');

    const preparedOne = branch.turnById('t00001');
    const preparedTwo = branch.turnById('t00002');
    const preparedVersion = preparedOne.version;
    assert.equal(candidate.commit(), true);

    assert.equal(store.turnById('t00001'), preparedOne, 'the prepared record is adopted, not replayed');
    assert.equal(store.turnById('t00002'), preparedTwo);
    assert.equal(store.turnById('t00003'), untouched, 'the untouched oracle keeps its identity');
    assert.equal(store.turnById('t00001').version, preparedVersion);
    assert.equal(store.turnById('t00001').entries[0].text, branchEntry.text);
    assert.equal(store.turnById('t00001').entries[0].hiddenReasoningCount, 1);
    assert.equal(store.turnById('t00002').elided, undefined);
  });
});

describe('candidate store: full-state parity with an ordinary store', () => {
  function compareTimelines(expected, actual, label) {
    assert.deepEqual(actual.diagnostics(), expected.diagnostics(), `${label}: diagnostics`);
    assert.deepEqual(ids(actual.turnWindow()), ids(expected.turnWindow()), `${label}: window ids`);
    assert.equal(actual.oldestCursor(), expected.oldestCursor(), `${label}: oldest cursor`);
    assert.equal(actual.newestCursor(), expected.newestCursor(), `${label}: newest cursor`);
    assert.equal(actual.oldestOrdinal(), expected.oldestOrdinal(), `${label}: oldest ordinal`);
    assert.equal(actual.hasOlder(), expected.hasOlder(), `${label}: older verdict`);
    assert.equal(actual.hasNewer(), expected.hasNewer(), `${label}: newer verdict`);
    assert.equal(actual.atBeginning(), expected.atBeginning(), `${label}: beginning verdict`);
    for (const record of expected.turnWindow()) {
      const mirror = actual.turnById(record.turnId);
      assert.deepEqual(mirror, record, `${label}: ${record.turnId} record and version`);
    }
  }

  test('a committed candidate matches an independent store that applied the same real sequence', (t) => {
    // The clock is mocked so both timelines see the SAME Date; this is a state comparison, never an
    // elapsed-time assertion, and node:test owns the timer lifecycle. The mock is advanced by one
    // fixed step AFTER the fork so that promotion of lastSuccessAt is observable: with a single
    // constant instant, a commit that never promoted the field would still read as equal.
    const PRELUDE_NOW = 1_760_000_000_000;
    const ACTING_NOW = PRELUDE_NOW + 1000;
    t.mock.timers.enable({ apis: ['Date'], now: PRELUDE_NOW });
    const direct = make({ maxResidentTurns: 4 });
    const staged = make({ maxResidentTurns: 4 });
    // The fork must inherit NON-ZERO counters, otherwise "the branch copied the whole state" is
    // unprovable. Both normal stores get the same real prelude BEFORE the candidate is created:
    // five turns under a cap of four (a real eviction), an unkeyed human prompt (no turnId and no
    // stableKey, so `newProvisionalTurn` reads the private provisional sequence and
    // `provisionalSortKey()` advances it), a full generation reset, then a contiguous served run.
    const prelude = store => {
      store.mergeTurns(range(1, 5), { direction: 'prime', generation: '1', hasOlder: false, hasNewer: false, turnCount: 7 });
      store.mergeLiveRow({ kind: 'user_prompt', provenance: 'human', text: 'unkeyed before the fork', createdAtMs: 1000 });
      store.resetGeneration();
      store.mergeTurns([turn(10), turn(11)], { direction: 'prime', generation: '2', hasOlder: false, hasNewer: true, turnCount: 40 });
    };
    prelude(direct);
    prelude(staged);
    assert.deepEqual(staged.diagnostics(), direct.diagnostics(), 'the prelude is deterministic on both stores');
    assert.equal(direct.diagnostics().lastSuccessAt, PRELUDE_NOW, 'the prelude wrote at the first constant');
    const preludeEvicted = direct.diagnostics().evictedTurnCount;
    const preludeResets = direct.diagnostics().generationResetCount;
    assert.ok(preludeEvicted > 0, 'the prelude really evicted');
    assert.ok(preludeResets > 0, 'the prelude really reset a generation');
    assert.ok(direct.diagnostics().versionSequence > 0, 'the prelude really wrote records');

    // Fork only now, so the branch starts from that non-zero state, then advance the SAME mock clock.
    const candidate = staged.createCandidate();
    const parentOldTimestamp = staged.diagnostics().lastSuccessAt;
    assert.equal(parentOldTimestamp, PRELUDE_NOW);
    t.mock.timers.setTime(ACTING_NOW);
    const acting = [direct, candidate.store];
    const elided = () => ({
      ...turn(4, { noCursor: true }), rowCount: 12, byteCount: 120,
      elided: { count: 2, bytes: 40, entriesCursor: 't00004|00001b' },
      entries: [
        { kind: 'context_note', stableKey: 'n4', provenance: 'x', text: 'kept note', createdAtMs: 30 },
        { kind: 'answer', stableKeys: ['z4'], text: 'final answer', createdAtMs: 50, final: true, hiddenReasoningCount: 0 },
      ],
    });
    const apply = fn => { for (const store of acting) fn(store); };

    apply(store => store.mergeTurns([turn(1), turn(2, { noCursor: true }), turn(3), elided()], {
      direction: 'prime', generation: '2', olderCursor: 'fb01|t00001|2', newerCursor: 'fb04|t00004|2',
      hasOlder: false, hasNewer: true, turnCount: 40,
    }));
    apply(store => store.expandEntries('t00004', [
      { kind: 'assistant_reasoning', stableKey: 'r4', text: 'thinking', createdAtMs: 30 },
      { kind: 'answer', stableKeys: ['a4'], text: 'early answer', createdAtMs: 40, final: false, hiddenReasoningCount: 0 },
    ]));
    apply(store => store.hydrateEntry('a00001', 'FULL 1'));
    apply(store => store.mergeLiveRow({ turnId: 't00003', stableKey: 'p-live', kind: 'assistant_progress', text: 'streamed', createdAtMs: 9000 }));
    apply(store => store.mergeLiveRow({ turnId: '', stableKey: 'q-live', kind: 'user_prompt', provenance: 'human', text: 'next question', createdAtMs: 5000 }));
    apply(store => store.mergeTurns(range(5, 7), { direction: 'prime', generation: '2' }));
    assert.equal(direct.diagnostics().turnCount, 40, 'the page verdict survived the eviction');
    assert.equal(direct.diagnostics().evictedTurnCount, preludeEvicted + 4, 'four more evictions on top of the prelude');
    assert.equal(direct.diagnostics().provisionalCount, 1, 'the live turn was not evicted with the served run');
    apply(store => store.resetGeneration());
    apply(store => store.mergeTurns([turn(0)], { direction: 'prime', generation: '3' }));
    apply(store => store.mergeLiveRow({ turnId: 't00000', stableKey: 'h0', kind: 'reasoning_hidden', text: '', createdAtMs: 9100 }));
    apply(store => store.mergeTurns([{ ...turn(0), rowCount: 4, endedAtMs: 3000 }], { direction: 'prime', generation: '3' }));
    apply(store => store.mergeLiveRow({ turnId: '', stableKey: 'z-live', kind: 'user_prompt', provenance: 'human', text: 'another', createdAtMs: 9200 }));

    // The branch really moved the clock; the parent did not, and still holds its pre-fork timestamp.
    assert.equal(candidate.store.diagnostics().lastSuccessAt, ACTING_NOW, 'the branch wrote at the advanced instant');
    assert.equal(staged.diagnostics().lastSuccessAt, parentOldTimestamp, 'the parent kept its old timestamp before commit');

    compareTimelines(direct, candidate.store, 'branch vs direct');

    const window = candidate.store.turnWindow();
    assert.equal(window.length, 2);
    assert.equal(window[0].turnId, 't00000');
    assert.equal(window[0].version, 3, 'a re-served changed row bumps the version exactly once');
    assert.equal(window[1].provisional, true, 'a live turn sorts after the newest served turn');
    assert.equal(candidate.store.diagnostics().provisionalCount, 1);

    assert.equal(candidate.commit(), true);
    compareTimelines(direct, staged, 'committed parent vs direct');
    assert.equal(staged.diagnostics().evictedTurnCount, preludeEvicted + 4, 'the inherited eviction count survived and grew');
    assert.equal(staged.diagnostics().generationResetCount, preludeResets + 1, 'the inherited reset count survived and grew');
    assert.equal(staged.diagnostics().turnCount, null, 'clearAll() dropped the page count and no later page restated it');
    assert.equal(staged.diagnostics().lastSuccessAt, ACTING_NOW, 'the commit promoted the branch timestamp');
    assert.equal(direct.diagnostics().lastSuccessAt, ACTING_NOW, 'the independent store wrote at the same instant');

    // The private provisional sequence has no public field, so observe it through a REAL unkeyed
    // human prompt: its generated turnId embeds the sequence value. If the commit had dropped the
    // inherited sequence the two stores would mint different ids here.
    const directTurnId = direct.mergeLiveRow({ kind: 'user_prompt', provenance: 'human', text: 'carry forward', createdAtMs: 9300 }).turnId;
    const stagedTurnId = staged.mergeLiveRow({ kind: 'user_prompt', provenance: 'human', text: 'carry forward', createdAtMs: 9300 }).turnId;
    assert.match(directTurnId, /^live:\d+$/, 'an unkeyed prompt is named from the provisional sequence');
    assert.equal(stagedTurnId, directTurnId, 'the provisional sequence carried across the commit');
    compareTimelines(direct, staged, 'after the carry-forward prompt');
  });
});

describe('candidate store: reentrant and throwing inputs', () => {
  test('an incoming accessor that mutates the parent during a branch merge makes the candidate stale', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2' });
    const candidate = store.createCandidate();

    let reads = 0;
    let parentMutations = 0;
    const reentrant = turn(9);
    Object.defineProperty(reentrant, 'rowCount', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        if (!parentMutations) {
          parentMutations += 1;
          store.mergeLiveRow({ turnId: 't00003', stableKey: 'reentrant', kind: 'assistant_progress', text: 'parent moved', createdAtMs: 9500 });
        }
        return 2;
      },
    });

    candidate.store.mergeTurns([reentrant], { direction: 'prime', generation: '2' });

    assert.equal(parentMutations, 1, 'the accessor reached the real parent mutator exactly once');
    assert.ok(reads >= 1, 'the incoming accessor was actually exercised');
    const stored = candidate.store.turnById('t00009');
    assert.equal(stored.rowCount, 2);
    // "No recursive getter reuse": the branch keeps a plain value, never the caller's accessor.
    assert.equal(Object.getOwnPropertyDescriptor(stored, 'rowCount').get, undefined);
    assert.equal(store.turnById('t00003').entries[0].text, 'answer 3\n\nparent moved');

    const after = storeSnapshot(store);
    assert.equal(candidate.isCurrent(), false, 'the reentrant parent mutation invalidated the candidate');
    assert.equal(candidate.commit(), false, 'and the candidate refuses to publish over it');
    assertStoreUnchanged(store, after, 'reentrant');
  });

  test('a throwing input getter after real branch work propagates the exact sentinel and stays discardable', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2' });
    const before = storeSnapshot(store);
    const candidate = store.createCandidate();

    candidate.store.mergeTurns([turn(4)], { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(candidate.store.turnWindow()), ['t00001', 't00002', 't00003', 't00004'], 'real branch work landed first');

    const sentinel = new Error('the caller input refused to be read');
    const boom = turn(10);
    Object.defineProperty(boom, 'byteCount', { enumerable: true, configurable: true, get() { throw sentinel; } });

    assert.throws(() => candidate.store.mergeTurns([boom], { direction: 'prime', generation: '2' }),
      error => error === sentinel, 'the same Error object propagates; nothing swallows or rewraps it');
    assertStoreUnchanged(store, before, 'throwing getter');

    assert.equal(candidate.discard(), true);
    assert.equal(candidate.discard(), false);
    assertStoreUnchanged(store, before, 'after discard');
  });
});

describe('candidate store: closed branch, closed parent, API surface', () => {
  test('a branch disposed through the old API cannot commit and does not clear the parent', () => {
    const store = make();
    store.mergeTurns(range(1, 3), { direction: 'prime', generation: '2', hasOlder: false, hasNewer: true, turnCount: 8 });
    const before = storeSnapshot(store);
    const candidate = store.createCandidate();
    candidate.store.mergeTurns([turn(4)], { direction: 'prime', generation: '2' });

    candidate.store.dispose();
    assert.equal(candidate.store.diagnostics().lifecycle, 'disposed');
    assert.equal(candidate.store.turnById('t00004'), null, 'the disposed branch cleared only its own containers');
    assert.equal(candidate.isCurrent(), false, 'a disposed branch is not promotable');
    assert.equal(candidate.commit(), false, 'a disposed branch cannot commit');
    assertStoreUnchanged(store, before, 'branch dispose');
    assert.equal(store.diagnostics().lifecycle, 'active');

    store.mergeTurns([turn(4)], { direction: 'prime', generation: '2' });
    assert.deepEqual(ids(store.turnWindow()), ['t00001', 't00002', 't00003', 't00004'], 'the parent still merges');
  });

  test('createCandidate on a disposed store throws the existing disposed error', () => {
    const store = make();
    store.mergeTurns(range(1, 2), { direction: 'prime', generation: '2' });
    store.dispose();
    assert.throws(() => store.createCandidate(), DISPOSED_ERROR);
  });

  test('terminalizing a branch never clears the committed parent maps, cursors or content', () => {
    const store = make();
    store.mergeTurns([turn(1, { noCursor: true }), turn(2, { noCursor: true }), turn(3)], {
      direction: 'prime', generation: '2', olderCursor: 'fb01|t00001|2', newerCursor: 'fb03|t00003|2',
      hasOlder: false, hasNewer: true, turnCount: 8,
    });
    assert.equal(store.oldestCursor(), 'fb01|t00001|2');
    assert.equal(store.newestCursor(), '00003|a|t00003|7');

    const candidate = store.createCandidate();
    candidate.store.mergeTurns([turn(4, { noCursor: true })], { direction: 'prime', generation: '2', newerCursor: 'fb04|t00004|2' });
    assert.equal(candidate.commit(), true);
    const committed = storeSnapshot(store);

    candidate.store.dispose();
    candidate.store.dispose();
    assert.equal(candidate.store.diagnostics().lifecycle, 'disposed');
    assertStoreUnchanged(store, committed, 'terminal branch dispose');
    assert.deepEqual(ids(store.turnWindow()), ['t00001', 't00002', 't00003', 't00004']);
    assert.equal(store.oldestCursor(), 'fb01|t00001|2', 'the committed fallback map is the parent map now');
    assert.equal(store.newestCursor(), 'fb04|t00004|2');
  });

  test('the branch facade is the original sixteen methods with no nested createCandidate', () => {
    const store = make();
    const candidate = store.createCandidate();
    // The NORMAL store now carries createCandidate as well, so it exposes seventeen keys; the branch
    // facade keeps the original sixteen. Deriving the sixteen from the parent (rather than hardcoding
    // a list) is the point: the branch must not have a nested factory, and the parent must keep its own.
    const parentKeys = Object.keys(store).sort();
    assert.equal(parentKeys.length, 17, 'the normal store adds createCandidate to the original sixteen');
    assert.ok(parentKeys.includes('createCandidate'));
    const originalSixteen = parentKeys.filter(name => name !== 'createCandidate');
    assert.equal(originalSixteen.length, 16);

    const branchKeys = Object.keys(candidate.store).sort();
    assert.equal(branchKeys.length, 16, 'the branch facade keeps the original sixteen');
    assert.deepEqual(branchKeys, originalSixteen);
    assert.equal(typeof candidate.store.createCandidate, 'undefined', 'no nested candidate factory');

    assert.deepEqual(Object.keys(candidate).sort(), ['commit', 'discard', 'isCurrent', 'store'], 'the handle has exactly four keys');
    for (const name of ['isCurrent', 'commit', 'discard']) {
      assert.equal(typeof candidate[name], 'function', `handle.${name} is a function`);
    }
    assert.equal(typeof candidate.store, 'object');
    assert.ok(Object.isFrozen(candidate), 'the handle itself is frozen');
  });

  test('a fresh branch reads exactly what its parent reads and borrows the untouched records', () => {
    const store = make();
    // The FIRST and LAST turns carry no cursor of their own, so both edge addresses can only come
    // from the page-remembered fallback maps; the two middle turns keep their own cursors. A branch
    // that copied only the turns map would resolve a null edge here.
    store.mergeTurns([turn(1, { noCursor: true }), turn(2), turn(3), turn(4, { noCursor: true })], {
      direction: 'prime', generation: '2', olderCursor: 'fb01|t00001|2', newerCursor: 'fb04|t00004|2',
      hasOlder: false, hasNewer: true, turnCount: 9,
    });
    assert.equal(store.oldestCursor(), 'fb01|t00001|2', 'the parent older edge is the page fallback');
    assert.equal(store.newestCursor(), 'fb04|t00004|2', 'the parent newer edge is the page fallback');

    store.mergeLiveRow({ turnId: 't00004', stableKey: 'x4', kind: 'assistant_progress', text: 'tail', createdAtMs: 9000 });
    assert.equal(store.turnById('t00004').cursor, undefined, 'a real live fold never mints a turn cursor');
    assert.equal(store.oldestCursor(), 'fb01|t00001|2');
    assert.equal(store.newestCursor(), 'fb04|t00004|2');

    const candidate = store.createCandidate();
    const branch = candidate.store;
    assert.deepEqual(branch.diagnostics(), store.diagnostics());
    assert.deepEqual(ids(branch.turnWindow()), ids(store.turnWindow()));
    assert.deepEqual(
      ids(branch.turnWindow({ maxTurns: 2, anchorTurnId: 't00002' })),
      ids(store.turnWindow({ maxTurns: 2, anchorTurnId: 't00002' })),
    );
    assert.equal(branch.oldestCursor(), store.oldestCursor(), 'a fresh branch reads the parent older edge');
    assert.equal(branch.oldestCursor(), 'fb01|t00001|2', 'the copied older-edge fallback map seeds the branch');
    assert.equal(branch.newestCursor(), store.newestCursor(), 'a fresh branch reads the parent newer edge');
    assert.equal(branch.newestCursor(), 'fb04|t00004|2', 'the copied newer-edge fallback map seeds the branch');
    assert.equal(branch.oldestOrdinal(), store.oldestOrdinal());
    assert.equal(branch.hasOlder(), store.hasOlder());
    assert.equal(branch.hasNewer(), store.hasNewer());
    assert.equal(branch.atBeginning(), store.atBeginning());
    assert.equal(branch.turnIdForKey('p00002'), 't00002');
    assert.equal(branch.turnIdForKey('nope'), null);
    assert.equal(branch.turnById('t00001'), store.turnById('t00001'), 'an untouched record is borrowed, not copied');
    assert.equal(candidate.isCurrent(), true);
  });
});

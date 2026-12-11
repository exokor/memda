'use strict';

// Regression: _composeCodexRolloutResp fetched the FULL CODEX_ROLLOUT_HISTORY_MSG_CAP window of
// messages (1000 rows, after getMessagesPage's internal clamp) and rendered every one of them — then
// _capHistoryAnsiLines threw away everything but the last `lineCap` lines. Measured on the live
// primary's real sessions: 1000 messages render to ~10-12k lines, of which the cap keeps 1000. Over
// 90% of the work was discarded.
//
// And it is not cheap work. The fetch is 1000 text blobs read SYNCHRONOUSLY on the event loop —
// 344ms on the live primary (I/O-bound, not CPU-bound). The render key embeds the row count, so for
// any codex session actively appending rows this was a cache MISS on EVERY snapshot.
//
// The fix renders only the newest messages the cap can actually consume, growing the window until
// the render fills the cap. The invariant that makes it safe — and what these tests pin — is that
// the CAPPED OUTPUT IS BYTE-IDENTICAL to what the full fetch produced. That holds because both
// renderers are concatenative over messages: the last N lines of render(all) equal the last N lines
// of render(suffix) as soon as render(suffix) yields >= N lines.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { getMessagesPage } = require('../lib/session-messages-page');
const { renderCodexHistoryAnsi } = require('../lib/codex-history-terminal-renderer');
const { renderClaudeHistoryMessages: renderClaudeHistoryAnsi } = require('../lib/claude-transcript-terminal-renderer');
const { capHistoryAnsiLines } = require('../lib/codex-rollout-snapshot');
const { renderRolloutHistoryTail } = require('../lib/rollout-history-render');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');

const MSG_CAP = 1500;          // CODEX_ROLLOUT_HISTORY_MSG_CAP
const PAGE_ROW_CLAMP = 1000;   // getMessagesPage clamps its limit to this
const COLS = 120;

function loadRenderRolloutHistoryTail(db, counters) {
  return ({ lookupId, agentType, cols, cliVersion, lineCap, seedMsgs = 0 }) =>
    renderRolloutHistoryTail({
      db,
      rowSourceId: lookupId,
      agentType,
      cols,
      cliVersion,
      lineCap,
      seedMsgs,
      minSeedMessages: 256,
      maxMessages: PAGE_ROW_CLAMP,
      getPage: (conn, opts) => {
        counters.calls += 1;
        const page = getMessagesPage(conn, opts);
        counters.rows += page.messages.length;
        if (Array.isArray(counters.pages)) counters.pages.push(page.messages);
        return page;
      },
    });
}

// Conversation-view: the legacy `session_message_rows` table these two
// seeders used to write into is retired (v23 dropped it; db.js refuses its DDL) --
// lib/session-messages-page.js's getMessagesPage now reads v2 only. Both seeders build v2
// items instead; ordering here is controlled entirely by `positionKey` (v2's ORDER BY), so
// the two seeders no longer need to differ in their timestamp shape the way the legacy
// minute-cycling vs strictly-increasing distinction required -- kept as two functions only
// so each test site's intent stays self-documenting.
function _seedV2Session(db, sessionId, count, { msPerRow = 1 } = {}) {
  const items = Array.from({ length: count }, (_, i) => {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    const body = Array.from({ length: 4 }, (_, l) => `line ${l} of message ${i} ${'x'.repeat(40)}`).join('\n');
    return {
      stableKey: `${sessionId}:${i}`,
      sessionId,
      turnId: `turn-${Math.floor(i / 2)}`,
      kind: role === 'user' ? 'user_prompt' : 'assistant_final',
      provenance: role === 'user' ? 'human' : '',
      text: `message ${i}\n${body}`,
      provider: 'memda',
      model: null,
      createdAtMs: 1_752_364_800_000 + i * msPerRow,
      positionKey: `pos-${String(i).padStart(8, '0')}`,
    };
  });
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `memda:${sessionId}`,
      provider: 'memda',
      sourceFingerprint: `fingerprint:${sessionId}`,
      byteOffset: count,
      sourceSize: count,
      parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: sessionId,
    nowMs: 1_752_364_800_000 + count * msPerRow,
  });
}

// Messages shaped like a real transcript: multi-line, so the render produces many lines per message
// (that ratio is exactly what makes the old full-window fetch wasteful).
function seedSession(db, sessionId, count) {
  _seedV2Session(db, sessionId, count);
}

// Same shape as seedSession; kept as a separate name only because the offset-partition
// test's docstring below still describes it as "monotonic" -- v2's positionKey ordering is
// always monotonic in insertion order regardless, so both seeders are equivalent now.
function seedSessionMonotonic(db, sessionId, count) {
  _seedV2Session(db, sessionId, count, { msPerRow: 1000 });
}

// What the OLD code did: one shot for the whole window, render it all, then cap.
function oldPath(db, sessionId, renderer, lineCap) {
  const page = getMessagesPage(db, { sessionId, offset: 0, limit: MSG_CAP });
  const rendered = renderer(page.messages, { cols: COLS, cliVersion: '' });
  return {
    capped: capHistoryAnsiLines(rendered.ansi, lineCap, { spans: rendered.messageSpans }),
    fetchedRows: page.messages.length,
  };
}

let tmp;
let db;

test.before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rollout-tail-')));
  db = new Database(path.join(tmp, 'rows.db'));
  ensureConversationStoreV2(db);
});

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});

for (const [agentType, renderer] of [['codex', renderCodexHistoryAnsi], ['claude', renderClaudeHistoryAnsi]]) {
  test(`${agentType}: the capped history is byte-identical to the full-window render`, () => {
    const sessionId = `s-${agentType}-identical`;
    seedSession(db, sessionId, 900);
    const lineCap = 1000;

    const counters = { calls: 0, rows: 0 };
    const fn = loadRenderRolloutHistoryTail(db, counters);
    const result = fn({ lookupId: sessionId, agentType, cols: COLS, cliVersion: '', lineCap });

    const old = oldPath(db, sessionId, renderer, lineCap);

    // THE safety invariant. Not "close enough" — the exact same bytes go to xterm.
    assert.equal(result.ansi, old.capped.ansi, 'capped ANSI must be byte-identical to the old full render');
    assert.equal(result.lineCount, old.capped.lineCount);
    assert.equal(result.capped, old.capped.capped);
    assert.equal(result.elidedMessages, old.capped.elidedMessages);
    assert.ok(Array.isArray(result.spans), 'adjusted message spans are propagated');

    // And the point of the exercise: we touched far fewer rows to produce those identical bytes.
    assert.ok(
      counters.rows < old.fetchedRows,
      `must fetch fewer rows than the old full window: ${counters.rows} vs ${old.fetchedRows}`,
    );
    assert.ok(result.rowMessages < old.fetchedRows, 'and render fewer messages');
  });
}

test('a session shorter than the seed window is fetched whole and is identical', () => {
  const sessionId = 's-short';
  seedSession(db, sessionId, 12);
  const lineCap = 1000;

  const counters = { calls: 0, rows: 0 };
  const fn = loadRenderRolloutHistoryTail(db, counters);
  const result = fn({ lookupId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap });

  assert.equal(result.rowMessages, 12, 'the whole (short) conversation is rendered');
  const old = oldPath(db, sessionId, renderCodexHistoryAnsi, lineCap);
  assert.equal(result.ansi, old.capped.ansi, 'a conversation too short to fill the cap renders exactly as before');
  assert.equal(result.elidedMessages, 0);
  assert.ok(result.spans.length > 0, 'short renders still expose their message spans');
});

test('message-aligned rollout cap returns a within-cap marker and adjusted spans', () => {
  const sessionId = 's-message-aligned';
  seedSession(db, sessionId, 20);

  const counters = { calls: 0, rows: 0 };
  const fn = loadRenderRolloutHistoryTail(db, counters);
  const result = fn({
    lookupId: sessionId,
    agentType: 'codex',
    cols: COLS,
    cliVersion: '',
    lineCap: 12,
  });
  const plain = result.ansi.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

  assert.equal(result.capped, true);
  assert.ok(result.lineCount <= 12, 'rollout tail honors the hard ceiling');
  assert.ok(result.elidedMessages > 0);
  assert.match(plain, /^… \d+ messages? elided \(full transcript in Conversation\)\r\n/);
  assert.ok(result.spans.length > 0);
  assert.equal(result.spans[0].startLine, 1, 'first retained message begins after the marker');
  assert.equal(result.spans.at(-1).endLine, result.lineCount);
});

test('a render that can never fill the cap still walks back to the full window', () => {
  // The dangerous case for a "just fetch the tail" shortcut: the cap is so large that no suffix
  // fills it. The loop must keep reaching back until the conversation is exhausted (or the message
  // ceiling is hit), or history would silently go MISSING.
  const sessionId = 's-reflow';
  seedSession(db, sessionId, 400);
  const lineCap = 5000; // CODEX_ROLLOUT_HISTORY_REFLOW_MAX_LINES

  const counters = { calls: 0, rows: 0 };
  const fn = loadRenderRolloutHistoryTail(db, counters);
  const result = fn({ lookupId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap });

  assert.equal(result.rowMessages, 400, 'walked back to the entire conversation');
  const old = oldPath(db, sessionId, renderCodexHistoryAnsi, lineCap);
  assert.equal(result.ansi, old.capped.ansi, 'identical under a reflow-sized cap');
  assert.ok(counters.calls > 1, 'and it took more than one page to get there');
});

test('the growing window never overlaps or skips a message', () => {
  // getMessagesPage's offset is newest-first, so successive pages must tile the tail exactly. An
  // off-by-one here would duplicate or drop a message in the rendered scrollback — the class of bug
  // that produced duplicated/missing history before.
  const sessionId = 's-tiling';
  seedSession(db, sessionId, 700);

  const counters = { calls: 0, rows: 0, pages: [] };
  const fn = loadRenderRolloutHistoryTail(db, counters);
  const result = fn({ lookupId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap: 5000 });

  assert.ok(counters.calls > 1, 'precondition: the window actually grew across multiple pages');
  const indices = counters.pages.flat().map((m) => Number(String(m.text).match(/^message (\d+)/)[1])).sort((a, b) => a - b);
  const expected = Array.from({ length: result.rowMessages }, (_, i) => 700 - result.rowMessages + i);
  assert.deepEqual(indices, expected, 'fetched pages tile the contiguous newest tail, with no dups or gaps');
});

test('the adaptive seed converges to one page + one render, and a bad hint stays correct', () => {
  // Messages differ wildly in lines-per-message (measured on the primary: ~11 for codex, as few as
  // ~1.5 for claude), so a fixed seed either over-fetches or forces extra grow passes. The seed hint
  // carries the previous render's observed ratio. It is only a hint: these assertions pin that a
  // WRONG hint (in either direction) still produces byte-identical output.
  const sessionId = 's-seed';
  seedSession(db, sessionId, 900);
  const lineCap = 1000;
  const args = { lookupId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap };

  const cold = { calls: 0, rows: 0 };
  const fnCold = loadRenderRolloutHistoryTail(db, cold);
  const first = fnCold({ ...args, seedMsgs: 0 });
  const nextSeed = first.nextSeed;
  const baseline = first.ansi;

  // Warm: the hint from that render should land it in a single page and a single render.
  const warm = { calls: 0, rows: 0 };
  const fnWarm = loadRenderRolloutHistoryTail(db, warm);
  const second = fnWarm({ ...args, seedMsgs: nextSeed });
  assert.equal(warm.calls, 1, 'a good hint means exactly one page fetch');
  assert.equal(
    second.ansi, baseline,
    'and the seeded render is byte-identical',
  );

  // A hint that is far too SMALL must still grow to fill the cap.
  const small = { calls: 0, rows: 0 };
  const fnSmall = loadRenderRolloutHistoryTail(db, small);
  const third = fnSmall({ ...args, seedMsgs: 1 });
  assert.equal(
    third.ansi, baseline,
    'an under-sized hint costs a pass, never correctness',
  );

  // A hint that is far too LARGE must not change the output either (just over-fetch).
  const big = { calls: 0, rows: 0 };
  const fnBig = loadRenderRolloutHistoryTail(db, big);
  const fourth = fnBig({ ...args, seedMsgs: 100000 });
  assert.equal(
    fourth.ansi, baseline,
    'an over-sized hint over-fetches but renders identically',
  );
});

test('the message ceiling matches what the old single-shot call actually fetched', () => {
  // getMessagesPage clamps its limit to 1000, so the old call with MSG_CAP=1500 only ever saw 1000
  // messages. Paging could otherwise reach FURTHER back than the old code ever did and lengthen the
  // history. This keeps it a pure perf change.
  const sessionId = 's-ceiling';
  seedSession(db, sessionId, 1200);

  const counters = { calls: 0, rows: 0 };
  const fn = loadRenderRolloutHistoryTail(db, counters);
  const result = fn({ lookupId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap: 1e9 });

  assert.equal(result.rowMessages, PAGE_ROW_CLAMP, 'never reaches back further than the old path did');
  assert.equal(oldPath(db, sessionId, renderCodexHistoryAnsi, 1e9).fetchedRows, PAGE_ROW_CLAMP, 'which is what the old path fetched');
});

test('the elision marker reports the uncapped durable row total', () => {
  const messages = [
    { role: 'user', text: 'newer prompt\nline two', timestamp: '2026-07-13T00:00:01Z' },
    { role: 'assistant', text: 'newer answer\nline two', timestamp: '2026-07-13T00:00:02Z' },
  ];
  const result = renderRolloutHistoryTail({
    db: null,
    rowSourceId: 'large-session',
    agentType: 'codex',
    cols: COLS,
    lineCap: 2,
    minSeedMessages: 2,
    maxMessages: 1000,
    getPage: () => ({ messages, total: 2000 }),
  });

  assert.ok(result.elidedMessages >= 1998,
    `the marker must include rows outside the render ceiling, got ${result.elidedMessages}`);
});

test('the elision marker grounds on rowBaseCount, not a smaller render-window total', () => {
  // The real ~50x undercount: the page
  // store renderRolloutHistoryTail reads from (getMessagesPage) can be an aggregated/
  // collapsed view -- e.g. v2 conversation turns -- with a far smaller `total` than the
  // granular session_message_rows depth server.js threads through as rowBaseCount
  // (server.js's _codexRowHistoryBase, ~48377). Fixture: true store depth 32042, this
  // render's window rendered all 370 fetched messages whole (nothing trimmed by the line
  // budget) -- the marker must read 32042 - 370 = 31672, not 370 - 370 = 0.
  const messages = Array.from({ length: 370 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `message ${i}`,
    timestamp: '2026-07-13T00:00:00Z',
  }));
  const result = renderRolloutHistoryTail({
    db: null,
    rowSourceId: 'large-session',
    agentType: 'codex',
    cols: COLS,
    lineCap: 50000,
    minSeedMessages: 370,
    maxMessages: 370,
    // Deliberately a much smaller total than rowBaseCount, as a collapsed store would
    // report -- proves the fix does not fall back to this when rowBaseCount is supplied.
    getPage: () => ({ messages, total: 370 }),
    rowBaseCount: 32042,
  });
  const plain = result.ansi.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

  assert.equal(result.rowMessages, 370, 'entire fixture window rendered (nothing trimmed by the line budget)');
  assert.equal(result.elidedMessages, 31672, '32042 (rowBaseCount) - 370 (rendered) = 31672');
  assert.match(plain, /^… 31672 messages elided \(full transcript in Conversation\)\r\n/);
});

// `fromMessageOffset` lets the backward pager start its
// walk somewhere other than the tail, so /api/session/:id/history-window can page OLDER
// rendered windows on demand. The invariant that matters: consecutive windows
// (each one's beforeMessageOffset chained from the previous window's toMessageOffset)
// must partition the message space exactly -- no message rendered twice, no message
// skipped -- because the client stitches window N+1 directly onto window N.
test('fromMessageOffset windows partition the message space exactly', () => {
  const sessionId = 's-window-partition';
  seedSessionMonotonic(db, sessionId, 500);
  const lineCap = 1e9; // never trims -- makes "which messages landed in this window" exact
  const WINDOW_MSGS = 200; // < 500 seeded, so window 1 does NOT walk back to the full history

  // Instrumented getPage: records the exact message_index set fetched, independent of the
  // renderer's own screen/cursor behavior (the codex renderer emulates a terminal and can
  // legitimately overwrite/reorder how message text lands in the ANSI stream, so asserting
  // on rendered bytes for a purely offset-math invariant would be testing the wrong layer).
  const fetchedIndices = (result) => new Set(
    result.pages.flat().map((m) => Number((m.text || '').match(/^message (\d+)/)[1])),
  );
  const makeGetPage = (pages) => (conn, opts) => {
    const page = getMessagesPage(conn, opts);
    pages.push(page.messages);
    return page;
  };

  // Window 1: the tail (fromMessageOffset defaults to 0), bounded to WINDOW_MSGS by the
  // message ceiling (not the line cap) so the window boundary is deterministic.
  const pages1 = [];
  const w1 = renderRolloutHistoryTail({
    db, rowSourceId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap,
    minSeedMessages: WINDOW_MSGS, maxMessages: WINDOW_MSGS, seedMsgs: WINDOW_MSGS,
    getPage: makeGetPage(pages1),
  });
  assert.equal(w1.fromMessageOffset, 0);
  assert.equal(w1.toMessageOffset, WINDOW_MSGS);
  assert.equal(w1.rowMessages, WINDOW_MSGS);
  const idx1 = fetchedIndices({ pages: pages1 });
  assert.deepEqual([...idx1].sort((a, b) => a - b), Array.from({ length: 200 }, (_, i) => 300 + i),
    'window 1 (the tail) must be exactly the newest 200 messages: 300..499');

  // Window 2 chains from window 1's toMessageOffset -- must not overlap or skip.
  const pages2 = [];
  const w2 = renderRolloutHistoryTail({
    db, rowSourceId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap,
    minSeedMessages: WINDOW_MSGS, maxMessages: WINDOW_MSGS, seedMsgs: WINDOW_MSGS,
    fromMessageOffset: w1.toMessageOffset,
    getPage: makeGetPage(pages2),
  });
  assert.equal(w2.fromMessageOffset, w1.toMessageOffset, 'window 2 starts exactly where window 1 ended');
  assert.equal(w2.toMessageOffset, 2 * WINDOW_MSGS);
  const idx2 = fetchedIndices({ pages: pages2 });
  assert.deepEqual([...idx2].sort((a, b) => a - b), Array.from({ length: 200 }, (_, i) => 100 + i),
    'window 2 must be exactly the next-older 200 messages: 100..299 -- no overlap, no hole with window 1');

  for (const i of idx2) assert.ok(!idx1.has(i), `message ${i} fetched in both windows (overlap)`);
  assert.equal(Math.max(...idx2), Math.min(...idx1) - 1, 'no hole: window 2 must end exactly where window 1 begins');

  // Failability proof: off-by-one the chained offset (as if toMessageOffset were computed
  // without the baseOffset term) reproduces an overlap, so this test is not vacuous.
  const pagesOffByOne = [];
  renderRolloutHistoryTail({
    db, rowSourceId: sessionId, agentType: 'codex', cols: COLS, cliVersion: '', lineCap,
    minSeedMessages: WINDOW_MSGS, maxMessages: WINDOW_MSGS, seedMsgs: WINDOW_MSGS,
    fromMessageOffset: w1.rowMessages - 1, // one short of the true toMessageOffset
    getPage: makeGetPage(pagesOffByOne),
  });
  const idxOffByOne = fetchedIndices({ pages: pagesOffByOne });
  const overlap = [...idxOffByOne].some((i) => idx1.has(i));
  assert.ok(overlap, 'sanity: the off-by-one offset DOES reproduce an overlap, proving the exact-offset assertion above is meaningful');
});

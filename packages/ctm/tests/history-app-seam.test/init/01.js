'use strict';
// @test-inputs: ../../../public/**/*.js ../../../public/**/*.html ../../../public/**/*.css ../../../bin/*.js
const S = require('../state');
const pwithFetch = require('../parts/01-with-fetch');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const RETIRED_SYMBOLS = /noteContinuousFrame|liveContentChanged|composerStartRow|_continuousLiveLines|liveUpdated|composeContinuous|stepContinuous|wheelStepsForContinuous|keydownContinuous|continuousTotalRows|_continuousRow|_continuousBandPx|_continuousEntryRows|translate3d\(|_virtualSlot|Pages\.needs\(|needs\(model|followLiveSeam|scheduleSeamFollow|_seamDirty|_seamRecuts|alignTranscriptToLive|cutSeamBody|seamOffset|seamVotes|seamAligned|transcriptLiveBehind|transcriptLive\b|paintedSeg|notShownAgain|lowerUnexplained|pinnedOnly|parkedScreenBack|PARK_MAX_MS/;



// Coverage for the continuous reader's seam: the one function every page-0 landing goes through (landSeamPage), which
// joins the newest transcript page to the painted rows and the live screen BY PROOF (findJoin in history-painted-rows.js
// is pure and unit-tested in tests/history-painted-rows.test.js), the retry ladder, rejoin, and the prefetch / entry
// rules that feed the landing.







S.Lane = require('../../../lib/claude-transcript-file-window');
S.HistoryAppSeam = require('../../../public/js/history-app-seam');
S.HistoryPageFetch = require('../../../public/js/history-page-fetch');
{ const __split_t = S.HistoryAppSeam; S.renderTranscript = __split_t.renderTranscript; S.prefetchContinuousPage = __split_t.prefetchContinuousPage; S.resetContinuous = __split_t.resetContinuous; S.landSeamPage = __split_t.landSeamPage; }
S.Pages = require('../../../public/js/history-transcript-pages');
S.HistorySegments = require('../../../public/js/history-segments');

// Objects built inside the vm context have a different Object.prototype: compare them as plain JSON.
S.plain = (v) => JSON.parse(JSON.stringify(v));

// A live pane: container > .ctm-term-scroller (fake browser scroll clamping) > .xterm.
// `c` is a Controller stand-in with just the members mountScroller/renderTranscript/exit touch.
S.paneOwners = new WeakMap();

test('native normal-buffer hover does not prefetch or mutate continuous-prefetch state', async () => {
  const { c } = pwithFetch.prefetchController();
  await pwithFetch.withFetchStub(async (requests) => {
    assert.equal(S.prefetchContinuousPage(c), false);
    assert.equal(requests.length, 0);
    assert.equal(c._continuousPrefetchInFlight, false);
    assert.deepEqual(c._continuousPrefetchBody, { preserved: true });
  });
});

test('continuous prefetch admits canonical app-view facts and preserves its fetch lifecycle', async () => {
  for (const { name, buffer, session } of [
    {
      name: 'actual alternate buffer with a proven mouse',
      buffer: { type: 'alternate', baseY: 0, viewportY: 0 },
      session: { agentType: 'codex', _tuiAppMouse: true, _tuiMouseEnc: 'SGR' },
    },
    {
      name: 'server-alt composed normal buffer at the live tail',
      buffer: { type: 'normal', baseY: 120, viewportY: 120 },
      session: { agentType: 'claude', _tuiAltScreen: true, _tuiAppMouse: true, _tuiMouseEnc: 'SGR' },
    },
  ]) {
    const { c, session: liveSession } = pwithFetch.prefetchController({ buffer, session });
    await pwithFetch.withFetchStub(async (requests) => {
      assert.equal(S.prefetchContinuousPage(c), true, name);
      assert.equal(S.prefetchContinuousPage(c), false, name + ' stays single-flight');
      assert.equal(requests.length, 1, name);
      assert.equal(requests[0].url, '/api/session/preflight/history-window?cursor=null&rows=12&direction=older');
      assert.deepEqual(requests[0].options, { credentials: 'same-origin' });
      await c._continuousPrefetchPromise;
      assert.equal(c._continuousPrefetchInFlight, false);
      assert.deepEqual(c._continuousPrefetchBody, { ok: true, rows: ['prefetched row'] });
      assert.deepEqual(c._prefetchUrlArgs, { cursor: null, rows: 12, direction: 'older' });
      liveSession._tuiAppMouse = false;
      assert.equal(S.prefetchContinuousPage(c), false, name + ' refuses a fresh no-mouse session fact');
      assert.equal(requests.length, 1, name + ' does not start a second request after mouse is withdrawn');
      assert.deepEqual(c._continuousPrefetchBody, { ok: true, rows: ['prefetched row'] });
    });
  }
});

// The probe asks "would a
// wheel-up open the reader?" -- a Codex alt-screen tab says yes without a proven mouse.
test('continuous prefetch admits a Codex alternate buffer without a proven mouse', async () => {
  const { c } = pwithFetch.prefetchController({ buffer: { type: 'alternate', baseY: 0, viewportY: 0 }, session: { agentType: 'codex' } });
  await pwithFetch.withFetchStub(async (requests) => {
    assert.equal(S.prefetchContinuousPage(c), true);
    assert.equal(requests.length, 1);
    await c._continuousPrefetchPromise;
  });
});

// A provider with no reader source
// (opencode, shell) never prefetches, even on an alternate buffer with a proven mouse -- its wheel-up
// forwards to the app, so a history request would only ever answer source-missing.
test('continuous prefetch refuses a no-reader provider with a proven mouse', async () => {
  for (const agentType of ['opencode', 'shell']) {
    const { c } = pwithFetch.prefetchController({
      buffer: { type: 'alternate', baseY: 0, viewportY: 0 },
      session: { agentType, _tuiAppMouse: true, _tuiMouseEnc: 'SGR' },
    });
    await pwithFetch.withFetchStub(async (requests) => {
      assert.equal(S.prefetchContinuousPage(c), false, agentType);
      assert.equal(requests.length, 0, agentType);
      assert.equal(c._continuousPrefetchInFlight, false, agentType);
    });
  }
});

test('continuous prefetch fails closed for unproven, parked, and missing live facts', async () => {
  const activeReader = pwithFetch.prefetchController();
  let activeReaderLiveReads = 0;
  activeReader.c.active = true;
  activeReader.c.getLive = () => { activeReaderLiveReads += 1; return null; };
  const inFlight = pwithFetch.prefetchController();
  let inFlightLiveReads = 0;
  inFlight.c._continuousPrefetchInFlight = true;
  inFlight.c.getLive = () => { inFlightLiveReads += 1; return null; };
  const cases = [
    {
      name: 'alternate buffer without a proven mouse',
      controller: pwithFetch.prefetchController({ buffer: { type: 'alternate', baseY: 0, viewportY: 0 }, session: { agentType: 'claude' } }).c,
    },
    {
      name: 'server-alt normal buffer parked in local scrollback',
      controller: pwithFetch.prefetchController({ buffer: { type: 'normal', baseY: 120, viewportY: 5 }, session: { agentType: 'claude', _tuiAltScreen: true, _tuiAppMouse: true, _tuiMouseEnc: 'SGR' } }).c,
    },
    {
      name: 'missing live terminal facts',
      controller: { active: false, _continuousPrefetchInFlight: false, _continuousPrefetchBody: { preserved: true }, getLive: () => null },
    },
    {
      name: 'active reader does not sample live facts',
      controller: activeReader.c,
    },
    {
      name: 'existing in-flight request does not sample live facts',
      expectedInFlight: true,
      controller: inFlight.c,
    },
  ];
  await pwithFetch.withFetchStub(async (requests) => {
    for (const { name, controller, expectedInFlight = false } of cases) {
      assert.equal(S.prefetchContinuousPage(controller), false, name);
      assert.equal(controller._continuousPrefetchInFlight, expectedInFlight, name);
      assert.deepEqual(controller._continuousPrefetchBody, { preserved: true }, name);
    }
    assert.equal(requests.length, 0);
    assert.equal(activeReaderLiveReads, 0);
    assert.equal(inFlightLiveReads, 0);
  });
});

// Bug fix (coordinator diff review, "placement when page 0 is evicted"): the seam+live
// rows belong at the very BOTTOM (after page 0), never after whichever page happens to be the
// oldest RESIDENT one. Once page 0 (and maybe more) are evicted by scrolling up, they go back
// to virtual (counted in the spacer, never drawn) -- exactly the plain-transcript rule, with
// one continuous-only addition: `rowCounts.size === 0` (nothing fetched yet at all, the very
// first tick) also draws them, since `page0Resident` alone would wrongly read as "virtual".
// No row of the live screen is EVER written into the history
// Terminal, page-0-evicted or not -- so this case now only checks the seam/no-seam and
// resident-window-placement halves; the spacer height while continuous is composeContinuous's
// own responsibility (unit-tested directly above), not renderTranscript's.
test('continuous mode with page 0 evicted draws NO seam (virtual); page 0 resident again draws it last; no live row is ever painted either way', () => {
  const model = S.Pages.createModel({ pageRows: 10 });
  const rowsFor = (idx) => Array.from({ length: 10 }, (_, i) => `P${idx}R${i}`);
  for (let idx = 5; idx >= 0; idx -= 1) {
    S.Pages.insertPage(model, idx, { rows: rowsFor(idx), olderCursor: idx < 5 ? 'more' : null, newerCursor: idx > 0 ? 'newer' : null });
  }
  for (const gone of [0, 1, 2]) model.pages.delete(gone); // {3,4,5} resident; 0,1,2 evicted (still known via rowCounts/cursors)
  assert.deepStrictEqual(Array.from(model.pages.keys()).sort(), [3, 4, 5]);

  const c = pwithFetch.fakeContinuousController(model);
  S.renderTranscript(c);

  // No seam drawn: term rows = 3 pages * 10 rows, no +1 separator.
  assert.strictEqual(c.term.rows, 30);
  const lines = c._lastPayload.replace('\x1b[H\x1b[2J', '').split('\r\n');
  assert.strictEqual(lines.length, 30);
  assert.ok(lines[lines.length - 1].includes('P3R9'), 'the LAST rendered row is page 3\'s (the newest RESIDENT page\'s) last row');
  assert.ok(!c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'the seam is not drawn either');
  // Positioned at the oldest RESIDENT page's own offset (page 5, not page 0).
  const range = S.Pages.residentRange(model);
  assert.strictEqual(c.windowEl.style.top, (S.Pages.offsetOfPage(model, range.firstIndex) * c.rowHeight) + 'px');

  // Walking back down: page 0 becomes resident again (a real re-fetch, then evict recentres).
  S.Pages.insertPage(model, 0, { rows: rowsFor(0), olderCursor: null, newerCursor: 'newer' });
  assert.ok(model.pages.has(0));
  S.renderTranscript(c);
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'the seam is drawn again too');
});

test('renderTranscript draws a non-resident page between two resident ones as skeleton rows of its layout size, so the rows below it stay row-exact', () => {
  const model = S.Pages.createModel({ pageRows: 10 });
  const rowsFor = (idx) => Array.from({ length: 10 }, (_, i) => `P${idx}R${i}`);
  for (let idx = 5; idx >= 0; idx -= 1) {
    S.Pages.insertPage(model, idx, { rows: rowsFor(idx), olderCursor: idx < 5 ? 'more' : null, newerCursor: idx > 0 ? 'newer' : null });
  }
  for (const gone of [1, 2, 4]) model.pages.delete(gone); // {5,3,0} resident; page 4 sits between 5 and 3
  assert.deepStrictEqual(Array.from(model.pages.keys()).sort(), [0, 3, 5]);

  const c = pwithFetch.fakeContinuousController(model);
  S.renderTranscript(c);

  const rowsOf = (i) => { const r = S.Pages.rangeOfPage(model, i); return r.to - r.from + 1; };
  const lines = c._lastPayload.replace('\x1b[H\x1b[2J', '').split('\r\n');
  // pages 2 and 1 are holes too (resident {5,3,0}): the block spans 5..0 contiguously.
  const expected = rowsOf(5) + rowsOf(4) + rowsOf(3) + rowsOf(2) + rowsOf(1) + rowsOf(0) + 1;
  assert.strictEqual(lines.length, expected, 'the block holds the hole page at its layout size');
  for (let k = 0; k < rowsOf(4); k += 1) assert.strictEqual(lines[rowsOf(5) + k], '\x1b[2m\u22ef\x1b[0m', `row ${k} of the hole is a dim skeleton row`);
  assert.ok(lines[rowsOf(5) + rowsOf(4)].includes('P3R0'), 'page 3 starts right after the hole');
  const afterThree = rowsOf(5) + rowsOf(4) + rowsOf(3);
  for (let k = 0; k < rowsOf(2) + rowsOf(1); k += 1) assert.strictEqual(lines[afterThree + k], '\x1b[2m\u22ef\x1b[0m', `pages 2 and 1 are skeleton rows too (row ${k})`);
  assert.ok(lines[afterThree + rowsOf(2) + rowsOf(1)].includes('P0R0'), 'page 0 starts right after the holes');
  assert.strictEqual(c._winPx.top, S.Pages.offsetOfPage(model, 5) * c.rowHeight);
  assert.strictEqual(c._winPx.bottom - c._winPx.top, expected * c.rowHeight);
});

// ---- reader-painted-rows-and-proven-join: fixtures for the landing tests ----
S.bodyOf = (rows, extra) => Object.assign({ ok: true, rows, olderCursor: 'older', newerCursor: null, reachedStart: false }, extra || {});
S.numbered = (n, tag) => Array.from({ length: n }, (_, i) => `${tag || 'line'} ${String(i).padStart(3, '0')} of the transcript, long enough to vote`);

// A synthetic rendered transcript page. A 40-row sample (SGR stripped, right-trimmed);
// the live screen starts at index 16, the middle of a table -- a border row that repeats every
// second row.
S.SEAM_MID_BLOCK_ROWS = [
  "  Ran 2 shell commands",
  "",
  "⏺ Bash",
  "  ⎿  {\"ok\":true,\"id\":\"sample-run-1\",\"steps\":3,\"note\":\"finished\"}",
  "",
  "⏺ The sample report is drafted and its counts are in, but I have not published it yet. Four",
  "  checks disagreed, so I am confirming which of them are real.",
  "",
  "  Sample check summary",
  "",
  "  ┌───────────────────────────────────────────────────────────────────────────────┬───────────────────────────────────────────────────────────────────┐",
  "  │ Check                                                                         │ Result                                                            │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Row group A settles to idle                                                   │ Pass, within about two seconds                                    │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Row group B holds steady across resizes                                       │ Pass, zero stray verdicts                                         │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ No Running left after a heavy turn                                            │ Pass                                                              │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Unknown resolves after a reload                                               │ Pass, Idle 2.8 seconds after attach                               │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Escape with no Stop and a silent turn                                         │ Pass                                                              │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Prompt answered by keystroke                                                  │ Pass                                                              │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Sidebar, tab and card agree                                                   │ Pass                                                              │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Card with no terminal bell                                                    │ Fail, Needs you took 10 seconds                                   │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Card painted together with a spinner                                          │ Fail, never reached Needs you                                     │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Card that vanishes without input                                              │ Fail in 4 of 5 runs, Needs you lingered over 20 seconds           │",
  "  ├───────────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────┤",
  "  │ Narrow rows                                                                   │ Fail once in 9 loads, one row showed Running instead of Needs you │",
  "  └───────────────────────────────────────────────────────────────────────────────┴───────────────────────────────────────────────────────────────────┘",
  "",
  "  Caveats",
  "  - The checks ran against mock agent screens, not a real CLI harness.",
  "  - The host was under load during most measurements.",
  "",
];

test('no twin -> the join is `none`; landSeamPage keeps the WHOLE page and the divider says the join is not proven', (t) => {
  const rows = S.numbered(20);
  const screen = { rows: [rows[7], 'a live row the page does not have, long enough'] }; // fewer than 3 rows: no run can be a twin
  const p = pwithFetch.seamPane(t, screen);
  const landed = S.landSeamPage(p.c, S.bodyOf(rows), { reason: 'entry' });
  assert.deepEqual(S.plain(landed), { cut: 20, kind: 'none', rows: 20 });
  assert.deepEqual(Array.from(p.c._transcriptModel.pages.get(0)), rows);
  // An unproven landing now also records its diagnostics -- `dup` live rows the transcript
  // window already holds (the page row 7 IS on the screen) and `blk` the kinds of transcript rows the live screen does not.
  // `why` names the rule the word join refused by, and the rejoin rules make that refusal the LANDING's
  // own reason (the old `no-twin`) plus `verified`/`hidden`. Here wordCut refuses at the loss guard: the live row's `007` is a row
  // the transcript holds above the cut, and cutting above page row 18 would drop row 18 -- `loss`, placed one row from the end.
  assert.deepEqual(S.plain(p.c._continuousCut), { cut: 20, kind: 'none', by: null, run: null, overlap: 0, repeat: 0, extra: 0, reason: 'loss', verified: false, hidden: 0, below: 0, landing: 'entry', liveRow: null, dup: 1, blk: 'other', why: 'loss', lossAt: 1, lossCls: 'other' });
  assert.ok(p.c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'divider: join not proven');
  assert.ok(!p.c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
  assert.equal(S.HistorySegments.SEAM_TEXT.joinUnproven, '──── older history · re-drawn from transcript · join not proven · rows may repeat ────');
  assert.equal(S.HistorySegments.SEAM_TEXT.joinProven, '──── older history · re-drawn from transcript · terminal rows below ────');
  assert.equal(S.HistorySegments.SEAM_TEXT.joinOverlap(5, 0), '──── older history · re-drawn from transcript · the next 5 rows repeat rows above ────');
});

test('a proof -> the band holds rows [0, cut) only, items are sliced alike, and the divider says the terminal rows follow', (t) => {
  const rows = S.numbered(30);
  const screen = { rows: rows.slice(20).concat(['', '']) };
  const p = pwithFetch.seamPane(t, screen);
  const items = rows.map((_, i) => ({ id: `/x/session.jsonl:0:${i}`, turnStart: i % 5 === 0 }));
  const raw = S.bodyOf(rows, { items });
  const landed = S.landSeamPage(p.c, raw, { reason: 'entry' });
  assert.deepEqual(S.plain(landed), { cut: 20, kind: 'proven', rows: 20 });
  assert.deepEqual(Array.from(p.c._transcriptModel.pages.get(0)), rows.slice(0, 20));
  assert.equal(p.c._seamRaw, raw, 'the raw body is kept whole on the controller');
  assert.equal(p.c._seamRaw.rows.length, 30);
  // The proof is the painted twin itself: `by:'twin'`, `verified`, and the 10 rows the
  // terminal redraws are hidden from the page.
  assert.deepEqual(S.plain(p.c._continuousCut), { cut: 20, kind: 'proven', by: 'twin', run: 10, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 10, below: 0, landing: 'entry', liveRow: null });
  assert.ok(p.c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
  assert.ok(!p.c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven));
  S.landSeamPage(p.c, raw, { reason: 'refetch' });
  S.resetContinuous(p.c);
  assert.equal(p.c._seamRaw, null, 'the raw body is dropped when the reader closes');
  assert.equal(p.c._continuousCut.landing, 'refetch', 'the record stays for the exit beacon');
});

test('page 0 evicted and fetched again in continuous mode lands cut against the live screen as it is THEN, not as it was at entry', (t) => {
  const rows = S.numbered(70);
  const screen = { rows: rows.slice(50) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
  assert.equal(c._transcriptModel.pages.get(0).length, 50);
  c._transcriptModel.pages.delete(0); // scrolled far up: page 0 evicted (still known by its row count and cursors)
  screen.rows = rows.slice(58); // the live screen moved on while the reader was away
  const outcome = S.HistoryAppSeam.applyTranscriptWindowBody(c, S.bodyOf(rows), 200, { index: 0, direction: 'newer', cursor: 'nc-0' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.rows, 70, 'the outcome still names the rows the response carried');
  assert.deepEqual(Array.from(c._transcriptModel.pages.get(0)), rows.slice(0, 58), 'page 0 = body.rows.slice(0, cut) for the CURRENT screen');
  assert.equal(c._continuousCut.landing, 'refetch');
  assert.equal(c._continuousCut.cut, 58);
  assert.equal(c._transcriptModel.rowCounts.get(0), 58);
});

test('a page 0 response that still has a newerCursor rebases -- fresh model, uncursored newest-window fetch, page 0 landed cut, viewport held by its distance to live', async (t) => {
  const rows = S.numbered(70);
  const screen = { rows: rows.slice(50) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  // Every seam landing arms the fetch-ahead frame, whose fallback is a real 250 ms setTimeout
  // (history-scroller.js scheduleFrame). Frames never run here, so on a loaded host flush() can
  // outlast that fallback and its older-page fetch joins `urls`. Mock timers keep the asserted
  // window to the newest-window fetch alone.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
  const before = c._transcriptModel;
  const rh = 18;
  p.scroller.scrollTop = parseFloat(c.spacerEl.style.height) - 6 * rh;
  const distance = parseFloat(c.spacerEl.style.height) - p.scroller.scrollTop;
  const newest = S.bodyOf(rows.slice(0, 60).concat(S.numbered(15, 'fresh')), { olderCursor: 'oc-new' });
  const originalFetch = global.fetch;
  const urls = [];
  global.fetch = async (url) => { urls.push(url); return { status: 200, json: async () => newest }; };
  try {
    screen.rows = newest.rows.slice(65); // 10 rows of the new tail
    const outcome = S.HistoryAppSeam.applyTranscriptWindowBody(c, S.bodyOf(rows, { newerCursor: 'nc-1' }), 200, { index: 0, direction: 'newer', cursor: 'nc-0' });
    assert.deepEqual(S.plain(outcome), { ok: true, rows: 70, rebased: true });
    assert.notEqual(c._transcriptModel, before, 'a fresh model');
    assert.equal(c._transcriptModel.rowCounts.size, 0, 'nothing lands until the newest window answers');
    await pwithFetch.flush();
    assert.deepEqual(urls, ['/h?cursor=null&dir=older'], 'one uncursored newest-window fetch');
    assert.deepEqual(Array.from(c._transcriptModel.pages.get(0)), newest.rows.slice(0, 65));
    assert.equal(c._continuousCut.landing, 'rebase');
    assert.equal(c._continuousCut.cut, 65);
    assert.equal(c._transcriptModel.cursors.get(0).olderCursor, 'oc-new');
    const after = parseFloat(c.spacerEl.style.height) - p.scroller.scrollTop;
    assert.ok(Math.abs(after - distance) <= 1, `the distance to the live terminal is held (${distance} -> ${after})`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('a cursorStale answer for page 0 in continuous mode also lands through the seam (reason rebase)', (t) => {
  const rows = S.numbered(40);
  const screen = { rows: rows.slice(30) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
  const stale = S.HistoryAppSeam.applyTranscriptWindowBody(c, S.bodyOf(rows, { cursorStale: true }), 200, { index: 3, direction: 'older', cursor: 'gone' });
  assert.equal(stale.rebased, true);
  assert.deepEqual(Array.from(c._transcriptModel.pages.keys()), [0]);
  assert.equal(c._transcriptModel.pages.get(0).length, 30);
  assert.equal(c._continuousCut.landing, 'rebase');
});

test('the turn-start cut, its entry-only helper and the old seam wording are gone from everything served under public/', () => {
  const publicDir = path.join(S.__dirname, '..', 'public');
  const forbidden = /cutTranscriptAtLiveAnchor|_cutForEntry|turnStarts|the turn below is live/;
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const offenders = walk(publicDir).filter((f) => /\.(js|html|css)$/.test(f) && forbidden.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('mountScroller: skeleton geometry -- H0 = max((liveRows+1)*rh, pane), scrollTop = H0 - min(px, pane), .xterm restored later, spacer ordered first', (t) => {
  const p = pwithFetch.mountedPane({ pane: 432, rh: 18, liveRows: 24, mount: { deltaYPx: 120 } }, t);
  assert.deepEqual(S.plain(p.result), { H0: 450, rows0: 25, skeleton: true });
  assert.equal(p.c.spacerEl.style.height, '450px');
  assert.equal(p.scroller.scrollTop, 450 - 120);
  assert.equal(p.xterm.style.flex, 'none');
  assert.equal(p.xterm.style.height, '100%', 'the live .xterm fills the pane through the scroller, no px value to go stale');
  assert.equal(p.c.el, p.c.spacerEl);
  assert.equal(p.c.scrollEl, p.scroller);
  assert.equal(p.scroller.children[0], p.xterm, 'DOM order keeps the LIVE .xterm first (container.querySelector(".xterm") callers)');
  assert.match(p.c.spacerEl.style.cssText, /order:-1/, 'visually ordered above .xterm');
  assert.ok(p.c.windowEl.parentNode === p.c.spacerEl);
  assert.equal(p.scroller._listeners.scroll.length, 1);
  assert.equal(p.scroller._listeners.keydown.length, 1);
  assert.equal(p.scroller._listeners.keydown[0].capture, true);
  // 24 skeleton rows then the seam, painted THIS tick (dim ⋯ glyph, no live row copied).
  const lines = p.c._lastPayload.replace('\x1b[H\x1b[2J', '').split('\r\n');
  assert.equal(lines.length, 25);
  assert.ok(lines.slice(0, 24).every((l) => l === '\x1b[2m⋯\x1b[0m'));
  assert.ok(lines[24].includes(S.HistorySegments.SEAM_TEXT.joinUnproven));
  assert.equal(p.c.windowEl.style.top, '0px', 'bottom-aligned: 25 rows * 18 = 450 = H0');
  assert.equal(p.c._skeletonMount, true);
});

test('mountScroller: px larger than the pane clamps to the pane; sub-pixel px still leaves the reader off rest; prefetched page mounts real rows', (t) => {
  let p = pwithFetch.mountedPane({ pane: 432, mount: { deltaYPx: 5000 } }, t);
  assert.equal(p.scroller.scrollTop, 450 - 432);
  p = pwithFetch.mountedPane({ pane: 432, mount: { deltaYPx: 0.2 } }, t);
  assert.equal(p.scroller.scrollTop, 450 - 1, 'never mounts AT rest (that would exit on the first scroll event)');
  assert.equal(p.HS.isAtRest(p.c), false);

  const rows = Array.from({ length: 100 }, (_, i) => 'row ' + i);
  p = pwithFetch.mountedPane({ pane: 432, rh: 18, mount: { deltaYPx: 120, prefetched: { rows, olderCursor: null, reachedStart: true } } }, t);
  assert.deepEqual(S.plain(p.result), { H0: 101 * 18, rows0: 101, skeleton: false });
  assert.equal(p.c.spacerEl.style.height, (101 * 18) + 'px');
  assert.equal(p.scroller.scrollTop, 101 * 18 - 120);
  assert.equal(p.c._transcriptDone, true);
  assert.deepEqual(Array.from(p.c._transcriptModel.pages.get(0)), rows);
  assert.ok(p.c._lastPayload.includes('row 99') && !p.c._lastPayload.includes('⋯'), 'honest first paint: real rows, no skeleton');
  assert.equal(p.c._skeletonMount, false);
});

test('isAtRest: scrollTop >= H - 0.5; the scroll listener exits on that event and never for any other reason', (t) => {
  const p = pwithFetch.mountedPane({ pane: 432, mount: { deltaYPx: 120 } }, t);
  const H = 450;
  p.scroller.scrollTop = H - 1;
  assert.equal(p.HS.isAtRest(p.c), false);
  p.scroller.fire('scroll', {});
  assert.equal(p.c.active, true, 'mid-scroll: stays open');
  assert.equal(p.c._onScrollCalls, 1, 'and the controller\'s own scroll handler ran');
  p.scroller.scrollTop = H - 0.4;
  assert.equal(p.HS.isAtRest(p.c), true);
  p.scroller.fire('scroll', {});
  assert.equal(p.c.active, false, 'exit on the scroll event that reached rest');
  assert.equal(p.c._exitCount, 1);
});

test('unmountScroller (via exit): spacer removed, .xterm inline styles + scrollTop restored, listeners gone, no .xterm removal', (t) => {
  const p = pwithFetch.mountedPane({ pane: 432, mount: { deltaYPx: 120 } }, t);
  const spacer = p.c.spacerEl;
  p.c.exit({ silent: true });
  assert.equal(spacer.parentNode, null, 'spacer removed');
  assert.deepEqual(p.scroller.children, [p.xterm], 'the live .xterm is untouched and is the only child again');
  assert.equal(p.xterm.style.flex, '1');
  assert.equal(p.xterm.style.height, '0');
  assert.equal(p.scroller.scrollTop, 0);
  assert.equal(p.scroller._listeners.scroll.length, 0);
  assert.equal(p.scroller._listeners.keydown.length, 0);
  assert.equal(p.HS.isMounted(p.c), false);
  assert.equal(p.c.el, null);
  assert.equal(p.HS.unmountScroller(p.c), false, 'idempotent');
});

test('liveWheelVeto: always false -- CTM\'s router owns the live wheel; xterm\'s arrow/report paths never run', (t) => {
  const { HS, box } = pwithFetch.loadScroller();
  const pane = pwithFetch.fakeScrollerPane(undefined, t);
  box.TerminalHistoryViewport = { get: () => pane.c };
  const veto = HS.liveWheelVeto('sess-1');
  assert.equal(veto({}), false, 'closed: xterm must not fall back to its own wheel paths');
  HS.mountScroller(pane.c, pane.live, { deltaYPx: 100 });
  assert.equal(veto({}), false, 'open: still false (CTM\'s router owns the wheel)');
  pane.c.exit({ silent: true });
  assert.equal(veto({}), false, 'after exit: still false');
  box.TerminalHistoryViewport = { get: () => null };
  assert.equal(veto({}), false, 'no controller: still false');
});

test('ensureTermScroller: creates div.ctm-term-scroller once (idempotent) as a child of the pane container', () => {
  const { HS } = pwithFetch.loadScroller();
  const container = pwithFetch.fakeEl('div');
  const a = HS.ensureTermScroller(container);
  assert.equal(a.className, 'ctm-term-scroller');
  assert.equal(HS.ensureTermScroller(container), a);
  assert.equal(container.children.length, 1);
});

test('scrollByPx: deltaMode 0 = px, 1 = rows * rh, 2 = pane heights; clamped by the scroller like a browser', (t) => {
  const p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 300 } }, t); // H0 = 500 -> scrollTop 200
  assert.equal(p.scroller.scrollTop, 200);
  p.HS.scrollByPx(p.c, -30, 0);
  assert.equal(p.scroller.scrollTop, 170);
  p.HS.scrollByPx(p.c, -3, 1);
  assert.equal(p.scroller.scrollTop, 170 - 60);
  p.HS.scrollByPx(p.c, 0.25, 2);
  assert.equal(p.scroller.scrollTop, 110 + 100);
  p.HS.scrollByPx(p.c, -5, 2);
  assert.equal(p.scroller.scrollTop, 0, 'clamped at the top');
  assert.equal(p.HS.scrollByPx({}, 1, 0), false, 'no scroller -> false');
});

test('handleKeydown: Escape/End exit; Home/PageUp/PageDown/Arrows drive the scroller; Cmd/Ctrl+C/A pass; a bare modifier is swallowed; any other key returns to live and types there', (t) => {
  const key = (k, extra) => Object.assign({ key: k, calls: { pd: 0, sp: 0 }, preventDefault() { this.calls.pd += 1; }, stopPropagation() { this.calls.sp += 1; } }, extra);
  let p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 300 } }, t); // scrollTop 200
  p.HS.handleKeydown(p.c, key('ArrowUp'));
  assert.equal(p.scroller.scrollTop, 180);
  p.HS.handleKeydown(p.c, key('ArrowDown'));
  assert.equal(p.scroller.scrollTop, 200);
  p.HS.handleKeydown(p.c, key('PageUp'));
  assert.equal(p.scroller.scrollTop, 0, 'one pane up, clamped');
  p.scroller.scrollTop = 40;
  p.HS.handleKeydown(p.c, key('PageDown'));
  assert.equal(p.scroller.scrollTop, 440);
  p.HS.handleKeydown(p.c, key('Home'));
  assert.equal(p.scroller.scrollTop, 0);
  const ctrlC = key('c', { ctrlKey: true });
  assert.equal(p.HS.handleKeydown(p.c, ctrlC), false);
  assert.equal(ctrlC.calls.pd + ctrlC.calls.sp, 0, 'copy passes untouched');
  assert.equal(p.HS.handleKeydown(p.c, key('a', { metaKey: true })), false);
  const shift = key('Shift');
  p.HS.handleKeydown(p.c, shift);
  assert.equal(p.c.active, true, 'a bare modifier does not close the reader');
  assert.equal(shift.calls.sp, 1, 'swallowed');
  assert.equal(p.c.blockedKeystrokes, 0, 'and not counted');
  assert.deepEqual(p.live.inputs, [], 'nothing delivered');
  p.HS.handleKeydown(p.c, key('x', { isComposing: true }));
  assert.equal(p.c.active, true, 'IME composition does not close the reader');
  assert.equal(p.live.inputs.length, 0);
  const esc = key('Escape');
  p.HS.handleKeydown(p.c, esc);
  assert.equal(p.c.active, false, 'Escape exits');
  assert.equal(esc.calls.pd, 1);
  assert.deepEqual(p.live.inputs, [], 'Escape delivers nothing');
  assert.equal(p.c._crossings[0].exitBy, 'key', 'Escape closes as a key');
  p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 300 } }, t);
  p.HS.handleKeydown(p.c, key('End'));
  assert.equal(p.c.active, false, 'End exits');
  assert.equal(p.HS.handleKeydown(p.c, key('a')), false, 'closed: not handled');
});

// Anchoring, rules (a) and (b): 200 random height changes above the viewport keep the
// distance to the live terminal (rule a, skeleton) / the top-edge row's content position (rule b)
// within 1 px. The primitive under test is the same one renderTranscript/landSeamPage use.
test('setSpacerHeightAnchored: 200 random above-viewport height changes keep the anchor within 1px (rules a and b)', (t) => {
  const p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 150 } }, t);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  for (let i = 0; i < 200; i += 1) {
    const oldH = parseFloat(p.c.spacerEl.style.height);
    const oldTop = p.scroller.scrollTop;
    const distanceToLive = oldH - oldTop;
    // Row under the top edge, in content coordinates measured from the LIVE terminal upward.
    const topEdgeFromLive = oldH - oldTop;
    const newH = Math.max(distanceToLive + 1, Math.round(200 + rnd() * 20000));
    p.HS.setSpacerHeightAnchored(p.c, newH, newH - oldH);
    assert.ok(Math.abs((newH - p.scroller.scrollTop) - distanceToLive) <= 1, `rule (a) step ${i}`);
    assert.ok(Math.abs((newH - p.scroller.scrollTop) - topEdgeFromLive) <= 1, `rule (b) step ${i}`);
    assert.equal(p.c.spacerEl.style.height, newH + 'px');
  }
  const held = parseFloat(p.c.spacerEl.style.height) - p.scroller.scrollTop; // delta 0 is anchored too: rule a, floored at 0; a missing scroller is tolerated
  p.HS.setSpacerHeightAnchored(p.c, 777, 0);
  assert.equal(p.scroller.scrollTop, Math.max(0, Math.min(777 - held, 776)));
  assert.doesNotThrow(() => p.HS.setSpacerHeightAnchored({ spacerEl: { style: {} } }, 10, 5));
});

test('neededRowWindow / scheduleFetchAhead: 3 live screens toward older history, 1 below the viewport bottom; one fetch decision per frame', (t) => {
  const p = pwithFetch.mountedPane({ pane: 432, rh: 18, liveRows: 24, mount: { deltaYPx: 120 } }, t);
  p.scroller.scrollTop = 180; // row 10; the pane is 24 rows tall
  assert.deepEqual(S.plain(p.HS.neededRowWindow(p.c)), { topRow: 10 - 72, bottomRow: 10 + 24 + 24 });
  assert.deepEqual(S.plain(p.HS.neededRowWindow(p.c, 360)), { topRow: 20 - 72, bottomRow: 20 + 48 }, 'an explicit scrollTop is used instead of the live one');
  const frames = [];
  p.box.requestAnimationFrame = (fn) => frames.push(fn);
  p.c.active = true;
  let decisions = 0;
  const before = p.c.requestCount || 0;
  p.c._transcriptAborters = new Map();
  assert.equal(p.HS.scheduleFetchAhead(p.c), true);
  assert.equal(p.HS.scheduleFetchAhead(p.c), false, 'coalesced within the frame');
  assert.equal(frames.length, 1);
  frames.splice(0).forEach((fn) => { fn(); decisions += 1; });
  assert.equal(decisions, 1);
  assert.equal(p.c.requestCount || 0, before, 'an empty model asks for nothing');
  assert.equal(p.HS.scheduleFetchAhead(p.c), true, 'next frame schedules again');
});

// (first rule): the first page lands into a mounted skeleton band -- scrollTop moves by the
// spacer's own growth in the same task, so the live terminal stays exactly `distance` px below.
test('landSeamPage: skeleton -> real rows holds the distance to the live top constant (anchoring rule a)', (t) => {
  const p = pwithFetch.mountedPane({ pane: 432, rh: 18, mount: { deltaYPx: 120 } }, t);
  const distanceBefore = parseFloat(p.c.spacerEl.style.height) - p.scroller.scrollTop;
  S.landSeamPage(p.c, { rows: Array.from({ length: 60 }, (_, i) => 'r' + i), olderCursor: 'more', reachedStart: false }, { reason: 'entry' });
  const H = parseFloat(p.c.spacerEl.style.height);
  assert.equal(H, (60 + 25 + 1) * 18, 'known rows + the virtual older slot (pageRows 25) + the seam row');
  assert.ok(Math.abs((H - p.scroller.scrollTop) - distanceBefore) <= 1);
  assert.equal(p.c._skeletonMount, false);
  assert.equal(p.c._transcriptDone, false);
  S.landSeamPage(p.c, { rows: ['x'], olderCursor: null, reachedStart: true }, { reason: 'entry' });
  assert.equal(p.c._transcriptDone, true);
  S.resetContinuous(p.c); // an unaligned landing armed the behind-retry timer: the reader's exit clears it
});

test('resetContinuous: unmounts the scroller if mounted and clears the continuous flags; no throw when nothing is mounted', (t) => {
  const p = pwithFetch.mountedPane({ pane: 432, mount: { deltaYPx: 120 } }, t);
  S.resetContinuous(p.c);
  assert.equal(p.HS.isMounted(p.c), false);
  assert.equal(p.c._continuousSegment, false);
  assert.equal(p.c._skeletonMount, false);
  assert.doesNotThrow(() => S.resetContinuous({ _continuousSegment: true }));
});

// The frozen-copy frame watcher (noteContinuousFrame et al.) and
// its fields are GONE, not merely unused -- grep the actual shipped source for their names.
// The transform-based compose/step/keydown
// machinery is retired too -- this is the deleted-symbol list for both generations.
 // the last four: the painted-rows code replaced the seam-follow machinery

test('deleted-symbol guard: the frozen-copy frame watcher and the transform/compose machinery never reappear in the shipped source', () => {
  const seamSrc = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.equal(RETIRED_SYMBOLS.test(seamSrc), false, 'history-app-seam.js still references a retired symbol');
  assert.equal(RETIRED_SYMBOLS.test(indexSrc), false, 'index.html still references a retired symbol');
  assert.equal(/willChange|will-change/.test(seamSrc), false, 'no element in the pane carries will-change for the reader');
});

// follow-up: composerStartRow moved off the shipped seam onto a test-local helper
// (tests/claude-transcript-fidelity.test.js); nothing under public/js/ or bin/ may still
// reference it or its retired siblings -- those are shipped/tooling code, never the
// test file that now legitimately defines the name itself.
test('deleted-symbol guard: no public/js/ or bin/ file references the retired symbols', () => {
  const dirs = [
    path.join(S.__dirname, '..', 'public', 'js'),
    path.join(S.__dirname, '..', 'bin'),
  ];
  const offenders = [];
  for (const dir of dirs) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.js')) continue;
      const filePath = path.join(dir, name);
      const src = fs.readFileSync(filePath, 'utf8');
      if (RETIRED_SYMBOLS.test(src)) offenders.push(filePath);
    }
  }
  assert.deepEqual(offenders, [], 'shipped/tooling file(s) still reference a retired symbol');
});

// ===========================================================================
// A mounted pane (the fake scroller) plus the members fetchTranscriptPage needs; fetch is a
// per-test stub, timers are node's mock timers where a schedule is asserted.
// ===========================================================================
{ const __split_t = test; S.mock = __split_t.mock; }

S.sourceBody = (rows, start, end, extra) => Object.assign({
  ok: true, rows: Array.from({ length: rows }, (_, i) => `row ${start}-${i}`), olderCursor: 'oc-' + start, newerCursor: 'nc-' + end,
  coverage: { sourcePosition: { kind: 'bytes', total: 1e6, start, end } },
}, extra || {});
S.pageFetchOutcomes = (c) => c.beacons.filter((b) => b.event === 'history-page-fetch').map((b) => `${b.details.index}:${b.details.attempt}:${b.details.outcome}`);

// (anchoring fuzz): the px position of the row under the top edge -- or, while only skeleton is
// visible, the distance to the live top -- is held (<= 1 px) across every landing the seam performs.
test('1000 random sequences of older landings / estimate shrinks / skeleton->rows swaps keep the top-edge row within 1px and the live-top distance while only skeleton is visible', (t) => {
  let seed = 20260928;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const rh = 18;
  for (let run = 0; run < 1000; run += 1) {
    const p = pwithFetch.mountedPane({ pane: 432, rh, liveRows: 24, mount: { deltaYPx: 120 } }, t);
    const c = p.c; c.active = true; c._aborters = new Set(); c._transcriptAborters = new Map();
    // skeleton -> rows swap (rule a): the first page lands into the skeleton mount
    const H0 = parseFloat(c.spacerEl.style.height);
    const d0 = H0 - p.scroller.scrollTop;
    let end = 200000 + Math.floor(rnd() * 800000);
    let start = Math.max(0, end - 1000 - Math.floor(rnd() * 20000));
    S.landSeamPage(c, S.sourceBody(1 + Math.floor(rnd() * 500), start, end), { reason: 'entry' });
    const H1 = parseFloat(c.spacerEl.style.height);
    assert.ok(Math.abs((H1 - p.scroller.scrollTop) - d0) <= 1 || p.scroller.scrollTop === 0, `run ${run}: skeleton swap keeps the distance to the live top`);
    let oldest = 0;
    for (let step = 0; step < 8; step += 1) {
      const H = parseFloat(c.spacerEl.style.height);
      const move = rnd();
      if (move < 0.6) p.scroller.scrollTop = Math.floor(rnd() * H); // land somewhere anywhere in the band
      const snapTop = p.scroller.scrollTop;
      const model = c._transcriptModel;
      const row = snapTop / rh;
      const idx = S.Pages.pageAtRow(model, row);
      const range = idx === null ? null : S.Pages.rangeOfPage(model, idx);
      const inKnown = !!range && row >= range.from && row <= range.to + 1;
      const yBefore = inKnown ? range.from * rh - snapTop : null; // where the page's first row sits relative to the viewport top
      const distBefore = H - snapTop;
      const rowsHere = 1 + Math.floor(rnd() * 500);
      const reachStart = rnd() < 0.15;
      end = start; start = reachStart ? 0 : Math.max(0, end - rowsHere * 10);
      oldest += 1;
      S.HistoryAppSeam.applyTranscriptWindowBody(c, S.sourceBody(rowsHere, start, end, reachStart ? { olderCursor: null, reachedStart: true } : {}), 200, { index: oldest, direction: 'older' });
      const Hn = parseFloat(c.spacerEl.style.height);
      const top = p.scroller.scrollTop;
      if (inKnown && c._transcriptModel.rowCounts.has(idx)) {
        const after = S.Pages.rangeOfPage(c._transcriptModel, idx);
        assert.ok(Math.abs((after.from * rh - top) - yBefore) <= 1, `run ${run} step ${step}: known-page anchor moved (${yBefore} -> ${after.from * rh - top})`);
      } else if (top > 0 && top < Hn) {
        assert.ok(Math.abs((Hn - top) - distBefore) <= 1, `run ${run} step ${step}: skeleton-only viewport lost its distance to the live top (${distBefore} -> ${Hn - top})`);
      }
      if (reachStart) break;
    }
  }
});

test('captureAnchor/anchoredScrollTop: a NEWER landing below the viewport leaves scrollTop alone; a stale rebase holds the distance to the live top', (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  S.HistoryAppSeam.applyTranscriptWindowBody(c, S.sourceBody(60, 8400, 9000), 200, { index: 1, direction: 'older' }); // page 1 above page 0
  c._transcriptModel.pages.delete(0); // page 0 (newer) is evicted, still known
  const r1 = S.Pages.rangeOfPage(c._transcriptModel, 1);
  p.scroller.scrollTop = (r1.from + 10) * 18 + 5; // inside page 1
  const before = p.scroller.scrollTop;
  S.HistoryAppSeam.applyTranscriptWindowBody(c, S.sourceBody(100, 9000, 10000, { newerCursor: null }), 200, { index: 0, direction: 'newer' });
  assert.equal(p.scroller.scrollTop, before, 'rule b: the page holding the top edge did not move');
  assert.ok(c._transcriptModel.pages.has(0));
  const dist = parseFloat(c.spacerEl.style.height) - p.scroller.scrollTop;
  const stale = S.HistoryAppSeam.applyTranscriptWindowBody(c, Object.assign(S.sourceBody(40, 50000, 51000), { cursorStale: true }), 200, { index: 3, direction: 'older' });
  assert.equal(stale.rebased, true);
  assert.deepEqual(Array.from(c._transcriptModel.pages.keys()), [0], 'rebased on the newest window');
  assert.ok(Math.abs((parseFloat(c.spacerEl.style.height) - p.scroller.scrollTop) - dist) <= 1 || p.scroller.scrollTop === 0, 'rule a after a rebase');
  assert.equal(c._transcriptDone, false);
});

// 503, timeout and malformed bodies retry the SAME page at 500 / 1000 / 2000 ms; the
// retry row appears after the last one; `_transcriptDone` stays false throughout; the next
// scroll frame that needs the page starts over and a reachedStart response then ends paging.
test('a 503, a timeout and a malformed body retry at 500/1000/2000 ms, show the retry row, never set _transcriptDone; a later frame retries and reachedStart ends paging with estimate 0', async (t) => {
  const seg = S.HistorySegments;
  for (const kind of ['503', 'timeout', 'malformed']) {
    S.mock.timers.enable({ apis: ['setTimeout'] });
    const originalFetch = global.fetch;
    const p = pwithFetch.pagedPane(undefined, t);
    const c = p.c;
    const calls = [];
    let failing = true;
    global.fetch = async (url) => {
      calls.push(url);
      if (!failing) return { status: 200, json: async () => S.sourceBody(20, 0, 9000, { olderCursor: null, reachedStart: true }) };
      if (kind === 'timeout') throw new Error('timeout');
      if (kind === 'malformed') return { status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
      return { status: 503, json: async () => ({ ok: false, error: 'history_window_unavailable', state: 'retryable-error' }) };
    };
    try {
      const est = S.Pages.offsetOfPage(c._transcriptModel, 0);
      p.scroller.scrollTop = Math.max(0, (est - 40) * 18); // the virtual page just above page 0 is in the needed window
      p.HS.runFetchAhead(c);
      await pwithFetch.flush();
      assert.equal(calls.length, 1, kind + ': first attempt');
      assert.deepEqual(S.pageFetchOutcomes(c), ['1:1:retry']);
      p.HS.runFetchAhead(c); await pwithFetch.flush();
      assert.equal(calls.length, 1, kind + ': a frame during the back-off never re-asks (the retry timer owns the page)');
      S.mock.timers.tick(499); await pwithFetch.flush();
      assert.equal(calls.length, 1, kind + ': not yet at 500 ms');
      S.mock.timers.tick(1); await pwithFetch.flush();
      assert.equal(calls.length, 2, kind + ': retry after 500 ms');
      S.mock.timers.tick(999); await pwithFetch.flush();
      assert.equal(calls.length, 2);
      S.mock.timers.tick(1); await pwithFetch.flush();
      assert.equal(calls.length, 3, kind + ': retry after 1000 ms more');
      S.mock.timers.tick(1999); await pwithFetch.flush();
      assert.equal(calls.length, 3);
      S.mock.timers.tick(1); await pwithFetch.flush();
      assert.equal(calls.length, 4, kind + ': retry after 2000 ms more');
      assert.deepEqual(S.pageFetchOutcomes(c), ['1:1:retry', '1:2:retry', '1:3:retry', '1:4:failed']);
      assert.equal(c._transcriptDone, false, kind + ': a failure never ends paging');
      assert.equal(c.active, true, 'the reader stays open');
      assert.ok(c._lastPayload.includes(seg.SEAM_TEXT.loadFailed), kind + ': the retry row is drawn at the band\'s top edge');
      assert.equal(seg.SEAM_TEXT.loadFailed, '──── Couldn\'t load older history · scroll to retry ────');
      assert.equal(p.HS.syncSkeleton(c), true, 'the unloaded region above is still skeleton');
      assert.equal(c._continuousLoadingChipEl, undefined, 'no "Loading" chip contradicting the retry row');
      S.mock.timers.tick(60000); await pwithFetch.flush();
      assert.equal(calls.length, 4, kind + ': nothing more without a scroll frame');

      failing = false; // the next frame that needs the page starts over from attempt 1
      p.scroller.scrollTop -= 18;
      p.HS.runFetchAhead(c); await pwithFetch.flush();
      assert.equal(calls.length, 5);
      assert.equal(S.pageFetchOutcomes(c).pop(), '1:1:ok');
      assert.equal(c._transcriptDone, true, 'the server said reachedStart');
      assert.equal(c._transcriptModel.reachedStart, true);
      assert.equal(S.Pages.offsetOfPage(c._transcriptModel, 1), 0, 'estimate is 0 above the oldest page');
      assert.ok(!c._lastPayload.includes(seg.SEAM_TEXT.loadFailed), 'the retry row is gone once the page landed');
    } finally {
      c.exit({ silent: true });
      global.fetch = originalFetch;
      S.mock.timers.reset();
    }
  }
  void t;
});

// scheduler: nearest-first, <= 3 in flight, abort outside window + 2 panes, one page per index.
test('the fetch-ahead frame asks for the needed window nearest-first, never more than 3 in flight, and aborts pages that left window + 2 panes', async (t) => {
  const originalFetch = global.fetch;
  const held = [];
  global.fetch = (url, opts) => new Promise((resolve, reject) => { held.push({ url, opts, resolve, reject }); opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
  try {
    const p = pwithFetch.pagedPane(undefined, t);
    const c = p.c;
    // Make five older pages known-but-evicted so several non-resident pages are wanted at once.
    for (let i = 1; i <= 5; i += 1) S.Pages.insertPage(c._transcriptModel, i, S.sourceBody(10, 9000 - i * 100, 9000 - (i - 1) * 100));
    for (let i = 1; i <= 5; i += 1) c._transcriptModel.pages.delete(i);
    c._renderTranscript();
    const model = c._transcriptModel;
    const rh = 18;
    const r3 = S.Pages.rangeOfPage(model, 3);
    p.scroller.scrollTop = r3.from * rh; // viewport top at page 3
    p.HS.runFetchAhead(c);
    assert.ok(c._transcriptAborters.size <= 3, 'at most three in flight');
    assert.equal(c._transcriptAborters.size, 3);
    assert.equal(p.HS.MAX_IN_FLIGHT, 3);
    const asked = Array.from(c._transcriptAborters.keys());
    assert.ok(asked.includes(3), 'the page under the viewport is asked for first');
    p.HS.runFetchAhead(c);
    assert.equal(c._transcriptAborters.size, 3, 'a second frame never exceeds the cap or re-asks an in-flight page');
    assert.equal(held.length, 3);
    // Scroll far away (the top of the ~900-row estimate): pages outside window + 2 panes are aborted.
    p.scroller.scrollTop = 0;
    p.HS.runFetchAhead(c);
    await pwithFetch.flush();
    const aborted = held.filter((h) => h.opts.signal.aborted).length;
    assert.ok(aborted >= 1, 'in-flight pages that left the window were aborted');
    assert.ok(c._transcriptAborters.size <= 3);
    assert.deepEqual(S.pageFetchOutcomes(c).filter((o) => o.endsWith('aborted')).length, aborted, 'each abort is one history-page-fetch row');
    for (const h of held) h.reject(Object.assign(new Error('done'), { name: 'AbortError' }));
    await pwithFetch.flush();
  } finally {
    global.fetch = originalFetch;
  }
});

// fuzz: whatever the model and scrollTop, after a frame every fetchable non-resident page of the
// needed window is in flight or the cap is reached, and the in-flight set never exceeds 3.
test('(fuzz): 300 random models/scroll positions -- pagesForRows covers the window; in-flight plus resident covers every fetchable page or the cap of 3 is reached', async (t) => {
  const originalFetch = global.fetch;
  let seed = 4242;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  global.fetch = (url, opts) => new Promise((resolve, reject) => { opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
  const panes = [];
  try {
    for (let run = 0; run < 300; run += 1) {
      const p = pwithFetch.pagedPane({ liveRows: 24, mount: { deltaYPx: 120, prefetched: S.sourceBody(1 + Math.floor(rnd() * 500), 900000, 1000000) } }, t);
      panes.push(p);
      const c = p.c;
      let end = 900000;
      const n = Math.floor(rnd() * 6);
      for (let i = 1; i <= n; i += 1) { const rows = 1 + Math.floor(rnd() * 500); const start = end - rows * 300; S.Pages.insertPage(c._transcriptModel, i, S.sourceBody(rows, start, end)); end = start; }
      for (const idx of Array.from(c._transcriptModel.pages.keys())) if (rnd() < 0.5) c._transcriptModel.pages.delete(idx);
      c._renderTranscript();
      p.scroller.scrollTop = Math.floor(rnd() * parseFloat(c.spacerEl.style.height));
      p.HS.runFetchAhead(c);
      const win = p.HS.neededRowWindow(c);
      const model = c._transcriptModel;
      const named = S.Pages.pagesForRows(model, win.topRow, win.bottomRow);
      assert.ok(c._transcriptAborters.size <= 3, `run ${run}: ${c._transcriptAborters.size} in flight`);
      const missing = named.filter((i) => !model.pages.has(i) && !c._transcriptAborters.has(i) && S.HistoryAppSeam.planPageFetch(c, i));
      assert.ok(missing.length === 0 || c._transcriptAborters.size === 3, `run ${run}: fetchable ${JSON.stringify(missing)} neither in flight nor cap reached`);
    }
  } finally {
    global.fetch = originalFetch;
    for (const p of panes) for (const a of p.c._transcriptAborters.values()) a.abort();
    await pwithFetch.flush();
  }
});

// The prefetch lives under its own token (exit() bumps _generation and must not drop it), is
// deduplicated, keyed on the session's last applied output sequence, and expires after its TTL.
test('exit() (a _generation bump) does not drop a prefetch in flight; dedupe + TTL are keyed on the session output sequence', async () => {
  const appView = { buffer: { type: 'alternate', baseY: 0, viewportY: 0 }, session: { agentType: 'codex', _tuiAppMouse: true, _tuiMouseEnc: 'SGR', _stateSyncBaseline: { seq: 41, socketGeneration: 2 } } };
  const { c, session } = pwithFetch.prefetchController(appView);
  await pwithFetch.withFetchStub(async (requests) => {
    assert.equal(S.prefetchContinuousPage(c, { reason: 'tab-activate' }), true);
    assert.equal(c._continuousPrefetchReason, 'tab-activate');
    c._generation += 1; // what exit() does
    await c._continuousPrefetchPromise;
    assert.deepEqual(c._continuousPrefetchBody, { ok: true, rows: ['prefetched row'] }, 'the body survived the generation bump');
    assert.equal(c._continuousPrefetchKey, '2:41', 'keyed on socketGeneration:seq of the last applied state-sync frame');
    assert.equal(S.prefetchContinuousPage(c), false, 'a fresh cached body is not fetched again');
    // 5 s old, same output sequence -> still fresh; the sequence moved -> refetch; older than the TTL -> refetch
    c._continuousPrefetchAt = Date.now() - 5000;
    assert.equal(S.prefetchContinuousPage(c), false, 'same sequence inside the TTL');
    session._stateSyncBaseline.seq = 42;
    assert.equal(S.prefetchContinuousPage(c, { reason: 'hover' }), true, 'the output moved and the cache is not brand new: refetch');
    await c._continuousPrefetchPromise;
    c._continuousPrefetchAt = Date.now() - 11000;
    assert.equal(S.prefetchContinuousPage(c), true, 'older than 10 s');
    await c._continuousPrefetchPromise;
    assert.equal(requests.length, 3);
    // a stale token's late response never overwrites a newer prefetch
    c._continuousPrefetchAt = Date.now() - 11000;
    assert.equal(S.prefetchContinuousPage(c, { ttlMs: 1000 }), true);
    c._continuousPrefetchToken += 1; // a newer prefetch claimed the slot
    c._continuousPrefetchBody = { newer: true };
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(c._continuousPrefetchBody, { newer: true });
  });
});

// (never a blank row): a landing grows the history Terminal, whose new rows are blank until the queued paint
// is parsed. Until that paint's own callback runs the window is clipped to the rows already painted (the skeleton tile
// under it covers the rest); a later render's clip is not released by an earlier paint's callback.
test('renderTranscript: a grown window is clipped to its painted rows until the paint callback runs; stale callbacks do not release a newer clip', () => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: Array.from({ length: 10 }, (_, i) => 'a' + i), olderCursor: null });
  const c = pwithFetch.fakeContinuousController(model);
  c.windowEl = { style: {} };
  const acks = [];
  c._queueAcknowledgedPaint = (payload, retry, onPainted) => { acks.push(onPainted); return true; };
  c.term.rows = 11; // already painted: 10 rows + the seam
  S.renderTranscript(c);
  assert.equal(c.windowEl.style.height, undefined, 'same size: no clip');
  S.Pages.insertPage(model, 1, { rows: Array.from({ length: 10 }, (_, i) => 'b' + i), olderCursor: null });
  S.renderTranscript(c); // grows to 21 rows; only 11 are painted
  assert.equal(c.windowEl.style.height, (11 * c.rowHeight) + 'px');
  assert.equal(c.windowEl.style.overflow, 'hidden');
  S.Pages.insertPage(model, 2, { rows: Array.from({ length: 10 }, (_, i) => 'c' + i), olderCursor: null });
  S.renderTranscript(c); // grows again before the first paint was parsed: still clipped to what was painted
  assert.equal(c.windowEl.style.height, (11 * c.rowHeight) + 'px');
  acks[1]();
  assert.equal(c.windowEl.style.height, (11 * c.rowHeight) + 'px', 'the first landing\'s callback does not release the second landing\'s clip');
  acks[2]();
  assert.equal(c.windowEl.style.height, '', 'the latest paint parsed: unclipped');
  assert.equal(c.windowEl.style.overflow, '');
});

test('a rebase whose fetch rejects, answers ok:false or answers no rows closes the reader, focuses the live terminal and toasts the reason', async (t) => {
  const cases = [
    ['rejects', async () => { throw new Error('boom'); }, 'boom', ''],
    ['zero rows', async () => ({ status: 200, json: async () => S.bodyOf([]) }), 'history_window_unavailable', ''],
    ['refusal', async () => ({ status: 200, json: async () => ({ ok: false, error: 'no_source', reason: 'the transcript is gone' }) }), 'no_source', 'the transcript is gone'],
  ];
  for (const [name, handler, code, reasonText] of cases) {
    const rows = S.numbered(70);
    const p = pwithFetch.followPane(t, rows, rows.slice(50));
    const c = p.c;
    await pwithFetch.withFetch(handler, async (urls) => {
      const outcome = S.HistoryAppSeam.applyTranscriptWindowBody(c, S.bodyOf(rows, { newerCursor: 'nc-1' }), 200, { index: 0, direction: 'newer', cursor: 'nc-0' });
      assert.equal(outcome.rebased, true);
      await pwithFetch.flush();
      assert.equal(urls.length, 1, name);
      assert.equal(c.lastError, code, name);
      assert.equal(c.active, false, name + ': the reader does not stay open on an empty model');
      assert.equal(p.live.focused, true, name + ': the live terminal has the keyboard back');
      assert.deepEqual(p.toasts, [[code, reasonText]], name);
    });
  }
});
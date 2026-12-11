'use strict';
const S = require('../state');
const ppageRows = require('../parts/01-page-rows');
const assert = require('node:assert');
const LIVE_ROWS = 40;
const PINNED = 2;
const COLS = 20;
const ROW_HEIGHT = 17;



// The copy must not be silently deduped by the reader's own in-flight fetch.
// `fetchTranscriptPage` reports `{ ok: true, rows: 0 }` for an index the reader already has in flight
// (history-page-fetch.js:117) -- so the copy aborts that request through the reader's own helper and
// issues its own, which lands the page. Without the takeover the fetch dedupes, the page never becomes
// resident, the bound runs out and the copy toasts the honest failure instead of copying.
S.test('takeover: an index the reader already has in flight is aborted and the copy\'s own fetch lands it', async (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const calls = ppageRows.installPageFetch(f, 'dedupe');
  const readerAbort = globalThis.HistoryPageFetch.abortTranscriptPage;
  const aborts = [];
  globalThis.HistoryPageFetch.abortTranscriptPage = (c, index) => { aborts.push(index); readerAbort(c, index); };
  t.after(() => { globalThis.HistoryPageFetch = undefined; });

  ppageRows.dragSelection(f, 28, 0, 77, COLS - 1);
  const pending = S.Wire.copyTextSync(f.c.sessionId);
  assert.equal(pending.pending, true, 'the copy event must load first');
  // Simulate the reader mid-prefetch: `_transcriptAborters` holds an AbortController per index, so a
  // fetch for any of them dedupes and loads nothing until the copy takes it over.
  const inflight = new Map();
  for (let p = 0; p <= 12; p += 1) inflight.set(p, { abort() {} });
  f.c._transcriptAborters = inflight;

  const before = S.copyHarness.writes.length;
  const result = await S.Wire.copyAsync(f.c.sessionId, 'shown');
  assert.deepEqual(result, { ok: true }, 'the copy completed by taking the fetches over');
  assert.ok(aborts.length > 0, 'the reader\'s in-flight requests were aborted: ' + JSON.stringify(aborts));
  assert.ok(aborts.every((index) => !inflight.has(index)), 'each abort went through the reader\'s own helper: ' + JSON.stringify(aborts));
  assert.ok(aborts.every((index) => calls.some((call) => call.index === index)), 'and the copy then fetched that same index itself');
  assert.equal(S.copyHarness.toasts.filter((s) => s.startsWith("Couldn't copy")).length, 0, 'no load failed');

  assert.equal(S.copyHarness.writes.length, before + 1, 'the text reached the clipboard');
  const text = S.copyHarness.writes[before].plain;
  const last = calls[calls.length - 1].index;
  assert.ok(text.includes('p' + last + '-9'), 'the taken-over page is in the copy: ' + JSON.stringify(text.slice(0, 120)));
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------
// A failed load and the page bound
// ------------------------------------------------------------------------------------------------

S.test('a failed load writes nothing and the toast names the row count', async (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const calls = ppageRows.installPageFetch(f, 'fail');
  t.after(() => { globalThis.HistoryPageFetch = undefined; });

  ppageRows.dragSelection(f, 28, 0, 77, COLS - 1);
  const pending = S.Wire.copyTextSync(f.c.sessionId);
  const before = S.copyHarness.writes.length;
  const result = await S.Wire.copyAsync(f.c.sessionId, 'clean');

  assert.equal(calls.length, 1, 'the first failure stops the load: no further pages are asked for');
  assert.deepEqual(result, { ok: false, reason: 'load' });
  assert.equal(S.copyHarness.writes.length, before, 'the clipboard is untouched');
  assert.deepEqual(S.copyHarness.toasts, [
    'Loading ' + pending.missingRows + ' rows to copy…',
    "Couldn't copy: " + pending.missingRows + ' rows of older history did not load',
  ]);
  S.Wire.detach(f.c);
});

S.test('a selection needing more than 64 pages is refused up front, and nothing loads', async (t) => {
  const f = ppageRows.copyFixture(t, { painted: false });
  S.Wire.attach(f.c);
  // A model whose unloaded estimate above page 0 is ~10k rows over 10-row pages: hundreds of virtual
  // pages, so a few hundred selected rows need far more than the bound.
  f.model = S.Pages.createModel({ pageRows: 10, liveRows: LIVE_ROWS });
  S.Pages.insertPage(f.model, 0, {
    rows: ppageRows.pageRows(0, 10), olderCursor: 'c0', newerCursor: null,
    coverage: { sourcePosition: { kind: 'bytes', start: 100000, end: 100100 } },
  });
  f.c._transcriptModel = f.model;
  f.spacer.style.height = (S.Pages.totalRows(f.model, { separator: true }) * ROW_HEIGHT) + 'px';
  S.Wire.relayout(f.c);
  const calls = ppageRows.installPageFetch(f);
  t.after(() => { globalThis.HistoryPageFetch = undefined; });

  ppageRows.dragSelection(f, 0, 0, 700, COLS - 1);
  const pending = S.Wire.copyTextSync(f.c.sessionId);
  assert.equal(pending.pending, true);
  assert.ok(pending.missingRows > 64 * 10, 'the selection really spans over 64 pages: ' + pending.missingRows + ' rows');

  const before = S.copyHarness.writes.length;
  const result = await S.Wire.copyAsync(f.c.sessionId, 'clean');
  assert.deepEqual(result, { ok: false, reason: 'too-long' });
  assert.deepEqual(calls, [], 'nothing is loaded');
  assert.equal(S.copyHarness.writes.length, before, 'and nothing is written');
  assert.deepEqual(S.copyHarness.toasts, ['Selection too long to copy (over ' + S.Seam.MAX_COPY_LOAD_PAGES + ' pages); select less']);
  assert.equal(S.copyHarness.toasts[0], 'Selection too long to copy (over 64 pages); select less');
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------
// An overlap landing
// ------------------------------------------------------------------------------------------------

S.test('an overlap landing drops the repeated live rows and keeps the rest', (t) => {
  // Live row PINNED+0 repeats a selected transcript row's words; PINNED+1 does not; PINNED+2 repeats
  // them again but sits at the cut, so the overlap drop leaves it alone.
  const lines = S.LIVE_LINES.slice();
  lines[PINNED] = 'tenth row';
  lines[PINNED + 1] = 'live-only words here';
  lines[PINNED + 2] = 'ninth row';
  const f = ppageRows.copyFixture(t, { liveLines: lines, cut: { cut: 9, kind: 'overlap', by: null, run: 1, overlap: 2, repeat: 2, extra: 0, reason: null, verified: true, hidden: 0, below: 0, landing: 'entry', liveRow: 2 } });
  S.Wire.attach(f.c);
  ppageRows.dragSelection(f, 60, 0, 78, COLS - 1);

  const text = S.Wire.copyTextSync(f.c.sessionId, 'shown').text;
  assert.equal(ppageRows.countOccurrences(text, 'tenth row'), 1, 'the repeated row appears once: ' + JSON.stringify(text));
  assert.equal(ppageRows.countOccurrences(text, 'ninth row'), 2, 'a row at the cut is kept: ' + JSON.stringify(text));
  assert.equal(ppageRows.countOccurrences(text, 'live-only words here'), 1, 'a row the transcript does not hold is kept');

  // With no proven overlap (the safe default) nothing is dropped.
  f.c._continuousCut = { cut: 9, kind: 'proven', by: 'twin', run: 1, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 0, below: 0, landing: 'entry' };
  const kept = S.Wire.copyTextSync(f.c.sessionId, 'shown').text;
  assert.equal(ppageRows.countOccurrences(kept, 'tenth row'), 2, 'nothing is dropped without a live row count');
  assert.equal(ppageRows.countOccurrences(kept, 'ninth row'), 2);

  // cutLiveRow 0 is "no overlap" too, so it drops nothing.
  f.c._continuousCut = { cut: 9, kind: 'overlap', by: null, run: 1, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 0, below: 0, landing: 'entry', liveRow: 0 };
  assert.equal(ppageRows.countOccurrences(S.Wire.copyTextSync(f.c.sessionId, 'shown').text, 'tenth row'), 2);
  S.Wire.detach(f.c);
});

S.test('cutRecord carries the join\'s live row to the wire as a plain field of the record', (t) => {
  // row-join.js `proved()` (row-join.js:213) attaches verified/hidden/below only, so
  // `liveRow` exists on the `overlap` candidates alone -- the fact is real but not carried.
  const record = S.HistorySeamRejoin.cutRecord(ppageRows.joinedWith(PINNED + 1), 'entry');
  assert.equal(record.liveRow, PINNED + 1, 'the wire reads the landing\'s live row off the record');
  assert.ok(Object.keys(record).includes('liveRow'), 'it is a plain enumerable field of the record');
  assert.equal(JSON.parse(JSON.stringify(record)).liveRow, PINNED + 1, 'so it survives the JSON round trip the beacons use');
  assert.equal(S.HistorySeamRejoin.cutRecord(ppageRows.joinedWith(undefined), 'entry').liveRow, null, 'a join with no live row reads null');
  assert.equal(S.HistorySeamRejoin.cutRecord(ppageRows.joinedWith(null), 'entry').liveRow, null, 'and so does an explicit null');
  // A `proven` join carries no live row at all (`proved()` attaches verified/hidden/below): the record says null.
  const proven = ppageRows.joinedWith(undefined);
  proven.join.kind = 'proven';
  proven.join.by = 'twin';
  assert.equal(S.HistorySeamRejoin.cutRecord(proven, 'entry').liveRow, null, 'a proven landing names no live row');

  // The same drop the literal-record overlap test above asserts, driven this time by the record history-seam-rejoin.js
  // itself builds: live row PINNED repeats a selected transcript row and is dropped, the row at the cut is kept.
  const lines = S.LIVE_LINES.slice();
  lines[PINNED] = 'tenth row';
  lines[PINNED + 1] = 'live-only words here';
  lines[PINNED + 2] = 'ninth row';
  const f = ppageRows.copyFixture(t, { liveLines: lines });
  f.c._continuousCut = S.HistorySeamRejoin.cutRecord(ppageRows.joinedWith(PINNED), 'entry');
  S.Wire.attach(f.c);
  ppageRows.dragSelection(f, 60, 0, 78, COLS - 1);
  const text = S.Wire.copyTextSync(f.c.sessionId, 'shown').text;
  assert.equal(ppageRows.countOccurrences(text, 'tenth row'), 1, 'the repeated row appears once: ' + JSON.stringify(text));
  assert.equal(ppageRows.countOccurrences(text, 'ninth row'), 2, 'the row at the cut is kept');
  assert.equal(ppageRows.countOccurrences(text, 'live-only words here'), 1, 'a row the transcript does not hold is kept');
  S.Wire.detach(f.c);
});
'use strict';
// @test-inputs: ../../../public/js/history-scroller.js
const S = require('../state');
const pwithFetch = require('../parts/01-with-fetch');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ANCHOR_LIVE_ROW = 'a live screen row with no twin in the transcript, long enough to vote';



test('pane ownership: all child siblings close before a late fetch-ahead frame can run during teardown', async (t) => {
  const originalFetch = global.fetch;
  const panes = [];
  const requests = [];
  let lateFrame;
  let frameError;
  let frameCompleted = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  global.fetch = async (url) => {
    requests.push(url);
    return { status: 200, json: async () => S.sourceBody(20, 0, 9000, { olderCursor: null, reachedStart: true }) };
  };
  try {
    await t.test('the child owns two siblings and queues a real fetch-ahead frame', (child) => {
      panes.push(pwithFetch.mountedPane(undefined, child));
      const p = pwithFetch.pagedPane(undefined, child);
      panes.push(p);
      const est = S.Pages.offsetOfPage(p.c._transcriptModel, 0);
      p.scroller.scrollTop = Math.max(0, (est - 40) * 18);
      assert.equal(p.c.active, true);
      assert.equal(requests.length, 0);
      lateFrame = new Promise((resolve, reject) => {
        setImmediate(() => {
          try {
            p.HS.runFetchAhead(p.c);
            frameCompleted = true;
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      }).catch((error) => { frameError = error; }); // REPORT: propagated after the owned callback settles below
    });
    await lateFrame;
    if (frameError) throw frameError;
    assert.equal(frameCompleted, true, 'the actual late frame completed');
    for (const p of panes) {
      assert.equal(p.c.active, false);
      assert.equal(p.HS.isMounted(p.c), false);
    }
    assert.equal(requests.length, 0, 'no sibling pane may fetch while its owner is tearing down');
  } finally {
    try {
      for (const p of panes) {
        p.c.exit({ silent: true });
        if (p.c._transcriptAborters) for (const index of p.c._transcriptAborters.keys()) S.HistoryPageFetch.abortTranscriptPage(p.c, index);
        if (p.c._aborters) for (const aborter of p.c._aborters) aborter.abort();
      }
      if (lateFrame) await lateFrame;
      await pwithFetch.flush();
      if (frameError) throw frameError;
    } finally {
      t.mock.timers.reset();
      global.fetch = originalFetch;
    }
  }
});

test('pane ownership: a reported close fault still restores fixture globals and releases all owned siblings', async (t) => {
  const callbacks = [];
  const owner = { after(fn) { callbacks.push(fn); } };
  const originalSerializer = globalThis.LiveRowsSerializer;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalFetch = global.fetch;
  const panes = [];
  const fault = new Error('chosen fixture close fault');
  let realExit;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  global.fetch = async () => { throw new Error('this fixture fault case must not fetch'); };
  try {
    const p = pwithFetch.seamPane(owner, { rows: [] });
    panes.push(p);
    pwithFetch.frameDriver(owner, p);
    const sibling = pwithFetch.seamPane(owner, { rows: ['a distinct nested serializer row'] });
    panes.push(sibling);
    pwithFetch.frameDriver(owner, sibling);
    realExit = p.c.exit;
    p.c.exit = (opts) => { realExit.call(p.c, opts); throw fault; };
    await assert.rejects(callbacks[0](), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.ok(error.errors.includes(fault), 'the actual owner callback reports the selected close fault');
      return true;
    });
    for (const sibling of panes) {
      assert.equal(sibling.c.active, false, 'even a reported close fault must close every owned sibling');
      assert.equal(sibling.HS.isMounted(sibling.c), false);
    }
    assert.equal(S.paneOwners.has(owner), false, 'the owning context metadata is released');
    assert.equal(globalThis.LiveRowsSerializer, originalSerializer, 'the serializer is restored despite the close fault');
    assert.equal(globalThis.requestAnimationFrame, originalRaf, 'the RAF global is restored despite the close fault');
  } finally {
    try {
      if (realExit) panes[0].c.exit = realExit;
      for (const p of panes) {
        if (p.c.active || p.c._hs) p.c.exit({ silent: true });
        if (p.c._transcriptAborters) for (const index of p.c._transcriptAborters.keys()) S.HistoryPageFetch.abortTranscriptPage(p.c, index);
        if (p.c._aborters) for (const aborter of p.c._aborters) aborter.abort();
      }
      await pwithFetch.flush();
    } finally {
      if (originalSerializer === undefined) delete globalThis.LiveRowsSerializer; else globalThis.LiveRowsSerializer = originalSerializer;
      if (originalRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = originalRaf;
      global.fetch = originalFetch;
      t.mock.timers.reset();
    }
  }
});

// ===========================================================================
// The landing's layout shift is on the wire.
// ===========================================================================
S.documentTotal = (c) => S.Pages.totalRows(c._transcriptModel, { separator: true });
S.pageFetchRows = (c) => c.beacons.filter((b) => b.event === 'history-page-fetch');

test('an ok landing emits history-page-fetch with shift = document rows after − before (rows landed minus the estimate they replaced)', async (t) => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ status: 200, json: async () => S.sourceBody(100, 8000, 9000) });
  try {
    const p = pwithFetch.pagedPane(undefined, t);
    const c = p.c;
    const totalBefore = S.documentTotal(c);
    const estimateBefore = S.Pages.offsetOfPage(c._transcriptModel, 0);
    await S.HistoryPageFetch.fetchTranscriptPage(c, 1, 'oc-9000', 'older');
    const totalAfter = S.documentTotal(c);
    const estimateAfter = S.Pages.offsetOfPage(c._transcriptModel, 1);
    const rows = S.pageFetchRows(c);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].details.outcome, 'ok');
    assert.ok(Number.isInteger(rows[0].details.shift), 'shift is an integer');
    assert.equal(rows[0].details.shift, totalAfter - totalBefore);
    assert.equal(rows[0].details.shift, rows[0].details.rows - (estimateBefore - estimateAfter));
    assert.notEqual(rows[0].details.shift, rows[0].details.rows, 'the estimate above shrank, so the shift is not the rows alone');
  } finally {
    global.fetch = originalFetch;
  }
});

test('failed, retried and aborted fetches carry no shift key', async (t) => {
  const originalFetch = global.fetch;
  try {
    for (const kind of ['503', 'timeout', 'malformed']) {
      S.mock.timers.enable({ apis: ['setTimeout'] });
      global.fetch = async () => {
        if (kind === 'timeout') throw new Error('timeout');
        if (kind === 'malformed') return { status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
        return { status: 503, json: async () => ({ ok: false, error: 'history_window_unavailable', state: 'retryable-error' }) };
      };
      const p = pwithFetch.pagedPane(undefined, t);
      const c = p.c;
      await S.HistoryPageFetch.fetchTranscriptPage(c, 1, 'oc-9000', 'older');
      for (const ms of [500, 1000, 2000]) { S.mock.timers.tick(ms); await pwithFetch.flush(); }
      const rows = S.pageFetchRows(c);
      assert.deepEqual(rows.map((r) => r.details.outcome), ['retry', 'retry', 'retry', 'failed'], kind);
      for (const row of rows) assert.equal('shift' in row.details, false, kind + ' ' + row.details.outcome);
      c.exit({ silent: true });
      S.mock.timers.reset();
    }
    // aborted: the request is held, then the reader tears down
    global.fetch = (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
    const p = pwithFetch.pagedPane(undefined, t);
    const c = p.c;
    const pending = S.HistoryPageFetch.fetchTranscriptPage(c, 1, 'oc-9000', 'older');
    S.HistoryPageFetch.abortTranscriptPage(c, 1);
    await pending;
    const rows = S.pageFetchRows(c);
    assert.deepEqual(rows.map((r) => r.details.outcome), ['aborted']);
    assert.equal('shift' in rows[0].details, false);
  } finally {
    global.fetch = originalFetch;
    S.mock.timers.reset();
  }
});

test('the seam landing and a rebase report shift around their own insert (a rebase: new document minus the old one)', (t) => {
  // continuous page-0 seam landing, cut against the live screen
  {
    const rows = S.numbered(70);
    const p = pwithFetch.followPane(t, rows, rows.slice(50));
    const c = p.c;
    c._transcriptModel.pages.delete(0);
    const before = S.documentTotal(c);
    const outcome = S.HistoryAppSeam.applyTranscriptWindowBody(c, S.bodyOf(rows), 200, { index: 0, direction: 'newer', cursor: 'nc-0' });
    assert.equal(outcome.ok, true);
    assert.ok(Number.isInteger(outcome.shift));
    assert.equal(outcome.shift, S.documentTotal(c) - before, 'seam landing');
  }
  // continuous rebase (cursorStale) through landSeamPage
  {
    const rows = S.numbered(70);
    const p = pwithFetch.followPane(t, rows, rows.slice(50));
    const c = p.c;
    const before = S.documentTotal(c);
    const outcome = S.HistoryAppSeam.applyTranscriptWindowBody(c, S.bodyOf(S.numbered(30, 'new'), { cursorStale: true }), 200, { index: 3, direction: 'older' });
    assert.equal(outcome.rebased, true);
    assert.equal(outcome.shift, S.documentTotal(c) - before, 'continuous rebase');
  }
  // plain rebase: the old model held more than the rebuilt one
  {
    const p = pwithFetch.pagedPane(undefined, t);
    const c = p.c;
    c._continuousSegment = false;
    S.HistoryAppSeam.applyTranscriptWindowBody(c, S.sourceBody(60, 8400, 9000), 200, { index: 1, direction: 'older' });
    const before = S.documentTotal(c);
    const outcome = S.HistoryAppSeam.applyTranscriptWindowBody(c, Object.assign(S.sourceBody(40, 900, 1000), { cursorStale: true }), 200, { index: 3, direction: 'older' });
    assert.equal(outcome.rebased, true);
    assert.equal(outcome.shift, S.documentTotal(c) - before, 'plain rebase');
    assert.ok(outcome.shift < 0, 'the old model held more: negative shift');
  }
});


// ===========================================================================
// A page landing holds the row under the top edge
// only while that row is still SHOWN after the landing. A seam landing that hides it -- a cut
// moving up -- re-selects the anchor (rule a: the distance to the live terminal's rest is what
// stays constant), exactly as CSS scroll anchoring re-selects an anchor node that was removed.
// ===========================================================================

S.anchorSessions = 0;

test('a refresh landing that hides the anchored page-0 row re-selects the anchor -- the reader keeps its distance to rest, not the hidden row px', (t) => {
  const N = 250;
  const rh = 18;
  const rows = S.numbered(N);
  const p = pwithFetch.anchorPane(t, rows);
  const c = p.c;
  assert.equal(c._continuousCut.kind, 'none', 'entry: no twin, nothing cut');
  assert.equal(c._continuousCut.landing, 'entry');
  assert.equal(c._transcriptModel.rowCounts.get(0), N, 'entry shows every raw row');
  p.scroller.scrollTop = p.HS.restOf(c) - 100; // 100 px above rest: the top edge sits just above the divider
  const before = p.scroller.scrollTop;
  const anchoredRow = Math.floor(before / rh) - S.Pages.rangeOfPage(c._transcriptModel, 0).from;
  assert.ok(anchoredRow >= 152, `the top edge rides page-0 row ${anchoredRow}, one the refresh will hide`);
  // The painted region the reader proves below the divider: document rows 152..345, its first three the transcript's rows 152..154.
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 346, pinned: 0, floor: 0, from: 152, rows: pwithFetch.anchorPaintedRegion(rows, 152, 346, 152) });
  p.screen.rows = [ANCHOR_LIVE_ROW];
  const outcome = pwithFetch.refreshLanding(c, rows);
  assert.equal(outcome.ok, true);
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.landing, 'refresh');
  assert.equal(c._continuousCut.cut, 152, 'the join proved at transcript row 152');
  assert.equal(c._transcriptModel.rowCounts.get(0), 152, 'page 0 shrank from 250 to 152 rows');
  assert.ok(anchoredRow >= c._transcriptModel.rowCounts.get(0), 'the anchored row is one the landing hid');
  const distanceToRest = p.HS.restOf(c) - p.scroller.scrollTop;
  assert.ok(Math.abs(distanceToRest - 100) <= 1, `the distance to rest is held at 100 px (got ${distanceToRest})`);
});

test('the same landing with the top edge on a page-0 row above the new cut keeps that row at the same px (rule b)', (t) => {
  const N = 250;
  const rh = 18;
  const rows = S.numbered(N);
  const p = pwithFetch.anchorPane(t, rows);
  const c = p.c;
  assert.equal(c._continuousCut.kind, 'none');
  assert.equal(c._transcriptModel.rowCounts.get(0), N);
  p.scroller.scrollTop = (S.Pages.rangeOfPage(c._transcriptModel, 0).from + 100) * rh; // page-0 row 100, above the cut the refresh proves
  const before = p.scroller.scrollTop;
  const anchoredRow = Math.floor(before / rh) - S.Pages.rangeOfPage(c._transcriptModel, 0).from;
  assert.ok(anchoredRow < 152, `the top edge rides page-0 row ${anchoredRow}, above the cut`);
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 346, pinned: 0, floor: 0, from: 152, rows: pwithFetch.anchorPaintedRegion(rows, 152, 346, 152) });
  p.screen.rows = [ANCHOR_LIVE_ROW];
  const outcome = pwithFetch.refreshLanding(c, rows);
  assert.equal(outcome.ok, true);
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.landing, 'refresh');
  assert.equal(c._transcriptModel.rowCounts.get(0), 152);
  assert.ok(anchoredRow < c._transcriptModel.rowCounts.get(0), 'the anchored row is still shown');
  assert.ok(Math.abs(p.scroller.scrollTop - before) <= 1, `the row stays at the same px (${before} -> ${p.scroller.scrollTop})`);
});

test('20 alternating landings move the cut up and down; the anchored row is re-selected every time and the distance to rest never moves more than 1 px', (t) => {
  const N = 250;
  const rh = 18;
  const rows = S.numbered(N);
  const p = pwithFetch.anchorPane(t, rows);
  const c = p.c;
  assert.equal(c._continuousCut.kind, 'none');
  // The top edge exactly on the row the cut moves: the row just past the last page-0 row (the divider row), one row above rest.
  p.scroller.scrollTop = (S.Pages.rangeOfPage(c._transcriptModel, 0).from + N) * rh;
  const start = p.HS.restOf(c) - p.scroller.scrollTop;
  assert.equal(start, rh, 'the reader starts one row above rest');
  const cuts = [152, 100];
  let atRest = 0;
  for (let step = 0; step < 20; step += 1) {
    const proved = step % 2 === 0;
    const cut = cuts[(step >> 1) % cuts.length];
    p.screen.rows = proved ? rows.slice(cut) : [ANCHOR_LIVE_ROW];
    const outcome = pwithFetch.refreshLanding(c, rows);
    assert.equal(outcome.ok, true, `step ${step}`);
    assert.equal(c._continuousCut.landing, 'refresh', `step ${step}`);
    assert.equal(c._continuousCut.kind, proved ? 'proven' : 'none', `step ${step}`);
    assert.equal(c._transcriptModel.rowCounts.get(0), proved ? cut : N, `step ${step}: page 0 shows the rows the join kept`);
    const rest = p.HS.restOf(c);
    assert.ok(p.scroller.scrollTop <= rest + 0.5, `step ${step}: never pushed past rest`);
    if (p.HS.isAtRest(c)) atRest += 1;
    const distance = rest - p.scroller.scrollTop;
    assert.ok(Math.abs(distance - start) <= 1, `step ${step}: distance to rest ${distance} (start ${start}, cut ${proved ? cut : 'none'})`);
    // Re-selected onto the row the cut moved: the row just past the last page-0 row of the NEW model.
    const range = S.Pages.rangeOfPage(c._transcriptModel, 0);
    assert.equal(p.scroller.scrollTop / rh, range.from + c._transcriptModel.rowCounts.get(0), `step ${step}: the top edge rides the new model's divider row`);
  }
  assert.equal(atRest, 0, 'the reader never came to rest on its own');
});

// ---- The landing diagnostics on an unproven seam landing --------------------------
// `joinSeamPage` records `diag` (row-join.js landingDiag) whenever findJoin lands `none`; `cutRecord` copies the fields onto the cut
// record and `joinDiag` reports them on the beacon. No proof is relabelled by time any more, so a `none` now
// stays `none` -- the diagnostics still travel, and they are the whole story of why nothing was proven.

test('a `none` landing records dup/blk, and the join/cut/painted it reports are findJoin\'s own answer on the same inputs', (t) => {
  const rows = S.numbered(20);
  const screen = { rows: [rows[7], 'a live row the page does not have, long enough'] }; // fewer than 3 rows: no run can be a twin
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
  assert.equal(c._continuousCut.kind, 'none');
  // The same inputs joinSeamPage itself passes: no painted state (from 0, no rows), page 0 as the transcript, no kinds. No `notAfter` --
  // the write boundary is not an input to the join any more.
  const direct = S.PaintedRows.findJoin({ transcriptRows: rows, painted: { from: 0, rows: [] }, liveRows: screen.rows });
  assert.equal(direct.kind, 'none');
  const record = c._continuousCut;
  assert.equal(record.cut, direct.cut, 'the cut is findJoin\'s own');
  assert.equal(record.run, null);
  assert.equal(record.overlap, 0);
  assert.equal(record.repeat, 0);
  assert.equal(record.extra, 0);
  assert.equal(record.reason, direct.reason);
  assert.equal(record.page, undefined, 'page 0 is the default and is not named');
  assert.equal(record.cut, rows.length, 'nothing is hidden: the whole page is kept');
  assert.equal(c._transcriptModel.pages.get(0).length, rows.length);
  assert.equal(c._transcriptModel.painted, null, 'no painted state: no region');
  assert.deepEqual(Object.keys(record).sort(), ['below', 'blk', 'by', 'cut', 'dup', 'extra', 'hidden', 'kind', 'landing', 'liveRow', 'lossAt', 'lossCls', 'overlap', 'reason', 'repeat', 'run', 'verified', 'why'].sort(), 'the diagnostics are the only addition on top of the base `by`/`verified`/`hidden` keys (`below` and `liveRow` are added)');
  assert.equal(record.by, null, 'an unproven landing has no proof to name');
  assert.equal(record.verified, false);
  assert.equal(record.hidden, 0);
  assert.equal(record.dup, 1, 'row 7 of the page is on the screen already');
  assert.equal(record.blk, 'other', 'the page tail is plain text (nothing else to name)');
  // The refusal's own name travels with them.
  // Only live row 0 is a known page row, so the word cut's walk starts there; its second row holds words the page's tail never
  // wrote, and the walk's loss guard fires at the page's last row -- `lossAt` is that row's distance from the page's end, `lossCls` its class.
  assert.equal(record.why, 'loss', 'the screen holds a row the page never wrote, so no prefix of the screen is ever covered by the page tail');
  assert.equal(record.lossAt, 1, 'the loss guard fired at T 19, the page\'s last row');
  assert.equal(record.lossCls, 'other', 'and that row is plain text (nothing else to name)');
  const diag = S.HistoryAppSeam.joinDiag(c);
  assert.equal(diag.joinDup, 1);
  assert.equal(diag.joinBlk, 'other');
  assert.equal(diag.joinWhy, record.why, 'the beacon reports the same refusal');
  assert.equal(diag.joinLossAt, record.lossAt);
  assert.equal(diag.joinLossCls, record.lossCls || null, 'the record\'s empty class is the beacon\'s null: there is no refusing row to name');
  assert.equal(diag.joinKind, 'none');
});

test('a `none` the time proof used to relabel `proven` stays `none` -- and still carries its diagnostics', (t) => {
  const rows = S.TIME_ROWS;
  const p = pwithFetch.timePane(t);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: null } }), { reason: 'entry' });
  // There is no proof by time -- the empty region the boundary draws says nothing about content, so
  // the landing keeps the honest answer (nothing on the screen is a known row of the page) instead of being relabelled `proven`.
  assert.equal(c._continuousCut.kind, 'none', 'no content proof backs this composition: it stays `none`');
  assert.equal(c._continuousCut.by, null, '`by` is never \'time\'');
  assert.equal(c._continuousCut.verified, false);
  assert.equal(c._continuousCut.hidden, 0, 'nothing is hidden on an unproven landing');
  assert.equal(c._continuousCut.reason, 'noknown', 'the refusal is the join\'s own');
  assert.equal(c._continuousCut.cut, 60, 'the whole page is kept');
  // The diagnostics are still computed and still travel -- the record is the same unproven-landing shape as any other.
  assert.equal(c._continuousCut.dup, 0, 'no live row is in the page');
  assert.equal(c._continuousCut.blk, 'other', 'and the page tail nothing on the screen holds is plain text');
  assert.equal(c._continuousCut.why, 'noknown');
  assert.equal(c._continuousCut.lossAt, null);
  assert.equal(c._continuousCut.lossCls, '');
  const diag = S.HistoryAppSeam.joinDiag(c);
  assert.equal(diag.joinKind, 'none', 'the beacon reports the same landing');
  assert.equal(diag.joinDup, c._continuousCut.dup, 'the beacon reports the same numbers');
  assert.equal(diag.joinBlk, c._continuousCut.blk);
  assert.equal(diag.joinWhy, c._continuousCut.why);
  assert.equal(diag.paintedTimeFrom, 140, 'the draw start is untouched: the time boundary still applies');
  assert.equal(diag.paintedSkipped, 40);
  assert.equal(diag.paintedFence, null, 'no fence on the beacon');
});

test('a proven and an overlap landing carry no diagnostics -- the record keeps its base shape', (t) => {
  const rows = S.numbered(20);
  const proved = pwithFetch.seamPane(t, { rows: rows.slice(17) }); // the page tail is on the screen: a real twin
  S.landSeamPage(proved.c, S.bodyOf(rows), { reason: 'entry' });
  assert.equal(proved.c._continuousCut.kind, 'proven');
  assert.ok(!('dup' in proved.c._continuousCut) && !('blk' in proved.c._continuousCut), 'no diag on a proof');
  // Nor the refusal's own name -- there was nothing to refuse.
  assert.ok(!('why' in proved.c._continuousCut) && !('lossAt' in proved.c._continuousCut) && !('lossCls' in proved.c._continuousCut), 'no refusal on a proof');
  assert.equal(S.HistoryAppSeam.joinDiag(proved.c).joinDup, null);
  assert.equal(S.HistoryAppSeam.joinDiag(proved.c).joinBlk, null);
  assert.equal(S.HistoryAppSeam.joinDiag(proved.c).joinWhy, null);
  assert.equal(S.HistoryAppSeam.joinDiag(proved.c).joinLossAt, null);
  assert.equal(S.HistoryAppSeam.joinDiag(proved.c).joinLossCls, null);

  const overlapped = pwithFetch.seamPane(t, { rows: ['a live row the transcript never wrote, long enough to matter'].concat(rows.slice(17)) });
  S.landSeamPage(overlapped.c, S.bodyOf(rows), { reason: 'entry' });
  assert.equal(overlapped.c._continuousCut.kind, 'overlap');
  assert.ok(!('dup' in overlapped.c._continuousCut) && !('blk' in overlapped.c._continuousCut), 'no diag on an overlap');
  assert.ok(!('why' in overlapped.c._continuousCut) && !('lossAt' in overlapped.c._continuousCut) && !('lossCls' in overlapped.c._continuousCut), 'no refusal on an overlap');
  assert.equal(S.HistoryAppSeam.joinDiag(overlapped.c).joinDup, null);
  assert.equal(S.HistoryAppSeam.joinDiag(overlapped.c).joinBlk, null);
  assert.equal(S.HistoryAppSeam.joinDiag(overlapped.c).joinWhy, null);
  assert.equal(S.HistoryAppSeam.joinDiag(overlapped.c).joinLossAt, null);
  assert.equal(S.HistoryAppSeam.joinDiag(overlapped.c).joinLossCls, null);
});

// ---- A fullscreen app the user scrolled UP shows a screen in the middle of the
// transcript. The rows below that screen are the APP's -- it painted them on the way down and can scroll back to them -- so a
// candidate cut may leave that many transcript rows unshown, up to the count the recorder measured (`state().below` = hi - top)
// and only while the live screen lies inside the window (a count alone lets a coincidental twin near the end
// through). With no measured allowance the rule is exact: nothing below the cut may go unshown.
// `appBelow` reaches findJoin from `store.stateOf().below`; a rotated file / an older host sends no `below` at all and that is 0.
// A 60-row transcript of distinct multi-word rows, and the screen showing rows [20, 44): 16 rows (44..59) below it.
S.BELOW_T = S.numbered(60);
S.BELOW_LIVE = S.BELOW_T.slice(20, 44);
S.belowJoin = (liveRows, appBelow, painted) => S.PaintedRows.findJoin({
  transcriptRows: S.BELOW_T, painted: painted || { from: 0, rows: [] }, liveRows, ...(appBelow === undefined ? {} : { appBelow }),
});

test('appBelow 0 -- an unshown transcript tail proves nothing, exactly as today (none, nothing hidden)', () => {
  assert.deepEqual(S.belowJoin(S.BELOW_LIVE, 0), { kind: 'none', cut: 60, reason: 'unverified', verified: false, hidden: 0, below: 0 });
  assert.deepEqual(S.belowJoin(S.BELOW_LIVE), S.belowJoin(S.BELOW_LIVE, 0), 'an absent appBelow is 0 byte for byte');
  assert.deepEqual(S.belowJoin(S.BELOW_LIVE, undefined), S.belowJoin(S.BELOW_LIVE, 0), 'and so is an explicit undefined');
  assert.equal(S.belowJoin(S.BELOW_LIVE).below, 0, 'every record carries `below`, and a refusal carries 0');
});

test('appBelow 16 covers exactly the 16 rows below the screen -- proven, cut 20, below 16, hidden 40', () => {
  const join = S.belowJoin(S.BELOW_LIVE, 16);
  assert.deepEqual(join, { kind: 'proven', by: 'twin', cut: 20, index: 0, run: 24, verified: true, hidden: 40, below: 16 });
  assert.equal(join.hidden, S.BELOW_T.length - join.cut, '`hidden` is still the rows the transcript stops showing');
  assert.equal(join.below, 16, '`below` is the rows the APP holds below the screen (T.length - i), labelled beside `hidden`');
  assert.equal(join.hidden - join.below, S.BELOW_LIVE.length, 'the rows the window covers above the unshown tail are exactly the rows on the screen');
});

test('appBelow 15 is one row short of the unshown tail -- refused, nothing hidden', () => {
  assert.deepEqual(S.belowJoin(S.BELOW_LIVE, 15), { kind: 'none', cut: 60, reason: 'unverified', verified: false, hidden: 0, below: 0 });
  assert.equal(S.belowJoin(S.BELOW_LIVE, 17).below, 16, 'a larger allowance proves the same window and reports the true count, never the allowance');
});

test('a coincidental unique twin near the end refuses even with a large appBelow -- the live screen must lie inside the window', () => {
  // The screen shows transcript rows 30..34 AND a coincidental run of rows 50..52 (both unique in the transcript). The count rule
  // alone would prove the cut at 30: 25 rows (35..59) are below the screen and appBelow is 60, so they are all "held by the app".
  // It refuses: the screen's rows 50..52 are not inside the window T[30, 35), so the screen is not the transcript's rows
  // 30..34 and nothing may be cut on the strength of it.
  const coincidental = S.belowJoin(S.BELOW_T.slice(30, 35).concat(S.BELOW_T.slice(50, 53)), 60);
  assert.deepEqual(coincidental, { kind: 'none', cut: 60, reason: 'unverified', verified: false, hidden: 0, below: 0 });
  // The control: the same screen without the coincidence proves at 30 with below 25 (35..59 are the app's).
  assert.deepEqual(S.belowJoin(S.BELOW_T.slice(30, 35), 60), { kind: 'proven', by: 'twin', cut: 30, index: 0, run: 5, verified: true, hidden: 30, below: 25 });
});

test('the painted-twin path: painted rows above a mid-transcript live window prove with sufficient appBelow, below = the rows past the window', () => {
  // Painted rows 100..109 redraw transcript rows 10..19 and the screen shows 20..43: the terminal redraws T 19..43 contiguously,
  // so the bottom-most painted twin (T 19) is the join -- and T 44..59 (16 rows) are the app's, exactly what the store reported.
  const painted = { from: 100, rows: S.BELOW_T.slice(10, 20) };
  assert.deepEqual(S.belowJoin(S.BELOW_LIVE, 16, painted), { kind: 'proven', by: 'twin', cut: 19, index: 109, run: 25, verified: true, hidden: 41, below: 16 });
  assert.deepEqual(S.belowJoin(S.BELOW_LIVE, 15, painted), { kind: 'none', cut: 60, reason: 'unverified', verified: false, hidden: 0, below: 0 }, 'one row short of the window: refused');
  assert.deepEqual(S.belowJoin(S.BELOW_LIVE, undefined, painted), { kind: 'none', cut: 60, reason: 'unverified', verified: false, hidden: 0, below: 0 }, 'with no measured allowance the painted twin is refused as it is today');
});

test('the cut record carries `below`, and the beacon\'s joinDiag carries `joinBelow`', (t) => {
  const rows = S.numbered(60);
  const screen = { rows: rows.slice(20, 44) };
  const p = pwithFetch.seamPane(t, screen);
  // The store's own frame, as the host sends it: 44 rows painted, the app holding 16 below its screen.
  S.PaintedRows.noteFrame({ id: p.c.sessionId }, { epoch: 1, top: 44, pinned: 0, floor: 0, revision: 0, breaks: [], below: 16, from: 44, rows: [] });
  t.after(() => S.PaintedRows.drop(p.c.sessionId));
  S.landSeamPage(p.c, S.bodyOf(rows), { reason: 'entry' });
  const record = p.c._continuousCut;
  assert.equal(record.kind, 'proven');
  assert.equal(record.cut, 20);
  assert.equal(record.hidden, 40);
  assert.equal(record.below, 16, 'the record says how many rows the app held below the screen this proof leaned on');
  const diag = S.HistoryAppSeam.joinDiag(p.c);
  assert.equal(diag.joinBelow, 16, 'the crossing beacon reports it as joinBelow');
  assert.equal('below' in record, true, 'the key is on every record');

  // The same landing with no measured allowance: the old rule, `below: 0` on the record and on the beacon.
  S.PaintedRows.drop(p.c.sessionId); // the pane's session: a store with no state is what an older host's frame leaves behind
  const q = pwithFetch.seamPane(t, screen);
  S.landSeamPage(q.c, S.bodyOf(rows), { reason: 'entry' });
  assert.equal(q.c._continuousCut.kind, 'none');
  assert.equal(q.c._continuousCut.below, 0);
  assert.equal(S.HistoryAppSeam.joinDiag(q.c).joinBelow, 0, 'a refusal reports 0, never null: the rule ran and allowed nothing');
  assert.equal(S.HistoryAppSeam.joinDiag({ _continuousCut: null }).joinBelow, null, 'and with no cut record at all the beacon value is null');
});

// ===========================================================================
// reader-scroll-write (a light wheel-up jumped the reader far to the top of its document and the
// chain then fetched many pages, with no telemetry row naming the write).
// The two best-effort beacons that name the site -- `history-reader-scroll-write` (any movement bigger
// than one pane) and `history-reader-chain-advance` (a burst of chain advances). Instrumentation only:
// nothing here asserts a change to what the reader scrolls, anchors, fetches or parks.
// ===========================================================================
{ const __split_t = require('../../../lib/client-diag-handler'); S.createClientDiagHandler = __split_t.createClientDiagHandler; }
S.HRP = require('../../../public/js/history-reader-park');

S.scrollWriteBeacons = (c) => c.beacons.filter((b) => b.event === 'history-reader-scroll-write');
S.chainAdvanceBeacons = (c) => c.beacons.filter((b) => b.event === 'history-reader-chain-advance');

test('one applyAnchor jump larger than a pane sends exactly one coalesced history-reader-scroll-write beacon', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = pwithFetch.pagedPane(undefined, t); // the pane owns the teardown restorers, so it comes first
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const timers = pwithFetch.countCoalescingTimers(t, 1100);
  const c = p.c;
  const before = p.scroller.scrollTop;
  const target = before - 1000; // more than one pane (432)
  p.HS.applyAnchor(c, target);
  assert.equal(S.scrollWriteBeacons(c).length, 0, 'nothing is sent before the coalescing window closes');
  t.mock.timers.tick(1099);
  assert.equal(S.scrollWriteBeacons(c).length, 0, 'still nothing one tick early');
  t.mock.timers.tick(1);
  const beacons = S.scrollWriteBeacons(c);
  assert.equal(beacons.length, 1);
  assert.deepEqual(Object.keys(S.plain(beacons[0].details)).sort(), ['after', 'before', 'chainAdv1s', 'count', 'entries', 'firstSite', 'lastSite', 'oldestPage', 'panePx', 'residentPages', 'restPx', 'scrollTopPx', 'sinceMountMs', 'spacerPx', 'totalRows']);
  assert.equal(beacons[0].details.count, 1);
  assert.deepEqual(S.plain(beacons[0].details.entries), [`anchor:${Math.round(before)}>${Math.round(target)}`]);
  assert.equal(beacons[0].details.firstSite, 'anchor');
  assert.equal(beacons[0].details.lastSite, 'anchor');
  assert.equal(beacons[0].details.before, Math.round(before));
  assert.equal(beacons[0].details.after, Math.round(target));
  assert.equal(beacons[0].details.scrollTopPx, Math.round(target));
  assert.equal(beacons[0].details.panePx, 432);
  assert.equal(beacons[0].details.restPx, Math.round(parseFloat(c.spacerEl.style.height)));
  assert.equal(beacons[0].details.spacerPx, Math.round(parseFloat(c.spacerEl.style.height)));
  assert.equal(beacons[0].details.residentPages, 1);
  assert.equal(beacons[0].details.oldestPage, 0);
  assert.equal(beacons[0].details.chainAdv1s, 0);
  assert.ok(Number.isInteger(beacons[0].details.sinceMountMs) && beacons[0].details.sinceMountMs >= 0);
  assert.equal(timers.length, 1, 'the episode armed exactly one timer');
  t.mock.timers.tick(10000);
  assert.equal(S.scrollWriteBeacons(c).length, 1, 'and it never re-reports the same episode');
});

test('three big writes inside the window coalesce into ONE beacon with three entries in order', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = pwithFetch.pagedPane(undefined, t);
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  const H = parseFloat(c.spacerEl.style.height);
  const before = p.scroller.scrollTop;
  p.HS.applyAnchor(c, before - 1000); // site `anchor`
  const afterAnchor = p.scroller.scrollTop;
  p.HS.setSpacerHeightAnchored(c, H + 6000, 2000); // site `spacer`: a page landing above, height + scrollTop together
  const afterSpacer = p.scroller.scrollTop;
  p.HS.noteBigScroll(c, 'resume', 100, 4000, 4000); // site `resume`: the park module's own write
  t.mock.timers.tick(1100);
  const beacons = S.scrollWriteBeacons(c);
  assert.equal(beacons.length, 1, 'one beacon, not three');
  assert.equal(beacons[0].details.count, 3);
  assert.deepEqual(S.plain(beacons[0].details.entries), [
    `anchor:${Math.round(before)}>${Math.round(afterAnchor)}`,
    `spacer:${Math.round(afterAnchor)}>${Math.round(afterSpacer)}`,
    'resume:100>4000',
  ]);
  assert.equal(beacons[0].details.firstSite, 'anchor');
  assert.equal(beacons[0].details.lastSite, 'resume');
  assert.equal(beacons[0].details.before, Math.round(before), 'the beacon carries the FIRST movement\'s before...');
  assert.equal(beacons[0].details.after, 4000, '...and the LAST movement\'s after');
});

test('(park call site): the park module\'s own resume write (resumeAtBookmark) goes through the `resume` site beacon', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const beacons = [];
  const c = {
    _transcriptModel: S.Pages.createModel({ pageRows: 10 }),
    rowHeight: 10,
    scrollEl: { scrollTop: 0, clientHeight: 100 },
    cfg: { pageRows: 10 },
    _transcriptUrl: (cursor, rows, direction) => `/h?cursor=${cursor}&dir=${direction}&rows=${rows}`,
    _renderTranscript() {},
    sendDiag: (details, event) => beacons.push({ event, details }),
  };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ json: async () => ({ ok: true, rows: ['resumed row'], olderCursor: 'oc', reachedStart: false }) });
  try {
    const resumed = await S.HRP.resumeAtBookmark(c, { segment: 'transcript', pageIndex: 1, newerCursor: 'nc', olderCursor: null, rowOffsetInPage: 4 });
    assert.equal(resumed, true);
    assert.equal(c.scrollEl.scrollTop, 140, 'the write itself is unchanged: (one virtual page 10 + the bookmarked row 4) x 10 px');
    assert.equal(beacons.length, 0, 'nothing is sent before the coalescing window closes');
    t.mock.timers.tick(1100);
    const write = beacons.filter((b) => b.event === 'history-reader-scroll-write');
    assert.equal(write.length, 1);
    assert.deepEqual(S.plain(write[0].details.entries), ['resume:0>140']);
    assert.equal(write[0].details.firstSite, 'resume');
    assert.equal(write[0].details.count, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('a write that moves less than one pane records nothing and arms no timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = pwithFetch.pagedPane(undefined, t);
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const timers = pwithFetch.countCoalescingTimers(t, 1100);
  const c = p.c;
  p.HS.applyAnchor(c, p.scroller.scrollTop - 10); // one arrow-key row, not a pane
  assert.equal(c._bigScrollDiag, null, 'no episode was opened at all');
  assert.equal(timers.length, 0, 'and no timer was armed');
  t.mock.timers.tick(20000);
  assert.equal(S.scrollWriteBeacons(c).length, 0);
  assert.equal(timers.length, 0);
});

test('a clamped write records the target the browser refused, next to what it landed on', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = pwithFetch.pagedPane(undefined, t);
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  const before = p.scroller.scrollTop;
  p.HS.applyAnchor(c, -5000); // the browser clamps to 0
  assert.equal(p.scroller.scrollTop, 0, 'the fake scroller clamps exactly like a browser');
  t.mock.timers.tick(1100);
  const beacons = S.scrollWriteBeacons(c);
  assert.equal(beacons.length, 1);
  assert.deepEqual(S.plain(beacons[0].details.entries), [`anchor:${Math.round(before)}>0(t=-5000)`]);
  assert.equal(beacons[0].details.after, 0);
  assert.equal(beacons[0].details.scrollTopPx, 0);
});

test('a movement nobody wrote is recorded as native (with the focused element) and restored (layout move); one right after applyAnchor is not', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = pwithFetch.pagedPane(undefined, t); // no activeElement in this sandbox at all
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  const lastTop = p.scroller.scrollTop;
  p.scroller.scrollTop = lastTop - 1000; // the browser moved it: no instrumented write ran at all
  p.scroller.fire('scroll');
  t.mock.timers.tick(1100);
  const native = S.scrollWriteBeacons(c);
  assert.equal(native.length, 1);
  assert.deepEqual(S.plain(native[0].details.entries), [`native:${Math.round(lastTop)}>${Math.round(lastTop - 1000)}`, `restore:${Math.round(lastTop - 1000)}>${Math.round(lastTop)}`]);
  assert.equal(native[0].details.firstSite, 'native');
  assert.equal(native[0].details.lastSite, 'restore');
  assert.equal(p.scroller.scrollTop, lastTop, 'no input accounts for it: a layout move, restored');
  assert.equal(c._travelPx, 1000, 'and still counted as travel, exactly as before');

  const w = pwithFetch.pagedPane(undefined, t);
  w.box.document.activeElement = { tagName: 'TEXTAREA', className: 'helper extra-class' }; // first class only
  const wTop = w.scroller.scrollTop;
  w.scroller.scrollTop = wTop - 1000;
  w.scroller.fire('scroll');
  t.mock.timers.tick(1100);
  assert.deepEqual(S.plain(S.scrollWriteBeacons(w.c)[0].details.entries), [`native:${Math.round(wTop)}>${Math.round(wTop - 1000)}@textarea.helper`, `restore:${Math.round(wTop - 1000)}>${Math.round(wTop)}`]);

  const q = pwithFetch.pagedPane(undefined, t);
  const qc = q.c;
  const qBefore = q.scroller.scrollTop;
  q.HS.applyAnchor(qc, qBefore - 1000); // a programmatic write sets lastTop itself
  q.scroller.fire('scroll'); // the scroll event the write caused: scrollTop is exactly what was written
  t.mock.timers.tick(1100);
  const after = S.scrollWriteBeacons(qc);
  assert.equal(after.length, 1);
  assert.deepEqual(S.plain(after[0].details.entries), [`anchor:${Math.round(qBefore)}>${Math.round(qBefore - 1000)}`], 'no native entry rides along');
  assert.equal(after[0].details.count, 1);
});

test('unmountScroller flushes a pending episode synchronously and leaves no timer behind', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = pwithFetch.pagedPane(undefined, t);
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const observer = [];
  const timers = pwithFetch.countCoalescingTimers(t, 1100, observer);
  const c = p.c;
  p.HS.applyAnchor(c, p.scroller.scrollTop - 1000);
  assert.equal(S.scrollWriteBeacons(c).length, 0, 'nothing yet: the window is still open');
  assert.equal(observer.filter((e) => e.type === 'arm').length, 1, 'the episode really did issue one timer, on a handle the sandbox holds');
  p.HS.unmountScroller(c);
  const beacons = S.scrollWriteBeacons(c);
  assert.equal(beacons.length, 1, 'the unmount itself sent it, not a later timer');
  assert.equal(beacons[0].details.count, 1);
  assert.equal(beacons[0].details.firstSite, 'anchor');
  assert.ok(beacons[0].details.restPx > 0, 'the geometry is read before the reader is disposed');
  assert.equal(c._bigScrollDiag, null, 'nothing is left pending');
  assert.equal(timers.length, 1);
  pwithFetch.assertIssuedTimerCancelled(observer, 'unmountScroller'); // an actual clear of the issued handle, before any tick
  t.mock.timers.tick(30000);
  assert.equal(S.scrollWriteBeacons(c).length, 1, 'and no timer survived the unmount');
  assert.equal(observer.filter((e) => e.type === 'fire').length, 0, 'nor did the issued callback ever run: the timer was really cancelled, not merely inert');
});

test('(negative control): with flushBigScroll\'s only clearTimeout mutated away the beacon counts still look identical, yet no actual clear happens and the issued callback really runs', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The mutant is the REAL reader text with exactly one statement replaced -- never a write to the product file.
  const realSource = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8');
  const clearStatement = 'if (state.timer != null) clearTimeout(state.timer);';
  const flushStart = realSource.indexOf('function flushBigScroll(c) {');
  assert.ok(flushStart >= 0, 'flushBigScroll is still where the episode is flushed');
  const flushEnd = realSource.indexOf('\n  }\n', flushStart);
  assert.ok(flushEnd > flushStart, 'flushBigScroll is still one closing-brace-delimited function');
  const flushBody = realSource.slice(flushStart, flushEnd);
  assert.equal(flushBody.split(clearStatement).length - 1, 1, 'flushBigScroll clears the coalescing timer exactly once');
  assert.equal(realSource.split(clearStatement).length - 1, 1, 'and that is the reader\'s only clear of a coalescing timer');
  const mutatedBody = flushBody.replace(clearStatement, '/* negative control: the coalescing timer is deliberately NOT cleared here */');
  assert.notEqual(mutatedBody, flushBody, 'the replacement really changed the flush body');
  const mutatedSource = realSource.slice(0, flushStart) + mutatedBody + realSource.slice(flushEnd);
  assert.equal(mutatedSource.split(clearStatement).length - 1, 0, 'the mutant differs from the real source by exactly that statement');

  const p = pwithFetch.pagedPane({ scrollerSource: mutatedSource }, t);
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const observer = [];
  const timers = pwithFetch.countCoalescingTimers(t, 1100, observer);
  const c = p.c;
  p.HS.applyAnchor(c, p.scroller.scrollTop - 1000);
  assert.equal(S.scrollWriteBeacons(c).length, 0, 'nothing yet: the window is still open');
  p.HS.unmountScroller(c);
  const beacons = S.scrollWriteBeacons(c);
  assert.equal(beacons.length, 1, 'the unmount still sends the beacon synchronously');
  assert.equal(beacons[0].details.count, 1);
  assert.equal(c._bigScrollDiag, null, 'and the episode is still cleared, so the old flag-shaped evidence looks identical');
  assert.equal(timers.length, 1, 'the armed-timer count is identical too');
  assert.equal(observer.filter((e) => e.type === 'clear').length, 0, 'but no actual clearTimeout ever reached the issued handle');
  t.mock.timers.tick(30000); // drain the intentional leak before teardown: the mutant really does leave a live timer
  assert.equal(S.scrollWriteBeacons(c).length, 1, 'the leaked callback is a no-op, which is exactly why the old evidence read as a pass');
  const fires = observer.filter((e) => e.type === 'fire');
  assert.equal(fires.length, 1, 'the issued callback really ran once when the mock clock advanced');
  assert.equal(fires[0].record.clears, 0, 'and that same issued timer was never cleared');
  assert.throws(() => pwithFetch.assertIssuedTimerCancelled(observer, 'negative control'), /never actually cleared/,
    'the positive witness must fail naming the intended missing clear, not setup or import trouble');
});

test('a fourth chain advance inside 1000 ms reports once; a fifth does not; the next burst after the window clears reports again', (t) => {
  let clock = Date.now();
  const p = pwithFetch.chainPane(t);
  const c = p.c;
  p.box.Date = class extends Date { static now() { return clock; } }; // the burst window is time, so the sandbox's clock is the test's
  const advance = () => p.HS.runFetchAhead(c);
  for (let i = 0; i < 4; i += 1) advance();
  assert.equal(p.started.length, 4, 'four chain advances started a fetch (the fetch itself is stubbed)');
  const first = S.chainAdvanceBeacons(c);
  assert.equal(first.length, 1);
  assert.deepEqual(Object.keys(S.plain(first[0].details)).sort(), ['count', 'oldestFrom', 'oldestPage', 'panePx', 'residentPages', 'restPx', 'scrollTopPx', 'sinceMountMs', 'spacerPx', 'topRow', 'totalRows']);
  assert.equal(first[0].details.count, 4);
  assert.equal(first[0].details.oldestPage, 0);
  assert.equal(first[0].details.oldestFrom, S.Pages.rangeOfPage(c._transcriptModel, 0).from, 'the row the oldest known page starts at');
  assert.equal(first[0].details.residentPages, 1);
  assert.equal(first[0].details.panePx, 432);
  assert.ok(first[0].details.topRow < first[0].details.oldestFrom, 'the window really is above the oldest known page');
  assert.equal(first[0].details.scrollTopPx, Math.round(p.scroller.scrollTop));

  advance(); // a fifth inside the same window
  assert.equal(p.started.length, 5);
  assert.equal(S.chainAdvanceBeacons(c).length, 1, 'the burst is reported once, not per advance');

  clock += 1501; // every stamp ages out: the window has cleared
  assert.equal(p.HS.chainAdvancesWithin(c, clock), 0);
  for (let i = 0; i < 4; i += 1) advance();
  const second = S.chainAdvanceBeacons(c);
  assert.equal(second.length, 2, 'a later burst reports again');
  assert.equal(second[1].details.count, 4);
  assert.equal(p.HS.chainAdvancesWithin(c, clock), 4);
  advance();
  assert.equal(S.chainAdvanceBeacons(c).length, 2, 'and is still reported once');
});

test('both beacon payloads pass the generic client-diag passthrough (bounded keys, entries joined with commas)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Payload 1: the scroll-write beacon, carrying the longest entry the client can produce (a native one).
  const p = pwithFetch.pagedPane(undefined, t);
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  p.box.document.activeElement = { tagName: 'TEXTAREA', className: 'xterm-helper-textarea' };
  p.scroller.scrollTop = p.scroller.scrollTop - 1000;
  p.scroller.fire('scroll');
  p.HS.noteBigScroll(p.c, 'resume', 1, 2, -9); // a second entry, so `entries` is not a one-element array
  t.mock.timers.tick(1100);
  const writePayload = S.plain(S.scrollWriteBeacons(p.c)[0].details);
  // Payload 2: the chain-advance burst.
  const q = pwithFetch.chainPane(t);
  for (let i = 0; i < 4; i += 1) q.HS.runFetchAhead(q.c);
  const chainPayload = S.plain(S.chainAdvanceBeacons(q.c)[0].details);

  for (const [event, payload] of [['history-reader-scroll-write', writePayload], ['history-reader-chain-advance', chainPayload]]) {
    assert.ok(Object.keys(payload).length <= 32, `${event}: the generic passthrough keeps 32 keys, the payload has ${Object.keys(payload).length}`);
    if ('entries' in payload) { // only the scroll-write beacon carries entries
      assert.ok(Array.isArray(payload.entries) && payload.entries.length <= 4, `${event}: at most 4 entries`);
      for (const entry of payload.entries) {
        assert.equal(typeof entry, 'string');
        assert.ok(entry.length <= 40, `${event}: ${entry.length} chars for "${entry}"`);
        assert.ok(/^[a-z]+:\d+>\d+(\(t=-?\d+\))?(@[a-z0-9]+(\.[\w-]+)?)?$/.test(entry), `${event}: "${entry}" is site:before>after(+clamped target)(+ tag.class), never text`);
      }
    }
    for (const [key, value] of Object.entries(payload)) {
      if (key === 'entries') continue;
      if (typeof value === 'string') assert.ok(['firstSite', 'lastSite', 'layoutMove'].includes(key), `${event}: only the two site names and layoutMove are strings`);
      else assert.ok(Number.isInteger(value), `${event}: ${key} is an integer, got ${JSON.stringify(value)}`);
    }
  }

  const records = [];
  let at = 1000;
  const session = {};
  const handle = S.createClientDiagHandler({ getSession: () => session, recordDiagnostic: (id, event, details) => records.push({ id, event, details }), now: () => at });
  handle({ clientId: 'c1' }, { id: 'sess-1', event: 'history-reader-scroll-write', details: writePayload });
  at += 1001; // the handler's own per-client+event throttle is 1000 ms
  handle({ clientId: 'c1' }, { id: 'sess-1', event: 'history-reader-chain-advance', details: chainPayload });
  assert.equal(records.length, 2, 'the generic passthrough recorded both rows');
  assert.deepEqual(records[0], { id: 'sess-1', event: 'client-history-reader-scroll-write', details: Object.assign({}, writePayload, { entries: writePayload.entries.join(',') }) });
  assert.deepEqual(records[1], { id: 'sess-1', event: 'client-history-reader-chain-advance', details: chainPayload });
});

// ===========================================================================
// seam-refresh-painted-after (a live incident: a Claude session, Term view, continuous
// reader): the entry probes page 0 UNCURSORED, so the route attached the painted proof to it; the refresh ladder then
// re-asks page 0 one second later CURSORED (`refreshSeamPage`: `cursor = raw.olderCursor`, direction `newer`) -- the
// SAME newest window -- and the route attached NO proof to that answer. `joinSeamPage` then had `timed === false`, fell
// back to the store's contiguous start, and the painted region came back as 258 rows + 1 break below page 0;
// `landSeamPage` anchored by rule b (the viewport's top edge is still on a page-0 row), so scrollTop stayed and the
// live terminal moved 259 rows (~4,662 px) down. The FIX is server-side (lib/api/transcript-history.js: the proof
// belongs to the WINDOW, `newerCursor === null`); this test pins the CLIENT contract that fix feeds, and keeps the
// un-proven shape as documentation -- the client is right to trust the body it gets.
// ===========================================================================
test('seam-refresh-painted-after: a cursored refresh answer that carries paintedAfter { index: null } lands the region empty at top and the live terminal does not move; the same answer WITHOUT the proof grows 258 rows below page 0', (t) => {
  const rows = S.numbered(40);
  const unrelated = (n) => Array.from({ length: n }, (_, i) => `unrelated painted row ${i} with enough characters`);
  const rh = 18;
  const screen = { rows: Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const id = { id: c.sessionId };
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  p.box.HistoryPaintedRows = S.PaintedRows; // the vm copy of the scroller resolves the store through its own globals
  // The store the entry lands against: 258 resident painted rows (42..299), none of them a twin of the page or of the live
  // screen, so the join stays `none` and the proof is the only thing that decides where the painted region starts.
  S.PaintedRows.noteFrame(id, { epoch: 4, top: 300, pinned: 0, floor: 0, revision: 1, from: 42, rows: unrelated(258) });
  c._transcriptModel.painted = { epoch: 4, join: 42, top: 300, pinned: 0, revision: 1, breaks: [] }; // what the entry seeds (restartedPainted)
  const proven = S.bodyOf(rows, { paintedAfter: { epoch: 4, index: null } });
  // (a) the entry landing: index null = the transcript holds every painted row, so nothing is drawn below the divider.
  S.landSeamPage(c, proven, { reason: 'entry' });
  assert.equal(c._continuousCut.kind, 'none', 'no twin: the join is unproven, the proof only places the draw start');
  assert.equal(S.Pages.paintedCount(c._transcriptModel), 0, 'the painted region below the divider is empty');
  assert.equal(c._transcriptModel.painted.join, 300, 'the painted join is the store top');
  // (b) the user wheels up into page 0 and stops: the viewport's top edge rides a page-0 row (rule b).
  p.scroller.scrollTop = p.scroller.scrollTop - 127;
  p.scroller.fire('scroll', {});
  const top0 = p.scroller.scrollTop;
  const rest0 = p.HS.restOf(c);
  // (c) the ladder's refresh: the SAME newest window, CURSORED, now carrying the proof the server fix attaches to it.
  S.landSeamPage(c, proven, { reason: 'refresh', cursor: 'older' });
  assert.equal(c._continuousCut.landing, 'refresh', 'the first row did not move: not a rebase');
  assert.equal(S.Pages.paintedCount(c._transcriptModel), 0, 'the proof still places the region at top: nothing is inserted');
  assert.equal(p.scroller.scrollTop, top0, 'the live terminal did not move');
  assert.equal(p.HS.restOf(c), rest0, 'and the band did not grow');
  // (d) the regression shape this fix prevents: the same refresh answer with NO proof falls back to the store's contiguous
  // start (42), inserting all 258 resident rows below page 0 while rule b holds scrollTop -- the un-anchored growth of the
  // incident (the live terminal is left 258 rows above where it was: 4,662 px at 18 px a row).
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'refresh', cursor: 'older' });
  assert.equal(S.Pages.paintedCount(c._transcriptModel), 258, 'no proof: every resident painted row is joined, from the contiguous start');
  assert.equal(c._transcriptModel.painted.join, 42, 'the region starts at the store\'s first resident row');
  assert.equal(p.scroller.scrollTop, top0, 'rule b still holds the top edge -- the growth is all below the viewport');
  assert.equal(p.HS.restOf(c), rest0 + 258 * rh, 'the band grew by 258 rows (4,644 px): what the server fix prevents');
  S.resetContinuous(c); // an unproven landing arms the retry ladder
});
// ── Input ownership (split follow-up) ─────────────────────────────────────────────────────────
// The mechanical split moved two corpus readers into init/01.js: (a) a RECURSIVE walk of public/
// filtered to js|html|css, and (b) a DIRECT (non-recursive) listing of public/js and bin filtered to
// names ending .js. Both roots are built from S.__dirname, a load-time property of the fixture state
// object, so tools/test-impact-graph.js cannot resolve them and the logical entry's input digest was
// blind to every file those readers open. This contract derives both corpora, every literal product
// read and the entry's own `S.__dirname = __dirname` binding from the ACTUAL emitted AST, RUNS the
// actual scanner code over a bounded in-memory world, and then proves per-target that the
// declarations keep present AND future members of both corpora inside the logical entry's digest.
test('input ownership: the seam readers own the recursive public corpus and the direct bin scan', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const vmMod = require('node:vm');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const FIXED_ASSET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'; // held fixed below

  const testsDir = S.__dirname;                                    // the LOGICAL entry directory
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const fragment = 'history-app-seam.test';
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const entryAbs = path.join(testsDir, `${fragment}.js`);
  const toRepo = (rel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, rel)));
  const entrySource = fs.readFileSync(entryAbs, 'utf8');

  // The bounded corpus is the entry loader's REAL dependency set, resolved with the canonical
  // APIs -- parseFile finds the raw specifiers, resolveSpecifier resolves them against the tree.
  const entryParsed = graphLib.parseFile(entryRel, entrySource);
  assert.equal(entryParsed.scanError, null, 'the entry loader parses cleanly');
  const ROOTS = graphLib.DEFAULT_ROOTS || ['packages/ctm', 'packages/agent'];
  const loadedRepoRels = [...new Set(entryParsed.edges
    .map((spec) => graphLib.resolveSpecifier(entryAbs, spec, repoRoot, ROOTS))
    .filter(Boolean)
    .map((abs) => path.posix.normalize(path.relative(repoRoot, abs))))].sort();
  const expectedLoaded = [`${fragment}/state.js`, `${fragment}/parts/01-with-fetch.js`,
    `${fragment}/init/01.js`, `${fragment}/init/02.js`, `${fragment}/init/03.js`, `${fragment}/init/04.js`]
    .map((rel) => `packages/ctm/tests/${rel}`).sort();
  assert.deepEqual(loadedRepoRels, expectedLoaded,
    'the entry loader really imports state + every part + every init file, and nothing else');
  const readerRepoRels = [entryRel, ...loadedRepoRels];
  const readerRels = [fragment + '.js', ...expectedLoaded.map((rel) => rel.replace('packages/ctm/tests/', ''))];
  const sourceOf = new Map(readerRels.map((rel) => [rel, fs.readFileSync(path.join(testsDir, rel), 'utf8')]));

  const visitAst = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (['type', 'start', 'end', 'loc', 'range'].includes(key)) continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) visitAst(child, visit);
    }
  };
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  // `path.join(<S.anchor>, ...literal segments)` -> repository-relative path, else null.
  const anchoredJoin = (node, pathNames, anchors) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier' || !pathNames.has(node.callee.object.name)) return null;
    const [anchor, ...rest] = node.arguments;
    if (!anchor || anchor.type !== 'MemberExpression' || anchor.computed) return null;
    if (anchor.object.type !== 'Identifier' || anchor.object.name !== 'S' || !anchors.has(anchor.property.name)) return null;
    if (!rest.every((argument) => argument.type === 'Literal' && typeof argument.value === 'string')) return null;
    return toRepo(path.posix.join(...rest.map((argument) => argument.value)));
  };

  const literalReads = new Set();
  const literalReadsByReader = new Map();
  const walkCallSites = [];
  const walkFilters = [];
  const dirScanArrays = new Map();
  const directScans = [];
  const dirnameWrites = [];
  for (const [rel, source] of sourceOf) {
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
    const fsAliases = new Set(); const pathAliases = new Set(); const localWalk = new Map();
    const pathVars = new Map();
    visitAst(ast, (node) => {
      for (const alias of [moduleAlias(node, 'node:fs'), moduleAlias(node, 'fs')]) if (alias) fsAliases.add(alias);
      for (const alias of [moduleAlias(node, 'node:path'), moduleAlias(node, 'path')]) if (alias) pathAliases.add(alias);
      // any write to the load-time base, wherever it is, is collected -- and rejected later
      if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && !node.left.computed
        && node.left.object.type === 'Identifier' && node.left.object.name === 'S' && node.left.property.name === '__dirname') {
        dirnameWrites.push({ rel, operator: node.operator,
          rhs: node.right.type === 'Identifier' ? node.right.name : node.right.type });
      }
      // a local recursive reader is a function that itself calls readdirSync
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
        && node.init && ['ArrowFunctionExpression', 'FunctionExpression'].includes(node.init.type)) {
        let reads = false;
        visitAst(node.init, (inner) => {
          if (inner.type === 'CallExpression' && inner.callee.type === 'MemberExpression' && !inner.callee.computed
            && inner.callee.property.name === 'readdirSync') reads = true;
        });
        if (reads) localWalk.set(node.id.name, node.init);
      }
      // `const <name> = path.join(S.__dirname, ...)` — a local path binding the readers pass around
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const joined = anchoredJoin(node.init, pathAliases, new Set(['__dirname']));
        if (joined) pathVars.set(node.id.name, joined);
      }
      // `const dirs = [path.join(...), path.join(...)]` — the direct (non-recursive) scan roots
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init
        && node.init.type === 'ArrayExpression' && node.init.elements.length > 1) {
        const roots = node.init.elements.map((element) => anchoredJoin(element, pathAliases, new Set(['__dirname'])));
        if (roots.every(Boolean)) dirScanArrays.set(node.id.name, roots);
      }
      // `for (const dir of dirs) for (const name of fs.readdirSync(dir))` — never recursive
      if (node.type === 'ForOfStatement' && node.left.type === 'VariableDeclaration' && node.right.type === 'Identifier'
        && dirScanArrays.has(node.right.name)) {
        const bound = node.left.declarations[0].id.name;
        visitAst(node.body, (inner) => {
          if (inner.type !== 'CallExpression' || inner.callee.type !== 'MemberExpression' || inner.callee.computed) return;
          if (inner.callee.property.name === 'readdirSync' && inner.arguments[0] && inner.arguments[0].name === bound) {
            directScans.push({ rel, dirs: dirScanArrays.get(node.right.name), statement: source.slice(node.start, node.end) });
          }
          if (inner.callee.property.name === 'endsWith' && inner.arguments[0] && inner.arguments[0].type === 'Literal') {
            directScans.forEach((scan) => { if (scan.rel === rel) scan.suffix = inner.arguments[0].value; });
          }
        });
      }
    });
    visitAst(ast, (node) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync' || node.callee.object.type !== 'Identifier' || !fsAliases.has(node.callee.object.name)) return;
      const target = anchoredJoin(node.arguments[0], pathAliases, new Set(['__dirname']));
      if (!target) return;                                        // a fixture/temp read: never a product input
      literalReads.add(target);
      if (!literalReadsByReader.has(rel)) literalReadsByReader.set(rel, new Set());
      literalReadsByReader.get(rel).add(target);
    });
    // the recursive walk's CALL SITE (root), tied to the reader function it invokes
    visitAst(ast, (node) => {
      if (node.type !== 'CallExpression') return;
      // the filter that receives this very call's result -- the read predicate, tied to walk(root)
      if (node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.name === 'filter'
        && node.callee.object.type === 'CallExpression' && node.callee.object.callee.type === 'Identifier'
        && localWalk.has(node.callee.object.callee.name) && node.arguments[0]) {
        const receiver = node.callee.object;
        const argument = receiver.arguments[0];
        const root = anchoredJoin(argument, pathAliases, new Set(['__dirname']))
          || (argument && argument.type === 'Identifier' ? pathVars.get(argument.name) : null);
        if (root) walkFilters.push({ rel, walkName: receiver.callee.name, root,
          callbackSource: source.slice(node.arguments[0].start, node.arguments[0].end) });
      }
      if (node.callee.type !== 'Identifier' || !localWalk.has(node.callee.name)) return;
      const argument = node.arguments[0];
      const root = anchoredJoin(argument, pathAliases, new Set(['__dirname']))
        || (argument && argument.type === 'Identifier' ? pathVars.get(argument.name) : null);
      if (root) walkCallSites.push({ rel, name: node.callee.name, root, functionSource: source.slice(localWalk.get(node.callee.name).start, localWalk.get(node.callee.name).end) });
    });
  }

  // --- the derived corpora ----------------------------------------------------------------------
  // The load-time base is anchored by exactly ONE Program-level assignment, in the logical entry,
  // and it is an assignment (`=`) of the loader's own lexical __dirname -- not a slot that exists.
  const entryWrites = dirnameWrites.filter((w) => w.rel === `${fragment}.js`);
  assert.equal(dirnameWrites.length, 1, `exactly one file writes S.__dirname (got ${JSON.stringify(dirnameWrites)})`);
  assert.equal(entryWrites.length, 1, 'the one write is in the logical entry');
  assert.equal(entryWrites[0].operator, '=', 'the base is assigned, never compound-assigned');
  assert.equal(entryWrites[0].rhs, '__dirname', 'the base is the loader\'s own lexical __dirname');
  const entryAst = acorn.parse(entrySource, { ecmaVersion: 'latest', sourceType: 'script' });
  // Program level: the loader captures module/require/__dirname/__filename; exactly ONE of those
  // top-level writes is the load-time base, and it is `= <lexical __dirname>`.
  const programDirnameWrites = entryAst.body.filter((stmt) => stmt.type === 'ExpressionStatement'
    && stmt.expression.type === 'AssignmentExpression' && stmt.expression.operator === '='
    && stmt.expression.left.type === 'MemberExpression' && !stmt.expression.left.computed
    && stmt.expression.left.object.type === 'Identifier' && stmt.expression.left.object.name === 'S'
    && stmt.expression.left.property.name === '__dirname');
  assert.equal(programDirnameWrites.length, 1, 'the entry Program writes S.__dirname exactly once');
  assert.equal(programDirnameWrites[0].expression.right.type, 'Identifier', 'and only once, from an identifier');
  assert.equal(programDirnameWrites[0].expression.right.name, '__dirname', 'namely the lexical __dirname');
  // and it really points at the logical entry directory at runtime
  const runtimeTestsDir = path.resolve(__dirname, '..', '..');
  assert.equal(runtimeTestsDir, testsDir, 'S.__dirname is the logical entry directory');
  assert.ok(runtimeTestsDir.startsWith(repoRoot + path.sep), 'the logical entry directory is inside the repository root');
  assert.equal(walkCallSites.length, 1, 'exactly one emitted reader performs the recursive public walk');
  assert.equal(walkCallSites[0].rel, `${fragment}/init/01.js`, 'the walk lives in init/01.js');
  assert.equal(walkCallSites[0].root, 'packages/ctm/public', 'the recursive walk root is public/');
  assert.equal(directScans.length, 1, 'exactly one emitted reader performs the direct directory scan');
  assert.equal(directScans[0].suffix, '.js', 'the direct scan keeps only .js names');
  assert.deepEqual([...directScans[0].dirs].sort(), ['packages/ctm/bin', 'packages/ctm/public/js']);
  assert.deepEqual([...literalReads].sort(), [
    'packages/ctm/public/index.html',
    'packages/ctm/public/js/history-app-seam.js',
    'packages/ctm/public/js/history-scroller.js',
  ], 'the three literal terminal reads the split relocated are still performed by the readers');
  for (const [reader, targets] of literalReadsByReader) for (const target of targets) {
    assert.ok(target.startsWith('packages/ctm/'), `${reader} literal read ${target} must be product source`);
  }

  // --- RUN the actual scanner code over a bounded in-memory world (no writes, no subprocess) ----
  const walkRoot = walkCallSites[0].root;
  const TREE = {
    [walkRoot]: ['css', 'img', 'index.html', 'js', 'notes.md'],
    [`${walkRoot}/css`]: ['app.css'],
    [`${walkRoot}/img`]: ['logo.png'],
    [`${walkRoot}/js`]: ['app', 'history-app-seam.js', 'history-scroller.js'],
    [`${walkRoot}/js/app`]: ['nested-panel.js'],
    'packages/ctm/bin': ['helper.js', 'node-bin.sh', 'sub', 'tool.mjs'],
    'packages/ctm/bin/sub': ['extra.js'],
  };
  const isDir = (dir) => Object.prototype.hasOwnProperty.call(TREE, dir);
  const realFiles = new Set();
  for (const [dir, names] of Object.entries(TREE)) for (const name of names) if (!isDir(path.join(dir, name))) realFiles.add(path.join(dir, name));
  const fakeFs = {
    readdirSync(dir, options) {
      if (!isDir(dir)) throw new Error(`unexpected directory read: ${dir}`);
      const names = TREE[dir];
      return options && options.withFileTypes
        ? names.map((name) => ({ name, isDirectory: () => isDir(path.join(dir, name)), isFile: () => !isDir(path.join(dir, name)) }))
        : names.slice();
    },
    readFileSync(file) {
      if (!realFiles.has(file)) throw new Error(`unexpected file read: ${file}`);
      return `/* synthetic:${file} */`;
    },
  };
  // the walker is recursive by its own name, so it is bound to that name inside the bounded context
  const walker = vmMod.runInNewContext(
    `const ${walkCallSites[0].name} = (${walkCallSites[0].functionSource}); ${walkCallSites[0].name};`,
    { fs: fakeFs, path, Error, Array, Object });
  assert.equal(typeof walker, 'function', 'the reader really is a callable scanner');
  // The predicate is the ACTUAL callback the walk feeds -- evaluated, not re-derived from a nearby
  // regex -- and every file it opens is recorded, so a changed read filter cannot hide behind one.
  assert.equal(walkFilters.length, 1, 'exactly one filter receives the walk result');
  assert.equal(walkFilters[0].walkName, walkCallSites[0].name, 'and it receives THIS walk function');
  const allWalked = walker(walkRoot);
  const predicateReads = [];
  const predicateContext = () => ({ fs: { readFileSync(file) { predicateReads.push(file); return `/* synthetic:${file} */`; } },
    // the reader collects OFFENDERS, so a synthetic match-everything predicate enumerates the corpus
    forbidden: /[\s\S]/, Object, RegExp, Error });
  const predicate = vmMod.runInNewContext(`(${walkFilters[0].callbackSource})`, predicateContext());
  const walked = allWalked.filter((file) => predicate(file)).sort();
  const acceptedExtensions = [...new Set(walked.map((file) => file.slice(file.lastIndexOf('.') + 1)))].sort();
  assert.deepEqual(acceptedExtensions, ['css', 'html', 'js'], 'the ACTUAL predicate accepts exactly js/html/css');
  assert.deepEqual([...new Set(predicateReads)].sort(), walked, 'and it reads each accepted file through fs.readFileSync');
  // Counterfactual: the assertion above is bound to the real predicate, so drifting it changes the answer.
  const driftedPredicate = vmMod.runInNewContext(
    `(${walkFilters[0].callbackSource.replace('js|html|css', 'js')})`, predicateContext());
  assert.deepEqual([...new Set(allWalked.filter((file) => driftedPredicate(file))
    .map((file) => file.slice(file.lastIndexOf('.') + 1)))].sort(), ['js'],
    'a drifted predicate would accept only js, so the real predicate is what is being checked');
  assert.deepEqual(walked, [
    `${walkRoot}/css/app.css`,
    `${walkRoot}/index.html`,
    `${walkRoot}/js/app/nested-panel.js`,
    `${walkRoot}/js/history-app-seam.js`,
    `${walkRoot}/js/history-scroller.js`,
  ].sort(), 'the ACTUAL recursive walker reads every nested js/html/css file and nothing else');
  const discovered = [];
  new Function('fs', 'path', 'dirs', 'offenders', 'RETIRED_SYMBOLS', directScans[0].statement)(fakeFs, path, directScans[0].dirs, discovered, /synthetic/);
  assert.deepEqual(discovered.sort(), [
    'packages/ctm/bin/helper.js',
    `${walkRoot}/js/history-app-seam.js`,
    `${walkRoot}/js/history-scroller.js`,
  ].sort(), 'the ACTUAL direct scan reads only the immediate .js children of public/js and bin');
  assert.equal(discovered.includes('packages/ctm/bin/sub/extra.js'), false, 'the direct scan is NOT recursive into bin/sub/');
  assert.equal(discovered.includes('packages/ctm/bin/tool.mjs'), false, 'the direct scan keeps only .js names');
  assert.equal(walked.includes(`${walkRoot}/img/logo.png`), false, 'the recursive walk reads no png');
  assert.equal(walked.includes(`${walkRoot}/notes.md`), false, 'the recursive walk reads no markdown');

  // --- what the logical entry and every PHYSICAL reader declare ---------------------------------
  const declaredPerReader = new Map();
  for (const rel of readerRels) {
    declaredPerReader.set(rel, digestLib.parseDeclaredInputsFromText(path.join(testsDir, rel), sourceOf.get(rel))
      .map((abs) => path.posix.normalize(path.relative(repoRoot, abs))));
  }
  const declaredPatterns = [...declaredPerReader.values()].flat();
  assert.ok(declaredPatterns.length > 0, 'the readers must declare their product inputs');
  assert.ok(declaredPerReader.get(`${fragment}/init/01.js`).length > 0, 'the PHYSICAL corpus reader carries its own declaration');
  for (const reader of [`${fragment}.js`, `${fragment}/init/01.js`, `${fragment}/init/04.js`, `${fragment}/parts/01-with-fetch.js`]) {
    assert.ok(declaredPerReader.get(reader).length > 0, `${reader} is a real reader and must declare its own inputs`);
  }
  for (const [reader, targets] of literalReadsByReader) for (const target of targets) {
    assert.ok(declaredPerReader.get(reader).some((pattern) => graphLib.globRe(pattern).test(target)),
      `${reader} must declare its own read of ${target}`);
  }
  const entryCovers = (target) => declaredPerReader.get(`${fragment}.js`).some((pattern) => graphLib.globRe(pattern).test(target));
  const covered = (target) => declaredPatterns.some((pattern) => graphLib.globRe(pattern).test(target));
  for (const pattern of declaredPatterns) assert.ok(pattern.startsWith('packages/ctm/'), `${pattern} must stay inside the product tree`);
  const futureTargets = [];
  for (const extension of acceptedExtensions) {
    futureTargets.push(`${walkRoot}/__future_root.${extension}`);
    futureTargets.push(`${walkRoot}/js/app/__future_nested.${extension}`);
    futureTargets.push(`${walkRoot}/m/deep/__future_deep.${extension}`);
  }
  futureTargets.push('packages/ctm/bin/__future_direct.js');
  const allTargets = [...new Set([...literalReads, ...walked, ...discovered, ...futureTargets])].sort();
  for (const target of allTargets) {
    assert.ok(covered(target), `the declarations must cover ${target}`);
    assert.ok(entryCovers(target), `the logical entry must declare ${target}`);
  }
  const excluded = [`${walkRoot}/js/app/__future_panel.js.map`, `${walkRoot}/notes.md`, `${walkRoot}/js/app/__future_panel.jsx`,
    `${walkRoot}/img/logo.png`, 'packages/ctm/bin/sub/extra.js', 'packages/ctm/bin/tool.mjs',
    'packages/ctm/server.js'];
  for (const target of excluded) assert.equal(covered(target), false, `the declarations must not claim ${target}`);

  // --- final digest + selection probes on a bounded, fully synthetic world -----------------------
  // Identities are real git blob SHA-1s (blob header + bytes); readText never falls back to the checkout.
  const gitBlobSha1 = (text) => crypto.createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${Buffer.byteLength(text, 'utf8')}\0`, 'utf8'), Buffer.from(text, 'utf8')])).digest('hex');
  const exactDeclarations = declaredPatterns.filter((pattern) => !/[*?[\]]/.test(pattern));
  const world = new Map([...sourceOf].map(([rel, text]) => [`packages/ctm/tests/${rel}`, text]));
  for (const rel of [...allTargets, ...exactDeclarations]) world.set(rel, `synthetic-input:${rel}`);
  const controlRel = 'packages/ctm/api-prompts.js';
  world.set(controlRel, `synthetic-input:${controlRel}`);
  // The reader always answers from the map being digested, so a stripped variant really is stripped.
  const readTextOf = (map) => (rel) => {
    if (!map.has(rel)) throw new Error(`unexpected digest read: ${rel}`);
    return map.get(rel);
  };
  const blobShaOf = (map) => new Map([...map].map(([rel, text]) => [rel, gitBlobSha1(text)]));
  // This is an explicitly BOUNDED DECLARATION-ONLY probe: the graph below carries NO read edges at all,
  // so the only route any target has into the digest is the canonical @test-inputs expansion. Whether
  // these files are also executed is a separate question, answered by the full graph proof -- it is not
  // modelled here and no execution claim is made from this unit.
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(readerRepoRels)]]), readEdges: new Map() },
    rootDir: repoRoot, tier: 'unit', fileTimeoutMs: 60000, resourceClass: ['pure'], component: 'ctm',
    blobShaOf: blobShaOf(map), readText: readTextOf(map), assetDigestFor: () => FIXED_ASSET,
  }).digest;
  const mutate = (map, rel, tag) => { const next = new Map(map); next.set(rel, `${map.get(rel)}\n// ${tag}\n`); return next; };
  const drop = (map, rel) => { const next = new Map(map); next.delete(rel); return next; };
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/, 'the asset digest is held fixed at a 64-hex value');
  assert.ok([...blobShaOf(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)), 'identities are real git blob SHA-1s');
  // Every target moves THIS graph's own baseline -- never a second, differently-wired graph.
  for (const target of allTargets) {
    assert.notEqual(digestOf(mutate(world, target, 'ownership mutation')), base,
      `${target} must move the logical entry's final input digest`);
  }
  // Creation and deletion round-trip: a file that does not exist yet is an input as soon as it does.
  const createdTargets = [
    `${walkRoot}/__created_root.js`, `${walkRoot}/js/app/__created_nested.html`,
    `${walkRoot}/m/deep/__created_deep.css`, 'packages/ctm/bin/__created_direct.js',
  ];
  for (const target of createdTargets) {
    assert.equal(world.has(target), false, `${target} must not be pre-populated`);
    const created = new Map(world);
    created.set(target, `synthetic-future:${target}`);
    assert.notEqual(digestOf(created), base, `creating ${target} must move the digest`);
    assert.equal(digestOf(drop(created, target)), base, `and deleting it again must return the digest`);
  }
  for (const target of [`${walkRoot}/img/__created_logo.png`, `${walkRoot}/__created_notes.md`,
    `${walkRoot}/js/app/__created_panel.jsx`, 'packages/ctm/bin/sub/__created_nested.js',
    'packages/ctm/bin/__created_tool.mjs']) {
    const created = new Map(world);
    created.set(target, `synthetic-future:${target}`);
    assert.equal(digestOf(created), base, `creating ${target} must NOT move the digest (outside the corpus)`);
  }
  // An exact literal declaration is fail-closed: deleting it throws rather than silently emptying.
  assert.throws(() => digestOf(drop(world, 'packages/ctm/public/js/history-scroller.js')),
    /declared input not found/, 'a deleted exact literal must fail closed');
  // Deleting a glob-covered member still changes the digest (the row really leaves the manifest).
  for (const target of allTargets) {
    if (exactDeclarations.includes(target)) continue;
    assert.notEqual(digestOf(drop(world, target)), base, `deleting ${target} must move the digest`);
  }
  const controlMutated = mutate(world, controlRel, 'control mutation');
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  // Declaration-only control for EVERY target: with the headers gone the same mutation stops moving it.
  const stripped = new Map([...sourceOf].map(([rel, text]) => [`packages/ctm/tests/${rel}`,
    text.split('\n').filter((line) => !/^\/\/\s*@test-inputs:/.test(line)).join('\n')]));
  for (const rel of [...allTargets, ...exactDeclarations, ...createdTargets, controlRel]) stripped.set(rel, world.get(rel) || `synthetic-future:${rel}`);
  const strippedBase = digestOf(stripped);
  for (const target of allTargets) {
    assert.equal(digestOf(mutate(stripped, target, 'ownership mutation')), strippedBase,
      `${target} is carried by the declaration alone, so stripping the headers removes the input`);
  }
  // The same identities must select the logical entry through the canonical selection API.
  const declaredTargets = new Set(digestLib.declaredTestInputShas(repoRoot, new Set(readerRepoRels),
    { blobShaOf: blobShaOf(world), readText: readTextOf(world) }).map(([rel]) => rel));
  const selectGraph = {
    edges: new Map([[entryRel, new Set(readerRepoRels)]]),
    reverse: new Map(readerRepoRels.map((rel) => [rel, new Set([entryRel])])),
    readEdges: new Map([[entryRel, declaredTargets]]),
    readReverse: new Map([...declaredTargets].map((rel) => [rel, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of allTargets) {
    const hit = graphLib.selectTests(selectGraph, [target], { tests: [entryRel] });
    assert.ok(hit.selected.has(entryRel), `${target} must select the logical entry`);
    assert.deepEqual(hit.unmapped, [], `${target} must be a known graph input`);
  }
  assert.equal(graphLib.selectTests(selectGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false,
    'the unrelated control must not select the entry');
});

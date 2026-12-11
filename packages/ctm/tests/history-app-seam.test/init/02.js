'use strict';
const S = require('../state');
const pwithFetch = require('../parts/01-with-fetch');
const test = require('node:test');
const assert = require('node:assert/strict');
const R4_P1 = '  please walk through the failing check and report the full result here';
const R4_P2 = '  and tell me whether it is the same issue we already noted earlier';



test('page 0 in the continuous reader asks for a half page uncursored and a whole page cursored; any other page, and page 0 outside it, keep pageRows', async (t) => {
  const rows = S.numbered(60);
  const p = pwithFetch.followPane(t, rows, rows.slice(40));
  const c = p.c;
  S.Pages.insertPage(c._transcriptModel, 1, S.bodyOf(S.numbered(10, 'old'), { olderCursor: null, newerCursor: 'nc-1', reachedStart: true }));
  c._transcriptModel.pages.delete(0); // page 0 evicted: it is fetched again through page 1's newerCursor
  assert.deepEqual(S.plain(S.HistoryAppSeam.planPageFetch(c, 0)), { cursor: 'nc-1', direction: 'newer', maxRows: 24 });
  c._continuousSegment = false;
  assert.equal(S.HistoryAppSeam.planPageFetch(c, 0).maxRows, 25, 'page 0 outside the continuous reader');
  c._continuousSegment = true;
  const saved = Array.from(c._transcriptModel.cursors);
  c._transcriptModel.cursors.delete(1); // nothing to fetch it through: the uncursored newest window
  assert.deepEqual(S.plain(S.HistoryAppSeam.planPageFetch(c, 0)), { cursor: null, direction: 'older', maxRows: 12 });
  for (const [k, v] of saved) c._transcriptModel.cursors.set(k, v);
  c._transcriptModel.cursors.set(0, { olderCursor: 'oc-0', newerCursor: null });
  assert.deepEqual(S.plain(S.HistoryAppSeam.planPageFetch(c, 1)), { cursor: 'oc-0', direction: 'older', maxRows: 25 }, 'any other index');
  // The scheduler passes it on to the request (page 0 evicted, page 1 known).
  c._transcriptModel.cursors.set(0, { olderCursor: null, newerCursor: null });
  p.scroller.scrollTop = parseFloat(c.spacerEl.style.height) - 432;
  await pwithFetch.withFetch(async () => ({ status: 200, json: async () => S.bodyOf(rows) }), async (urls) => {
    p.HS.runFetchAhead(c);
    await pwithFetch.flush();
    assert.deepEqual(urls, ['/h?cursor=nc-1&maxRows=24&dir=newer']);
  });
});

// The route answers at most 500 rows: page 0 is a HALF page (fetched from the tail), a cursored request for it
// a WHOLE one, so the answer has room for the rows the transcript grew by and never forces a rebase.
test('ROUTE_MAX_ROWS clamp: with pageRows 500 or 2000 the entry request asks for 250 and the refresh for 500; other pages keep pageRows', async (t) => {
  for (const pageRows of [500, 2000]) {
    const full = S.numbered(60);
    const p = pwithFetch.followPane(t, full.slice(0, 40), S.numbered(24, 'ahead'));
    const c = p.c;
    c.cfg.pageRows = pageRows;
    await pwithFetch.withFetch(async () => ({ status: 200, json: async () => S.bodyOf(full) }), async (urls) => {
      await S.HistoryAppSeam.probeTranscriptPage(c, null); // enterContinuous / rebaseSeamPage
      assert.equal(urls.pop(), '/h?cursor=null&maxRows=250&dir=older', `pageRows ${pageRows}: entry`);
      assert.equal(S.HistoryAppSeam.refreshSeamPage(c), true);
      assert.equal(urls.pop(), '/h?cursor=older&maxRows=500&dir=newer', `pageRows ${pageRows}: refresh`);
      await pwithFetch.flush();
    });
    S.Pages.insertPage(c._transcriptModel, 1, S.bodyOf(S.numbered(5, 'old'), { olderCursor: 'oc-1', newerCursor: 'nc-1' }));
    assert.equal(S.HistoryAppSeam.planPageFetch(c, 1).maxRows, pageRows, 'any other index keeps pageRows');
    c._transcriptModel.pages.delete(0);
    c._transcriptModel.cursors.delete(1);
    assert.equal(S.HistoryAppSeam.planPageFetch(c, 0).maxRows, 250, 'an uncursored page 0');
  }
});

// ---- Fix 2: a page 0 landing whose first row moved is a rebase; a landing never leaves the reader at rest ----
S.idItems = (from, count) => Array.from({ length: count }, (_, i) => ({ id: `p:0:${from + i}` }));

test('rebase-on-moved-first-row: an uncursored refresh answered with the newest window (first row 74 rows later) rebases, holds the distance to live and keeps the reader open', (t) => {
  const held = S.numbered(120);
  const p = pwithFetch.followPane(t, held, held.slice(96), { body: { olderCursor: null, reachedStart: true, items: S.idItems(0, 120) } });
  const c = p.c;
  const rh = 18;
  const before = c._transcriptModel;
  p.scroller.scrollTop = parseFloat(c.spacerEl.style.height) - 6 * rh; // just above the live terminal, not at rest
  const distance = parseFloat(c.spacerEl.style.height) - p.scroller.scrollTop;
  const full = S.numbered(200);
  p.screen.rows = full.slice(176);
  const answer = S.bodyOf(full.slice(74), { olderCursor: 'oc-new', reachedStart: false, items: S.idItems(74, 126) });
  const outcome = S.HistoryAppSeam.applyTranscriptWindowBody(c, answer, 200, { index: 0, direction: 'older', cursor: null, reason: 'refresh' });
  assert.equal(outcome.ok, true);
  assert.equal(c._continuousCut.landing, 'rebase');
  assert.notEqual(c._transcriptModel, before, 'a fresh model');
  assert.deepEqual(Array.from(c._transcriptModel.pages.get(0)), full.slice(74, 176));
  assert.equal(c._seamRaw, answer);
  const H = parseFloat(c.spacerEl.style.height);
  assert.ok(Math.abs((H - p.scroller.scrollTop) - distance) <= 1, `the distance to the live terminal is held (${distance} -> ${H - p.scroller.scrollTop})`);
  assert.ok(p.scroller.scrollTop < H, 'not at rest');
  assert.equal(c.active, true, 'the reader is still open');
  assert.equal(p.HS.isAtRest(c), false);
});

test('rebase-on-moved-first-row: the same first row id stays a plain refresh with page anchoring (rule b)', (t) => {
  const held = S.numbered(120);
  const p = pwithFetch.followPane(t, held, held.slice(96), { body: { olderCursor: null, reachedStart: true, items: S.idItems(0, 120) } });
  const c = p.c;
  const before = c._transcriptModel;
  const top = p.scroller.scrollTop;
  const grown = S.numbered(130);
  p.screen.rows = grown.slice(106);
  const answer = S.bodyOf(grown, { olderCursor: null, reachedStart: true, items: S.idItems(0, 130) });
  S.HistoryAppSeam.applyTranscriptWindowBody(c, answer, 200, { index: 0, direction: 'older', cursor: null, reason: 'refresh' });
  assert.equal(c._continuousCut.landing, 'refresh');
  assert.equal(c._transcriptModel, before, 'the model is kept');
  assert.equal(c._transcriptModel.pages.get(0).length, 106);
  assert.ok(Math.abs(p.scroller.scrollTop - top) <= 1, 'the row under the top edge stays at the same px');
  // Without item ids: a cursored answer is the same first row; an uncursored one that reached the start too.
  const bare = pwithFetch.followPane(t, held, held.slice(96), { body: { olderCursor: null, reachedStart: true } });
  bare.screen.rows = grown.slice(106);
  const beforeBare = bare.c._transcriptModel;
  S.HistoryAppSeam.applyTranscriptWindowBody(bare.c, S.bodyOf(grown, { olderCursor: null, reachedStart: true }), 200, { index: 0, direction: 'older', cursor: null, reason: 'refresh' });
  assert.equal(bare.c._continuousCut.landing, 'refresh');
  assert.equal(bare.c._transcriptModel, beforeBare);
  // ...but an uncursored answer that did not reach the start is the newest window: a rebase.
  bare.screen.rows = S.numbered(200).slice(176);
  S.HistoryAppSeam.applyTranscriptWindowBody(bare.c, S.bodyOf(S.numbered(200).slice(74), { olderCursor: 'oc', reachedStart: false }), 200, { index: 0, direction: 'older', cursor: null, reason: 'refresh' });
  assert.equal(bare.c._continuousCut.landing, 'rebase');
});

test('landing never leaves rest: a landing that shrinks the band below the old scroll position ends strictly below rest when the reader was not at rest', (t) => {
  const rows = S.numbered(100);
  const p = pwithFetch.followPane(t, rows, rows.slice(90));
  const c = p.c;
  const rh = 18;
  p.scroller.scrollTop = parseFloat(c.spacerEl.style.height) - 30; // 30 px above rest
  assert.equal(p.HS.isAtRest(c), false);
  // The proof is content, so the screen must redraw every transcript row the cut hides --
  // the terminal scrolled back to row 20 with the whole tail below it. The band shrinks from 90 rows to 20.
  p.screen.rows = rows.slice(20);
  S.landSeamPage(c, c._seamRaw, { reason: 'refetch' });
  const H = parseFloat(c.spacerEl.style.height);
  const rest = p.HS.restOf(c);
  assert.equal(rest, H, 'no painted segment: rest is the spacer height');
  assert.equal(c._transcriptModel.pages.get(0).length, 20);
  assert.ok(p.scroller.scrollTop < H - p.HS.REST_EPSILON, `scrollTop ${p.scroller.scrollTop} strictly below rest ${H}`);
  assert.equal(p.HS.isAtRest(c), false);
  assert.equal(c.active, true);
  void rh;
});

test('uncursored refresh: a held page that starts at the transcript start asks for a whole page (2 x the half page), keeps its first row and lands as refresh, not rebase', async (t) => {
  const held = S.numbered(200);
  const p = pwithFetch.followPane(t, held, held.slice(176), { body: { olderCursor: null, reachedStart: true, items: S.idItems(0, 200) } });
  const c = p.c;
  const before = c._transcriptModel;
  const grown = S.numbered(300);
  p.screen.rows = grown.slice(276); // past the held page: no alignment, so the seam refreshes
  const answer = S.bodyOf(grown, { olderCursor: null, reachedStart: true, items: S.idItems(0, 300) });
  await pwithFetch.withFetch(async () => ({ status: 200, json: async () => answer }), async (urls) => {
    assert.equal(S.HistoryAppSeam.refreshSeamPage(c), true);
    await pwithFetch.flush();
    assert.deepEqual(urls, ['/h?cursor=null&maxRows=24&dir=older'], 'no cursor, 2 x seamPageRows (pageRows 25 -> half 12 -> 24)');
  });
  assert.equal(c._continuousCut.landing, 'refresh');
  assert.equal(c._transcriptModel, before, 'no rebase: the model is kept');
  assert.equal(c._seamRaw.items[0].id, 'p:0:0', 'the first row is unchanged');
  assert.equal(c._transcriptModel.pages.get(0).length, 276);
  assert.equal(c.active, true);
});

// ===========================================================================
// The painted region below the divider, the landing rule for its
// `join`, and the transcript-behind retry ladder that replaced the seam-follow machinery.
// ===========================================================================
S.PaintedRows = require('../../../public/js/history-painted-rows');
S.paintedSessionCount = 0;
S.paintedText = (from, count, tag) => Array.from({ length: count }, (_, i) => `${tag || 'painted'} ${from + i}`);
S.payloadLines = (c) => c.payloads[c.payloads.length - 1].replace('\x1b[H\x1b[2J', '').split('\r\n').map((l) => l.replace(/^\x1b\[0m/, ''));
S.SEAM_ROW = () => S.HistorySegments.seamRow(S.HistorySegments.SEAM_TEXT.joinUnproven, 80);

test('renderTranscript block, case 1: page 0 resident -- transcript rows, the divider, then the painted rows (extended up to join), exactly as stored', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.paintController(t, model, { scrollTop: 10 * 17 }); // the window (rows -15..25) holds the whole painted region
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 108, pinned: 0, floor: 0, from: 100, rows: S.paintedText(100, 8) });
  model.painted = { epoch: 1, join: 100, top: 108, pinned: 0, revision: 0, breaks: [] };

  S.renderTranscript(c);

  const lines = S.payloadLines(c);
  assert.equal(lines.length, 10 + 1 + 8);
  assert.equal(c.term.rows, 19);
  assert.deepEqual(lines.slice(0, 10), S.numbered(10, 'tr'));
  assert.equal(lines[10], S.SEAM_ROW(), 'the divider is the row right after the transcript');
  assert.deepEqual(lines.slice(11), S.paintedText(100, 8), 'painted rows follow the divider, unstyled and unwrapped');
  assert.equal(c.windowEl.style.top, '0px');
  assert.equal(c.spacerEl.style.height, (19 * 17) + 'px', 'the band is transcript + divider + painted rows');
  assert.deepEqual(c._paintedSkeleton, [], 'every drawn painted row was resident');
});

test('break rows -- paintedCount counts one row per break strictly inside the region; the block draws a labelled rule right before the row at `at`', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.paintController(t, model, { scrollTop: 10 * 17, pane: 60 * 17 });
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 140, pinned: 0, floor: 0, revision: 0, breaks: [{ at: 120, reason: 'cols' }], from: 100, rows: S.paintedText(100, 40) });
  model.painted = { epoch: 1, join: 100, top: 140, pinned: 0, revision: 0, breaks: [{ at: 120, reason: 'cols' }] };
  assert.equal(S.Pages.paintedCount(model), 41, '40 rows + 1 break');
  assert.deepEqual(S.Pages.paintedBreaks(model), [{ at: 120, reason: 'cols' }]);
  assert.deepEqual(S.Pages.paintedEntry(model, 19), { kind: 'row', index: 119 });
  assert.deepEqual(S.Pages.paintedEntry(model, 20), { kind: 'break', reason: 'cols', at: 120 });
  assert.deepEqual(S.Pages.paintedEntry(model, 21), { kind: 'row', index: 120 });
  assert.equal(S.Pages.paintedOffset(model, 119), 19);
  assert.equal(S.Pages.paintedOffset(model, 120), 21);

  S.renderTranscript(c);

  const lines = S.payloadLines(c);
  assert.equal(lines.length, 10 + 1 + 41);
  const region = lines.slice(11);
  assert.equal(region.length, 41);
  assert.deepEqual(region.slice(0, 20), S.paintedText(100, 20), 'rows 100..119 before the rule');
  assert.equal(region[20], S.HistorySegments.seamRow(S.HistorySegments.SEAM_TEXT.gapBreak('cols'), 80), 'the rule sits at region offset 20');
  assert.deepEqual(region.slice(21), S.paintedText(120, 20), 'rows 120..139 after it');
  assert.deepEqual(c._paintedSkeleton, [], 'every row was resident');
  assert.equal(S.Pages.totalRows(model, { separator: true }), 10 + 1 + 41, 'the band counts the break row');
  assert.equal(S.Pages.paintedRange(model).count, 41);
  assert.equal(c.spacerEl.style.height, (52 * 17) + 'px');
});

test('a break at `join` or at `top` draws nothing; a missing row below a break is reported by its INDEX', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.paintController(t, model, { scrollTop: 10 * 17, pane: 60 * 17 });
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 140, pinned: 0, floor: 0, revision: 0, breaks: [], from: 100, rows: S.paintedText(100, 40) });
  model.painted = { epoch: 1, join: 100, top: 140, pinned: 0, revision: 0, breaks: [{ at: 100, reason: 'cols' }, { at: 140, reason: 'holds' }, { at: 5, reason: 'leave' }, { at: 900, reason: 'nothing' }] };
  assert.equal(S.Pages.paintedCount(model), 40, 'no break strictly inside (join, top)');
  assert.deepEqual(S.Pages.paintedBreaks(model), []);
  assert.equal(S.Pages.totalRows(model, { separator: true }), 10 + 1 + 40);
  S.renderTranscript(c);
  assert.equal(S.payloadLines(c).slice(11).length, 40);
  assert.ok(S.payloadLines(c).slice(11).every((l) => !l.includes(' · rows may ')), 'no rule inside the region');
  assert.deepEqual(S.payloadLines(c).slice(11), S.paintedText(100, 40));

  // Rows 124..126 are not in the store; a break before 125: the skeleton collects indexes, not offsets.
  const model2 = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model2, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model2.reachedStart = true;
  const d = pwithFetch.paintController(t, model2, { scrollTop: 10 * 17, pane: 60 * 17 });
  S.PaintedRows.noteFrame({ id: d.sessionId }, { epoch: 1, top: 140, pinned: 0, floor: 0, revision: 0, breaks: [], from: 127, rows: S.paintedText(127, 13) });
  S.PaintedRows.noteFrame({ id: d.sessionId }, { epoch: 1, top: 140, pinned: 0, floor: 0, revision: 0, breaks: [], from: 100, rows: S.paintedText(100, 24) });
  model2.painted = { epoch: 1, join: 100, top: 140, pinned: 0, revision: 0, breaks: [{ at: 125, reason: 'nothing' }] };
  S.renderTranscript(d);
  const region = S.payloadLines(d).slice(11);
  assert.equal(region.length, 41);
  assert.equal(region[25], S.HistorySegments.seamRow(S.HistorySegments.SEAM_TEXT.gapBreak('nothing'), 80), 'break before index 125 = region offset 25');
  assert.deepEqual(d._paintedSkeleton, [124, 125, 126]);
  assert.ok(region[24].includes('⋯') && region[26].includes('⋯') && region[27].includes('⋯'), 'skeleton rows at indexes 124, 125, 126');
});

test('the divider names how many live rows above the join repeat transcript rows and how many are not in the transcript', (t) => {
  const rows = S.numbered(30);
  // A banner and two more rows the transcript never held, above the first prompt of the live screen; the join is at the prompt row.
  const screen = { rows: ['Welcome banner of the terminal app', 'model: some model name here', 'cwd: some directory here'].concat(rows.slice(20, 30)) };
  const p = pwithFetch.seamPane(t, screen);
  S.landSeamPage(p.c, S.bodyOf(rows), { reason: 'entry' });
  assert.deepEqual(S.plain(p.c._continuousCut), { cut: 20, kind: 'overlap', by: null, run: 10, overlap: 3, repeat: 0, extra: 3, reason: null, verified: true, hidden: 10, below: 0, landing: 'entry', liveRow: 3 });
  assert.ok(p.c._lastPayload.includes('3 terminal rows above the join are not in the transcript'));
  assert.ok(!p.c._lastPayload.includes('repeat rows above'));
  assert.ok(p.c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinOverlap(0, 3)));
  assert.deepEqual([S.HistoryAppSeam.joinDiag(p.c).joinRepeat, S.HistoryAppSeam.joinDiag(p.c).joinExtra, S.HistoryAppSeam.joinDiag(p.c).joinOverlap], [0, 3, 3], 'the beacon carries both counts');
  // Both kinds: two rows the transcript holds and one it does not.
  const mixed = { rows: [rows[3], rows[4], 'a terminal row the transcript never held'].concat(rows.slice(20, 30)) };
  const q = pwithFetch.seamPane(t, mixed);
  S.landSeamPage(q.c, S.bodyOf(rows), { reason: 'entry' });
  assert.deepEqual([q.c._continuousCut.repeat, q.c._continuousCut.extra, q.c._continuousCut.overlap], [2, 1, 3]);
  assert.ok(q.c._lastPayload.includes('the next 2 rows repeat rows above'));
  assert.ok(q.c._lastPayload.includes('1 terminal rows above the join are not in the transcript'));
  // Only repeats.
  const same = { rows: [rows[3], rows[4]].concat(rows.slice(20, 30)) };
  const r = pwithFetch.seamPane(t, same);
  S.landSeamPage(r.c, S.bodyOf(rows), { reason: 'entry' });
  assert.deepEqual([r.c._continuousCut.repeat, r.c._continuousCut.extra], [2, 0]);
  assert.ok(r.c._lastPayload.includes('the next 2 rows repeat rows above'));
  assert.ok(!r.c._lastPayload.includes('not in the transcript'));
});

test('renderTranscript block, cases 2 and 3: page 0 not resident -- the painted rows inside the window are the whole block at their own offset; none in the window draws as before', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  model.pages.delete(0); // page 0 evicted (still known by its row count)
  const c = pwithFetch.paintController(t, model, { scrollTop: 60 * 17 });
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 1100, pinned: 0, floor: 0, from: 1040, rows: S.paintedText(1040, 60) });
  model.painted = { epoch: 1, join: 1000, top: 1100, pinned: 0, revision: 0, breaks: [] }; // 100 painted rows; document rows 11..110; rows 1000..1039 are not resident

  S.renderTranscript(c);

  // The window is rows [45, 75] (three live screens up, a pane + a live screen down): indices 1034..1064.
  const range = S.Pages.paintedRange(model);
  assert.deepEqual({ from: range.from, to: range.to, count: range.count }, { from: 11, to: 110, count: 100 });
  const lines = S.payloadLines(c);
  assert.equal(lines.length, 31);
  assert.equal(c.windowEl.style.top, (45 * 17) + 'px', 'placed at the first drawn painted row\'s own document row');
  assert.deepEqual(lines.slice(0, 6).map((l) => (l.includes('⋯') ? 'skeleton' : l)), Array(6).fill('skeleton'), 'indices 1034..1039 are not in the store: dim skeleton rows');
  assert.equal(lines[6], 'painted 1040');
  assert.equal(lines[30], 'painted 1064');
  assert.deepEqual(c._paintedSkeleton, [1034, 1035, 1036, 1037, 1038, 1039], 'the fetch-ahead is told which rows to ask for');
  assert.ok(!c.payloads[0].includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'no divider without page 0');

  // Case 3: the viewport is far from the painted rows -- nothing to draw there, the block is what it always was.
  c.scrollEl.scrollTop = 0;
  model.pages.set(1, S.numbered(10, 'old'));
  model.rowCounts.set(1, 10);
  model.cursors.set(1, { olderCursor: null, newerCursor: null });
  model.reachedStart = true;
  S.renderTranscript(c);
  assert.ok(S.payloadLines(c).every((l) => !l.startsWith('painted')), 'no painted row is drawn outside the window');
  assert.equal(S.payloadLines(c).length, 10, 'page 1 alone');
});

test('renderTranscript row-diff: appending 8 rows to a band of 300 writes exactly those 8 rows; a moved block start, an unconfirmed paint or a majority change repaint everything', (t) => {
  const model = S.Pages.createModel({ pageRows: 300, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(300, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.paintController(t, model, { scrollTop: 290 * 17, pane: 340 });
  const id = { id: c.sessionId };
  S.PaintedRows.noteFrame(id, { epoch: 1, top: 100, pinned: 0, floor: 0 });
  model.painted = { epoch: 1, join: 100, top: 100, pinned: 0, revision: 0, breaks: [] };
  S.renderTranscript(c);
  assert.ok(c.payloads[0].startsWith('\x1b[H\x1b[2J'), 'the first paint is a full one');
  assert.equal(c.term.rows, 301);

  S.PaintedRows.noteFrame(id, { epoch: 1, top: 108, pinned: 0, floor: 0, from: 100, rows: S.paintedText(100, 8) });
  model.painted.top = 108;
  S.renderTranscript(c);
  const diff = c.payloads[1];
  assert.ok(!diff.includes('\x1b[2J'), 'no full clear');
  assert.equal(diff.split('\x1b[2K').length - 1, 8, 'exactly 8 row writes');
  assert.equal(diff.match(/\x1b\[(\d+);1H\x1b\[2K/g).map((m) => Number(/\[(\d+);/.exec(m)[1])).join(','), '302,303,304,305,306,307,308,309', 'rows 302..309 (1-based): the 8 new ones');
  assert.ok(diff.endsWith('\x1b[H'), 'the cursor ends at home');
  assert.equal(c.term.rows, 309);

  // Nothing changed: nothing is written at all.
  const count = c.payloads.length;
  S.renderTranscript(c);
  assert.equal(c.payloads.length, count, 'an identical render writes nothing');

  // A moved block start (an older page arrives) repaints everything.
  S.Pages.insertPage(model, 1, { rows: S.numbered(20, 'older'), olderCursor: null, reachedStart: true });
  S.renderTranscript(c);
  assert.ok(c.payloads[c.payloads.length - 1].startsWith('\x1b[H\x1b[2J'), 'the block start moved: full path');

  // A paint that was not confirmed yet: full path.
  c.ack = false;
  S.PaintedRows.noteFrame(id, { epoch: 1, top: 109, pinned: 0, floor: 0, from: 108, rows: S.paintedText(108, 1) });
  model.painted.top = 109;
  S.renderTranscript(c); // queued, never acknowledged
  S.PaintedRows.noteFrame(id, { epoch: 1, top: 110, pinned: 0, floor: 0, from: 109, rows: S.paintedText(109, 1) });
  model.painted.top = 110;
  S.renderTranscript(c);
  assert.ok(c.payloads[c.payloads.length - 1].startsWith('\x1b[H\x1b[2J'), 'a pending paint: full path');
  c.ack = true;

  // More than half of the rows differ: full path.
  const small = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(small, 0, { rows: S.numbered(4, 'a'), olderCursor: null, reachedStart: true });
  small.reachedStart = true;
  const s = pwithFetch.paintController(t, small);
  S.renderTranscript(s);
  small.pages.set(0, S.numbered(4, 'b'));
  S.renderTranscript(s);
  assert.ok(s.payloads[1].startsWith('\x1b[H\x1b[2J'), 'four of five rows changed');
});

// ===========================================================================
// The bounded, read-only render diagnostic -- the assembly branch, the rows each branch ACTUALLY
// emitted, and the paint acknowledgement generation. Instrumentation only: every assertion here
// reads the existing render output; nothing about the render itself changes.
// ===========================================================================
S.readDiag = (c) => S.HistoryAppSeam.readRenderDiagnostics(c);
// The count invariant the diagnostic shape must satisfy for whichever branch actually assembled the lines.
S.emittedSum = (d) => d.emittedContentRows + d.emittedSkeletonRows + d.emittedSeamRows + d.emittedPaintedRows + d.emittedLoadFailureRows;

test('readRenderDiagnostics: null before any render; a content+seam assembly reports its own branch, page facts and counts', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  S.Pages.insertPage(model, 1, { rows: S.numbered(10, 'old'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.paintController(t, model);
  assert.equal(S.readDiag(c), null, 'no render yet: no record');

  S.renderTranscript(c);
  const d = S.readDiag(c);
  assert.equal(d.assemblyBranch, 'content-seam', 'page 0 resident, no painted region');
  assert.equal(d.renderGeneration, 1);
  assert.equal(d.residentContentRows, 20);
  assert.equal(d.contentCandidateRows, 20);
  assert.equal(d.emittedContentRows, 20);
  assert.equal(d.emittedSkeletonRows, 0);
  assert.equal(d.emittedSeamRows, 1);
  assert.equal(d.emittedPaintedRows, 0);
  assert.equal(d.emittedLoadFailureRows, 0);
  assert.deepEqual(d.pageIndexes, [0, 1], 'resident page indexes, bounded and sorted');
  assert.equal(d.pageIndexTruncated, false);
  assert.equal(d.page0Resident, true);
  assert.equal(d.assembledLinesLength, 21);
  assert.equal(d.wantRows, 21);
  assert.equal(d.wantRows, Math.max(1, d.assembledLinesLength), 'wantRows is max(1, length)');
  assert.equal(S.emittedSum(d), d.assembledLinesLength, 'the emitted rows sum to the assembled lines');
  assert.equal(S.payloadLines(c).length, 21, 'the diagnostic matches the actual payload');
  assert.equal(d.actualTerminalRows, 21);
  assert.equal(d.resizeApplied, true, 'the terminal was resized to exactly the assembled rows');

  S.renderTranscript(c);
  assert.equal(S.readDiag(c).renderGeneration, 2, 'a second render records the next generation on the same controller');
  assert.equal(d.renderGeneration, 1, 'the earlier snapshot is detached: it keeps the generation it captured');
});

test('readRenderDiagnostics: the content-seam-paint branch counts transcript + seam + the painted rows it appends, and matches the payload', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.paintController(t, model, { scrollTop: 10 * 17 });
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 108, pinned: 0, floor: 0, from: 100, rows: S.paintedText(100, 8) });
  model.painted = { epoch: 1, join: 100, top: 108, pinned: 0, revision: 0, breaks: [] };

  S.renderTranscript(c);
  const d = S.readDiag(c);
  assert.equal(d.assemblyBranch, 'content-seam-paint');

  assert.equal(d.emittedContentRows, 10);
  assert.equal(d.emittedSeamRows, 1);
  assert.equal(d.emittedPaintedRows, 8);
  assert.equal(d.emittedSkeletonRows, 0);
  assert.equal(d.emittedLoadFailureRows, 0);
  assert.equal(d.assembledLinesLength, 19);
  assert.equal(d.wantRows, 19);
  assert.equal(S.emittedSum(d), d.assembledLinesLength);
  assert.equal(S.payloadLines(c).length, 19, 'the counts are the actual payload rows');
});

test('readRenderDiagnostics: the paint-only branch replaces the content rows with the painted lines (content/skeleton/load-failure emit 0)', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  model.pages.delete(0); // page 0 evicted: no seam, so the painted block IS the whole assembly
  const c = pwithFetch.paintController(t, model, { scrollTop: 60 * 17 });
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 1100, pinned: 0, floor: 0, from: 1040, rows: S.paintedText(1040, 60) });
  model.painted = { epoch: 1, join: 1000, top: 1100, pinned: 0, revision: 0, breaks: [] };

  S.renderTranscript(c);
  const d = S.readDiag(c);
  assert.equal(d.assemblyBranch, 'paint-only', 'paint && !drawSeam');
  assert.equal(d.drawSeam, false);
  assert.equal(d.page0Resident, false);
  assert.equal(d.emittedContentRows, 0, 'no content row survives the paint-only replacement');
  assert.equal(d.emittedSkeletonRows, 0);
  assert.equal(d.emittedLoadFailureRows, 0);
  assert.equal(d.emittedSeamRows, 0);
  assert.equal(d.emittedPaintedRows, d.assembledLinesLength, 'the painted lines ARE the assembly');
  assert.equal(S.emittedSum(d), d.assembledLinesLength);
  assert.equal(S.payloadLines(c).length, d.assembledLinesLength, 'the count matches the drawn payload');
});

test('readRenderDiagnostics: hole skeleton rows and the initial skeleton state are counted from the actual construction', (t) => {
  // Holes: a non-resident page between two resident ones draws dim skeleton rows of its layout size.
  const model = S.Pages.createModel({ pageRows: 10 });
  const rowsFor = (idx) => Array.from({ length: 10 }, (_, i) => `P${idx}R${i}`);
  for (let idx = 5; idx >= 0; idx -= 1) {
    S.Pages.insertPage(model, idx, { rows: rowsFor(idx), olderCursor: idx < 5 ? 'more' : null, newerCursor: idx > 0 ? 'newer' : null });
  }
  for (const gone of [1, 2, 4]) model.pages.delete(gone); // {5,3,0} resident; 4,2,1 are holes
  const c = pwithFetch.paintController(t, model, { scrollTop: 0 });
  S.renderTranscript(c);
  const d = S.readDiag(c);
  const holeRows = (i) => { const r = S.Pages.rangeOfPage(model, i); return r.to - r.from + 1; };
  assert.equal(d.assemblyBranch, 'content-seam', 'page 0 resident, no painted region');
  assert.equal(d.emittedContentRows, 30, '3 resident pages x 10 rows');
  assert.equal(d.emittedSkeletonRows, holeRows(4) + holeRows(2) + holeRows(1), 'the hole pages are counted as skeleton rows');
  assert.equal(d.residentContentRows, 30, 'resident total is the resident pages only');
  assert.equal(S.emittedSum(d), d.assembledLinesLength);
  assert.equal(d.emittedSeamRows, 1);
});

test('readRenderDiagnostics: the content branch (page 0 evicted, nothing painted) draws and counts no seam', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  S.Pages.insertPage(model, 1, { rows: S.numbered(10, 'old'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  model.pages.delete(0); // page 0 evicted: no divider, and no painted region either
  const c = pwithFetch.paintController(t, model);
  S.renderTranscript(c);
  const d = S.readDiag(c);
  assert.equal(d.assemblyBranch, 'content');
  assert.equal(d.page0Resident, false);
  assert.equal(d.drawSeam, false);
  assert.equal(d.emittedContentRows, 10);
  assert.equal(d.emittedSeamRows, 0);
  assert.equal(d.emittedPaintedRows, 0);
  assert.equal(S.emittedSum(d), d.assembledLinesLength);
  assert.equal(S.payloadLines(c).length, 10);
});

test('readRenderDiagnostics: the load-failure row is counted for its own branch', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: 'oc', reachedStart: false });
  S.Pages.insertPage(model, 1, { rows: S.numbered(10, 'old'), olderCursor: 'oc1', reachedStart: false });
  const c = pwithFetch.paintController(t, model, { scrollTop: 10 * 17 });
  // A page above the resident window ran out of retries: ONE row at the band's top edge.
  c._pageRetry = new Map([[2, { failed: true, attempts: 3 }]]);
  S.renderTranscript(c);
  const d = S.readDiag(c);
  assert.equal(d.emittedLoadFailureRows, 1, 'the retry row is a load-failure row, not content');
  assert.equal(d.emittedContentRows, 20);
  assert.equal(d.emittedSeamRows, 1);
  assert.equal(S.emittedSum(d), d.assembledLinesLength);
  assert.ok(S.payloadLines(c)[0].includes(S.HistorySegments.SEAM_TEXT.loadFailed), 'the counted row is the drawn retry row');
});

test('readRenderDiagnostics: a queued paint is acknowledged only by its own release callback; a stale callback cannot claim a later record', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.fakeContinuousController(model);
  c.windowEl = { style: {} };
  const acks = [];
  c._queueAcknowledgedPaint = (payload, retry, onPainted) => { acks.push(onPainted); return true; };
  c.term.rows = 11; // already painted: 10 rows + the seam
  S.renderTranscript(c);
  const first = S.readDiag(c);
  assert.equal(first.paintAcknowledged, false, 'newly queued work starts unacknowledged');

  S.Pages.insertPage(model, 1, { rows: S.numbered(10, 'b'), olderCursor: null });
  S.renderTranscript(c); // grows to 21 rows; the first paint has not been parsed
  const second = S.readDiag(c);
  assert.equal(second.renderGeneration, 2);
  assert.equal(second.paintAcknowledged, false, 'the second render queues its own paint');

  acks[0](); // the FIRST render's callback runs only after the second record exists: stale
  const afterStale = S.readDiag(c);
  assert.equal(afterStale.renderGeneration, 2, 'the stale callback did not create a record');
  assert.equal(afterStale.paintAcknowledged, null, 'unknown is never a false success');
  assert.equal(afterStale.paintAcknowledgeUnknownReason, 'stale-callback-from-older-record', 'the stale callback downgrades the latest unproven record');
  assert.equal(afterStale.acknowledgedTerminalRows, null, 'a stale callback cannot claim terminal rows');

  acks[1](); // the latest record's own callback
  const acked = S.readDiag(c);
  assert.equal(acked.paintAcknowledged, true);
  assert.equal(acked.acknowledgedTerminalRows, acked.actualTerminalRows, 'the acknowledgement carries this generation\u2019s terminal rows');
  assert.equal(acked.paintAcknowledgeUnknownReason, null, 'a matching release CLEARS the unknown reason it inherited');
  assert.equal(acked.acknowledgeProvenGeneration, 1);
});

test('readRenderDiagnostics: a real payload acknowledgement leaves pendingPaint false (the published contract keeps _pendingPaint = payload)', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  const c = pwithFetch.paintController(t, model); // ack=true: the write callback runs synchronously
  S.renderTranscript(c);
  // The published viewport contract: _pendingPaint KEEPS the payload; _painted advances to it.
  assert.equal(c._pendingPaint, c._painted, 'the fixture mirrors terminal-history-viewport.js after an ack');
  const d = S.readDiag(c);
  assert.equal(d.paintAcknowledged, true);
  assert.equal(d.pendingPaint, false, 'nothing is outstanding once the paint was parsed -- not "a payload exists"');
});

test('readRenderDiagnostics: an unparsed queued paint reports pendingPaint true and stays unacknowledged', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  const c = pwithFetch.paintController(t, model);
  c.ack = false; // queued, never parsed
  S.renderTranscript(c);
  const d = S.readDiag(c);
  assert.notEqual(c._pendingPaint, c._painted, 'a queued payload is not yet the painted payload');
  assert.equal(d.pendingPaint, true, 'a queued, unparsed paint is outstanding');
  assert.equal(d.paintAcknowledged, false);
});

test('readRenderDiagnostics: pendingPaint is null (unknown) when the controller carries no _pendingPaint property at all', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  const c = pwithFetch.fakeContinuousController(model);
  c._queueAcknowledgedPaint = () => false; // writes nothing, never touches _pendingPaint
  S.renderTranscript(c);
  assert.equal(Object.prototype.hasOwnProperty.call(c, '_pendingPaint'), false);
  assert.equal(S.readDiag(c).pendingPaint, null, 'an absent property is unknown, never false');
});

test('readRenderDiagnostics: a missing lifecycle generation proves nothing and is never zero-filled', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  const c = pwithFetch.fakeContinuousController(model);
  delete c._generation; // the controller cannot state its lifecycle generation
  c.windowEl = { style: {} };
  const acks = [];
  c._queueAcknowledgedPaint = (payload, retry, onPainted) => { acks.push(onPainted); return true; };
  S.renderTranscript(c);
  assert.equal(S.readDiag(c).lifecycleGeneration, null, 'unknown generation stays null');
  acks[0]();
  const d = S.readDiag(c);
  assert.equal(d.paintAcknowledged, null, 'null === null is not proof: an unknown generation cannot be acknowledged');
  assert.equal(d.paintAcknowledgeUnknownReason, 'stale-lifecycle-generation');
  assert.equal(d.acknowledgedTerminalRows, null);
});

test('readRenderDiagnostics: unknown numeric facts are null, never zero-filled (no terminal)', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  const c = pwithFetch.paintController(t, model);
  S.renderTranscript(c);
  c.term = null; // the terminal went away (disposed): the read facts are unknown
  const d = S.readDiag(c);
  assert.equal(d.actualTerminalRows, null, 'a missing terminal is unknown, not 0 rows');
  assert.equal(d.resizeApplied, null, 'resize cannot be proven without a row count');
});

test('readRenderDiagnostics: an in-flight reuse of an earlier queue records unknown, not a false success', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  const c = pwithFetch.paintController(t, model);
  c.ack = false; // the first paint is queued, never parsed: _bandQueued stays true
  S.renderTranscript(c);
  const first = S.readDiag(c);
  assert.equal(first.paintAcknowledged, false, 'queued work is unacknowledged until its own callback');
  assert.equal(first.paintAcknowledgeUnknownReason, null, 'a queued paint is a known false, not unknown');

  // Same band, same start, same lines, same terminal rows -> the in-flight path writes nothing.
  S.renderTranscript(c);
  const d = S.readDiag(c);
  assert.equal(d.renderGeneration, 2);
  assert.equal(d.paintAcknowledged, null, 'the in-flight path cannot prove this generation');
  assert.equal(d.paintAcknowledgeUnknownReason, 'in-flight-reused-earlier-queue');
  assert.equal(d.acknowledgedTerminalRows, null);
});

test('readRenderDiagnostics: the returned snapshot is detached -- mutating it never changes the stored record', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  const c = pwithFetch.paintController(t, model);
  S.renderTranscript(c);
  const d = S.readDiag(c);
  d.pageIndexes.push(999);
  d.emittedContentRows = -1;
  d.assemblyBranch = 'tampered';
  const again = S.readDiag(c);
  assert.deepEqual(again.pageIndexes, [0], 'the stored array is untouched');
  assert.equal(again.emittedContentRows, 10);
  assert.equal(again.assemblyBranch, 'content-seam');
});

test('readRenderDiagnostics: resetContinuous clears the record; a later render starts a fresh generation', (t) => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.numbered(10, 'tr'), olderCursor: null, reachedStart: true });
  const c = pwithFetch.paintController(t, model);
  S.renderTranscript(c);
  assert.ok(S.readDiag(c), 'a record exists after a render');
  S.resetContinuous(c);
  assert.equal(S.readDiag(c), null, 'leaving the reader clears the latest record');
});

test('landSeamPage painted join per kind: proven -> the BOTTOM-MOST painted twin\'s index, overlap -> top, none -> the first resident row; no state -> no region, the join still comes from the live rows', (t) => {
  const rows = S.numbered(30);
  const unrelated = (n, tag) => Array.from({ length: n }, (_, i) => `${tag || 'unrelated'} live row ${i} with enough characters`);
  const screen = { rows: unrelated(24) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const id = { id: c.sessionId };
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  assert.equal(c._transcriptModel.painted, null, 'no region until a state is read');

  // proven inside the painted rows: painted rows 50..59 are transcript rows 20..29 (the two pinned live rows are skipped). The join takes
  // the BOTTOM-most painted twin (transcript row 27, painted row 57), so the transcript keeps rows 0..26 and paint covers 27 on.
  S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 2, floor: 0, from: 50, rows: rows.slice(20, 30) });
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
  assert.deepEqual(S.plain(c._continuousCut), { cut: 27, kind: 'proven', by: 'twin', run: 3, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 3, below: 0, landing: 'entry', liveRow: null });
  assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 4, join: 57, top: 60, pinned: 2, revision: 0, breaks: [] }, 'proven: the bottom-most painted twin\'s document index');
  assert.deepEqual(Array.from(c._transcriptModel.pages.get(0)), rows.slice(0, 27));

  // overlap: nothing resident; two live content rows repeat before the twin.
  S.PaintedRows.drop(c.sessionId);
  S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 2, floor: 0 });
  screen.rows = unrelated(2, 'pinned').concat(unrelated(2, 'repeat'), rows.slice(20, 30));
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'refetch', cursor: 'nc-0' });
  assert.deepEqual(S.plain(c._continuousCut), { cut: 20, kind: 'overlap', by: null, run: 10, overlap: 2, repeat: 0, extra: 2, reason: null, verified: true, hidden: 10, below: 0, landing: 'refetch', liveRow: 2 });
  assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 4, join: 60, top: 60, pinned: 2, revision: 0, breaks: [] }, 'overlap: nothing is hidden, the region starts at top');
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinOverlap(0, 2)));

  // none: resident painted rows the transcript does not hold, an unrelated screen.
  S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 2, floor: 0, from: 55, rows: unrelated(5, 'painted') });
  screen.rows = unrelated(24);
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'refetch', cursor: 'nc-0' });
  // The `none` record carries its landing diagnostics; none of this screen's rows is in the transcript window (dup 0).
  // And none of its WORDS is either, so tailWordCut never finds a start row (`s < 0`): `why` is `noknown`.
  // No twin exists at all, so the refusal's own reason is the landing's (`noknown`), and the record says it proved nothing.
  assert.deepEqual(S.plain(c._continuousCut), { cut: 30, kind: 'none', by: null, run: null, overlap: 0, repeat: 0, extra: 0, reason: 'noknown', verified: false, hidden: 0, below: 0, landing: 'refetch', liveRow: null, dup: 0, blk: 'other', why: 'noknown', lossAt: null, lossCls: '' });
  assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 4, join: 55, top: 60, pinned: 2, revision: 0, breaks: [] }, 'none: nothing is dropped, the region starts at the first resident row');
  assert.equal(c._transcriptModel.pages.get(0).length, 30);

  // no state (an older host): no painted segment, but the live rows alone still prove the join.
  S.PaintedRows.drop(c.sessionId);
  screen.rows = rows.slice(20).concat(['', '']);
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'refetch', cursor: 'nc-0' });
  assert.equal(c._transcriptModel.painted, null);
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.cut, 20);
});

// ---- The transcript file's last write bounds which painted rows are candidates ----
// The incident shape: the transcript holds 60 rows; the store holds painted rows 100..139, of which only 100..103 repeat transcript
// rows 10..13 -- the app draws tables and tool calls its own way, so the real paint stops twinning far above the live screen.
S.TIME_ROWS = S.numbered(60);
S.timePaintedOnly = (i) => `painted-only row ${i} rendered differently by the app`;
// Painted rows 100..103 are the early twin (a 4-row block, so BOTH T 10..12 and T 11..13 are runs of RUN_ROWS = 3: the bottom-most
// twin of that block is T 11, not T 10); 104..139 are strings the transcript never holds.
S.timePainted = () => S.TIME_ROWS.slice(10, 14).concat(Array.from({ length: 36 }, (_, i) => S.timePaintedOnly(104 + i)));
S.timeScreen = () => ({ rows: Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`) });

test('paintedAfter index null -- every painted row is older than the transcript file, so the region is empty at top, no painted row joins, and no content proof backs the landing', (t) => {
  const rows = S.TIME_ROWS;
  const p = pwithFetch.timePane(t);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: null } }), { reason: 'entry' });
  assert.equal(c._transcriptModel.painted.join, 140, 'index null: nothing is painted after the file, the region starts at top (empty)');
  assert.deepEqual(S.Pages.paintedBreaks(c._transcriptModel), [], 'no break can lie inside an empty region');
  assert.notEqual(c._continuousCut.cut, 10, 'the early twin at T 10..13 no longer decides the cut');
  // The write boundary says nothing about content, so the time relabel is gone -- an empty
  // region no longer turns a `none` into a proof by time. The landing keeps everything it always kept (cut 60, join 140, the same
  // timeFrom/skipped: the draw start is untouched) but the divider keeps warning that rows drawn may repeat.
  assert.equal(c._continuousCut.kind, 'none');
  assert.equal(c._continuousCut.verified, false, 'no content proof: the record says so');
  assert.equal(c._continuousCut.hidden, 0, 'nothing is hidden on an unproven landing');
  assert.equal(c._continuousCut.by, null, '`by` is only ever \'twin\' or \'words\' -- never \'time\'');
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'and the divider keeps warning');
  assert.ok(!c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
  assert.equal(c._continuousCut.timeFrom, 140, 'the time boundary still applies: the store top (index null = the transcript holds every row painted before its write)');
  assert.equal(c._continuousCut.skipped, 140 - 100, 'the painted rows from the store\'s contiguous start (100) up to the top (140) were not drawn');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedTimeFrom, 140, 'the beacon reports the painted-time boundary');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedSkipped, 140 - 100, 'and the rows it skipped');
  assert.equal(c._transcriptModel.pages.get(0).length, 60, 'the transcript page keeps all 60 rows');

  // The same fixture with NO paintedAfter: the early twin at T 10..13 IS a candidate again -- and the content rule refuses it, because the
  // terminal redraws no row below T 13 (the live screen is unrelated and the store's rows past 13 are paint-only). The reader hides
  // 49 rows under the old rule; under the content rule it hides nothing.
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'refetch' });
  assert.equal(c._continuousCut.kind, 'none', 'the early twin is a candidate again -- and fails verification');
  assert.equal(c._continuousCut.reason, 'unverified');
  assert.equal(c._continuousCut.cut, 60, 'nothing is hidden on a failed verification');
  assert.equal(c._transcriptModel.painted.join, 100, 'no field: the region starts at the store\'s first resident row');
  assert.equal(c._transcriptModel.pages.get(0).length, 60, 'the reader hides no row it never saw painted');
});

test('paintedAfter index 130 -- candidates start RUN_ROWS - 1 rows below the boundary, and a run the terminal redraws UNDER the boundary proves the cut by content', (t) => {
  const rows = S.TIME_ROWS;
  const p = pwithFetch.seamPane(t, S.timeScreen());
  const c = p.c;
  const painted = S.timePainted();
  painted[32] = rows[57]; painted[33] = rows[58]; painted[34] = rows[59]; // painted rows 132..134 repeat transcript rows 57..59
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 140, pinned: 0, floor: 0, from: 100, rows: painted, breaks: [{ at: 120, reason: 'holds' }] });
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 130 } }), { reason: 'entry' });
  // The fence is gone, so the twin at painted row 132 is reached -- and it is the whole of
  // what the transcript hides (T 57..59, which the twin redraws verbatim), so the cut is PROVEN by content.
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.by, 'twin');
  assert.equal(c._continuousCut.cut, 57, 'the twin redraws transcript rows 57..59 and nothing below them is hidden');
  assert.equal(c._continuousCut.verified, true);
  assert.equal(c._continuousCut.hidden, 3);
  assert.equal(c._transcriptModel.painted.join, 132, 'the region starts at the twin\'s own row, below the boundary (rows below B are the transcript\'s)');
  assert.equal(c._transcriptModel.pages.get(0).length, 57);
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
});

test('a run repeated at the BOTTOM of the screen is a coincidence until something redraws what is below it -- the twin fails verification and nothing is hidden', (t) => {
  const rows = S.TIME_ROWS;
  const paintedOnly = Array.from({ length: 40 }, (_, i) => S.timePaintedOnly(100 + i)); // every painted row is paint-only: the store holds no transcript text at all
  const live = rows.slice(20, 30).concat(S.timeScreen().rows); // the app's screen repeats transcript rows 20..29 at its top
  const p = pwithFetch.seamPane(t, { rows: live });
  const c = p.c;
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 140, pinned: 0, floor: 0, from: 100, rows: paintedOnly, breaks: [] });
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));

  // The fence used to be what refused this run. It is gone -- the run IS a candidate now,
  // and verification is what refuses it: T 30..59 are drawn by nothing on the terminal, so cutting at 20 would delete them (the
  // asymmetry this case exists for). It therefore still lands unproven, now by content and not by time.
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 140 } }), { reason: 'entry' });
  assert.equal(c._continuousCut.kind, 'none', 'the live twin is a candidate and fails verification');
  assert.equal(c._continuousCut.reason, 'unverified');
  assert.equal(c._continuousCut.verified, false);
  assert.equal(c._continuousCut.cut, 60, 'nothing is hidden: the transcript draws its whole page');
  assert.equal(c._transcriptModel.painted.join, 140, 'the region is empty at top');
  assert.equal(c._transcriptModel.pages.get(0).length, 60);
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven));

  // The same page with the boundary the other way round (index null: the transcript holds every painted row). The same live run is still
  // a candidate and still fails verification -- there is no field whose value decides this, only what the terminal redraws.
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: null } }), { reason: 'refetch' });
  assert.equal(c._continuousCut.kind, 'none');
  assert.equal(c._continuousCut.reason, 'unverified');
  assert.equal(c._continuousCut.cut, 60);
  assert.equal(c._transcriptModel.pages.get(0).length, 60);

  // The proof arrives when the terminal really does redraw the rows below the twin: the same 30-row run, now covering the transcript's
  // tail to its end (T 20..59), verifies and the page is cut at 20.
  const q = pwithFetch.seamPane(t, { rows: rows.slice(20) });
  const d = q.c;
  S.PaintedRows.noteFrame({ id: d.sessionId }, { epoch: 4, top: 140, pinned: 0, floor: 0, from: 100, rows: paintedOnly, breaks: [] });
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(d.sessionId));
  S.landSeamPage(d, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 140 } }), { reason: 'entry' });
  assert.equal(d._continuousCut.kind, 'proven');
  assert.equal(d._continuousCut.by, 'twin');
  assert.equal(d._continuousCut.cut, 20);
  assert.equal(d._continuousCut.verified, true);
  assert.equal(d._continuousCut.hidden, 40, 'the 40 rows the terminal redraws verbatim');
  assert.equal(d._transcriptModel.pages.get(0).length, 20);
});

test('a FENCED-TOP page -- asked for at the store top with `fence` = the top -- lands BY CONTENT when the screen redraws the transcript tail, by twin at the same width and by words when it is re-laid out', (t) => {
  const rows = S.TIME_ROWS;
  const paintedOnly = Array.from({ length: 40 }, (_, i) => S.timePaintedOnly(100 + i)); // the store holds no transcript text: only the screen can prove
  // "Another width": the same words, re-ordered inside every row, so no 3-row run is an EXACT twin -- only the word cut can join them.
  const relaid = (row) => { const w = row.split(' '); return w.slice(1).concat(w[0]).join(' '); };
  const page = (screenRows) => {
    const p = pwithFetch.seamPane(t, { rows: screenRows });
    S.PaintedRows.noteFrame({ id: p.c.sessionId }, { epoch: 4, top: 140, pinned: 0, floor: 0, from: 100, rows: paintedOnly, breaks: [] });
    pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(p.c.sessionId));
    S.landSeamPage(p.c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 140, fence: 140 } }), { reason: 'entry' });
    return p.c;
  };
  // (i) same width: the screen redraws the transcript's last 20 text rows verbatim -- an exact live twin at its row 0, proven by content.
  const a = page(rows.slice(40));
  assert.equal(a._continuousCut.kind, 'proven');
  assert.equal(a._continuousCut.by, 'twin', 'the screen redraws the transcript tail verbatim: a twin, at the same width');
  assert.equal(a._continuousCut.cut, 40, 'the cut is where the screen begins');
  assert.equal(a._continuousCut.verified, true, 'the proof is coverage, not a write time');
  assert.equal(a._continuousCut.hidden, 20, 'the 20 rows the terminal redraws');
  assert.equal('fence' in a._continuousCut, false, 'the fenced-top host fact never reaches the record');
  assert.equal(a._continuousCut.timeFrom, 140, 'the draw start is untouched: the boundary (B) is still the store top');
  assert.equal(a._continuousCut.skipped, 140 - 100, 'and the rows skipped to reach it are what they were');
  assert.ok(a._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven), 'the divider says the join is proven');
  // (ii) another width: the same 20 rows re-laid out -- no exact twin, and the word cut proves the same cut.
  const b = page(rows.slice(40).map(relaid));
  assert.equal(b._continuousCut.kind, 'proven');
  assert.equal(b._continuousCut.by, 'words', 'a table re-laid out at another width joins by words');
  assert.equal(b._continuousCut.cut, 40);
  assert.equal(b._continuousCut.verified, true);
  assert.equal(b._continuousCut.hidden, 20);
  assert.equal('fence' in b._continuousCut, false);
  assert.equal(b._continuousCut.timeFrom, 140);
  assert.equal(b._continuousCut.skipped, 140 - 100);
  assert.ok(b._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
});

test('a paintedAfter for another segment is ignored -- the landing is the one with no field at all (cut 60, painted.join 100)', (t) => {
  const rows = S.TIME_ROWS;
  const p = pwithFetch.timePane(t);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 9, index: null } }), { reason: 'entry' });
  assert.equal(c._continuousCut.kind, 'none', 'another segment\'s indexes name rows this store does not hold: no boundary -- and no proof either');
  assert.equal(c._continuousCut.reason, 'unverified', 'the early twin at T 10..13 is a candidate (no boundary) and fails verification');
  assert.equal(c._continuousCut.cut, 60, 'nothing is hidden');
  assert.equal(c._transcriptModel.painted.join, 100, 'no call was made: the region starts at the store\'s first resident row');
  assert.equal('timeFrom' in c._continuousCut, false, 'another segment\'s epoch: no time boundary, so the record carries no timeFrom');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedTimeFrom, null, 'no time boundary: the beacon reports no painted-time boundary');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedSkipped, null, 'nor a skipped count');
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'refetch' });
  assert.equal(c._continuousCut.kind, 'none', 'no field: the same landing');
  assert.equal(c._continuousCut.cut, 60);
  assert.equal(c._transcriptModel.painted.join, 100);
});

test('the boundary sweep [null, 95, 100, 101, 139, 140, 147] -- every landing stays inside [from, top] and the region never starts below the boundary', (t) => {
  const rows = S.TIME_ROWS;
  for (const index of [null, 95, 100, 101, 139, 140, 147]) {
    const p = pwithFetch.timePane(t);
    const c = p.c;
    S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index } }), { reason: 'entry' });
    const join = c._transcriptModel.painted.join;
    assert.ok(Number.isSafeInteger(join), `index ${index}: the join is a document index`);
    assert.ok(join >= Math.min(140, Math.max(100, index === null ? 140 : index)), `index ${index}: join ${join} is at or below the boundary`);
    assert.ok(join <= 140, `index ${index}: join ${join} never passes top`);
  }
});

// ---- Transcript time authority ----
// Draw at the slack, fence at the write. The replay: the reader opens mid-answer. Page 0's tail is ["", P1, P2] -- the
// prompt the user just submitted, written to the transcript 5 ms before it was painted; the store paints it at index 15 while the
// write itself is at 18. B = 15 (the slack draw start) draws it and the fence at 18 lets it twin, so the prompt is drawn once
// under the proven divider. An older host sends no `fence`: the fence is then B itself, nothing in the slack window can twin, and
// the landing is the one always produced.


S.r4CRow = (i) => `C${String(i).padStart(3, '0')} a streamed answer row long enough to vote`;
S.r4Transcript = () => S.numbered(9, 'hist').concat(['', R4_P1, R4_P2]);

test('the mid-stream open -- the prompt painted inside the 2 s slack is DRAWN and TWINNED by content, so it appears once under the proven divider', (t) => {
  const rows = S.r4Transcript();
  const p = pwithFetch.r4Pane(t);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 15, fence: 18 } }), { reason: 'entry' });
  assert.equal(rows[9], '', 'the transcript tail is ["", P1, P2]: the cut below names the blank row above the prompt');
  assert.equal(c._continuousCut.kind, 'proven', 'candidates start RUN_ROWS - 1 below B (13), so the painted prompt twins and T 9..11 verify against it');
  assert.equal(c._continuousCut.by, 'twin');
  assert.equal(c._continuousCut.cut, 9, 'the cut is the tail\'s blank row before P1');
  assert.equal(c._continuousCut.verified, true, 'the proof is the twin\'s coverage, not a write time');
  assert.equal(c._continuousCut.hidden, 3, 'rows 9..11 are the ones the twin redraws');
  assert.equal(c._transcriptModel.painted.join, 14, 'the painted region starts at the twin\'s own row, one below B -- never above it');
  assert.equal(c._transcriptModel.pages.get(0).length, 9, 'the transcript keeps every row above the prompt');
  assert.equal(c._lastPayload.split(R4_P1).length - 1, 1, 'P1 is drawn exactly once');
  assert.equal(c._lastPayload.split(R4_P2).length - 1, 1, 'P2 is drawn exactly once');
  assert.ok(!c._lastPayload.includes('rows may'), 'a proven composition draws no rows-may-repeat rule');
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
  assert.equal(c._continuousCut.timeFrom, 15, 'the draw start is still the slack boundary B');
  assert.equal('fence' in c._continuousCut, false, 'no record carries a fence any more');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedFence, null, 'and the beacon reports none');
});

test('the same page from an older host (no `fence` field) lands the SAME -- the content proof never consulted the write time', (t) => {
  const rows = S.r4Transcript();
  const p = pwithFetch.r4Pane(t);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 15 } }), { reason: 'entry' });
  // The fence used to be what refused this landing (an older host fenced AT the boundary, so
  // nothing in the slack window could twin). With no fence at all the painted prompt is a candidate exactly as in the earlier case, and content
  // verification accepts it: the two hosts land identically, which is the point of deleting the field rather than reading it.
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.by, 'twin');
  assert.equal(c._continuousCut.cut, 9);
  assert.equal(c._continuousCut.verified, true);
  assert.equal(c._continuousCut.hidden, 3);
  assert.equal(c._transcriptModel.pages.get(0).length, 9);
  assert.equal(c._transcriptModel.painted.join, 14, 'the region starts at the twin\'s own row, exactly as in the earlier case');
  assert.equal('fence' in c._continuousCut, false, 'no fence travels from a field that no longer exists');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedFence, null);
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
});

test('there is no proof by time -- a page whose store holds no transcript text lands `none` whatever the host sent, and the fence is not even read', (t) => {
  const rows = S.TIME_ROWS;
  const paintedOnly = Array.from({ length: 40 }, (_, i) => S.timePaintedOnly(100 + i)); // nothing in the store is transcript text: no twin is possible
  const pane = (index, fence) => {
    const p = pwithFetch.seamPane(t, S.timeScreen());
    S.PaintedRows.noteFrame({ id: p.c.sessionId }, { epoch: 4, top: 140, pinned: 0, floor: 0, from: 100, rows: paintedOnly, breaks: [] });
    pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(p.c.sessionId));
    const after = fence === undefined ? { epoch: 4, index } : { epoch: 4, index, fence };
    S.landSeamPage(p.c, S.bodyOf(rows, { paintedAfter: after }), { reason: 'entry' });
    return p.c;
  };
  // (i) index null: the transcript file holds every painted row and the region is empty at top -- and the landing is still `none`.
  const a = pane(null);
  assert.equal(a._continuousCut.kind, 'none');
  assert.equal(a._continuousCut.by, null, 'the time relabel is gone: nothing is proven by time');
  assert.equal(a._continuousCut.cut, 60, 'nothing is hidden');
  assert.equal(a._transcriptModel.painted.join, 140, 'the draw start is unchanged');
  assert.ok(a._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'the divider keeps warning');
  assert.ok(!a._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
  // (ii) fence == B, an empty slack window: the host fact is ignored -- same landing.
  const b = pane(130, 130);
  assert.equal(b._continuousCut.kind, 'none');
  assert.equal(b._continuousCut.cut, 60);
  assert.equal(b._transcriptModel.painted.join, 130);
  assert.equal(S.HistoryAppSeam.joinDiag(b).paintedFence, null, 'the fence is not even reported: no record carries one');
  // (iii) fence = B + 3: identical -- the value never reaches the join.
  const c = pane(130, 133);
  assert.equal(c._continuousCut.kind, 'none');
  assert.equal(c._continuousCut.verified, false);
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven));
  assert.ok(!c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven));
});
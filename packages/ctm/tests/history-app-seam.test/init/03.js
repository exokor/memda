'use strict';
const S = require('../state');
const pwithFetch = require('../parts/01-with-fetch');
const test = require('node:test');
const assert = require('node:assert/strict');



test('the fence is retired -- the time boundary still travels with the record, the fence never does', (t) => {
  const rows = S.TIME_ROWS;
  const p = pwithFetch.timePane(t);
  const c = p.c;
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 130, fence: 133 } }), { reason: 'entry' });
  assert.equal(c._continuousCut.timeFrom, 130, 'the draw start still travels');
  assert.equal('fence' in c._continuousCut, false, 'a field the host still sends is ignored, never recorded');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedFence, null, 'the beacon key stays (its key set must not shrink) and is always null');
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 9, index: 130, fence: 133 } }), { reason: 'refetch' });
  assert.equal('timeFrom' in c._continuousCut, false, 'another segment: no time boundary');
  assert.equal('fence' in c._continuousCut, false, 'and no fence either');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedFence, null);
  S.landSeamPage(c, S.bodyOf(rows, { paintedAfter: { epoch: 4, index: 130, fence: null } }), { reason: 'refetch' });
  assert.equal('fence' in c._continuousCut, false, 'even a null fence is not written');
  assert.equal(S.HistoryAppSeam.joinDiag(c).paintedFence, null);
  assert.equal(c._continuousCut.timeFrom, 130);
});
S.rangeOf = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
// The app's own layout of a row it drew itself: same words, other spacing (the box drawing is not drawn, runs of spaces collapse).
S.appLayout = (row) => row.replace(/\x1b\[[0-9;]*m/g, '').replace(/[│┌┬┐├┼┤└┴┘─]/g, ' ').replace(/\s+/g, ' ').trim();
S.INCIDENT_BANNER = ['▐▛███▛█   Claude Code v2.1.302', '▝▜██████▀  Opus Plan with medium effort · Claude Max', ''];

test('the incident, generated -- provenance alone proves the mid-table landing, and the same page with every row kinded `text` lands none/loss', (t) => {
  const { rows, kinds } = pwithFetch.incidentPage(t);
  const anchor = rows.findIndex((row) => row.includes('lib/module-4.js')); // the first table row the app's screen redraws
  assert.ok(anchor > 0, 'the generated page holds the table');
  // The screen: the app's chrome, then the table tail and the prose, then the closing sentence. The Read row and the two compaction
  // rows between them are drawn by neither side -- the transcript's own record of them is what a proof has to survive.
  const drawn = S.rangeOf(anchor, rows.length - 7).concat(S.rangeOf(rows.length - 2, rows.length - 1));
  const screen = { rows: S.INCIDENT_BANNER.concat(drawn.map((i) => S.appLayout(rows[i]))) };
  const page = (items) => {
    const p = pwithFetch.seamPane(t, screen);
    S.PaintedRows.drop(p.c.sessionId);
    S.landSeamPage(p.c, S.bodyOf(rows, items ? { items } : {}), { reason: 'entry' });
    return p.c;
  };
  // (i) With the row kinds on the wire: the tool row and the compaction rows owe no coverage, so the words prove the join at
  // the first table row the screen draws -- nothing is hidden that the screen does not redraw.
  const c = page(rows.map((_, i) => ({ id: `x:0:${i}`, kind: kinds[i] })));
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.by, 'words', 'the app drew the table its own way: the proof is the words, not one exact twin');
  assert.equal(c._continuousCut.cut, anchor, 'the cut is the transcript row of the first table row the screen draws');
  assert.ok(c._continuousCut.hidden <= 61, `hidden ${c._continuousCut.hidden}`);
  assert.equal(c._continuousCut.verified, true);
  assert.equal(c._continuousCut.hidden, rows.length - anchor);
  assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven), 'the divider says the composition is proven');
  assert.ok(!c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven));
  // (ii) The same bytes with no provenance at all (an older host): the Read row and the compaction rows are "text" the screen never
  // draws, so the cut would hide rows nothing redraws. It stays unproven -- and nothing is hidden.
  const d = page(null);
  assert.equal(d._continuousCut.kind, 'none', 'no provenance: the hidden rows cannot be accounted for');
  assert.equal(d._continuousCut.reason, 'loss');
  assert.equal(d._continuousCut.verified, false);
  assert.equal(d._continuousCut.hidden, 0);
  assert.equal(d._transcriptModel.pages.get(0).length, rows.length, 'the whole page is kept');
  assert.ok(d._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'and the divider keeps warning');
});

test('1,000 generated documents x random paintedAfter -- every proven/overlap record is verified, every hidden evidence row is redrawn by the terminal, and no call is ever handed a `notAfter`', (t) => {
  // The seam resolves its store through globalThis first (history-app-seam.js:53): a frozen copy with a recording findJoin is the
  // only way to see the call, and it changes nothing else -- every other method is the shipped one.
  const calls = [];
  const spy = Object.freeze(Object.assign({}, S.PaintedRows, { findJoin: (args) => { calls.push(args); return S.PaintedRows.findJoin(args); } }));
  const before = globalThis.HistoryPaintedRows;
  globalThis.HistoryPaintedRows = spy;
  t.after(() => { if (before === undefined) delete globalThis.HistoryPaintedRows; else globalThis.HistoryPaintedRows = before; });

  const { cutWordsOf, stripForCompare } = require('../../../public/js/row-join'); // the join's own word reader, so the check reads words exactly as the proof does
  const rand = pwithFetch.acRng(20261017);
  const pick = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const counts = { proven: 0, overlap: 0, none: 0, twin: 0, words: 0, unlabelled: 0 };
  for (let n = 0; n < 1000; n += 1) {
    const docLen = 160 + pick(0, 340);
    const text = Array.from({ length: docLen }, (_, i) => (i % 11 === 10 ? '' : `${Math.floor(rand() * 1e12).toString(36)} document row text, long enough`));
    // The generated mapping: separators are blank, every Nth row is a tool call, a chrome row or a prompt band.
    const kindOf = (i) => (text[i] === '' ? 'blank' : (i % 17 === 4 ? 'tool' : i % 23 === 6 ? 'chrome' : i % 29 === 9 ? 'prompt' : 'text'));
    const liveLen = 40;
    const liveTop = pick(60, docLen - liveLen);
    const tEnd = Math.min(docLen, liveTop + pick(0, liveLen)); // the transcript ends inside (or at the end of) the screen
    const T = text.slice(0, tEnd);
    const kinds = T.map((_, i) => kindOf(i));
    // The screen: the transcript's own tail, one row in five re-drawn the app's way (other spacing), plus two rows of its own chrome.
    const live = ['app chrome row, long enough to matter'].concat(
      text.slice(liveTop, liveTop + liveLen).map((row, k) => (k % 5 === 3 ? `wide drawn ${row}` : row)));
    const top = liveTop + pick(0, 3);
    const paintedFrom = Math.max(0, top - pick(0, 60));
    const sid = `ac2d-${n}`;
    S.PaintedRows.noteFrame({ id: sid }, { epoch: 1, top, pinned: 0, floor: 0, from: paintedFrom, rows: text.slice(paintedFrom, top) });
    const index = rand() < 0.25 ? null : pick(0, top);
    const rawBody = { ok: true, rows: T, items: T.map((_, i) => ({ id: `d${n}:${i}`, kind: kinds[i] })), olderCursor: 'c', reachedStart: false, paintedAfter: { epoch: 1, index, fence: index == null ? null : Math.min(top, index + pick(0, 4)) } };
    const joined = S.HistoryAppSeam.joinSeamPage({ sessionId: sid, _transcriptModel: null }, rawBody, live, { fresh: true });
    const join = joined.join;
    counts[join.kind] += 1;
    if (join.by === 'twin') counts.twin += 1;
    else if (join.by === 'words') counts.words += 1;
    else if (join.kind === 'overlap') counts.unlabelled += 1;
    // The record is never a proof unless a content proof backed it, `by` is only ever twin/words, and `hidden` counts the rows cut.
    if (join.kind === 'none') {
      assert.equal(join.verified, false, `doc ${n}: a none is never verified`);
      assert.equal(join.hidden, 0, `doc ${n}: a none hides nothing`);
      assert.equal(join.cut, T.length, `doc ${n}: a none keeps the whole page`);
    } else {
      assert.equal(join.verified, true, `doc ${n}: ${join.kind} carries a proof`);
      // A proven twin is 'twin' or 'words'; an overlap from the repeat/extra label is the one shape with no `by`.
      assert.ok(join.kind === 'proven' ? (join.by === 'twin' || join.by === 'words') : (join.by == null || join.by === 'words'), `doc ${n}: ${join.kind} by ${join.by}`);
      assert.equal(join.hidden, T.length - join.cut, `doc ${n}: hidden counts the rows cut`);
      // Every EVIDENCE row at or below the cut holds words the terminal redraws -- all live rows, plus the painted rows at or
      // past the join when the proof is a painted one. Nothing else may be hidden.
      const terminal = new Set();
      for (const row of live) for (const word of cutWordsOf(row)) terminal.add(word);
      if (joined.painted && join.index != null) for (let i = joined.painted.join; i < joined.painted.top; i += 1) {
        for (const word of cutWordsOf(text[i])) terminal.add(word);
      }
      for (let r = Math.max(0, join.cut); r < T.length; r += 1) {
        if (kinds[r] !== 'text' && kinds[r] !== 'prompt') continue;
        for (const word of cutWordsOf(T[r])) assert.ok(terminal.has(word), `doc ${n}: row ${r} ("${stripForCompare(T[r]).slice(0, 28)}") is hidden and the terminal does not draw "${word}"`);
      }
    }
    S.PaintedRows.drop(sid);
  }
  assert.equal(calls.length, 1000, 'every landing went through the shipped findJoin');
  for (const args of calls) assert.ok(!('notAfter' in args), 'the write boundary is never an input to the join');
  // The fuzz is only evidence if it kept landing on every exit: a proof by a painted twin, a proof by words, a labelled overlap, a refusal.
  for (const branch of ['proven', 'overlap', 'none', 'twin', 'words', 'unlabelled']) assert.ok(counts[branch] > 0, `the fuzz never reached ${branch} (${JSON.stringify(counts)})`);
});

test('the reported session -- the live screen starts mid-table; the join is proven at the row the screen starts on, band + live rebuild the page, the row the user saw missing is in the band', () => {
  const LIVE_TOP = 16;
  const rows = S.SEAM_MID_BLOCK_ROWS;
  const live = rows.slice(LIVE_TOP);
  const join = S.PaintedRows.findJoin({ transcriptRows: rows.map((r, i) => (i % 2 ? pwithFetch.sgr(36, r) : r)), painted: { from: 500, rows: [] }, liveRows: live.map((r) => pwithFetch.sgr(32, r)) });
  assert.equal(join.kind, 'proven');
  assert.equal(join.cut, LIVE_TOP);
  assert.equal(join.index, 500);
  assert.deepEqual(rows.slice(0, join.cut).concat(live), rows, 'no row lost, none shown twice');
  assert.match(rows[join.cut], /^ {2}├─+/, 'the first row on the live side is a table border row (a repeated row)');
  const missing = rows.findIndex((r) => r.startsWith('⏺ The sample report is drafted'));
  assert.ok(missing >= 0 && missing < join.cut, 'the row the reader saw missing is inside the band');
});

test('currentLiveLines: the pinned rows named by the store\'s state are skipped and the rest are returned with their SGR', (t) => {
  const screen = { rows: Array.from({ length: 6 }, (_, i) => pwithFetch.sgr(32, `live row ${i}`)) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  assert.equal(S.HistoryAppSeam.currentLiveLines(c).length, 6, 'no painted state: every row is content');
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 60, pinned: 2, floor: 0 });
  assert.deepEqual(S.HistoryAppSeam.currentLiveLines(c), screen.rows.slice(2), 'the store\'s state names the pinned rows');
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 61, pinned: 3, floor: 0 });
  assert.deepEqual(S.HistoryAppSeam.currentLiveLines(c), screen.rows.slice(3), 'and follows the app when it pins more');
});

test('the ladder is armed only by a `none` landing and stops on a proof or an overlap; a rebase carries the painted region into the fresh model', async (t) => {
  const rows = S.numbered(30);
  const screen = { rows: [rows[7], 'a live row the page does not have, long enough'] };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const requests = [];
  S.mock.timers.enable({ apis: ['setTimeout'] });
  pwithFetch.paneRestorer(t, () => S.mock.timers.reset());
  const older = [];
  await pwithFetch.withFetch(async (url) => { (url.includes('dir=older') ? older : requests).push(url); return { status: 200, json: async () => S.bodyOf(rows) }; }, async () => { // the landing's own fetch-ahead frame may ask for older pages; this test counts the ladder's `newer` asks
    S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' }); // none: arms the ladder
    assert.equal(requests.length, 0);
    const askedAt = [];
    let now = 0;
    for (const wait of [1000, 2000, 4000, 10000, 10000]) {
      S.mock.timers.tick(wait - 1);
      now += wait - 1;
      assert.equal(requests.length, askedAt.length, `nothing before ${wait} ms`);
      S.mock.timers.tick(1);
      now += 1;
      await pwithFetch.flush();
      askedAt.push(now);
      assert.equal(requests.length, askedAt.length, `asked again after ${wait} ms`);
      assert.match(requests[requests.length - 1], /dir=newer/);
      assert.equal(c._seamRefreshes, askedAt.length, 'the direct call counts');
    }
    assert.deepEqual(askedAt, [1000, 3000, 7000, 17000, 27000]);
    screen.rows = rows.slice(20).concat(['', '']); // the transcript caught up: the next answer proves the join
    S.mock.timers.tick(10000);
    await pwithFetch.flush();
    assert.equal(requests.length, 6);
    assert.equal(c._continuousCut.kind, 'proven');
    S.mock.timers.tick(120000);
    await pwithFetch.flush();
    assert.equal(requests.length, 6, 'the ladder stopped with the proving landing');
    assert.equal(c._seamRetryTimer, null);
    // An overlap also ends it (and does not arm it).
    screen.rows = ['an unrelated row above the twin, long enough'].concat(rows.slice(20, 30));
    S.landSeamPage(c, S.bodyOf(rows), { reason: 'refetch' });
    assert.equal(c._continuousCut.kind, 'overlap');
    assert.equal(c._seamRetryTimer, null);
    S.mock.timers.tick(120000);
    await pwithFetch.flush();
    assert.equal(requests.length, 6, 'an overlap asks for nothing');
  });
});

// The ladder's attempts and its stop are readable from the page's own controller,
// so a Playwright test can wait on `window.TerminalHistoryViewport.get(id)._seamRetryAttempts` / `._seamRetryStopped` instead of
// sleeping a window at least as long as the ladder's period.
test('seam: the retry ladder publishes _seamRetryAttempts per fired step and _seamRetryScheduled/_seamRetryStopped around it', async (t) => {
  const rows = S.numbered(30);
  const screen = { rows: [rows[7], 'a live row the page does not have, long enough'] };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const ladder = [];
  S.mock.timers.enable({ apis: ['setTimeout'] });
  pwithFetch.paneRestorer(t, () => S.mock.timers.reset());
  await pwithFetch.withFetch(async (url) => { if (url.includes('dir=newer')) ladder.push(url); return { status: 200, json: async () => S.bodyOf(rows) }; }, async () => { // the fetch-ahead's own `dir=older` asks are not the ladder's
    assert.ok(!c._seamRetryAttempts, 'no landing yet: no attempt counted');
    assert.ok(!c._seamRetryStopped, 'and nothing has stopped the ladder');
    S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' }); // none: arms the ladder
    assert.equal(c._seamRetryAttempts, 0, 'arming is not an attempt: the step has not fired');
    assert.equal(c._seamRetryScheduled, true, 'one step is pending');
    assert.equal(c._seamRetryStopped, false, 'the ladder is running');

    let fired = 0;
    for (const wait of [1000, 2000, 4000, 10000]) {
      S.mock.timers.tick(wait);
      await pwithFetch.flush();
      fired += 1;
      assert.equal(c._seamRetryAttempts, fired, `the step that fired after ${wait} ms is the ${fired}. attempt`);
      assert.equal(c._seamRefreshes, fired, 'the attempt asked: _seamRefreshes still counts one request per step');
      assert.equal(c._seamRetryScheduled, true, 'the landing asked again: the next step is pending');
      assert.equal(c._seamRetryStopped, false);
    }

    // A landing that proves ends the ladder for good -- the state a test waits on, with no window.
    screen.rows = rows.slice(20).concat(['', '']);
    S.mock.timers.tick(10000);
    await pwithFetch.flush();
    assert.equal(c._continuousCut.kind, 'proven');
    assert.equal(c._seamRetryAttempts, 5, 'the step that proved the join was still an attempt');
    assert.equal(c._seamRetryScheduled, false, 'nothing is pending');
    assert.equal(c._seamRetryStopped, true, 'and no further attempt will be made');
    S.mock.timers.tick(120000);
    await pwithFetch.flush();
    assert.equal(c._seamRetryAttempts, 5, 'stopped means stopped: not one attempt in two more periods');
    assert.equal(ladder.length, 5, 'and not one request');
  });
});

test('rejoin: rows that become resident prove an unproven join without a request; a proof of a twin lower in the painted region moves the painted join DOWN to it; a proven join is left alone', async (t) => {
  const rows = S.numbered(40);
  const unrelated = (n) => Array.from({ length: n }, (_, i) => `unrelated painted row ${i} with enough characters`);
  const screen = { rows: Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const id = { id: c.sessionId };
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  p.box.HistoryPaintedRows = S.PaintedRows; // the vm copy of the scroller resolves the store through its own globals
  await pwithFetch.withFetch(async () => { throw new Error('rejoin must not ask for anything'); }, async (urls) => {
    S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 50, rows: unrelated(10) });
    S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
    assert.equal(c._continuousCut.kind, 'none');
    assert.equal(c._transcriptModel.painted.join, 50);
    assert.equal(S.HistoryAppSeam.rejoin(c), false, 'nothing new is resident: one attempt per (first resident row, top)');

    // Older painted rows arrive (a holes fetch): painted 20..49 are transcript rows 10..39 -> the BOTTOM-most painted twin is T 37.
    S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 20, rows: rows.slice(10, 40) });
    assert.equal(p.HS.commitPainted(c), true, 'the scroller hook runs rejoin and a proof lands');
    assert.deepEqual(S.plain(c._continuousCut), { cut: 37, kind: 'proven', by: 'twin', run: 3, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 3, below: 0, landing: 'rejoin', liveRow: null });
    assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 4, join: 47, top: 60, pinned: 0, revision: 0, breaks: [] });
    assert.deepEqual(Array.from(c._transcriptModel.pages.get(0)), rows.slice(0, 37));
    assert.equal(S.HistoryAppSeam.rejoin(c), false, 'proven: left alone');
    assert.equal(urls.length, 0, 'no request at all');
    assert.equal(c._seamRetryTimer, null, 'a proof ends the ladder');
  });

  // A proof of a twin lower in the painted region: the clamp is gone, so the painted join now moves DOWN to it.
  const q = pwithFetch.seamPane(t, { rows: Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`) });
  q.box.HistoryPaintedRows = S.PaintedRows;
  const d = q.c;
  d.sessionId = 'sess-rejoin-2';
  const id2 = { id: d.sessionId };
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(d.sessionId));
  S.PaintedRows.noteFrame(id2, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 50, rows: unrelated(10) });
  S.landSeamPage(d, S.bodyOf(rows), { reason: 'entry' });
  const page0 = d._transcriptModel.pages.get(0);
  // Fifteen rows scrolled off: painted 60..74 = transcript rows 25..39. The content rule needs the store (the terminal) to redraw EVERY row the cut
  // hides, so the frame carries the transcript's tail down to its end -- with a shorter frame the twin at T 37 proves nothing.
  S.PaintedRows.noteFrame(id2, { epoch: 4, top: 75, pinned: 0, floor: 0, from: 60, rows: rows.slice(25, 40) });
  assert.equal(q.HS.commitPainted(d), true);
  assert.equal(d._continuousCut.kind, 'proven');
  assert.equal(d._continuousCut.cut, 37, 'the bottom-most painted twin is T 37 (painted row 72)');
  assert.deepEqual(S.plain(d._transcriptModel.painted), { epoch: 4, join: 72, top: 75, pinned: 0, revision: 0, breaks: [] }, 'the join moved DOWN to the twin (72), no longer clamped to the held 50');
  assert.notEqual(d._transcriptModel.pages.get(0), page0, 'the cut changed: the page was inserted again');
});

test('an epoch change keeps the painted region its height, fetches it again for the new epoch, and proves the cut again; the same epoch does not touch the cut', async (t) => {
  const rows = S.numbered(40); // The store's frame (painted 20..59 = transcript 10..39) has to reach the transcript's end for T 37 to verify
  const unrelated = (n) => Array.from({ length: n }, (_, i) => `unrelated painted row ${i} with enough characters`);
  const screen = { rows: Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const id = { id: c.sessionId };
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  p.box.HistoryPaintedRows = S.PaintedRows;
  p.box.requestAnimationFrame = (fn) => setTimeout(fn, 0); // the vm copy of the scroller has no timers of its own
  // The epoch-five region: painted rows 50..52 are transcript rows 37..39 (a single 3-row twin at the region's start); the rest are unrelated.
  const rowAt = (index) => (index >= 50 && index < 53 ? rows[index - 13] : `epoch five unrelated row ${index} with enough characters`);
  await pwithFetch.withFetch(async (url) => {
    const q = new URL(url, 'http://x');
    const from = Number(q.searchParams.get('from'));
    const count = Number(q.searchParams.get('count'));
    return { status: 200, json: async () => ({ ok: true, epoch: Number(q.searchParams.get('epoch')), revision: 0, from, rows: Array.from({ length: count }, (_, i) => rowAt(from + i)) }) };
  }, async (urls) => {
    S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 50, rows: unrelated(10) });
    S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
    S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 20, rows: rows.slice(10, 40) });
    assert.equal(p.HS.commitPainted(c), true);
    assert.equal(c._continuousCut.kind, 'proven');
    assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 4, join: 47, top: 60, pinned: 0, revision: 0, breaks: [] }, 'the bottom-most painted twin (T 37, painted row 47)');

    // The same epoch moves nothing but the top.
    S.PaintedRows.noteFrame(id, { epoch: 4, top: 63, pinned: 0, floor: 0 });
    p.HS.commitPainted(c);
    assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 4, join: 47, top: 63, pinned: 0, revision: 0, breaks: [] });
    assert.equal(c._continuousCut.kind, 'proven', 'same epoch: the proof stands');

    // The epoch changes (indexes renumbered): the region keeps its height (63 - 47 = 16 rows), the proof of the old epoch is gone.
    S.PaintedRows.noteFrame(id, { epoch: 5, top: 66, pinned: 0, floor: 0 });
    assert.equal(p.HS.commitPainted(c), true);
    assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 5, join: 50, top: 66, pinned: 0, revision: 0, breaks: [] });
    assert.notEqual(c._continuousCut.kind, 'proven');
    assert.equal(c._continuousCut.landing, 'epoch');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(urls.some((u) => /painted-rows\?epoch=5&from=50/.test(u)), 'the region is fetched again: ' + urls.join(' '));
    assert.equal(p.HS.commitPainted(c), true, 'the fetch stored rows: the scroller hook runs rejoin');
    assert.equal(c._continuousCut.kind, 'proven', 'the rows became resident and the cut is proven again');
    assert.equal(c._continuousCut.landing, 'rejoin');
    assert.equal(c._continuousCut.cut, 37, 'the twin is transcript row 37 (painted row 50)');
    assert.equal(c._transcriptModel.painted.join, 50, 'the join is the bottom-most painted twin (T 37, painted row 50)');
    assert.ok(c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinProven) && !c._lastPayload.includes(S.HistorySegments.SEAM_TEXT.joinUnproven), 'divider follows the new proof');
  });
});

test('an attached reader survives an epoch change (top and join down by 2), the refetch of its region and the rejoin that proves the cut again -- open and never at rest at every step', async (t) => {
  const rows = S.numbered(40);
  const unrelated = (n) => Array.from({ length: n }, (_, i) => `unrelated painted row ${i} with enough characters`);
  const screen = { rows: Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const id = { id: c.sessionId };
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  p.box.HistoryPaintedRows = S.PaintedRows;
  p.box.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  const rowAt = (index) => (index < 45 ? `epoch five unrelated row ${index} with enough characters` : rows[index - 23]);
  await pwithFetch.withFetch(async (url) => {
    const q = new URL(url, 'http://x');
    const from = Number(q.searchParams.get('from'));
    const count = Number(q.searchParams.get('count'));
    return { status: 200, json: async () => (String(url).includes('/painted-rows') ? { ok: true, epoch: Number(q.searchParams.get('epoch')), revision: 0, from, rows: Array.from({ length: count }, (_, i) => rowAt(from + i)) } : S.bodyOf(rows)) }; // A page-0 refresh is answered with the transcript page (a host never serves an empty page 0 for a session with a transcript)
  }, async (urls) => {
    S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 50, rows: unrelated(10) });
    S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
    S.PaintedRows.noteFrame(id, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 20, rows: rows.slice(10, 40) });
    p.HS.commitPainted(c);
    const check = (tag, dist) => {
      assert.equal(c.active, true, `dist ${dist}: ${tag}: still open`);
      assert.equal(p.HS.isAtRest(c), false, `dist ${dist}: ${tag}: not at rest (scrollTop ${p.scroller.scrollTop}, rest ${p.HS.restOf(c)})`);
    };
    const scrollEvent = () => p.scroller._listeners.scroll.slice().forEach((l) => l.fn({}));
    for (const dist of [200, 40, 5]) {
      p.scroller.scrollTop = p.HS.restOf(c) - dist;
      const before = p.HS.restOf(c) - p.scroller.scrollTop;
      S.PaintedRows.noteFrame(id, { epoch: 5 + dist, top: c._transcriptModel.painted.top - 2, pinned: 0, floor: 0 });
      p.HS.commitPainted(c); check('epoch change', dist); scrollEvent(); check('its scroll event', dist);
      await new Promise((resolve) => setTimeout(resolve, 100));
      check('region refetched', dist); scrollEvent(); check('its scroll event', dist);
      p.HS.commitPainted(c); check('rejoin', dist); scrollEvent(); check('its scroll event', dist);
      assert.equal(Math.round(p.HS.restOf(c) - p.scroller.scrollTop), Math.round(before), `dist ${dist}: the live terminal did not move on screen`);
    }
  });
});

test('rejoin: rows that scroll off prove an overlap -- the join is the bottom-most painted twin; an unchanged answer lands nothing', (t) => {
  const rows = S.numbered(30); // The screen's repeated run has to reach the transcript's END for the overlap to verify
  const unrelated = (n, tag) => Array.from({ length: n }, (_, i) => `${tag || 'unrelated'} live row ${i} with enough characters`);
  const screen = { rows: unrelated(2, 'above').concat(rows.slice(20, 30)) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 60, pinned: 0, floor: 0 });
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
  assert.equal(c._continuousCut.kind, 'overlap');
  const page0 = c._transcriptModel.pages.get(0);
  // Four rows scrolled off the screen: the twin (transcript rows 20..22) is now in the painted rows. The join takes the bottom-most painted
  // twin (transcript row 21, painted row 63), so the cut moves to 21 and the page is re-sliced (setCut), never re-inserted.
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 64, pinned: 0, floor: 0, from: 60, rows: screen.rows.slice(0, 4) });
  screen.rows = rows.slice(22, 30).concat(unrelated(4, 'new'));
  assert.equal(S.HistoryAppSeam.rejoin(c), true);
  assert.deepEqual(S.plain(c._continuousCut), { cut: 21, kind: 'proven', by: 'twin', run: 9, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 9, below: 0, landing: 'rejoin', liveRow: null });
  assert.notEqual(c._transcriptModel.pages.get(0), page0, 'the cut grew to 21: the page is re-sliced, not re-inserted');
  assert.equal(c._transcriptModel.pages.get(0).length, 21);
  assert.deepEqual(S.plain(c._transcriptModel.painted), { epoch: 4, join: 63, top: 64, pinned: 0, revision: 0, breaks: [] }, 'the join is the bottom-most painted twin (T 21, painted row 63)');
  assert.equal(S.HistoryAppSeam.rejoin(c), false, 'proven: left alone');

  // The same store state twice: the clamp is gone, so an overlap whose region top moved lands (the join moves DOWN to top),
  // and the second attempt is deduped by (first resident row, top, raw pages).
  const q = pwithFetch.seamPane(t, { rows: unrelated(2, 'above').concat(rows.slice(20, 30)) });
  const d = q.c;
  d.sessionId = 'sess-rejoin-same';
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(d.sessionId));
  S.PaintedRows.noteFrame({ id: d.sessionId }, { epoch: 4, top: 60, pinned: 0, floor: 0 });
  S.landSeamPage(d, S.bodyOf(rows), { reason: 'entry' });
  let renders = 0;
  const render = d._renderTranscript;
  d._renderTranscript = () => { renders += 1; render(); };
  S.PaintedRows.noteFrame({ id: d.sessionId }, { epoch: 4, top: 61, pinned: 0, floor: 0, from: 60, rows: ['one row scrolled off'] });
  assert.equal(S.HistoryAppSeam.rejoin(d), true, 'the region top moved: the join moves DOWN to it (no clamp)');
  assert.equal(d._transcriptModel.painted.join, 61);
  assert.equal(S.HistoryAppSeam.rejoin(d), false, 'the same (first resident row, top) again: nothing to re-join');
  assert.equal(renders, 1, 'the state landed once');
});

test('prefetchContinuousPage: the newest 250 painted rows the store lacks are fetched with the page, one request at a time', async (t) => {
  const { c } = pwithFetch.prefetchController({ buffer: { type: 'alternate', baseY: 0, viewportY: 0 }, session: { agentType: 'codex', _tuiAppMouse: true, _tuiMouseEnc: 'SGR' } });
  c.sessionId = 'prefetch-painted-1';
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 600, pinned: 0, floor: 0, from: 590, rows: S.paintedText(590, 10) });
  t.after(() => S.PaintedRows.drop(c.sessionId));
  await pwithFetch.withFetchStub(async (requests) => {
    assert.equal(S.prefetchContinuousPage(c), true);
    assert.deepEqual(requests.map((r) => r.url), [
      '/api/session/prefetch-painted-1/painted-rows?epoch=4&from=350&count=240',
      '/api/session/preflight/history-window?cursor=null&rows=12&direction=older',
    ], 'the hole in the newest 250 rows, then the page');
    assert.equal(S.prefetchContinuousPage(c), false);
    assert.equal(requests.length, 2, 'one painted request in flight at a time, the page deduplicated');
    await c._continuousPrefetchPromise;
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(c._continuousPrefetchPaintedInFlight, false);
  });
  S.PaintedRows.drop(c.sessionId);
  const none = pwithFetch.prefetchController({ buffer: { type: 'alternate', baseY: 0, viewportY: 0 }, session: { agentType: 'codex', _tuiAppMouse: true, _tuiMouseEnc: 'SGR' } });
  none.c.sessionId = 'prefetch-painted-2';
  await pwithFetch.withFetchStub(async (requests) => {
    assert.equal(S.prefetchContinuousPage(none.c), true);
    assert.equal(requests.length, 1, 'no painted state: only the page');
  });
});

// ---- No climb on an overlap ----
test('a rejoin whose new join is LOWER than the held one moves the join DOWN (the deleted clamp would have kept it), and the row under the top edge keeps its position (anchoredScrollTop)', (t) => {
  const rows = S.numbered(60);
  const unrelated = (n, tag) => Array.from({ length: n }, (_, i) => `${tag || 'unrelated'} live row ${i} with enough characters`);
  const p = pwithFetch.seamPane(t, { rows: unrelated(24) });
  const c = p.c;
  const id = { id: c.sessionId };
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  // Entry: no painted rows, an unrelated screen -> the join is unproven and the region starts at `top` (200).
  S.PaintedRows.noteFrame(id, { epoch: 4, top: 200, pinned: 0, floor: 0 });
  S.landSeamPage(c, S.bodyOf(rows), { reason: 'entry' });
  assert.equal(c._continuousCut.kind, 'none');
  const held = c._transcriptModel.painted.join;
  assert.equal(held, 200, 'unproven: the region starts at `top`, nothing dropped');

  // The reader is scrolled into the band: a page-0 document row sits under the top edge (page 0 starts 25 rows down the estimate).
  const topRow = S.Pages.rangeOfPage(c._transcriptModel, 0).from + 5;
  c.scrollEl.scrollTop = topRow * c.rowHeight;
  // A refined proof arrives through rejoin (no request): the resident region [217, 257) starts with transcript rows 57..59, so the
  // bottom-most painted twin is T 57 (painted row 217) and the join moves DOWN from 200 to 217. The deleted clamp
  // (`Math.min(painted.join, held.join)`) would have kept the join at 200; the rejoin test `joined.painted.join === model.painted.join`
  // now sees them differ and lands.
  S.PaintedRows.noteFrame(id, { epoch: 4, top: 257, pinned: 0, floor: 0, from: 217, rows: rows.slice(57, 60).concat(unrelated(37)) });
  assert.equal(S.HistoryAppSeam.rejoin(c), true, 'the lower proof lands as a rejoin');
  assert.equal(c._transcriptModel.painted.join, 217, 'the join moved DOWN to the bottom-most painted twin');
  assert.ok(c._transcriptModel.painted.join > held, `the join moved DOWN (${held} -> ${c._transcriptModel.painted.join})`);
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.landing, 'rejoin');
  assert.equal(c._continuousCut.cut, 57, 'the twin is transcript row 57');
  // anchoredScrollTop: page 0 keeps its first rows where they were -> the same document row under the top edge.
  assert.equal(Math.round(c.scrollEl.scrollTop / c.rowHeight), topRow, `the row under the top edge is still document row ${topRow}`);
});

test('handleKeydown: typing returns to live -- the reader closes and the key reaches the live terminal (letter, Enter, Backspace, Tab); chords and function keys only close it', (t) => {
  const key = (k, extra) => Object.assign({ key: k, calls: { pd: 0, sp: 0 }, preventDefault() { this.calls.pd += 1; }, stopPropagation() { this.calls.sp += 1; } }, extra);
  const cases = [['a', undefined, 'a'], ['Enter', undefined, '\r'], ['Backspace', undefined, '\x7f'], ['Tab', undefined, '\t'], ['F5', undefined, ''], ['x', { ctrlKey: true }, ''], ['Tab', { shiftKey: true }, '']];
  for (const [k, extra, bytes] of cases) {
    const p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 30 } }, t); // 30 px above live
    const ev = key(k, extra);
    assert.equal(p.HS.handleKeydown(p.c, ev), true);
    assert.equal(p.c.active, false, `${k} closes the reader`);
    assert.equal(p.c.blockedKeystrokes, 0, 'not counted as blocked');
    assert.deepEqual(p.live.inputs, bytes ? [[bytes, true]] : [], `${k} delivers ${JSON.stringify(bytes)}`);
    assert.equal(ev.calls.pd + ev.calls.sp, 2, 'the browser does not also type it');
    assert.equal(p.c._crossings[0].exitBy, 'typed');
    assert.equal(p.c._crossings[0].distPx, 30, 'the beacon carries how far from live the reader was');
  }
  const p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 30 } }, t);
  assert.equal(p.HS.typedKeyData({ key: 'Meta' }), null);
  assert.equal(p.HS.typedKeyData({ key: 'Dead' }), null);
  assert.equal(p.HS.typedKeyData({ key: 'Process' }), null);
  assert.equal(p.HS.typedKeyData({ key: 'é' }), 'é');
});

test('exit beacon: exitBy is scroll for the at-rest exit, key for Escape, typed for a keystroke; distPx is measured before the exit', (t) => {
  let p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 120 } }, t);
  p.scroller.scrollTop = p.scroller.scrollTop + 500; // clamped to rest
  p.scroller.fire('scroll', {});
  assert.equal(p.c.active, false);
  assert.equal(p.c._crossings[0].exitBy, 'scroll');
  assert.equal(p.c._crossings[0].distPx, 0);
  p = pwithFetch.mountedPane({ pane: 400, rh: 20, mount: { deltaYPx: 120 } }, t);
  p.HS.handleKeydown(p.c, { key: 'End', preventDefault() {}, stopPropagation() {} });
  assert.equal(p.c._crossings[0].exitBy, 'key');
  assert.equal(p.c._crossings[0].distPx, 120);
});

test('older pages that land empty keep the chain going without any scroll event, until the server says reachedStart', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  const driver = pwithFetch.frameDriver(t, p);
  const asked = [];
  const answers = [
    S.sourceBody(0, 8000, 9000, { olderCursor: 'empty-1' }),
    S.sourceBody(0, 7000, 8000, { olderCursor: 'empty-2' }),
    S.sourceBody(0, 6000, 7000, { olderCursor: null, reachedStart: true }),
  ];
  await pwithFetch.withFetch((url) => { asked.push(url); return { status: 200, json: async () => answers[asked.length - 1] || S.sourceBody(0, 0, 1, { olderCursor: null, reachedStart: true }) }; }, async () => {
    const est = S.Pages.offsetOfPage(c._transcriptModel, 0);
    p.scroller.scrollTop = Math.max(0, (est - 40) * 18); // the viewport sits in the estimated region just above the oldest loaded page
    assert.equal(p.HS.scheduleFetchAhead(c), true);
    await driver.run(); // the only trigger is the first frame; no scroll event is ever raised
  });
  assert.deepEqual(asked, ['/h?cursor=oc-9000&dir=older', '/h?cursor=empty-1&dir=older', '/h?cursor=empty-2&dir=older'], 'all three pages are requested, each with the previous page\'s cursor');
  assert.equal(c._transcriptModel.reachedStart, true);
  assert.equal(c._transcriptDone, true);
  assert.equal(c._transcriptAborters.size, 0, 'nothing is in flight');
  assert.equal(c._hsFetchQueued, false, 'no frame is left queued');
  c.exit({ silent: true });
});

test('fetch-ahead makes progress when requestAnimationFrame never fires: the fallback timer runs the chain, and late frames are no-ops', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  const driver = pwithFetch.frameDriver(t, p); // frames are captured and deliberately NEVER run during the chain
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  const asked = [];
  const answers = [
    S.sourceBody(0, 8000, 9000, { olderCursor: 'empty-1' }),
    S.sourceBody(0, 7000, 8000, { olderCursor: 'empty-2' }),
    S.sourceBody(0, 6000, 7000, { olderCursor: null, reachedStart: true }),
  ];
  await pwithFetch.withFetch((url) => { asked.push(url); return { status: 200, json: async () => answers[asked.length - 1] || S.sourceBody(0, 0, 1, { olderCursor: null, reachedStart: true }) }; }, async () => {
    const est = S.Pages.offsetOfPage(c._transcriptModel, 0);
    p.scroller.scrollTop = Math.max(0, (est - 40) * 18);
    assert.equal(p.HS.scheduleFetchAhead(c), true);
    for (let i = 0; i < 6; i += 1) { t.mock.timers.tick(251); await pwithFetch.flush(); }
  });
  assert.deepEqual(asked, ['/h?cursor=oc-9000&dir=older', '/h?cursor=empty-1&dir=older', '/h?cursor=empty-2&dir=older'], 'all three pages are requested with no animation frame ever run');
  assert.equal(c._transcriptModel.reachedStart, true);
  assert.equal(c._transcriptDone, true);
  assert.equal(c._transcriptAborters.size, 0, 'nothing is in flight');
  assert.equal(c._hsFetchQueued, false, 'no frame is left queued');
  const before = asked.length;
  await pwithFetch.withFetch((url) => { asked.push(url); return { status: 200, json: async () => answers[2] }; }, async () => {
    await driver.run(); // the captured frames fire late: they must not request anything or throw
  });
  assert.equal(asked.length, before, 'late frames request nothing');
  c.exit({ silent: true });
});

test('the first fetch-ahead fallback win per entry emits history-render-fallback { waitedMs: 250, rows, scheduler: "fetch" } once; a later render fallback in the same entry adds nothing; the next entry reports again', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  pwithFetch.frameDriver(t, p); // rAF callbacks are captured and never run
  c.render = () => {}; // the render body only needs to run; painting is not under test
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  assert.equal(p.HS.scheduleFetchAhead(c), true);
  t.mock.timers.tick(250);
  assert.equal(pwithFetch.fallbackBeacons(c).length, 1, 'the fetch-ahead timer win is reported');
  const beacon = pwithFetch.fallbackBeacons(c)[0];
  assert.equal(beacon.event, 'history-render-fallback');
  assert.equal(beacon.details.scheduler, 'fetch');
  assert.equal(beacon.details.waitedMs, 250);
  assert.ok(Number.isInteger(beacon.details.rows));
  assert.equal(p.HS.scheduleRender(c), true);
  t.mock.timers.tick(250);
  assert.equal(pwithFetch.fallbackBeacons(c).length, 1, 'the latch is shared: a later render fallback in the same entry adds nothing');
  p.HS.cancelRender(c); // the entry-exit reset
  assert.equal(p.HS.scheduleFetchAhead(c), true);
  t.mock.timers.tick(250);
  assert.equal(pwithFetch.fallbackBeacons(c).length, 2, 'the next entry reports again');
  c.exit({ silent: true });
});

test('the render fallback reports scheduler: "render"', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  pwithFetch.frameDriver(t, p);
  c.render = () => {};
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  assert.equal(p.HS.scheduleRender(c), true);
  t.mock.timers.tick(250);
  const beacons = pwithFetch.fallbackBeacons(c);
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].details.scheduler, 'render');
  assert.equal(beacons[0].details.waitedMs, 250);
  c.exit({ silent: true });
});

test('the fetch-ahead fallback timer is armed once per request and never re-arms itself', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  pwithFetch.frameDriver(t, p);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pwithFetch.paneRestorer(t, () => t.mock.timers.reset());
  c._transcriptDone = true; // nothing left to fetch: the request ends after its one run
  const armed = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = function (fn, ms, ...rest) { armed.push(ms); return realSetTimeout.call(this, fn, ms, ...rest); };
  pwithFetch.paneRestorer(t, () => { globalThis.setTimeout = realSetTimeout; });
  assert.equal(p.HS.scheduleFetchAhead(c), true);
  t.mock.timers.tick(250);
  t.mock.timers.tick(10000);
  globalThis.setTimeout = realSetTimeout;
  // Chain count reason: Chrome's intensive throttling (one wake per minute) applies to timers that re-arm themselves
  // (chain count >= 5). A request-scoped timer that fires once and is never re-armed keeps the chain count at 0 between events.
  assert.equal(armed.filter((ms) => ms === 250).length, 1, 'exactly one 250 ms fetch timer was armed for the request');
  assert.equal(c._hsFetchTimer, null, 'no fetch timer is pending after the first fire');
  assert.equal(c._hsFetchQueued, false);
  c.exit({ silent: true });
});

test('fetch-ahead pages older history for the overlay reader, which has no scroller band (c._hs is null): the frame still runs', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  const driver = pwithFetch.frameDriver(t, p);
  c._hs = null; // enterAboveApp's overlay reader: active, scrollEl + transcript model, never mountScroller
  const asked = [];
  await pwithFetch.withFetch((url) => { asked.push(url); return { status: 200, json: async () => S.sourceBody(0, 8000, 9000, { olderCursor: null, reachedStart: true }) }; }, async () => {
    const est = S.Pages.offsetOfPage(c._transcriptModel, 0);
    p.scroller.scrollTop = Math.max(0, (est - 40) * 18);
    assert.equal(p.HS.scheduleFetchAhead(c), true);
    await driver.run();
  });
  assert.deepEqual(asked, ['/h?cursor=oc-9000&dir=older'], 'the older page was requested without a band');
  c.exit({ silent: true });
});

test('a stuck page (the server hands back the cursor it was asked with) is requested once across 10 driven frames, whatever asks for a frame', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  const driver = pwithFetch.frameDriver(t, p);
  const asked = [];
  await pwithFetch.withFetch((url) => { asked.push(url); return { status: 200, json: async () => S.sourceBody(0, 8000, 9000, { olderCursor: 'oc-9000' }) }; }, async () => {
    const est = S.Pages.offsetOfPage(c._transcriptModel, 0);
    p.scroller.scrollTop = Math.max(0, (est - 40) * 18);
    for (let i = 0; i < 10; i += 1) { p.HS.scheduleFetchAhead(c); await driver.run(); } // a scroll event before every frame: the stronger case
  });
  assert.equal(asked.length, 1, 'the stuck page is asked for once');
  assert.equal(c._transcriptDone, true, 'a page that makes no progress is the end');
  assert.equal(c._transcriptAborters.size, 0);
  c.exit({ silent: true });
});

// The largest known page index (the OLDEST page) or null while nothing is known; the test-local twin of
// Pages.oldestKnownIndex, so a failure reads as the assertion it is, never as a TypeError.
S.oldestIndexOf = (model) => {
  let oldest = null;
  for (const index of model.rowCounts.keys()) if (oldest === null || index > oldest) oldest = index;
  return oldest;
};

// Dead zone: `pagesForRows` names only VIRTUAL indices above `oldest + 1` -- the chain can serve none of
// them (`planPageChain` needs `oldest + 1`'s own cursor), the loop starts nothing, and no scroll event follows
// (the anchor keeps the viewport's distance to the live terminal invariant), so the reader shows skeleton rows
// forever. The scheduler has to walk the chain one page toward the window itself.
test('a window more than one virtual page above the oldest known page walks the chain one page per frame, with no scroll event', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  const driver = pwithFetch.frameDriver(t, p);
  const model = c._transcriptModel;
  const asked = [];
  const answers = [
    S.sourceBody(0, 8000, 9000, { olderCursor: 'empty-1' }),
    S.sourceBody(0, 7000, 8000, { olderCursor: 'empty-2' }),
    S.sourceBody(0, 6000, 7000, { olderCursor: 'empty-3' }),
    S.sourceBody(0, 5000, 6000, { olderCursor: null, reachedStart: true }),
  ];
  const est = S.Pages.offsetOfPage(model, 0);
  p.scroller.scrollTop = Math.max(0, (est - 250) * 18); // two and a half virtual pages of estimate above the oldest known page
  const win = p.HS.neededRowWindow(c);
  assert.equal(S.Pages.pagesForRows(model, win.topRow, win.bottomRow).includes(S.oldestIndexOf(model) + 1), false,
    'precondition: the needed window names no servable index');
  await pwithFetch.withFetch((url) => { asked.push(url); return { status: 200, json: async () => answers[asked.length - 1] || S.sourceBody(0, 8000, 9000, { olderCursor: null, reachedStart: true, newerCursor: null }) }; }, async () => {
    assert.equal(p.HS.scheduleFetchAhead(c), true);
    await driver.run(); // the only trigger is the first frame; no scroll event is ever raised
  });
  // Every OLDER request is one page of the chain, in order, each carrying the previous page's cursor. (The last
  // page collapses the estimate, so the viewport lands on page 0's rows; page 0 was evicted while the window sat
  // above it and is refetched through page 1's newerCursor -- a dir=newer request, and an existing behaviour.)
  assert.deepEqual(asked.filter((url) => url.endsWith('dir=older')), [
    '/h?cursor=oc-9000&dir=older',
    '/h?cursor=empty-1&dir=older',
    '/h?cursor=empty-2&dir=older',
    '/h?cursor=empty-3&dir=older',
  ], 'every older page is requested once, in order, each with the previous page\'s cursor');
  assert.equal(typeof S.Pages.oldestKnownIndex, 'function', 'the page model exports the one answer to "the oldest known page"');
  assert.equal(c._transcriptModel.reachedStart, true);
  assert.equal(c._transcriptDone, true);
  assert.equal(c._transcriptAborters.size, 0, 'nothing is in flight');
  assert.equal(c._hsFetchQueued, false, 'no frame is left queued');
  c.exit({ silent: true });
});

// Stuck page: an empty older page whose response hands back the request's own cursor can never make
// progress, so the chain ends -- and the estimate above it has to go with it, or the reader keeps a
// full screen of skeleton rows it will never fill.
test('a stuck older page collapses the estimate, ends paging and clears the skeleton', async (t) => {
  const p = pwithFetch.pagedPane(undefined, t);
  const c = p.c;
  const driver = pwithFetch.frameDriver(t, p);
  const model = c._transcriptModel;
  const est = S.Pages.offsetOfPage(model, 0);
  p.scroller.scrollTop = Math.max(0, (est - 40) * 18); // the viewport sits in the unloaded region just above page 0
  const bandBefore = S.Pages.totalRows(model);
  assert.ok(bandBefore > 100, 'precondition: the estimate is a full band above the known rows');
  assert.equal(p.HS.syncSkeleton(c), true, 'precondition: that band is skeleton rows');
  await pwithFetch.withFetch(() => ({ status: 200, json: async () => S.sourceBody(0, 8000, 9000, { olderCursor: 'oc-9000' }) }), async () => {
    assert.equal(p.HS.scheduleFetchAhead(c), true);
    await driver.run();
    await driver.run(); // the stuck landing re-arms once: it must ask for nothing more
  });
  assert.equal(c._transcriptModel.reachedStart, true, 'the server cannot go older than the page it just repeated');
  assert.equal(c._transcriptDone, true);
  assert.equal(S.Pages.totalRows(c._transcriptModel), 100, 'the estimate is gone: only page 0\'s 100 known rows remain');
  assert.equal(p.HS.syncSkeleton(c), false, 'the collapsed window covers the viewport: no skeleton row is shown');
  assert.equal(c._transcriptAborters.size, 0, 'nothing is in flight');
  assert.equal(c._hsFetchQueued, false, 'no frame is left queued');
  c.exit({ silent: true });
});

// fuzz: every seeded reader state ends served or knowingly ended -- never parked in the dead zone (the
// window above the oldest known page, its own next page servable, nothing in flight and no frame queued).
test('200 seeded reader states never end parked above a servable page with nothing in flight', async (t) => {
  let seed = 20261024;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  for (let run = 0; run < 200; run += 1) {
    const p = pwithFetch.pagedPane(undefined, t);
    const c = p.c;
    const driver = pwithFetch.frameDriver(t, p);
    const model = c._transcriptModel;
    let end = 9000;
    for (let index = 1; index <= 15; index += 1) { // pages 1..15 known, row counts drawn from {0, 1..60}
      const count = rnd() < 0.25 ? 0 : 1 + Math.floor(rnd() * 60);
      const start = Math.max(0, end - 400);
      S.Pages.insertPage(model, index, S.sourceBody(count, start, end, { olderCursor: 'oc-' + index }));
      end = start;
    }
    c._renderTranscript();
    const stop = 1 + Math.floor(rnd() * 30); // reachedStart after 1..30 answered pages
    let requested = 0;
    p.scroller.scrollTop = Math.floor(rnd() * ((parseFloat(c.spacerEl.style.height) || 0) + 1));
    await pwithFetch.withFetch(() => {
      requested += 1;
      const reached = requested >= stop;
      const start = Math.max(0, end - requested * 400);
      return { status: 200, json: async () => S.sourceBody(reached ? 0 : Math.floor(rnd() * 51), start, start + 400, reached ? { olderCursor: null, reachedStart: true } : { olderCursor: 'f-' + requested }) };
    }, async () => {
      p.HS.scheduleFetchAhead(c);
      let framesRun = 0;
      while (driver.frames.length && framesRun < 400) framesRun += await driver.run(); // bounded: at most 400 frames
    });
    const oldest = S.oldestIndexOf(model);
    const range = oldest === null ? null : S.Pages.rangeOfPage(model, oldest);
    const win = p.HS.neededRowWindow(c);
    const parked = !!range && win.topRow < range.from && !!S.HistoryAppSeam.planPageFetch(c, oldest + 1)
      && c._transcriptAborters.size === 0 && !c._hsFetchQueued;
    assert.equal(parked, false, `run ${run}: parked above a servable page with nothing in flight`);
    assert.ok(c._transcriptModel.reachedStart || c._transcriptDone || win.bottomRow >= (range ? range.from : 0),
      `run ${run}: the run ended with the window neither covered nor knowingly ended`);
    c.exit({ silent: true });
  }
});

test('a seam page cut to nothing (the live screen holds the whole page) still asks for the next older page on landing', async (t) => {
  const rows = S.numbered(30);
  const pinned = Array.from({ length: 2 }, (_, i) => `pinned live row ${i} with enough characters`);
  const screen = { rows: pinned.concat(rows) };
  const p = pwithFetch.seamPane(t, screen);
  const c = p.c;
  const driver = pwithFetch.frameDriver(t, p);
  const asked = [];
  pwithFetch.paneRestorer(t, () => S.PaintedRows.drop(c.sessionId));
  S.PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 60, pinned: 2, floor: 0 });
  await pwithFetch.withFetch((url) => { asked.push(url); return { status: 200, json: async () => S.sourceBody(0, 8000, 9000, { olderCursor: null, reachedStart: true }) }; }, async () => {
    S.landSeamPage(c, Object.assign(S.bodyOf(rows), { olderCursor: 'older-1' }), { reason: 'entry' });
    assert.equal(c._transcriptModel.rowCounts.get(0), 0, 'the whole page lies at or below the join');
    assert.equal(c._transcriptDone, false);
    assert.equal(driver.frames.length, 1, 'the landing scheduled a fetch-ahead frame');
    await driver.run();
  });
  assert.deepEqual(asked, ['/h?cursor=older-1&dir=older'], 'page 1 is requested with page 0\'s olderCursor');
  c.exit({ silent: true });
});

test('pagedPane: child test completion exits the reader and cancels its real seam-behind retry', async (t) => {
  const originalFetch = global.fetch;
  const requests = [];
  let p;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  global.fetch = async (url) => {
    requests.push(url);
    return { status: 200, json: async () => S.sourceBody(40, 50000, 51000) };
  };
  try {
    await t.test('the child owns an active pane with an armed seam retry', async (child) => {
      p = pwithFetch.pagedPane(undefined, child);
      const c = p.c;
      S.HistoryAppSeam.applyTranscriptWindowBody(c, S.sourceBody(60, 8400, 9000), 200, { index: 1, direction: 'older' });
      c._transcriptModel.pages.delete(0);
      const r1 = S.Pages.rangeOfPage(c._transcriptModel, 1);
      p.scroller.scrollTop = (r1.from + 10) * 18 + 5;
      S.HistoryAppSeam.applyTranscriptWindowBody(c, S.sourceBody(100, 9000, 10000, { newerCursor: null }), 200, { index: 0, direction: 'newer' });
      const stale = S.HistoryAppSeam.applyTranscriptWindowBody(c, Object.assign(S.sourceBody(40, 50000, 51000), { cursorStale: true }), 200, { index: 3, direction: 'older' });
      assert.equal(stale.rebased, true);
      assert.equal(c.active, true);
      assert.equal(p.HS.isMounted(c), true);
      assert.equal(c._continuousCut.kind, 'none');
      assert.equal(c._seamRaw.olderCursor, 'oc-50000');
      assert.ok(c._seamRetryTimer, 'the actual landing armed its behind-retry timer');
      assert.equal(requests.length, 0, 'the timer has not fired inside the child');
    });
    assert.equal(p.c.active, false, 'the completed child must leave its pagedPane inactive');
    assert.equal(p.HS.isMounted(p.c), false, 'the completed child must unmount its pagedPane');
    assert.equal(p.c._seamRetryTimer, null, 'the completed child must cancel the seam retry');
    t.mock.timers.tick(1000);
    await pwithFetch.flush();
    assert.deepEqual(requests, [], 'the old pane must not issue a page-zero request after its child ends');
  } finally {
    try {
      if (p) {
        for (const aborter of p.c._aborters) aborter.abort();
        p.c.exit({ silent: true });
      }
      await pwithFetch.flush();
    } finally {
      t.mock.timers.reset();
      global.fetch = originalFetch;
    }
  }
});

test('mountedPane: a directly owned fixture is inactive and unmounted when its child test completes', async (t) => {
  let p;
  let retainedPanes;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await t.test('the child owns a directly mounted pane', (child) => {
      p = pwithFetch.mountedPane(undefined, child);
      retainedPanes = S.paneOwners.get(child).panes;
      assert.equal(retainedPanes.length, 1, 'the strong witness retains the actual owner list');
      assert.equal(p.c.active, true);
      assert.equal(p.HS.isMounted(p.c), true);
    });
    assert.equal(p.c.active, false, 'the completed child must leave its mountedPane inactive');
    assert.equal(p.HS.isMounted(p.c), false, 'the completed child must unmount its mountedPane');
    assert.equal(retainedPanes.length, 0, 'the completed child must release controller references from its retained owner list');
    t.mock.timers.tick(1000);
    await pwithFetch.flush();
  } finally {
    try {
      if (p) p.c.exit({ silent: true });
      await pwithFetch.flush();
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('pagedPane: child completion aborts and drains a held real page fetch before later tests can replace fetch', async (t) => {
  const originalFetch = global.fetch;
  const requests = [];
  let p;
  let pending;
  let settled = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  global.fetch = (url, options) => new Promise((resolve, reject) => {
    requests.push({ url, signal: options.signal });
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('fixture request aborted'), { name: 'AbortError' })), { once: true });
    void resolve;
  });
  try {
    await t.test('the child owns a page request that has not settled', (child) => {
      p = pwithFetch.pagedPane(undefined, child);
      pending = S.HistoryPageFetch.fetchTranscriptPage(p.c, 1, 'oc-9000', 'older').then((outcome) => {
        settled = true;
        return outcome;
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, '/h?cursor=oc-9000&dir=older');
      assert.equal(requests[0].signal.aborted, false);
      assert.equal(p.c._transcriptAborters.size, 1);
      assert.equal(p.c._aborters.size, 1);
      assert.equal(settled, false, 'the actual page-fetch promise is held inside the child');
    });
    assert.equal(requests[0].signal.aborted, true, 'the completed child must abort its held page fetch');
    assert.equal(settled, true, 'the completed child must await settlement of its held page fetch');
    assert.deepEqual(await pending, { ok: true, rows: 0 });
    assert.deepEqual(S.pageFetchOutcomes(p.c), ['1:1:aborted']);
    assert.equal(p.c.active, false);
    assert.equal(p.HS.isMounted(p.c), false);
    assert.equal(p.c._transcriptAborters.size, 0);
    assert.equal(p.c._aborters.size, 0);
    assert.equal(p.c._pageRetry ? p.c._pageRetry.size : 0, 0);
    t.mock.timers.tick(15000);
    await pwithFetch.flush();
    assert.equal(requests.length, 1, 'no old request retries after its child ends');
  } finally {
    try {
      if (p) {
        p.c.exit({ silent: true });
        for (const index of p.c._transcriptAborters.keys()) S.HistoryPageFetch.abortTranscriptPage(p.c, index);
        for (const aborter of p.c._aborters) aborter.abort();
      }
      if (pending) await pending;
      await pwithFetch.flush();
    } finally {
      t.mock.timers.reset();
      global.fetch = originalFetch;
    }
  }
});
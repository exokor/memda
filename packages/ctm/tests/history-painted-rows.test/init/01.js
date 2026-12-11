'use strict';
const S = require('../state');
const psession = require('../parts/01-session');
const test = require('node:test');
const assert = require('node:assert/strict');



// The client's painted-row store (public/js/history-painted-rows.js)
// and the page model's painted region (public/js/history-transcript-pages.js). Pure: no DOM, no server, no child process.



S.Store = require('../../../public/js/history-painted-rows');
S.Pages = require('../../../public/js/history-transcript-pages');

S.seq = 0;
S.rowsText = (from, count) => Array.from({ length: count }, (_, i) => 'row ' + (from + i));
S.frame = (top, from, extra) => Object.assign({ epoch: 1, top, pinned: 0, floor: 0, revision: 0, breaks: [] }, from === undefined ? {} : { from, rows: S.rowsText(from, top - from) }, extra || {});

test('noteFrame: state, and the rows a delta carries at [from, top)', (t) => {
  const s = psession.session(t);
  assert.equal(S.Store.stateOf(s.id), null, 'nothing known yet');
  S.Store.noteFrame(s, S.frame(10));
  assert.deepEqual(S.Store.stateOf(s.id), { epoch: 1, top: 10, pinned: 0, floor: 0, revision: 0, breaks: [], below: 0, samples: null, held: null }); // A frame without `below` (an older host) is 0, and one without `samples`/`hold` reads null/null
  assert.deepEqual(S.Store.rowsOf(s.id, 5, 10), [undefined, undefined, undefined, undefined, undefined], 'a keyframe carries state only');
  S.Store.noteFrame(s, S.frame(14, 10));
  assert.deepEqual(S.Store.rowsOf(s.id, 9, 15), [undefined, 'row 10', 'row 11', 'row 12', 'row 13', undefined]);
  assert.equal(S.Store.stateOf(s.id).top, 14);
});

// The store carries the recorder's measured `below` on to the wire's consumers,
// as a non-negative safe integer: a frame with `below: 40` reports 40, and anything else (an older host that sends no `below` at all,
// a zero, a negative, a non-integer) reports 0 -- never `undefined`, never a value the join could read as an allowance.
test('stateOf().below mirrors the frame and defaults to 0 for an older host, a zero and a junk value', (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(60, undefined, { below: 40 }));
  assert.equal(S.Store.stateOf(s.id).below, 40, 'the recorder\'s own count travels unchanged');
  S.Store.noteFrame(s, S.frame(60, undefined, { below: 0 }));
  assert.equal(S.Store.stateOf(s.id).below, 0, 'an app at rest: 0');
  S.Store.noteFrame(s, S.frame(60, undefined, { below: -3 }));
  assert.equal(S.Store.stateOf(s.id).below, 0, 'a negative is no allowance');
  S.Store.noteFrame(s, S.frame(60, undefined, { below: 2.5 }));
  assert.equal(S.Store.stateOf(s.id).below, 0, 'not a safe integer: 0');
  S.Store.noteFrame(s, S.frame(60)); // an older host: no `below` on the frame at all
  assert.equal(S.Store.stateOf(s.id).below, 0, 'an older host sends no `below`, and that is today\'s rule');
  assert.deepEqual(S.Store.stateOf(s.id), { epoch: 1, top: 60, pinned: 0, floor: 0, revision: 0, breaks: [], below: 0, samples: null, held: null }, 'the keys are always there, so a reader never sees `undefined`');
});

// The recorder's sample count and the samples it is holding travel on the frame's
// `painted` field next to `revision`, so a spec waits on them instead of sleeping a window: `samples` is the recorder's monotone
// observe count (it moves on EVERY sample), and the frame's `hold` descriptor is published here as `held`. A frame from an older
// host (and today's /painted-rows route) carries neither: both read null, never `undefined`.
test('stateOf().samples and .held carry the recorder\'s count and its held shift, null for a host that sends neither', (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(60, undefined, { samples: 7, hold: { kind: 'ambiguous', rows: 2, top: 60 } }));
  assert.equal(S.Store.stateOf(s.id).samples, 7, 'the recorder\'s count travels unchanged');
  assert.deepEqual(S.Store.stateOf(s.id).held, { kind: 'ambiguous', rows: 2, top: 60 }, 'and the shift it is holding, with its kind, count and index');
  S.Store.noteFrame(s, S.frame(60, undefined, { samples: 8, hold: null })); // the recorder holds nothing now
  assert.equal(S.Store.stateOf(s.id).samples, 8, 'the count is still published while nothing is held');
  assert.equal(S.Store.stateOf(s.id).held, null, 'nothing is held: null, not a stale descriptor');
  S.Store.noteFrame(s, S.frame(60)); // an older host, or the /painted-rows route: no counter, no descriptor
  assert.equal(S.Store.stateOf(s.id).samples, null, 'no counter on the frame: null, never `undefined`');
  assert.equal(S.Store.stateOf(s.id).held, null);
  S.Store.noteFrame(s, S.frame(60, undefined, { samples: -1, hold: 'ambiguous' }));
  assert.equal(S.Store.stateOf(s.id).samples, null, 'a negative count is no count');
  assert.equal(S.Store.stateOf(s.id).held, null, 'a hold that is not a descriptor is no hold');
  S.Store.noteFrame(s, S.frame(60, undefined, { samples: 1.5, hold: { kind: 7, rows: -2, top: 'x' } }));
  assert.equal(S.Store.stateOf(s.id).samples, null, 'not a safe integer: null');
  assert.deepEqual(S.Store.stateOf(s.id).held, { kind: null, rows: 0, top: null }, 'a descriptor with junk fields is normalized, never dropped');
});

test('noteFrame(null): the state is gone, the rows are kept until another epoch shows up', (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(4, 0));
  S.Store.noteFrame(s, null);
  assert.equal(S.Store.stateOf(s.id), null);
  assert.deepEqual(S.Store.rowsOf(s.id, 0, 4), S.rowsText(0, 4), 'kept');
  S.Store.noteFrame(s, S.frame(6, 4));
  assert.deepEqual(S.Store.rowsOf(s.id, 0, 6), S.rowsText(0, 6), 'the same epoch again: still there, and extended');
  S.Store.noteFrame(s, null);
  S.Store.noteFrame(s, { epoch: 2, top: 3, pinned: 0, floor: 0, revision: 0, breaks: [] });
  assert.deepEqual(S.Store.rowsOf(s.id, 0, 6), Array(6).fill(undefined), 'another epoch: cleared');
  assert.doesNotThrow(() => S.Store.noteFrame({}, null), 'a session without an id is ignored');
});

test('noteFrame: an epoch change clears the rows; top moving back keeps them', (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(20, 10));
  S.Store.noteFrame(s, S.frame(12));
  assert.equal(S.Store.stateOf(s.id).top, 12, 'top moved back');
  assert.deepEqual(S.Store.rowsOf(s.id, 10, 20).filter((r) => r !== undefined).length, 10, 'rows kept');
  S.Store.noteFrame(s, S.frame(30, undefined, { epoch: 9 }));
  assert.deepEqual(S.Store.rowsOf(s.id, 10, 20), Array(10).fill(undefined));
  assert.equal(S.Store.stateOf(s.id).epoch, 9);
});

test('noteFrame: at most MAX_ROWS rows are kept (the oldest go), and nothing below the floor', (t) => {
  const s = psession.session(t);
  assert.equal(S.Store.MAX_ROWS, 2000);
  S.Store.noteFrame(s, S.frame(2500, 0));
  assert.equal(S.Store.rowsOf(s.id, 0, 2500).filter((r) => r !== undefined).length, 2000);
  assert.equal(S.Store.rowsOf(s.id, 499, 500)[0], undefined);
  assert.equal(S.Store.rowsOf(s.id, 500, 501)[0], 'row 500');
  assert.equal(S.Store.rowsOf(s.id, 2499, 2500)[0], 'row 2499');
  S.Store.noteFrame(s, S.frame(2500, undefined, { floor: 2400 }));
  assert.equal(S.Store.rowsOf(s.id, 2399, 2400)[0], undefined, 'below the floor');
  assert.equal(S.Store.rowsOf(s.id, 2400, 2401)[0], 'row 2400');
  assert.equal(S.Store.contiguousFrom(s.id), 2400);
});

test('contiguousFrom and holes: what is resident below top, and what is missing inside a range', (t) => {
  const s = psession.session(t);
  assert.equal(S.Store.contiguousFrom(s.id), 0, 'no state');
  assert.deepEqual(S.Store.holes(s.id, 0, 10), []);
  S.Store.noteFrame(s, S.frame(100, 90));
  assert.equal(S.Store.contiguousFrom(s.id), 90);
  S.Store.noteFrame(s, S.frame(110, 104)); // rows 100..103 are missing
  assert.equal(S.Store.contiguousFrom(s.id), 104);
  assert.deepEqual(S.Store.holes(s.id, 80, 120), [{ from: 80, count: 10 }, { from: 100, count: 4 }], 'inside [floor, top) only: 110..119 is not painted yet');
  S.Store.noteFrame(s, S.frame(110, undefined, { floor: 85 }));
  assert.deepEqual(S.Store.holes(s.id, 80, 120), [{ from: 85, count: 5 }, { from: 100, count: 4 }], 'rows below the floor are not holes');
  assert.deepEqual(S.Store.holes(s.id, 90, 100), []);
  S.Store.noteFrame(s, S.frame(110, 100));
  assert.equal(S.Store.contiguousFrom(s.id), 90);
});

test('drop: the session leaves the store', (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(5, 0));
  S.Store.drop(s.id);
  assert.equal(S.Store.stateOf(s.id), null);
  assert.deepEqual(S.Store.rowsOf(s.id, 0, 2), [undefined, undefined]);
});
S.answer = (body) => Promise.resolve({ status: 200, json: async () => body });

test('fetch: asks the route for the current epoch, stores the rows, resolves { ok, epoch, from, count }', async (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(300, undefined, { epoch: 7 }));
  const c = psession.controllerOf(s);
  await psession.withFetch((url) => S.answer({ ok: true, epoch: 7, top: 300, pinned: 0, floor: 0, revision: 0, revisedFrom: null, breaks: [], from: 100, rows: S.rowsText(100, 50) }), async (calls) => {
    const result = await S.Store.fetch(c, 100, 50);
    assert.deepEqual(result, { ok: true, epoch: 7, from: 100, count: 50 });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.startsWith('/api/session/' + s.id + '/painted-rows?epoch=7&from=100&count=50'), calls[0].url);
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.ok(calls[0].init.signal, 'abortable');
  });
  assert.deepEqual(S.Store.rowsOf(s.id, 99, 102), [undefined, 'row 100', 'row 101']);
  assert.equal(c._paintedInFlight.size, 0, 'nothing in flight afterwards');
  assert.equal(c._aborters.size, 0);
});

test('fetch: an answer for another epoch stores nothing; a refusal stores nothing; no state asks nothing', async (t) => {
  const s = psession.session(t);
  const c = psession.controllerOf(s);
  await psession.withFetch(() => S.answer({}), async (calls) => {
    assert.equal((await S.Store.fetch(c, 0, 10)).ok, false);
    assert.equal(calls.length, 0, 'no state: no request');
  });
  S.Store.noteFrame(s, S.frame(300, undefined, { epoch: 7 }));
  await psession.withFetch(() => S.answer({ ok: true, epoch: 8, top: 5, pinned: 0, floor: 0, revision: 0, from: 100, rows: [] }), async () => {
    assert.equal((await S.Store.fetch(c, 100, 50)).ok, false);
  });
  await psession.withFetch(() => S.answer({ ok: true, epoch: 8, top: 5, pinned: 0, floor: 0, revision: 0, from: 100, rows: S.rowsText(100, 3) }), async () => {
    assert.equal((await S.Store.fetch(c, 100, 50)).ok, false, 'the epoch moved on: the rows belong to another one');
  });
  await psession.withFetch(() => S.answer({ ok: false, reason: 'host-unavailable' }), async () => {
    assert.equal((await S.Store.fetch(c, 100, 50)).ok, false);
  });
  await psession.withFetch(() => Promise.reject(new Error('offline')), async () => {
    const result = await S.Store.fetch(c, 100, 50);
    assert.equal(result.ok, false);
    assert.equal(result.error.message, 'offline');
  });
  assert.deepEqual(S.Store.rowsOf(s.id, 100, 103), [undefined, undefined, undefined]);
});

test('fetch: in-flight requests are tracked per controller and abort() cancels them', async (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(300, undefined, { epoch: 7 }));
  const c = psession.controllerOf(s);
  await psession.withFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }), async (calls) => {
    const pending = [S.Store.fetch(c, 0, 10), S.Store.fetch(c, 10, 10)];
    assert.equal(c._paintedInFlight.size, 2);
    assert.equal(c._aborters.size, 2, 'the controller\'s own exit cancels them too');
    assert.equal(S.Store.abort(c), 2);
    const results = await Promise.all(pending);
    assert.deepEqual(results.map((r) => [r.ok, r.aborted]), [[false, true], [false, true]]);
    assert.equal(c._paintedInFlight.size, 0);
    assert.equal(calls.length, 2);
  });
});

// ---- the page model ----
test('model: painted is null by default; paintedCount is max(0, top - join)', () => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  assert.equal(model.painted, null);
  assert.equal(S.Pages.paintedCount(model), 0);
  model.painted = { epoch: 1, join: 10, top: 25, pinned: 2, revision: 0, breaks: [] };
  assert.equal(S.Pages.paintedCount(model), 15);
  model.painted.top = 4;
  assert.equal(S.Pages.paintedCount(model), 0, 'the app moved its content down past the join');
});

test('model: totalRows with a separator counts the divider and the painted rows; without one it is unchanged', () => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.rowsText(0, 10), olderCursor: null, reachedStart: true });
  const plain = S.Pages.totalRows(model);
  assert.equal(plain, 10);
  assert.equal(S.Pages.totalRows(model, { separator: true }), 11);
  model.painted = { epoch: 1, join: 100, top: 108, pinned: 0, revision: 0, breaks: [] };
  assert.equal(S.Pages.totalRows(model), 10, 'without a separator: unchanged');
  assert.equal(S.Pages.totalRows(model, { separator: true }), 19, 'the band: transcript + divider + 8 painted rows');
});

test('model: dividerRow is est + known; paintedRange starts right below it (inclusive to, like rangeOfPage)', () => {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: 5 });
  S.Pages.insertPage(model, 0, { rows: S.rowsText(0, 10), olderCursor: null, reachedStart: true });
  assert.equal(S.Pages.dividerRow(model), 10);
  assert.deepEqual(S.Pages.paintedRange(model), { from: 11, to: 10, count: 0 });
  model.painted = { epoch: 1, join: 100, top: 108, pinned: 0, revision: 0, breaks: [] };
  assert.deepEqual(S.Pages.paintedRange(model), { from: 11, to: 18, count: 8 });
  S.Pages.insertPage(model, 1, { rows: S.rowsText(0, 5), olderCursor: null, reachedStart: true });
  assert.equal(S.Pages.dividerRow(model), 15, 'an older page moves the divider down');
  assert.deepEqual(S.Pages.paintedRange(model), { from: 16, to: 23, count: 8 });
});

// ---------------------------------------------------------------------------------------------------------------------------
// findJoin -- the join by proof. Pure.
// ---------------------------------------------------------------------------------------------------------------------------
{ const __split_t = S.Store; S.findJoin = __split_t.findJoin; S.stripForCompare = __split_t.stripForCompare; S.runKeys = __split_t.runKeys; S.RUN_ROWS = __split_t.RUN_ROWS; S.RUN_NONBLANK = __split_t.RUN_NONBLANK; S.RUN_MIN_CHARS = __split_t.RUN_MIN_CHARS; }
// The word cut the live-screen branch is decided by. Required directly (the store's own
// export list is a compatibility surface of its own).
{ const __split_t = require('../../../public/js/row-join'); S.cutWordsOf = __split_t.cutWordsOf; S.wordCut = __split_t.wordCut; S.isLiveChrome = __split_t.isLiveChrome; } // Rebuilds LW exactly as findJoin does, chrome rule included
S.distinct = (n, tag) => Array.from({ length: n }, (_, i) => `${tag || 'row'} ${String(i).padStart(4, '0')} of a transcript, long enough`);

test('findJoin: a twin is a run of 3 rows, 2 non-blank, 24 visible characters; the constants are exported', () => {
  assert.deepEqual([S.RUN_ROWS, S.RUN_NONBLANK, S.RUN_MIN_CHARS], [3, 2, 24]);
  const t = S.distinct(10);
  assert.equal(S.findJoin({ transcriptRows: t, painted: { from: 0, rows: [] }, liveRows: t.slice(5) }).kind, 'proven');
  // Two rows is not a run; three short rows do not reach 24 characters; one non-blank row is not enough.
  // No twin here, and the tail word cut refuses at its own loss guard (T rows
  // 6..9 are rows the two live rows do not draw), so the landing is `none` with that refusal's own name -- `loss`.
  assert.equal(S.findJoin({ transcriptRows: t, painted: { from: 0, rows: [] }, liveRows: t.slice(5, 7) }).reason, 'loss');
  const short = ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee'];
  // (was: none/no-twin): 15 characters is under RUN_MIN_CHARS, so no EXACT twin exists -- but the live rows ARE this
  // transcript's tail, and the tail cut proves the join BY WORDS at row 0. Same for the blank-heavy fixture below
  // (was: none/no-twin): one non-blank row a run is no twin, and the words still join the transcript's tail.
  assert.deepEqual(S.findJoin({ transcriptRows: short, painted: { from: 0, rows: [] }, liveRows: short }), { kind: 'proven', by: 'words', cut: 0, index: 0, run: 5, verified: true, hidden: 5, below: 0 }, '15 characters: no twin, the words meet');
  const sparse = ['', t[1], '', '', t[2], '', ''];
  assert.deepEqual(S.findJoin({ transcriptRows: sparse, painted: { from: 0, rows: [] }, liveRows: sparse }), { kind: 'proven', by: 'words', cut: 1, index: 0, run: 5, verified: true, hidden: 6, below: 0 }, 'runs of (blank, text, blank) carry one non-blank row: no twin, the words meet at row 1');
});

test('findJoin: rows are compared after SGR, U+00A0 and trailing blanks are stripped -- and only then', () => {
  assert.equal(S.stripForCompare('\x1b[36m> a b  \x1b[0m   '), '> a b');
  const t = S.distinct(12);
  const live = t.slice(4).map((r, i) => (i % 2 ? `\x1b[32m${r}\x1b[0m   ` : r.replace(/ /g, ' ')));
  const join = S.findJoin({ transcriptRows: t.map((r) => `\x1b[36m${r}\x1b[0m`), painted: { from: 10, rows: [] }, liveRows: live });
  assert.equal(join.kind, 'proven');
  assert.equal(join.cut, 4);
  assert.equal(join.index, 10);
  assert.equal(S.findJoin({ transcriptRows: t, painted: { from: 10, rows: [] }, liveRows: t.slice(4).map((r) => r.toUpperCase()) }).kind, 'none', 'no fuzzy matching');
});

test('findJoin: the BOTTOM-MOST painted twin is the join; the run is measured past three rows', () => {
  const t = S.distinct(40);
  const painted = { from: 300, rows: ['painted only row A long enough for a run', 'painted only row B long enough for a run'].concat(t.slice(10, 30)) };
  const join = S.findJoin({ transcriptRows: t, painted, liveRows: t.slice(30, 40) });
  // Painted rows 2..21 are T 10..29; the bottom-most painted twin is painted row 21 (T 29), so the transcript keeps authority
  // over T 0..28 and the painted region only covers T 29 on. The terminal redraws T 29..39 (painted row 21 on, plus the ten live
  // rows), so the cut is VERIFIED and `hidden` counts the 11 rows it cuts.
  assert.deepEqual(join, { kind: 'proven', by: 'twin', cut: 29, index: 321, run: 11, verified: true, hidden: 11, below: 0 });
});

test('findJoin: a run occurring twice on either side is no twin -- the next unique run is the join', () => {
  const t = S.distinct(30);
  const transcript = t.slice(0, 13).concat(t.slice(10, 13), t.slice(13)); // rows 10..12 appear twice in the transcript
  const join = S.findJoin({ transcriptRows: transcript, painted: { from: 0, rows: [] }, liveRows: t.slice(10) });
  // (was: overlap, cut 14, repeat 1, extra 0 -- the live row was shown twice). The run (11, 12, 13) is the first unique one:
  // its copy in the transcript is at index 14. The one live row above it (row 10) IS the transcript row at 13 word for word, so the
  // transcript stops at 13 and the live screen draws it: a word proof, nothing drawn twice.
  assert.deepEqual(join, { kind: 'proven', by: 'words', cut: 13, index: 0, run: join.run, verified: true, hidden: 20, below: 0 }, 'the run (11, 12, 13) is the first unique one: its copy in the transcript is at index 14; live row 0 (row 10) is transcript row 13');
  // The same on the screen side: rows 10..12 are painted and on the screen (was: overlap, cut 11, overlap 1).
  const join2 = S.findJoin({ transcriptRows: t, painted: { from: 0, rows: t.slice(10, 13) }, liveRows: t.slice(10) });
  assert.equal(join2.kind, 'proven');
  assert.equal(join2.by, 'words');
  assert.equal(join2.cut, 10, 'the live row above the twin is transcript row 10: the region starts at the twin (top = 3), nothing is shown twice');
  assert.equal(join2.index, 3);
});

test('a row repeated in the transcript (two turns with identical text) -- the twin is the unique run, nothing repeats across the divider', () => {
  const dup = '⏺ Let me scroll down to find the memo field.';
  const rows = S.distinct(500);
  rows[431] = dup;
  rows[456] = dup;
  for (const top of [431, 456, 440, 455, 457]) {
    const live = rows.slice(top, top + 24);
    // The transcript the reader holds is the page the screen redraws, so it ENDS where
    // the live screen ends. (Previously this fixture passed the whole 500-row page and only 24 of the 69 rows below the cut were
    // on the screen -- a cut that would have hidden 45 rows nothing drew; the old rule proved it from the twin alone.)
    const T = rows.slice(0, top + 24);
    const join = S.findJoin({ transcriptRows: T, painted: { from: 7000, rows: [] }, liveRows: live });
    assert.equal(join.kind, 'proven', `live top ${top}`);
    assert.equal(join.cut, top, `live top ${top}`);
    assert.equal(join.verified, true, `live top ${top}: a content proof, not a coincidence`);
    assert.deepEqual(T.slice(0, join.cut).concat(live), rows.slice(0, top + 24), `top ${top}: band + live is the page with nothing repeated`);
  }
});

// The notAfter fence is GONE. A twin whose transcript tail below it holds text rows
// the terminal never draws proves nothing, and a stale `notAfter` changes no answer (findJoin does not take it).
test('an UNVERIFIED twin is no proof -- none/unverified, nothing hidden -- and a stale `notAfter` is ignored', () => {
  const t = S.distinct(60);
  const noise = (n, tag) => S.distinct(n, tag);
  // Painted rows 100..: noise x20, then transcript rows 20..49 (twins at painted positions 20, 21, ... 47).
  const painted = { from: 100, rows: noise(20, 'noise').concat(t.slice(20, 50)) };
  const live = noise(5, 'screen');
  // Still picks the bottom-most painted twin (painted row 47 = T 47) first, but the rows below it (T 48..59) are text rows the
  // terminal -- painted row 47 on, plus the five unrelated live rows -- never redraws: cutting there would hide them. Every twin
  // above it fails the same way, so the landing is `none` with `unverified`, and nothing is hidden.
  const none = { kind: 'none', cut: 60, reason: 'unverified', verified: false, hidden: 0, below: 0 };
  assert.deepEqual(S.findJoin({ transcriptRows: t, painted, liveRows: live }), none);
  assert.deepEqual(S.findJoin({ transcriptRows: t, painted, liveRows: live, notAfter: null }), none, 'notAfter: null changes nothing');
  assert.deepEqual(S.findJoin({ transcriptRows: t, painted, liveRows: live, notAfter: 121 }), none, 'and the old `not-after` reason is gone with the fence');
  // A twin whose tail the terminal DOES redraw still verifies: the painted rows carry the transcript's own tail.
  const covered = { from: 100, rows: noise(20, 'noise').concat(t.slice(20)) };
  assert.deepEqual(S.findJoin({ transcriptRows: t, painted: covered, liveRows: noise(5, 'screen') }),
    { kind: 'proven', by: 'twin', cut: 57, index: 157, run: 3, verified: true, hidden: 3, below: 0 }, 'the bottom-most painted twin is painted row 57 (T 57)');
});

// The evidence set. `transcriptKinds` is the server's provenance, 1:1 with the rows; a row
// that is not `text`/`prompt` -- a tool call, harness chrome, a blank separator -- contributes no words and owes no coverage, so it can
// neither be a twin member nor block a proof. An older host sends no `kinds` at all and every row is evidence: exactly the old rule.
test('with `transcriptKinds` only text/prompt rows are evidence -- and an all-text array is today\'s rule', () => {
  const t = S.distinct(20);
  const noKinds = S.findJoin({ transcriptRows: t, painted: { from: 0, rows: [] }, liveRows: t.slice(10) });
  assert.deepEqual(noKinds, { kind: 'proven', by: 'twin', cut: 10, index: 0, run: 10, verified: true, hidden: 10, below: 0 });
  assert.deepEqual(S.findJoin({ transcriptRows: t, transcriptKinds: t.map(() => 'text'), painted: { from: 0, rows: [] }, liveRows: t.slice(10) }), noKinds, 'every row evidence: the same answer as an older host');
  assert.deepEqual(S.findJoin({ transcriptRows: t, transcriptKinds: undefined, painted: { from: 0, rows: [] }, liveRows: t.slice(10) }), noKinds, 'undefined is the older host: every row is evidence');
  // `prompt` is evidence too; a non-evidence row ABOVE the cut is nobody\'s business (the transcript does not show it to prove anything).
  const promptRow = t.map((_, i) => (i === 4 ? 'prompt' : 'text'));
  assert.deepEqual(S.findJoin({ transcriptRows: t, transcriptKinds: promptRow, painted: { from: 0, rows: [] }, liveRows: t.slice(10) }), noKinds, 'a prompt row above the cut changes nothing');
  // A chrome row INSIDE the run the screen opens with disqualifies that run (a twin is made of evidence rows only), so the proof comes
  // from the next qualifying run and the word cut above it -- the same cut, reached by words rather than by one long twin.
  const chromeRow = t.map((_, i) => (i === 12 ? 'chrome' : 'text'));
  const join = S.findJoin({ transcriptRows: t, transcriptKinds: chromeRow, painted: { from: 0, rows: [] }, liveRows: t.slice(10) });
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words', 'the run through the chrome row is no twin');
  assert.equal(join.cut, 10, 'the same boundary: the screen redraws the transcript from row 10 on');
  assert.equal(join.verified, true);
  assert.equal(join.hidden, 10);
});

test('a `tool` row below the cut owes no coverage -- the same page proves with kinds and refuses without them', () => {
  const tool = '⏺ Read(lib/reader.js) -- 120 lines the live screen never saw';
  const T = S.distinct(9).concat([tool]);
  const kinds = T.map(() => 'text');
  kinds[9] = 'tool';
  const live = T.slice(5, 9); // the screen redraws T 5..8 and nothing of the tool row
  // The tool row is transparent, so `verify` asks nothing of it: the twin at T 5 covers T 5..8 and the cut is proven.
  assert.deepEqual(S.findJoin({ transcriptRows: T, transcriptKinds: kinds, painted: { from: 0, rows: [] }, liveRows: live }),
    { kind: 'proven', by: 'twin', cut: 5, index: 0, run: 4, verified: true, hidden: 5, below: 0 });
  // The same bytes with no provenance (an older host, or that row mis-kinded `text`): T 9 is a text row the screen never draws, so
  // refuses the twin and nothing is hidden. Provenance alone is what turns this refusal into a proof.
  assert.deepEqual(S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live }),
    { kind: 'none', cut: 10, reason: 'unverified', verified: false, hidden: 0, below: 0 });
});

test('a twin run holding a `tool` row never qualifies -- the join falls through to the next candidate (the word cut)', () => {
  const T = S.distinct(10);
  const kinds = T.map(() => 'text');
  kinds[6] = 'tool';
  // The run T 4..6 -- the rows the screen opens with -- holds the tool row, so no twin starts there. The first qualifying run is T 7..9,
  // and the three live rows above it (T 4..6, one of them transparent) prove BY WORDS: the cut is where the screen's words begin.
  assert.deepEqual(S.findJoin({ transcriptRows: T, transcriptKinds: kinds, painted: { from: 0, rows: [] }, liveRows: T.slice(4) }),
    { kind: 'proven', by: 'words', cut: 4, index: 0, run: 3, verified: true, hidden: 6, below: 0 });
  // Without kinds the same run IS a twin (every row is evidence), and the join is that twin's own row.
  assert.deepEqual(S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: T.slice(4) }),
    { kind: 'proven', by: 'twin', cut: 4, index: 0, run: 6, verified: true, hidden: 6, below: 0 });
});

test('twins in another order on the two sides are no proof', () => {
  const t = S.distinct(60);
  const A = t.slice(5, 8);
  const B = t.slice(20, 23);
  const painted = { from: 0, rows: S.distinct(4, 'x').concat(B, S.distinct(4, 'y'), A) };
  // Every record carries `verified`/`hidden`, and a refusal hides nothing.
  assert.deepEqual(S.findJoin({ transcriptRows: t, painted, liveRows: S.distinct(5, 'z') }), { kind: 'none', cut: 60, reason: 'crossed', verified: false, hidden: 0, below: 0 });
});

// The join is the LAST twin inside the painted rows, so the
// transcript draws every row it holds; the painted rows only cover the rows past the bottom-most painted twin.
test('three twins inside the painted rows at P 10, 40, 70 -- the join is the LAST one (index = from + 70, cut = its T row)', () => {
  // The transcript ends where the painted region ends (T 0..302), so the bottom-most
  // twin's tail IS redrawn and the cut is verified. With a longer transcript the same fixture lands none/unverified: the rows
  // below the twin would be hidden with nothing to draw them (the unverified case above).
  const t = S.distinct(303);
  const filler = (n, tag) => Array.from({ length: n }, (_, i) => `${tag} filler row ${i} that is definitely not a transcript row`);
  // Painted rows: 10 fillers, T 100..102, 27 fillers, T 200..202, 27 fillers, T 300..302 -> twins at painted positions 10, 40, 70.
  const rows = filler(10, 'a').concat(t.slice(100, 103), filler(27, 'b'), t.slice(200, 203), filler(27, 'c'), t.slice(300, 303));
  const join = S.findJoin({ transcriptRows: t, painted: { from: 1000, rows }, liveRows: [] });
  assert.deepEqual(join, { kind: 'proven', by: 'twin', cut: 300, index: 1070, run: 3, verified: true, hidden: 3, below: 0 }, 'the bottom-most painted twin (painted row 70 = T 300) is the join');
});

test('no painted twin -- the twin on the live screen decides (proven with nothing above, overlap with rows above); the fallback is unchanged', () => {
  const t = S.distinct(40);
  // No painted rows at all: the only twins are on the live screen. Nothing non-blank above -> proven at top + liveRow.
  assert.deepEqual(S.findJoin({ transcriptRows: t, painted: { from: 100, rows: [] }, liveRows: t.slice(20) }), { kind: 'proven', by: 'twin', cut: 20, index: 100, run: 20, verified: true, hidden: 20, below: 0 }, 'no painted twin: proven, index = top + liveRow');
  // Rows above the twin that the transcript does not hold -> overlap (unchanged; it adds `verified`/`hidden`).
  const overlap = S.findJoin({ transcriptRows: t, painted: { from: 100, rows: [] }, liveRows: ['an unrelated live row above, long enough'].concat(t.slice(20)) });
  assert.equal(overlap.kind, 'overlap');
  assert.deepEqual(overlap, { kind: 'overlap', cut: 20, liveRow: 1, overlap: 1, repeat: 0, extra: 1, run: 20, verified: true, hidden: 20, below: 0 });
});

test('a 10-row splice inside transcript coverage -- the join is the bottom-most painted twin, so T 70..79 come from the transcript, not paint', () => {
  const T = S.distinct(100);
  // Painted P = T[40..69] then T[80..99] (10 rows dropped): the write-time fence is gone, so coverage alone decides.
  const P = T.slice(40, 70).concat(T.slice(80, 100));
  const join = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: P }, liveRows: [] });
  assert.equal(join.kind, 'proven');
  assert.ok(join.cut >= 97, `cut ${join.cut} is at (or past) the last painted twin`);
  assert.equal(join.cut, 97, 'the bottom-most painted twin is P row 47 (T 97)');
  // Every transcript row before the cut is drawn from the transcript -- including the spliced T 70..79, which paint never held.
  assert.ok(join.cut > 79, 'the spliced span T 70..79 is strictly above the cut: drawn from the transcript');
  assert.equal(join.index, 47, 'the join pixel is the last painted twin');
});

// 500 seeded random splices. The transcript T is 400 distinct long rows; the painted copy is T[100..399]
// with k in [1, 60] rows dropped at one random point (a splice paint never held them). A twin
// is a CANDIDATE, not a proof -- the join is proven only where the painted rows at or past the twin redraw every text row the
// cut would hide. Seeded PRNG (seed 20261012); no Math.random, no timers.
test('500 seeded random splices -- every proof is verified at the bottom-most painted twin, and a splice the paint never held lands unproven instead of hiding it', () => {
  const rand = psession.rng(20261012);
  const pick = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const T = Array.from({ length: 400 }, (_, i) => `transcript row ${String(i).padStart(4, '0')} with long distinct text ${i * 7 + 3}`);
  const tKeys = S.runKeys(T.map(S.stripForCompare));
  // The T row of the LAST painted twin: a qualifying run whose key occurs exactly once in P and exactly once in T.
  const lastPaintedTwinT = (P) => {
    const p = S.runKeys(P.map(S.stripForCompare));
    let lastT = null;
    for (let i = 0; i < P.length; i += 1) {
      const key = p.at[i];
      if (!key || p.keys.get(key).length !== 1) continue;
      const inT = tKeys.keys.get(key);
      if (!inT || inT.length !== 1) continue;
      lastT = inT[0];
    }
    return lastT;
  };
  let proven = 0;
  let unverified = 0;
  for (let n = 0; n < 500; n += 1) {
    const base = T.slice(100, 400);
    const k = pick(1, 60);
    const at = pick(1, base.length - k - 1);
    const P = base.slice(0, at).concat(base.slice(at + k));
    const join = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: P }, liveRows: [] });
    const lastT = lastPaintedTwinT(P);
    assert.ok(lastT !== null, `trial ${n}: the painted copy carries a twin`);
    if (join.kind === 'none') {
      // When the splice is at (or near) the end, the twin's tail is not redrawn -- the honest answer is `unverified` with
      // nothing hidden, never a cut that would drop the rows the paint never held.
      assert.equal(join.reason, 'unverified', `trial ${n}: a twin existed but none verified`);
      assert.equal(join.hidden, 0, `trial ${n}: nothing is hidden`);
      unverified += 1;
      continue;
    }
    assert.equal(join.kind, 'proven', `trial ${n}: k=${k} at=${at}`);
    assert.equal(join.verified, true, `trial ${n}: a proven cut is verified`);
    assert.equal(join.cut, lastT, `trial ${n}: the join is the bottom-most VERIFIED painted twin (T ${lastT})`);
    // Nothing below the cut is hidden: the painted rows at or past the join redraw every word of every text row from the cut on.
    const terminal = new Set(P.flatMap((row) => S.cutWordsOf(row)));
    for (let t = join.cut; t < T.length; t += 1) for (const word of S.cutWordsOf(T[t])) assert.ok(terminal.has(word), `trial ${n}: transcript row ${t} ("${word}") is drawn below the divider`);
    proven += 1;
  }
  assert.equal(proven, 495, 'the splice is inside the painted copy: 495 of 500 land proven at the bottom-most twin');
  assert.equal(unverified, 5, 'the other 5 drop rows the paint never held below the twin: none/unverified, nothing hidden');
  assert.equal(proven + unverified, 500);
});

// A synthetic fixture with the shape of a real transcript case: a prompt, three paragraph rows, a 9-row
// table the transcript draws one row per row, a blank, forty answer rows, six more rows; the screen draws the LAST FIVE table rows
// column-aligned (padded cells, ten spaces between them, a blank row after each) above the same answer rows.
S.cells = (i) => [`metric ${i} name`, `owner-${i}-team`, `status ${i} ok here`];
S.tableRowTranscript = (i) => S.cells(i).join(' | ');
S.tableRowScreen = (i) => S.cells(i).map((c) => c.padEnd(22)).join(' '.repeat(10)).trimEnd();

test('cold: the screen redraws the last five table rows column-aligned -- the join is PROVEN BY WORDS at the transcript row of table row 4, and no table row is drawn twice', () => {
  const { T, answers, more } = psession.shapeFixture();
  assert.equal(T.length, 60);
  const screenTable = [];
  for (let i = 4; i < 9; i += 1) screenTable.push(S.tableRowScreen(i), '');
  const live = screenTable.concat(answers, more); // the pinned prompt row (`› ...`) is not part of liveRows
  const join = S.findJoin({ transcriptRows: T, painted: { from: 900, rows: [] }, liveRows: live });
  // Was: overlap 5, repeat 5, extra 0, cut 13, liveRow 9 -- the five live table rows were shown a second time, above the divider.
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words', 'the words of the five live table rows are the transcript table rows 4..8: a proof, not an overlap');
  assert.equal(join.cut, 8, 'the transcript index of table row 4 -- the live screen holds it and everything above it');
  assert.equal(join.index, 900);
  // The band + the live screen is the page: every transcript row's words appear exactly once, the table rows included.
  const bag = (rows) => rows.flatMap(S.cutWordsOf).sort();
  assert.deepEqual(bag(T.slice(0, join.cut).concat(live)), bag(T), 'nothing is shown twice, and nothing below the divider is missing');
  const band = bag(T.slice(0, join.cut));
  for (let i = 0; i < 9; i += 1) {
    const side = i < 4 ? band : bag(live);
    for (const word of S.cutWordsOf(S.tableRowTranscript(i))) assert.ok(side.includes(word), `table row ${i} ("${word}") is drawn exactly once, ${i < 4 ? 'above' : 'below'} the divider`);
  }
});

test('warm: the painted rows hold the paragraphs and the first four table rows -- the join is proven at the first run, nothing is dropped, every table row is on one side', () => {
  const { T, answers, more } = psession.shapeFixture();
  const paintedRows = T.slice(1, 4); // the three paragraph rows, exactly as the app painted them
  for (let i = 0; i < 4; i += 1) paintedRows.push(S.tableRowScreen(i), '');
  const screenTable = [];
  for (let i = 4; i < 9; i += 1) screenTable.push(S.tableRowScreen(i), '');
  const live = screenTable.concat(answers, more);
  const join = S.findJoin({ transcriptRows: T, painted: { from: 900, rows: paintedRows }, liveRows: live });
  assert.equal(join.kind, 'proven');
  assert.equal(join.cut, 1, 'the transcript index of the first row of the proven run (the first paragraph row)');
  assert.equal(join.index, 900);
  const below = paintedRows.concat(live).map(S.stripForCompare);
  const belowSet = new Set(below);
  // Rows of the transcript from the cut on: equal rows below the divider, except the table, which the terminal drew its own way.
  for (let t = join.cut; t < T.length; t += 1) {
    if (t >= 4 && t <= 12) continue;
    assert.ok(belowSet.has(S.stripForCompare(T[t])), `transcript row ${t} is below the divider`);
  }
  for (let i = 0; i < 9; i += 1) {
    const cellsOf = S.cells(i);
    assert.ok(below.some((row) => cellsOf.every((cell) => row.includes(cell))), `table row ${i} is drawn below the divider`);
  }
  // Nothing above the divider is repeated below it.
  const band = new Set(T.slice(0, join.cut).map(S.stripForCompare).filter(Boolean));
  assert.deepEqual(below.filter((row) => band.has(row)), []);
});

// ---------------------------------------------------------------------------------------------------------------------------
// The live-screen seam cuts the transcript where the LIVE ROWS' WORDS begin. The two
// sides draw one document in two layouts (a table CTM drew column by column, a cell Claude wrapped at another width), so exact
// rows never meet there; words do. Pure.
// ---------------------------------------------------------------------------------------------------------------------------

test('cutWordsOf drops the cell separators, the rules and the ellipsis, splits a hyphenated token after its hyphen, and keeps the words', () => {
  assert.deepEqual(S.cutWordsOf('│ item-4 │ h004 │ w4a w4b │'), ['item-', '4', 'h004', 'w4a', 'w4b']);
  assert.deepEqual(S.cutWordsOf('├───┼───┤'), [], 'a rule row has no words of its own');
  assert.deepEqual(S.cutWordsOf('read-only and   spaced…out'), ['read-', 'only', 'and', 'spaced', 'out']);
  assert.deepEqual(S.cutWordsOf('\x1b[36m│ a b \x1b[0m  '), ['a', 'b'], 'SGR, U+00A0 and trailing blanks go first, like stripForCompare');
  assert.deepEqual(S.cutWordsOf(null), []);
});

test('cutWordsOf drops the blockquote bar the live screen draws (U+258E), so a quoted row joins the transcript row drawn with │', () => {
  assert.deepEqual(S.cutWordsOf('  \x1b[2m\u258e\x1b[0m \x1b[3m"example clause text must stay."\x1b[0m'), ['"example', 'clause', 'text', 'must', 'stay."']);
  const T = ['  2. "Change it?" - No.', '', '│   "example clause text must stay."', '', '  Nothing else to move.'];
  const live = ['  2. "Change it?" - No.', '', '  \u258e "example clause text must stay."', ''];
  assert.deepEqual(S.wordCut(T, 4, live), { cut: 0, straddle: false }, 'the quoted live row owes no word the transcript lacks: the cut is proven');
});

test('wordCut finds the row the live words start at, straddles a partial one, and refuses a cut that would lose a row', () => {
  const T = ['a b', 'g h i j', 'k', 'x y z'];
  assert.deepEqual(S.wordCut(T, 3, ['g h i j', 'k']), { cut: 1, straddle: false }, 'rows 1 and 2 carry the live words: the cut is row 1');
  assert.deepEqual(S.wordCut(T, 3, ['g h', 'k']), { cut: 2, straddle: true }, 'row 1 keeps words the live screen does not show: the live screen starts inside it');
  assert.deepEqual(S.wordCut(T, 3, ['nothing of the sort']), null, 'no row above covers the live words');
  assert.deepEqual(S.wordCut(T, 3, ['   ']), null, 'no words on the live side: no cut');
  const lossy = ['a b', 'g h', 'q', 'x y z'];
  assert.deepEqual(S.wordCut(lossy, 3, ['g h']), null, 'row 2 (q) is not on the live screen: cutting would lose it');
});

// A prompt row, nine one-line table rows, a blank and three prose rows. The screen redraws the LAST FIVE
// table rows at another width -- each table row becomes two live rows with different spacing and separators, its words split
// across the two -- then the blank and the same prose rows.
S.tableWords = (i) => ['item-' + i, 'h' + i].concat(Array.from({ length: 10 }, (_, k) => `w${i}${'abcdefghij'[k]}`));
S.tableLine = (i) => `│ ${S.tableWords(i).join(' ')} │`;
S.tableWrap = (i) => {
  const w = S.tableWords(i);
  return [`  ${w.slice(0, 5).join('   ')}  `, `${' '.repeat(9)}${w.slice(5).join('  ')} │ │`];
};
S.proseRow = (i) => `Prose row ${i}: the platform team shipped the change on time.`;
S.liveTable = () => {
  const live = [];
  for (let i = 4; i < 9; i += 1) live.push(...S.tableWrap(i));
  return live.push('', ...[0, 1, 2].map(S.proseRow)), live;
};
S.bagOf = (rows) => rows.flatMap(S.cutWordsOf).sort();

test('the screen wraps the last five table rows -- the join is a WORD proof at the transcript row of table row 4 (was: overlap, repeat 0, extra 10)', () => {
  const T = ['> Please summarise the table for me']
    .concat(Array.from({ length: 9 }, (_, i) => S.tableLine(i)), [''], [0, 1, 2].map(S.proseRow));
  const live = S.liveTable();
  const join = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live });
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words');
  assert.equal(join.cut, T.indexOf(S.tableLine(4)), 'the transcript row of table row 4: the live screen draws it and the four rows under it');
  assert.equal(join.cut, 5);
  assert.equal(join.index, 0, 'nothing is painted: the live screen follows the divider directly');
  assert.deepEqual(S.bagOf(T.slice(0, join.cut).concat(live)), S.bagOf(T), 'the band + the live screen is the page, every table row exactly once');
});

test('the transcript holds one prose row the live screen does not -- the word cut would lose it, so the overlap answer stands (nothing is dropped)', () => {
  const T = ['> Please summarise the table for me']
    .concat(Array.from({ length: 7 }, (_, i) => S.tableLine(i)),
      ['Extra prose row: the transcript holds this one, the live screen does not.'],
      [7, 8].map(S.tableLine), [''], [0, 1, 2].map(S.proseRow));
  const live = S.liveTable();
  const join = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live });
  const twin = T.indexOf(''); // the blank row before the prose: the twin the live screen carries
  assert.equal(join.kind, 'overlap', 'the transcript row 8 is not on the live screen: cutting at it would lose it');
  assert.equal(join.cut, twin, 'todays cut: the twin\'s own transcript row');
  assert.equal(join.cut, 11);
  assert.equal(join.by, undefined, 'no word proof: the fallback labelling, not a proof');
  assert.deepEqual([join.liveRow, join.repeat, join.extra], [10, 10, 0], 'the ten live rows above the twin are transcript rows, word for word');
  const union = S.bagOf(T.slice(0, join.cut).concat(live));
  for (const row of T) for (const word of S.cutWordsOf(row)) assert.ok(union.includes(word), `"${word}" is on the transcript side or the live side`);
  assert.equal(union.filter((w) => w === 'h4').length, 2, 'accepted (rows may repeat): the five rows the live screen redraws are drawn twice, but nothing is lost');
});

test('the live screen starts mid-paragraph (its row 0 is the second half of a transcript row) -- one honestly labelled overlap row, the cut one row below r0', () => {
  const paraWords = (k) => Array.from({ length: 14 }, (_, i) => `p${k}w${i}`);
  const paraRow = (k) => `Paragraph ${k}: ` + paraWords(k).join(' ');
  const T = ['> Please keep reading the paragraphs below'].concat(Array.from({ length: 11 }, (_, i) => paraRow(i + 1)));
  const live = ['   ' + paraWords(1).slice(7).join('   ')].concat(Array.from({ length: 10 }, (_, i) => paraRow(i + 2)));
  const join = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live });
  assert.equal(join.cut, 2, 'r0 = 1 (the row the live words start in) + 1: the live screen is drawn from inside row 1');
  assert.equal(join.kind, 'overlap');
  assert.equal(join.by, 'words');
  assert.equal(join.liveRow, 1);
  assert.deepEqual([join.repeat, join.extra], [1, 0], 'the one live row above the twin is a partial transcript row: one repeat, no invention');
  const union = S.bagOf(T.slice(0, join.cut).concat(live));
  for (const word of paraWords(1)) assert.ok(union.includes(word), `${word} is drawn (row 1 is on both sides, half of it twice)`);
});

test('a live row above the twin whose words are NOT in the transcript is TRANSPARENT -- the word proof is found below it', () => {
  const T = ['> Please summarise the table for me']
    .concat(Array.from({ length: 9 }, (_, i) => S.tableLine(i)), [''], [0, 1, 2].map(S.proseRow));
  const live = ['an unrelated live row above, long enough'].concat(S.liveTable());
  const join = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live });
  // (was: overlap/cut 10/repeat 10/extra 1). A live row holding a word the transcript window
  // never wrote is transparent: it contributes nothing to any `need` set, so the wrapped table rows below it still meet the
  // transcript BY WORDS at table row 4 -- a proof, and a cut above the unrelated row (which the live pane simply shows).
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words');
  assert.equal(join.cut, T.indexOf(S.tableLine(4)), 'the transcript row of table row 4, the first row the live screen redraws');
  assert.equal(join.cut, 5);
  assert.equal(join.index, 0, 'nothing is painted: the live screen follows the divider directly');
  assert.equal(join.verified, true);
  assert.equal(join.hidden, T.length - 5);
  assert.ok(!S.bagOf(T).includes('unrelated'), 'the unrelated row is not part of the transcript: it is transparent, never a repeat');
  const union = S.bagOf(T.slice(0, join.cut).concat(live));
  for (const row of T) for (const word of S.cutWordsOf(row)) assert.ok(union.includes(word), `"${word}" is drawn above the divider or on the live screen`);
});

test('1,000 generated documents -- every transcript row from the cut on is drawn below the divider, and a proven join repeats no row across it', () => {
  const rand = psession.rng(20260930);
  const pick = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const counts = { proven: 0, overlap: 0, none: 0 };
  for (let n = 0; n < 1000; n += 1) {
    const docLen = pick(300, 500);
    const text = Array.from({ length: docLen }, (_, i) => (i % 9 === 8 ? '' : `${Math.floor(rand() * 1e12).toString(36)} document row text, long enough`));
    for (let r = pick(0, 3); r > 0; r -= 1) { // a run of the document repeats the text of another run (two turns that say the same)
      const x = pick(0, docLen - 4);
      const y = pick(0, docLen - 4);
      if (Math.abs(x - y) >= 3) for (let k = 0; k < 3; k += 1) text[y + k] = text[x + k];
    }
    const liveRows = 48;
    const liveTop = pick(120, docLen - liveRows);
    const paintedFrom = Math.max(0, liveTop - pick(0, 200));
    const tEnd = rand() < 0.4 ? liveTop + liveRows : Math.max(10, liveTop + pick(-10, liveRows));
    // The block re-drawn on the screen side: rows [b, b + h) are drawn with other words and two extra rows that carry the block's last id.
    const b = pick(paintedFrom, liveTop + liveRows - 8);
    const h = pick(3, 6);
    const draw = (i) => {
      if (i < b || i >= b + h) return [{ id: i, text: text[i] }];
      const rows = [{ id: i, text: text[i] && 'wide drawn ' + text[i] }];
      if (i === b + h - 1) rows.push({ id: i, text: 'the drawn block adds a row here, long enough' }, { id: i, text: 'and a closing row of the drawn block, long' });
      return rows;
    };
    const side = [];
    let liveStart = 0;
    for (let i = paintedFrom; i < liveTop + liveRows; i += 1) { if (i === liveTop) liveStart = side.length; side.push(...draw(i)); }
    const T = text.slice(0, tEnd);
    const from = 10000 + paintedFrom;
    const join = S.findJoin({
      transcriptRows: T, painted: { from, rows: side.slice(0, liveStart).map((r) => r.text) }, liveRows: side.slice(liveStart).map((r) => r.text),
    });
    counts[join.kind] += 1;
    if (join.kind === 'none') { assert.equal(join.cut, T.length); continue; }
    const below = join.kind === 'proven' ? side.slice(join.index - from) : side.slice(liveStart);
    const belowIds = new Set(below.map((r) => r.id));
    const belowText = new Set(below.map((r) => S.stripForCompare(r.text)));
    for (let t = join.cut; t < T.length; t += 1) {
      if (!T[t]) continue;
      assert.ok(belowText.has(S.stripForCompare(T[t])) || belowIds.has(t), `doc ${n}: transcript row ${t} (cut ${join.cut}, ${join.kind}) is not drawn below the divider`);
    }
    if (join.kind === 'proven') for (let t = 0; t < join.cut; t += 1) assert.ok(!belowIds.has(t) || !T[t], `doc ${n}: transcript row ${t} is shown above and below the divider (cut ${join.cut})`);
  }
  assert.ok(counts.proven > 400, `most documents are proven (${JSON.stringify(counts)})`);
});

// The same generator, now with a random measured `appBelow` and a random
// contiguous live window. The window rule may leave transcript rows below the screen unshown, so the two things that must hold for
// every proof are: (a) the rows it leaves out are at most the count the recorder measured for the app, and (b) every
// known live row (LW, the words the transcript window holds) lies inside the window T[cut, i) -- the screen is inside the window,
// never guessed from a count alone. And (c) an allowance smaller than the unshown tail never reaches the same proof: the
// rule is monotone in `appBelow` and refuses rather than hides.
test('1,000 documents x a random appBelow and a random live window -- a proof never leaves more unshown evidence rows than the app holds, and every known live row lies inside the window', () => {
  const rand = psession.rng(20261018);
  const pick = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const counts = { proven: 0, overlap: 0, none: 0, windowed: 0 };
  for (let n = 0; n < 1000; n += 1) {
    const len = pick(40, 160);
    const T = Array.from({ length: len }, (_, i) => `${Math.floor(rand() * 1e12).toString(36)} generated row ${i} of the document, long enough`);
    const width = pick(1, 24);
    const top = pick(0, len); // a window inside the transcript; rows past its end do not exist here (the app is at the bottom)
    const live = T.slice(top, Math.min(len, top + width));
    const appBelow = pick(0, 60);
    const join = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live, appBelow });
    counts[join.kind] += 1;
    assert.ok(Number.isSafeInteger(join.below) && join.below >= 0, `doc ${n}: \`below\` is a count (${join.below})`);
    assert.ok(join.below <= appBelow, `doc ${n}: the proof leaves ${join.below} rows unshown with appBelow ${appBelow} (${join.kind})`);
    if (join.kind === 'none') {
      assert.equal(join.below, 0, `doc ${n}: a refusal hides nothing, so it holds nothing below either`);
      assert.equal(join.hidden, 0);
      continue;
    }
    const i = T.length - join.below; // the window the rule proved through: T[cut, i)
    // (a) the unshown evidence rows past the window are at most the measured allowance.
    let unshown = 0;
    for (let k = i; k < T.length; k += 1) if (S.cutWordsOf(T[k]).length) unshown += 1;
    assert.ok(unshown <= appBelow, `doc ${n}: ${unshown} evidence rows past the window exceed appBelow ${appBelow}`);
    if (!join.below) continue; // a content proof (nothing unshown): the window is the transcript's tail and there is nothing to check
    counts.windowed += 1;
    assert.ok(i > join.cut, `doc ${n}: the window T[${join.cut}, ${i}) is non-empty`);
    // (b) every LW row's words lie in the window. LW is recomputed exactly as findJoin builds it.
    const winFrom = Math.max(0, T.length - (4 * live.length + 8));
    const W = new Set();
    for (let k = winFrom; k < T.length; k += 1) for (const word of S.cutWordsOf(T[k])) W.add(word);
    const win = new Set();
    for (let k = Math.max(0, join.cut); k < i; k += 1) for (const word of S.cutWordsOf(T[k])) win.add(word);
    for (const row of live) {
      if (S.isLiveChrome(row)) continue;
      const words = S.cutWordsOf(row);
      if (!words.length || !words.every((word) => W.has(word))) continue;
      for (const word of words) assert.ok(win.has(word), `doc ${n}: the live word "${word}" is not in the window T[${join.cut}, ${i})`);
    }
    // (c) one row less than the unshown tail never reaches this proof, and neither does no allowance at all.
    for (const smaller of [join.below - 1, 0]) {
      const r = S.findJoin({ transcriptRows: T, painted: { from: 0, rows: [] }, liveRows: live, appBelow: smaller });
      assert.ok(!(r.cut === join.cut && r.below === join.below && r.kind !== 'none'), `doc ${n}: appBelow ${smaller} still reaches the proof at cut ${join.cut} (below ${join.below})`);
    }
  }
  assert.ok(counts.proven + counts.overlap > 0, `some windows prove (${JSON.stringify(counts)})`);
  assert.ok(counts.windowed > 0, `the fuzz must reach window proofs, not only content ones (${JSON.stringify(counts)})`);
});

test('model: a cut hides the transcript from (page, row) on -- older pages show everything, newer ones nothing; raw rows are kept for page 0 only, so the tail is page 0', () => {
  const model = S.Pages.createModel({ pageRows: 10 });
  const page = (tag) => Array.from({ length: 10 }, (_, i) => `${tag}${i}`);
  S.Pages.insertPage(model, 0, { rows: page('a'), olderCursor: 'c1' });
  S.Pages.insertPage(model, 1, { rows: page('b'), olderCursor: 'c2' });
  S.Pages.insertPage(model, 2, { rows: page('c'), olderCursor: null, reachedStart: true });
  assert.equal(S.Pages.totalRows(model), 30);
  S.Pages.setCut(model, { page: 1, row: 4 });
  assert.deepEqual([0, 1, 2].map((i) => model.rowCounts.get(i)), [0, 4, 10]);
  assert.deepEqual(Array.from(model.pages.get(1)), ['b0', 'b1', 'b2', 'b3']);
  assert.equal(S.Pages.totalRows(model), 14);
  // A page that lands again under the cut is cut the same way (its rows are still the shown slice).
  S.Pages.insertPage(model, 1, { rows: page('b'), olderCursor: 'c2' });
  assert.equal(model.rowCounts.get(1), 4);
  // No climb, so only page 0 keeps its raw rows; the known transcript the join searches is page 0 alone.
  assert.equal(model.raw.has(0), true, 'page 0 is kept whole');
  assert.equal(model.raw.has(1), false, 'an older page keeps no raw rows');
  assert.equal(model.raw.has(2), false);
  const tail = S.Pages.tailRows(model, page('a'));
  assert.equal(tail.rows.length, 10, 'the tail is page 0 only');
  assert.deepEqual(tail.parts, [{ index: 0, from: 0, len: 10 }]);
  assert.deepEqual(S.Pages.cutAt(tail.parts, 0), { page: 0, row: 0 });
  assert.deepEqual(S.Pages.cutAt(tail.parts, 5), { page: 0, row: 5 });
  assert.equal(S.Pages.cutAt(tail.parts, 10), null, 'the end of the list: nothing cut');
  S.Pages.setCut(model, null);
  // Page 1 kept no raw rows, so uncutting restores only the rows it was inserted with (the cut slice), not a full page.
  assert.deepEqual([0, 1, 2].map((i) => model.rowCounts.get(i)), [10, 4, 10]);
  assert.equal(model.pages.get(1).length, 4);
});

// Regression: evicting the empty seam page 0 broke unified-history-scroll (the join moved, page 0 never resident).
// The empty page 0 is kept only while the window reaches its
// position (or lies below it). A window entirely ABOVE it evicts it like any page; the scheduler refetches it on return.
test('model: a far zero-row page is evicted like any other (resident pages never have holes), but the empty seam page 0 is kept while the window reaches it; raw rows are page 0 only', () => {
  const build = () => {
    const model = S.Pages.createModel({ pageRows: 10 });
    S.Pages.insertPage(model, 0, { rows: ['x'], olderCursor: 'c1' });
    S.Pages.insertPage(model, 1, { rows: ['y'], olderCursor: null });
    assert.equal(model.raw.has(0), true, 'page 0 is always kept whole');
    assert.equal(model.raw.has(1), false, 'an older page keeps no raw rows');
    S.Pages.setCut(model, { page: 1, row: 0 });
    assert.equal(model.rowCounts.get(0), 0);
    S.Pages.insertPage(model, 2, { rows: ['z1', 'z2'], olderCursor: null });
    return model;
  };
  // The window is rows 0..1, ABOVE the empty page 0 (whose position is row 2): it is no longer kept. Page 1 stays as page 2's index-adjacent neighbour.
  const above = build();
  assert.deepEqual(S.Pages.evict(above, { topRow: 0, bottomRow: 1 }), [0], 'the empty seam page 0 is evicted by a window above it; page 1 is kept as page 2\'s index-adjacent neighbour');
  assert.equal(above.pages.has(0), false);
  assert.equal(above.pages.has(1), true);
  // The window reaches page 0's position: it stays resident, and the divider with it (fresh model: the first evict already dropped page 0).
  const reaches = build();
  assert.deepEqual(S.Pages.evict(reaches, { topRow: 0, bottomRow: 4 }), [], 'the window reaches page 0\'s position: the hidden page stays resident, and the divider with it');
  assert.equal(reaches.pages.has(0), true);
});

test('capture=0 is forwarded and the body carries captures + capture; capture=x is a 400; no capture changes nothing', async () => {
  const withCapture = await psession.paintedRoute('&capture=0', { captures: { total: 3, kept: 3 }, capture: { reason: 'holds' } });
  assert.equal(withCapture.out.status, 200);
  assert.deepEqual(withCapture.asked[0], { epoch: 2, from: 0, count: 5, capture: 0 });
  assert.deepEqual(withCapture.out.body.captures, { total: 3, kept: 3 });
  assert.deepEqual(withCapture.out.body.capture, { reason: 'holds' });

  const bad = await psession.paintedRoute('&capture=x');
  assert.equal(bad.out.status, 400);
  assert.deepEqual(bad.out.body, { ok: false, reason: 'bad-request' });
  assert.equal(bad.asked.length, 0);

  const plain = await psession.paintedRoute('', { captures: { total: 1, kept: 1 }, capture: { reason: 'nothing' } });
  assert.equal(plain.out.status, 200);
  assert.deepEqual(Object.keys(plain.asked[0]).sort(), ['count', 'epoch', 'from']);
  assert.deepEqual(Object.keys(plain.out.body).sort(), ['breaks', 'epoch', 'floor', 'from', 'ok', 'pinned', 'revisedFrom', 'revision', 'rows', 'top']);
});

test('the reader forwards capture in the posted host message only when present', async () => {
  const { createPaintedRowsReader } = require('../../../lib/api/painted-rows');
  const { EventEmitter } = require('node:events');
  for (const [query, expected] of [[{ epoch: 1, from: 0, count: 1, capture: 0 }, true], [{ epoch: 1, from: 0, count: 1 }, false]]) {
    const worker = new EventEmitter();
    const posted = [];
    worker.postMessage = (msg) => { posted.push(msg); setImmediate(() => worker.emit('message', { type: 'painted-read-result', sessionId: 'sess-a', requestId: msg.requestId, known: true })); };
    await createPaintedRowsReader({ headlessWorker: worker, timeoutMs: 1000 })('sess-a', query);
    assert.equal('capture' in posted[0], expected);
    if (expected) assert.equal(posted[0].capture, 0);
  }
});

// `tokens=1` asks for the committable, text-free capture (lib/painted-row-recorder.js tokenizeCapture); it is
// valid only together with `capture`, and only with the value 1.
test('capture=0&tokens=1 forwards tokens to the host; tokens without capture or with another value is a 400', async () => {
  const tokenised = await psession.paintedRoute('&capture=0&tokens=1', { captures: { total: 1, kept: 1 }, capture: { v: 1, ref: { rows: ['r1'] } } });
  assert.equal(tokenised.out.status, 200);
  assert.deepEqual(tokenised.asked[0], { epoch: 2, from: 0, count: 5, capture: 0, tokens: true });
  assert.deepEqual(tokenised.out.body.capture, { v: 1, ref: { rows: ['r1'] } });

  const plain = await psession.paintedRoute('&capture=0');
  assert.equal('tokens' in plain.asked[0], false, 'without tokens the host is not asked for the tokenised form');

  for (const query of ['&tokens=1', '&capture=0&tokens=2', '&capture=0&tokens=', '&capture=0&tokens=true']) {
    const bad = await psession.paintedRoute(query);
    assert.equal(bad.out.status, 400, query);
    assert.deepEqual(bad.out.body, { ok: false, reason: 'bad-request' });
    assert.equal(bad.asked.length, 0, `${query}: the host is not asked`);
  }
});

test('the reader forwards tokens in the posted host message only when asked', async () => {
  const { createPaintedRowsReader } = require('../../../lib/api/painted-rows');
  const { EventEmitter } = require('node:events');
  for (const [query, expected] of [[{ epoch: 1, from: 0, count: 1, capture: 0, tokens: true }, true], [{ epoch: 1, from: 0, count: 1, capture: 0 }, false]]) {
    const worker = new EventEmitter();
    const posted = [];
    worker.postMessage = (msg) => { posted.push(msg); setImmediate(() => worker.emit('message', { type: 'painted-read-result', sessionId: 'sess-a', requestId: msg.requestId, known: true })); };
    await createPaintedRowsReader({ headlessWorker: worker, timeoutMs: 1000 })('sess-a', query);
    assert.equal('tokens' in posted[0], expected);
    if (expected) assert.equal(posted[0].tokens, true);
  }
});

// `&trace=1` asks the host for the recorder's sample trace -- the diagnostics of the
// "a content row was stored blank" incident. Only 1 is a valid value, and the body carries a `trace` key only when asked (an empty
// array is a valid answer: a host with tracing off, which is every host unless CTM_PAINTED_TRACE_MAX is set).
test('trace=1 is forwarded as trace: true and the body carries trace; trace=2 / trace=x are a 400; without trace the body has no trace key', async () => {
  const withTrace = await psession.paintedRoute('&trace=1', { trace: [{ n: 1, branch: 'adopt' }] });
  assert.equal(withTrace.out.status, 200);
  assert.deepEqual(withTrace.asked[0], { epoch: 2, from: 0, count: 5, trace: true });
  assert.deepEqual(withTrace.out.body.trace, [{ n: 1, branch: 'adopt' }]);

  const empty = await psession.paintedRoute('&trace=1');
  assert.equal(empty.out.status, 200);
  assert.deepEqual(empty.out.body.trace, [], 'a host that traces nothing answers []; the key is still there');

  for (const query of ['&trace=2', '&trace=x', '&trace=']) {
    const bad = await psession.paintedRoute(query);
    assert.equal(bad.out.status, 400, query);
    assert.deepEqual(bad.out.body, { ok: false, reason: 'bad-request' });
    assert.equal(bad.asked.length, 0, `${query}: the host is not asked`);
  }

  const plain = await psession.paintedRoute('');
  assert.equal(plain.out.status, 200);
  assert.equal('trace' in plain.out.body, false, 'without trace=1 the reply is exactly what it always was');
  assert.deepEqual(Object.keys(plain.asked[0]).sort(), ['count', 'epoch', 'from']);
});

test('the reader forwards trace in the posted host message only when asked', async () => {
  const { createPaintedRowsReader } = require('../../../lib/api/painted-rows');
  const { EventEmitter } = require('node:events');
  for (const [query, expected] of [[{ epoch: 1, from: 0, count: 1, trace: true }, true], [{ epoch: 1, from: 0, count: 1 }, false]]) {
    const worker = new EventEmitter();
    const posted = [];
    worker.postMessage = (msg) => { posted.push(msg); setImmediate(() => worker.emit('message', { type: 'painted-read-result', sessionId: 'sess-a', requestId: msg.requestId, known: true })); };
    await createPaintedRowsReader({ headlessWorker: worker, timeoutMs: 1000 })('sess-a', query);
    assert.equal('trace' in posted[0], expected);
    if (expected) assert.equal(posted[0].trace, true);
  }
});

// The shared join module (public/js/row-join.js, lib/row-join.js) that the recorder joins its stretches with.
S.RowJoin = require('../../../public/js/row-join');

test('row-join: the lib re-export is the same module, and the store still exports the join helpers it always did', () => {
  assert.equal(require('../../../lib/row-join'), S.RowJoin);
  for (const name of ['findJoin', 'stripForCompare', 'runKeys', 'RUN_ROWS', 'RUN_NONBLANK', 'RUN_MIN_CHARS']) assert.equal(S.Store[name], S.RowJoin[name], name);
  assert.equal(S.RowJoin.PARAGRAPH_KEY_MIN_CHARS, 48);
});

S.line = (n) => 'line number ' + n + ' with padding';
S.lines = (from, to) => Array.from({ length: to - from }, (_, i) => S.line(from + i));

test('anchorChain: a run unique on both sides anchors, extended both ways while the rows stay equal; shift and runTotal', () => {
  const A = S.lines(0, 20);
  const B = ['intro'].concat(S.lines(5, 15), ['outro']);        // A rows 5..14 sit at B positions 1..10
  const chain = S.RowJoin.anchorChain(A, B);
  assert.deepEqual(chain.anchors, [{ pA: 5, pB: 1, run: 10 }]);
  assert.equal(chain.shift, 4);
  assert.equal(chain.runTotal, 10);
});
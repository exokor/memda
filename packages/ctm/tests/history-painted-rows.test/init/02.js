'use strict';
// @test-inputs: ../../../public/js/history-painted-rows.js ../../../public/js/history-scroller.js ../../../public/js/history-seam-rejoin.js ../../../public/js/history-app-seam.js ../../../public/js/state-sync-client.js ../../../lib/state-sync/painted-frame-field.js ../../../lib/api/painted-rows.js
const S = require('../state');
const psession = require('../parts/01-session');
const test = require('node:test');
const assert = require('node:assert/strict');
const closingRow = '  These three rows are fictional samples, so tell me if you want other columns.';
const bannerPrompt = '❯ Reply with no tools: make a table';



test('anchorChain: extension stops at the first differing row', () => {
  const A = S.lines(0, 12);
  const B = S.lines(0, 6).concat(['changed'], S.lines(7, 12));
  const chain = S.RowJoin.anchorChain(A, B);
  assert.deepEqual(chain.anchors.map((x) => [x.pA, x.pB, x.run]), [[0, 0, 6], [7, 7, 5]]);
  assert.equal(chain.runTotal, 11);
});

test('anchorChain: a run repeated on one side does not anchor', () => {
  const twice = S.lines(0, 3);
  const A = twice.concat(['sep'], twice, ['sep2'], S.lines(10, 14));
  const B = twice.concat(S.lines(10, 14));
  const chain = S.RowJoin.anchorChain(A, B);
  assert.deepEqual(chain.anchors.map((x) => [x.pA, x.pB]), [[8, 3]], 'only the unique run anchors');
  assert.equal(S.RowJoin.anchorChain(twice.concat(['sep'], twice), twice).anchors.length, 0);
});

test('anchorChain: crossed anchors are dropped by the longest chain', () => {
  const X = S.lines(0, 4); const Y = S.lines(10, 18); const Z = S.lines(30, 34);
  const A = X.concat(['a-gap'], Y, ['a-gap2'], Z);
  const B = Y.concat(['b-gap'], Z, ['b-gap2'], X);              // X is out of order against Y and Z
  const chain = S.RowJoin.anchorChain(A, B);
  assert.deepEqual(chain.anchors.map((x) => [x.pA, x.pB, x.run]), [[5, 0, 8], [14, 9, 4]], 'the longer chain Y, Z is kept');
  assert.equal(chain.runTotal, 12);
});

test('anchorChain: nothing in common, short runs and blank-heavy runs prove nothing', () => {
  assert.deepEqual(S.RowJoin.anchorChain(S.lines(0, 8), S.lines(20, 28)), { anchors: [], shift: null, runTotal: 0 });
  assert.equal(S.RowJoin.anchorChain(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd']).anchors.length, 0, 'under 24 characters');
  const blanks = ['', 'a very long row of text that is long enough', '', ''];
  assert.equal(S.RowJoin.anchorChain(blanks, blanks).anchors.length, 0, 'fewer than two non-blank rows in the run');
});

test('anchorChain: SGR, U+00A0 and trailing blanks are ignored like findJoin does', () => {
  const A = S.lines(0, 6);
  const B = A.map((row, i) => (i % 2 ? '\u001b[31m' + row + '\u001b[0m  ' : row.replace('number', 'number')));
  assert.equal(S.RowJoin.anchorChain(A, B).runTotal, 6);
});

test('anchorChain paragraph mode: the same words re-wrapped at another width anchor; a table does not', () => {
  const words = Array.from({ length: 40 }, (_, i) => 'word' + String(i).padStart(3, '0'));
  const wrap = (list, per) => Array.from({ length: Math.ceil(list.length / per) }, (_, i) => list.slice(i * per, (i + 1) * per).join(' '));
  const second = Array.from({ length: 30 }, (_, i) => 'term' + String(i).padStart(3, '0'));
  const spaced = ['title', ''].concat(wrap(words, 5), ['', 'x', ''], wrap(second, 6));
  const spacedB = ['title', ''].concat(wrap(words, 8), ['', 'x', ''], wrap(second, 10));
  const spacedChain = S.RowJoin.anchorChain(spaced, spacedB, { paragraph: true });
  assert.deepEqual(spacedChain.anchors.map((x) => [x.pA, x.pB, x.run]), [[2, 2, 5], [wrap(words, 5).length + 5, wrap(words, 8).length + 5, 3]]);
  assert.equal(spacedChain.shift, 0);
  assert.equal(spacedChain.runTotal, 8);
  const table = Array.from({ length: 10 }, (_, i) => 'row ' + i + ' | w120 |');
  const tableB = Array.from({ length: 10 }, (_, i) => 'row ' + i + ' | w160 |');
  assert.equal(S.RowJoin.anchorChain(table, tableB, { paragraph: true }).anchors.length, 0, 'text that changes with the width does not anchor');
  assert.equal(S.RowJoin.anchorChain(table, table, { paragraph: true }).anchors.length, 1, 'while the same table (one paragraph of equal text) does');
});

// ---------------------------------------------------------------------------------------------------------------------------
// The wire field, the store's revisions, the validator, no `seg` left.
// ---------------------------------------------------------------------------------------------------------------------------
test('store: revisedFrom deletes exactly the rows >= it; an epoch change clears all; a higher revision without revisedFrom clears all', (t) => {
  const s = psession.session(t);
  const resident = (from, to) => S.Store.rowsOf(s.id, from, to).map((row) => row !== undefined);
  S.Store.noteFrame(s, S.frame(20, 0));
  assert.deepEqual(resident(0, 20).filter(Boolean).length, 20);
  S.Store.noteFrame(s, S.frame(20, undefined, { revision: 1, revisedFrom: 12 }));
  assert.deepEqual(resident(0, 20), [...Array(12).fill(true), ...Array(8).fill(false)], 'rows below revisedFrom stay, the others go');
  assert.equal(S.Store.stateOf(s.id).revision, 1);
  S.Store.noteFrame(s, S.frame(20, undefined, { revision: 3 }));
  assert.equal(resident(0, 20).filter(Boolean).length, 0, 'revision 1 -> 3 without revisedFrom (a keyframe, a missed delta): every row goes');
  S.Store.noteFrame(s, S.frame(24, 20, { revision: 3 }));
  S.Store.noteFrame(s, S.frame(25, 24, { revision: 3 }));
  assert.equal(resident(20, 25).filter(Boolean).length, 5, 'the same revision: rows are kept and extended');
  S.Store.noteFrame(s, S.frame(25, undefined, { revision: 3, epoch: 2 }));
  assert.equal(resident(20, 25).filter(Boolean).length, 0, 'an epoch change clears all');
  assert.deepEqual(S.Store.stateOf(s.id), { epoch: 2, top: 25, pinned: 0, floor: 0, revision: 3, breaks: [], below: 0, samples: null, held: null });
});

test('store: stateOf carries breaks; negative indexes are stored, trimmed above max(top - MAX_ROWS, floor) and served', (t) => {
  const s = psession.session(t);
  S.Store.noteFrame(s, { epoch: 1, top: 3, pinned: 0, floor: -6, revision: 2, breaks: [{ at: -2, reason: 'cols' }], from: -6, rows: S.rowsText(-6, 9) });
  assert.deepEqual(S.Store.stateOf(s.id), { epoch: 1, top: 3, pinned: 0, floor: -6, revision: 2, breaks: [{ at: -2, reason: 'cols' }], below: 0, samples: null, held: null });
  assert.deepEqual(S.Store.rowsOf(s.id, -7, -4), [undefined, 'row -6', 'row -5']);
  assert.equal(S.Store.contiguousFrom(s.id), -6);
  assert.deepEqual(S.Store.holes(s.id, -8, 5), [], 'nothing below the floor or above top is a hole');
  S.Store.noteFrame(s, { epoch: 1, top: 3, pinned: 0, floor: -2, revision: 2, breaks: [] });
  assert.equal(S.Store.rowsOf(s.id, -3, -2)[0], undefined, 'below the new floor');
  assert.equal(S.Store.rowsOf(s.id, -2, -1)[0], 'row -2');
});

test('store: fetch asks for epoch=, ignores another epoch and an older revision, and treats a newer revision as a revision frame', async (t) => {
  const s = psession.session(t);
  const c = psession.controllerOf(s);
  S.Store.noteFrame(s, S.frame(300, 100, { epoch: 7, revision: 2 }));
  const reply = (extra) => S.answer(Object.assign({ ok: true, epoch: 7, top: 300, pinned: 0, floor: 0, revision: 2, revisedFrom: null, breaks: [], from: 0, rows: [] }, extra));
  await psession.withFetch(() => reply({ from: 0, rows: S.rowsText(0, 5) }), async (calls) => {
    assert.equal((await S.Store.fetch(c, 0, 5)).ok, true);
    assert.ok(calls[0].url.includes('painted-rows?epoch=7&from=0&count=5'), calls[0].url);
  });
  assert.equal(S.Store.rowsOf(s.id, 0, 1)[0], 'row 0');
  await psession.withFetch(() => reply({ epoch: 8, from: 5, rows: S.rowsText(5, 5) }), async () => assert.equal((await S.Store.fetch(c, 5, 5)).ok, false, 'another epoch'));
  await psession.withFetch(() => reply({ revision: 1, from: 5, rows: S.rowsText(5, 5) }), async () => assert.equal((await S.Store.fetch(c, 5, 5)).ok, false, 'an older revision: the rows may be pre-revision'));
  assert.equal(S.Store.rowsOf(s.id, 5, 6)[0], undefined);
  // exactly one revision ahead: the rows >= its revisedFrom go, the rows below stay, its own rows land
  await psession.withFetch(() => reply({ revision: 3, revisedFrom: 150, from: 150, rows: S.rowsText(150, 3).map((row) => row + ' (revised)') }), async () => assert.equal((await S.Store.fetch(c, 150, 3)).ok, true));
  assert.equal(S.Store.stateOf(s.id).revision, 3);
  assert.equal(S.Store.rowsOf(s.id, 149, 150)[0], 'row 149', 'below revisedFrom: kept');
  assert.equal(S.Store.rowsOf(s.id, 150, 151)[0], 'row 150 (revised)');
  assert.equal(S.Store.rowsOf(s.id, 160, 161)[0], undefined, 'above revisedFrom: dropped');
  assert.equal(S.Store.rowsOf(s.id, 0, 1)[0], 'row 0', 'below revisedFrom: kept');
  // more than one revision ahead: the lowest changed index of the intermediate ones is unknown, everything goes
  await psession.withFetch(() => reply({ revision: 6, revisedFrom: 250, from: 250, rows: S.rowsText(250, 2) }), async () => assert.equal((await S.Store.fetch(c, 250, 2)).ok, true));
  assert.equal(S.Store.rowsOf(s.id, 0, 1)[0], undefined);
  assert.equal(S.Store.rowsOf(s.id, 149, 150)[0], undefined);
  assert.equal(S.Store.rowsOf(s.id, 250, 251)[0], 'row 250');
});

// ---- The keep range (a reader window in an old part of a big painted region) ----
S.paintedReply = (from, rows, extra) => S.answer(Object.assign({ ok: true, epoch: 1, top: 3000, pinned: 0, floor: 0, revision: 0, revisedFrom: null, breaks: [], from, rows }, extra || {}));

test('keep() holds rows below top - MAX_ROWS for the reader window; the fetched rows stay resident', async (t) => {
  const s = psession.session(t);
  const c = psession.controllerOf(s);
  S.Store.noteFrame(s, S.frame(3000));
  assert.equal(S.Store.keep(s.id, 600, 700), true);
  await psession.withFetch(() => S.paintedReply(600, S.rowsText(600, 100)), async () => {
    const result = await S.Store.fetch(c, 600, 100);
    assert.equal(result.ok, true);
    assert.equal(result.count, 100, 'the route answers, and the rows are stored');
  });
  assert.deepEqual(S.Store.rowsOf(s.id, 600, 603), ['row 600', 'row 601', 'row 602'], 'below top - MAX_ROWS = 1000: resident because the reader pinned them');
  assert.deepEqual(S.Store.holes(s.id, 600, 700), [], 'no hole left in the pinned range');
});

test('abort() (the reader left) clears the keep range -- the rows are trimmed again', async (t) => {
  const s = psession.session(t);
  const c = psession.controllerOf(s);
  S.Store.noteFrame(s, S.frame(3000));
  S.Store.keep(s.id, 600, 700);
  S.Store.abort(c);
  await psession.withFetch(() => S.paintedReply(600, S.rowsText(600, 100)), async () => {
    assert.equal((await S.Store.fetch(c, 600, 100)).ok, true);
  });
  assert.deepEqual(S.Store.rowsOf(s.id, 600, 603), [undefined, undefined, undefined], 'no pin outlives the reader');
  assert.deepEqual(S.Store.holes(s.id, 600, 700), [{ from: 600, count: 100 }]);
});

test('raising top keeps the pinned rows, drops an unpinned row below max(top - MAX_ROWS, floor)', async (t) => {
  const s = psession.session(t);
  const c = psession.controllerOf(s);
  S.Store.noteFrame(s, S.frame(3000));
  S.Store.keep(s.id, 600, 700);
  await psession.withFetch(() => S.paintedReply(600, S.rowsText(600, 100)), async () => {
    assert.equal((await S.Store.fetch(c, 600, 100)).ok, true);
  });
  await psession.withFetch(() => S.paintedReply(5000, ['row 5000']), async () => {
    assert.equal((await S.Store.fetch(c, 5000, 1)).ok, true);
  });
  assert.equal(S.Store.rowsOf(s.id, 5000, 5001)[0], 'row 5000', 'resident at top 3000');
  S.Store.noteFrame(s, S.frame(8000, 7900)); // one delta frame carries state + rows
  assert.deepEqual(S.Store.rowsOf(s.id, 600, 603), ['row 600', 'row 601', 'row 602'], 'the pin still holds at top 8000 (keepFrom 6000)');
  assert.equal(S.Store.rowsOf(s.id, 5000, 5001)[0], undefined, 'below 8000 - 2000 and outside the pin: gone');
  const resident = S.Store.rowsOf(s.id, 0, 8000).filter((row) => row !== undefined).length;
  assert.ok(resident <= 2000 + 100, 'at most MAX_ROWS plus the delta rows, got ' + resident);
});

test('keep() on an unknown session is false; a bad range clears the pin; without a pin nothing changes', (t) => {
  assert.equal(S.Store.keep('painted-store-absent-' + (S.seq += 1), 0, 10), false, 'no store: nothing to pin');
  const s = psession.session(t);
  S.Store.noteFrame(s, S.frame(3000));
  assert.equal(S.Store.keep(s.id, 700, 700), true, 'the call is known to the store');
  assert.equal(S.Store.keep(s.id, 700, 700), true);
  S.Store.noteFrame(s, S.frame(3000, undefined, { floor: 600 })); // empty range -> pin cleared, nothing thrown
  assert.deepEqual(S.Store.rowsOf(s.id, 600, 601), [undefined]);
});

test('the fast range loop skips pinned indexes too, and low becomes the lowest row left', async (t) => {
  const s = psession.session(t);
  const c = psession.controllerOf(s);
  S.Store.noteFrame(s, S.frame(3000));
  S.Store.keep(s.id, 990, 995);
  // 10 rows land below keepFrom (1000) in one call: the span (10) is small against the store, so the fast range loop runs
  await psession.withFetch(() => S.paintedReply(990, S.rowsText(990, 10)), async () => {
    assert.equal((await S.Store.fetch(c, 990, 10)).ok, true);
  });
  assert.deepEqual(S.Store.rowsOf(s.id, 990, 995), S.rowsText(990, 5), 'inside the pin: kept by the fast range loop');
  assert.deepEqual(S.Store.rowsOf(s.id, 995, 1000), Array(5).fill(undefined), 'outside it: trimmed in the same call');
  S.Store.noteFrame(s, S.frame(3000, 1000)); // a 2,000-row delta; the fast loop runs again and low is recomputed
  assert.deepEqual(S.Store.rowsOf(s.id, 990, 995), S.rowsText(990, 5), 'the pin survives the delta');
  assert.equal(S.Store.rowsOf(s.id, 1000, 1001)[0], 'row 1000');
});

test('validator: negative top / floor / from pass; revisedFrom > top, epoch 0, 17 breaks and a non-string reason do not', () => {
  const Client = require('../../../public/js/state-sync-client');
  const content = (painted) => Client.validateFrameEnvelope({
    type: 'frame-v2', kind: 'keyframe', seq: 1, baseSeq: 0, gridRevision: 1, baseGridRevision: 0,
    surface: { id: 'live', cols: 10, rows: 5, top: 1, epoch: 1 },
    changedRows: [1, 2, 3, 4, 5], rowDigests: { algorithm: 'sha256-cell-v1', values: Array(5).fill('0'.repeat(64)) },
    ansiPatch: 'P', cursor: { row: 1, col: 1, visible: true }, painted,
  });
  const good = { epoch: 1, top: -10, pinned: 1, floor: -30, revision: 2, breaks: [{ at: -20, reason: 'holds' }], from: -12, rows: ['a', 'b'] };
  const ok = content(good).painted;
  assert.equal(ok.top, -10);
  assert.equal(ok.floor, -30);
  assert.equal(ok.from, -12);
  assert.deepEqual(ok.breaks, [{ at: -20, reason: 'holds' }]);
  assert.equal(content({ ...good, rows: undefined, from: undefined, revisedFrom: -10 }).painted.revisedFrom, -10, 'revisedFrom <= top');
  const bad = {
    'revisedFrom > top': { ...good, rows: undefined, from: undefined, revisedFrom: -9 },
    'epoch 0': { ...good, epoch: 0 },
    'a 17-entry breaks list': { ...good, breaks: Array.from({ length: 17 }, (_, i) => ({ at: i, reason: 'cols' })) },
    'a non-string reason': { ...good, breaks: [{ at: 1, reason: 7 }] },
    'a reason of 17 characters': { ...good, breaks: [{ at: 1, reason: 'x'.repeat(17) }] },
    'a negative revision': { ...good, revision: -1 },
    'a negative pinned': { ...good, pinned: -1 },
    'a fractional top': { ...good, top: -10.5 },
  };
  for (const [name, painted] of Object.entries(bad)) {
    const frame = content(painted);
    assert.equal(frame.painted, null, name);
    assert.equal(frame.paintedInvalid, true, name);
  }
  assert.equal(content({ ...good, breaks: Array.from({ length: 16 }, (_, i) => ({ at: i, reason: 'cols' })) }).painted.breaks.length, 16, 'sixteen is the limit');
});

// ---------------------------------------------------------------------------------------------------------------------------
// The join at the transcript's END when NO exact twin exists. The live screen redraws
// the answer's last rows at another width -- the table is laid out differently on the two sides, and the turn-end row is the
// terminal's own (a verb Claude picks at random, elapsed seconds that are not the recorded duration) -- so no 3-row run is
// shared and there is no twin to prove the join. The TAIL cut then places the live rows' WORDS on the transcript's tail and cuts
// where they begin. Pure.
// ---------------------------------------------------------------------------------------------------------------------------
{ const __split_t = S.RowJoin; S.tailWordCut = __split_t.tailWordCut; }
S.ruleRow = '─'.repeat(118);

// The transcript: a prompt, a three-data-row table the renderer draws three lines a row, a blank, the closing sentence, a blank
// and the turn-end row. Both sides say `4:35 PM` (the renderer's clock lands it); the verb is Claude's to pick.
S.tableTranscript = [
  '> show me the service table',
  '⏺ ┌──────┬───────────────┬────────────┬───────────────────────────────────────────────┬──────────────────────────────────────┐',
  '  │ 1    │ Alpha Service │ a1f3c9e27b │ A lightweight background service that polls   │ Stable for months now, though the    │',
  '  │      │               │            │ incoming requests, and forwards them to the   │ logging format should be aligned     │',
  '  │      │               │            │ downstream handler for later review.          │ with the neighboring teams.          │',
  '  ├──────┼───────────────┼────────────┼───────────────────────────────────────────────┼──────────────────────────────────────┤',
  '  │ 2    │ Beta Gateway  │ b2e4d8f13c │ An edge gateway that terminates secure        │ Needs a configuration review before  │',
  '  │      │               │            │ connections, applies rate limits per client,  │ the next release, since the values   │',
  '  │      │               │            │ and routes traffic to internal clusters.      │ suit older traffic levels.           │',
  '  ├──────┼───────────────┼────────────┼───────────────────────────────────────────────┼──────────────────────────────────────┤',
  '  │ 3    │ Gamma Indexer │ c3d5a7b94e │ A batch indexer that scans stored documents   │ Runs slowly on large collections, so │',
  '  │      │               │            │ nightly, extracts searchable fields, and      │ the compaction pass should be        │',
  '  │      │               │            │ writes compact index segments.                │ scheduled outside the busy hours.    │',
  '  └──────┴───────────────┴────────────┴───────────────────────────────────────────────┴──────────────────────────────────────┘',
  '',
  '  These three rows are fictional samples, so tell me if you want other columns.',
  '',
  '✻ Worked for 18s · done 4:35 PM',
];

// The live screen: the same answer redrawn from table row 2 on at another width (the description and the notes wrap at other
// words -- one cell split across different lines), then the sentence, the turn-end row and the screen's own footer rows.
// `verb` and `dur` are the terminal's own: Claude picks the verb and the elapsed seconds are its clock, so `dur` differs from the
// transcript's `18s`.
S.tableLive = (verb, dur = '18s') => [
  '  │     │              │            │ An edge gateway that terminates secure connections, │ Needs a configuration review before the next │',
  '  │ 2   │ Beta Gateway │ b2e4d8f13c │ applies rate limits per client, and routes traffic  │ release, since the values suit older traffic │',
  '  │     │              │            │ to internal clusters.                               │ levels.                                      │',
  '  ├─────┼──────────────┼────────────┼─────────────────────────────────────────────────────┼──────────────────────────────────────────────┤',
  '  │     │              │            │ A batch indexer that scans stored documents         │ Runs slowly on large collections, so the     │',
  '  │ 3   │ Gamma Indexer │ c3d5a7b94e │ nightly, extracts searchable fields, and writes     │ compaction pass should be scheduled outside  │',
  '  │     │              │            │ compact index segments.                             │ the busy hours.                              │',
  '  └─────┴──────────────┴────────────┴─────────────────────────────────────────────────────┴──────────────────────────────────────────────┘',
  '',
  closingRow,
  '',
  `✻ ${verb} for ${dur} · done 4:35 PM`,
  S.ruleRow,
  '❯',
  S.ruleRow,
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
];
// The live screen's table rows on their own (its footer rows are not part of the answer).
S.tableLiveRows = () => S.tableLive('Worked').slice(0, 8);

test('the live screen redraws the answer\'s last table rows at another width -- the join is a WORD proof at the transcript row of the first redrawn table row', () => {
  const join = S.findJoin({ transcriptRows: S.tableTranscript, painted: { from: 10, rows: [] }, liveRows: S.tableLive('Worked') });
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words', 'the table is drawn at two widths: only the WORDS meet');
  assert.equal(join.cut, 6, 'the transcript row of table row 2, the first row the live screen redraws');
  assert.equal(join.index, 10, 'nothing is painted: the live screen follows the divider directly');
});

test('straddle: the live screen starts inside the transcript\'s last row -- one honestly labelled overlap row, the cut one row below it', () => {
  const T = ['a b c d e f g h', 'i j k l m n o p', 'q r s t u v w x'];
  const live = ['m n o p', 'q r s t u v w x']; // live row 0 is the second half of transcript row 1
  assert.deepEqual(S.tailWordCut(T, live), { cut: 2, straddle: true, k: 2 });
  assert.deepEqual(S.findJoin({ transcriptRows: T, painted: { from: 10, rows: [] }, liveRows: live }),
    { kind: 'overlap', by: 'words', cut: 2, liveRow: 0, overlap: 1, repeat: 1, extra: 0, run: 2, verified: true, hidden: 1, below: 0 }, 'a verified overlap carries its own labels');
});

test('the live turn-end row carries another verb AND another elapsed time -- the same answer as before', () => {
  // The live turn-end row can differ from the transcript's in both the verb and the elapsed seconds; both are the
  // terminal's own, so the row must carry no words at all -- dropping the verb alone left this join at none/no-twin.
  const live = S.tableLive('Brewed', '16s');
  assert.deepEqual(S.tailWordCut(S.tableTranscript, live), { cut: 6, straddle: false, k: 10 }, 'the shortest live prefix whose words account for every transcript row from the cut to the end: the status row carries none, so the prefix stops at the closing sentence');
  const join = S.findJoin({ transcriptRows: S.tableTranscript, painted: { from: 10, rows: [] }, liveRows: live });
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words');
  assert.equal(join.cut, 6);
  assert.equal(join.index, 10);
});

// `notAfter` is not a parameter of findJoin any more; the stale key a host may still send is inert.
test('the tail cut is the same with a stale `notAfter` as without one', () => {
  const join = S.findJoin({ transcriptRows: S.tableTranscript, painted: { from: 10, rows: [] }, liveRows: S.tableLive('Worked'), notAfter: 10 });
  assert.equal(join.kind, 'proven', 'the loss guard never hides a transcript row whose words the live rows hold');
  assert.equal(join.by, 'words');
  assert.equal(join.cut, 6);
  assert.equal(join.index, 10, 'the first live row is document row 10');
});

test('(new content): the transcript ends after the table and the live screen streams two more prose rows -- proven/words at the first redrawn row, nothing hidden', () => {
  const T = S.tableTranscript.slice(0, 14); // the prompt and the table: no closing sentence, no turn-end row
  const streamed = ['  The two rows below stream in as the answer is written.', '  Neither row is in the transcript the reader holds.'];
  const live = S.tableLiveRows().concat(streamed);
  const join = S.findJoin({ transcriptRows: T, painted: { from: 10, rows: [] }, liveRows: live });
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words');
  assert.equal(join.cut, 6, 'the transcript row of table row 2, the first row the live screen redraws');
  assert.equal(join.index, 10);
  const union = T.slice(0, join.cut).concat(live).flatMap(S.cutWordsOf);
  for (const row of T) for (const word of S.cutWordsOf(row)) assert.ok(union.includes(word), `"${word}" is drawn above the divider or on the live screen`);
  for (const row of streamed) assert.ok(!T.includes(row), 'the streamed rows are live rows nobody claims for the transcript');
});

test('(loss guard): one transcript prose row inside the table tail the live screen lacks -- no proof at all', () => {
  const extra = '  A prose row inside the table tail: the live screen never drew it.';
  const T = S.tableTranscript.slice(0, 9).concat([extra], S.tableTranscript.slice(9));
  const join = S.findJoin({ transcriptRows: T, painted: { from: 10, rows: [] }, liveRows: S.tableLive('Brewed') });
  assert.equal(join.kind, 'none', `cutting at table row 2 would lose "${extra.trim()}": the tail cut refuses`);
  assert.equal(join.cut, T.length, 'no cut: the transcript is drawn to its end');
});

test('(stale screen): the live rows are an OLDER part of the transcript -- no tail cut', () => {
  const stale = [
    '  │ 1   │ Alpha Service │ a1f3c9e27b │ A lightweight background service that polls incoming requests, │ Stable for months now, though the logging format │',
    '  │     │               │            │ and forwards them to the downstream handler for later review.  │ should be aligned with the neighboring teams.   │',
  ];
  assert.equal(S.tailWordCut(S.tableTranscript, stale), null, 'the live words begin above the transcript\'s tail');
  const join = S.findJoin({ transcriptRows: S.tableTranscript, painted: { from: 10, rows: [] }, liveRows: stale });
  assert.equal(join.kind, 'none');
  // (was: no-twin): the tail word cut refuses at its own loss guard -- the transcript rows
  // between the cut it would take and its end hold words this stale screen does not draw -- so the refusal names itself.
  assert.equal(join.reason, 'loss');
  assert.equal(join.hidden, 0);
});

test('a turn-end STATUS row carries NO words at all -- random verb, the terminal\'s own seconds -- while any other row keeps its words', () => {
  for (const row of ['✻ Worked for 18s · done 4:35 PM', '✻ Brewed for 16s · done 4:35 PM', '✻ Worked for 1m 5s · done 12:02 AM', '✻ Worked for 18s']) {
    assert.deepEqual(S.cutWordsOf(row), [], row);
  }
  assert.deepEqual(S.cutWordsOf('A row for 3 items'), ['A', 'row', 'for', '3', 'items'], 'no leading glyph: `row` stays');
  assert.deepEqual(S.cutWordsOf('⏺ Ran for 3 minutes'), ['⏺', 'Ran', 'for', '3', 'minutes'], 'the duration is in words: the whole row must be a status row');
  assert.deepEqual(S.cutWordsOf('• Waiting for 5 minutes'), ['•', 'Waiting', 'for', '5', 'minutes'], 'a bullet row is not a status row either');
});

// ---------------------------------------------------------------------------------------------------------------------------
// On a SHORT session the live screen opens with the CLI's own chrome --
// logo rows, the version, the model, the cwd, the auto-mode notice -- that the transcript never holds. A tail cut that always
// starts at live row 0 carries those foreign words into EVERY prefix, so wordCut's coverage walk (`need` ⊆ `held`) can never
// succeed and the join falls to none/no-twin. The prefix starts at the first KNOWN live row instead (one with words, all of them
// in the transcript window wordCut scans); `k` still counts from the live TOP, so findJoin's `run` keeps its meaning. Pure.
// ---------------------------------------------------------------------------------------------------------------------------

// The chrome the live screen opens with, a blank, then the prompt row and the answer.
S.bannerRows = [
  '▐▛███▛█   Example CLI v9.9.9',
  '▝▜██████▀  Example Model with medium effort · Example Plan',
  '▝▝   ▝▝   /tmp/example-project',
  '',
  "▎ Auto mode is now Example CLI's default permission mode.",
];
// The transcript: the prompt row, the table rows the live screen redraws, the closing sentence and the status row. (tableTranscript
// rows 0..5 -- its own prompt, its top rule and its table row 1 -- are NOT part of it: the live screen redraws none of them, so a
// transcript that held them could not be covered and the loss guard would refuse the cut.)
S.bannerTranscript = [bannerPrompt].concat(S.tableTranscript.slice(6));
// The live screen: chrome, a blank, the prompt row, the answer redrawn at another width (status row differs in verb AND seconds).
S.bannerLive = (verb = 'Brewed', dur = '16s') => S.bannerRows.concat(['', bannerPrompt], S.tableLive(verb, dur));
S.bannerBare = (verb = 'Brewed', dur = '16s') => [bannerPrompt].concat(S.tableLive(verb, dur));

test('the live screen opens with the CLI\'s own chrome the transcript never holds -- the tail cut starts at the first KNOWN row', () => {
  const t = S.tailWordCut(S.bannerTranscript, S.bannerLive());
  assert.deepEqual(t, { cut: 0, straddle: false, k: 17 }, 'the prefix starts at the prompt row (live row 6) and runs past the closing sentence (live row 16)');
  const join = S.findJoin({ transcriptRows: S.bannerTranscript, painted: { from: 10, rows: [] }, liveRows: S.bannerLive() });
  assert.equal(join.kind, 'proven', 'the chrome rows are not words of the transcript, so they cannot block the proof');
  assert.equal(join.by, 'words');
  assert.equal(join.cut, 0, 'the whole transcript is covered by the live rows');
  assert.equal(join.index, 10);
});

test('the loss guard still holds under a banner -- a transcript row the live rows lack refuses the cut', () => {
  const extra = '  A prose row between the cut and the end: the live screen never drew it.';
  const T = [bannerPrompt].concat(S.tableTranscript.slice(6, 10), [extra], S.tableTranscript.slice(10));
  assert.equal(S.tailWordCut(T, S.bannerLive()), null, `cutting would lose "${extra.trim()}"`);
  const join = S.findJoin({ transcriptRows: T, painted: { from: 10, rows: [] }, liveRows: S.bannerLive() });
  assert.equal(join.kind, 'none');
  // (was: no-twin): the refusal is the loss guard's own, named.
  assert.equal(join.reason, 'loss');
  assert.equal(join.hidden, 0);
});

test('no known row at all -- the live screen is chrome and nothing else -- no tail cut', () => {
  assert.equal(S.tailWordCut(S.bannerTranscript, S.bannerRows), null, 'every banner word is foreign to the transcript');
  const join = S.findJoin({ transcriptRows: S.bannerTranscript, painted: { from: 10, rows: [] }, liveRows: S.bannerRows });
  assert.equal(join.kind, 'none');
  // (was: no-twin): every banner row is transparent, so the tail word cut has no known live row to start from.
  assert.equal(join.reason, 'noknown');
  assert.equal(join.hidden, 0);
});

test('a live screen that starts with a known row is unchanged -- the chrome shifts `k` by its own length and nothing else', () => {
  const bare = S.tailWordCut(S.bannerTranscript, S.bannerBare());
  const chrome = S.tailWordCut(S.bannerTranscript, S.bannerLive());
  assert.deepEqual(bare, { cut: 0, straddle: false, k: 11 }, 'the expected answer, on live rows that already start with the prompt row');
  assert.deepEqual(chrome, { cut: 0, straddle: false, k: 17 });
  assert.equal(chrome.k - bare.k, 6, 'the six chrome rows above the prompt row, and only they, move `k`');
  assert.deepEqual(
    Object.assign({}, S.findJoin({ transcriptRows: S.bannerTranscript, painted: { from: 10, rows: [] }, liveRows: S.bannerBare() }), { run: 0 }),
    Object.assign({}, S.findJoin({ transcriptRows: S.bannerTranscript, painted: { from: 10, rows: [] }, liveRows: S.bannerLive() }), { run: 0 }),
    'same join, only the run differs',
  );
});

test('`seg` is retired as a painted field in the store, the reader, the seam, the client validator, the wire field and the route', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(S.__dirname, '..');
  for (const file of ['public/js/history-painted-rows.js', 'public/js/history-scroller.js', 'public/js/history-seam-rejoin.js', 'public/js/history-app-seam.js', 'public/js/state-sync-client.js', 'lib/state-sync/painted-frame-field.js', 'lib/api/painted-rows.js']) {
    const hits = fs.readFileSync(path.join(root, file), 'utf8').split('\n').map((line, i) => [i + 1, line]).filter(([, line]) => /\.seg\b|\bseg:|[?&]seg=|\{ seg\b/.test(line));
    assert.deepEqual(hits, [], file + ' still names a painted field `seg`');
  }
});

// Follow-up (split ownership): the case above is a real fs.readFileSync loop over six
// product files. This reader must therefore declare those reads, or the split entry's canonical
// input digest can omit their changes. The expected paths are parsed out of this file's own source with the
// repository's acorn -- a canned list could silently drift from what the loop actually reads.
test('(split ownership): the retired-`seg` reader declares exactly the files its own loop reads', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const acorn = require('acorn');
  const helperRel = 'packages/ctm/tests/history-painted-rows.test/init/02.js';
  const ownerRel = 'packages/ctm/tests/history-painted-rows.test.js';
  const controlRel = 'packages/ctm/server.js';
  const rootDir = path.join(__dirname, '..', '..', '..', '..', '..');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const helperSource = fs.readFileSync(__filename, 'utf8');
  const ownerSource = fs.readFileSync(path.join(__dirname, '..', '..', 'history-painted-rows.test.js'), 'utf8');

  // 1) recover the callback's `for (const file of [...])` array from the real source.
  const loopArrays = [];
  const collectLoops = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) collectLoops(child); return; }
    if (node.type === 'ForOfStatement' && node.right && node.right.type === 'ArrayExpression') loopArrays.push(node.right.elements.map((el) => el.value));
    for (const key of Object.keys(node)) { if (key !== 'type') collectLoops(node[key]); }
  };
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    const name = node.arguments && node.arguments[0] && node.arguments[0].type === 'Literal' ? node.arguments[0].value : '';
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier' && node.callee.name === 'test'
      && typeof name === 'string' && name.startsWith('`seg` is retired')) collectLoops(node.arguments[1]);
    for (const key of Object.keys(node)) { if (key !== 'type') walk(node[key]); }
  };
  walk(acorn.parse(helperSource, { ecmaVersion: 'latest', sourceType: 'script' }));
  assert.equal(loopArrays.length, 1, 'exactly one `seg` loop in this reader');
  const expected = loopArrays[0].map((rel) => `packages/ctm/${rel}`);
  assert.equal(expected.length, 7, 'the loop reads seven product files');
  assert.equal(new Set(expected).size, 7, 'the loop names no read target twice');

  // 2) a bounded synthetic owner -> helper graph. No Git, no buildGraph, no child process.
  const graph = {
    edges: new Map([[ownerRel, new Set([helperRel])], [helperRel, new Set()]]),
    readEdges: new Map(), readReverse: new Map(), execEdges: new Map(), execReverse: new Map(),
    reverse: new Map(), dynamicCounts: new Map(), scanErrors: new Map(),
  };
  const shas = new Map([[ownerRel, 'sha:owner'], [helperRel, 'sha:helper'], [controlRel, 'sha:control']]);
  for (const rel of expected) shas.set(rel, `sha:${rel}`);
  const asked = [];
  const readText = (rel) => {
    asked.push(rel);
    if (rel === helperRel) return helperSource;
    if (rel === ownerRel) return ownerSource;
    throw new Error(`unexpected digest source ${rel}`);
  };
  const opts = { graph, rootDir, blobShaOf: shas, readText, assetDigestFor: () => 'FIXED_ASSET_DIGEST', tier: 'unit', fileTimeoutMs: 60000, resourceClass: ['pure'] };
  const base = digestLib.digestForTest(ownerRel, opts);

  // 3) the declared reads are exactly the loop's targets, and the consulted text is exactly the
  // entry, this reader, and those targets: tools/test-input-digest.js reads each `source-read`
  // target's own text once to discover whether it is an A4 split entry (splitSectionPaths). Only
  // the entry and this reader carry a `// @test-inputs:` declaration; anything else readText is
  // handed is a new dependency this probe has not accounted for.
  assert.deepEqual(base.manifest.filter((row) => row[0] === 'source-read').map((row) => row[1]).sort(), [...expected].sort(), 'declared reads must be exactly the loop targets');
  assert.deepEqual([...new Set(asked)].sort(), [helperRel, ownerRel, ...expected].sort(), 'only the entry, this reader and its declared targets are consulted');
  assert.deepEqual(base.manifest.filter((row) => row[0] === 'asset'), [['asset', '', 'FIXED_ASSET_DIGEST']], 'the asset digest is fixed for this probe');
  assert.match(base.digest, /^[0-9a-f]{64}$/);

  // 4) each declared input changes the digest on its own; an unrelated tracked file does not.
  for (const rel of expected) {
    const mutated = new Map(shas);
    mutated.set(rel, 'sha:mutated');
    assert.notEqual(digestLib.digestForTest(ownerRel, { ...opts, blobShaOf: mutated }).digest, base.digest, `mutating ${rel} must change the entry digest`);
  }
  const control = new Map(shas);
  control.set(controlRel, 'sha:mutated');
  assert.equal(digestLib.digestForTest(ownerRel, { ...opts, blobShaOf: control }).digest, base.digest, 'an unrelated tracked file must not change the entry digest');
});

// ---- RowJoin.landingDiag (the unproven-landing diagnostics; pure) ----
// Grew the record to five keys (`why`, `lossAt`, `lossCls`). The older asserts below are about `dup`/`blk` alone, so they
// project the record through `db` rather than pasting the new fields into every call site.
{
const db = (diag) => ({ dup: diag.dup, blk: diag.blk });


const row = (i) => `transcript row ${String(i).padStart(3, '0')} long enough to carry words`;
const rowAt = (n) => Array.from({ length: n }, (_, i) => row(i));

test('landingDiag is a pure function on the frozen RowJoin export', () => {
  assert.equal(typeof S.RowJoin.landingDiag, 'function');
  const T = rowAt(10);
  const before = T.slice();
  const diag = S.RowJoin.landingDiag(T, [T[9]]);
  assert.deepEqual(Object.keys(diag), ['dup', 'blk', 'why', 'lossAt', 'lossCls'], 'two counts of what the landing shows and three naming the refusal: still no row text');
  assert.deepEqual(T, before, 'the inputs are never mutated');
});

test('three live rows that all appear in the tail window count as dup 3', () => {
  const T = rowAt(40);
  // The window is `T.slice(-(4 * 3 + 8))` = the last 20 rows; rows 30..32 sit inside it.
  assert.deepEqual(db(S.RowJoin.landingDiag(T, [T[30], T[31], T[32]])), { dup: 3, blk: 'other' });
});

test('a live row the transcript window does NOT hold adds nothing to dup; a screen that holds every tail row blocks nothing', () => {
  const T = rowAt(40);
  assert.deepEqual(db(S.RowJoin.landingDiag(T, [T[30], 'a live row the transcript never wrote, long enough'])), { dup: 1, blk: 'other' });
  // Every word of every tail-12 row is on the screen: nothing to report.
  const live = T.slice(28);
  assert.deepEqual(db(S.RowJoin.landingDiag(T, live)), { dup: 12, blk: '' });
});

test('a tail row `Ran 2 shell commands` the live screen does not hold blocks as `toolrun`', () => {
  const T = ['alpha row one', 'beta row two', '  Ran 2 shell commands'];
  assert.deepEqual(db(S.RowJoin.landingDiag(T, T.slice(0, 2))), { dup: 2, blk: 'toolrun' });
  assert.deepEqual(db(S.RowJoin.landingDiag(['  Ran 1 bash command'], [])), { dup: 0, blk: 'toolrun' }, 'singular, and bash');
});

test('a task-notification row and an MCP row (in tail order) block as `tasknote,mcp`', () => {
  const T = ['task notification: the agent finished its run', 'MCP tool result came back ok'];
  assert.deepEqual(db(S.RowJoin.landingDiag(T, [])), { dup: 0, blk: 'tasknote,mcp' });
  // The other MCP shape (a name and a call) is the same class, and the order is the tail's own.
  const U = ['MCP tool result came back ok', 'task notification: the agent finished its run'];
  assert.deepEqual(S.RowJoin.landingDiag(U, []).blk, 'mcp,tasknote');
  assert.equal(S.RowJoin.landingDiag(['⏺ Read: file.ts'], []).blk, 'mcp', 'the `<glyph> Name: arg` tool-call shape');
});

test('at most three classes, de-duplicated, first-seen order', () => {
  const T = [
    'task notification: one', 'task notification: two', // the same class twice: one entry
    'MCP tool result came back ok',
    'Compacted the conversation',
    'a plain row of text',
  ];
  assert.deepEqual(db(S.RowJoin.landingDiag(T, [])), { dup: 0, blk: 'tasknote,mcp,compact' }, 'the fourth class (other) is dropped');
  assert.deepEqual(db(S.RowJoin.landingDiag(['Compacted the conversation', 'a plain row of text'], [])), { dup: 0, blk: 'compact,other' });
  assert.deepEqual(db(S.RowJoin.landingDiag(['a plain row of text'], [])), { dup: 0, blk: 'other' });
});

test('a row with fewer than two cut words never counts toward dup', () => {
  const T = ['alpha beta gamma', 'word'];
  assert.deepEqual(db(S.RowJoin.landingDiag(T, ['alpha'])), { dup: 0, blk: 'other' }, 'one word in the transcript is not a repeat');
  assert.deepEqual(db(S.RowJoin.landingDiag(T, ['alpha beta'])), { dup: 1, blk: 'other' }, 'two words that are both there do count');
  assert.deepEqual(db(S.RowJoin.landingDiag(T, ['alpha beta gamma'])), { dup: 1, blk: 'other' });
  assert.deepEqual(db(S.RowJoin.landingDiag(['word', 'word'], ['word'])), { dup: 0, blk: '' }, 'nothing to block and nothing to repeat');
});

test('with `transcriptKinds`, `blk` names only the NON-evidence rows -- a text row the screen lacks is the transcript\'s own content, not a block', () => {
  const T = ['a plain row of text the screen does not hold', '  Ran 2 shell commands'];
  assert.deepEqual(db(S.RowJoin.landingDiag(T, [])), { dup: 0, blk: 'other,toolrun' }, 'no kinds: every tail row can name a class (today\'s answer)');
  assert.deepEqual(db(S.RowJoin.landingDiag(T, [], ['text', 'tool'])), { dup: 0, blk: 'toolrun' }, 'with kinds: only the tool row blocks');
  assert.equal(S.RowJoin.landingDiag(T, [], ['text', 'tool']).why, 'noknown', 'the refusal is still the word cut\'s own');
});

test('a cut word the live screen holds only PARTLY does not count, and blank rows never count', () => {
  const T = ['alpha beta gamma delta epsilon'];
  assert.deepEqual(S.RowJoin.landingDiag(T, ['alpha beta not-in-the-transcript']).dup, 0, 'one missing word is no repeat');
  assert.deepEqual(S.RowJoin.landingDiag(T, ['', '   ']).dup, 0, 'blank rows have no words');
  assert.deepEqual(S.RowJoin.landingDiag(T, ['', '   ']).blk, 'other', 'and block as the transcript tail they do not hold');
});

test('the window is tailWordCut\'s own -- transcript rows above it are not repeats', () => {
  const T = rowAt(40);
  const live = rowAt(3).map((r) => r.replace(/\d{3}/, '9XX')); // rows the transcript only has far above the window
  assert.deepEqual(S.RowJoin.landingDiag(T, live).dup, 0);
  assert.deepEqual(S.RowJoin.landingDiag(T, [T[39]]).dup, 1, 'the newest row is inside it');
});

test('empty inputs are the no-op they read as', () => {
  assert.deepEqual(db(S.RowJoin.landingDiag([], [])), { dup: 0, blk: '' });
  assert.deepEqual(db(S.RowJoin.landingDiag(undefined, undefined)), { dup: 0, blk: '' });
});

// ---- WHICH rule refused the word join at the transcript's end (recording only) ----
test('`noknown` -- no live row\'s words are in the transcript window, so tailWordCut has no start row', () => {
  const diag = S.RowJoin.landingDiag(['alpha beta gamma delta'], ['zeta eta theta']);
  assert.equal(diag.why, 'noknown', 'tailWordCut\'s `s < 0` early return');
  assert.equal(diag.lossAt, null, 'no loss-guard refusal to place');
  assert.equal(diag.lossCls, '');
});

test('`cover` -- a start row was found, but no prefix\'s words were ever covered by the window', () => {
  const diag = S.RowJoin.landingDiag(['alpha beta'], ['alpha beta alpha beta']);
  assert.equal(diag.why, 'cover', 'wordCut never reaches `r0`: the live screen holds each word twice, the transcript once');
  assert.equal(diag.lossAt, null);
  assert.equal(diag.lossCls, '');
});

test('`loss` -- coverage was reached and the loss guard is what refused, naming the row that would be lost', () => {
  const transcriptRows = ['alpha beta', 'Ran 2 shell commands'];
  const liveRows = ['alpha beta'];
  const diag = S.RowJoin.landingDiag(transcriptRows, liveRows);
  assert.equal(diag.why, 'loss');
  assert.equal(diag.lossAt, 1, 'rows from the transcript END to the refusing row (the last row is 1): the tail row itself');
  assert.equal(diag.lossCls, 'toolrun', 'and that row is a turn-end tool run');
  const joined = S.RowJoin.findJoin({ transcriptRows, painted: null, liveRows });
  assert.equal(joined.kind, 'none', 'the join\'s own answer is unchanged');
  // (was: no-twin): the join now reports the refusal the diagnostics already named.
  assert.equal(joined.reason, 'loss');
  assert.equal(joined.hidden, 0);
});

test('wordCut answers identically with and without a `why`, which stays `{}` on success', () => {
  const cases = [
    [['a b', 'g h i j', 'k', 'x y z'], 3, ['g h i j', 'k']], // success
    [['a b', 'g h i j', 'k', 'x y z'], 3, ['g h', 'k']], // straddle: also a success
    [['a b', 'g h i j', 'k', 'x y z'], 3, ['nothing of the sort']], // cover
    [['a b', 'g h i j', 'k', 'x y z'], 3, ['   ']], // nowords
    [['a b', 'g h', 'q', 'x y z'], 3, ['g h']], // loss
  ];
  for (const [T, firstT, liveTop] of cases) {
    const why = {};
    const answer = S.RowJoin.wordCut(T, firstT, liveTop);
    assert.deepEqual(S.RowJoin.wordCut(T, firstT, liveTop, why), answer, `wordCut is unchanged for ${JSON.stringify(liveTop)}`);
    if (answer) assert.deepEqual(why, {}, 'a success writes nothing');
    else assert.equal(typeof why.rule, 'string', 'a refusal names its rule');
  }
});

test('tailWordCut answers identically with and without a `why`, which stays `{}` on success', () => {
  const cases = [
    [['alpha beta gamma', 'delta epsilon'], ['delta epsilon']], // success
    [['alpha beta', 'Ran 2 shell commands'], ['alpha beta']], // loss
    [['alpha beta'], ['alpha beta alpha beta']], // cover
    [['alpha beta gamma delta'], ['zeta eta theta']], // noknown
  ];
  for (const [T, live] of cases) {
    const why = {};
    const answer = S.RowJoin.tailWordCut(T, live);
    assert.deepEqual(S.RowJoin.tailWordCut(T, live, why), answer, `tailWordCut is unchanged for ${JSON.stringify(live)}`);
    if (answer) assert.deepEqual(why, {}, 'a success writes nothing');
    else assert.equal(typeof why.rule, 'string', 'a refusal names its rule');
  }
});
}

// ---------------------------------------------------------------------------------------------------------------------------
// Claude's own LIVE chrome is a catalogue, not a guess. A live row matching a
// shape OBSERVED in a real capture contributes no words to any `need` set -- it is the terminal's own drawing, never the
// transcript's content -- so it can neither block a proof nor be counted as a row the transcript "already holds". It is applied
// to the LIVE side only: a transcript row's evidence comes from its server `kind`, and a prose row keeps owing its words
// there. One fixture row per pattern; the catalogue must not grow without one. Pure.
// ---------------------------------------------------------------------------------------------------------------------------

test('LIVE_CHROME names Claude\'s own live chrome -- one fixture row per observed pattern -- and never prose', () => {
  const chrome = [
    '  ⎿  Read b.txt (2 lines)', // the `⎿` tool-result row
    '  ⎿  Compacted (ctrl+o to see full summary)', // ... and its compact form
    '✻ Cooked for 1m 20s · done Wednesday 10:51 PM', // the `✻` turn-end row: a verb Claude picks, a duration, a weekday
    '✻ Compacted while idle, before the prompt cache expired', // ... and the idle compact notice
    '  Ran 3 shell commands', // the `<Verb> N <what>` count rows
    '  Called memda 2 times',
    '⏺ MCP task task0000 completed.', // the assistant\'s own MCP-task notification
    'Referenced file tasks/task00000.output',
    'Skills restored (alpha, beta, gamma)',
    '────────────────────', // a rule row
  ];
  for (const row of chrome) assert.equal(S.RowJoin.isLiveChrome(row), true, `chrome: ${JSON.stringify(row)}`);
  const content = [
    '⏺ The diff against main shows two files changed', // an assistant bullet: PROSE, and it stays evidence
    '❯ continue', // a prompt row
    '| Docs | done |', // a table row
    '  - a bullet about the reader',
    '  const x = 1;', // a code row
  ];
  for (const row of content) assert.equal(S.RowJoin.isLiveChrome(row), false, `not chrome: ${JSON.stringify(row)}`);
  assert.equal(typeof S.RowJoin.LIVE_CHROME, 'object', 'the catalogue travels on the frozen export');
  assert.equal(typeof S.RowJoin.isLiveChrome, 'function');
  assert.equal(S.RowJoin.isLiveChrome('\x1b[2m✻ Cooked for 2s\x1b[0m'), true, 'SGR is stripped first, like every other compare here');
});

// The live screen draws the paragraph's last four rows, then the MCP-task notification, then the transcript's last two
// rows. The notification's words are ALSO in the transcript (a text row near the top), so word-set transparency alone
// does NOT make it transparent -- only the catalogue does. Measured before the change, on this very fixture: none/loss, nothing hidden
// (the notification row drags wordCut's coverage walk up to the transcript's top, where the paragraph rows the screen never drew
// then trip the loss guard). The prose rows are drawn INDENTED as the terminal draws them: with byte-equal rows the four-row
// prefix IS a twin (proven/twin, cut 5) before and after the change, a path the catalogue never touches -- the word path is what a
// chrome row can block, and what this test pins.
test('a live chrome row whose words the transcript ALSO holds is transparent -- the join is proven by words', () => {
  const prose = (i) => `Prose row ${i}: the platform team shipped the change on time.`;
  const notif = '⏺ MCP task task0000 completed.';
  const T = [notif].concat(Array.from({ length: 8 }, (_, i) => prose(i)), [prose(8), prose(9)]);
  assert.equal(T.length, 11, 'the notification text row, the eight-row paragraph, the transcript\'s last two rows');
  const live = [4, 5, 6, 7].map((i) => `   ${prose(i)}`).concat([`   ${notif}`, `   ${prose(8)}`, `   ${prose(9)}`]);
  assert.deepEqual(S.cutWordsOf(T[0]), ['⏺', 'MCP', 'task', 'task0000', 'completed.'], 'the notification\'s words are the transcript\'s own text row, inside the window');
  assert.deepEqual(S.cutWordsOf(notif), S.cutWordsOf(T[0]), 'so the live row\'s words are all in the window: word-set transparency alone would keep it as evidence');
  const join = S.findJoin({ transcriptRows: T, transcriptKinds: T.map(() => 'text'), painted: { from: 0, rows: [] }, liveRows: live });
  assert.equal(join.kind, 'proven');
  assert.equal(join.by, 'words', 'no three-row run is shared byte for byte at this width: the proof is the words');
  assert.equal(join.verified, true);
  assert.equal(join.cut, T.indexOf(prose(4)), 'the transcript row of the first prose row the live screen draws');
  assert.equal(join.cut, 5);
  assert.equal(join.hidden, T.length - 5, 'the rows below the cut are exactly the ones the live screen redraws');
});

test('a live `✻` row the transcript also holds is no `dup` -- and cutWordsOf of that row is unchanged', () => {
  const status = '✻ Cooked for 1m 20s · done Wednesday 10:51 PM';
  // The status-row drop is NOT edited by this change: a weekday is not the `· done 4:35 PM` shape, so this row keeps its ten words
  // (today's value, pinned). It still protects an older host's TRANSCRIPT side, which has no kinds.
  assert.deepEqual(S.cutWordsOf(status), ['✻', 'Cooked', 'for', '1m', '20s', '·', 'done', 'Wednesday', '10:51', 'PM']);
  const T = Array.from({ length: 10 }, (_, i) => `transcript row ${String(i).padStart(3, '0')} long enough to carry words`).concat([status]);
  const diag = S.RowJoin.landingDiag(T, [status], T.map(() => 'text'));
  assert.equal(diag.dup, 0, 'the `✻` row is chrome: it is never a row the transcript window already holds (was 1 before the change)');
  assert.equal(S.RowJoin.landingDiag(T, [status]).dup, 0, 'and the same without provenance: the catalogue is not gated on kinds');
  assert.equal(S.RowJoin.landingDiag(T, [status], T.map(() => 'text')).blk, '', 'nothing else is on the screen to block');
});

// --- Codex prompt header row ---------------------------------------------------------------------------------------
// Codex's pinned prompt header row is PRESENTATION-ONLY, never content. When the
// user's prompt has scrolled above the viewport the Codex TUI pins exactly ONE row at the very top of the transcript view -- `› `
// (U+203A then a space) followed by that prompt, whitespace-collapsed and truncated with `…` -- and its own comment says the
// header "is never transcript content" (codex-rs/tui/src/transcript_view/prompt_header.rs). CTM's recorder infers pins from motion
// and reported `ref.pinned` 0 on the field screen, so the row arrived as live row 0 and the join took it
// for the first known CONTENT row: it owed the prompt's words, its coverage walk landed on the transcript's OWN prompt row, and
// the loss guard then refused over the rows between the two that the screen never drew -- none/loss, and the reader drew five
// rows twice. Live row 0 in that shape is treated as a BLANK row, in `findJoin` and in `landingDiag` alike -- index 0 only,
// live side only. Transcript rows are untouched, a `› ` row further down keeps its words, and Claude is unaffected (its prompt
// glyph is `❯`, U+276F, never U+203A). The fixtures below are invented prose.
{
const HDR_PROMPT = 'explain how the seam proof join decides where the live screen begins';
const HDR_HEADER = '› ' + HDR_PROMPT; // the pinned header as the TUI draws it
const HDR_COMMENTARY = '• the commentary row the transcript keeps and the screen has scrolled past';
const HDR_ANSWER = Array.from({ length: 8 }, (_, i) => `answer row ${i} carrying its own distinct words number ${i}`);
// The transcript: the prompt row, a blank, the commentary row, a blank, then the answer.
const HDR_TRANSCRIPT = [HDR_HEADER, '', HDR_COMMENTARY, ''].concat(HDR_ANSWER);
const HDR_KINDS = ['prompt', 'blank', 'text', 'blank'].concat(HDR_ANSWER.map(() => 'text'));
const HDR_ANSWER_AT = 4; // the answer's first transcript row; the rows above it are the prompt, two blanks and the commentary
// The screen draws the answer rows INDENTED, as CTM draws rows the Codex TUI drew at another width: no three-row run is byte-equal,
// so there is no twin and the join must go by WORDS -- exactly the path the header row poisons, and the path this rule frees.
const hdrLive = (first) => [first].concat(HDR_ANSWER.map((row) => '  ' + row));
const hdrJoin = (liveRows) => S.findJoin({ transcriptRows: HDR_TRANSCRIPT, transcriptKinds: HDR_KINDS, painted: { from: 0, rows: [] }, liveRows });
const hdrDiag = (liveRows) => S.RowJoin.landingDiag(HDR_TRANSCRIPT, liveRows, HDR_KINDS);

test('the prompt words in a live row 0 that is NOT the header refuse with none/loss -- the header row proves', () => {
  // The control is the bug itself, run through the same code: a live row 0 the transcript window holds. `›` is one of the
  // transcript prompt row's own words, so word-set transparency keeps the row as a known one -- the shape the fix has to recognise. (The control is
  // NOT `> ` + the prompt: `>` is a word no transcript row holds, so word-set transparency would make that row transparent and the refusal would
  // vanish for a reason that has nothing to do with the header.)
  const control = hdrJoin(hdrLive(HDR_PROMPT));
  assert.equal(control.kind, 'none', 'no proof without the rule');
  assert.equal(control.reason, 'loss', 'the loss guard: the commentary row the screen never drew would be cut away');
  assert.equal(control.verified, false, 'a refusal is never verified');
  assert.equal(control.hidden, 0);
  assert.equal(hdrDiag(hdrLive(HDR_PROMPT)).why, 'loss', 'and the beacon names the same refusal');

  const join = hdrJoin(hdrLive(HDR_HEADER));
  assert.ok(join.kind === 'proven' || join.kind === 'overlap', `a proof, not a refusal: ${JSON.stringify(join)}`);
  assert.equal(join.verified, true);
  assert.equal(join.by, 'words', 'the header row is blank, so the live screen\'s words begin at the answer');
  assert.equal(join.cut, HDR_ANSWER_AT, 'the join cuts at the answer\'s first transcript row');
  assert.equal(join.hidden, HDR_TRANSCRIPT.length - HDR_ANSWER_AT, '`hidden` is prove()\'s own count: T.length - cut');
  assert.equal(hdrDiag(hdrLive(HDR_HEADER)).why, 'cut', 'and the landing joins, so the beacon records no refusal at all');
});

test('a header row 0 above the transcript\'s own rows still proves -- transparency removes no proof the others make', () => {
  // The commentary row and the answer exactly as the transcript holds them, with the header pinned above: the words still meet.
  const live = [HDR_HEADER, HDR_COMMENTARY, ''].concat(HDR_ANSWER);
  const join = hdrJoin(live);
  assert.equal(join.kind, 'proven');
  assert.equal(join.verified, true, 'a wordless row owes nothing and can hide nothing, so it cannot block this proof');
  assert.equal(join.cut, 2, 'the commentary row, the transcript\'s first row the screen draws below the header');
  assert.equal(join.hidden, HDR_TRANSCRIPT.length - 2);
  // Nothing below the cut is hidden either: every word of every transcript row from the cut down is on the live screen.
  const shown = new Set(live.flatMap(S.cutWordsOf));
  for (const word of HDR_TRANSCRIPT.slice(join.cut).flatMap(S.cutWordsOf)) assert.ok(shown.has(word), `the screen draws ${word}`);
});

test('landingDiag does not count the header row -- its words are the transcript\'s own, and `dup` is one lower', () => {
  // Every word of the header row is a word of the transcript window (the prompt row itself), so word-set transparency alone counts it, as it counts
  // the control; only the header-row rule stops it.
  const window = HDR_TRANSCRIPT.flatMap(S.cutWordsOf);
  for (const word of S.cutWordsOf(HDR_HEADER)) assert.ok(window.includes(word), `the window holds ${word}`);
  const control = hdrDiag(hdrLive(HDR_PROMPT));
  const header = hdrDiag(hdrLive(HDR_HEADER));
  assert.equal(header.dup, HDR_ANSWER.length, 'only the answer rows are rows the transcript already holds');
  assert.equal(control.dup, HDR_ANSWER.length + 1, 'the control\'s row 0 is a repeat: the same words as the transcript prompt row');
  assert.equal(header.dup, control.dup - 1, 'the header row is one row fewer');
});

test('index 0 only -- a `› ` row at index 1 or later keeps its words', () => {
  const stray = 'a live row the transcript never wrote, long enough to carry words';
  const below = hdrDiag([stray, HDR_HEADER]);
  assert.equal(below.dup, 1, 'the `› ` row at index 1 is content: the transcript prompt row\'s words are on the screen, so it counts');
  assert.equal(hdrDiag([HDR_HEADER]).dup, 0, 'the same row at index 0 is the header and counts for nothing');
});

test('the header constant is exported and marks U+203A at column 0 only', () => {
  assert.ok(S.RowJoin.CODEX_PROMPT_HEADER instanceof RegExp, 'the constant travels on the frozen export');
  assert.equal(S.RowJoin.CODEX_PROMPT_HEADER.test(HDR_HEADER), true);
  assert.equal(S.RowJoin.CODEX_PROMPT_HEADER.test('> ' + HDR_PROMPT), false, 'the shell glyph is not the header');
  assert.equal(S.RowJoin.CODEX_PROMPT_HEADER.test('❯ ' + HDR_PROMPT), false, 'Claude\'s prompt glyph (U+276F) never matches: a Claude screen is unaffected');
  assert.equal(S.RowJoin.CODEX_PROMPT_HEADER.test('  ' + HDR_HEADER), false, 'anchored: the TUI pins the row at column 0');
  assert.equal(S.RowJoin.CODEX_PROMPT_HEADER.test(HDR_PROMPT + ' › ' + HDR_PROMPT), false, 'and not a row that merely holds the glyph later on');
  // The row is compared stripped, like every other row here: SGR and trailing blanks come off first.
  assert.equal(hdrDiag(['\x1b[2m' + HDR_HEADER + '\x1b[0m  ']).dup, 0, 'an SGR-wrapped header is the header');
  assert.equal(hdrJoin(hdrLive('\x1b[2m' + HDR_HEADER + '\x1b[0m  ')).cut, HDR_ANSWER_AT, 'and it proves just the same');
});
}
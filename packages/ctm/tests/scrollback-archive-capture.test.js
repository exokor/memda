'use strict';
// Instrument -- never change -- the blank-trim burst in lib/scrollback-archive-capture.js.
// A real @xterm/headless Terminal (same pattern as tests/xterm-resize-invariant.test.js and
// tests/state-sync-grid-extract.test.js) drives onTrim through its genuinely private hook;
// this is not a fake-xterm stub, since the module's own header note requires the
// real private API to be exercised, not simulated.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const { attachCapture } = require('../lib/scrollback-archive-capture');
const { classifyRuns, quarantinedGaps, mergeGapsWithQuarantine, COMPOSE_SGR } = require('../lib/scrollback-archive-quarantine');

function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

function fakeArchive() {
  const rows = [];
  return { rows, append(sessionId, batch) { for (const row of batch) rows.push(row); }, bounds() { return Promise.resolve(null); } };
}

function fakeArchiveAt(lastRow) {
  const archive = fakeArchive();
  archive.bounds = () => Promise.resolve({ lastRow });
  return archive;
}

function blankLines(n) {
  return '\r\n'.repeat(n);
}

test('250 consecutive blank trims through onTrim fire exactly one diag, trigger onTrim, blankRows >= 200', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const diags = [];
  attachCapture(term, 'sess-a', fakeArchive(), {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await write(term, blankLines(250));
  term.dispose();
  assert.equal(diags.length, 1);
  assert.equal(diags[0].event, 'scrollback-archive-blank-burst');
  assert.equal(diags[0].details.trigger, 'onTrim');
  assert.ok(diags[0].details.blankRows >= 200, `expected blankRows >= 200, got ${diags[0].details.blankRows}`);
  assert.equal(diags[0].details.sessionId, 'sess-a');
  assert.ok(Number.isFinite(diags[0].details.msSinceAttach));
  assert.equal(diags[0].details.cols, 10);
});

test('199 consecutive blank trims never reach the threshold -- no diag', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const diags = [];
  attachCapture(term, 'sess-b', fakeArchive(), {
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, blankLines(199));
  term.dispose();
  assert.equal(diags.length, 0);
});

test('250 blank trims with one non-blank row in the middle never reaches the threshold -- no diag', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const diags = [];
  attachCapture(term, 'sess-c', fakeArchive(), {
    recordDiagnostic: (event, details) => diags.push(details),
  });
  const lines = Array.from({ length: 250 }, (_, i) => (i === 125 ? 'x\r\n' : '\r\n')).join('');
  await write(term, lines);
  term.dispose();
  assert.equal(diags.length, 0);
});

test('captureBulkTrim of 250 blank rows fires one diag with trigger captureBulkTrim', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 1000, allowProposedApi: true });
  const diags = [];
  const handle = attachCapture(term, 'sess-d', fakeArchive(), {
    recordDiagnostic: (event, details) => diags.push(details),
  });
  // Fill the (large) scrollback with 260 blank rows without any eviction, then bulk-trim
  // 250 of them directly -- mirrors lib/headless-term-service.js's _shrinkMirrorStep caller.
  await write(term, blankLines(260));
  const archived = handle.captureBulkTrim(250);
  term.dispose();
  assert.equal(archived, 250);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].trigger, 'captureBulkTrim');
  assert.ok(diags[0].blankRows >= 200);
});

test('noteOutputTail keeps only the last 3 CSI final bytes fed through it, and the diag carries them', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const diags = [];
  const handle = attachCapture(term, 'sess-e', fakeArchive(), {
    recordDiagnostic: (event, details) => diags.push(details),
  });
  handle.noteOutputTail('\x1b[2J\x1b[3J\x1b[1;1H\x1b[?25l');
  await write(term, blankLines(250));
  term.dispose();
  assert.equal(diags.length, 1);
  assert.deepEqual(diags[0].lastCsi, ['J', 'H', 'l']);
});

test('a non-blank row after a burst has been emitted resets the streak so a second burst fires again', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const diags = [];
  attachCapture(term, 'sess-f', fakeArchive(), {
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, blankLines(250));
  await write(term, 'x\r\n');
  await write(term, blankLines(250));
  term.dispose();
  assert.equal(diags.length, 2);
});

test('with enabled:false (archive off), noteOutputTail is a harmless no-op', () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const handle = attachCapture(term, 'sess-g', fakeArchive(), { enabled: false });
  assert.doesNotThrow(() => handle.noteOutputTail('\x1b[2J'));
  term.dispose();
});

test('no capture behavior change -- archived rows and their content are unaffected by the diag instrumentation', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const archive = fakeArchive();
  attachCapture(term, 'sess-h', archive, {
    recordDiagnostic: () => { throw new Error('recordDiagnostic must never affect capture'); },
  });
  await write(term, blankLines(250));
  term.dispose();
  // Every trimmed row is still archived exactly as before -- diag failures are swallowed.
  assert.ok(archive.rows.length > 0);
  assert.ok(archive.rows.every((row) => row.a === ''));
});

// The seed-replay (isSuppressed()) branches of onTrim
// and captureBulkTrim must count the WHOLE suppressed range per call (not one per
// invocation) and sample 3 rows (first/middle/last) instead of hard-coding blank.

test('captureBulkTrim(250) while suppressed, all blank, fires one diag: trigger seed-replay, blankRows 250, sampleBlank 3, assumedBlank true', async () => {
  // Large scrollback, well under capacity -- nothing evicts on write, so buffer.normal's
  // indices line up 1:1 with write order and captureBulkTrim's own suppressed check runs
  // BEFORE anything is dropped (content is still fully present and correctly sampled,
  // unlike a bulk options.scrollback trim -- see the code comment on onTrim's own branch).
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 1000, allowProposedApi: true });
  const diags = [];
  const handle = attachCapture(term, 'sess-i', fakeArchive(), {
    isSuppressed: () => true,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, blankLines(260));
  const archived = handle.captureBulkTrim(250);
  term.dispose();
  assert.equal(archived, 0); // suppressed: nothing archived, exactly like onTrim's own branch
  assert.equal(diags.length, 1);
  assert.equal(diags[0].trigger, 'seed-replay');
  assert.equal(diags[0].blankRows, 250);
  assert.equal(diags[0].sampleBlank, 3);
  assert.equal(diags[0].assumedBlank, true);
});

test('captureBulkTrim(250) while suppressed with the sampled middle row non-blank fires no diag', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 1000, allowProposedApi: true });
  const diags = [];
  const handle = attachCapture(term, 'sess-j', fakeArchive(), {
    isSuppressed: () => true,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  // captureBulkTrim(250) samples buffer indices [1, 125, 250] (firstIndex=1, per the file's
  // own "rows [1, n]" convention) -- put the marker at buffer index 125 (the 126th write,
  // 0-indexed), the sample's middle position.
  const lines = Array.from({ length: 260 }, (_, i) => (i === 125 ? 'x\r\n' : '\r\n')).join('');
  await write(term, lines);
  const archived = handle.captureBulkTrim(250);
  term.dispose();
  assert.equal(archived, 0);
  assert.equal(diags.length, 0);
});

test('onTrim under a real suppressed seed-replay write (250 blank rows) fires one diag: trigger seed-replay, sampleBlank 3, assumedBlank true', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const diags = [];
  let suppressed = false;
  attachCapture(term, 'sess-k', fakeArchive(), {
    isSuppressed: () => suppressed,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  suppressed = true;
  await write(term, blankLines(250));
  term.dispose();
  assert.equal(diags.length, 1);
  assert.equal(diags[0].trigger, 'seed-replay');
  assert.ok(diags[0].blankRows >= 200, `expected blankRows >= 200, got ${diags[0].blankRows}`);
  assert.equal(diags[0].sampleBlank, 3);
  assert.equal(diags[0].assumedBlank, true);
});

// Rewritten to replay a seeded stream: a seeded replay fires
// onTrim once PER ROW, so the original "3-row sample per call" was three getLine()+serializeRow
// reads per trimmed row -- ~234,000 reads on a 12 MB restore seed, pushing the PTY spawn from
// <3 s to ~9.5 s (tests-integration/host-large-seed-spawn-latency.test.js, which passed on
// main and failed on this branch). The suppressed path is the restore-storm path the ruling
// ruling explicitly kept O(1)-per-burst, so the contract is now: no buffer read until a
// burst-sized run (200 rows) has been dropped, one 3-row sample per such run, and NO reads at
// all once the burst has been reported. A single non-blank row inside a suppressed blank run
// can therefore go unsampled -- which is why the diag already says `assumedBlank: true` and
// carries `sampleBlank`. Pre-fix numbers for this exact test: 1000 blank trims = 3000 reads.
test('a suppressed seed-replay samples the buffer at most 3 reads per 200 dropped rows and never after the burst is reported', async () => {
  const term = new Terminal({ cols: 10, rows: 5, scrollback: 5, allowProposedApi: true });
  const diags = [];
  let suppressed = false;
  attachCapture(term, 'sess-l', fakeArchive(), {
    isSuppressed: () => suppressed,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  // Count every buffer read the capture makes through the public API it uses.
  const view = term.buffer.normal;
  const realGetLine = view.getLine.bind(view);
  let reads = 0;
  view.getLine = (i) => { reads += 1; return realGetLine(i); };
  assert.strictEqual(term.buffer.normal, view, 'xterm hands back the same BufferApiView instance');

  suppressed = true;
  await write(term, blankLines(1000));
  assert.equal(diags.length, 1, 'one burst for 1000 suppressed blank rows');
  assert.equal(diags[0].trigger, 'seed-replay');
  assert.equal(diags[0].assumedBlank, true);
  assert.equal(diags[0].sampleBlank, 3, 'the one sample really read 3 rows (so `reads` below is not vacuous)');
  assert.ok(diags[0].blankRows >= 200, `blankRows ${diags[0].blankRows}`);
  assert.equal(reads, 3, `exactly one 3-row sample -- got ${reads}`);
  assert.ok(reads <= 3, `one 3-row sample fires the burst, then no reads at all -- got ${reads}`);

  // A non-blank run resets and re-arms; reads stay bounded by 3 per 200 rows (pre-fix: 3 per row).
  const before = reads;
  const rows = 1000;
  await write(term, Array.from({ length: rows }, () => 'x\r\n').join(''));
  assert.equal(diags.length, 1, 'non-blank rows never fire a burst');
  assert.ok(reads - before <= 3 * Math.ceil(rows / 200),
    `at most 3 reads per 200 suppressed rows -- got ${reads - before} for ${rows} rows`);
  term.dispose();
});

test('clear-scrollback archives the real normal-buffer rows before ED(3) trims them', async () => {
  const term = new Terminal({ cols: 203, rows: 47, scrollback: 2000, allowProposedApi: true });
  const archive = fakeArchiveAt(100);
  const diags = [];
  const handle = attachCapture(term, 'clear-before-trim', archive, {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await handle.ready;
  await write(term, Array.from({ length: 1025 }, (_, i) => `ROW ${i}`).join('\r\n'));
  assert.equal(term.buffer.normal.baseY, 978, 'fixture reaches the real clear-scrollback trim count');

  await write(term, '\x1b[2J\x1b[3J\x1b[H\x1b[?25h\x1b[?25l');
  term.dispose();

  assert.deepEqual(
    archive.rows.map(({ r, a }) => ({ r, a })),
    Array.from({ length: 977 }, (_, i) => ({ r: 101 + i, a: `ROW ${1 + i}` })),
    'ED(3) must archive pre-trim rows [1, baseY) rather than post-trim blank/undefined rows',
  );
  assert.equal(handle.getArchiveCursor().nextAbsRow, null, 'the retained viewport seam is unavailable until a later normal trim captures it');
  assert.equal(diags.length, 0, 'happy-path ED(3) capture must not emit an unavailable diag');
});

test('clear-scrollback captures a rewritten retained frontier at its first settled normal scroll', async () => {
  const term = new Terminal({ cols: 20, rows: 3, scrollback: 20, allowProposedApi: true });
  const archive = fakeArchiveAt(10);
  const diags = [];
  const handle = attachCapture(term, 'clear-frontier', archive, {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await handle.ready;
  await write(term, 'A\r\nB\r\nC\r\nD\r\nE');
  await write(term, '\x1b[3J\x1b[HNEW');
  await write(term, '\r\nX\r\nY\r\nZ');
  term.dispose();
  assert.deepEqual(archive.rows.map(({ r, a }) => ({ r, a })), [
    { r: 11, a: 'B' }, { r: 12, a: 'NEW' },
  ]);
  assert.equal(diags.length, 0, 'happy-path ED(3) capture must not emit an unavailable diag');
});

test('split CSI ED(3) captures rows before the parser completes the clear', async () => {
  const term = new Terminal({ cols: 20, rows: 3, scrollback: 20, allowProposedApi: true });
  const archive = fakeArchiveAt(0);
  const diags = [];
  const handle = attachCapture(term, 'split-ed3', archive, {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await handle.ready;
  await write(term, 'A\r\nB\r\nC\r\nD\r\nE');
  await write(term, '\x1b['); await write(term, '3J'); term.dispose();
  assert.deepEqual(archive.rows.map((r) => r.a), ['B']);
  assert.equal(diags.length, 0, 'happy-path ED(3) capture must not emit an unavailable diag');
});

test('ED(3) in alternate buffer leaves populated normal archive and cursor unchanged', async () => {
  const term = new Terminal({ cols: 20, rows: 3, scrollback: 20, allowProposedApi: true });
  const archive = fakeArchiveAt(0);
  const diags = [];
  const handle = attachCapture(term, 'alt-ed3', archive, {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await handle.ready;
  await write(term, 'A\r\nB\r\nC\r\nD\r\nE'); const before = handle.getArchiveCursor();
  await write(term, '\x1b[?1049h\x1b[3J\x1b[?1049l'); term.dispose();
  assert.deepEqual(handle.getArchiveCursor(), before); assert.deepEqual(archive.rows, []);
  assert.equal(diags.length, 0, 'happy-path ED(3) capture must not emit an unavailable diag');
});

test('suppressed seeded ED(3) archives nothing and does not advance the cursor', async () => {
  const term = new Terminal({ cols: 20, rows: 3, scrollback: 20, allowProposedApi: true }); let suppressed = true;
  const archive = fakeArchiveAt(10);
  const diags = [];
  const handle = attachCapture(term, 'seed-ed3', archive, {
    isSuppressed: () => suppressed,
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await handle.ready;
  await write(term, 'A\r\nB\r\nC\r\nD\r\nE\x1b[3J'); suppressed = false; term.dispose();
  assert.equal(archive.rows.length, 0); assert.equal(handle.getArchiveCursor().nextAbsRow, 11);
  assert.equal(diags.length, 0, 'happy-path ED(3) capture must not emit an unavailable diag');
});

test('repeated ED(3) captures each rewritten frontier once with contiguous ids', async () => {
  const term = new Terminal({ cols: 20, rows: 3, scrollback: 20, allowProposedApi: true });
  const archive = fakeArchiveAt(10);
  const diags = [];
  const handle = attachCapture(term, 'repeat-ed3', archive, {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await handle.ready;
  await write(term, 'A\r\nB\r\nC\r\nD\r\nE\x1b[3J\x1b[3J\x1b[HFIRST\r\nX\r\nY\r\nZ');
  await write(term, '\x1b[3J\x1b[HSECOND\r\nP\r\nQ\r\nR'); term.dispose();
  assert.deepEqual(archive.rows.map(({ r, a }) => ({ r, a })), [{ r: 11, a: 'B' }, { r: 12, a: 'FIRST' }, { r: 13, a: 'SECOND' }]);
  assert.equal(diags.length, 0, 'happy-path ED(3) capture must not emit an unavailable diag');
});

test('missing pre-clear line makes capture unavailable instead of archiving a false blank', async () => {
  const term = new Terminal({ cols: 20, rows: 3, scrollback: 20, allowProposedApi: true });
  const archive = fakeArchiveAt(10);
  const diags = [];
  const handle = attachCapture(term, 'missing-ed3', archive, {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await handle.ready;
  await write(term, 'A\r\nB\r\nC\r\nD\r\nE'); const normal = term.buffer.normal; const getLine = normal.getLine.bind(normal);
  normal.getLine = (i) => (i === 1 ? undefined : getLine(i)); await write(term, '\x1b[3J'); term.dispose();
  assert.equal(handle.getArchiveCursor().nextAbsRow, null); assert.ok(!archive.rows.some((row) => row.a === ''));
  assert.equal(diags.length, 1, 'one diag on the first flip to unavailable');
  assert.equal(diags[0].event, 'scrollback-archive-clear-unavailable');
  assert.equal(diags[0].details.reason, 'missing-line');
  assert.ok(diags[0].details.rows > 0);
});

test('a second clear-scrollback anomaly on an already-unavailable attachment does not emit a second diag', async () => {
  const term = new Terminal({ cols: 20, rows: 3, scrollback: 20, allowProposedApi: true });
  const archive = fakeArchiveAt(10);
  const diags = [];
  attachCapture(term, 'missing-ed3-twice', archive, {
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await write(term, 'A\r\nB\r\nC\r\nD\r\nE');
  const normal = term.buffer.normal;
  const getLine = normal.getLine.bind(normal);
  normal.getLine = (i) => (i === 1 ? undefined : getLine(i));
  await write(term, '\x1b[3J');
  // The first ED(3) already flipped this attachment unavailable and emitted one diag. A
  // second ED(3) clear on the same (still-unavailable) attachment must not emit again.
  await write(term, 'F\r\nG\r\nH\r\nI\r\nJ\x1b[3J');
  term.dispose();
  assert.equal(diags.length, 1, 'the first flip to unavailable emits one diag; a later anomaly on the same attachment must not emit again');
});

// Pure
// classifier truth table for lib/scrollback-archive-quarantine.js. classifyRuns()
// takes {r,t,c,a,w} rows (any order) and returns maximal [minRun, ...) runs
// matching either signature; a run matching both is 'blank-burst' (the narrower,
// older incident).
const CUTOFF = 1790245925000; // the same quarantine cutoff bin/scrollback-archive-quarantine.js hard-codes

function composeRow(r, t = CUTOFF - 1000) {
  return { r, t, c: 80, a: '\x1b[1m\x1b[32mhello\x1b[0m' };
}
function blankRow(r, t = CUTOFF - 1000) {
  return { r, t, c: 80, a: '' };
}
function blankButComposeSgrRow(r, t = CUTOFF - 1000) {
  return { r, t, c: 80, a: '\x1b[0m' }; // blank text, but the SGR IS in COMPOSE_SGR
}
function cleanBashRow(r, t = CUTOFF - 1000) {
  const colors = [31, 33, 35, 90, 36, 34, 92, 95]; // deliberately NOT a subset of COMPOSE_SGR
  return { r, t, c: 80, a: `\x1b[${colors[r % colors.length]}mline ${r}\x1b[0m` };
}

test('classifyRuns finds a >=50-row compose run (narrow SGR vocabulary, low t-diversity, before cutoff)', () => {
  const rows = [];
  for (let i = 0; i < 60; i += 1) rows.push(composeRow(i, i < 30 ? CUTOFF - 2000 : CUTOFF - 1000));
  const runs = classifyRuns(rows, { composeCutoffMs: CUTOFF });
  assert.deepEqual(runs, [{ from: 0, to: 59, reason: 'compose' }]);
});

test('classifyRuns finds a >=50-row blank-burst run (text empty after SGR strip)', () => {
  const rows = [];
  for (let i = 0; i < 55; i += 1) rows.push(blankRow(i));
  const runs = classifyRuns(rows, { composeCutoffMs: CUTOFF });
  assert.deepEqual(runs, [{ from: 0, to: 54, reason: 'blank-burst' }]);
});

test('a run satisfying both signatures (blank text, compose-eligible SGR) classifies as blank-burst', () => {
  const rows = [];
  for (let i = 0; i < 60; i += 1) rows.push(blankButComposeSgrRow(i));
  const runs = classifyRuns(rows, { composeCutoffMs: CUTOFF });
  assert.deepEqual(runs, [{ from: 0, to: 59, reason: 'blank-burst' }]);
});

test('a run shorter than minRun (50) is never reported', () => {
  const rows = [];
  for (let i = 0; i < 49; i += 1) rows.push(blankRow(i));
  assert.deepEqual(classifyRuns(rows, { composeCutoffMs: CUTOFF }), []);
});

test('rows timestamped at or after the compose cutoff are never classified compose', () => {
  const rows = [];
  for (let i = 0; i < 60; i += 1) rows.push(composeRow(i, CUTOFF + 1000));
  assert.deepEqual(classifyRuns(rows, { composeCutoffMs: CUTOFF }), []);
});

test('a clean bash shard (varied SGR outside COMPOSE_SGR, varied t, real text) yields no runs', () => {
  const rows = [];
  for (let i = 0; i < 300; i += 1) rows.push(cleanBashRow(i, CUTOFF - 1000 + i * 37));
  assert.deepEqual(classifyRuns(rows, { composeCutoffMs: CUTOFF }), []);
});

test('COMPOSE_SGR is frozen and matches the measured session c0de000f vocabulary', () => {
  assert.ok(Object.isFrozen(COMPOSE_SGR));
  assert.deepEqual([...COMPOSE_SGR].sort(), ['\x1b[0m', '\x1b[1;2m', '\x1b[1;36m', '\x1b[1m', '\x1b[32m', '\x1b[38;5;244m'].sort());
});

test('quarantinedGaps() reads index.json quarantined[] into {from,to,reason}, sorted, missing/malformed entries dropped', () => {
  const idx = {
    shards: {},
    quarantined: [
      { from: 500, to: 600, reason: 'blank-burst', shard: '20260924T02', at: 1 },
      { from: 100, to: 200, reason: 'compose', shard: '20260924T01', at: 1 },
      { from: 10, to: 20 }, // no reason -- dropped
      { reason: 'compose' }, // no from/to -- dropped
    ],
  };
  assert.deepEqual(quarantinedGaps(idx), [
    { from: 100, to: 200, reason: 'compose' },
    { from: 500, to: 600, reason: 'blank-burst' },
  ]);
});

test('quarantinedGaps() is empty when index.json carries no quarantined[]', () => {
  assert.deepEqual(quarantinedGaps({ shards: {} }), []);
  assert.deepEqual(quarantinedGaps({}), []);
});

test('mergeGapsWithQuarantine clips a quarantined range to the request window and tags it with reason, without duplicating the same range as a reasonless gap', () => {
  const idx = { shards: {}, quarantined: [{ from: 90, to: 150, reason: 'compose', shard: 's', at: 1 }] };
  // The row-continuity scan independently reports the SAME physically-absent range as
  // reasonless, already clipped to the request window (100-140) the way read() builds
  // its own `gaps` array -- merge must not emit that range twice.
  const reasonlessGaps = [{ from: 100, to: 140 }];
  const merged = mergeGapsWithQuarantine(reasonlessGaps, idx, 100, 140);
  assert.deepEqual(merged, [{ from: 100, to: 140, reason: 'compose' }]);
});

test('mergeGapsWithQuarantine keeps a reasonless gap unchanged when it does not overlap any quarantined range', () => {
  const idx = { shards: {}, quarantined: [{ from: 500, to: 600, reason: 'blank-burst', shard: 's', at: 1 }] };
  const merged = mergeGapsWithQuarantine([{ from: 10, to: 20 }], idx, 0, 1000);
  assert.deepEqual(merged, [{ from: 10, to: 20 }, { from: 500, to: 600, reason: 'blank-burst' }]);
});

test('mergeGapsWithQuarantine does not coalesce a reasoned gap with an adjacent reasonless one', () => {
  const idx = { shards: {}, quarantined: [{ from: 51, to: 60, reason: 'compose', shard: 's', at: 1 }] };
  const merged = mergeGapsWithQuarantine([{ from: 40, to: 50 }], idx, 0, 100);
  assert.deepEqual(merged, [{ from: 40, to: 50 }, { from: 51, to: 60, reason: 'compose' }]);
});

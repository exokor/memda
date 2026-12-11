'use strict';
// Whole-surface digest convergence: the client half.
//
// The box stamps every frame-v2 with `surfaceDigest` -- sha256 over the mirror's FULL ordered
// row-digest list (lib/state-sync/frame-protocol.js). These tests pin the CLIENT half: a
// quiescent whole-surface digest compare, one keyframe request on a mismatch, one row-level
// client-diag, and the per-session backoff/unconverged ladder. No local xterm write happens
// anywhere in the path, so every fixture here is a read-only mock buffer.
//
// The expected digest is built with the SERVER's own `surfaceDigestOf` over digests the
// server's own `serializeRowState` produced, while the client computes its digests through the
// browser codec -- so a pass is the server/client parity proof ("Parity test").

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const codec = require('../public/js/state-sync-cell-codec');
const { surfaceDigestOf } = require('../lib/state-sync/frame-protocol');
const { serializeRowState } = require('../lib/state-sync/row-serializer');
const StateSyncClient = require('../public/js/state-sync-client');

const {
  verifySurfaceDigest,
  _scheduleSurfaceConverge,
  SURFACE_CONVERGE_QUIET_MS,
  SURFACE_CONVERGE_MIN_INTERVAL_MS,
} = StateSyncClient;

// Deterministic SHA-256 for the whole file. The client hashes through
// `globalThis.crypto.subtle.digest` (state-sync-client/parts/01-verify-frame.js `_sha256HexOfText`),
// which in Node runs on the libuv THREADPOOL: that promise can resolve AFTER the next mocked
// `tick()` has already applied a newer frame, so a check armed for one seq could read the next
// frame's state (the gate race: an "unconverged seq 8" report out of seq 7's check, and a
// keyframe request count of 0 where 1 was expected). Stubbing it keeps the REAL SHA-256 bytes while
// settling through MICROTASKS only -- no libuv worker, no timer -- which is exactly what makes one
// `setImmediate` turn a causal barrier in `settle()` below. Test-only: no production code, clock,
// or assertion changes.
test.beforeEach((t) => {
  t.mock.method(globalThis.crypto.subtle, 'digest', async (algorithm, bytes) => {
    assert.equal(algorithm, 'SHA-256');
    const digest = crypto.createHash('sha256').update(Buffer.from(bytes)).digest();
    // The same bytes as an exact ArrayBuffer, the shape a browser's SubtleCrypto resolves with.
    // The client reads it back with `new Uint8Array(buffer)`, which copies element-wise from either
    // an ArrayBuffer or a typed-array view, so the sliced view is never a partial read.
    return digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength);
  });
});

const QUIET_MS = 400;
const MIN_INTERVAL_MS = 5000;

// ---- fixtures ---------------------------------------------------------------------------

// The xterm cell shape both the browser codec and lib/state-sync/row-serializer read.
function xtermCell(values = {}) {
  const state = {
    chars: '', width: 1, fgMode: 0, fg: -1, bgMode: 0, bg: -1,
    bold: false, dim: false, italic: false, underline: false,
    blink: false, inverse: false, invisible: false, strike: false,
    ...values,
  };
  return {
    getChars: () => state.chars,
    getWidth: () => state.width,
    getFgColorMode: () => state.fgMode,
    getFgColor: () => state.fg,
    getBgColorMode: () => state.bgMode,
    getBgColor: () => state.bg,
    isBold: () => state.bold,
    isDim: () => state.dim,
    isItalic: () => state.italic,
    isUnderline: () => state.underline,
    isBlink: () => state.blink,
    isInverse: () => state.inverse,
    isInvisible: () => state.invisible,
    isStrikethrough: () => state.strike,
  };
}

// Every cell carries a non-empty char (a space is xterm's own post-replay content for a padded
// cell), so the client codec and the server serializer see the same canonical tuple for the same
// position without either side re-deriving the other's padding rule.
function cellsOf(text, cols) {
  const cells = [];
  for (let index = 0; index < cols; index += 1) cells.push(xtermCell({ chars: text[index] || ' ' }));
  return cells;
}

function lineFromText(text, cols) {
  const cells = cellsOf(text, cols);
  return {
    getCell: (index) => (index >= 0 && index < cols ? cells[index] : null),
    translateToString: (trimRight) => {
      const raw = cells.map((cell) => cell.getChars()).join('');
      return trimRight ? raw.replace(/\s+$/, '') : raw;
    },
  };
}

function termForRows(texts, options = {}) {
  const cols = Number(options.cols || (texts[0] || '').length);
  const baseY = Number(options.baseY || 0);
  const lines = texts.map((text) => lineFromText(text, cols));
  const active = {
    baseY,
    cursorY: Number(options.cursorRow || 1) - 1 + baseY,
    cursorX: Number(options.cursorCol || 1) - 1,
    // The client maps surface row N to absolute buffer line baseY + top + N - 2 (top === 1).
    getLine: (index) => lines[index - baseY] || null,
  };
  return { cols, rows: Number(options.rows || lines.length), buffer: { active } };
}

function mutableTerm(getRows, options = {}) {
  const cols = Number(options.cols);
  return {
    cols,
    rows: Number(options.rows),
    buffer: {
      active: {
        baseY: 0,
        cursorY: 0,
        cursorX: 0,
        getLine: (index) => lineFromText(getRows()[index] || '', cols),
      },
    },
  };
}

function serverRowDigests(texts, cols) {
  return texts.map((text) => serializeRowState(lineFromText(text, cols), cols).digest);
}

function sha256hex(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

// A frame exactly as the box mints it: the `surfaceDigest` is `surfaceDigestOf` over the mirror
// grid's full row-digest list.
function frameFor(texts, overrides = {}) {
  const cols = Number(overrides.cols || (texts[0] || '').length);
  const rowDigests = serverRowDigests(texts, cols);
  return {
    type: 'frame-v2', protocolVersion: 2, id: 'session-1', seq: 1, baseSeq: 0,
    gridRevision: 7, baseGridRevision: 0, kind: 'keyframe', ansiPatch: '',
    surface: { id: 'live', epoch: 1, top: 1, rows: texts.length, cols },
    changedRows: texts.map((_text, index) => index + 1),
    rowDigests: { algorithm: 'sha256-cell-v1', values: rowDigests },
    surfaceDigest: surfaceDigestOf({ rows: texts.length, rowDigests }),
    cursor: { row: 1, col: 1, visible: true },
    ...overrides,
  };
}

function sessionWith(seq = 5) {
  return { _id: 'session-1', _stateSyncBaseline: { seq, gridRevision: 7, surfaceEpoch: 1, socketGeneration: 1 } };
}

function depsFor() {
  const requests = [];
  const sent = [];
  return {
    requests,
    sent,
    deps: {
      cellCodec: codec,
      requestKeyframe: (reason, opts) => { requests.push({ reason, opts }); return true; },
      send: (payload) => { sent.push(payload); },
    },
  };
}

function mismatchedRequestCount(requests) {
  return requests.filter((entry) => entry.reason === 'surface-digest-mismatch').length;
}

// node:test's mock timers own setTimeout/Date; setImmediate is NOT mocked. ONE turn is a complete
// causal barrier here because every async hop in the digest chain -- the codec's node-crypto wrap,
// the client's stubbed `crypto.subtle.digest`, and every `await` around them -- settles through
// MICROTASKS only (the file-wide `digest` stub above removed the one libuv-threadpool hop that used
// to land a turn late). The event loop drains the entire microtask queue before the check phase
// runs this callback, so by the time `settle()` resumes, the check armed by the preceding `tick()`
// has fully run. Nothing here waits on a clock or a wall-clock budget.
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

// ---- The compare, and server/client digest parity ---------------------------------

test('client digest equals the server surfaceDigestOf over the same canonical rows', async () => {
  const cols = 12;
  const texts = ['hello world!', 'second line.', 'third row...'];
  const frame = frameFor(texts, { cols });
  assert.match(frame.surfaceDigest, /^[0-9a-f]{64}$/, 'the fixture itself is a server-minted digest');

  const term = termForRows(texts, { cols });
  assert.deepEqual(await verifySurfaceDigest(term, frame, { cellCodec: codec }), { ok: true });

  // The same comparison through the validated envelope (surfaceDigest must survive the rebuild).
  const { validateFrameEnvelope } = StateSyncClient;
  assert.deepEqual(
    await verifySurfaceDigest(term, validateFrameEnvelope(frame), { cellCodec: codec }),
    { ok: true },
  );

  // One row differs: the failure names its row digests, and the client's own digests are what
  // produce both `rowDigestPrefixes` and `actual`.
  const corrupted = texts.slice();
  corrupted[1] = 'SECOND LINE.';
  const clientDigests = await codec.digestCanonicalRows(corrupted.map((text) => (
    cellsOf(text, cols).map(codec.canonicalCellFromXterm)
  )));
  const result = await verifySurfaceDigest(termForRows(corrupted, { cols }), frame, { cellCodec: codec });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'surface_mismatch');
  assert.equal(result.rowDigestPrefixes.length, texts.length);
  assert.equal(result.expected, frame.surfaceDigest);
  assert.equal(result.actual, sha256hex(clientDigests.join('\n')));
  assert.equal(result.rowDigestPrefixes[1], clientDigests[1].slice(0, 12));
  assert.notEqual(result.rowDigestPrefixes[1], frame.rowDigests.values[1].slice(0, 12));
  for (const index of [0, 2]) {
    assert.equal(result.rowDigestPrefixes[index], frame.rowDigests.values[index].slice(0, 12));
  }
  for (const prefix of result.rowDigestPrefixes) assert.match(prefix, /^[0-9a-f]{12}$/);
  assert.ok(result.rowsText.length <= 3);
  for (const entry of result.rowsText) {
    assert.equal(typeof entry.row, 'number');
    assert.ok(entry.text.length <= 120);
  }
});

test('a grid or cursor read that cannot be taken is inconclusive, never a mismatch', async () => {
  const cols = 12;
  const frame = frameFor(['hello world!', 'second line.'], { cols });
  const narrow = termForRows(['hello world!', 'second line.'], { cols: 4 });
  assert.deepEqual(await verifySurfaceDigest(narrow, frame, { cellCodec: codec }), {
    ok: true, inconclusive: true, reason: 'dimensions_mismatch',
  });
  assert.deepEqual(await verifySurfaceDigest(termForRows(['hello world!'], { cols }), frame, { cellCodec: codec }), {
    ok: true, inconclusive: true, reason: 'dimensions_mismatch',
  });
  const noCodec = await verifySurfaceDigest(termForRows(['hello world!', 'second line.'], { cols }), frame);
  assert.equal(noCodec.inconclusive, true);
});

// ---- Quiescence -------------------------------------------------------------------

test('one check per quiet window; a frame inside the window re-arms it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const texts = ['hello world!', 'second line.'];
  const frame = frameFor(texts, { cols });
  const term = termForRows(texts, { cols });
  const session = sessionWith(1);
  const { deps } = depsFor();
  let checks = 0;
  deps.cellCodec = { ...codec, digestCanonicalRows: (rows) => { checks += 1; return codec.digestCanonicalRows(rows); } };

  assert.equal(SURFACE_CONVERGE_QUIET_MS, QUIET_MS);
  assert.equal(_scheduleSurfaceConverge(session, term, frame, deps), true);
  t.mock.timers.tick(QUIET_MS - 100);
  await settle();
  assert.equal(checks, 0, 'nothing runs before the quiet window elapses');

  // A second applied frame inside the window cancels the pending check and re-arms it.
  assert.equal(_scheduleSurfaceConverge(session, term, { ...frame, seq: 2, baseSeq: 1, kind: 'delta', gridRevision: 8, baseGridRevision: 7, changedRows: [1] }, deps), true);
  t.mock.timers.tick(100);
  await settle();
  assert.equal(checks, 0, 'the re-armed check has not fired yet');
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.equal(checks, 1, 'exactly one whole-surface digest per quiet window');
  t.mock.timers.tick(QUIET_MS * 10);
  await settle();
  assert.equal(checks, 1, 'a quiet session with no new frame does not re-check');
});

test('a frame applied mid-check makes the result inconclusive: no request, no diag', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const texts = ['hello world!', 'second line.'];
  const frame = frameFor(texts, { cols });
  const corrupted = ['hello world!', 'SECOND LINE.'];
  const term = termForRows(corrupted, { cols });
  const session = sessionWith(5);
  const { deps, requests, sent } = depsFor();
  // The newer frame lands while the walk is still running: commitBaseline replaces the tuple object.
  deps.cellCodec = {
    ...codec,
    digestCanonicalRows: (rows) => {
      session._stateSyncBaseline = { seq: 6, gridRevision: 8, surfaceEpoch: 1, socketGeneration: 1 };
      return codec.digestCanonicalRows(rows);
    },
  };

  _scheduleSurfaceConverge(session, term, frame, deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.deepEqual(requests, [], 'a mixed read never requests a keyframe');
  assert.deepEqual(sent, []);
});

// ---- One request, one report ------------------------------------------------------

test('a mismatch requests exactly one keyframe and sends one row-attributed diag', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const texts = ['hello world!', 'second line.', 'third row...'];
  const frame = frameFor(texts, { cols, seq: 6, baseSeq: 5, kind: 'delta', gridRevision: 8, baseGridRevision: 7, changedRows: [1] });
  const term = termForRows(['hello world!', 'STALE ROW!!!', 'third row...'], { cols, cursorRow: 2 });
  const session = sessionWith(5);
  const { deps, requests, sent } = depsFor();

  _scheduleSurfaceConverge(session, term, frame, deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();

  assert.deepEqual(requests, [{ reason: 'surface-digest-mismatch', opts: { haveSeq: 5 } }]);
  assert.equal(sent.length, 2, 'one diag plus its surface-digest-probe twin');
  assert.equal(sent[1].type, 'surface-digest-probe');
  const diag = sent[0];
  assert.equal(diag.type, 'client-diag');
  assert.equal(diag.id, 'session-1');
  assert.equal(diag.event, 'surface-digest-mismatch');
  assert.equal(diag.details.seq, 6);
  assert.equal(diag.details.rows, 3);
  assert.equal(diag.details.cols, cols);
  assert.equal(diag.details.rowDigestPrefixes.length, 3);
  assert.ok(diag.details.rowsText.length <= 3);
  for (const entry of diag.details.rowsText) assert.ok(entry.text.length <= 120);
  assert.deepEqual(diag.details.rowsText.map((entry) => entry.row), [2, 1, 3], 'cursor row, then first and last non-empty row, capped at 3');

  // A matching surface sends nothing at all.
  const clean = depsFor();
  _scheduleSurfaceConverge(sessionWith(5), termForRows(texts, { cols }), frame, clean.deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.deepEqual(clean.requests, []);
  assert.deepEqual(clean.sent, []);
});

// ---- Backoff and the unconverged latch --------------------------------------------

test('one request (and one diag) per 5000 ms, and a digest that survives a keyframe is reported once and dropped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const mirror = ['hello world!', 'second line.'];
  const frame = frameFor(mirror, { cols, seq: 6, baseSeq: 5, kind: 'delta', gridRevision: 8, baseGridRevision: 7, changedRows: [1] });
  const stale = ['hello world!', 'STALE ROW!!!'];
  const term = termForRows(stale, { cols });
  const session = sessionWith(5);
  const { deps, requests, sent } = depsFor();
  const mismatches = () => sent.filter((payload) => payload.event === 'surface-digest-mismatch').length;

  assert.equal(MIN_INTERVAL_MS, 5000);
  _scheduleSurfaceConverge(session, term, frame, deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.equal(mismatchedRequestCount(requests), 1);

  // A second mismatching frame 1000 ms later: inside the backoff, so no request AND no diag --
  // the report rides with the request it explains (one client-diag per 5000 ms per session), so a
  // mismatch that persists while the user types cannot post a ~600 B row list every quiet period.
  t.mock.timers.tick(1000);
  _scheduleSurfaceConverge(session, term, { ...frame, seq: 7, baseSeq: 6, gridRevision: 9, baseGridRevision: 8 }, deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.equal(mismatchedRequestCount(requests), 1, 'no second request inside 5000 ms');
  assert.equal(mismatches(), 1, 'and no second mismatch diag inside 5000 ms');
  assert.deepEqual(sent.filter((payload) => payload.type === 'client-diag').map((payload) => payload.event), ['surface-digest-mismatch']);

  // A keyframe is applied and the same digest is still mismatching: the keyframe did not converge.
  t.mock.timers.tick(1000);
  _scheduleSurfaceConverge(session, term, { ...frame, seq: 8, baseSeq: 0, kind: 'keyframe', gridRevision: 10, baseGridRevision: 0, changedRows: [1, 2] }, deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.equal(mismatchedRequestCount(requests), 1);
  assert.deepEqual(
    sent.filter((payload) => payload.event === 'surface-digest-unconverged').map((payload) => payload.details),
    [{ seq: 8, surfaceDigest: frame.surfaceDigest }],
  );
  // The unconverged report REPLACES this mismatch's own report (the digest is known bad).
  assert.equal(mismatches(), 1);

  // The digest is latched: no further report and no further request for it.
  t.mock.timers.tick(10000);
  _scheduleSurfaceConverge(session, term, { ...frame, seq: 9, baseSeq: 8, gridRevision: 11, baseGridRevision: 10 }, deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.equal(mismatchedRequestCount(requests), 1);
  assert.equal(mismatches(), 1);
  assert.equal(sent.length, 3, 'mismatch diag + its probe + one unconverged diag');

  // Past the interval, a different digest is a fresh request again -- and it carries its own report.
  const otherMirror = ['other world!', 'second line.'];
  const otherFrame = frameFor(otherMirror, { cols, seq: 10, baseSeq: 9, kind: 'delta', gridRevision: 12, baseGridRevision: 11, changedRows: [1] });
  t.mock.timers.tick(MIN_INTERVAL_MS);
  _scheduleSurfaceConverge(session, term, otherFrame, deps);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.equal(mismatchedRequestCount(requests), 2);
  assert.deepEqual(requests[1], { reason: 'surface-digest-mismatch', opts: { haveSeq: 5 } });
  assert.equal(mismatches(), 2, 'the request outside the interval is reported');
});

// ---- The flag --------------------------------------------------------------------

test('CTM_STATE_SYNC_SURFACE_CONVERGE === false schedules nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const frame = frameFor(['hello world!', 'second line.'], { cols });
  const term = termForRows(['hello world!', 'STALE ROW!!!'], { cols });
  const session = sessionWith(5);
  const { deps, requests, sent } = depsFor();

  globalThis.window = { CTM_STATE_SYNC_SURFACE_CONVERGE: false };
  try {
    assert.equal(_scheduleSurfaceConverge(session, term, frame, deps), false);
    t.mock.timers.tick(QUIET_MS * 10);
    await settle();
    assert.deepEqual(requests, []);
    assert.deepEqual(sent, []);
  } finally {
    delete globalThis.window;
  }

  // Unset (older page / older box) means ON.
  assert.equal(_scheduleSurfaceConverge(session, term, frame, deps), true);
  t.mock.timers.tick(QUIET_MS);
  await settle();
  assert.equal(requests.length, 1);
});

// ---- The gates -------------------------------------------------------------------

test('frames without a digest, a hidden document, and grid mismatches are never checked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const texts = ['hello world!', 'second line.'];
  const frame = frameFor(texts, { cols });
  const term = termForRows(['hello world!', 'STALE ROW!!!'], { cols });
  const { deps, requests } = depsFor();

  const noDigest = { ...frame };
  delete noDigest.surfaceDigest;
  assert.equal(_scheduleSurfaceConverge(sessionWith(5), term, noDigest, deps), false, 'an old box carries no digest');

  globalThis.document = { visibilityState: 'hidden' };
  try {
    assert.equal(_scheduleSurfaceConverge(sessionWith(5), term, frame, deps), false, 'a hidden document is skipped');
  } finally {
    delete globalThis.document;
  }

  const narrow = { ...term, cols: cols - 1 };
  assert.equal(_scheduleSurfaceConverge(sessionWith(5), narrow, frame, deps), false, 'cols must match the frame');
  const short = { ...term, rows: 1 };
  assert.equal(_scheduleSurfaceConverge(sessionWith(5), short, frame, deps), false, 'rows must cover the frame');

  // A hidden document at fire time also stops the check (visibility can change mid-window).
  assert.equal(_scheduleSurfaceConverge(sessionWith(5), term, frame, deps), true);
  globalThis.document = { visibilityState: 'hidden' };
  try {
    t.mock.timers.tick(QUIET_MS);
    await settle();
  } finally {
    delete globalThis.document;
  }
  assert.deepEqual(requests, []);

  t.mock.timers.tick(QUIET_MS * 10);
  await settle();
  assert.deepEqual(requests, [], 'nothing was left armed');
});

// ---- The real applyFrame path arms it ----------------------------------------------

test('applyFrame renders, then the quiet window checks the whole surface', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const texts = ['hello world!', 'second line.'];
  const frame = frameFor(texts, { cols, seq: 1, baseSeq: 0, kind: 'keyframe' });
  const term = termForRows(['hello world!', 'STALE ROW!!!'], { cols });
  const session = sessionWith(0);
  session._stateSyncBaseline = null;
  const { deps, requests, sent } = depsFor();
  deps.writeFrame = (_out, complete) => complete();

  assert.equal(StateSyncClient.applyFrame(session, term, frame, deps), 'apply');
  t.mock.timers.tick(QUIET_MS - 1);
  await settle();
  assert.deepEqual(requests, [], 'the check waits for quiescence');
  t.mock.timers.tick(1);
  await settle();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].reason, 'surface-digest-mismatch');
  assert.equal(requests[0].opts.haveSeq, 1, 'the committed baseline seq rides the request');
  const mismatchDiags = sent.filter((payload) => payload.event === 'surface-digest-mismatch');
  assert.equal(mismatchDiags.length, 1);
  assert.equal(mismatchDiags[0].details.rowDigestPrefixes.length, 2);
  assert.equal(mismatchDiags[0].id, 'session-1');
});

// ---- meta: the mechanism under abuse ----------------------------------------------------

test('meta 200 deltas with random corruption stay inside the request bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 8;
  const rowCount = 4;
  const ITERATIONS = 200;
  const TICK_MS = 50;
  const QUIET_EVERY = 8;
  let seed = 20261106;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const row = (tag) => (tag + '........').slice(0, cols);

  const mirror = [];
  for (let index = 0; index < rowCount; index += 1) mirror.push(row('m' + index));
  const client = mirror.slice();
  const term = mutableTerm(() => client, { cols, rows: rowCount });
  const session = sessionWith(0);
  const { deps, requests, sent } = depsFor();

  let corrupted = false;
  let corruptions = 0;
  const perCorruption = [];
  let seenRequests = 0;
  let elapsedMs = 0;
  let quietWindows = 0;

  // The mocked clock advances only through the explicit ticks below, so `elapsedMs` IS Date.now()
  // at every send. Recording the diag times here lets the run assert the pairing rule without
  // reading the clock in an assertion: a mismatch diag is only ever emitted together with the
  // keyframe request it explains, so two of them are never inside one 5000 ms window.
  const mismatchDiagTimes = [];
  const innerSend = deps.send;
  deps.send = (payload) => {
    if (payload && payload.event === 'surface-digest-mismatch') mismatchDiagTimes.push(elapsedMs);
    innerSend(payload);
  };

  const heal = () => { for (let index = 0; index < rowCount; index += 1) client[index] = mirror[index]; };

  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    // The delta lands on one row the client applies normally.
    const changed = iteration % rowCount;
    mirror[changed] = row('m' + iteration);
    client[changed] = mirror[changed];
    // A row the delta did NOT touch drifts in the browser with probability 0.05 -- a stale
    // row no delta covers, invisible to the per-changed-row verify.
    if (!corrupted && rnd() < 0.05) {
      corrupted = true;
      corruptions += 1;
      perCorruption.push({ row: 0, requests: 0 });
      const victim = (changed + 1 + Math.floor(rnd() * (rowCount - 1))) % rowCount;
      perCorruption[perCorruption.length - 1].row = victim;
      client[victim] = row('X' + iteration);
    }
    const frame = frameFor(mirror, {
      cols, seq: iteration + 1, baseSeq: iteration, kind: 'delta',
      gridRevision: iteration + 2, baseGridRevision: iteration + 1, changedRows: [changed + 1],
    });
    _scheduleSurfaceConverge(session, term, frame, deps);

    t.mock.timers.tick(TICK_MS);
    elapsedMs += TICK_MS;
    await settle();
    if ((iteration + 1) % QUIET_EVERY === 0) {
      t.mock.timers.tick(QUIET_MS + 100);
      elapsedMs += QUIET_MS + 100;
      quietWindows += 1;
      await settle();
    }

    // The keyframe the request asked for re-seeds the browser from the mirror; a later delta that
    // lands on the drifted row heals it just as well (both are "the divergence is gone").
    if (requests.length > seenRequests) {
      if (corrupted) perCorruption[perCorruption.length - 1].requests += 1;
      heal();
      corrupted = false;
    } else if (corrupted) {
      const entry = perCorruption[perCorruption.length - 1];
      if (client[entry.row] === mirror[entry.row]) corrupted = false;
    }
    seenRequests = requests.length;
  }

  // One last quiet window, so a check still armed at the end is counted.
  t.mock.timers.tick(QUIET_MS + 1000);
  elapsedMs += QUIET_MS + 1000;
  await settle();
  if (requests.length > seenRequests) {
    if (corrupted) perCorruption[perCorruption.length - 1].requests += 1;
    heal();
    corrupted = false;
  }

  assert.ok(corruptions > 0, `expected corruptions to be injected (saw ${corruptions})`);
  assert.ok(quietWindows > 0, 'the loop must actually reach quiescence');
  assert.ok(requests.length > 0, 'the corruption must actually be detected');
  for (const [index, entry] of perCorruption.entries()) {
    assert.equal(entry.requests <= 1, true, `corruption ${index} triggered ${entry.requests} requests`);
  }
  const bound = Math.ceil(elapsedMs / MIN_INTERVAL_MS) + corruptions;
  assert.ok(
    requests.length <= bound,
    `${requests.length} requests exceeded the bound ${bound} (corruptions ${corruptions}, elapsed ${elapsedMs}ms)`,
  );
  assert.ok(requests.length <= corruptions, 'no request without a corruption');
  // The new pairing rule, at scale: the report rides the request, and the rate limit covers BOTH.
  assert.equal(mismatchDiagTimes.length, requests.length, 'every mismatch diag rides exactly one request');
  for (let index = 1; index < mismatchDiagTimes.length; index += 1) {
    assert.ok(
      mismatchDiagTimes[index] - mismatchDiagTimes[index - 1] >= MIN_INTERVAL_MS,
      `mismatch diags at ${mismatchDiagTimes[index - 1]}ms and ${mismatchDiagTimes[index]}ms are inside one window`,
    );
  }
  assert.equal(
    sent.filter((payload) => payload.event === 'surface-digest-mismatch').length,
    mismatchDiagTimes.length,
    'no diag the wrapper did not see',
  );
  for (const entry of requests) {
    assert.equal(entry.reason, 'surface-digest-mismatch');
    assert.equal(entry.opts.haveSeq, 0);
  }
  assert.deepEqual(client, mirror, 'the surface converged');
});

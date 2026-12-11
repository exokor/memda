'use strict';

// The browser digests its own terminal once frames go quiet and, on a mismatch, asks for one
// keyframe and sends a `surface-digest-mismatch` client-diag naming its own rows. That diag is recorded
// on whichever machine owns the browser and is NOT relayed (`client-diag` is absent from
// lib/remote-machine-link.js's RELAY_TYPES), so for a session owned by a BOX the box — the side that
// owns the mirror — never learns what the browser saw. This adds the relayable twin,
// `surface-digest-probe`, and this file pins the box half of it:
//   * the diff recorded against a mirror that answers;
//   * RELAY_TYPES membership, and a non-local id recording nothing;
//   * the 5 s rate limit, the bounded timeout path (`unavailable:true`, listener removed) and
//     every malformed payload;
//   * the mirror ask itself — the EXISTING `mirror-status` op with the opt-in `withRowDigests: true`
//     — against a REAL @xterm/headless mirror, plus the probe wired to it end to end so the recorded diff
//     is the one the mirror's own grid produced;
//   * the CLIENT half — one probe per mismatch that sends a diag, carrying the diag's own rows.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createSurfaceDigestProbeHandler, MAX_TRACKED_SESSIONS } = require('../lib/surface-digest-probe');
const { RELAY_TYPES } = require('../lib/remote-machine-link');
const svc = require('../lib/headless-term-service');
const StateSyncClient = require('../public/js/state-sync-client');
const cellCodec = require('../public/js/state-sync-cell-codec');

// ── the mirror service, bound once (the convention tests/headless-mirrors-report.test.js uses) ──────
const transportMessages = [];
// Indirected so one test can splice a bridge in front of the transport without rebinding the module
// (a second bindHeadlessTerminalService() would clobber the postMessage other tests in this process
// reach through the same module state).
let transportSink = (message) => transportMessages.push(message);
svc.bindHeadlessTerminalService({ postMessage: (message) => transportSink(message) });

// The sessions this file creates must not log their painted rows under the real data dir.
let paintedStoreRoot; let paintedStore;
test.before(() => {
  paintedStoreRoot = path.join(os.tmpdir(), `ctm-surface-digest-probe-painted-${process.pid}`);
  paintedStore = require('../lib/painted-row-store').createPaintedRowStore({ dir: paintedStoreRoot });
  svc._setPaintedRowStoreForTests(paintedStore);
});
test.after(async () => {
  svc._setPaintedRowStoreForTests(null);
  await paintedStore.close();
  fs.rmSync(paintedStoreRoot, { recursive: true, force: true });
});

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────────

const hexPrefix = (char) => char.repeat(12);
const hexDigest = (char) => char.repeat(64);

// The host transport as the server sees it: lib/session-host-manager.js's HeadlessTerminalRouter is
// an EventEmitter with `postMessage`. `reply` maps a request to its answer, or returns null for a
// host that never answers.
class StubHeadlessWorker extends EventEmitter {
  constructor(reply) {
    super();
    this.posted = [];
    this.answers = 0;
    this.reply = reply || null;
  }
  postMessage(message) {
    this.posted.push(message);
    const answer = this.reply ? this.reply(message) : null;
    if (answer) {
      this.answers += 1;
      setImmediate(() => this.emit('message', answer));
    }
  }
}

// The mirror's answer to the probe's opt-in ask: the EXISTING `mirror-status-result`, carrying the
// `rowGrid` the box adds when (and only when) `withRowDigests: true` was sent.
function mirrorStatusReply(message, rowDigests, { rows = rowDigests.length, cols = 80, ...overrides } = {}) {
  return {
    type: 'mirror-status-result',
    sessionId: message.sessionId,
    requestId: message.requestId,
    known: true,
    mirrorScrollbackRows: 0,
    rowGrid: { rows, cols, rowDigests },
    ...overrides,
  };
}

function probePayload(overrides = {}) {
  return {
    type: 'surface-digest-probe',
    id: 'session-1',
    seq: 42,
    rows: 5,
    cols: 80,
    rowDigestPrefixes: ['0', '1', '2', '3', '4'].map(hexPrefix),
    ...overrides,
  };
}

function recorderFor() {
  const records = [];
  return { records, record: (...args) => records.push(args) };
}

function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

// ── mirror diff ───────────────────────────────────────────────────────────────────────────────────

test('two differing rows out of five are named, with the mirror prefixes recorded in full', async () => {
  // Rows 2 and 4 differ; 1, 3 and 5 agree.
  const mirrorRowDigests = ['0', 'a', '2', 'b', '4'].map(hexDigest);
  const worker = new StubHeadlessWorker((message) => mirrorStatusReply(message, mirrorRowDigests));
  const { records, record } = recorderFor();
  const handler = createSurfaceDigestProbeHandler({
    getSession: (id) => (id === 'session-1' ? { id } : null),
    headlessWorker: worker,
    recordDiagnostic: record,
  });

  await handler({}, probePayload());

  assert.equal(worker.posted.length, 1);
  assert.deepEqual(worker.posted[0], {
    type: 'mirror-status', sessionId: 'session-1', requestId: worker.posted[0].requestId, withRowDigests: true,
  });
  // The requestId must not be able to collide with createMirrorStatusReader's own
  // (lib/session-create/activation-topup.js) — both readers listen on this worker's `message` event.
  assert.match(worker.posted[0].requestId, /^surface-digest-probe-/);
  assert.equal(records.length, 1, 'exactly one record');
  const [id, event, details] = records[0];
  assert.equal(id, 'session-1');
  assert.equal(event, 'mirror-surface-digests');
  assert.deepEqual(details, {
    seq: 42,
    clientRows: 5,
    mirrorRows: 5,
    mirrorCols: 80,
    diffRows: [2, 4],
    mirrorRowDigestPrefixes: ['0', 'a', '2', 'b', '4'].map(hexPrefix),
    unavailable: false,
  });
  assert.equal(details.mirrorRowDigestPrefixes.length, details.mirrorRows);
  assert.equal(worker.listenerCount('message'), 0, 'the answer removes its own listener');
});

test('a fully divergent surface stops the diff at 64 rows', async () => {
  const worker = new StubHeadlessWorker((message) => mirrorStatusReply(message, new Array(200).fill(hexDigest('f')), { rows: 200 }));
  const { records, record } = recorderFor();
  const handler = createSurfaceDigestProbeHandler({
    getSession: () => ({}), headlessWorker: worker, recordDiagnostic: record,
  });

  await handler({}, probePayload({ rows: 200, rowDigestPrefixes: new Array(200).fill(hexPrefix('0')) }));

  assert.equal(records.length, 1);
  assert.equal(records[0][2].diffRows.length, 64);
  assert.equal(records[0][2].diffRows[0], 1);
  assert.equal(records[0][2].diffRows[63], 64);
  assert.equal(records[0][2].mirrorRows, 200);
});

// ── relay scope ───────────────────────────────────────────────────────────────────────────────────

test('surface-digest-probe is a relay type, and a non-local id records nothing', async () => {
  assert.equal(RELAY_TYPES.has('surface-digest-probe'), true);
  assert.equal(RELAY_TYPES.has('client-diag'), false, 'the companion diag stays hub-local: that is why this type exists');

  const worker = new StubHeadlessWorker((message) => mirrorStatusReply(message, new Array(5).fill(hexDigest('7'))));
  const { records, record } = recorderFor();
  const handler = createSurfaceDigestProbeHandler({
    // A hub holding only a MIRROR for this id: getSession misses, and the relay has already forwarded.
    getSession: () => null, headlessWorker: worker, recordDiagnostic: record,
  });

  await handler({}, probePayload());
  assert.deepEqual(records, []);
  assert.deepEqual(worker.posted, [], 'a non-local id never reaches this machine\'s mirror');
});

// ── rate limit and timeout ────────────────────────────────────────────────────────────────────────

test('one probe per session per 5000 ms, and the window is per session', async () => {
  const worker = new StubHeadlessWorker((message) => mirrorStatusReply(message, new Array(5).fill(hexDigest('3'))));
  const { records, record } = recorderFor();
  let clock = 1_000;
  const handler = createSurfaceDigestProbeHandler({
    getSession: () => ({}), headlessWorker: worker, recordDiagnostic: record, now: () => clock,
  });

  await handler({}, probePayload());
  assert.equal(records.length, 1);
  assert.equal(worker.posted.length, 1);

  clock += 4999;
  await handler({}, probePayload());
  assert.equal(records.length, 1, 'inside the window: nothing recorded');
  assert.equal(worker.posted.length, 1, 'and no mirror ask either');

  // A different session has its own window.
  await handler({}, probePayload({ id: 'session-2' }));
  assert.equal(records.length, 2);
  assert.equal(records[1][0], 'session-2');

  clock += 1;
  await handler({}, probePayload());
  assert.equal(records.length, 3, 'the window is 5000 ms, not open-ended');
});

test('a host that never answers records unavailable within timeoutMs and drops its listener', async () => {
  const worker = new StubHeadlessWorker(null); // never answers
  const { records, record } = recorderFor();
  const timeoutMs = 30;
  const handler = createSurfaceDigestProbeHandler({
    getSession: () => ({}), headlessWorker: worker, recordDiagnostic: record, timeoutMs,
  });

  const startedAt = Date.now();
  await handler({}, probePayload());
  const elapsed = Date.now() - startedAt;

  assert.equal(worker.posted.length, 1);
  assert.equal(worker.answers, 0, 'the stub never answers, so only the deadline can settle the ask');
  // Lower bound only: it proves the ask waited for its deadline instead of resolving immediately.
  // There is deliberately NO wall-clock upper bound here — the deadline is an AbortSignal on the real
  // timer queue, so under load it can fire late, and a `elapsed < N` assertion would then fail on a
  // slow host (exactly the test-timing-lint anti-pattern). The bound is structural instead: no
  // reply is ever emitted (asserted above), so the deadline is the ONLY path that settles `await
  // handler(...)`, and a deadline that never fires leaves the file to the runner's hang guard.
  assert.ok(elapsed >= timeoutMs - 2, `the ask waited for its ${timeoutMs}ms deadline (${elapsed}ms)`);
  assert.equal(records.length, 1);
  const [id, event, details] = records[0];
  assert.equal(id, 'session-1');
  assert.equal(event, 'mirror-surface-digests');
  assert.equal(details.unavailable, true);
  assert.deepEqual(details.diffRows, [], 'an unanswered probe never claims a diff');
  assert.deepEqual(details.mirrorRowDigestPrefixes, []);
  assert.equal(details.mirrorRows, 0);
  assert.equal(details.clientRows, 5);
  assert.equal(details.seq, 42);
  assert.equal(worker.listenerCount('message'), 0, 'the deadline path removes the listener too');
});

test('known:false and a reply with no rowGrid are both unavailable, not an empty grid', async () => {
  // Two ways the box cannot answer: a host with no mirror for this session (`known:false`, exactly what
  // the mirror-status op already answers), and any other mirror-status caller's reply, which carries no
  // `rowGrid` because it never asked (`withRowDigests` is opt-in). Neither may be read as "the grids agree".
  const shapes = [
    ['known:false', (message) => ({ type: 'mirror-status-result', sessionId: message.sessionId, requestId: message.requestId, known: false, mirrorScrollbackRows: 0 })],
    ['no rowGrid', (message) => ({ type: 'mirror-status-result', sessionId: message.sessionId, requestId: message.requestId, known: true, mirrorScrollbackRows: 12 })],
    ['rowGrid without digests', (message) => ({ type: 'mirror-status-result', sessionId: message.sessionId, requestId: message.requestId, known: true, rowGrid: { rows: 0, cols: 0 } })],
  ];
  for (const [label, reply] of shapes) {
    const worker = new StubHeadlessWorker(reply);
    const { records, record } = recorderFor();
    const handler = createSurfaceDigestProbeHandler({
      getSession: () => ({}), headlessWorker: worker, recordDiagnostic: record,
    });

    await handler({}, probePayload());
    assert.equal(records.length, 1, `${label}: the probe is still recorded`);
    assert.equal(records[0][2].unavailable, true, label);
    assert.deepEqual(records[0][2].diffRows, [], label);
    assert.equal(worker.listenerCount('message'), 0, label);
  }
});

test('every malformed payload is ignored, with no mirror ask', async () => {
  const worker = new StubHeadlessWorker((message) => mirrorStatusReply(message, new Array(5).fill(hexDigest('5'))));
  const { records, record } = recorderFor();
  const handler = createSurfaceDigestProbeHandler({
    getSession: () => ({}), headlessWorker: worker, recordDiagnostic: record,
  });

  const bad = [
    ['no message', null],
    ['no id', probePayload({ id: '' })],
    ['non-string id', probePayload({ id: 7 })],
    ['rows 0', probePayload({ rows: 0, rowDigestPrefixes: [] })],
    ['rows over the cap', probePayload({ rows: 1001, rowDigestPrefixes: new Array(1001).fill(hexPrefix('0')) })],
    ['non-integer rows', probePayload({ rows: 2.5 })],
    ['cols 0', probePayload({ cols: 0 })],
    ['cols over the cap', probePayload({ cols: 1001 })],
    ['prefixes not an array', probePayload({ rowDigestPrefixes: null })],
    ['prefixes the wrong length', probePayload({ rowDigestPrefixes: [hexPrefix('0')] })],
    ['a non-hex prefix', probePayload({ rowDigestPrefixes: ['Z'.repeat(12), ...probePayload().rowDigestPrefixes.slice(1)] })],
    ['a short prefix', probePayload({ rowDigestPrefixes: ['0'.repeat(11), ...probePayload().rowDigestPrefixes.slice(1)] })],
    ['a non-string prefix', probePayload({ rowDigestPrefixes: [0, ...probePayload().rowDigestPrefixes.slice(1)] })],
  ];
  for (const [label, payload] of bad) {
    await handler({}, payload);
    assert.equal(records.length, 0, `${label}: nothing recorded`);
  }
  assert.deepEqual(worker.posted, [], 'and nothing was asked of the mirror');

  // The same handler still answers a well-formed probe: the rejections above are not a latch.
  await handler({}, probePayload());
  assert.equal(records.length, 1);
});

test('the rate-limit map stays bounded under session churn', async () => {
  const worker = new StubHeadlessWorker((message) => mirrorStatusReply(message, new Array(5).fill(hexDigest('6'))));
  const { records, record } = recorderFor();
  const handler = createSurfaceDigestProbeHandler({
    getSession: () => ({}), headlessWorker: worker, recordDiagnostic: record,
  });

  for (let index = 0; index < MAX_TRACKED_SESSIONS + 44; index += 1) {
    await handler({}, probePayload({ id: `session-${index}` }));
  }
  assert.equal(records.length, MAX_TRACKED_SESSIONS + 44, 'each distinct session is recorded once');
  assert.equal(handler._trackedSessionCount(), MAX_TRACKED_SESSIONS);
});

// ── the mirror ask ───────────────────────────────────────────────────────────────────────────────

test('mirror-status with withRowDigests answers the frame builder\'s own digests for a real mirror', async () => {
  const sessionId = `surface-digest-probe-${process.pid}-${Date.now()}`;
  const entry = svc.getOrCreate(sessionId, 20, 4);
  await write(entry.term, 'alpha\r\nbravo\r\ncharlie\r\ndelta\r\necho\r\nfoxtrot\r\n');
  try {
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'mirror-status', sessionId, requestId: 'probe-1', withRowDigests: true });
    const reply = transportMessages.find((message) => message.requestId === 'probe-1');
    assert.ok(reply, 'the op answers on the transport mirror-status-result uses');
    assert.equal(reply.type, 'mirror-status-result');
    assert.equal(reply.sessionId, sessionId);
    assert.equal(reply.known, true);
    // The opt-in only ADDS a field: everything the existing caller reads is still there.
    assert.equal(typeof reply.mirrorScrollbackRows, 'number');
    const grid = reply.rowGrid;
    assert.ok(grid, 'withRowDigests: true is what produces rowGrid');
    assert.equal(grid.cols, 20);
    assert.equal(grid.rows, 4, 'the live viewport, not the scrollback');
    assert.equal(grid.rowDigests.length, grid.rows);
    for (const digest of grid.rowDigests) assert.match(digest, /^[0-9a-f]{64}$/);
    // Parity with the frame path is the whole point: the very digests the frame's `rowDigests` carry.
    assert.deepEqual(grid.rowDigests, svc.extractGrid(sessionId, { scrollbackRows: 0 }).rowDigests);

    // The field is opt-in: the existing reader's ask (no withRowDigests) is byte-for-byte unchanged, so
    // nothing on the mirror-status path acquires a row list it did not ask for.
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'mirror-status', sessionId, requestId: 'probe-plain' });
    const plain = transportMessages.find((message) => message.requestId === 'probe-plain');
    assert.equal(plain.known, true);
    assert.equal('rowGrid' in plain, false);

    // A session this host holds no mirror for: known:false, so the asker records `unavailable`.
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'mirror-status', sessionId: `${sessionId}-missing`, requestId: 'probe-2', withRowDigests: true });
    const missing = transportMessages.find((message) => message.requestId === 'probe-2');
    assert.equal(missing.type, 'mirror-status-result');
    assert.equal(missing.known, false);
    assert.equal('rowGrid' in missing, false, 'no grid to diff against');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

test('end to end: the probe diffs the browser rows against the mirror it really owns', async () => {
  const sessionId = `surface-digest-e2e-${process.pid}-${Date.now()}`;
  const entry = svc.getOrCreate(sessionId, 20, 4);
  await write(entry.term, 'alpha\r\nbravo\r\ncharlie\r\ndelta\r\necho\r\nfoxtrot\r\n');
  const mirrorPrefixes = svc.extractGrid(sessionId, { scrollbackRows: 0 }).rowDigests.map((digest) => digest.slice(0, 12));
  assert.equal(mirrorPrefixes.length, 4);

  // The server's own headless transport, in process: the handler posts, the service answers, the
  // answer comes back on the same EventEmitter the handler listens to.
  const bridge = new EventEmitter();
  bridge.postMessage = (message) => { void svc.handleMessage(message); };
  const previousSink = transportSink;
  transportSink = (message) => { if (message.type === 'mirror-status-result') bridge.emit('message', message); };
  const { records, record } = recorderFor();
  const handler = createSurfaceDigestProbeHandler({
    getSession: (id) => (id === sessionId ? { id } : null),
    headlessWorker: bridge,
    recordDiagnostic: record,
  });
  // Rows 1 and 4 as the browser sees them: the mirror's own prefix flipped to a value it cannot be.
  const flip = (prefix) => (prefix === hexPrefix('0') ? hexPrefix('f') : hexPrefix('0'));
  const clientRows = mirrorPrefixes.slice();
  clientRows[0] = flip(clientRows[0]);
  clientRows[3] = flip(clientRows[3]);

  try {
    await handler({}, {
      type: 'surface-digest-probe', id: sessionId, seq: 9, rows: 4, cols: 20, rowDigestPrefixes: clientRows,
    });
  } finally {
    transportSink = previousSink;
    await svc.handleMessage({ type: 'destroy', sessionId });
  }

  assert.equal(records.length, 1);
  const [id, event, details] = records[0];
  assert.equal(id, sessionId);
  assert.equal(event, 'mirror-surface-digests');
  assert.equal(details.unavailable, false);
  assert.equal(details.seq, 9);
  assert.equal(details.clientRows, 4);
  assert.equal(details.mirrorRows, 4);
  assert.equal(details.mirrorCols, 20);
  assert.deepEqual(details.diffRows, [1, 4]);
  assert.deepEqual(details.mirrorRowDigestPrefixes, mirrorPrefixes);
  assert.equal(bridge.listenerCount('message'), 0);
});

// ── client half ───────────────────────────────────────────────────────────────────────────────────
//
// The probe is minted by the same branch that mints the diag (parts/02-note-episode.js
// _noteSurfaceMismatch), so it can only ever appear beside one — but "beside" is the whole contract:
// a probe with no diag, or two probes for one diag, would make the box's record unattributable. The
// xterm cell/buffer shape below is the one tests/state-sync-surface-converge.test.js uses; a frame
// whose `surfaceDigest` cannot be the client's own is guaranteed to mismatch, so no server digest has
// to be minted here.

function xtermCell(chars) {
  return {
    getChars: () => chars, getWidth: () => 1,
    getFgColorMode: () => 0, getFgColor: () => -1, getBgColorMode: () => 0, getBgColor: () => -1,
    isBold: () => false, isDim: () => false, isItalic: () => false, isUnderline: () => false,
    isBlink: () => false, isInverse: () => false, isInvisible: () => false, isStrikethrough: () => false,
  };
}

function clientLineFromText(text, cols) {
  const cells = [];
  for (let index = 0; index < cols; index += 1) cells.push(xtermCell(text[index] || ' '));
  return {
    getCell: (index) => (index >= 0 && index < cols ? cells[index] : null),
    translateToString: (trimRight) => {
      const raw = cells.map((cell) => cell.getChars()).join('');
      return trimRight ? raw.replace(/\s+$/, '') : raw;
    },
  };
}

function clientTerm(texts, cols) {
  const lines = texts.map((text) => clientLineFromText(text, cols));
  return {
    cols,
    rows: lines.length,
    buffer: { active: { baseY: 0, cursorY: 0, cursorX: 0, getLine: (index) => lines[index] || null } },
  };
}

// A frame-v2 the client must judge a mismatch: `surfaceDigest` all zeros cannot be the sha256 over
// any non-empty row list this fixture produces.
function mismatchingFrame(rows, cols, overrides = {}) {
  return {
    type: 'frame-v2', protocolVersion: 2, id: 'session-1', seq: 6, baseSeq: 5,
    gridRevision: 8, baseGridRevision: 7, kind: 'delta', ansiPatch: '',
    surface: { id: 'live', epoch: 1, top: 1, rows, cols },
    changedRows: [1],
    surfaceDigest: '0'.repeat(64),
    cursor: { row: 1, col: 1, visible: true },
    ...overrides,
  };
}

// node:test's mock timers own setTimeout/Date; setImmediate is NOT mocked, and the digest chain
// resolves over several event-loop turns (crypto.subtle.digest). Same drain as the converge test.
// A fixed turn count raced the threadpool under gate load, so
// drain turns until `until()` holds, bounded by performance.now() (not mocked, unlike Date). With no
// predicate it drains the whole window: the negative check below must see the chain finish.
async function settle(until = null, maxMs = 2000) {
  const { performance } = require('node:perf_hooks');
  const deadline = performance.now() + maxMs;
  for (let turn = 0; ; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (turn >= 8 && until && until()) return;
    if (performance.now() >= deadline) return;
  }
}

test('the client sends exactly one surface-digest-probe per mismatch that sends a diag', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const cols = 12;
  const texts = ['hello world!', 'second line.'];
  const frame = mismatchingFrame(texts.length, cols);
  const term = clientTerm(texts, cols);
  const session = { _id: 'session-1', _stateSyncBaseline: { seq: 5, gridRevision: 7, surfaceEpoch: 1, socketGeneration: 1 } };
  const sent = [];
  let requests = 0;
  const deps = {
    cellCodec,
    requestKeyframe: () => { requests += 1; return true; },
    send: (payload) => { sent.push(payload); },
  };

  StateSyncClient._scheduleSurfaceConverge(session, term, frame, deps);
  t.mock.timers.tick(StateSyncClient.SURFACE_CONVERGE_QUIET_MS);
  await settle(() => requests >= 1 && sent.some((payload) => payload.type === 'surface-digest-probe'));

  assert.equal(requests, 1, 'the mismatch asks for one keyframe');
  const diags = sent.filter((payload) => payload.type === 'client-diag');
  const probes = sent.filter((payload) => payload.type === 'surface-digest-probe');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].event, 'surface-digest-mismatch');
  assert.equal(probes.length, 1, 'exactly one probe rides the diag');
  assert.deepEqual(probes[0], {
    type: 'surface-digest-probe',
    id: diags[0].id,
    seq: diags[0].details.seq,
    rows: diags[0].details.rows,
    cols: diags[0].details.cols,
    rowDigestPrefixes: diags[0].details.rowDigestPrefixes,
  });
  assert.equal(probes[0].rows, 2);
  assert.equal(probes[0].cols, cols);
  assert.equal(probes[0].rowDigestPrefixes.length, 2);
  for (const prefix of probes[0].rowDigestPrefixes) assert.match(prefix, /^[0-9a-f]{12}$/);

  // A second mismatch inside the backoff sends NEITHER: the probe is not its own event stream.
  t.mock.timers.tick(1000);
  StateSyncClient._scheduleSurfaceConverge(session, term, { ...frame, seq: 7, baseSeq: 6, gridRevision: 9, baseGridRevision: 8 }, deps);
  t.mock.timers.tick(StateSyncClient.SURFACE_CONVERGE_QUIET_MS);
  await settle(null, 250);
  assert.equal(requests, 1);
  assert.equal(sent.filter((payload) => payload.type === 'surface-digest-probe').length, 1);
  assert.equal(sent.filter((payload) => payload.type === 'client-diag').length, 1);
});

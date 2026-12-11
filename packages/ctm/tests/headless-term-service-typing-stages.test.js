'use strict';

// Drives the REAL headless-term-service through 'note-input' (interactionIds attached, the shape
// server.js now posts -- 'note-input', not 'feed', is the op that reaches BOTH
// transports for every keystroke, see lib/typing-worker-stages.js) followed by a plain 'feed',
// and asserts the worker-side typing-stage stamps posted back through the bound transport --
// worker-received / mirror-written / emit-offered on the happy path, and emit-refused with an
// exact gate + the in-flight fields when a frame is already in flight or the session is hidden.

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../../../tools/wait-for');
const svc = require('../lib/headless-term-service');
// The shadow
// echo matchers themselves, exercised against a real @xterm/headless buffer so the injected
// clock can be passed explicitly (no literal-ms sleeps anywhere below).
const workerStages = require('../lib/typing-worker-stages');
const { Terminal } = require('@xterm/headless');
const { STATE_SYNC_WINDOW_FRAMES } = require('../lib/state-sync/frame-emitter');

const messages = [];
svc.bindHeadlessTerminalService({ postMessage: (m) => { messages.push(m); } });

let _inputSeq = 0;
// `inputSeq` is optional -- a caller that wants to carry ids WITHOUT advancing
// entry.state.pendingInputSeq (see below) passes an explicit, already-used seq; the ids merge in
// the 'note-input' handler is unconditional either way (it does not gate on the seq comparison).
function noteInput(sessionId, interactionIds, inputSeq) {
  const seq = inputSeq === undefined ? (_inputSeq += 1) : inputSeq;
  return svc.handleMessage({ type: 'note-input', sessionId, inputSeq: seq, interactionIds });
}

function typingStagesFor(sessionId, since = 0) {
  return messages.slice(since).filter((m) => m && m.type === 'typing-stage' && m.sessionId === sessionId);
}

const settleFrame = (sinceCount) =>
  waitFor(() => messages.filter((m) => m.type === 'frame').length > sinceCount, {
    intervalMs: 10, label: 'settled frame emitted',
  });

// Declares a viewer for `id` and, since gaining a viewer forces its own immediate
// keyframe, waits for and acks that keyframe so the one-frame-in-flight
// rule does not block the content frame each test is actually proving. Returns the
// frame count immediately after the ack, so the caller's own baseline stays exact.
async function declareViewerAndSettle(id, clientId, socketGeneration) {
  const before = messages.filter((m) => m.type === 'frame' && m.id === id).length;
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId, socketGeneration }],
  });
  await waitFor(() => messages.filter((m) => m.type === 'frame' && m.id === id).length > before, {
    intervalMs: 10, label: `gain-keyframe settled for ${id}`,
  });
  const gainFrame = messages.filter((m) => m.type === 'frame' && m.id === id).at(-1);
  await svc.handleMessage({ type: 'ack', sessionId: id, seq: gainFrame.seq, clientId, socketGeneration });
}

const settleTypingStage = (sessionId, sinceIndex, stage) =>
  waitFor(() => typingStagesFor(sessionId, sinceIndex).some((m) => m.stage === stage), {
    intervalMs: 10, label: `typing-stage ${stage} for ${sessionId}`,
  });

// The 'note-input' shape server.js posts once a keystroke is a single printable
// grapheme -- the ids AND that key's predicted echo char.
function noteInputEcho(sessionId, interactionId, char, inputSeq) {
  const seq = inputSeq === undefined ? (_inputSeq += 1) : inputSeq;
  return svc.handleMessage({
    type: 'note-input',
    sessionId,
    inputSeq: seq,
    interactionIds: [interactionId],
    echo: { interactionId, char },
  });
}

const echoStagesFor = (sessionId, since = 0) =>
  typingStagesFor(sessionId, since).filter((m) => m.stage === 'echo-bytes' || m.stage === 'echo-cell');

const echoLabel = (m) => `${m.stage}:${m.interactionIds.join(',')}`;

// A bare mirror entry (term + state) for the unit-level matcher tests, built exactly like
// headless-term-service.js's getOrCreate does.
function makeMirrorEntry(cols = 40, rows = 10) {
  // allowProposedApi matches headless-term-service.js's own construction: `term.buffer.active`
  // (the cell matcher's read) is behind xterm's proposed-API gate.
  return { term: new Terminal({ cols, rows, allowProposedApi: true }), state: {} };
}

// Deterministic PRNG (mulberry32) -- no clock, no Math.random.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('note-input then feed stamps worker-received / mirror-written / emit-offered in order on the happy path', async () => {
  const id = 'typing-stage-happy';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'c1', socketGeneration: 1 });
  // Attach alone no longer implies visibility -- an explicit view declaration is required for any extraction.
  await declareViewerAndSettle(id, 'c1', 1);

  const since = messages.length;
  const framesBeforeContent = messages.filter((m) => m.type === 'frame').length;
  await noteInput(id, ['int-1', 'int-2']);
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'hello\r\n' });
  await settleFrame(framesBeforeContent);
  await settleTypingStage(id, since, 'emit-offered');

  const stages = typingStagesFor(id, since);
  const byStage = (stage) => stages.find((m) => m.stage === stage);
  const workerReceived = byStage('worker-received');
  const mirrorWritten = byStage('mirror-written');
  const emitOffered = byStage('emit-offered');
  assert.ok(workerReceived, 'worker-received stamped');
  assert.deepEqual(workerReceived.interactionIds, ['int-1', 'int-2']);
  assert.ok(mirrorWritten, 'mirror-written stamped');
  assert.deepEqual(mirrorWritten.interactionIds, ['int-1', 'int-2']);
  assert.ok(emitOffered, 'emit-offered stamped');
  assert.deepEqual(emitOffered.interactionIds, ['int-1', 'int-2']);
  // Order: worker-received (first feed dequeued since the note-input) before mirror-written
  // (xterm write callback) before emit-offered (settle timer reaching the emitter).
  assert.ok(stages.indexOf(workerReceived) < stages.indexOf(mirrorWritten));
  assert.ok(stages.indexOf(mirrorWritten) < stages.indexOf(emitOffered));
  // The frame actually shipped (a client is attached, nothing in flight yet) -- no refusal.
  assert.ok(!byStage('emit-refused'), 'no emit-refused on the happy path');

  // A LATER feed with no intervening note-input must not re-stamp worker-received -- the
  // awaiting-feed flag is one-shot per note-input.
  const sinceSecondFeed = messages.length;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'more\r\n' });
  await settleFrame(1);
  assert.ok(!typingStagesFor(id, sinceSecondFeed).some((m) => m.stage === 'worker-received'),
    'no worker-received on a feed with nothing newly pending');
});

// Pipelined deltas: REWRITTEN from the one-frame-in-flight contract. A keystroke behind a still-unacked
// keyframe is no longer refused -- its echo ships at once as a DELTA on that keyframe. The window
// bound ('window-full') is pinned in tests/state-sync-frame-emitter.test.js.
test('a second note-input+feed while a keyframe is in flight ships a delta on it at once (no emit-refused)', async () => {
  const id = 'typing-stage-inflight';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'c1', socketGeneration: 1 });
  // Gaining the viewer forces its own immediate, unconditional keyframe (baseSeq 0);
  // this test never acks it, so it stays in flight for the note-input+feed below.
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'c1', socketGeneration: 1 }],
  });
  await waitFor(() => messages.filter((m) => m.type === 'frame' && m.id === id).length > 0, {
    intervalMs: 10, label: `gain-keyframe settled for ${id}`,
  });
  const firstFrame = messages.filter((m) => m.type === 'frame' && m.id === id)[0];
  assert.ok(firstFrame, 'first (gain) frame shipped');
  assert.equal(firstFrame.baseSeq, 0, 'the gain frame is a keyframe');

  const armSeq = (_inputSeq += 1);
  const since = messages.length;
  await noteInput(id, ['int-inflight'], armSeq);
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'second\r\n' });
  await waitFor(() => messages.slice(since).some((m) => m.type === 'frame' && m.id === id), {
    intervalMs: 10, label: `delta behind the unacked keyframe for ${id}`,
  });

  const next = messages.slice(since).find((m) => m.type === 'frame' && m.id === id);
  assert.equal(next.baseSeq, firstFrame.seq, 'a delta based on the still-unacked keyframe');
  assert.equal(next.keyframe, false, 'not a second keyframe');
  assert.ok(!typingStagesFor(id, since).some((m) => m.stage === 'emit-refused'),
    'the keystroke was not held behind the in-flight frame');
});

test('a hidden mirror yields emit-refused with gate hidden', async () => {
  const id = 'typing-stage-hidden';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'c1', socketGeneration: 1 });
  // No viewer declared at all -- fully suppressed by construction (attach alone no
  // longer implies visibility).
  const since = messages.length;
  await noteInput(id, ['int-hidden']);
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'hidden\r\n' });
  await settleTypingStage(id, since, 'emit-refused');

  const refused = typingStagesFor(id, since).find((m) => m.stage === 'emit-refused');
  assert.ok(refused, 'emit-refused stamped for a hidden session');
  assert.deepEqual(refused.interactionIds, ['int-hidden']);
  assert.equal(refused.gate, 'hidden');
  // No frame was ever offered/sent for a fully suppressed session.
  assert.ok(!typingStagesFor(id, since).some((m) => m.stage === 'emit-offered'));
});

test('a feed with no preceding note-input stamps nothing (pool-host path: ids never ride feed)', async () => {
  const id = 'typing-stage-no-note-input';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'c1', socketGeneration: 1 });
  await declareViewerAndSettle(id, 'c1', 1);

  const since = messages.length;
  const framesBefore = messages.filter((m) => m.type === 'frame').length;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'no ids\r\n' });
  await settleFrame(framesBefore);
  assert.deepEqual(typingStagesFor(id, since), []);
});

// --- Shadow echo matchers:
// Shadow-only: the two new stages are stamped
// per-key, never on the session's whole pending set, and nothing here changes any existing stage.

test('the feed that writes the predicted char stamps echo-bytes AND echo-cell, for that id only', async () => {
  const id = 'typing-echo-single';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  const since = messages.length;
  await noteInputEcho(id, 'A', 'x');
  await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[32mx\x1b[0m' });

  const echoes = echoStagesFor(id, since);
  assert.deepEqual(echoes.map((m) => m.stage), ['echo-bytes', 'echo-cell'],
    'the SGR-wrapped echo hits both matchers, exactly once each');
  for (const message of echoes) {
    assert.deepEqual(message.interactionIds, ['A'], 'stamped on the arming key only, never the pending set');
    assert.equal(message.sessionId, id);
  }
});

test('counter-test -- a spinner tick stamps neither pending key, and only B stamps for its own char', async () => {
  const id = 'typing-echo-two-keys';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  const since = messages.length;

  // A is armed at the cursor (row 0, col 0); the 'a' feed moves the cursor to col 1, then B is
  // armed there -- so both predictions are pending, at different cells, when the spinner ticks.
  await noteInputEcho(id, 'A', 'x');
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'a' });
  await noteInputEcho(id, 'B', 'y');
  assert.deepEqual(echoStagesFor(id, since), [], 'moving the cursor is not an echo');
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'spinner ⠋' });
  assert.deepEqual(echoStagesFor(id, since), [], 'a spinner tick is not the echo of either key');

  // Walk the cursor back to B's own cell and write B's char there: only B may stamp.
  await svc.handleMessage({ type: 'feed', sessionId: id, data: '\r' });
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'a' });
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'y' });

  assert.deepEqual(echoStagesFor(id, since).map(echoLabel), ['echo-bytes:B', 'echo-cell:B']);
});

test('echo-bytes follows the byte stream even at the wrong row; echo-cell requires the predicted buffer', async () => {
  const wrongRow = 'typing-echo-wrong-row';
  await svc.handleMessage({ type: 'create', sessionId: wrongRow, cols: 40, rows: 10 });
  const since = messages.length;
  await noteInputEcho(wrongRow, 'R', 'x');
  await svc.handleMessage({ type: 'feed', sessionId: wrongRow, data: '\r\nx' }); // x lands one row below
  assert.deepEqual(echoStagesFor(wrongRow, since).map(echoLabel), ['echo-bytes:R'],
    'the stream carried x, the predicted cell did not');

  const altBuffer = 'typing-echo-alt-buffer';
  await svc.handleMessage({ type: 'create', sessionId: altBuffer, cols: 40, rows: 10 });
  const altSince = messages.length;
  await noteInputEcho(altBuffer, 'ALT', 'x');
  await svc.handleMessage({ type: 'feed', sessionId: altBuffer, data: '\x1b[?1049h' });
  await svc.handleMessage({ type: 'feed', sessionId: altBuffer, data: '\x1b[32mx\x1b[0m' });
  assert.deepEqual(echoStagesFor(altBuffer, altSince).map(echoLabel), ['echo-bytes:ALT'],
    'a prediction armed in the normal buffer never matches a cell in the alternate one');
});

test('predictions expire on the injected clock and the pending set is capped at 24', () => {
  const entry = makeMirrorEntry();
  const posted = [];
  const post = (message) => posted.push(message);

  workerStages.armEchoPrediction(entry, { interactionIds: ['E1'], echo: { interactionId: 'E1', char: 'x' } });
  assert.equal(entry.state.echoPredictions.length, 1);
  assert.equal(entry.state.typingIdsAwaitingFeed, true, 'armEchoPrediction keeps the pending-id contract');

  const armedAt = entry.state.echoPredictions[0].armedAt;
  workerStages.matchEchoPredictions(post, 's', entry, 'zzzz', armedAt + 9_999);
  assert.equal(entry.state.echoPredictions.length, 1, 'still inside the 10s window');
  workerStages.matchEchoPredictions(post, 's', entry, 'zzzz', armedAt + 10_001);
  assert.equal(entry.state.echoPredictions.length, 0, 'dropped past 10s with no echo');
  assert.deepEqual(posted, [], 'an unmatched feed stamps nothing');

  // 1,000 armed keys with no echo at all: bounded at 24, oldest dropped first.
  const flood = makeMirrorEntry();
  let peak = 0;
  for (let i = 0; i < 1000; i += 1) {
    workerStages.armEchoPrediction(flood, { echo: { interactionId: `k${i}`, char: 'x' } });
    peak = Math.max(peak, flood.state.echoPredictions.length);
  }
  assert.equal(peak, 24);
  assert.equal(flood.state.echoPredictions.length, 24);
  assert.equal(flood.state.echoPredictions[0].interactionId, 'k976', 'the oldest 976 were dropped');
});

test('isSingleGraphemeEcho admits one printable grapheme of at most 4 bytes and nothing else', () => {
  for (const accepted of ['x', 'Z', '9', 'é', 'é', '\u{1F600}']) {
    assert.equal(workerStages.isSingleGraphemeEcho(accepted), true, `${JSON.stringify(accepted)} is one printable grapheme`);
  }
  for (const rejected of [
    '', '\r', '\n', '\t', '\x7f', '\x1b[A', 'hello', 'ab', '\u{1F600}\u{1F600}',
    null, undefined, 42, ['x'],
  ]) {
    assert.equal(workerStages.isSingleGraphemeEcho(rejected), false,
      `${JSON.stringify(rejected)} must not arm an echo prediction`);
  }
});

test('meta-test: 24 pending predictions under a 2,000-chunk stream never stamp a key whose cell never held its char', () => {
  const entry = makeMirrorEntry(24, 8);
  // Same synchronous parse the mirror itself uses for a feed (headless-term-service.js's
  // _writeHeadlessSync): the public write callback lags the parser, and this test must read the
  // cell the stream produced, not the one before it.
  const writeMirror = (data) => entry.term._core.writeSync(data);
  const random = mulberry32(0x5eed);
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 .,-';
  // 24 predictions, each at its own cell, all with UPPERCASE chars: the lowercase/digit/space
  // stream below can never produce one, so any stamp would be a false positive by construction.
  const armed = [];
  for (let i = 0; i < 24; i += 1) {
    writeMirror('\r\n');
    const char = String.fromCharCode(65 + i); // 'A'..'X'
    const interactionId = `e${i}`;
    workerStages.armEchoPrediction(entry, { echo: { interactionId, char } });
    const prediction = entry.state.echoPredictions.at(-1);
    armed.push({ interactionId, char, row: prediction.row, col: prediction.col });
  }
  assert.equal(entry.state.echoPredictions.length, 24);
  const byId = new Map(armed.map((p) => [p.interactionId, p]));

  const stamps = [];
  const post = (message) => {
    stamps.push(message);
    // Invariant checked from the mirror itself at the instant of the stamp.
    const prediction = byId.get(message.interactionIds[0]);
    if (message.stage === 'echo-cell' && prediction) {
      const actual = entry.term.buffer.active.getLine(prediction.row)?.getCell(prediction.col)?.getChars();
      assert.equal(actual, prediction.char, 'echo-cell fires only for a cell that really holds the char');
    }
  };

  let pendingPeak = 0;
  let now = entry.state.echoPredictions[0].armedAt;
  for (let i = 0; i < 2000; i += 1) {
    let chunk = '';
    const length = 1 + Math.floor(random() * 12);
    for (let j = 0; j < length; j += 1) chunk += alphabet[Math.floor(random() * alphabet.length)];
    writeMirror(chunk);
    now += 3; // 2,000 chunks * 3ms = 6s, inside the 10s window
    workerStages.matchEchoPredictions(post, 's', entry, chunk, now);
    pendingPeak = Math.max(pendingPeak, entry.state.echoPredictions.length);
  }

  assert.ok(entry.term.buffer.active.length > 8, 'the stream really reached the mirror');
  assert.deepEqual(stamps, [], 'no key is stamped for a char its predicted cell never received');
  assert.ok(pendingPeak <= 24, `pending predictions stayed bounded (peak ${pendingPeak})`);
});

// --- In-flight round-trip report:
// Report-only: the ack path itself is unchanged, and the
// `inflight-acked` stage is not part of any interaction's sequence.

test('a matched ack posts inflight-acked with the main leg passed through and the window size', async () => {
  const id = 'typing-stage-inflight-acked';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'c1', socketGeneration: 1 });
  // Declare the viewer but do not ack the gain keyframe yet: that frame stays in flight, which is
  // the pre-condition for the report this test asserts.
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'c1', socketGeneration: 1 }],
  });
  await waitFor(() => messages.filter((m) => m.type === 'frame' && m.id === id).length > 0, {
    intervalMs: 10, label: `gain-keyframe settled for ${id}`,
  });
  const gainFrame = messages.filter((m) => m.type === 'frame' && m.id === id).at(-1);

  // A keystroke pending while that frame is still unacked -- the report is priced against it.
  const since = messages.length;
  await noteInput(id, ['int-acked']);

  await svc.handleMessage({
    type: 'ack', sessionId: id, seq: gainFrame.seq, clientId: 'c1', socketGeneration: 1, mainRttMs: 12,
  });
  await settleTypingStage(id, since, 'inflight-acked');
  const acked = typingStagesFor(id, since).find((m) => m.stage === 'inflight-acked');
  assert.deepEqual(acked.interactionIds, ['int-acked'], 'reported against the still-pending key');
  assert.equal(acked.inFlightSeq, gainFrame.seq, 'the seq the ack retired');
  assert.equal(acked.mainRttMs, 12, 'the main-side leg rides through from the server ack message');
  assert.ok(Number.isFinite(acked.hostRttMs) && acked.hostRttMs >= 0, 'the host leg is measured in the emitter');
  assert.equal(acked.windowFrames, STATE_SYNC_WINDOW_FRAMES, 'the window size in force');
});

test('an ack for a seq that is not in flight posts no inflight-acked report', async () => {
  const id = 'typing-stage-inflight-stale';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'c1', socketGeneration: 1 });
  // Same shape as the test above: the gain keyframe stays in flight, so a pending key exists and a
  // WRONG seq has something to (incorrectly) report against.
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'c1', socketGeneration: 1 }],
  });
  await waitFor(() => messages.filter((m) => m.type === 'frame' && m.id === id).length > 0, {
    intervalMs: 10, label: `gain-keyframe settled for ${id}`,
  });
  const gainFrame = messages.filter((m) => m.type === 'frame' && m.id === id).at(-1);

  const since = messages.length;
  await noteInput(id, ['int-stale']);
  await svc.handleMessage({ type: 'ack', sessionId: id, seq: 424242, clientId: 'c1', socketGeneration: 1, mainRttMs: 12 });
  // Causal barrier: the REAL ack for the in-flight frame must produce the report, and it must be
  // the only one -- a stale seq adds nothing, before or after it.
  await svc.handleMessage({ type: 'ack', sessionId: id, seq: gainFrame.seq, clientId: 'c1', socketGeneration: 1, mainRttMs: 12 });
  await settleTypingStage(id, since, 'inflight-acked');
  const reports = typingStagesFor(id, since).filter((m) => m.stage === 'inflight-acked');
  assert.equal(reports.length, 1, 'exactly one report: the stale seq was ignored');
  assert.equal(reports[0].inFlightSeq, gainFrame.seq);
});

// ── scrub-normal-under-alt ──
// 'scrub-normal-under-alt' cleans a LIVE mirror in place -- drop the normal-buffer residue under its one
// unclosed alt enter, keep the alternate picture byte-for-byte, and archive nothing (RIS discards rows
// without firing onTrim). ─────────────────────────────────────────────────────────────────────────────
function scratchResult(requestId, since) {
  const found = messages.slice(since).find((m) => m.type === 'scrub-normal-under-alt-result' && m.requestId === requestId);
  return waitFor(() => found || null, { intervalMs: 5, label: `scrub result ${requestId}` });
}

async function scrubMirror(sessionId, requestId) {
  const since = messages.length;
  await svc.handleMessage({ type: 'scrub-normal-under-alt', sessionId, requestId });
  return scratchResult(requestId, since);
}

function activeBufferLines(term) {
  const buf = term.buffer.active;
  const out = [];
  for (let i = 0; i < buf.length; i += 1) out.push(buf.getLine(i).translateToString(true));
  return out;
}
function normalNonBlankLines(term) {
  const buf = term.buffer.normal;
  const out = [];
  for (let i = 0; i < buf.length; i += 1) {
    const text = buf.getLine(i).translateToString(true).trim();
    if (text) out.push(text);
  }
  return out;
}

test('an alt-active mirror with residue is scrubbed -- normal buffer emptied, alt picture kept', async () => {
  const id = `scrub-alt-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  try {
    const entry = svc.getOrCreate(id);
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '❯ stale one\r\n❯ stale two\r\n\x1b[?1049h\x1b[HALT PICTURE' });
    assert.equal(entry.term.buffer.active.type, 'alternate', 'the fixture ends on the alternate screen');
    assert.deepEqual(normalNonBlankLines(entry.term), ['❯ stale one', '❯ stale two'], 'the stale residue is in the normal buffer');
    const altBefore = activeBufferLines(entry.term);

    const result = await scrubMirror(id, 'r-main');
    assert.equal(result.scrubbed, true);
    assert.ok(result.normalPrefixBytesDropped > 0, 'the stale prefix is counted as dropped');
    assert.equal(result.bufferTypeAfter, 'alternate');
    assert.deepEqual(normalNonBlankLines(entry.term), [], 'the residue must be gone from the normal buffer');
    assert.deepEqual(activeBufferLines(entry.term), altBefore, 'the alternate picture must be unchanged');

    const again = await scrubMirror(id, 'r-again');
    assert.equal(again.scrubbed, false);
    assert.equal(again.reason, 'nothing-to-drop', 'a second scrub has nothing left to drop');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('a normal-buffer mirror reports not-alternate and is left untouched', async () => {
  const id = `scrub-inline-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  try {
    const entry = svc.getOrCreate(id);
    await svc.handleMessage({ type: 'feed', sessionId: id, data: 'inline line one\r\ninline line two' });
    const before = activeBufferLines(entry.term);
    const result = await scrubMirror(id, 'r-inline');
    assert.equal(result.scrubbed, false);
    assert.equal(result.reason, 'not-alternate');
    assert.deepEqual(activeBufferLines(entry.term), before, 'an inline mirror is never rewritten');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('a scrub for an unknown session reports no-entry', async () => {
  const result = await scrubMirror('scrub-missing-session', 'r-missing');
  assert.equal(result.scrubbed, false);
  assert.equal(result.reason, 'no-entry');
});

test('a feed enqueued right after the scrub request lands after the scrubbed picture', async () => {
  const id = `scrub-order-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  try {
    const entry = svc.getOrCreate(id);
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '❯ residue\r\n\x1b[?1049h\x1b[HORIGINAL PICTURE' });
    // Both enqueued on the session chain in this order, with no await between them.
    const scrubP = svc.handleMessage({ type: 'scrub-normal-under-alt', sessionId: id, requestId: 'r-order' });
    const feedP = svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[1;1HAFTER FEED' });
    await Promise.all([scrubP, feedP]);
    assert.deepEqual(normalNonBlankLines(entry.term), [], 'the residue is still gone after the feed');
    const alt = activeBufferLines(entry.term);
    assert.ok(alt[0].includes('AFTER FEED'),
      `the feed must be written after the scrubbed picture, not under it; alt row 0 was ${JSON.stringify(alt[0])}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});
// The archive check (a real on-disk archive) lives in tests/headless-seed-pushout.test.js.

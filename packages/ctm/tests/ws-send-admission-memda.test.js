'use strict';

// Repurposed from the retired client-visibility/hidden-digest coverage -- DROPPED_HIDDEN no
// longer exists (there is no more server-inferred hidden state; view is the only visibility
// input). With admission forced to DROPPED_BACKPRESSURE for every channel, frames still
// arrive, because the frame channel bypasses admitWsSend entirely (server.js's 'frame'
// worker-message handler calls client.send directly -- see
// tests/state-sync-frame-fanout-undeliverable.test.js for that fan-out-level coverage).

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  ADMISSION_RESULTS,
  classifyWsPayload,
  sendFrame,
  wsSend,
} = require('../lib/ws-send-admission');

function socket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(payload) { this.sent.push(JSON.parse(payload)); },
  };
}

test('DROPPED_HIDDEN no longer exists as an admission result', () => {
  assert.equal('DROPPED_HIDDEN' in ADMISSION_RESULTS, false);
  // DEFERRED_BULK is the NEW result a bulk
  // frame over the bulk high-water returns (it used to be DROPPED_BACKPRESSURE). The pin is updated
  // because this change deliberately changes that outcome.
  assert.deepEqual(Object.keys(ADMISSION_RESULTS).sort(),
    ['CLOSED_BACKPRESSURE', 'COALESCED', 'DEFERRED_BULK', 'DROPPED_BACKPRESSURE', 'DROPPED_DIET', 'SENT'].sort());
});

test('Memda websocket traffic has an explicit terminal/stream contract', () => {
  for (const type of [
    'memda-error',
    'memda-response',
    'memda-user',
    'memda-permission-request',
    'memda-permission-response',
    'memda-permission-ack',
  ]) {
    assert.equal(classifyWsPayload({ type }), 'interactive', type);
  }
  for (const type of ['memda-progress', 'memda-transcript-append']) {
    assert.equal(classifyWsPayload({ type }), 'stream', type);
  }
  assert.equal(classifyWsPayload({ type: 'work-state' }), 'interactive');
});

test('admission has no visibility input -- every channel is admitted the same way regardless of any client-side visibility state the caller might (no longer) pass', () => {
  const ws = socket();
  assert.equal(wsSend(ws, {
    type: 'memda-error',
    id: 'session-a',
    error: 'failed',
  }, { visibility: 'hidden' }), ADMISSION_RESULTS.SENT);
  assert.deepEqual(ws.sent, [{
    type: 'memda-error',
    id: 'session-a',
    error: 'failed',
  }]);

  assert.equal(wsSend(ws, {
    type: 'memda-progress',
    id: 'session-a',
    event: { type: 'thinking', seq: 1 },
  }, { visibility: 'hidden' }), ADMISSION_RESULTS.SENT);
});

test('Memda progress uses the stream high-water mark rather than the bulk mark', () => {
  const ws = socket();
  ws.bufferedAmount = 512 * 1024;

  assert.equal(wsSend(ws, {
    type: 'memda-progress',
    id: 'session-a',
    event: { type: 'thinking' },
  }), ADMISSION_RESULTS.SENT);

  ws.bufferedAmount = 2 * 1024 * 1024;
  assert.equal(wsSend(ws, {
    type: 'memda-progress',
    id: 'session-a',
    event: { type: 'thinking' },
  }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE);
});

// The core assertion -- frames bypass admission entirely, so an admission decision
// that would drop every stream/bulk channel (forced DROPPED_BACKPRESSURE below via a buffer
// above both high-water marks) has no bearing on whether a frame is deliverable. server.js's
// frame fan-out never calls wsSend/admitWsSend for channel:'frame' -- it calls client.send
// directly, so it is not modeled by decideWsAdmission's channel/trafficClass at all.
test('with admission forced to DROPPED_BACKPRESSURE for stream/bulk channels, frames still arrive (the frame channel never calls admission)', () => {
  const ws = socket();
  // Above both high-water marks (stream 1 MiB, bulk 256 KiB), below the 8 MiB hard ceiling.
  ws.bufferedAmount = 2 * 1024 * 1024;
  assert.equal(wsSend(ws, { type: 'terminal-tail', id: 'session-a' }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE);
  // A bulk `sessions` frame over the bulk mark is DEFERRED, not dropped — the caller may
  // hold it (latest wins) and flush on drain. The stream frame above is still shed exactly as before.
  assert.equal(wsSend(ws, { type: 'sessions' }), ADMISSION_RESULTS.DEFERRED_BULK);
  // A frame send bypasses wsSend entirely (the real fan-out calls ws.send directly) -- modeled
  // here by calling the socket's own send, exactly as server.js's fan-out does, with no
  // admission call in between and no dependency on bufferedAmount.
  ws.send(JSON.stringify({ type: 'frame', id: 'session-a', seq: 1 }));
  assert.deepEqual(ws.sent.at(-1), { type: 'frame', id: 'session-a', seq: 1 });
});

// sendFrame is the one off-protocol-send-lint-legal primitive the frame fan-out
// calls instead of a raw client.send -- closed/throwing sockets are the only non-delivery.
test('sendFrame: closed socket returns false without calling send', () => {
  const ws = { readyState: 3, send() { throw new Error('must not be called'); } };
  assert.equal(sendFrame(ws, '{"type":"frame"}'), false);
  assert.equal(sendFrame(null, '{"type":"frame"}'), false);
});

test('sendFrame: a throwing send returns false and reports the cause once per socket', (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  const ws = { readyState: 1, clientId: 'client-x', socketGeneration: 2, send() { throw new Error('boom'); } };
  assert.equal(sendFrame(ws, '{"type":"frame"}'), false);
  assert.equal(sendFrame(ws, '{"type":"frame"}'), false);
  assert.equal(warnings.length, 1, 'logged once per socket, not at frame rate');
  assert.match(warnings[0], /sendFrame threw client=client-x gen=2: boom/);
});

test('sendFrame: an open socket returns true and calls send once with the exact encoded string', () => {
  const calls = [];
  const ws = { readyState: 1, send(encoded) { calls.push(encoded); } };
  const encoded = '{"type":"frame","seq":1}';
  assert.equal(sendFrame(ws, encoded), true);
  assert.deepEqual(calls, [encoded]);
});

// Structural pin: sendFrame's source never references decideWsAdmission -- frames bypass the
// admission decision entirely, not just in the socket states exercised above.
test('sendFrame never calls decideWsAdmission -- structural pin', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws-send-admission.js'), 'utf8');
  const start = src.indexOf('function sendFrame(');
  assert.ok(start >= 0, 'sendFrame must exist');
  const end = src.indexOf('\n}', start) + 2;
  const body = src.slice(start, end);
  assert.doesNotMatch(body, /decideWsAdmission/, 'sendFrame must never call decideWsAdmission');
  assert.doesNotMatch(body, /_ctmAdmission/, 'sendFrame must never touch admission state');
});

// --- Transcript-append lifecycle ---------
// The `memda-transcript-append` channel carries BOTH replaceable stream samples and turn
// LIFECYCLE control notifications. server.js's _recordMemdaTranscriptAppend emits recordType
// 'user'/'assistant' rows and bare `partType: 'turn_terminal'` parts (lib/memda/turn.js appends
// the durable user row BEFORE the optional interactive `memda-user` echo), and the real client
// (public/js/memda-session.js handleTranscriptAppend) reacts to exactly those three by flipping
// generating state or forcing a refetch. Shedding them as replaceable stream samples is what left
// a live turn reading isGenerating=false. This mirrors the client's own
// `String(value || '').toLowerCase()` normalization so the two ends cannot disagree about which
// appends are lifecycle. Every other append (memda_part, progress, unknown/missing role) stays a
// replaceable stream sample, and the hard ceiling / sustained-behind close are untouched.

function transcriptAppend(extra = {}) {
  return Object.assign({
    type: 'memda-transcript-append',
    id: 'session-a',
    sessionId: 'session-a',
  }, extra);
}

test('transcript-append lifecycle roles are interactive (mixed case, object and encoded JSON)', () => {
  for (const [label, payload] of [
    ['recordType=user', transcriptAppend({ recordType: 'user' })],
    ['recordType=assistant', transcriptAppend({ recordType: 'assistant' })],
    ['partType=turn_terminal', transcriptAppend({ recordType: 'memda_part', partType: 'turn_terminal' })],
    ['recordType=USER', transcriptAppend({ recordType: 'USER' })],
    ['recordType=Assistant', transcriptAppend({ recordType: 'Assistant' })],
    ['partType=TURN_TERMINAL', transcriptAppend({ recordType: 'memda_part', partType: 'TURN_TERMINAL' })],
    ['recordType=user encoded JSON', JSON.stringify(transcriptAppend({ recordType: 'user' }))],
    ['partType=Turn_Terminal encoded JSON', JSON.stringify(transcriptAppend({ partType: 'Turn_Terminal' }))],
  ]) {
    assert.equal(classifyWsPayload(payload), 'interactive', `${label} is a lifecycle control notification`);
  }
});

test('ordinary parts, progress and unknown/missing roles stay on the stream lane', () => {
  for (const [label, payload] of [
    ['memda_part record', transcriptAppend({ recordType: 'memda_part', partType: 'text' })],
    ['plain text part', transcriptAppend({ recordType: 'memda_part', partType: 'text_delta' })],
    ['no role at all', transcriptAppend({})],
    ['empty recordType', transcriptAppend({ recordType: '' })],
    ['unknown recordType', transcriptAppend({ recordType: 'session_meta' })],
    ['unknown partType', transcriptAppend({ recordType: 'memda_part', partType: 'summary' })],
    ['non-string role', transcriptAppend({ recordType: 7 })],
    ['encoded ordinary part', JSON.stringify(transcriptAppend({ recordType: 'memda_part', partType: 'text' }))],
    ['progress', { type: 'memda-progress', id: 'session-a', event: { type: 'thinking' } }],
    ['encoded progress', JSON.stringify({ type: 'memda-progress', id: 'session-a' })],
  ]) {
    assert.equal(classifyWsPayload(payload), 'stream', `${label} remains a replaceable stream sample`);
  }
});

test('undecodable payload treatment is unchanged (malformed JSON and Buffer keep the default lane)', () => {
  // Pinned deliberately: neither of these is a lifecycle notification, and neither was a stream
  // sample before this change either -- the payload simply does not decode, so the channel is
  // empty and the classifier's legacy default lane applies. The fix must not silently move them.
  assert.equal(classifyWsPayload('{not json'), 'interactive');
  assert.equal(classifyWsPayload(Buffer.from('{"type":"memda-transcript-append","recordType":"user"}')), 'interactive');
});

test('a valid explicit class wins first, then the resolved channel decides the lane', () => {
  const lifecycle = transcriptAppend({ recordType: 'user' });
  assert.equal(classifyWsPayload(lifecycle, 'stream'), 'stream', 'an explicit stream class still wins over the payload');
  assert.equal(classifyWsPayload(lifecycle, 'bulk'), 'bulk');
  assert.equal(classifyWsPayload(lifecycle, 'interactive'), 'interactive');
  assert.equal(classifyWsPayload({ type: 'memda-progress' }, 'interactive'), 'interactive');
  assert.equal(classifyWsPayload(lifecycle, 'not-a-class'), 'interactive', 'an unknown explicit class is ignored and the payload decides');

  // channel = payloadChannel(payload, explicitChannel): an explicit channel wins channel selection,
  // so the lifecycle refinement applies to whichever channel was actually resolved.
  assert.equal(classifyWsPayload({ type: 'memda-progress', recordType: 'user' }, '', 'memda-transcript-append'), 'interactive');
  assert.equal(classifyWsPayload(lifecycle, '', 'memda-progress'), 'stream', 'an explicit non-transcript channel keeps its own lane');
  assert.equal(classifyWsPayload(lifecycle, '', 'memda-user'), 'interactive');
  assert.equal(classifyWsPayload(lifecycle, '', 'sessions'), 'bulk');
  assert.equal(classifyWsPayload(lifecycle, '', 'socket-unknown'), 'interactive', 'an unknown explicit channel keeps the legacy default lane');
});

test('above the stream high water (below the hard ceiling) lifecycle appends are admitted while ordinary stream samples are still shed', () => {
  const ws = socket();
  ws.bufferedAmount = 2 * 1024 * 1024; // > 1 MiB stream high water, < 8 MiB hard ceiling

  assert.equal(wsSend(ws, JSON.stringify(transcriptAppend({ recordType: 'user' })), {
    channel: 'memda-transcript-append',
    sessionId: 'session-a',
  }), ADMISSION_RESULTS.SENT, 'the turn opener is a control notification, not a replaceable sample');
  assert.equal(wsSend(ws, transcriptAppend({ recordType: 'assistant' }), {
    channel: 'memda-transcript-append',
    sessionId: 'session-a',
  }), ADMISSION_RESULTS.SENT, 'the assistant row that ends the turn is admitted too');
  assert.equal(wsSend(ws, JSON.stringify(transcriptAppend({ recordType: 'memda_part', partType: 'turn_terminal' })), {
    channel: 'memda-transcript-append',
    sessionId: 'session-a',
  }), ADMISSION_RESULTS.SENT, 'the bare turn_terminal part forces a refetch and is admitted too');

  assert.equal(wsSend(ws, JSON.stringify(transcriptAppend({ recordType: 'memda_part', partType: 'text' })), {
    channel: 'memda-transcript-append',
    sessionId: 'session-a',
  }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE, 'an ordinary part is still a replaceable stream sample');
  assert.equal(wsSend(ws, { type: 'memda-progress', id: 'session-a', event: { type: 'thinking' } }, {
    channel: 'memda-progress',
    sessionId: 'session-a',
  }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE, 'progress is still a replaceable stream sample');
  assert.equal(ws.sent.length, 3, 'exactly the three lifecycle notifications reached the socket');
});

test('the lifecycle lane does not bypass either hard close (ceiling or sustained-behind)', () => {
  const closes = [];
  const overCeiling = socket();
  overCeiling.close = (code, reason) => closes.push({ code, reason });
  overCeiling.bufferedAmount = 9 * 1024 * 1024; // > the 8 MiB hard ceiling
  assert.equal(wsSend(overCeiling, JSON.stringify(transcriptAppend({ recordType: 'user' })), {
    channel: 'memda-transcript-append',
    sessionId: 'session-a',
    closeLogFn: () => {},
  }), ADMISSION_RESULTS.CLOSED_BACKPRESSURE);
  assert.deepEqual(closes, [{ code: 4009, reason: 'backpressure' }]);
  assert.equal(overCeiling.sent.length, 0);

  const T0 = 1_700_000_000_000;
  const behind = socket();
  behind.close = (code, reason) => closes.push({ code, reason });
  behind.bufferedAmount = 512 * 1024; // under the ceiling: only the sustained-behind window can close
  assert.equal(wsSend(behind, { type: 'memda-progress', id: 'session-a' }, {
    channel: 'memda-progress',
    sessionId: 'session-a',
    streamHighWaterBytes: 1024,
    now: T0,
  }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE, 'the stream drop arms the sustained-behind window');
  assert.equal(wsSend(behind, JSON.stringify(transcriptAppend({ recordType: 'user' })), {
    channel: 'memda-transcript-append',
    sessionId: 'session-a',
    now: T0 + 121_000,
    closeLogFn: () => {},
  }), ADMISSION_RESULTS.CLOSED_BACKPRESSURE, 'a genuinely stuck socket still closes, lifecycle class or not');
  assert.deepEqual(closes, [{ code: 4009, reason: 'backpressure' }, { code: 4009, reason: 'backpressure' }]);
});

test('CTM_MEMDA_WS_CLASS_SPLIT=0 keeps the pre-change lane assignment (opt-out behavior unchanged)', () => {
  const previous = process.env.CTM_MEMDA_WS_CLASS_SPLIT;
  process.env.CTM_MEMDA_WS_CLASS_SPLIT = '0';
  try {
    const ws = socket();
    ws.bufferedAmount = 2 * 1024 * 1024;
    // Split off: the channel falls through to the memda-* bulk rule, exactly as before.
    assert.equal(classifyWsPayload(transcriptAppend({ recordType: 'user' })), 'bulk');
    // The class is still `bulk`, but a bulk frame over the 256 KiB mark is now DEFERRED
    // (not written, never closed) rather than DROPPED — the lane assignment itself is what this test
    // pins, and it is unchanged; only the over-high-water outcome moved.
    assert.equal(wsSend(ws, JSON.stringify(transcriptAppend({ recordType: 'user' })), {
      channel: 'memda-transcript-append',
      sessionId: 'session-a',
    }), ADMISSION_RESULTS.DEFERRED_BULK, '2 MiB is above the 256 KiB bulk mark');
    assert.equal(ws.sent.length, 0);
  } finally {
    if (previous === undefined) delete process.env.CTM_MEMDA_WS_CLASS_SPLIT;
    else process.env.CTM_MEMDA_WS_CLASS_SPLIT = previous;
  }
});

// ------------------------------------------------------------------------------------------------
// The peer-wire counter AT the websocket send boundary.
//
// `wsSend`/`sendFrame` are the two places this process hands application bytes to a socket. Each
// notes ONE frame per ACCEPTED send, measured from the payload it already encoded — so the counter
// describes the bytes SUBMITTED to the socket (OS delivery and TLS framing are not measurable here
// and stay `transportBytes: null`), never an ACK or a network delivery. A socket with no TRUSTED
// peer principal (an ordinary hub browser) is not counted at all; a dropped, closed or throwing send
// counts nothing; and a malformed note can never change the send's outcome or stop a callback
// settling.
// ------------------------------------------------------------------------------------------------
const peerWire = require('../lib/peer-wire-traffic');
const { DOMAINS: TRAFFIC_DOMAINS, KINDS: TRAFFIC_KINDS } = require('../lib/peer-traffic-accounting');
const fs = require('node:fs');
const path = require('node:path');

/** A hub/PEER websocket: the relay handshake stamps the trusted principal onto `ws.auth`. */
function peerSocket(peerId) {
  const ws = socket();
  ws.auth = { peerInstanceId: peerId };
  return ws;
}

/** The counter row for one peer, or null. */
function trafficRow(peerId) {
  return peerWire.snapshot().peers.find((row) => row.peerId === peerId) || null;
}

test('classifyFrame is a CLOSED factory — real frame types land in their domain/kind, an unknown type is control/data and never a new bucket', () => {
  for (const [type, domain, kind] of [
    ['sessions', 'catalog', 'full'],
    ['sessions-delta', 'catalog', 'delta'],
    ['list', 'control', 'checkpoint'],
    ['frame', 'terminal', 'data'],
    ['frame-v2', 'terminal', 'data'],
    ['terminal-frame', 'terminal', 'data'],
    ['terminal-dirty', 'terminal', 'data'],
    ['output', 'terminal', 'data'],
    ['output-batch', 'terminal', 'data'],
    ['keyframe', 'terminal', 'data'],
    ['memda-history', 'history', 'data'],
    ['history', 'history', 'data'],
    ['load-history', 'history', 'data'],
    ['history-page', 'history', 'data'],
    ['asset', 'assets', 'data'],
    ['image-blob', 'assets', 'data'],
    ['attachment', 'assets', 'data'],
    ['ping', 'health', 'checkpoint'],
    ['pong', 'health', 'checkpoint'],
    ['hello', 'health', 'checkpoint'],
  ]) {
    assert.deepEqual(peerWire.classifyFrame(type), { domain, kind }, type);
  }
  for (const unknown of ['mystery', 'a-brand-new-type', '', undefined, null, 7, {}, 'constructor', '__proto__', 'toString']) {
    assert.deepEqual(peerWire.classifyFrame(unknown), { domain: 'control', kind: 'data' }, `unknown type ${String(unknown)}`);
  }
  // Closed: whatever the type is, the counter's OWN vocabularies are the only values produced.
  for (const type of [...Object.keys(peerWire.FRAME_CLASSES), 'whatever-a-caller-mints', 'history-tomorrow']) {
    const cls = peerWire.classifyFrame(type);
    assert.ok(TRAFFIC_DOMAINS.includes(cls.domain), `${type} -> ${cls.domain}`);
    assert.ok(TRAFFIC_KINDS.includes(cls.kind), `${type} -> ${cls.kind}`);
  }
});

test('the helper is a LEAF — it requires the counter only, so no require cycle can open', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'peer-wire-traffic.js'), 'utf8');
  const required = [...source.matchAll(/require\(([^)]+)\)/g)].map((match) => match[1].trim());
  assert.deepEqual(required, ["'./peer-traffic-accounting'"]);
  assert.equal(source.includes('setTimeout'), false, 'no timer');
  assert.equal(source.includes('JSON.parse'), false, 'no parse of any payload');
});

test('wsSend counts ONE frame per accepted peer send, in the EXACT UTF-8 bytes of the payload it already encoded', () => {
  peerWire.resetForTests();
  const ws = peerSocket('box-7');
  const payload = { type: 'memda-history', id: 'session-a', note: 'café ☕ — naïve 漢字' };
  const encoded = JSON.stringify(payload);
  assert.equal(wsSend(ws, payload, { sessionId: 'session-a' }), ADMISSION_RESULTS.SENT);

  const row = trafficRow('box-7');
  assert.ok(row, 'an accepted send for a peer principal is counted');
  assert.equal(row.jsonBytes, Buffer.byteLength(encoded, 'utf8'), 'the exact UTF-8 wire length');
  assert.notEqual(row.jsonBytes, encoded.length, 'multi-byte characters prove UTF-8 bytes, not code units');
  assert.equal(row.frames, 1, 'one accepted send is exactly one frame — never two');
  assert.equal(row.byDomain.history.sent.jsonBytes, Buffer.byteLength(encoded, 'utf8'));
  assert.equal(row.byDomain.history.sent.kinds.data, 1);
  assert.equal(JSON.stringify(peerWire.snapshot()).includes('naïve'), false, 'no payload content is retained');
  assert.equal(JSON.stringify(peerWire.snapshot()).includes('session-a'), false, 'and no session id either');
});

test('four accepted peer frames count exactly four, and a Buffer payload counts its own byte length', () => {
  peerWire.resetForTests();
  const ws = peerSocket('box-4');
  const frames = [
    { type: 'sessions', sessions: [{ id: 's1' }] },
    { type: 'sessions-delta', upserts: [] },
    { type: 'list' },
    { type: 'frame', id: 's1', seq: 3 },
  ];
  let expectedBytes = 0;
  for (const frame of frames) {
    expectedBytes += Buffer.byteLength(JSON.stringify(frame), 'utf8');
    assert.equal(wsSend(ws, frame), ADMISSION_RESULTS.SENT, frame.type);
  }
  const row = trafficRow('box-4');
  assert.equal(row.frames, 4, 'four accepted sends, four frames');
  assert.equal(row.byDomain.catalog.sent.kinds.full, 1);
  assert.equal(row.byDomain.catalog.sent.kinds.delta, 1);
  assert.equal(row.byDomain.control.sent.kinds.checkpoint, 1);
  assert.equal(row.byDomain.terminal.sent.kinds.data, 1);
  assert.equal(row.jsonBytes, expectedBytes, 'the sum is the four encoded frames, each counted once');

  // A Buffer payload is counted by its Buffer length — never re-serialized to measure it.
  const binary = Buffer.from('{"type":"frame","id":"s1"}', 'utf8');
  assert.equal(wsSend(ws, binary, { channel: 'frame' }), ADMISSION_RESULTS.SENT);
  assert.equal(trafficRow('box-4').frames, 5);
  assert.equal(trafficRow('box-4').byDomain.terminal.sent.frames, 2);
  assert.equal(
    trafficRow('box-4').jsonBytes,
    row.jsonBytes + binary.length,
    'the Buffer contributes its own byte length',
  );
});

test('sendFrame counts the frame fan-out once for a peer principal, and NEVER substitutes a browser clientId', () => {
  peerWire.resetForTests();
  const peer = peerSocket('box-9');
  const encoded = '{"type":"frame","seq":1}';
  assert.equal(sendFrame(peer, encoded), true);
  const row = trafficRow('box-9');
  assert.equal(row.frames, 1);
  assert.equal(row.jsonBytes, Buffer.byteLength(encoded, 'utf8'));
  assert.equal(row.byDomain.terminal.sent.kinds.data, 1);

  // A hub BROWSER socket: it has a clientId and no trusted peer principal, so nothing is counted —
  // the frame still goes out.
  const browser = { readyState: 1, clientId: 'client-x', socketGeneration: 2, sent: [], send(payload) { this.sent.push(payload); } };
  assert.equal(sendFrame(browser, encoded), true);
  assert.deepEqual(browser.sent, [encoded], 'the browser frame still went out');
  assert.deepEqual(peerWire.snapshot().peers.map((row) => row.peerId), ['box-9'], 'no browser row was invented');
  assert.equal(wsSend(browser, { type: 'sessions' }), ADMISSION_RESULTS.SENT);
  assert.deepEqual(peerWire.snapshot().peers.map((row) => row.peerId), ['box-9'], 'and no row for a wsSend either');

  // A NAMED principal is trimmed into its identity; a wrong TYPE or an empty one is not an identity at
  // all (and is never coerced into one), so only the named peer gains a row.
  sendFrame({ readyState: 1, auth: { peerInstanceId: ' box-padded ' }, send() {} }, encoded);
  sendFrame({ readyState: 1, auth: { peerInstanceId: 7 }, send() {} }, encoded);
  sendFrame({ readyState: 1, auth: { peerInstanceId: '' }, send() {} }, encoded);
  sendFrame({ readyState: 1, auth: { peer_instance_id: 'box-snake' }, send() {} }, encoded);
  assert.deepEqual(peerWire.snapshot().peers.map((row) => row.peerId), ['box-9', 'box-padded', 'box-snake'],
    'only a non-empty bounded STRING is an identity — a number or an empty string is not');
});

test('a dropped, closed or throwing send counts nothing — and a malformed counter never stops a callback settling', () => {
  peerWire.resetForTests();

  const closed = peerSocket('box-closed');
  closed.readyState = 3;
  assert.equal(wsSend(closed, { type: 'sessions' }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE);

  const throttled = peerSocket('box-throttled');
  throttled.bufferedAmount = 2 * 1024 * 1024;
  assert.equal(
    wsSend(throttled, { type: 'memda-progress', id: 's1', event: { type: 'thinking' } }),
    ADMISSION_RESULTS.DROPPED_BACKPRESSURE,
  );

  const throwing = peerSocket('box-throwing');
  throwing.send = () => { throw new Error('ws write failed'); };
  assert.equal(wsSend(throwing, { type: 'sessions' }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE);
  assert.equal(sendFrame(throwing, '{"type":"frame"}'), false);

  assert.deepEqual(peerWire.snapshot().peers, [], 'a refused or failed send submits no application bytes');

  // The two-arg send branch: the callback still settles, the frame is still counted exactly once.
  let settled = 0;
  const withCallback = peerSocket('box-callback');
  withCallback.send = function sendWithCallback(payload, callback) { this.sent.push(JSON.parse(payload)); callback(); };
  assert.equal(wsSend(withCallback, { type: 'sessions' }, { callback: () => { settled += 1; } }), ADMISSION_RESULTS.SENT);
  assert.equal(settled, 1);
  assert.equal(trafficRow('box-callback').frames, 1);

  // A MALFORMED principal is a dropped diagnostic: the send is admitted and the callback settles.
  let settledMalformed = 0;
  const malformed = socket();
  malformed.auth = { peerInstanceId: { toString() { throw new Error('must never be consulted'); } } };
  assert.equal(
    wsSend(malformed, { type: 'sessions' }, { callback: () => { settledMalformed += 1; } }),
    ADMISSION_RESULTS.SENT,
  );
  assert.equal(settledMalformed, 1, 'the counter is diagnostics: it never changes a send outcome');
  assert.equal(trafficRow('box-callback').frames, 1, 'and it never invents a second row');
});

// =================================================================================================
// The former tests/ws-send-admission-bulk-defer.test.js, folded in to stay under the test-file
// ceiling. Every case keeps its name; the fixtures and hooks are scoped to this describe (its fake
// socket is `deferSocket`, so it never touches the file-level `socket()`).
//
// The freeze-over-relay rules:
// the admission DECISION for bulk-class traffic over the bulk high-water.
//
// Root cause this pins: `decideWsAdmission` used to DROP a bulk frame over the 256 KiB bulk mark and
// the 8 MiB hard ceiling CLOSED the socket with 4009. A box re-sends a ~4 MiB `sessions` peer catalog
// on every control-link (re)connect, so the frame was admitted, the relay drained it slowly, later
// bytes stacked past 8 MiB and the socket closed 4009 — observed 4x in 10 min on a box
// (`[ws-admission] HARD-CLOSE 4009 … channel=sessions buffered=8424115`). The hub reconnected and got
// the whole catalog again: a loop.
//
// Bulk-class traffic can NEVER trigger the 4009 hard close. A bulk frame over the high-water
// is DEFERRED (the caller may keep ONE pending full frame per socket, latest wins) — see
// tests/peer-catalog-latest-wins.test.js for the deferral/flush half. Stream/interactive overflow is
// unchanged and still closes at 8 MiB.
// =================================================================================================
describe('ws-send-admission: bulk traffic over the high-water is deferred, never closed', () => {
  const { DEFAULTS, decideWsAdmission } = require('../lib/ws-send-admission');

  const BULK = DEFAULTS.bulkHighWaterBytes;
  const STREAM = DEFAULTS.streamHighWaterBytes;
  const CEILING = DEFAULTS.hardCeilingBytes;

  /** A fake open socket that records what (if anything) was written and whether it was closed. */
  function deferSocket(bufferedAmount = 0) {
    return {
      readyState: 1,
      bufferedAmount,
      sent: [],
      closed: null,
      send(payload) { this.sent.push(payload); },
      close(code, reason) { this.closed = { code, reason }; },
    };
  }

  test('a bulk frame over the bulk high-water returns DEFERRED_BULK, never writes and never closes', () => {
    const ws = deferSocket(BULK + 1);
    assert.equal(classifyWsPayload({ type: 'sessions' }), 'bulk');
    assert.equal(wsSend(ws, { type: 'sessions' }), ADMISSION_RESULTS.DEFERRED_BULK);
    assert.equal(ws.closed, null, 'a bulk over-high-water frame must not close the socket');
    assert.deepEqual(ws.sent, [], 'it is not written on the spot — the caller holds it');
  });

  test('a bulk frame exactly AT the bulk high-water is admitted (the mark is a strict `>`)', () => {
    const ws = deferSocket(BULK);
    assert.equal(wsSend(ws, { type: 'sessions' }), ADMISSION_RESULTS.SENT);
    assert.equal(ws.sent.length, 1);
  });

  test('decideWsAdmission names the bulk defer with reason bulk-high-water', () => {
    assert.deepEqual(
      decideWsAdmission({ open: true, bufferedAmount: BULK + 1, payload: { type: 'sessions' } }),
      { result: ADMISSION_RESULTS.DEFERRED_BULK, reason: 'bulk-high-water' });
  });

  test('bulk traffic can never produce closed-backpressure, whatever bufferedAmount is', () => {
    // Every bulk channel and a spread of buffers — including well past the 8 MiB hard ceiling.
    const bulkPayloads = [
      { type: 'sessions' },
      { type: 'wake-digest' },
      { type: 'wake-manifest' },
      { type: 'conversation-updated' },
      { type: 'data-changed' },
      { type: 'memda-something' },
    ];
    for (const payload of bulkPayloads) {
      assert.equal(classifyWsPayload(payload), 'bulk', `${payload.type} is bulk-class`);
      for (const buffered of [BULK + 1, STREAM + 1, CEILING + 1, CEILING * 4, Number.MAX_SAFE_INTEGER]) {
        const ws = deferSocket(buffered);
        const result = wsSend(ws, payload);
        assert.notEqual(result, ADMISSION_RESULTS.CLOSED_BACKPRESSURE,
          `${payload.type} @ ${buffered} must never close`);
        assert.equal(result, buffered > BULK ? ADMISSION_RESULTS.DEFERRED_BULK : ADMISSION_RESULTS.SENT,
          `${payload.type} @ ${buffered}`);
        assert.equal(ws.closed, null, `${payload.type} @ ${buffered}: no close call`);
      }
    }
  });

  test('a bulk frame cannot close even when the stream-behind window is armed and aged', () => {
    const T0 = 1_700_000_000_000;
    const ws = deferSocket(2); // backed up past an artificially tiny stream mark
    // Arm the sustained-behind window with a stream drop (stream class over the stream mark)...
    assert.equal(wsSend(ws, { type: 'memda-progress', id: 's' }, {
      sessionId: 's', streamHighWaterBytes: 1, now: T0,
    }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE);
    // ...then a bulk frame long after the window elapsed: bulk never trips the close, so it is
    // deferred, and the socket stays open.
    ws.bufferedAmount = BULK + 1;
    assert.equal(wsSend(ws, { type: 'sessions' }, { sessionId: 's', now: T0 + 10_000_000 }),
      ADMISSION_RESULTS.DEFERRED_BULK);
    assert.equal(ws.closed, null, 'bulk never closes, even on an armed stream-behind window');
  });

  test('stream and interactive traffic above 8 MiB still hard-closes with 4009', () => {
    const closes = [];
    const overCeiling = deferSocket(CEILING + 1);
    overCeiling.close = (code, reason) => closes.push({ code, reason });

    assert.equal(wsSend(overCeiling, { type: 'memda-progress', id: 's' }, { sessionId: 's', closeLogFn: () => {} }),
      ADMISSION_RESULTS.CLOSED_BACKPRESSURE, 'stream overflow still closes');
    assert.equal(wsSend(overCeiling, { type: 'work-state', id: 's' }, { sessionId: 's', closeLogFn: () => {} }),
      ADMISSION_RESULTS.CLOSED_BACKPRESSURE, 'interactive overflow still closes');
    assert.deepEqual(closes, [{ code: 4009, reason: 'backpressure' }, { code: 4009, reason: 'backpressure' }]);
    assert.deepEqual(overCeiling.sent, [], 'nothing is written on a hard close');

    // The LIVE-CLASS (`sessions`) frame at the same buffer does NOT close — the contrast.
    const bulk = deferSocket(CEILING + 1);
    bulk.close = (code, reason) => closes.push({ code, reason });
    assert.equal(wsSend(bulk, { type: 'sessions' }), ADMISSION_RESULTS.DEFERRED_BULK);
    assert.equal(closes.length, 2, 'the bulk frame added no third close');
  });

  test('the deferred-bulk hook fires, the drop hook does not, and the socket is untouched', () => {
    const ws = deferSocket(BULK + 1);
    const deferred = [];
    const dropped = [];
    assert.equal(wsSend(ws, { type: 'sessions' }, {
      channel: 'sessions',
      sessionId: 's-1',
      onDeferredBulk: (details) => deferred.push(details),
      onDroppedBackpressure: (details) => dropped.push(details),
    }), ADMISSION_RESULTS.DEFERRED_BULK);
    assert.equal(deferred.length, 1, 'the caller is told it was deferred');
    assert.equal(deferred[0].channel, 'sessions');
    assert.equal(deferred[0].sessionId, 's-1');
    assert.equal(dropped.length, 0, 'a deferred frame is not reported as a drop');
    assert.equal(ws.sent.length, 0);
  });

  test('stream class over its high-water is still DROPPED, not deferred (unchanged lane)', () => {
    const ws = deferSocket(STREAM + 1);
    assert.equal(wsSend(ws, { type: 'memda-progress', id: 's' }, { sessionId: 's' }),
      ADMISSION_RESULTS.DROPPED_BACKPRESSURE);
    assert.deepEqual(ws.sent, []);
  });

  test('a CLOSED socket still reports dropped-backpressure, bulk or not', () => {
    const ws = deferSocket(0);
    ws.readyState = 3;
    assert.equal(wsSend(ws, { type: 'sessions' }), ADMISSION_RESULTS.DROPPED_BACKPRESSURE);
  });
});

// =================================================================================================
// The former tests/peer-catalog-latest-wins.test.js, folded in to keep the test-file count under its
// ceiling. NB its natural home, tests/broadcast-serialize.test.js, is already 1388 of its 1500-line
// file-size cap, so the eight cases live here instead — in the same WS / bulk-deferral area (they
// drive the same `wsSend` admission contract this file pins). Every case keeps its name; the fixtures
// are scoped to this describe.
//
// The freeze-over-relay rules and the META test criterion.
//
// The box sends its hub a full `sessions` peer catalog (~4 MiB) on every control-link (re)connect.
// Over the relay it drains slowly, later bytes stack past the 8 MiB ceiling and the socket closed
// 4009; the hub reconnected and the whole catalog was sent again — a loop. This block drives the REAL
// serializer with the REAL admission (`wsSend`) and a fake socket, proving:
//   * A full peer catalog frame over the bulk high-water is DEFERRED (not written, not closed);
//     three newer full frames leave exactly ONE pending (the newest); once the socket drains, exactly
//     that newest frame is written once.
//   * After a deferred-then-flushed full frame, the next update is a `sessions-delta` diffed
//     against the flushed frame's `listSeq` — no second full resend.
//   * One `[peer-catalog] full bytes=… rows=… deferred=…` line per full send (never per delta).
//   * META: a fake 64 KB/s socket gets a 4 MiB catalog then 20 updates → zero closes and the last
//     frame it received equals the newest catalog.
// =================================================================================================
describe('peer-catalog latest-wins bulk deferral', () => {
  const { createBroadcastPayloadSerializer } = require('../lib/broadcast-serialize');
  const { buildListPayloads, encodeResult } = require('../lib/session-list-delta');
  const { ADMISSION_RESULTS, wsSend } = require('../lib/ws-send-admission');
  const { formatPeerCatalogFullLine } = require('../lib/peer-catalog-stream');

  const BULK = 256 * 1024;
  const _breaker = () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} });

  /** The real serializer, wired to the REAL admission `wsSend`, building full+delta payloads off-main. */
  function makeSerializer(overrides = {}) {
    return createBroadcastPayloadSerializer({
      offthreadRead: async ({ payload, onSuccess }) => onSuccess({
        __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
      }),
      createBreaker: _breaker,
      runSyncProbed: (name, fn) => fn(),
      wsSend,
      ...overrides,
    });
  }

  /**
   * A fake peer websocket. `send` grows `bufferedAmount` by the exact UTF-8 bytes (so the admission
   * decision sees the same number the real socket would), and `close` records a 4009 if one ever comes.
   */
  function peerSocket({ bufferedAmount = 0, caps = null } = {}) {
    const ws = {
      readyState: 1,
      bufferedAmount,
      received: [],
      closed: null,
      ctmCaps: caps ? new Set(caps) : undefined,
      send(payload) { this.received.push(payload); this.bufferedAmount += Buffer.byteLength(payload, 'utf8'); },
      close(code, reason) { this.closed = { code, reason }; },
    };
    return ws;
  }

  const envelope = (rows) => ({ type: 'sessions', restoring: false, sessions: rows });
  const rowsTagged = (n) => [{ id: 'own-1', rev: n }];

  test('a full peer catalog frame over high-water is deferred; three newer leave one pending; the drain writes exactly the newest once', async () => {
    const ws = peerSocket({ bufferedAmount: BULK + 1 });
    const serializer = makeSerializer();

    for (let n = 1; n <= 4; n++) {
      await serializer.broadcast(envelope(rowsTagged(n)), [ws], { deferFullBulk: true });
    }
    assert.equal(ws.closed, null, 'no bulk frame ever closed the socket');
    assert.deepEqual(ws.received, [], 'nothing is written while the socket is over the mark');
    assert.equal(serializer.flushPendingFull(ws), 'still-deferred', 'and a flush attempt is refused while over the mark');

    ws.bufferedAmount = 0;
    assert.equal(serializer.flushPendingFull(ws), 'sent');
    assert.equal(ws.received.length, 1, 'exactly one frame is written');
    assert.deepEqual(JSON.parse(ws.received[0]).sessions, rowsTagged(4), 'and it is the NEWEST catalog');
    assert.equal(serializer.flushPendingFull(ws), 'none', 'nothing is left pending');
  });

  test('the deferral is opt-in — a serializer without deferFullBulk writes nothing later and keeps no pending', async () => {
    const ws = peerSocket({ bufferedAmount: BULK + 1 });
    const serializer = makeSerializer();
    await serializer.broadcast(envelope(rowsTagged(1)), [ws], { /* no deferFullBulk */ });
    assert.equal(ws.closed, null);
    assert.deepEqual(ws.received, [], 'a non-peer-opting stream still drops over the mark');
    ws.bufferedAmount = 0;
    assert.equal(serializer.flushPendingFull(ws), 'none', 'and holds no pending frame for the caller to lose');
  });

  test('after a deferred-then-flushed full frame the next update is a sessions-delta against the flushed listSeq', async () => {
    const ws = peerSocket({ bufferedAmount: BULK + 1, caps: ['sessions-delta'] });
    const serializer = makeSerializer();

    await serializer.broadcast(envelope(rowsTagged(1)), [ws], { deferFullBulk: true });
    assert.deepEqual(ws.received, []);
    ws.bufferedAmount = 0;
    assert.equal(serializer.flushPendingFull(ws), 'sent');
    const flushed = JSON.parse(ws.received.at(-1));
    assert.equal(flushed.type, 'sessions');
    const flushedSeq = flushed.listSeq;
    assert.equal(ws._sessionsListSeq, flushedSeq, 'the cursor names the frame the peer actually holds');

    ws.bufferedAmount = 0;
    await serializer.broadcast(envelope(rowsTagged(2)), [ws], { deferFullBulk: true });
    const next = JSON.parse(ws.received.at(-1));
    assert.equal(next.type, 'sessions-delta', 'the follow-up is a delta — no second full frame');
    assert.equal(next.baseSeq, flushedSeq, 'diffed against exactly the flushed frame');
  });

  test('one [peer-catalog] full line per full send, carrying bytes/rows/deferred (never per delta)', async () => {
    const infos = [];
    const ws = peerSocket({ bufferedAmount: BULK + 1, caps: ['sessions-delta'] });
    const serializer = makeSerializer();
    const onPeerCatalogFull = (info) => infos.push(info);

    await serializer.broadcast(envelope(rowsTagged(1)), [ws], { deferFullBulk: true, onPeerCatalogFull });
    await serializer.broadcast(envelope(rowsTagged(2)), [ws], { deferFullBulk: true, onPeerCatalogFull });

    assert.equal(infos.length, 2, 'exactly one line per full send');
    assert.equal(infos[0].rows, 1);
    assert.equal(infos[0].deferred, 0, 'the first full frame replaced no pending');
    assert.equal(infos[1].rows, 1);
    assert.equal(infos[1].deferred, 1, 'the second replaced the first pending (latest wins)');
    assert.ok(infos[1].bytes > 0);
    assert.equal(formatPeerCatalogFullLine(infos[1]),
      `[peer-catalog] full bytes=${infos[1].bytes} rows=1 deferred=1`);

    // Flush, then send a DELTA: no new full line (the rate is bounded by full sends).
    ws.bufferedAmount = 0;
    serializer.flushPendingFull(ws);
    const before = infos.length;
    ws.bufferedAmount = 0;
    await serializer.broadcast(envelope(rowsTagged(3)), [ws], { deferFullBulk: true, onPeerCatalogFull });
    assert.equal(JSON.parse(ws.received.at(-1)).type, 'sessions-delta');
    assert.equal(infos.length, before, 'a delta-only dispatch logs no full line');
  });

  test('formatPeerCatalogFullLine is total — missing/NaN fields render as 0, never undefined', () => {
    assert.equal(formatPeerCatalogFullLine(), '[peer-catalog] full bytes=0 rows=0 deferred=0');
    assert.equal(formatPeerCatalogFullLine({}), '[peer-catalog] full bytes=0 rows=0 deferred=0');
    assert.equal(formatPeerCatalogFullLine({ bytes: NaN, rows: -5, deferred: 'x' }),
      '[peer-catalog] full bytes=0 rows=0 deferred=0');
    assert.equal(formatPeerCatalogFullLine({ bytes: 4194304.9, rows: 251, deferred: 3 }),
      '[peer-catalog] full bytes=4194304 rows=251 deferred=3');
  });

  test('the pending frame is flushed from the socket drain event when one is available', async () => {
    const listeners = new Map();
    const ws = peerSocket({ bufferedAmount: BULK + 1 });
    ws.once = (event, fn) => listeners.set(event, fn);
    const serializer = makeSerializer();
    await serializer.broadcast(envelope(rowsTagged(1)), [ws], { deferFullBulk: true });
    assert.deepEqual(ws.received, []);
    assert.ok(listeners.has('drain'), 'a drain listener was armed');

    ws.bufferedAmount = 0;
    listeners.get('drain')();
    assert.equal(ws.received.length, 1, 'the drain event wrote the pending frame');
    assert.deepEqual(JSON.parse(ws.received[0]).sessions, rowsTagged(1));
  });

  test('with no drain event the poll flushes the pending frame once the socket drains', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ws = peerSocket({ bufferedAmount: BULK + 1 }); // no `once` — poll path
    const serializer = makeSerializer({ drainPollMs: 250 });
    await serializer.broadcast(envelope(rowsTagged(1)), [ws], { deferFullBulk: true });
    assert.deepEqual(ws.received, []);
    ws.bufferedAmount = 0;
    t.mock.timers.tick(250);
    assert.equal(ws.received.length, 1, 'the poll wrote the pending frame');
    t.mock.timers.tick(1000);
    assert.equal(ws.received.length, 1, 'and it stops once nothing is pending');
  });

  test('META: a 64 KB/s socket gets a 4 MiB catalog then 20 updates — zero closes, and the newest catalog is last', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ws = peerSocket(); // a hub peer that does NOT declare sessions-delta: every update is a full frame
    const serializer = makeSerializer({ drainPollMs: 250 });

    // ~4 MiB per frame: 128 synthetic rows of 32 KiB each (no session data — synthetic shape only).
    const blob = 'x'.repeat(32 * 1024);
    const catalog = (rev) => envelope(Array.from({ length: 128 }, (_, i) => ({ id: `sess-${i}`, rev, blob })));

    // 1) The seed catalog: sent onto an empty buffer, so it is admitted and the buffer jumps to ~4 MiB.
    await serializer.broadcast(catalog(0), [ws], { deferFullBulk: true });
    assert.equal(ws.received.length, 1, 'the seed catalog was written');
    assert.ok(ws.bufferedAmount >= 4 * 1024 * 1024, `the catalog frame is ~4 MiB, got ${ws.bufferedAmount}`);

    // 2) Twenty catalog updates while the relay is still draining. Latest wins: they coalesce to ONE
    //    pending frame, never a pile of 4 MiB frames, and never a close.
    for (let rev = 1; rev <= 20; rev++) {
      await serializer.broadcast(catalog(rev), [ws], { deferFullBulk: true });
    }
    assert.equal(ws.closed, null, 'zero closes');
    assert.equal(ws.received.length, 1, 'no update was written while over the mark');

    // 3) Drain at 64 KB/s and let the poll fire; the pending newest frame is written when the mark clears.
    let ticks = 0;
    while (ws.bufferedAmount > 0 && ticks < 100000) {
      ws.bufferedAmount = Math.max(0, ws.bufferedAmount - 64 * 1024);
      t.mock.timers.tick(250);
      ticks += 1;
    }

    assert.equal(ws.closed, null, 'still zero closes (no 4009)');
    const last = JSON.parse(ws.received.at(-1));
    assert.equal(last.type, 'sessions');
    assert.deepEqual(last.sessions.map((r) => r.rev), Array.from({ length: 128 }, () => 20),
      'the last frame the socket received is the NEWEST catalog (rev 20)');
  });
});

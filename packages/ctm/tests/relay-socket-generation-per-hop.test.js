'use strict';

// `socketGeneration` is HOP-BY-HOP on every relayed message.
//
// Live bug being pinned: the box stamps its OWN per-connection `socketGeneration` on content frames
// (server.js's `ws.socketGeneration`) and the hub relay used to forward them VERBATIM. The hub
// browser then compares the box's identity against its own and fences every completion as
// `sequence-not-this-socket` (essentially every fenced completion of a relayed frame was this clause).
// The relay must replace the field per hop (keyed on the FIELD, never a type list) and
// carry the box's value end to end as `upstreamSocketGeneration` so a box restart still resets the
// browser's seq watermarks.
//
// Hermetic by construction (no wall clock, no network, no db): the injected WebSocket records what
// the link sent, the timer harness owns every timer, and makeDeps assembles the whole dependency
// object the relay reads. Harness: tests/helpers/remote-machine-link-fixtures.js (the same one
// tests/remote-machine-link.test.js uses — that file is size-frozen and is NOT edited here).

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const link = require('../lib/remote-machine-link');
const helpers = require('../lib/remote-machine-link-helpers');
const stateSyncModule = require('../lib/ws/state-sync');
const { BOX, FakeBoxSocket, makeDeps, fakeCtx } = require('./helpers/remote-machine-link-fixtures');

const BOX_GEN = 9001;

/** A box handshake that carries the box-side connection identity the relay must echo upstream. */
function helloWithGeneration(generation) {
  return { type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, socketGeneration: generation };
}

/**
 * Register `mirrorId` as a mirror, open `ctx`'s VIEWER link (one link per hub socket), complete the
 * box handshake with a KNOWN box generation, and return the link plus the box socket it relays on.
 */
function viewerLink(h, mirrorId, ctx, generation = BOX_GEN) {
  h.mirrors.set(mirrorId, { machineInstanceId: BOX, machineName: 'Box Alpha' });
  assert.equal(link.interceptRelay(ctx, { type: 'attach', id: mirrorId }, h.deps), true,
    'the viewer attach opens its own link');
  const socket = FakeBoxSocket.last();
  socket.frame(helloWithGeneration(generation));
  return { link: link.linkFor(BOX, ctx), socket };
}

/**
 * A VALID v2 content frame (the exact shape lib/state-sync/frame-protocol.js's validateV2Authority
 * accepts) plus the hop-by-hop `socketGeneration` the box stamps on it. `validateV2Authority` spreads
 * the input, so the extra field survives both projections — which is exactly the property under test.
 */
function validV2Frame(id = 'mir-1', generation = 111) {
  return {
    type: 'frame-v2',
    id,
    protocolVersion: 2,
    kind: 'keyframe',
    seq: 1,
    baseSeq: 0,
    gridRevision: 1,
    baseGridRevision: 0,
    surface: { id: 'live', epoch: 1, top: 1, rows: 2, cols: 80, mouse: { tracking: 'any', encoding: 'sgr' } },
    changedRows: [1, 2],
    rowDigests: { algorithm: 'sha256-cell-v1', values: ['a'.repeat(64), 'b'.repeat(64)] },
    cursor: { row: 1, col: 1, visible: true },
    socketGeneration: generation,
  };
}

/** A v2 geometry claim as the hub browser mints it (its OWN hub generation, never the box's). */
function hubClaim(id, hubGeneration) {
  return {
    type: 'terminal-geometry-claim-v2',
    id,
    socketGeneration: hubGeneration,
    intent: 'activation',
    expectedOwnerGeneration: 0,
    measurement: {
      schemaVersion: 2, measurementId: 4, socketGeneration: hubGeneration,
      layoutEpoch: 3, visibilityEpoch: 2, cols: 196, rows: 43, source: 'fit',
    },
  };
}

/** A v2 resize as the hub browser mints it (the per-connection identity carrier). */
function hubResizeV2(id, hubGeneration) {
  return {
    type: 'resize', geometryProtocolVersion: 2, id, socketGeneration: hubGeneration,
    ownerGeneration: 1, measurementId: 4, layoutEpoch: 3, cols: 120, rows: 30, emitSite: 'fit',
  };
}

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
});

// =============================================================================================
// A relayed content frame carries the RECEIVING hub socket's generation and the box
// value as `upstreamSocketGeneration` (both frameProtocol v2 and the v1 projection).
// =============================================================================================

describe('a relayed frame-v2 is re-stamped per receiving hub socket', () => {
  test('a V2 viewer gets socketGeneration = its own and upstreamSocketGeneration = the box value', () => {
    const h = makeDeps();
    const a = fakeCtx('a', { socketGeneration: 222 });
    const direct = [];
    const admitted = [];
    a.ctx.ws.send = (raw) => direct.push(JSON.parse(raw));
    a.ctx.send = (raw) => { admitted.push(JSON.parse(raw)); return 'sent'; };
    a.ctx.ws.frameProtocol = 2;
    h.mirrors.set('mir-1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    link.interceptRelay(a.ctx, { type: 'attach', id: 'mir-1' }, h.deps);
    const socket = FakeBoxSocket.last();
    socket.frame(helloWithGeneration(BOX_GEN));

    const frame = validV2Frame('mir-1', 111);
    socket.frame(frame);

    assert.equal(direct.length, 1, 'the frame-v2 reached the socket via ws.send (the local content path)');
    assert.equal(admitted.length, 0, 'a frame-v2 never rides the admitted path');
    const delivered = direct[0];
    assert.equal(delivered.socketGeneration, 222, 'the frame names the RECEIVING hub socket');
    assert.equal(delivered.upstreamSocketGeneration, 111, 'and carries the box value end to end');
    assert.equal(frame.socketGeneration, 111, 'the box object is NOT mutated');
    assert.equal(delivered.surface.mouse.encoding, 'sgr', 'nothing else about the frame moved');
  });

  test('a V1 (or undefined) viewer gets the SAME two fields after the v1 projection', () => {
    for (const protocol of [1, undefined]) {
      FakeBoxSocket.reset();
      link._resetForTests();
      const h = makeDeps();
      const a = fakeCtx('a', { socketGeneration: 222 });
      const direct = [];
      a.ctx.ws.send = (raw) => direct.push(JSON.parse(raw));
      a.ctx.ws.frameProtocol = protocol;
      h.mirrors.set('mir-1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
      link.interceptRelay(a.ctx, { type: 'attach', id: 'mir-1' }, h.deps);
      const socket = FakeBoxSocket.last();
      socket.frame(helloWithGeneration(BOX_GEN));

      const frame = validV2Frame('mir-1', 111);
      socket.frame(frame);

      assert.equal(direct.length, 1, `a V1 viewer still gets one frame (frameProtocol=${protocol})`);
      const delivered = direct[0];
      assert.equal(delivered.type, 'frame', 'the v2 frame was projected down to v1');
      assert.equal('surface' in delivered, false, 'the projection stripped the v2 surface');
      assert.equal(delivered.socketGeneration, 222, 'the projection never strips the hop field; it is re-stamped');
      assert.equal(delivered.upstreamSocketGeneration, 111, 'and the box value survives the projection');
      assert.equal(frame.socketGeneration, 111, 'the box object is NOT mutated');
    }
  });
});

// =============================================================================================
// `terminal-dirty` (a broadcast, NOT a content type) is re-stamped per viewer.
// =============================================================================================

describe('a broadcast type carrying the field is serialized per receiving socket', () => {
  test('two co-viewers on their own links (gens 300 and 301) each get their own generation', () => {
    const h = makeDeps();
    const a = fakeCtx('a', { socketGeneration: 300 });
    const b = fakeCtx('b', { socketGeneration: 301 });
    const { link: linkA, socket: socketA } = viewerLink(h, 'mir-1', a.ctx, 5001);
    const { link: linkB, socket: socketB } = viewerLink(h, 'mir-1', b.ctx, 5002);
    assert.notEqual(socketA, socketB, 'each hub socket relays on its own link');

    socketA.frame({ type: 'terminal-dirty', id: 'mir-1', seq: 3, socketGeneration: linkA.boxSocketGeneration });
    socketB.frame({ type: 'terminal-dirty', id: 'mir-1', seq: 3, socketGeneration: linkB.boxSocketGeneration });

    assert.equal(a.frames.length, 1, 'A received the dirty frame');
    assert.equal(b.frames.length, 1, 'B received it too');
    assert.equal(a.frames[0].socketGeneration, 300, 'A gets ITS OWN generation');
    assert.equal(a.frames[0].upstreamSocketGeneration, 5001, 'A carries A\'s box value');
    assert.equal(b.frames[0].socketGeneration, 301, 'B gets ITS OWN generation');
    assert.equal(b.frames[0].upstreamSocketGeneration, 5002, 'B carries B\'s box value');
  });

  test('two viewers of ONE session on ONE link (same hub identity) BOTH receive the re-stamped frame', () => {
    const h = makeDeps();
    const a = fakeCtx('a', { clientId: 'client-shared', socketGeneration: 7 });
    const b = fakeCtx('b', { clientId: 'client-shared', socketGeneration: 7 });
    h.mirrors.set('mir-1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    assert.equal(link.interceptRelay(a.ctx, { type: 'attach', id: 'mir-1' }, h.deps), true);
    assert.equal(link.interceptRelay(b.ctx, { type: 'attach', id: 'mir-1' }, h.deps), true);
    assert.equal(FakeBoxSocket.instances.length, 1, 'both ctxs share ONE upstream link');
    const socket = FakeBoxSocket.last();
    socket.frame(helloWithGeneration(BOX_GEN));

    socket.frame({ type: 'terminal-dirty', id: 'mir-1', seq: 3, socketGeneration: 4242 });

    assert.equal(a.frames.length, 1, 'the first viewer got the broadcast');
    assert.equal(b.frames.length, 1, 'and so did the second — the per-viewer loop covers every ctx');
    for (const frames of [a.frames, b.frames]) {
      assert.equal(frames[0].socketGeneration, 7, 'each copy names the receiving socket');
      assert.equal(frames[0].upstreamSocketGeneration, 4242, 'and carries the box value');
    }
  });
});

// =============================================================================================
// The OUTBOUND direction: a hub-browser receipt is re-stamped to the link's box
// generation, and the box's own receipt handler then counts it as received (never staleGeneration).
// =============================================================================================

describe('an outbound frame-receipt is re-stamped to link.boxSocketGeneration', () => {
  test('the frame reaches the box socket with the box generation, and the box handler accepts it', () => {
    const h = makeDeps();
    const view = fakeCtx('v', { socketGeneration: 222 });
    const { link: l, socket } = viewerLink(h, 'mir-1', view.ctx);

    // The browser echoes the generation it was TOLD the frame carried — its own (222). The relay rewrites
    // it to the box hop's identity before it crosses.
    assert.equal(link.interceptRelay(view.ctx, {
      type: 'frame-receipt', id: 'mir-1', seq: 11, disposition: 'applied', socketGeneration: 222,
    }, h.deps), true);

    const wire = socket.sent.find((f) => f.type === 'frame-receipt');
    assert.ok(wire, 'the receipt reached the box');
    assert.equal(wire.socketGeneration, l.boxSocketGeneration, 'it names the BOX connection identity');
    assert.notEqual(wire.socketGeneration, 222, 'NOT the browser\'s own — that is exactly the bug');

    // Drive the REAL box-side handler with the payload that crossed the hop. If the relay had left
    // 222 in place, the box's ctx.ws.socketGeneration (the box hop) would not match and every
    // receipt would be counted staleGeneration — the "paintedCount 0" live symptom.
    stateSyncModule.configure({
      recordSessionDiagnostic: () => {},
      _stateSyncClientLedger: {
        noteReceipt: () => {}, noteReceived: () => {}, noteApplyStarted: () => {},
        noteApplied: () => {}, notePainted: () => {},
      },
      _noteTypingInteraction: () => {},
      geometry: { recordDimensions: () => {} },
      _requestKeyframeGrant: () => {},
      _observeSessionRuntimePaint: () => {},
    });
    stateSyncModule.resetFrameReceiptExitCountsForTest();
    stateSyncModule.handleFrameReceipt({ ws: { clientId: 'client-box', socketGeneration: l.boxSocketGeneration } }, wire);
    const counts = stateSyncModule.getFrameReceiptExitCounts();
    assert.equal(counts.received, 1, 'the box counted the receipt as received');
    assert.equal(counts.staleGeneration, 0, 'and NOT as a stale generation');
  });
});

// =============================================================================================
// A message WITHOUT the field keeps today's bytes exactly.
// =============================================================================================

describe('a message without socketGeneration is delivered byte-identically', () => {
  test('an inbound reply-less frame reaches viewers as the same JSON bytes as the box sent', () => {
    const h = makeDeps();
    const a = fakeCtx('a', { socketGeneration: 222 });
    const raws = [];
    a.ctx.send = (raw) => { raws.push(raw); return 'sent'; };
    a.ctx.ws.send = (raw) => { raws.push(raw); };
    const { socket } = viewerLink(h, 'x', a.ctx);

    const original = { type: 'session-lifecycle-result', id: 'x', action: 'park', ok: true };
    socket.frame(original);

    assert.equal(raws.length, 1, 'the frame reached the viewer once');
    assert.equal(raws[0], JSON.stringify(original), 'byte-identical — no field was invented');
    assert.equal('socketGeneration' in JSON.parse(raws[0]), false, 'no socketGeneration appeared');
    assert.equal('upstreamSocketGeneration' in JSON.parse(raws[0]), false, 'and no lineage field either');
  });

  test('an outbound input with no field is forwarded as the SAME object (never copied or rewritten)', () => {
    const h = makeDeps();
    const view = fakeCtx('v', { socketGeneration: 222 });
    const { link: l, socket } = viewerLink(h, 'mir-1', view.ctx);

    const input = { type: 'input', id: 'mir-1', data: 'ls\r', clientMessageId: 'cm-1' };
    assert.equal(helpers._toBoxHop(l, input), input, 'the helper hands back the very same object');
    assert.equal(link.interceptRelay(view.ctx, input, h.deps), true);
    const wire = socket.sent[socket.sent.length - 1];
    assert.equal(JSON.stringify(wire), JSON.stringify(input), 'and the wire bytes are unchanged');
    assert.equal('socketGeneration' in input, false, 'the browser object was not mutated');
  });
});

// =============================================================================================
// The LEGACY geometry carve-out the field rule is OR-ed in front of (it can only ADD cases).
// server.js's `terminal-geometry-owner-revoked` (server.js:35219) carries NO `socketGeneration`, yet
// its hub client still compares the receiving socket's identity — so it keeps today's rewrite while a
// non-geometry type without the field stays byte-identical.
// =============================================================================================

describe('the geometry carve-out keeps today\'s rewrite for a field-less frame', () => {
  test('a `terminal-geometry-owner-revoked` with no field still names the receiving hub socket', () => {
    const h = makeDeps();
    const a = fakeCtx('a', { socketGeneration: 11 });
    const { socket } = viewerLink(h, 'mir-1', a.ctx, BOX_GEN);
    a.frames.length = 0;

    socket.frame({ type: 'terminal-geometry-owner-revoked', id: 'mir-1', ownerGeneration: 6 });

    assert.equal(a.frames.length, 1, 'the revoke reached the viewer');
    assert.equal(a.frames[0].socketGeneration, 11, 'the legacy rule still stamps the receiving socket');
    assert.equal('upstreamSocketGeneration' in a.frames[0], false,
      'a message the box sent without a generation gets NO lineage field (never NaN/null)');
  });
});

// =============================================================================================
// The property: EVERY delivery path re-stamps, for every type that carries the field.
// =============================================================================================

describe('the inbound property — every delivery path re-stamps the field', () => {
  const INBOUND_TYPES = [
    'frame',
    'frame-v2',
    'terminal-dirty',
    'terminal-geometry-claim-ack-v2',
    'terminal-geometry-fenced',
    'future-type-x',
  ];

  function boxFrameOfType(type, boxGeneration) {
    if (type === 'frame-v2') return validV2Frame('mir-1', boxGeneration);
    // Everything else takes a minimal frame; the relay does not validate content frames.
    return { type, id: 'mir-1', seq: 1, socketGeneration: boxGeneration };
  }

  test('the fan-out path (viewer link) re-stamps every type', () => {
    for (const type of INBOUND_TYPES) {
      FakeBoxSocket.reset();
      link._resetForTests();
      const h = makeDeps();
      const a = fakeCtx('a', { socketGeneration: 222 });
      a.ctx.ws.frameProtocol = 2;
      const { socket } = viewerLink(h, 'mir-1', a.ctx, BOX_GEN);

      const frame = boxFrameOfType(type, 111);
      socket.frame(frame);

      assert.equal(a.frames.length, 1, `${type} reached the viewer`);
      assert.equal(a.frames[0].socketGeneration, 222, `${type}: names the receiving hub socket`);
      assert.equal(a.frames[0].upstreamSocketGeneration, 111, `${type}: carries the box value`);
      assert.equal(frame.socketGeneration, 111, `${type}: the input object is unmutated`);
    }
  });

  // The reply-to-origin path is the second `_sendToCtx` caller reachable through the module's
  // exports: a remembered request makes the box's answer a REPLY, routed by _routeReplyToOrigin ->
  // _sendFrame -> _toHubHop. Each row is a real request/reply pair the box implements.
  const REPLY_PAIRS = [
    ['model-change', 'model-change-result', { model: 'x' }],
    ['park', 'session-lifecycle-result', { action: 'park', ok: true }],
    ['interrupt-session', 'session-interrupt-result', { ok: true }],
    ['terminal-geometry-claim-v2', 'terminal-geometry-claim-ack-v2', { disposition: 'accepted' }],
  ];

  test('the reply-routing path (_sendFrame via _routeReplyToOrigin) re-stamps every reply type', () => {
    for (const [requestType, replyType, extra] of REPLY_PAIRS) {
      FakeBoxSocket.reset();
      link._resetForTests();
      const h = makeDeps();
      const a = fakeCtx('a', { socketGeneration: 222 });
      const { socket } = viewerLink(h, 'mir-1', a.ctx, BOX_GEN);
      a.frames.length = 0;

      const request = requestType === 'terminal-geometry-claim-v2'
        ? hubClaim('mir-1', 222)
        : { type: requestType, id: 'mir-1' };
      assert.equal(link.interceptRelay(a.ctx, request, h.deps), true, `${requestType} is remembered`);
      a.frames.length = 0;

      socket.frame({ type: replyType, id: 'mir-1', socketGeneration: 111, ...extra });

      assert.equal(a.frames.length, 1, `${replyType} reached the originating viewer`);
      assert.equal(a.frames[0].socketGeneration, 222, `${replyType}: names the receiving hub socket`);
      assert.equal(a.frames[0].upstreamSocketGeneration, 111, `${replyType}: carries the box value`);
    }
  });

  const OUTBOUND_ROWS = [
    ['frame-receipt', () => ({ type: 'frame-receipt', id: 'mir-1', seq: 7, disposition: 'applied', socketGeneration: 222 })],
    ['terminal-geometry-claim-v2', () => hubClaim('mir-1', 222)],
    ['v2 resize', () => hubResizeV2('mir-1', 222)],
    ['future-type-y', () => ({ type: 'future-type-y', id: 'mir-1', socketGeneration: 222 })],
  ];

  test('the outbound property: every type carrying the field leaves with link.boxSocketGeneration', () => {
    for (const [label, make] of OUTBOUND_ROWS) {
      FakeBoxSocket.reset();
      link._resetForTests();
      const h = makeDeps();
      const view = fakeCtx('v', { socketGeneration: 222 });
      const { link: l, socket } = viewerLink(h, 'mir-1', view.ctx, BOX_GEN);
      socket.sent.length = 0;

      const msg = make();
      assert.equal(link.forward(l, msg, view.ctx, h.deps), true, `${label} was forwarded upstream`);
      const wire = socket.sent[socket.sent.length - 1];
      assert.equal(wire.type, label === 'v2 resize' ? 'resize' : msg.type, `${label}: reached the box`);
      assert.equal(wire.socketGeneration, BOX_GEN, `${label}: names the box hop`);
      assert.equal(msg.socketGeneration, 222, `${label}: the browser object is unmutated`);
      if (msg.type === 'terminal-geometry-claim-v2') {
        assert.equal(wire.measurement.socketGeneration, BOX_GEN, 'the claim measurement moved with it');
        assert.equal(msg.measurement.socketGeneration, 222, 'and the nested browser object is unmutated');
      }
    }
  });

  test('the outbound rewrite also covers a frame queued while the link was dialing (flush site)', () => {
    const h = makeDeps();
    h.mirrors.set('mir-1', { machineInstanceId: BOX, machineName: 'Box Alpha' });
    const view = fakeCtx('v', { socketGeneration: 222 });
    assert.equal(link.forward(link.openLink(BOX, h.deps), { type: 'frame-receipt', id: 'mir-1', seq: 2, disposition: 'painted', socketGeneration: 222 }, view.ctx, h.deps), true);
    const socket = FakeBoxSocket.last();
    assert.deepEqual(socket.sent, [], 'queued, nothing upstream before hello');
    socket.frame(helloWithGeneration(BOX_GEN));
    const wire = socket.sent.find((f) => f.type === 'frame-receipt');
    assert.ok(wire, 'the queued receipt flushed after hello');
    assert.equal(wire.socketGeneration, BOX_GEN, 'with the generation the hello reported');
  });
});

// =============================================================================================
// The caller scan: no `_sendToCtx` caller may hand it a payload that could carry a
// FOREIGN generation (i.e. one not already re-stamped for the receiving ctx).
// =============================================================================================

describe('every _sendToCtx caller is enumerated and accounted for', () => {
  // Hand-split: _sendToCtx/_sendFrame moved verbatim into lib/remote-machine-link-delivery.js
  // (a factory the link requires back), so the scan reads both files as one text.
  const SOURCE = require('./helpers/source-slice').readLogicalSource(path.join(__dirname, '..', 'lib', 'remote-machine-link.js')) // a split entry: read the whole module
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'remote-machine-link-delivery.js'), 'utf8');

  /** The name of the nearest `function <name>(` declaration at or before `index`. */
  function enclosingFunctionName(index) {
    const before = SOURCE.slice(0, index);
    const matches = [...before.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/g)];
    assert.ok(matches.length > 0, 'a call site must live inside a function declaration');
    return matches[matches.length - 1][1];
  }

  test('the set of enclosing functions equals the expected list', () => {
    const callSites = [];
    const re = /_sendToCtx\s*\(/g;
    let match;
    while ((match = re.exec(SOURCE)) !== null) {
      // Skip the definition itself (`function _sendToCtx(...)`).
      if (/function\s+$/.test(SOURCE.slice(Math.max(0, match.index - 12), match.index))) continue;
      callSites.push({ index: match.index, fn: enclosingFunctionName(match.index) });
    }
    assert.ok(callSites.length > 0, 'the scan found the call sites (sanity)');
    const fns = callSites.map((c) => c.fn);
    assert.deepEqual(
      [...new Set(fns)].sort(),
      ['_fanout', '_sendFrame'],
      `a new _sendToCtx caller appeared — the caller(s) ${JSON.stringify([...new Set(fns)].filter((f) => !['_fanout', '_sendFrame'].includes(f)))} must be covered by the property table in this file`
      + ' (it may be handing a foreign socketGeneration to a viewer)',
    );
  });

  test('_fanout reaches _sendToCtx ONLY after the field gate; _sendFrame re-stamps inside itself', () => {
    const fanoutStart = SOURCE.indexOf('function _fanout(');
    const fanoutEnd = SOURCE.indexOf('\nfunction ', fanoutStart + 1);
    const fanout = SOURCE.slice(fanoutStart, fanoutEnd === -1 ? undefined : fanoutEnd);
    const gate = fanout.search(/if \(_carriesSocketGeneration\(frame\)/);
    const call = fanout.indexOf('_sendToCtx(');
    assert.ok(gate >= 0, '_fanout guards the per-viewer path on `_carriesSocketGeneration(frame)`');
    assert.ok(call > gate, 'and the unguarded shared serialisation is only for frames WITHOUT the field');

    // _sendFrame is the only caller allowed to receive an UN-re-stamped frame: it re-stamps inside.
    const sendFrameStart = SOURCE.indexOf('function _sendFrame(');
    const sendFrameEnd = SOURCE.indexOf('\n}', sendFrameStart);
    const sendFrame = SOURCE.slice(sendFrameStart, sendFrameEnd);
    assert.match(sendFrame, /_sendToCtx\(ctx,\s*JSON\.stringify\(_toHubHop\(frame,\s*ctx\)\)/,
      '_sendFrame applies _toHubHop before serialising, so its payload can never carry a foreign generation');
  });
});

// =============================================================================================
// The pure helpers, exercised directly (they are exported for exactly this).
// =============================================================================================

describe('the helpers are pure and never mutate their input', () => {
  test('_carriesSocketGeneration is true only for a finite number > 0', () => {
    assert.equal(helpers._carriesSocketGeneration({ socketGeneration: 1 }), true);
    assert.equal(helpers._carriesSocketGeneration({ socketGeneration: '111' }), true, 'a numeric string coerces');
    assert.equal(helpers._carriesSocketGeneration({ socketGeneration: 0 }), false);
    assert.equal(helpers._carriesSocketGeneration({ socketGeneration: -1 }), false);
    assert.equal(helpers._carriesSocketGeneration({ socketGeneration: 'abc' }), false);
    assert.equal(helpers._carriesSocketGeneration({}), false);
    assert.equal(helpers._carriesSocketGeneration(null), false);
    assert.equal(helpers._carriesSocketGeneration('frame'), false);
  });

  test('_toHubHop returns the frame itself when the field is absent, else a stamped copy', () => {
    const ctx = { ws: { socketGeneration: 222 } };
    const bare = { type: 'terminal-dirty', id: 'x' };
    assert.equal(helpers._toHubHop(bare, ctx), bare, 'no field -> the very same object');
    const stamped = { type: 'terminal-dirty', id: 'x', socketGeneration: 111 };
    const hop = helpers._toHubHop(stamped, ctx);
    assert.notEqual(hop, stamped);
    assert.deepEqual(hop, { type: 'terminal-dirty', id: 'x', socketGeneration: 222, upstreamSocketGeneration: 111 });
    assert.equal(stamped.socketGeneration, 111, 'input unmutated');
  });

  test('_toBoxHop rewrites the claim measurement and returns the object itself for a bare frame', () => {
    const l = { boxSocketGeneration: 9001 };
    const bare = { type: 'input', id: 'x' };
    assert.equal(helpers._toBoxHop(l, bare), bare);
    const claim = hubClaim('x', 222);
    const hop = helpers._toBoxHop(l, claim);
    assert.equal(hop.socketGeneration, 9001);
    assert.equal(hop.measurement.socketGeneration, 9001);
    assert.equal(claim.socketGeneration, 222, 'input unmutated');
    assert.equal(claim.measurement.socketGeneration, 222, 'nested input unmutated');
  });
});

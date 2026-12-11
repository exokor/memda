'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FRAME_PROTOCOL_V1,
  FRAME_PROTOCOL_V2,
  negotiateFrameProtocol,
  projectFrameForProtocol,
  admitV2ContentRecovery,
  isV2ContentRecoveryConsumed,
  markV2ContentRecoveryConsumed,
  FrameProtocolValidationError,
} = require('../lib/state-sync/frame-protocol');

const internalFrame = Object.freeze({
  type: 'frame',
  id: 'session-a',
  seq: 9,
  baseSeq: 8,
  gridRevision: 12,
  baseGridRevision: 11,
  ansiPatch: '\x1b[1;1Hx',
  kind: 'delta',
  surface: Object.freeze({ id: 'live', epoch: 3, top: 1, rows: 24, cols: 80 }),
  changedRows: Object.freeze([1]),
  rowDigests: Object.freeze({ algorithm: 'sha256-cell-v1', values: Object.freeze(['a'.repeat(64)]) }),
  cursor: Object.freeze({ row: 1, col: 1, visible: true }),
});

test('frame protocol negotiation is explicit and server-disable wins', () => {
  assert.equal(negotiateFrameProtocol({}, { enabled: true }), FRAME_PROTOCOL_V1);
  assert.equal(negotiateFrameProtocol({ terminalCapabilities: { frameContentV2: false } }, { enabled: true }), FRAME_PROTOCOL_V1);
  assert.equal(negotiateFrameProtocol({ terminalCapabilities: { frameContentV2: true } }, { enabled: false }), FRAME_PROTOCOL_V1);
  assert.equal(negotiateFrameProtocol({ terminalCapabilities: { frameContentV2: true } }, { enabled: true }), FRAME_PROTOCOL_V2);
});

test('v1 projection removes v2 authority fields without mutating the internal frame', () => {
  const projected = projectFrameForProtocol(internalFrame, FRAME_PROTOCOL_V1);
  assert.equal(projected.type, 'frame');
  assert.equal(projected.ansiPatch, internalFrame.ansiPatch);
  for (const field of ['protocolVersion', 'kind', 'surface', 'changedRows', 'rowDigests']) {
    assert.equal(Object.hasOwn(projected, field), false, field);
  }
  assert.equal(internalFrame.kind, 'delta');
  assert.equal(Object.isFrozen(internalFrame.surface), true);
});

test('v2 projection preserves immutable frame authority metadata', () => {
  const projected = projectFrameForProtocol(internalFrame, FRAME_PROTOCOL_V2);
  assert.equal(projected.type, 'frame-v2');
  assert.equal(projected.protocolVersion, FRAME_PROTOCOL_V2);
  assert.equal(projected.kind, 'delta');
  assert.deepEqual(projected.surface, internalFrame.surface);
  assert.deepEqual(projected.changedRows, [1]);
  assert.deepEqual(projected.rowDigests, internalFrame.rowDigests);
  assert.deepEqual(projected.cursor, internalFrame.cursor);
  assert.equal(projected.ansiPatch, internalFrame.ansiPatch);
});

test('projection rejects unsupported protocol values and incomplete v2 metadata', () => {
  assert.throws(() => projectFrameForProtocol(internalFrame, 3), /unsupported frame protocol/i);
  assert.throws(
    () => projectFrameForProtocol({ ...internalFrame, rowDigests: null }, FRAME_PROTOCOL_V2),
    /rowDigests/i,
  );
  assert.throws(
    () => projectFrameForProtocol({ ...internalFrame, cursor: { row: 25, col: 1, visible: true } }, FRAME_PROTOCOL_V2),
    /cursor/i,
  );
  assert.throws(
    () => projectFrameForProtocol({ ...internalFrame, seq: 0 }, FRAME_PROTOCOL_V2),
    /seq/i,
  );
  assert.throws(
    () => projectFrameForProtocol({ ...internalFrame, gridRevision: 11, baseGridRevision: 11 }, FRAME_PROTOCOL_V2),
    /gridRevision/i,
  );
  assert.throws(
    () => projectFrameForProtocol({ ...internalFrame, surface: { ...internalFrame.surface, top: 2 } }, FRAME_PROTOCOL_V2),
    /surface\.top/i,
  );
});

test('v2 validation failures are typed and coded without relaxing cursor bounds', () => {
  assert.throws(
    () => projectFrameForProtocol({
      ...internalFrame,
      cursor: { row: 1, col: internalFrame.surface.cols + 1, visible: true },
    }, FRAME_PROTOCOL_V2),
    (error) => {
      assert.ok(error instanceof FrameProtocolValidationError);
      assert.equal(error.code, 'cursor_out_of_bounds');
      assert.equal(error.message, 'cursor exceeds surface bounds');
      return true;
    },
  );
  assert.throws(
    () => projectFrameForProtocol(internalFrame, 99),
    (error) => !(error instanceof FrameProtocolValidationError),
    'unsupported caller protocol remains an unexpected programming error',
  );
});

test('v2 content recovery is admitted at most once for the delivered surface epoch', () => {
  const consumed = new Map();
  assert.equal(admitV2ContentRecovery(consumed, 's1', {
    expectedEpoch: 7, reportedEpoch: 7, recoveryAllowed: true,
  }), true);
  assert.equal(admitV2ContentRecovery(consumed, 's1', {
    expectedEpoch: 7, reportedEpoch: 7, recoveryAllowed: true,
  }), false, 'a repeated NACK cannot mint another keyframe in the same epoch');
  assert.equal(admitV2ContentRecovery(consumed, 's1', {
    expectedEpoch: 8, reportedEpoch: 7, recoveryAllowed: true,
  }), false, 'a stale/forged epoch cannot consume the current budget');
  assert.equal(admitV2ContentRecovery(consumed, 's1', {
    expectedEpoch: 8, reportedEpoch: 8, recoveryAllowed: true,
  }), true, 'a true new surface epoch gets one fresh recovery');
  assert.equal(admitV2ContentRecovery(consumed, 's2', {
    expectedEpoch: 1, reportedEpoch: 1, recoveryAllowed: false,
  }), false, 'the server never overrides a client-degraded disposition');
  assert.equal(isV2ContentRecoveryConsumed(consumed, 's1', 8), true);
  // Intentional change: the budget is now a per-(epoch,serial)-pair SET, not a single
  // most-recent-epoch value — admitting epoch 8 no longer erases epoch 7's own consumed pair
  // (production never re-queries a stale epoch after the mirror advances past it; see below for
  // the new-serial-at-the-same-epoch behavior this key change exists to enable).
  assert.equal(isV2ContentRecoveryConsumed(consumed, 's1', 7), true);
  assert.equal(isV2ContentRecoveryConsumed(consumed, 's2', 1), false);
});

// The budget is keyed by the (epoch, serial) PAIR, not the epoch alone — a NEW
// serial at an already-consumed epoch is a fresh recovery chance; the EXACT pair stays refused.
test('v2 content recovery is keyed by (epoch, serial) pair, not epoch alone', () => {
  const consumed = new Map();
  assert.equal(admitV2ContentRecovery(consumed, 's1', {
    expectedEpoch: 7, reportedEpoch: 7, recoveryAllowed: true, serial: 1,
  }), true, 'first (epoch,serial) pair admits');
  assert.equal(admitV2ContentRecovery(consumed, 's1', {
    expectedEpoch: 7, reportedEpoch: 7, recoveryAllowed: true, serial: 1,
  }), false, 'the exact same pair is still refused');
  assert.equal(admitV2ContentRecovery(consumed, 's1', {
    expectedEpoch: 7, reportedEpoch: 7, recoveryAllowed: true, serial: 2,
  }), true, 'a NEW serial at the SAME epoch admits — a real recovery chance, not a repeat');
  assert.equal(isV2ContentRecoveryConsumed(consumed, 's1', 7, 1), true);
  assert.equal(isV2ContentRecoveryConsumed(consumed, 's1', 7, 2), true);
  assert.equal(isV2ContentRecoveryConsumed(consumed, 's1', 7, 3), false, 'an un-consumed serial is not reported consumed');
  // A caller with no serial concept (passes/omits 0) keeps strictly the old once-per-epoch
  // behavior for ITS calls — "epoch:0" is a single slot.
  const legacy = new Map();
  assert.equal(admitV2ContentRecovery(legacy, 's1', { expectedEpoch: 3, reportedEpoch: 3, recoveryAllowed: true }), true);
  assert.equal(admitV2ContentRecovery(legacy, 's1', { expectedEpoch: 3, reportedEpoch: 3, recoveryAllowed: true }), false);
  assert.equal(isV2ContentRecoveryConsumed(legacy, 's1', 3), true);
});

test('markV2ContentRecoveryConsumed records a pair directly (server.js delivered-epoch write) and caps at 32 per session', () => {
  const consumed = new Map();
  markV2ContentRecoveryConsumed(consumed, 's1', 5, 0);
  assert.equal(isV2ContentRecoveryConsumed(consumed, 's1', 5, 0), true);
  for (let serial = 0; serial < 40; serial += 1) {
    markV2ContentRecoveryConsumed(consumed, 's1', 5, serial);
  }
  assert.ok(consumed.get('s1').size <= 32, 'FIFO-evicted at the 32-pair cap');
});

// Mouse tracking is SURFACE
// STATE. The validator is the exact site the old allowlist trap lives at -- validateV2Authority
// REBUILDS `surface` from named fields, which is how `scrollbackElidedCount` was once silently
// dropped on the relay path. A new surface field that the validator does not name is a field that
// never reaches a v2 client, so these tests pin the round trip, not just the acceptance.
const MOUSE_FRAME = Object.freeze({
  ...internalFrame,
  surface: Object.freeze({
    id: 'live', epoch: 3, top: 1, rows: 24, cols: 80,
    mouse: Object.freeze({ tracking: 'vt200', encoding: 'sgr' }),
  }),
});

test('surface.mouse survives v2 projection field-for-field (the allowlist-rebuild trap)', () => {
  const projected = projectFrameForProtocol(MOUSE_FRAME, FRAME_PROTOCOL_V2);
  assert.deepEqual(projected.surface.mouse, { tracking: 'vt200', encoding: 'sgr' });
  assert.deepEqual(projected.surface, {
    id: 'live', epoch: 3, top: 1, rows: 24, cols: 80, mouse: { tracking: 'vt200', encoding: 'sgr' },
  });
});

test('surface.mouse is OPTIONAL -- a frame from a mirror that reports no mouse state still validates', () => {
  const projected = projectFrameForProtocol(internalFrame, FRAME_PROTOCOL_V2);
  assert.equal(Object.hasOwn(projected.surface, 'mouse'), false,
    'absent must stay absent, so a client can tell "no signal" from "no mouse"');
});

// The vocabulary is enumerated from the module's own exported (frozen) declaration, never from a
// hand-written list here: a sixth tracking mode or encoding added to lib/state-sync/surface-mouse.js
// must be covered by this sweep automatically rather than silently escaping it.
const {
  MOUSE_TRACKING_VALUES,
  MOUSE_ENCODING_VALUES,
} = require('../lib/state-sync/surface-mouse');

test('the vocabulary is exported as a frozen declaration this test can enumerate', () => {
  assert.ok(Array.isArray(MOUSE_TRACKING_VALUES) && Object.isFrozen(MOUSE_TRACKING_VALUES));
  assert.ok(Array.isArray(MOUSE_ENCODING_VALUES) && Object.isFrozen(MOUSE_ENCODING_VALUES));
  assert.ok(MOUSE_TRACKING_VALUES.length >= 5 && MOUSE_ENCODING_VALUES.length >= 5);
  assert.ok(MOUSE_TRACKING_VALUES.includes('none') && MOUSE_ENCODING_VALUES.includes('x10'),
    'the two fail-closed defaults must themselves be members of the vocabulary');
  for (const value of [...MOUSE_TRACKING_VALUES, ...MOUSE_ENCODING_VALUES]) {
    assert.equal(value, String(value).toLowerCase(), `${value} must be lower-case wire spelling`);
  }
});

test('every tracking and encoding value is accepted', () => {
  let combinations = 0;
  for (const tracking of MOUSE_TRACKING_VALUES) {
    for (const encoding of MOUSE_ENCODING_VALUES) {
      combinations += 1;
      const projected = projectFrameForProtocol({
        ...internalFrame,
        surface: { ...internalFrame.surface, mouse: { tracking, encoding } },
      }, FRAME_PROTOCOL_V2);
      assert.deepEqual(projected.surface.mouse, { tracking, encoding }, `${tracking}/${encoding}`);
    }
  }
  assert.equal(combinations, MOUSE_TRACKING_VALUES.length * MOUSE_ENCODING_VALUES.length,
    'the sweep must cover the full cross product of the exported vocabulary');
});

test('any other surface.mouse shape is REJECTED, not coerced', () => {
  const reject = (mouse, label) => {
    assert.throws(
      () => projectFrameForProtocol({
        ...internalFrame,
        surface: { ...internalFrame.surface, mouse },
      }, FRAME_PROTOCOL_V2),
      (error) => {
        assert.ok(error instanceof FrameProtocolValidationError, label);
        assert.equal(error.code, 'invalid_surface_mouse', label);
        return true;
      },
      label,
    );
  };
  reject({ tracking: 'NONE', encoding: 'sgr' }, 'the vocabulary is lower-case; a near-miss is not silently folded');
  reject({ tracking: 'vt200', encoding: 'SGR' }, 'encoding is lower-case too');
  reject({ tracking: 'wheel', encoding: 'sgr' }, 'an invented tracking mode');
  reject({ tracking: 'vt200', encoding: 'morse' }, 'an invented encoding');
  reject({ tracking: 'vt200' }, 'a half-populated object is not a mouse state');
  reject({ encoding: 'sgr' }, 'a half-populated object is not a mouse state (other half)');
  reject({}, 'an empty object');
  reject('vt200', 'a bare string');
  reject(true, 'a boolean');
  reject([{ tracking: 'vt200', encoding: 'sgr' }], 'an array');
  reject({ tracking: 'vt200', encoding: 'sgr', pixels: true }, 'an unknown extra key is a shape this validator does not know');
});

test('surface.mouse: null is rejected rather than read as "no mouse"', () => {
  assert.throws(
    () => projectFrameForProtocol({
      ...internalFrame,
      surface: { ...internalFrame.surface, mouse: null },
    }, FRAME_PROTOCOL_V2),
    /invalid_surface_mouse|surface\.mouse/i,
  );
});

test('protocol 1 drops the painted-row field; protocol 2 carries it through unchanged', () => {
  const painted = Object.freeze({ epoch: 2, top: 40, pinned: 1, floor: 3, revision: 1, breaks: Object.freeze([]), from: 38, rows: Object.freeze(['\x1b[1mone', 'two']) });
  const withPainted = Object.freeze({ ...internalFrame, painted });
  const v1 = projectFrameForProtocol(withPainted, FRAME_PROTOCOL_V1);
  assert.equal(Object.hasOwn(v1, 'painted'), false, 'a protocol-1 client never sees the field');
  assert.equal(v1.ansiPatch, internalFrame.ansiPatch, 'the rest of the legacy frame is unchanged');
  const v2 = projectFrameForProtocol(withPainted, FRAME_PROTOCOL_V2);
  assert.deepEqual(v2.painted, painted);
  assert.equal(v2.painted, painted, 'passed through by reference, not rebuilt');
  const without = projectFrameForProtocol(internalFrame, FRAME_PROTOCOL_V2);
  assert.equal(Object.hasOwn(without, 'painted'), false, 'a frame without the field stays without it');
});

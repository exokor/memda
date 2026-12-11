'use strict';
// Client half of state-sync whole-surface convergence ("Contract test").
// Every frame-v2 (keyframe AND delta) carries `surfaceDigest` -- ONE SHA-256 over the box
// mirror's FULL ordered row-digest list -- so a hub-relayed browser can compare the whole surface it
// drew against the box's own (that client-side check is elsewhere). `rowDigests.values` keeps its old
// meaning and stays changed-rows-only: 45 rows x 64 B per frame is the wire cost this field exists to
// avoid.
//
// The relay path re-builds a frame through an allowlist (`validateV2Authority`, frame-protocol.js),
// which is exactly how `scrollbackElidedCount` was once silently dropped. So these tests assert on
// BOTH the frame object a browser would receive and the v2 projection of it: a later refactor that
// drops the field from the rebuild fails here.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  FRAME_PROTOCOL_V1,
  FRAME_PROTOCOL_V2,
  SURFACE_DIGEST_ALGORITHM,
  surfaceDigestOf,
  projectFrameForProtocol,
  validateV2Authority,
  FrameProtocolValidationError,
} = require('../lib/state-sync/frame-protocol');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');

const HEX64 = /^[0-9a-f]{64}$/;
const CLIENT = { clientId: 'viewer', socketGeneration: 1 };

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// An independent reference: the test never calls surfaceDigestOf to decide what the value should be.
function refSurfaceDigest(digests) {
  return sha256(digests.join('\n'));
}

function rowDigest(row) {
  return sha256(`mirror-row-${row}`);
}

function rowsDigests(count) {
  return Array.from({ length: count }, (_, index) => rowDigest(index + 1));
}

function grid(rows, overrides) {
  return {
    cols: 10,
    rows,
    baseRow: 0,
    bufferType: 'normal',
    rowAnsi: Array.from({ length: rows }, (_, index) => `row-${index + 1}`),
    rowDigests: rowsDigests(rows),
    cursor: { row: 1, col: 1, visible: true },
    ...(overrides || {}),
  };
}

function harness(initialGrid) {
  const sent = [];
  let now = 1000;
  let current = initialGrid;
  const emitter = createFrameEmitter({
    send: (id, message) => sent.push(message),
    extractGrid: () => current,
    now: () => now,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
  });
  return {
    emitter,
    sent,
    setGrid(next) { current = next; },
    attach() {
      assert.equal(
        emitter.noteClientAttached('s', CLIENT.clientId, { socketGeneration: CLIENT.socketGeneration }),
        true,
      );
      return sent[sent.length - 1];
    },
    push() {
      now += 100;
      assert.equal(emitter.onMirrorUpdated('s', { bypassRate: true }), true);
      const frame = sent[sent.length - 1];
      emitter.onAck('s', frame.seq, CLIENT);
      return frame;
    },
  };
}

test('surfaceDigestOf hashes the full ordered row-digest list into lowercase SHA-256 hex', () => {
  const digests = rowsDigests(3);
  const value = surfaceDigestOf(grid(3));
  assert.equal(HEX64.test(value), true, `expected 64 lowercase hex, got ${value}`);
  assert.equal(value, refSurfaceDigest(digests));
  assert.equal(SURFACE_DIGEST_ALGORITHM, 'sha256-rows-v1');
  // Order is the surface's own: the same rows in another order are another surface.
  assert.notEqual(surfaceDigestOf(grid(3, { rowDigests: [digests[1], digests[0], digests[2]] })), value);
});

test('surfaceDigestOf hashes exactly the declared `rows`, ignoring a trailing extra digest', () => {
  const digests = rowsDigests(3);
  const withExtra = [...digests, rowDigest(99)];
  assert.equal(surfaceDigestOf(grid(3, { rowDigests: withExtra })), refSurfaceDigest(digests));
});

test('surfaceDigestOf returns undefined for a short, missing or malformed digest list', () => {
  const digests = rowsDigests(3);
  const cases = {
    'one row digest missing': grid(3, { rowDigests: digests.slice(0, 2) }),
    'rowDigests not an array': grid(3, { rowDigests: digests.join('\n') }),
    'rowDigests absent': grid(3, { rowDigests: undefined }),
    'uppercase hex row': grid(3, { rowDigests: [digests[0].toUpperCase(), digests[1], digests[2]] }),
    'truncated row': grid(3, { rowDigests: [digests[0].slice(0, 63), digests[1], digests[2]] }),
    'non-hex row': grid(3, { rowDigests: [`${'z'.repeat(63)}a`, digests[1], digests[2]] }),
    'undefined row': grid(3, { rowDigests: [digests[0], undefined, digests[2]] }),
    'rows zero': grid(0, { rowAnsi: [], rowDigests: [] }),
    'rows absent': grid(3, { rows: undefined }),
    'grid null': null,
  };
  for (const [label, value] of Object.entries(cases)) {
    assert.equal(surfaceDigestOf(value), undefined, label);
  }
  assert.equal(surfaceDigestOf(undefined), undefined, 'grid undefined');
});

test('the keyframe a newly attached viewer receives carries the whole-surface digest', () => {
  const h = harness(grid(3));
  const keyframe = h.attach();
  assert.equal(keyframe.kind, 'keyframe');
  assert.equal(keyframe.surfaceDigest, refSurfaceDigest(rowsDigests(3)));
  assert.equal(HEX64.test(keyframe.surfaceDigest), true);
  // The per-row authority is unchanged: a keyframe digests every row.
  assert.deepEqual(keyframe.rowDigests.values, rowsDigests(3));
});

test('every delta carries it too, while rowDigests.values stays changed-rows-only', () => {
  const h = harness(grid(3));
  const keyframe = h.attach();
  h.emitter.onAck('s', keyframe.seq, CLIENT);

  const nextDigests = rowsDigests(3);
  nextDigests[1] = rowDigest('row-2-changed');
  h.setGrid(grid(3, { rowAnsi: ['row-1', 'row-2-changed', 'row-3'], rowDigests: nextDigests }));
  const delta = h.push();
  assert.equal(delta.kind, 'delta');
  assert.deepEqual(delta.changedRows, [2]);
  assert.deepEqual(delta.rowDigests.values, [nextDigests[1]], 'changed rows only');
  // The whole-surface value tracks the SAME grid object, so it names the surface that frame lands on.
  assert.equal(delta.surfaceDigest, refSurfaceDigest(nextDigests));
  assert.notEqual(delta.surfaceDigest, keyframe.surfaceDigest, 'the digest moved with the surface');
});

test('a grid with an incomplete digest list emits no surfaceDigest key at all', () => {
  const h = harness(grid(3, { rowDigests: rowsDigests(3).slice(0, 2) }));
  const keyframe = h.attach();
  assert.equal(keyframe.kind, 'keyframe');
  assert.equal(Object.hasOwn(keyframe, 'surfaceDigest'), false, 'absent, never null/undefined');
  assert.equal('surfaceDigest' in keyframe, false);
});

test('validateV2Authority accepts a frame with no surfaceDigest and adds none', () => {
  const h = harness(grid(3));
  const { surfaceDigest: _dropped, ...without } = h.attach();
  const rebuilt = validateV2Authority(without);
  assert.equal(Object.hasOwn(rebuilt, 'surfaceDigest'), false);
  assert.equal(rebuilt.kind, 'keyframe');
});

test('a malformed surfaceDigest is rejected with invalid_surface_digest', () => {
  const h = harness(grid(3));
  const frame = h.attach();
  const malformed = {
    uppercase: frame.surfaceDigest.toUpperCase(),
    truncated: frame.surfaceDigest.slice(0, 63),
    nonHex: `${'z'.repeat(64)}`,
    empty: '',
    nonString: 42,
  };
  for (const [label, value] of Object.entries(malformed)) {
    assert.throws(
      () => validateV2Authority({ ...frame, surfaceDigest: value }),
      (error) => {
        assert.equal(error instanceof FrameProtocolValidationError, true, label);
        assert.equal(error.code, 'invalid_surface_digest', label);
        assert.match(error.message, /lowercase SHA-256 hex/i, label);
        return true;
      },
      label,
    );
  }
});

test('the v2 projection preserves a valid digest and the v1 projection drops it', () => {
  const h = harness(grid(3));
  const frame = h.attach();
  const v2 = projectFrameForProtocol(frame, FRAME_PROTOCOL_V2);
  assert.equal(v2.type, 'frame-v2');
  assert.equal(v2.protocolVersion, FRAME_PROTOCOL_V2);
  assert.equal(v2.surfaceDigest, frame.surfaceDigest, 'the relay allowlist must name the field');

  const v1 = projectFrameForProtocol(frame, FRAME_PROTOCOL_V1);
  assert.equal(v1.type, 'frame');
  assert.equal(Object.hasOwn(v1, 'surfaceDigest'), false, 'a protocol-1 client never sees it');
  assert.equal(v1.ansiPatch, frame.ansiPatch, 'the v1 projection still carries the patch');
});

test('a delta keeps its digest through the v2 projection', () => {
  const h = harness(grid(3));
  h.attach();
  const nextDigests = rowsDigests(3);
  nextDigests[2] = rowDigest('row-3-changed');
  h.setGrid(grid(3, { rowAnsi: ['row-1', 'row-2', 'row-3-changed'], rowDigests: nextDigests }));
  const delta = h.push();
  assert.equal(delta.kind, 'delta');
  assert.deepEqual(delta.changedRows, [3]);
  const v2 = projectFrameForProtocol(delta, FRAME_PROTOCOL_V2);
  assert.equal(v2.surfaceDigest, refSurfaceDigest(nextDigests));
  assert.deepEqual(v2.rowDigests.values, [nextDigests[2]]);
});

// The box's worker->main fan-out (server/init/09.js, inside `S.headlessWorker.on('message', ...)`)
// rebuilds each frame as a FIELD LITERAL before projectFrameForProtocol ever sees it -- a second
// allowlist upstream of validateV2Authority. Without the field there, no production frame carries
// surfaceDigest even though every test above passes (review finding).
test('the box fan-out literal forwards surfaceDigest (only a well-formed one)', () => {
  const { readLogicalSource } = require('./helpers/source-slice');
  const path = require('node:path');
  const entry = path.relative(path.resolve(__dirname, '..', '..', '..'), path.resolve(__dirname, '..', 'server.js'));
  const src = readLogicalSource(entry);
  const at = src.indexOf('rowDigests: msg.rowDigests,');
  assert.ok(at >= 0, 'fan-out literal with rowDigests: msg.rowDigests found');
  const line = src.slice(at, src.indexOf('\n', at));
  assert.match(line, /typeof msg\.surfaceDigest === 'string'/, 'surfaceDigest is forwarded next to rowDigests');
  assert.match(line, /\/\^\[0-9a-f\]\{64\}\$\/\.test\(msg\.surfaceDigest\)/, 'a malformed digest is dropped, never forwarded');
});

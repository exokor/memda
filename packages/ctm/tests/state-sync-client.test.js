'use strict';
// State-sync — client applier logic (node-side; real-xterm application is covered by the
// render-harness scenario). Pins the desync rule and the apply/ack/keyframe-req behavior.
const { test } = require('node:test');
const assert = require('node:assert');
// Require the projection writer BEFORE state-sync-client, deliberately. init/01.js resolves the
// product's writer ONCE at load -- `globalThis.TerminalProjectionWriter || require('./terminal-projection-writer')`
// (public/js/state-sync-client/init/01.js:9) -- and the terminal-projection-writer module factory
// assigns itself to that process global on evaluation. A unit-tier bundle sibling (tools/test-bundle-entry.js
// isolates require.cache per member but NOT globalThis) can leave its own, now-evicted instance on
// `globalThis.TerminalProjectionWriter`; if state-sync-client loaded first it would capture that stale
// object, while this file's own `require('../public/js/terminal-projection-writer')` would hand back a
// fresh instance -- so a stub on the fresh instance would never be seen by the code under test. Loading
// the writer here first seeds globalThis with THIS module, so the product captures the same object this
// file stubs (pinned by the identity assertion in the throwing-write test below).
const terminalProjectionWriter = require('../public/js/terminal-projection-writer');
const StateSyncClient = require('../public/js/state-sync-client');
const {
  stateSyncFrameAction,
  applyFrame,
  handleFrame,
  snapshotRestoreMode,
  renderDisplayModeRank,
  snapshotWouldDowngradeDisplay,
  frameLivenessWatchdogDecision,
  createReceiptLimiter,
  sanitizeTerminalDraft,
  queuePaintReceiptCandidate,
  resetFrameApplyState,
  commitBaseline,
} = require('../public/js/state-sync-client');
const vm = require('node:vm');
const path = require('node:path');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

test('apply-gap reset discards browser sequence/content baselines without touching terminal content', () => {
  const session = {
    _stateSyncBaseline: { seq: 99, gridRevision: 22, surfaceEpoch: 7, socketGeneration: 1 },
    _stateSyncFrameApplyPending: true,
    _stateSyncFrameApplyPendingSeq: 99,
    _stateSyncFrameApplyStartedAt: 1234,
    _stateSyncFrameContent: {
      protocol: 2, surfaceEpoch: 7, receivedSeq: 99, parsedSeq: 98,
      verifiedSeq: 97, verifiedGridRevision: 22, pendingFrame: { seq: 99 },
      lastMismatch: { row: 3 }, automaticRecoveryCount: 2, degraded: true,
    },
    terminalSentinel: 'keep-me',
  };
  assert.equal(resetFrameApplyState(session), true);
  assert.equal(session._stateSyncBaseline, null);
  assert.equal(session._stateSyncBaseline?.seq || 0, 0, 'the getter mirrors the now-null tuple as 0');
  assert.equal(session._stateSyncFrameApplyPending, false);
  assert.equal(session._stateSyncFrameApplyPendingSeq, 0);
  assert.equal(session._stateSyncFrameApplyStartedAt, 0);
  assert.deepEqual(session._stateSyncFrameContent, {
    protocol: 2, surfaceEpoch: 0, receivedSeq: 0, parsedSeq: 0,
    verifiedSeq: 0, verifiedGridRevision: 0, pendingFrame: null,
    lastMismatch: null, automaticRecoveryCount: 0, degraded: false,
  });
  assert.equal(session.terminalSentinel, 'keep-me');
});

// createCapacityRetryController is deleted -- its only production caller (index.html's
// capacity-retry heal) was deleted in the same change, and the dead export is retired along with it.
test('createCapacityRetryController no longer exists on the module', () => {
  assert.equal(StateSyncClient.createCapacityRetryController, undefined);
});

test('paint candidate queue preserves interaction frames across a later ordinary render', () => {
  let candidates = queuePaintReceiptCandidate([], { seq: 10, interactionIds: ['input-1'] });
  candidates = queuePaintReceiptCandidate(candidates, { seq: 11, interactionIds: [] });
  assert.deepEqual(candidates, [{ seq: 10, interactionIds: ['input-1'] }]);
  candidates = queuePaintReceiptCandidate(candidates, { seq: 12, interactionIds: ['input-2'] });
  assert.deepEqual(candidates.map(frame => frame.seq), [10, 12]);
});

test('paint candidate queue coalesces ordinary renders and merges duplicate interaction frames', () => {
  let candidates = queuePaintReceiptCandidate([], { seq: 1, interactionIds: [] });
  candidates = queuePaintReceiptCandidate(candidates, { seq: 2, interactionIds: [] });
  assert.deepEqual(candidates.map(frame => frame.seq), [2]);
  candidates = queuePaintReceiptCandidate(candidates, { seq: 3, interactionIds: ['a'] });
  candidates = queuePaintReceiptCandidate(candidates, { seq: 3, interactionIds: ['a', 'b'] });
  assert.deepEqual(candidates, [{ seq: 3, interactionIds: ['a', 'b'] }]);
});

test('paint candidate queue never retains terminal frame payloads', () => {
  const candidates = queuePaintReceiptCandidate([], {
    id: 'session-a',
    seq: 7,
    baseSeq: 6,
    interactionIds: ['input-7'],
    ansiPatch: 'x'.repeat(1024 * 1024),
    _ctmSocketReceivedAt: 123,
  });
  assert.deepEqual(candidates, [{
    id: 'session-a',
    seq: 7,
    baseSeq: 6,
    interactionIds: ['input-7'],
    _ctmSocketReceivedAt: 123,
  }]);
  assert.equal(Object.hasOwn(candidates[0], 'ansiPatch'), false);
});

test('paint candidate retains bounded terminal settlement identity', () => {
  const [candidate] = queuePaintReceiptCandidate([], {
    id: 'session-a',
    seq: 9,
    socketGeneration: 3,
    processGeneration: 4,
    outputEpoch: 'epoch-a',
    _ctmAtomicTransferId: 'transfer-a',
    interactionIds: [],
    ansiPatch: 'payload-must-not-survive',
  });
  assert.deepEqual(candidate, {
    id: 'session-a',
    seq: 9,
    socketGeneration: 3,
    processGeneration: 4,
    outputEpoch: 'epoch-a',
    _ctmAtomicTransferId: 'transfer-a',
    interactionIds: [],
  });
});

test('paint candidate retains render-generation proof without retaining frame payload', () => {
  const [candidate] = queuePaintReceiptCandidate([], {
    id: 's',
    seq: 4,
    ansiPatch: 'large-payload-must-not-survive',
    renderSerialAtApplyStart: 7,
    synchronizedFrame: true,
    projectionGeneration: 3,
  });
  assert.equal(candidate.renderSerialAtApplyStart, 7);
  assert.equal(candidate.synchronizedFrame, true);
  assert.equal(candidate.projectionGeneration, 3);
  assert.equal(candidate.ansiPatch, undefined);
});

test('terminal draft sanitizer strips controls and escape sequences', () => {
  assert.equal(
    sanitizeTerminalDraft('before\x1b[31mred\x1b[0m\x1b]52;c;x\x07\x1bPbad\x1b\\after\x03\tend'),
    'beforeredafter\tend',
  );
  assert.equal(sanitizeTerminalDraft('\x1b[Ma!!\x1b[<65;4;2M'), '');
});

function fakeTermFromLines(lines, cursorY, cursorX) {
  return {
    rows: lines.length,
    buffer: {
      active: {
        baseY: 0,
        viewportY: 0,
        cursorY,
        cursorX,
        length: lines.length,
        getLine: (row) => ({
          translateToString: (trimRight, start) => {
            const text = lines[row] || '';
            const sliced = Number.isFinite(Number(start)) ? text.slice(Number(start)) : text;
            return trimRight ? sliced.replace(/\s+$/g, '') : sliced;
          },
        }),
      },
    },
  };
}

test('frame action: keyframe (baseSeq 0) always applies', () => {
  assert.strictEqual(stateSyncFrameAction(0, { seq: 1, baseSeq: 0 }), 'apply');
  assert.strictEqual(stateSyncFrameAction(7, { seq: 8, baseSeq: 0 }), 'apply'); // keyframe after we held 7
  // A keyframe is never stale -- a keyframe whose seq is not above the held
  // baseline's seq (e.g. a post-resize keyframe re-sent at/under the old seq) still applies.
  // The deleted seq<=baseline.seq "stale/duplicate" check used to drop this as 'ignore',
  // which caused the column-reflow regression (a resize keyframe's grid was never adopted).
  const baseline = { seq: 8, gridRevision: 5, surfaceEpoch: 1, socketGeneration: 1 };
  assert.strictEqual(stateSyncFrameAction(baseline, { seq: 8, baseSeq: 0 }), 'apply', 'seq === baseline.seq');
  assert.strictEqual(stateSyncFrameAction(baseline, { seq: 3, baseSeq: 0 }), 'apply', 'seq < baseline.seq');
});

test('frame action: incremental applies iff baseSeq/baseGridRevision/surfaceEpoch match the held baseline', () => {
  const baseline = { seq: 3, gridRevision: 5, surfaceEpoch: 1, socketGeneration: 1 };
  assert.strictEqual(stateSyncFrameAction(baseline, { seq: 4, baseSeq: 3, baseGridRevision: 5, surface: { epoch: 1 } }), 'apply');
  assert.strictEqual(stateSyncFrameAction(baseline, { seq: 5, baseSeq: 4, baseGridRevision: 5, surface: { epoch: 1 } }), 'request-keyframe'); // missing frame 4
  assert.strictEqual(stateSyncFrameAction(baseline, { seq: 4, baseSeq: 3, baseGridRevision: 6, surface: { epoch: 1 } }), 'request-keyframe', 'gridRevision mismatch also refuses');
  assert.strictEqual(stateSyncFrameAction(baseline, { seq: 4, baseSeq: 3, baseGridRevision: 5, surface: { epoch: 2 } }), 'request-keyframe', 'surfaceEpoch mismatch also refuses');
});

test('frame action: malformed frame is ignored', () => {
  assert.strictEqual(stateSyncFrameAction(0, null), 'ignore');
  assert.strictEqual(stateSyncFrameAction(0, {}), 'ignore');
});

test('applyFrame: keyframe writes the patch, advances last seq, and ACKs (in-order apply+ack)', () => {
  const writes = [];
  const acks = [];
  const term = { cols: 10, rows: 5, write: (d, done) => { writes.push(d); done(); } };
  const s = {};
  const action = applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'PATCH', rows: 5, cols: 10 }, { sendAck: (n) => acks.push(n) });
  assert.strictEqual(action, 'apply');
  assert.deepStrictEqual(writes, ['PATCH']);
  assert.strictEqual(s._stateSyncBaseline?.seq, 1);
  assert.deepStrictEqual(acks, [1], 'ack fires synchronously once the write settles');
});

test('applyFrame: desync -> requests a keyframe and writes/acks nothing', () => {
  const writes = [];
  const acks = [];
  const kf = [];
  const term = { cols: 10, rows: 5, write: (d) => writes.push(d) };
  const s = {};
  commitBaseline(s, { seq: 4, socketGeneration: 1 }, { gridRevision: 9, surfaceEpoch: 2 });
  const action = applyFrame(s, term, { seq: 7, baseSeq: 6, ansiPatch: 'D', rows: 5, cols: 10 }, {
    sendAck: (n) => acks.push(n),
    requestKeyframe: (r) => kf.push(r),
  });
  assert.strictEqual(action, 'request-keyframe');
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual(acks, []);
  assert.strictEqual(kf.length, 1);
  assert.ok(/base=6/.test(kf[0]) && /have=4/.test(kf[0]));
});

test('applyFrame: a synchronous xterm write acks in the same tick (ack-before-callback shape)', () => {
  const acks = [];
  const term = { cols: 10, rows: 5, write: (d, done) => done() };
  const s = {};
  applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'X', rows: 5, cols: 10 }, { sendAck: (n) => acks.push(n) });
  assert.deepStrictEqual(acks, [1], 'a write whose callback fires synchronously acks immediately, not deferred');
});

test('applyFrame: a deferred xterm write callback whose callback never fires -> the ack still fires at write issue (0.9.33 timing)', () => {
  const acks = [];
  let fire = null;
  const term = { cols: 10, rows: 5, write: (d, done) => { fire = done; } };
  const s = {};
  applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'X', rows: 5, cols: 10 }, { sendAck: (n) => acks.push(n) });
  assert.deepStrictEqual(acks, [1], 'the ack fires synchronously at write issue, not from the write callback');
  assert.strictEqual(s._stateSyncBaseline?.seq, 1, 'the baseline commits synchronously at write issue too');
  assert.strictEqual(typeof fire, 'function', 'the write was actually issued -- callback just never invoked');
});

test('applyFrame: a write callback that fires later still runs onRendered exactly once, and never before the callback', () => {
  const acks = [];
  const rendered = [];
  let fire = null;
  const term = { cols: 10, rows: 5, write: (d, done) => { fire = done; } };
  const s = {};
  applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'X', rows: 5, cols: 10 }, {
    sendAck: (n) => acks.push(n),
    onRendered: (frame) => rendered.push(frame.seq),
  });
  assert.deepStrictEqual(acks, [1], 'ack already fired at write issue');
  assert.deepStrictEqual(rendered, [], 'onRendered must not fire before the write callback');
  fire();
  assert.deepStrictEqual(rendered, [1], 'onRendered fires exactly once, once the write callback lands');
});

test('applyFrame: a synchronously throwing term.write still acks (the projection writer swallows and reports the throw)', () => {
  const acks = [];
  const reported = [];
  // Guard the coupling the top-of-file require order exists to preserve: the product resolved its
  // writer once at load, and it must be THIS module instance -- otherwise the stub below is on an
  // object the code under test never calls, and the assertions pass/fail on bundle composition.
  assert.strictEqual(
    globalThis.TerminalProjectionWriter,
    terminalProjectionWriter,
    'the product must have captured this file\'s terminal-projection-writer instance',
  );
  const originalOnCallbackError = terminalProjectionWriter.onCallbackError;
  terminalProjectionWriter.onCallbackError = (error, meta) => reported.push({ message: error.message, phase: meta.phase });
  try {
    const term = {
      cols: 10, rows: 5,
      write: () => { throw new Error('write blew up'); },
    };
    const s = {};
    assert.doesNotThrow(() => {
      applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'X', rows: 5, cols: 10 }, {
        sendAck: (n) => acks.push(n),
      });
    });
    assert.deepStrictEqual(acks, [1], 'the ack still fires even though the write threw synchronously');
    assert.strictEqual(s._stateSyncBaseline?.seq, 1);
    assert.strictEqual(reported.length, 1, 'the projection writer reports the swallowed throw');
    assert.strictEqual(reported[0].phase, 'write');
  } finally {
    terminalProjectionWriter.onCallbackError = originalOnCallbackError;
  }
});

test('applyFrame: dims mismatch resizes/adopts via deps.setDims and does NOT reject the frame', () => {
  const writes = [];
  const acks = [];
  const dims = [];
  const term = { cols: 8, rows: 4, write: (d, done) => { writes.push(d); done(); } };
  const s = {};
  const action = applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'RESIZED', rows: 6, cols: 10 }, {
    sendAck: (n) => acks.push(n),
    setDims: (cols, rows) => dims.push({ cols, rows }),
  });
  assert.strictEqual(action, 'apply', 'a dims mismatch is not a rejection reason');
  assert.deepStrictEqual(dims, [{ cols: 10, rows: 6 }]);
  assert.deepStrictEqual(writes, ['RESIZED']);
  assert.deepStrictEqual(acks, [1]);
});

test('applyFrame: setDims returning true (geometry owner busy) skips the frame, requests a keyframe with a dims-skip reason, and reports gate request-keyframe', () => {
  const writes = [];
  const acks = [];
  const kf = [];
  const skipped = [];
  const term = { cols: 8, rows: 4, write: (d, done) => { writes.push(d); done(); } };
  const s = {};
  const action = applyFrame(s, term, { seq: 3, baseSeq: 0, ansiPatch: 'RESIZED', rows: 6, cols: 10 }, {
    sendAck: (n) => acks.push(n),
    setDims: () => true,
    requestKeyframe: (r) => kf.push(r),
    onSkipped: (gate, frame) => skipped.push({ gate, seq: frame.seq }),
  });
  assert.strictEqual(action, 'request-keyframe');
  assert.deepStrictEqual(writes, [], 'the frame the busy owner judged unsafe must not be written');
  assert.deepStrictEqual(acks, []);
  assert.strictEqual(kf.length, 1);
  assert.match(kf[0], /^dims-skip:seq=3$/);
  assert.deepStrictEqual(skipped, [{ gate: 'request-keyframe', seq: 3 }]);
});

test('applyFrame: the base-mismatch request-keyframe gate reports onSkipped', () => {
  const skipped = [];
  const kf = [];
  const term = { cols: 10, rows: 5, write: (d) => { throw new Error('must not write'); } };
  const s = {};
  commitBaseline(s, { seq: 4, socketGeneration: 1 }, { gridRevision: 9, surfaceEpoch: 2 });
  const action = applyFrame(s, term, { seq: 7, baseSeq: 6, ansiPatch: 'D', rows: 5, cols: 10 }, {
    requestKeyframe: (r) => kf.push(r),
    onSkipped: (gate, frame) => skipped.push({ gate, seq: frame.seq }),
  });
  assert.strictEqual(action, 'request-keyframe');
  assert.strictEqual(kf.length, 1);
  assert.deepStrictEqual(skipped, [{ gate: 'request-keyframe', seq: 7 }]);
});

test('applyFrame: the apply path never calls onSkipped', () => {
  const skipped = [];
  const term = { cols: 10, rows: 5, write: (d, done) => done() };
  const s = {};
  const action = applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'PATCH', rows: 5, cols: 10 }, {
    sendAck: () => {},
    onSkipped: (gate, frame) => skipped.push({ gate, seq: frame.seq }),
  });
  assert.strictEqual(action, 'apply');
  assert.deepStrictEqual(skipped, []);
});

test('applyFrame: content-v2 digest mismatch is report-only -- requests a keyframe, never blocks the ack', async () => {
  const acks = [];
  const kf = [];
  const term = {
    cols: 10, rows: 5,
    write: (d, done) => done(),
    buffer: {
      active: {
        cursorY: 0, cursorX: 0, baseY: 0,
        getLine: () => ({ getCell: () => ({}) }),
      },
    },
  };
  const s = {};
  const diags = [];
  const expected = '0'.repeat(64);
  const frame = {
    type: 'frame-v2', kind: 'keyframe', seq: 1, baseSeq: 0, gridRevision: 1, baseGridRevision: 0,
    surface: { id: 'live', cols: 10, rows: 5, top: 1, epoch: 1 },
    changedRows: [1, 2, 3, 4, 5], rowDigests: { algorithm: 'sha256-cell-v1', values: Array(5).fill(expected) },
    ansiPatch: 'V2PATCH', cursor: { row: 1, col: 1, visible: true },
  };
  const cellCodec = {
    digestCanonicalRows: async () => Array(5).fill('f'.repeat(64)),
    canonicalCellFromXterm: () => ({}),
  };
  const action = applyFrame(s, term, frame, {
    sendAck: (n) => acks.push(n),
    requestKeyframe: (r) => kf.push(r),
    send: (m) => diags.push(m),
    cellCodec,
  });
  assert.strictEqual(action, 'apply', 'a content mismatch is verified AFTER the fact, never gates apply');
  assert.deepStrictEqual(acks, [1], 'the ack is never delayed or withheld for verification');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(kf.length, 0, 'a digest mismatch never requests a keyframe');
  assert.strictEqual(diags.length, 1, 'a digest mismatch sends one diagnostic');
  assert.strictEqual(diags[0].event, 'frame-content-mismatch');
});

test('handleFrame: stamps a receipt, applies, and reports settlement via deps (transport-independent)', () => {
  const events = [];
  const term = { cols: 10, rows: 5, write: (d, done) => done() };
  const s = {};
  const action = handleFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'H', rows: 5, cols: 10 }, {
    onReceipt: (frame) => events.push(['receipt', frame.seq]),
    sendAck: (n) => events.push(['ack', n]),
    onSettled: (act, frame) => events.push(['settled', act, frame.seq]),
  });
  assert.strictEqual(action, 'apply');
  assert.deepStrictEqual(events, [['receipt', 1], ['ack', 1], ['settled', 'apply', 1]]);
});
test('frame receipt limiter preserves transform and apply failure dispositions', () => {
  const limiter = createReceiptLimiter({ maxPerSecond: 4 });
  assert.deepEqual(limiter.offer({
    id: 'session',
    seq: 1,
    disposition: 'rejected-transform-error',
  }, 1000), [{
    id: 'session',
    seq: 1,
    disposition: 'rejected-transform-error',
  }]);
  assert.deepEqual(limiter.offer({
    id: 'session',
    seq: 2,
    disposition: 'rejected-apply-error',
  }, 1001), [{
    id: 'session',
    seq: 2,
    disposition: 'rejected-apply-error',
  }]);
});

test('frame receipt limiter preserves bounded activation desync evidence', () => {
  const limiter = createReceiptLimiter({ maxPerSecond: 4 });
  const [receipt] = limiter.offer({
    id: 'session-1',
    seq: 41,
    socketGeneration: 9,
    activationEpoch: 3,
    activationKeyframe: true,
    baseSeq: 0,
    gridRevision: 17,
    baseGridRevision: 0,
    frameCols: 94,
    frameRows: 23,
    disposition: 'rejected-desync',
  }, 1000);
  assert.deepEqual(receipt, {
    id: 'session-1',
    seq: 41,
    socketGeneration: 9,
    activationEpoch: 3,
    activationKeyframe: true,
    baseSeq: 0,
    gridRevision: 17,
    baseGridRevision: 0,
    frameCols: 94,
    frameRows: 23,
    disposition: 'rejected-desync',
  });
});

test('applyFrame: incremental on the held base writes + ACKs', () => {
  const writes = [];
  const acks = [];
  const term = { write: (d, done) => { writes.push(d); done(); } };
  const s = {};
  commitBaseline(s, { seq: 4, socketGeneration: 1 }, { gridRevision: 9, surfaceEpoch: 2 });
  const action = applyFrame(s, term, { seq: 5, baseSeq: 4, baseGridRevision: 9, surface: { epoch: 2 }, ansiPatch: 'D' }, { sendAck: (n) => acks.push(n) });
  assert.strictEqual(action, 'apply');
  assert.deepStrictEqual(writes, ['D']);
  assert.strictEqual(s._stateSyncBaseline?.seq, 5);
  assert.deepStrictEqual(acks, [5]);
});

test('applyFrame: content + cursor are a SINGLE write (atomic apply)', () => {
  // Regression: issuing the patch and the cursor as two back-to-back term.write() calls races xterm's
  // async WriteBuffer inside the WS message handler — the content write gets dropped while the trailing
  // cursor write lands, so live typing renders as a cursor marching over blank cells. Must be ONE write.
  const writes = [];
  const term = { write: (d, done) => { writes.push(d); done(); } };
  const s = {};
  commitBaseline(s, { seq: 4, socketGeneration: 1 }, { gridRevision: 9, surfaceEpoch: 2 });
  const action = applyFrame(s, term, { seq: 5, baseSeq: 4, baseGridRevision: 9, surface: { epoch: 2 }, ansiPatch: 'ROW', cursor: { row: 5, col: 12 } }, {});
  assert.strictEqual(action, 'apply');
  assert.strictEqual(writes.length, 1, 'patch + cursor must be a single contiguous write, not two');
  assert.strictEqual(writes[0], 'ROW\x1b[5;12H');
});

test('applyFrame: cursor-only frame (empty patch) still places the cursor in one write', () => {
  const writes = [];
  const term = { write: (d, done) => { writes.push(d); done(); } };
  const s = {};
  commitBaseline(s, { seq: 4, socketGeneration: 1 }, { gridRevision: 9, surfaceEpoch: 2 });
  applyFrame(s, term, { seq: 5, baseSeq: 4, baseGridRevision: 9, surface: { epoch: 2 }, ansiPatch: '', cursor: { row: 2, col: 3 } }, {});
  assert.deepStrictEqual(writes, ['\x1b[2;3H']);
});

test('applyFrame: desync requests a keyframe and does NOT write or advance', () => {
  const writes = [];
  let kf = null;
  const term = { write: (d) => writes.push(d) };
  const s = {};
  commitBaseline(s, { seq: 4, socketGeneration: 1 }, { gridRevision: 9, surfaceEpoch: 2 });
  const action = applyFrame(s, term, { seq: 7, baseSeq: 6, baseGridRevision: 9, surface: { epoch: 2 }, ansiPatch: 'D' }, { requestKeyframe: (r) => { kf = r; } });
  assert.strictEqual(action, 'request-keyframe');
  assert.deepStrictEqual(writes, [], 'must not write a diff onto the wrong base');
  assert.strictEqual(s._stateSyncBaseline?.seq, 4, 'last seq unchanged');
  assert.ok(/base=6/.test(kf) && /have=4/.test(kf), 'keyframe request names the gap');
});

test('snapshotRestoreMode: composed Codex history hydrates metadata without replaying over live frames', () => {
  assert.strictEqual(snapshotRestoreMode({
    stateSync: true,
    hasContent: true,
    composed: true,
    codexSession: true,
    codexRunning: false,
    currentDisplayMode: 'terminal-ansi-live',
    incomingDisplayMode: 'terminal-markdown',
  }), 'history');
});

test('snapshotRestoreMode: raw snapshot cannot downgrade a richer live terminal render', () => {
  assert.strictEqual(snapshotRestoreMode({
    stateSync: true,
    hasContent: true,
    codexSession: true,
    codexRunning: false,
    currentDisplayMode: 'terminal-ansi-live',
    incomingDisplayMode: 'terminal-raw',
    restoreReason: 'fresh-snapshot',
  }), 'skip');
  assert.strictEqual(snapshotWouldDowngradeDisplay({
    currentDisplayMode: 'terminal-ansi-live',
    incomingDisplayMode: 'terminal-raw',
  }), true);
});

test('snapshotRestoreMode: authoritative repair may apply even if raw', () => {
  assert.strictEqual(snapshotRestoreMode({
    stateSync: true,
    hasContent: true,
    authoritative: true,
    codexSession: true,
    codexRunning: false,
    currentDisplayMode: 'terminal-ansi-live',
    incomingDisplayMode: 'terminal-raw',
  }), 'apply');
});

test('snapshotRestoreMode: legacy interim provenance requires authority and preserves typing', () => {
  const base = { stateSync: true, hasContent: true, provisionalInterim: true };
  assert.strictEqual(snapshotRestoreMode({ ...base, typing: true, authoritative: true }), 'skip');
  assert.strictEqual(snapshotRestoreMode({ ...base, authoritative: false, restoreReason: 'output-quiet' }), 'skip');
  assert.strictEqual(snapshotRestoreMode({ ...base, authoritative: true }), 'apply');
});

test('snapshotRestoreMode: composed snapshot over an empty/placeholder-only viewport is history (cold), never replayed', () => {
  // hasContent:false models a viewport containing nothing worth protecting. A composed (rollout-backed)
  // payload still never RIS+replays into the live terminal: the history reader owns transcript rows
  // and the attach keyframe paints the viewport, so the
  // old "idle session's pane stays blank" concern is superseded. It only hydrates metadata.
  assert.strictEqual(snapshotRestoreMode({
    stateSync: true,
    composed: true,
    hasContent: false,
  }), 'history');
});

test('snapshotRestoreMode: composed snapshot over an empty viewport is history even while "typing" is set', () => {
  // Sibling case: the composed decision comes before the cold and typing checks, so neither flag
  // can turn a composed payload into a replay (or a non-composed 'cold').
  assert.strictEqual(snapshotRestoreMode({
    stateSync: true,
    composed: true,
    hasContent: false,
    typing: true,
  }), 'history');
});

test('renderDisplayModeRank orders raw below markdown below live', () => {
  assert.ok(renderDisplayModeRank('terminal-raw') < renderDisplayModeRank('terminal-markdown'));
  assert.ok(renderDisplayModeRank('terminal-markdown') < renderDisplayModeRank('terminal-ansi-live'));
  assert.strictEqual(renderDisplayModeRank('unknown'), 0);
});

// --- frameLivenessWatchdogDecision (absolute frame-liveness watchdog) ---
// A known failure mode: a codex frame-owned viewport froze for 10+ minutes
// while the server-side mirror stayed healthy. This is a deliberately dumb, ABSOLUTE
// backstop that doesn't care WHY frames stopped applying — only that no frame has
// rendered in ~10s while the session is demonstrably still live.
test('frameLivenessWatchdogDecision: not frame-owned -> skip regardless of everything else', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: false, generating: true, lastRenderedAt: 1000, now: 20000,
  }), 'skip');
});
test('frameLivenessWatchdogDecision: frame-owned but neither generating nor fp-changed -> skip', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: false, fpChanged: false, lastRenderedAt: 1000, now: 20000,
  }), 'skip');
});
test('frameLivenessWatchdogDecision: never rendered yet -> skip (cold path owns it, not this watchdog)', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 0, now: 20000,
  }), 'skip');
});
test('frameLivenessWatchdogDecision: generating + stale beyond default 10s -> trigger', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 11001,
  }), 'trigger');
});
test('frameLivenessWatchdogDecision: generating but NOT yet stale -> skip', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 10999,
  }), 'skip');
});
test('frameLivenessWatchdogDecision: idle but fp-changed since last check + stale -> trigger', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: false, fpChanged: true, lastRenderedAt: 1000, now: 12000,
  }), 'trigger');
});
test('frameLivenessWatchdogDecision: throttled within throttleMs of the last fire', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 20000, lastWatchdogFiredAt: 15000,
  }, { throttleMs: 30000 }), 'skip');
});
test('frameLivenessWatchdogDecision: re-arms once the throttle window elapses', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 45001, lastWatchdogFiredAt: 15000,
  }, { throttleMs: 30000 }), 'trigger');
});
test('frameLivenessWatchdogDecision: custom staleMs/throttleMs are honored', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1, now: 5000,
  }, { staleMs: 5000 }), 'skip');
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1, now: 5001,
  }, { staleMs: 5000 }), 'trigger');
});

// --- hidden-tab gate ---
// A backgrounded tab has rAF paused and timers clamped to ~1/min, so a rendered frame can never
// land inside the stale window while hidden — firing here would be the self-sustaining "once a
// minute all night" loop (saturating the diagnostics log). `hidden` must win over every
// other otherwise-triggering condition.
test('frameLivenessWatchdogDecision: hidden -> skip even when generating + stale + never throttled', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, hidden: true, generating: true, lastRenderedAt: 1000, now: 999999,
  }), 'skip');
});
test('frameLivenessWatchdogDecision: hidden -> skip even on the fp-changed path', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, hidden: true, generating: false, fpChanged: true, lastRenderedAt: 1000, now: 999999,
  }), 'skip');
});
test('frameLivenessWatchdogDecision: hidden false (or omitted) does not change prior behavior', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, hidden: false, generating: true, lastRenderedAt: 1000, now: 11001,
  }), 'trigger');
});

// --- exponential backoff on consecutive unproductive firings ---
// effective throttle = min(throttleMs * 2^unproductiveCount, 300000). unproductiveCount is
// caller-tracked (reset to 0 the moment any frame renders) and passed in fresh each call — the
// pure function never reads Date.now() or holds state itself.
test('frameLivenessWatchdogDecision: unproductiveCount 0 behaves like the un-escalated default (30s)', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 20000, lastWatchdogFiredAt: 15000, unproductiveCount: 0,
  }, { throttleMs: 30000 }), 'skip'); // 5s since fire < 30s
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 45001, lastWatchdogFiredAt: 15000, unproductiveCount: 0,
  }, { throttleMs: 30000 }), 'trigger'); // 30001ms since fire >= 30s
});
test('frameLivenessWatchdogDecision: unproductiveCount 1 escalates throttle to 60s', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 15000 + 59999, lastWatchdogFiredAt: 15000, unproductiveCount: 1,
  }, { throttleMs: 30000 }), 'skip');
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 15000 + 60000, lastWatchdogFiredAt: 15000, unproductiveCount: 1,
  }, { throttleMs: 30000 }), 'trigger');
});
test('frameLivenessWatchdogDecision: unproductiveCount 2 escalates throttle to 120s', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 100000 + 119999, lastWatchdogFiredAt: 100000, unproductiveCount: 2,
  }, { throttleMs: 30000 }), 'skip');
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 100000 + 120000, lastWatchdogFiredAt: 100000, unproductiveCount: 2,
  }, { throttleMs: 30000 }), 'trigger');
});
test('frameLivenessWatchdogDecision: unproductiveCount 3 escalates throttle to 240s', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 1000000 + 239999, lastWatchdogFiredAt: 1000000, unproductiveCount: 3,
  }, { throttleMs: 30000 }), 'skip');
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 1000000 + 240000, lastWatchdogFiredAt: 1000000, unproductiveCount: 3,
  }, { throttleMs: 30000 }), 'trigger');
});
test('frameLivenessWatchdogDecision: escalated throttle is capped at 5 minutes (300000ms)', () => {
  // 30000 * 2^10 would be ~30.7M ms uncapped — must clamp to 300000.
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 1000000 + 299999, lastWatchdogFiredAt: 1000000, unproductiveCount: 10,
  }, { throttleMs: 30000 }), 'skip');
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 1000000 + 300000, lastWatchdogFiredAt: 1000000, unproductiveCount: 10,
  }, { throttleMs: 30000 }), 'trigger');
});
test('frameLivenessWatchdogDecision: unproductiveCount omitted defaults to 0 (no escalation)', () => {
  assert.strictEqual(frameLivenessWatchdogDecision({
    frameOwned: true, generating: true, lastRenderedAt: 1000, now: 20000, lastWatchdogFiredAt: 15000,
  }, { throttleMs: 30000 }), 'skip');
});

// The liveness watchdog no longer requests a keyframe of its own accord -- driving the REAL extracted
// `_checkStateSyncFrameLivenessWatchdog` (runtime-17.js) with frames withheld for 60s of fake time
// must emit zero 'subscribe'/'keyframe-req' wire sends and exactly one 'state-sync-watchdog'
// client-diag row (escalation: 'report'); a baseline-mismatch frame handed to the real `applyFrame`
// afterward still yields exactly one keyframe-req (the one allow-listed sender).
test('60s of withheld frames triggers zero keyframe-req sends and one watchdog diag row; a real desync frame still requests exactly one keyframe', () => {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const watchdogSrc = [
    extractFunctionSource(html, '_stateSyncRecentOutputActivity', { kind: 'function' }).text,
    extractFunctionSource(html, '_checkStateSyncFrameLivenessWatchdog', { kind: 'function' }).text,
  ].join('\n');

  const sent = [];
  let fakeNow = 0;
  const sandbox = {
    Number, Math, String, Array,
    document: { hidden: false, visibilityState: 'visible' },
    window: { CTM_STATE_SYNC: true, StateSyncClient: { frameLivenessWatchdogDecision } },
    console: { warn: () => {} },
    Date: { now: () => fakeNow },
    STATE_SYNC_WATCHDOG_STALE_MS: 10000,
    STATE_SYNC_WATCHDOG_THROTTLE_MS: 30000,
    STATE_SYNC_WATCHDOG_RECENT_OUTPUT_MS: 10 * 60 * 1000,
    _isSessionStreaming: () => false,
    _reportRenderRecoveryObservation: () => {},
    send: (msg) => { sent.push(msg); return true; },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${watchdogSrc}\nmodule.exports = { check: _checkStateSyncFrameLivenessWatchdog };`,
    Object.assign(sandbox, { module: {} }),
  );
  const check = sandbox.module.exports.check;

  const s = { _id: 'sess-1', _stateSyncLastRenderedSeq: 7, _contentPaintAt: 1 };
  for (fakeNow = 1000; fakeNow <= 60000; fakeNow += 1000) {
    check(s, 'sess-1', true); // fpChanged: true -- simulates a stuck viewport fingerprint
  }

  const keyframeReqs = sent.filter((m) => m.type === 'keyframe-req' || m.type === 'view'); // View replaced subscribe
  assert.deepStrictEqual(keyframeReqs, [], 'the watchdog must never request a keyframe of its own accord');
  const watchdogRows = sent.filter((m) => m.type === 'client-diag' && m.event === 'state-sync-watchdog');
  assert.strictEqual(watchdogRows.length, 1, 'exactly one watchdog diagnostic in the 60s window');
  assert.strictEqual(watchdogRows[0].details.escalation, 'report');

  // Now a REAL baseline-mismatch frame, through the REAL applyFrame -- the one allow-listed
  // keyframe-req sender still fires exactly once.
  const kf = [];
  const term = { cols: 10, rows: 5, write: () => {} };
  const session = {};
  commitBaseline(session, { seq: 4, socketGeneration: 1 }, { gridRevision: 9, surfaceEpoch: 2 });
  const action = applyFrame(session, term, { seq: 9, baseSeq: 8, ansiPatch: 'D', rows: 5, cols: 10 }, {
    requestKeyframe: (r) => kf.push(r),
  });
  assert.strictEqual(action, 'request-keyframe');
  assert.strictEqual(kf.length, 1, 'exactly one keyframe request from the real desync path');
});

// The 9 heal sites (here: _maybeReconcile's codex branch) no longer request a repaint on
// a timer/heuristic. Driving the REAL _maybeReconcile (index.html) together with the REAL
// _reportTerminalRenderDivergence/_clearTerminalRenderDivergenceEpisodes (runtime-19.js)
// forced divergent on every tick for 60s of fake time, with the heartbeat/settle-recheck/
// dims-reassert-recheck/input-settle triggers all firing in rotation, must yield ZERO
// reflow/reconcile/keyframe-req/resize sends and EXACTLY ONE terminal-render-divergence row
// per (session, site) episode; a converge-then-diverge cycle opens a second episode/row.
test('60s of forced divergence sends zero reflow/reconcile/keyframe-req/resize and reports exactly one divergence row per episode', () => {
  const fs = require('node:fs');
  // Sliced directly from public/index.html (NOT readDashboardClientSource's logical function
  // tape -- that reorders bodies to the end of its output, which extractFunctionSource
  // handles but a plain anchor slice does not). Same convention as
  // codex-reconcile-flash-gate.test.js's `src`: constants (RECONCILE_INFLIGHT_MS,
  // RECONCILE_DIVERGENCE_CONFIRM_MS, FLASH_*, CODEX_*, etc.) + _reconcileConfirmAction + the
  // full _maybeReconcile body.
  const rawHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const reconcileStart = rawHtml.indexOf('const RECONCILE_INFLIGHT_MS');
  const reconcileEnd = rawHtml.indexOf('\n// Exposed for tests/diagnostics', reconcileStart);
  assert.ok(reconcileStart >= 0 && reconcileEnd > reconcileStart, '_maybeReconcile anchors must be present');
  const reconcileSrc = rawHtml.slice(reconcileStart, reconcileEnd);
  const probeSrc = extractFunctionSource(
    fs.readFileSync(path.join(__dirname, '..', 'public/js/terminal/runtime-16.js'), 'utf8'),
    '_recordTerminalReconcileProbe', { kind: 'function' },
  ).text;
  const reportSrc = extractFunctionSource(
    fs.readFileSync(path.join(__dirname, '..', 'public/js/terminal/runtime-19.js'), 'utf8'),
    '_reportTerminalRenderDivergence', { kind: 'function' },
  ).text;
  const clearSrc = extractFunctionSource(
    fs.readFileSync(path.join(__dirname, '..', 'public/js/terminal/runtime-19.js'), 'utf8'),
    '_clearTerminalRenderDivergenceEpisodes', { kind: 'function' },
  ).text;

  function loadReconciler() {
    const code = fs.readFileSync(path.join(__dirname, '../public/js/terminal-reconciler.js'), 'utf8');
    const sandbox = { window: {} };
    vm.runInNewContext(code, sandbox);
    return sandbox.window.TerminalReconciler;
  }

  let now = 1_000_000;
  const sent = [];
  const win = { TerminalReconciler: loadReconciler() };
  const factory = new Function(
    'window', 'state', 'Date', 'document', 'send',
    'isSessionVisibleInSplit', '_activeTerminalHasFocus', '_terminalInputDraftHasContent',
    '_terminalRecentUserInputActive', '_isClientCodexSession', '_clientAgentTypeForSession',
    '_claudeViewportHasStrandedRightFragment',
    '_markRenderStable', '_markRenderUnstable', '_reconcileDampingEnabled',
    `${probeSrc}\n${reportSrc}\n${clearSrc}\n${reconcileSrc}`
    + '\n; return { _maybeReconcile, RECONCILE_DIVERGENCE_CONFIRM_MS };',
  );
  const term = {
    cols: 80, rows: 2,
    buffer: { active: { viewportY: 0, length: 2, getLine: (i) => ({ translateToString: () => (term._rows[i] || '') }) } },
    _rows: ['hello', 'world'],
  };
  const s = {
    term, writer: {}, _id: 'sess-1',
    _localSeq: '100:1', _serverSeq: '100:1', _serverFpCols: 80, _serverFpRows: 2,
  };
  const state = { activeTab: 'sess-1', sessions: new Map([['sess-1', s]]) };
  const api = factory(
    win, state, { now: () => now }, { hasFocus: () => false },
    (msg) => { sent.push(msg); return true; }, // send
    () => false,          // isSessionVisibleInSplit
    () => false,          // _activeTerminalHasFocus
    () => false,          // _terminalInputDraftHasContent
    () => false,          // _terminalRecentUserInputActive
    () => true,           // _isClientCodexSession
    () => 'codex',        // _clientAgentTypeForSession
    () => false,          // _claudeViewportHasStrandedRightFragment
    () => {}, () => {},   // _markRenderStable / _markRenderUnstable
    () => false,          // _reconcileDampingEnabled
  );
  const fpOf = () => win.TerminalReconciler.clientFingerprint(term);
  const CONFIRM = api.RECONCILE_DIVERGENCE_CONFIRM_MS;
  const triggers = ['heartbeat', 'settle-recheck', 'dims-reassert-recheck', 'input-settle'];

  // Force divergence and confirm it once, then hammer every tick for 60s of fake time with
  // the trigger rotating through the real caller set.
  s._serverFp = 'deadbeef:diverged';
  api._maybeReconcile(s, 'sess-1', triggers[0]); // first sight: arms
  now += CONFIRM + 100;
  let tickIndex = 0;
  for (; now <= 1_000_000 + 60000; now += 1000, tickIndex += 1) {
    api._maybeReconcile(s, 'sess-1', triggers[tickIndex % triggers.length]);
  }

  const forbidden = sent.filter((m) => m && (
    m.type === 'reflow' || m.type === 'reconcile' || m.type === 'keyframe-req'
    || m.type === 'view' || m.type === 'resize'
  ));
  assert.deepStrictEqual(forbidden, [], 'no reflow/reconcile/keyframe-req/resize send in 60s of forced divergence');
  const rows = sent.filter((m) => m.type === 'client-diag' && m.event === 'terminal-render-divergence');
  assert.strictEqual(rows.length, 1, 'exactly one divergence row for the whole 60s episode');
  assert.strictEqual(rows[0].details.site, '_maybeReconcile.codex');

  // Converge, then diverge again: a NEW episode opens a second row.
  s._serverFp = fpOf();
  now += 5000;
  api._maybeReconcile(s, 'sess-1', 'heartbeat'); // verdict 'ok' -> clears the episode
  s._serverFp = 'deadbeef:diverged-again';
  api._maybeReconcile(s, 'sess-1', 'heartbeat'); // first sight: arms
  now += CONFIRM + 100;
  api._maybeReconcile(s, 'sess-1', 'heartbeat'); // persisted past the window -> fire

  const rowsAfter = sent.filter((m) => m.type === 'client-diag' && m.event === 'terminal-render-divergence');
  assert.strictEqual(rowsAfter.length, 2, 'a converge-then-diverge cycle opens a second episode/row');
});

test('exposes window.StateSyncClient when loaded as a browser script', () => {
  const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
  const sandbox = { window: {}, module: undefined };
  vm.runInNewContext(require('./helpers/source-slice').readLogicalSource('packages/ctm/public/js/state-sync-client.js'), sandbox);
  assert.strictEqual(typeof sandbox.window.StateSyncClient.applyFrame, 'function');
  assert.strictEqual(typeof sandbox.window.StateSyncClient.stateSyncFrameAction, 'function');
  assert.strictEqual(typeof sandbox.window.StateSyncClient.snapshotWouldDowngradeDisplay, 'function');
});

// _settleAppliedFrame accumulates changedRows.length into session._stateSyncChangedRowsTotal, read by the wheel forwarder's
// injected appliedDelta() to measure whether a forwarded batch caused a repaint.
test('_settleAppliedFrame: _stateSyncChangedRowsTotal accumulates changedRows.length across applied frames', () => {
  const term = { cols: 10, rows: 5, write: (d, done) => done() };
  const s = {};
  applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'A', rows: 5, cols: 10, changedRows: [1, 2, 3] }, {});
  assert.strictEqual(s._stateSyncChangedRowsTotal, 3);
  applyFrame(s, term, { seq: 2, baseSeq: 1, baseGridRevision: 0, ansiPatch: 'B', rows: 5, cols: 10, changedRows: [1, 2] }, {});
  assert.strictEqual(s._stateSyncChangedRowsTotal, 5, 'accumulates across two applied frames');
});

test('_settleAppliedFrame: a frame with no changedRows array adds 0 (never throws)', () => {
  const term = { cols: 10, rows: 5, write: (d, done) => done() };
  const s = {};
  applyFrame(s, term, { seq: 1, baseSeq: 0, ansiPatch: 'A', rows: 5, cols: 10 }, {});
  assert.strictEqual(s._stateSyncChangedRowsTotal, 0);
});

// ---- painted-row field on a content frame ----
// The field is optional and NEVER a reason to reject a frame: a malformed one becomes null, is reported once through
// deps.onPaintedInvalid, and the frame still applies and acknowledges.
function paintedContentFrame(extra = {}) {
  return {
    type: 'frame-v2', kind: 'keyframe', seq: 1, baseSeq: 0, gridRevision: 1, baseGridRevision: 0,
    surface: { id: 'live', cols: 10, rows: 5, top: 1, epoch: 1 },
    changedRows: [1, 2, 3, 4, 5], rowDigests: { algorithm: 'sha256-cell-v1', values: Array(5).fill('0'.repeat(64)) },
    ansiPatch: 'P', cursor: { row: 1, col: 1, visible: true }, ...extra,
  };
}

function applyPainted(frame, deps = {}) {
  const seen = { acks: [], painted: [], invalid: [], errors: [] };
  const term = { cols: 10, rows: 5, write: (d, done) => done() };
  const action = applyFrame({}, term, frame, {
    sendAck: (n) => seen.acks.push(n),
    onPainted: (painted, f) => seen.painted.push([painted, f]),
    onPaintedInvalid: (f) => seen.invalid.push(f.seq),
    reportError: (scope, error) => seen.errors.push([scope, String(error && error.message)]),
    ...deps,
  });
  return { action, ...seen };
}

test('a malformed painted field in each of 6 ways still applies and acks; onPaintedInvalid fires; onPainted gets null', () => {
  const good = { epoch: 1, top: 12, pinned: 1, floor: 2, revision: 0, breaks: [], from: 10, rows: ['a', 'b'] };
  const malformed = {
    'epoch 0': { ...good, epoch: 0 },
    'a non-integer': { ...good, top: 12.5 },
    'floor > top': { ...good, floor: 13 },
    'rows.length mismatch': { ...good, rows: ['a'] },
    'from < floor': { ...good, from: 1, rows: Array(11).fill('x') },
    'pinned >= surface.rows': { ...good, pinned: 5 },
  };
  assert.strictEqual(Object.keys(malformed).length, 6);
  for (const [name, painted] of Object.entries(malformed)) {
    const r = applyPainted(paintedContentFrame({ painted }));
    assert.strictEqual(r.action, 'apply', `${name}: the frame still applies`);
    assert.deepStrictEqual(r.acks, [1], `${name}: and acknowledges`);
    assert.deepStrictEqual(r.invalid, [1], `${name}: onPaintedInvalid is called once`);
    assert.strictEqual(r.painted.length, 1);
    assert.strictEqual(r.painted[0][0], null, `${name}: onPainted receives null`);
  }
  for (const painted of ['text', 7, [], { epoch: 1 }, { ...good, rows: 'ab' }, { ...good, rows: ['a', 2] }, { ...good, from: undefined }]) {
    const r = applyPainted(paintedContentFrame({ painted }));
    assert.deepStrictEqual([r.action, r.acks, r.invalid, r.painted[0][0]], ['apply', [1], [1], null], JSON.stringify(painted));
  }
});

test('a valid painted field reaches onPainted after the write completes, frozen; state-only and with-rows both validate', () => {
  const order = [];
  let finishWrite;
  const term = { cols: 10, rows: 5, write: (d, done) => { finishWrite = done; } };
  const painted = { epoch: 3, top: 12, pinned: 1, floor: 2, revision: 2, breaks: [{ at: 11, reason: 'cols' }], below: 37, from: 10, rows: ['\x1b[1ma', 'b'] };
  const got = [];
  applyFrame({}, term, paintedContentFrame({ painted }), {
    sendAck: () => order.push('ack'),
    onPainted: (p, f) => { order.push('painted'); got.push([p, f]); },
    onPaintedInvalid: () => order.push('invalid'),
  });
  assert.deepStrictEqual(order, ['ack'], 'not before the write completes');
  finishWrite();
  assert.deepStrictEqual(order, ['ack', 'painted']);
  assert.deepStrictEqual(got[0][0], painted);
  assert.ok(Object.isFrozen(got[0][0]) && Object.isFrozen(got[0][0].rows));
  assert.strictEqual(got[0][1].painted, got[0][0], 'the returned frame carries the same normalised field');
  const stateOnly = applyPainted(paintedContentFrame({ painted: { epoch: 1, top: -4, pinned: 0, floor: -9, revision: 0 } }));
  assert.deepStrictEqual(stateOnly.painted[0][0], { epoch: 1, top: -4, pinned: 0, floor: -9, revision: 0, breaks: [], below: 0 }, 'negative indexes are valid; missing breaks become an empty list; an absent `below` is 0');
  assert.deepStrictEqual(stateOnly.invalid, []);
});

test('a malformed painted field is reported once per SESSION: a second malformed frame on the same session object calls onPainted(null) but not onPaintedInvalid', () => {
  const session = {};
  const term = { cols: 10, rows: 5, write: (d, done) => done() };
  const seen = { invalid: [], painted: [] };
  const deps = { sendAck: () => {}, onPainted: (p) => seen.painted.push(p), onPaintedInvalid: (f) => seen.invalid.push(f.seq) };
  applyFrame(session, term, paintedContentFrame({ painted: { epoch: 1, top: 12, pinned: 1, floor: 13, revision: 0 } }), deps);
  applyFrame(session, term, paintedContentFrame({ seq: 2, gridRevision: 2, kind: 'delta', baseSeq: 1, baseGridRevision: 1, changedRows: [1], rowDigests: { algorithm: 'sha256-cell-v1', values: ['0'.repeat(64)] }, painted: { epoch: 1, top: 12, pinned: 9, floor: 2, revision: 0 } }), deps);
  assert.deepStrictEqual(seen.invalid, [1], 'reported once for the session');
  assert.deepStrictEqual(seen.painted, [null, null], 'onPainted still receives null for both');
  const other = applyPainted(paintedContentFrame({ painted: { epoch: 1, top: 12, pinned: 1, floor: 13, revision: 0 } }));
  assert.deepStrictEqual(other.invalid, [1], 'another session object is reported on its own');
});

test('a frame without a painted key calls onPainted(null, frame) and never onPaintedInvalid; painted: null is the same', () => {
  for (const extra of [{}, { painted: null }]) {
    const r = applyPainted(paintedContentFrame(extra));
    assert.strictEqual(r.painted.length, 1);
    assert.strictEqual(r.painted[0][0], null);
    assert.strictEqual(r.painted[0][1].seq, 1);
    assert.deepStrictEqual(r.invalid, []);
    assert.deepStrictEqual(r.acks, [1]);
  }
  const validated = StateSyncClient.validateFrameEnvelope(paintedContentFrame());
  assert.strictEqual(validated.painted, null);
  assert.ok(!('paintedInvalid' in validated));
});

test('a throwing onPainted (or onPaintedInvalid) is reported and the frame still completes', () => {
  const r = applyPainted(paintedContentFrame({ painted: { epoch: 1, top: 1, pinned: 0, floor: 0, revision: 0 } }), {
    onPainted: () => { throw new Error('reader broke'); },
  });
  assert.strictEqual(r.action, 'apply');
  assert.deepStrictEqual(r.acks, [1]);
  assert.deepStrictEqual(r.errors, [['state-sync-painted', 'reader broke']]);
  const invalid = applyPainted(paintedContentFrame({ painted: { epoch: -1 } }), {
    onPaintedInvalid: () => { throw new Error('diag broke'); },
  });
  assert.deepStrictEqual(invalid.acks, [1]);
  assert.deepStrictEqual(invalid.errors, [['state-sync-painted', 'diag broke']]);
  assert.strictEqual(invalid.painted[0][0], null, 'onPainted still runs after a throwing onPaintedInvalid');
});

'use strict';
// A snapshot restore REPLACES the buffer, so the buffer it leaves behind is not the base any
// accepted state-sync frame was computed from. Two rules, both exercised here against the REAL
// source text (no re-implementation):
//
//   Rule 1: the destructive branch of _restoreSnapshotDataImpl (runtime-19.js) calls
//     StateSyncClient.resetFrameApplyState(s, 'snapshot-restore') before it queues the replay --
//     the L0 rehydrate rule (public/index.html:16815-16819). Skip paths leave the buffer
//     untouched and must NOT reset.
//   Rule 2: a frame that reaches _dispatchStateSyncFrame (public/index.html) while
//     s._snapshotRestoreInProgress is true is held (runtime-17.js
//     _holdStateSyncFrameForRestore) and released in arrival order by
//     _finishTerminalSnapshotRestore. Before rule 2 such a frame was written straight into xterm
//     and could land between the chunks of the replay.
//
// The extraction convention is the repo's own: bin/dashboard-client-source.js composes the logical
// (pre-split) client source -- public/index.html plus the pub/js/terminal/runtime-*.js sections --
// and each named function is evaluated with `new Function` against a context of fakes, so the
// assertions run the shipped code, never a copy of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { readDashboardClientSource, functionSpans } = require('../bin/dashboard-client-source');
const StateSyncClient = require('../public/js/state-sync-client');

const root = path.join(__dirname, '..');
// The hold ceiling is a module-level const beside the helpers, outside the sliced function text --
// read it from the shipped module rather than restating it, so a change to it cannot pass silently.
const RUNTIME_17 = path.join(root, 'public', 'js', 'terminal', 'runtime-17.js');
const HOLD_MAX_MATCH = /^const STATE_SYNC_RESTORE_HOLD_MAX = (\d+);$/m.exec(fs.readFileSync(RUNTIME_17, 'utf8'));
assert.ok(HOLD_MAX_MATCH, 'STATE_SYNC_RESTORE_HOLD_MAX must be declared in runtime-17.js');
const STATE_SYNC_RESTORE_HOLD_MAX = Number(HOLD_MAX_MATCH[1]);
const SOURCE = readDashboardClientSource(root);
const SPANS = functionSpans(SOURCE);

function spanText(name) {
  const span = SPANS.find((entry) => entry.name === name);
  assert.ok(span, `${name} must exist in the composed dashboard client source`);
  return span.text;
}

// eslint-disable-next-line no-new-func
function loadFn(name, context) {
  return new Function('context', `with (context) { return (${spanText(name)}); }`)(context);
}

const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';
const FULL_RESET = '\x1b[!p\x1b[3J';
const SNAPSHOT_BODY = 'SNAPSHOT-BODY';
const FRAME_BYTES = '<FRAME-BYTES>';

// --------------------------------------------------------------------------------------------
// Harness: the real restore impl, the real dispatch gate and the real restore-hold helpers, all
// sharing one fake terminal (term.write order is the whole point of the write-order test).
// --------------------------------------------------------------------------------------------
function makeHarness(over = {}) {
  const writes = [];        // term.write calls, in order
  const diags = [];         // global send() messages
  const resets = [];        // resetFrameApplyState(session, reason) calls
  const handled = [];       // StateSyncClient.handleFrame frames, in order
  // The shipped hold state: a module-level WeakMap in runtime-17.js, keyed by the session. The test
  // supplies the map (the helpers resolve it from the context) and reads it as the helpers do -- the
  // hold is deliberately NOT a session field (client-session-field surface is registry-owned).
  const holds = new WeakMap();
  const term = {
    cols: 80,
    rows: 24,
    buffer: { active: { type: 'normal', baseY: 0, cursorY: 0 } },
    write(data) { writes.push(String(data)); },
  };
  const s = {
    _id: 'sess-restore',
    term,
    writer: { queue: '', _snapshotGen: 0 },
    ...(over.session || {}),
  };
  const context = {
    Math, Number, String, Object, Array, Map, Set, Boolean, JSON, Date, Error, Promise, console,
    clearTimeout,
    window: {
      CTM_APPLY_SPAN: false,
      TerminalReconciler: over.terminalReconciler || null,
      StateSyncClient: {
        // The tuple owner itself: the real client, so the destructive-restore null-tuple claim
        // is the shipped one.
        resetFrameApplyState(session, reason) {
          resets.push({ session, reason });
          return StateSyncClient.resetFrameApplyState(session, reason);
        },
        handleFrame(session, t, frame) {
          handled.push(frame);
          if (frame && frame.bytes) t.write(String(frame.bytes));
        },
      },
    },
    send(message) { diags.push(message); return true; },
    TERMINAL_SYNC_FRAME_START: SYNC_START,
    TERMINAL_SYNC_FRAME_END: SYNC_END,
    TERMINAL_FULL_RESET_WITH_SCROLLBACK: FULL_RESET,
    _ctmLocalEchoClear() {},
    _restoreTransformChainCached(session, data) { return data; },
    _resumeClientSessionId() { return ''; },
    _scheduleActivationPaintReport() {},
    _terminalRenderCheckFullyRendered() {},
    _restoreIdentityFastpathEnabled() { return over.identityFastpath === true; },
    _terminalRestoreForceRequested() { return false; },
    _terminalBufferHasMeaningfulContent() { return true; },
    _terminalRestoreFidelity() { return 2; },
    _switchIdentityFastpathFreshnessOk() { return true; },
    _restorePayloadIdentity() { return 'identity-1'; },
    _restorePayloadIdentityMatches() { return true; },
    _terminalBufferRestoreSignature() { return 'visible-sig'; },
    _terminalBufferPlainSignature() { return 'plain-sig'; },
    _terminalRestoreDataSignature() { return 'restore-sig'; },
    _terminalRestorePlainSignature() { return 'restore-plain-sig'; },
    _maybeSkipDuplicateTerminalRestore() { return null; },
    _recordTerminalRestoreApplied() {},
    _reconcileDampingEnabled() { return false; },
    _restoreCapturedTerminalViewport() {},
    _forceTerminalPaint() {},
    _schedulePromptAnchorRebuild() {},
    _renderResumeChip() {},
    _runTerminalMutation(session, kind, fn) { return fn(); },
    _adoptTerminalGrid() { return false; },
    _flowNoteReceived() {},
    _beginPromptAnchorRestore() { return 'anchor-token'; },
    _settlePromptAnchorRestore() {},
    _seedPushOutSequence() { return ''; },
    _clearTerminalSnapshotPendingState() {},
    _drainPendingTerminalLifecycleWrites() {},
    _maybeMarkTerminalViewReady() {},
    _terminalChunkSizeForWrite() { return over.chunkSize === undefined ? Infinity : over.chunkSize; },
    STATE_SYNC_RESTORE_HOLD_MAX,
    _stateSyncRestoreHolds: holds,
    _terminalWriteTracked(session, data, source, done) {
      term.write(String(data));
      if (done) done('complete');
      return true;
    },
  };
  // A real chunked restore: one term.write per chunk, the frame delivered from the caller between
  // them (the production interleaving -- chunkedWrite yields between chunks).
  context.chunkedWrite = (session, data, done) => {
    const text = String(data);
    const mid = Math.max(1, Math.floor(text.length / 2));
    term.write(text.slice(0, mid));
    if (typeof over.betweenChunks === 'function') over.betweenChunks(session, term);
    term.write(text.slice(mid));
    if (done) done('complete');
    return true;
  };
  // _transformStateSyncFramePatch is a fake: the gate's job is the HOLD, not the patch shape.
  context._transformStateSyncFramePatch = (session, msg) => ({ ...msg, bytes: FRAME_BYTES });
  context._stateSyncFrameDeps = () => ({});
  context._sendStateSyncFrameReceipt = () => {};

  // Circular on purpose: the helpers resolve their free identifiers from `context` at CALL time.
  context._dispatchStateSyncFrame = loadFn('_dispatchStateSyncFrame', context);
  context._stateSyncRestoreHold = loadFn('_stateSyncRestoreHold', context);
  context._holdStateSyncFrameForRestore = loadFn('_holdStateSyncFrameForRestore', context);
  context._releaseStateSyncFramesHeldForRestore = loadFn('_releaseStateSyncFramesHeldForRestore', context);
  context._dropStateSyncFramesHeldForRestore = loadFn('_dropStateSyncFramesHeldForRestore', context);
  // Rule 1 lives in this top-level helper (directly above _restoreSnapshotDataImpl in the file), so
  // the destructive path under test is the real one only if the helper is evaluated beside it.
  context._beginDestructiveSnapshotReplay = loadFn('_beginDestructiveSnapshotReplay', context);

  return {
    s, term, writes, diags, resets, handled, holds, context,
    restore: loadFn('_restoreSnapshotDataImpl', context),
    dispatch: context._dispatchStateSyncFrame,
    hold: context._holdStateSyncFrameForRestore,
    release: context._releaseStateSyncFramesHeldForRestore,
    drop: context._dropStateSyncFramesHeldForRestore,
    heldSeqs: () => (holds.get(s) ? holds.get(s).frames.map((msg) => msg.seq) : null),
    begin: loadFn('_beginTerminalSnapshotRestore', context),
    finish: loadFn('_finishTerminalSnapshotRestore', context),
  };
}

// The destructive-path replay bytes the impl must emit, in this order, with nothing in between.
const REPLAY = SYNC_START + FULL_RESET + SNAPSHOT_BODY + SYNC_END;

// --------------------------------------------------------------------------------------------
// Rule 1 -- a destructive restore is not a frame base.
// --------------------------------------------------------------------------------------------
test('a destructive restore resets the frame tuple with reason snapshot-restore', () => {
  const h = makeHarness();
  h.s._stateSyncBaseline = { seq: 100, gridRevision: 5, surfaceEpoch: 2 };

  h.restore(h.s, SNAPSHOT_BODY, () => {}, { source: 'attach-cache' });

  assert.equal(h.resets.length, 1, 'exactly one tuple reset on the destructive path');
  assert.equal(h.resets[0].session, h.s);
  assert.equal(h.resets[0].reason, 'snapshot-restore');
  assert.equal(h.writes.length, 1, 'the replay is still written');
  assert.equal(h.writes[0], REPLAY);
  // The claim is the SHIPPED tuple owner's: the real client narrowed it to null, so the next
  // delta declaring the old base (seq 100) has no base and must ask for a keyframe.
  assert.equal(h.s._stateSyncBaseline, null);
  assert.equal(
    StateSyncClient.stateSyncFrameAction(null, { seq: 101, baseSeq: 100, baseGridRevision: 5, surface: { epoch: 2 } }),
    'request-keyframe',
  );
});

test('counter-check: the same delta DID apply against the pre-restore tuple', () => {
  const baseline = { seq: 100, gridRevision: 5, surfaceEpoch: 2 };
  assert.equal(
    StateSyncClient.stateSyncFrameAction(baseline, { seq: 101, baseSeq: 100, baseGridRevision: 5, surface: { epoch: 2 } }),
    'apply',
  );
});

test('skip paths (identity fast path, fp match, L0 seq match) never reset the tuple', () => {
  // (i) the identity fast path (a byte-identical replay of what the buffer already shows).
  const identity = makeHarness({ identityFastpath: true });
  identity.s._lastRestoreIdentity = {
    source: 'attach-cache', restoreSig: 'restore-sig', plainSig: 'plain-sig',
    visibleSig: 'visible-sig', termCols: 80, termRows: 24,
  };
  identity.s._stateSyncBaseline = { seq: 100, gridRevision: 5, surfaceEpoch: 2 };
  const identityResult = {};
  identity.restore(identity.s, SNAPSHOT_BODY, (result) => Object.assign(identityResult, result), { source: 'attach-cache' });
  assert.equal(identityResult.skipped, true, 'the identity fast path must actually skip');
  assert.equal(identityResult.identityFastPath, true);
  assert.equal(identity.resets.length, 0);
  assert.equal(identity.writes.length, 0);

  // (ii) the buffer-fingerprint match skip.
  const fp = makeHarness({ terminalReconciler: { clientFingerprint: () => 'fp-1' } });
  fp.s._stateSyncBaseline = { seq: 100, gridRevision: 5, surfaceEpoch: 2 };
  const fpResult = {};
  fp.restore(fp.s, SNAPSHOT_BODY, (result) => Object.assign(fpResult, result), { source: 'attach-cache', fp: 'fp-1' });
  assert.equal(fpResult.skipped, true, 'the fp path must actually skip');
  assert.equal(fpResult.fpMatch, true);
  assert.equal(fp.resets.length, 0);
  assert.equal(fp.writes.length, 0);

  // (iii) the L0 seq-match skip (the cache already supplied this seq).
  const l0 = makeHarness();
  l0.s._l0CacheApplied = true;
  l0.s._stateSyncBaseline = { seq: 100, gridRevision: 5, surfaceEpoch: 2 };
  const l0Result = {};
  l0.restore(l0.s, SNAPSHOT_BODY, (result) => Object.assign(l0Result, result), { source: 'attach-cache', seq: 100 });
  assert.equal(l0Result.skipped, true, 'the L0 seq-match path must actually skip');
  assert.equal(l0Result.l0SeqMatch, true);
  assert.equal(l0.resets.length, 0);
  assert.equal(l0.writes.length, 0);

  // Each skipped session keeps the tuple it had: nothing was replaced, so nothing was invalidated.
  for (const h of [identity, fp, l0]) {
    assert.deepEqual(h.s._stateSyncBaseline, { seq: 100, gridRevision: 5, surfaceEpoch: 2 });
  }
});

// --------------------------------------------------------------------------------------------
// Rule 2 -- hold frames while a restore write is in progress.
// --------------------------------------------------------------------------------------------
test('frames during a restore are held, then dispatched in arrival order on finish', () => {
  const h = makeHarness();
  h.begin(h.s, 'attach-cache');
  assert.equal(h.s._snapshotRestoreInProgress, true);

  h.dispatch(h.s, { id: 'sess-restore', seq: 11, baseSeq: 100 });
  h.dispatch(h.s, { id: 'sess-restore', seq: 12, baseSeq: 100 });
  assert.deepEqual(h.handled, [], 'nothing reaches StateSyncClient.handleFrame while the restore runs');
  assert.deepEqual(h.heldSeqs(), [11, 12], 'both frames are held, in arrival order');

  h.finish(h.s);
  assert.equal(h.s._snapshotRestoreInProgress, false);
  assert.deepEqual(h.handled.map((frame) => frame.seq), [11, 12], 'released in arrival order');
  assert.equal(h.heldSeqs(), null, 'the hold entry is gone after release (WeakMap entry deleted)');
});

test('drop: a held frame is discarded, never dispatched, when the hold is dropped', () => {
  // The bootstrap-recovery path (public/index.html _settleTerminalBootstrapRecovery) supersedes an
  // abandoned restore: it DROPS the hold. The later _finishTerminalSnapshotRestore must then
  // dispatch nothing -- a released frame here would be a frame the bootstrap base already replaced.
  const h = makeHarness();
  h.begin(h.s, 'attach-cache');
  h.dispatch(h.s, { id: 'sess-restore', seq: 21, baseSeq: 100 });
  h.dispatch(h.s, { id: 'sess-restore', seq: 22, baseSeq: 100 });
  assert.deepEqual(h.heldSeqs(), [21, 22], 'held while the restore runs');
  assert.deepEqual(h.handled, []);

  h.drop(h.s);
  assert.equal(h.heldSeqs(), null, 'the drop deletes the hold entry');

  h.finish(h.s);
  assert.deepEqual(h.handled, [], 'a dropped frame is never dispatched, not even on finish');
  assert.equal(h.heldSeqs(), null, 'and nothing is re-created by the release');
});

test('300 held deltas + a keyframe dispatch only the keyframe, with one overflow diag', () => {
  const delta = (seq) => ({ id: 'sess-restore', seq: 1000 + seq, baseSeq: 500 });
  const keyframe = { id: 'sess-restore', seq: 9000, baseSeq: 0 };

  // (a) the keyframe arrives AFTER the drop (the realistic order: deltas stream, the resync lands).
  const late = makeHarness();
  late.begin(late.s, 'attach-cache');
  for (let seq = 1; seq <= 300; seq += 1) late.dispatch(late.s, delta(seq));
  late.dispatch(late.s, keyframe);
  late.finish(late.s);
  assert.deepEqual(late.handled.map((frame) => frame.seq), [9000], 'only the keyframe survives');
  const lateDiags = late.diags.filter((message) => message.event === 'state-sync-frames-held-overflow');
  assert.equal(lateDiags.length, 1, 'exactly one overflow diagnostic');
  assert.equal(lateDiags[0].id, 'sess-restore');
  assert.equal(lateDiags[0].details.keptKeyframe, false, 'no keyframe was held yet at the drop');
  assert.ok(lateDiags[0].details.dropped > 0, 'the diag reports how many frames were dropped');

  // (b) the keyframe was already in the list when the ceiling was crossed: it is what survives.
  const early = makeHarness();
  early.begin(early.s, 'attach-cache');
  early.dispatch(early.s, { ...keyframe, seq: 4000 });
  for (let seq = 1; seq <= 300; seq += 1) early.dispatch(early.s, delta(seq));
  early.finish(early.s);
  assert.deepEqual(early.handled.map((frame) => frame.seq), [4000], 'the held keyframe survives the drop');
  const earlyDiags = early.diags.filter((message) => message.event === 'state-sync-frames-held-overflow');
  assert.equal(earlyDiags.length, 1, 'exactly one overflow diagnostic');
  assert.equal(earlyDiags[0].details.keptKeyframe, true);
  assert.ok(earlyDiags[0].details.dropped > 0);
});

// --------------------------------------------------------------------------------------------
// Write order -- the replay is contiguous at the terminal, the held frame comes after it.
// --------------------------------------------------------------------------------------------
test('a frame arriving between restore chunks is written only after the whole replay', () => {
  // One byte per chunk forces the chunked write; the frame is delivered from inside it.
  let h = null;
  h = makeHarness({
    chunkSize: 1,
    betweenChunks: (session) => h.dispatch(session, { id: 'sess-restore', seq: 500, baseSeq: 100 }),
  });
  h.begin(h.s, 'attach-cache');

  h.restore(h.s, SNAPSHOT_BODY, () => {}, { source: 'attach-cache' });

  // The replay reaches the terminal as one uninterrupted byte run: no foreign frame inside it.
  assert.equal(h.writes.join(''), REPLAY, 'the restore chunks are contiguous at term.write');
  assert.ok(!h.writes.includes(FRAME_BYTES), 'the frame is held, not written into the replay');

  h.finish(h.s);

  assert.equal(h.writes.length, 3, 'two replay chunks, then the frame');
  assert.equal(h.writes[0] + h.writes[1], REPLAY);
  assert.equal(h.writes[2], FRAME_BYTES, 'the held frame lands after the restore settled');
  assert.deepEqual(h.handled.map((frame) => frame.seq), [500]);
});

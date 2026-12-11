'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  bindHeadlessTerminalService,
  createStallWarningRegistry,
  getOrCreate,
} = require('../lib/headless-term-service');
const { settleDelay } = require('../lib/state-sync/frame-rate');
const { waitFor } = require('../../../tools/wait-for');
// The worker-side half of "the offered frame did not contain this key's echo" (i) versus
// "worker->main delivery or main-thread queueing" (ii). lib/typing-worker-stages.js owns the
// per-id inputSeq record and the frame-posted stamp; headless-term-service.js only calls them.
const workerStages = require('../lib/typing-worker-stages');

test('stall warning identities clear on recovery, exact detach, and session destroy', () => {
  let now = 100;
  const warnings = createStallWarningRegistry({ now: () => now, ttlMs: 300000, maxEntries: 1024 });
  warnings.note({ sessionId: 's', clientId: 'a', socketGeneration: 1 });
  warnings.note({ sessionId: 's', clientId: 'a', socketGeneration: 2 });
  warnings.note({ sessionId: 'other', clientId: 'b', socketGeneration: 1 });
  assert.equal(warnings.detach({ sessionId: 's', clientId: 'a', socketGeneration: 1 }), true);
  assert.equal(warnings.snapshot().identities, 2);
  warnings.reconcile(new Set([`other\0b\0${1}`]));
  assert.equal(warnings.snapshot().identities, 1);
  warnings.note({ sessionId: 's', clientId: 'a', socketGeneration: 3 });
  assert.equal(warnings.deleteSession('s'), 1);
  assert.equal(warnings.snapshot().identities, 1);
  now += 300001;
  warnings.prune();
  assert.equal(warnings.snapshot().identities, 0);
});

test('stall warning identities remain capped across 1,000 reconnect generations', () => {
  const warnings = createStallWarningRegistry({ now: () => 100, maxEntries: 128 });
  for (let generation = 1; generation <= 1000; generation += 1) {
    warnings.note({ sessionId: 'live', clientId: 'client', socketGeneration: generation });
  }
  const snapshot = warnings.snapshot();
  assert.equal(snapshot.identities, 128);
  assert.equal(snapshot.counters.overflow, 872);
  warnings.reconcile(new Set([warnings.key({
    sessionId: 'live', clientId: 'client', socketGeneration: 100,
  })]));
  assert.equal(warnings.snapshot().identities, 1);
});

test('input-priority hold parser preserves zero as the documented kill switch', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'headless-term-service.js')));
  assert.match(source, /const raw = String\(process\.env\[name\] \?\? ''\)\.trim\(\);/);
  assert.match(source, /const parsed = raw === '' \? fallback : Number\(raw\);/);
  assert.doesNotMatch(
    source,
    /Number\(process\.env\.CTM_STATE_SYNC_INPUT_PRIORITY_HOLD_MS\) \|\| 100/,
    'numeric coercion with || must not turn the explicit zero kill switch back into 100ms',
  );
});

test('input-correlated frames use the normal settled edge under the 32ms hard ceiling', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'headless-term-service.js')));
  assert.match(
    source,
    /CTM_STATE_SYNC_INPUT_SETTLE_MS\) \|\| 4/,
    'serial host/mirror debounce must leave enough budget for browser paint inside the 50ms input SLO',
  );
  assert.match(source, /CTM_STATE_SYNC_INPUT_MAX_WAIT_MS\) \|\| 32/);
});

test('destroy stays complete after duplicate cleanup and late state-sync controls', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({
    postMessage: (message) => replies.push(message),
  });
  const sessionId = `lifecycle-${Date.now()}`;

  try {
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'client-before-destroy', socketGeneration: 1 }],
    });
    await service.handleMessage({ type: 'feed', sessionId, data: 'ready\r\n' });
    await service.handleMessage({ type: 'keyframe-req', sessionId, clientId: 'client-before-destroy' });

    assert.equal(service.getStats().terminals, 1);
    assert.equal(service.getStats().stateSyncSessions, 1);

    await service.handleMessage({ type: 'destroy', sessionId });
    await service.handleMessage({ type: 'destroy', sessionId });

    const frameCountAfterDestroy = replies.filter((message) => message.type === 'frame').length;
    const lateMessages = [
      { type: 'ack', sessionId, seq: 1, clientId: 'late-client' },
      { type: 'keyframe-req', sessionId, clientId: 'late-client' },
      { type: 'restore-applied', sessionId, clientId: 'late-client', clientRestoreSeq: 1 },
      { type: 'frame-undeliverable', sessionId },
      { type: 'set-viewing', sessionId, viewers: [{ clientId: 'late-client', socketGeneration: 1 }] },
      { type: 'resize', sessionId, cols: 79, rows: 24, nudge: 'enter' },
      { type: 'resize', sessionId, cols: 80, rows: 24, nudge: 'exit' },
    ];
    for (const message of lateMessages) await service.handleMessage(message);

    assert.deepEqual(service.getStats(), {
      terminals: 0,
      writeQueues: 0,
      opQueues: 0,
      stateSyncSessions: 0,
      stateSyncFlushTimers: 0,
      stateSyncFloodSessions: 0,
      viewedSessions: 0,
      pendingStateSyncSessions: 0,
      pendingStateSyncClients: 0,
      pendingStateSyncOldestAgeMs: 0,
      pendingStateSyncCounters: {
        remembered: 0,
        consumed: 0,
        expired: 0,
        detached: 0,
        capacityRejected: 0,
        staleGenerationRejected: 0,
      },
      stalledWarningIdentities: 0,
      stalledWarningSessions: 0,
      stalledWarningCounters: {
        removedRecovered: 0,
        removedDetached: 0,
        removedDestroyed: 0,
        expired: 0,
        overflow: 0,
      },
      approvalGateSessions: 0,
      writeStallSessions: 0,
      errors: {
        total: 0,
        unique: 0,
        dropped: 0,
        top: [],
        expectedTotal: 0,
        expected: [],
      },
    });
    assert.equal(
      replies.filter((message) => message.type === 'frame').length,
      frameCountAfterDestroy,
      'late controls must not emit an empty keyframe for a retired terminal',
    );
  } finally {
    service.close();
  }
});

test('client ownership survives attach-before-create ordering', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({
    postMessage: (message) => replies.push(message),
  });
  const sessionId = `attach-before-create-${Date.now()}`;

  try {
    await service.handleMessage({
      type: 'client-attached',
      sessionId,
      clientId: 'focused-client',
      socketGeneration: 4,
    });
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    // Attach alone no longer implies visibility -- a real client always declares view (server.js's handleView
    // posts 'set-viewing' on every gained id); mirror that here.
    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'focused-client', socketGeneration: 4 }],
    });
    await service.handleMessage({ type: 'feed', sessionId, data: '$ ' });

    const frame = await waitFor(() => replies.find(message => message.type === 'frame'), {
      label: 'the first nonblank mirror update emits a baseline frame',
    });
    assert.ok(frame, 'the first nonblank mirror update must emit a baseline');
    assert.equal(frame.targetClientId, 'focused-client');
    assert.equal(frame.targetSocketGeneration, 4);
    assert.equal(frame.baseSeq, 0);
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

test('attach-before-create ownership is bounded by session and client caps', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({ postMessage(message) { replies.push(message); } });
  const prefix = `pending-cap-${Date.now()}`;

  try {
    for (let index = 0; index < 520; index += 1) {
      await service.handleMessage({
        type: 'client-attached',
        sessionId: `${prefix}-${index}`,
        clientId: `client-${index}`,
        socketGeneration: 1,
      });
    }
    assert.equal(service.getStats().pendingStateSyncSessions, 512);
    assert.equal(service.getStats().pendingStateSyncClients, 512);
    assert.equal(
      replies.filter(message => message.type === 'state-sync-client-rejected'
        && message.reason === 'pending-session-capacity').length,
      8,
    );

    const crowdedSession = `${prefix}-8`;
    for (let index = 0; index < 40; index += 1) {
      await service.handleMessage({
        type: 'client-attached',
        sessionId: crowdedSession,
        clientId: `crowded-client-${index}`,
        socketGeneration: 1,
      });
    }
    assert.equal(service.getStats().pendingStateSyncSessions, 512);
    assert.equal(service.getStats().pendingStateSyncClients, 543);
    assert.equal(
      replies.filter(message => message.type === 'state-sync-client-rejected'
        && message.sessionId === crowdedSession
        && message.reason === 'pending-client-capacity').length,
      9,
    );
  } finally {
    service.close();
  }
});

test('the first synchronized frame containing an input echo carries that input sequence', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({
    postMessage: (message) => replies.push(message),
  });
  const sessionId = `first-echo-frame-${Date.now()}`;

  try {
    await service.handleMessage({
      type: 'client-attached',
      sessionId,
      clientId: 'focused-client',
      socketGeneration: 1,
    });
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'focused-client', socketGeneration: 1 }],
    });
    // Gaining the viewer forced its own (blank) keyframe -- not the frame this test is
    // proving carries the input echo. Ack it (one-frame-in-flight would otherwise block
    // the next emit) and drop it from the replies this test inspects.
    const gainKeyframe = replies.find((message) => message.type === 'frame');
    if (gainKeyframe) {
      await service.handleMessage({
        type: 'ack', sessionId, seq: gainKeyframe.seq, clientId: 'focused-client', socketGeneration: 1,
      });
    }
    replies.length = 0;
    await service.handleMessage({ type: 'note-input', sessionId, inputSeq: 17 });
    await service.handleMessage({
      type: 'feed',
      sessionId,
      data: '\x1b[?2026ha\x1b[?2026l',
    });

    const firstFrame = await waitFor(() => replies.find((message) => message.type === 'frame'), {
      label: 'completed synchronized output emits a frame',
    });
    assert.ok(firstFrame, 'completed synchronized output must emit within the input deadline');
    assert.equal(firstFrame.echoedThroughSeq, 17);
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

test('input accepted inside an older synchronized transaction waits for post-close output', async () => {
  const replies = [];
  // Clock seam (lib/headless-term-service.js bindHeadlessTerminalService({ now, setTimer,
  // clearTimer })): the settle/hold flush timers are captured here and fired explicitly, so
  // "no frame claimed seq 23" is asserted after every armed flush has run (a causal barrier),
  // not after an 80 ms sleep that raced the 100 ms input-priority hold.
  const armed = new Set();
  const service = bindHeadlessTerminalService({
    postMessage: message => replies.push(message),
    now: () => 1_000_000,
    setTimer: (fn) => { const timer = { fn }; armed.add(timer); return timer; },
    clearTimer: (timer) => { armed.delete(timer); },
  });
  const fireArmedFlushes = () => {
    for (let fired = 0; armed.size > 0; fired += 1) {
      assert.ok(fired < 20, 'state-sync flush timers must stop re-arming once the sync block is closed');
      const [timer] = armed;
      armed.delete(timer);
      timer.fn();
    }
  };
  const sessionId = `sync-input-fence-${Date.now()}`;

  try {
    await service.handleMessage({
      type: 'client-attached', sessionId, clientId: 'focused-client', socketGeneration: 1,
    });
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'focused-client', socketGeneration: 1 }],
    });
    await service.handleMessage({ type: 'feed', sessionId, data: '\x1b[?2026hold-frame' });
    await service.handleMessage({ type: 'note-input', sessionId, inputSeq: 23 });
    await service.handleMessage({ type: 'feed', sessionId, data: '\x1b[?2026l' });
    fireArmedFlushes();

    assert.equal(
      replies.some(message => message.type === 'frame' && Number(message.echoedThroughSeq || 0) === 23),
      false,
      'an older transaction must not claim the new input'
    );
    // Ack like a real client: every frame shipped so far, including the catch-up frame an ack
    // releases (one frame in flight) -- the old transaction's held emit has already fired
    // above, so that catch-up carries the old transaction and must not claim seq 23 either.
    for (let acked = 0; acked < replies.length; acked += 1) {
      const staleFrame = replies[acked];
      if (staleFrame.type !== 'frame') continue;
      await service.handleMessage({
        type: 'ack', sessionId, seq: staleFrame.seq, clientId: 'focused-client', socketGeneration: 1,
      });
      fireArmedFlushes();
    }
    assert.equal(
      replies.some(message => message.type === 'frame' && Number(message.echoedThroughSeq || 0) === 23),
      false,
      'the catch-up frame of the older transaction must not claim the new input'
    );

    await service.handleMessage({
      type: 'feed', sessionId, data: '\x1b[?2026hpost-input-echo\x1b[?2026l',
    });
    fireArmedFlushes();
    const echoedFrame = replies.find(message => (
      message.type === 'frame' && Number(message.echoedThroughSeq || 0) === 23
    ));
    assert.ok(echoedFrame, 'the first post-close transaction owns the input sequence');
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

test('close clears terminal and state-sync ownership together', async () => {
  const service = bindHeadlessTerminalService({ postMessage() {} });
  const sessionId = `close-${Date.now()}`;
  await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  await service.handleMessage({
    type: 'set-viewing', sessionId, viewers: [{ clientId: 'client-a', socketGeneration: 1 }],
  });
  await service.handleMessage({ type: 'keyframe-req', sessionId, clientId: 'client-a', socketGeneration: 1 });
  assert.equal(service.getStats().stateSyncSessions, 1);

  service.close();

  assert.equal(service.getStats().terminals, 0);
  assert.equal(service.getStats().stateSyncSessions, 0);
  assert.equal(service.getStats().viewedSessions, 0);
});

// There is no
// pending-keyframe registry any more -- a keyframe-req against a session whose mirror does not
// exist yet is simply unknown-session, and nothing is remembered or replayed on 'create'. The
// client's own retry (or its next keyframe-req once the mirror exists) is what recovers it.
test('keyframe requested before mirror creation is unknown-session, and creating the mirror replays nothing', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({
    postMessage(message) {
      replies.push(message);
    },
  });
  const sessionId = `keyframe-before-create-${Date.now()}`;

  try {
    await service.handleMessage({
      type: 'client-attached', sessionId, clientId: 'restoring-client', socketGeneration: 4,
    });
    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'restoring-client', socketGeneration: 4 }],
    });
    await service.handleMessage({
      type: 'keyframe-req',
      sessionId,
      clientId: 'restoring-client',
      socketGeneration: 4,
      requestToken: 'restore-7',
    });

    assert.equal(
      replies.some((message) => message.type === 'frame'),
      false,
      'a missing mirror cannot emit a frame',
    );
    const status = replies.filter((message) => message.type === 'keyframe-request-status');
    assert.equal(status.length, 1);
    assert.equal(status[0].requestToken, 'restore-7');
    assert.equal(status[0].disposition, 'unknown-session');
    assert.equal(status[0].emitted, false);

    await service.handleMessage({
      type: 'create',
      sessionId,
      cols: 80,
      rows: 24,
    });
    // The viewer set recorded by the racing 'set-viewing' above still applies once the mirror
    // exists, so gaining-a-viewer semantics are unaffected -- but 'create' itself replays no
    // pending keyframe request, because none is remembered any more.
    assert.equal(
      replies.some((message) => message.type === 'frame'),
      false,
      'create does not replay the earlier keyframe-req',
    );
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

// The nudge window no longer defers a keyframe-req -- it is served immediately (the
// nudge exit's own dimension-change detection force-keyframes again once the transient resize
// resolves, so serving twice here is harmless).
test('targeted keyframe is served immediately even inside a repaint-nudge suppression window', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({
    postMessage(message) {
      replies.push(message);
    },
  });
  const sessionId = `keyframe-during-nudge-${Date.now()}`;

  try {
    await service.handleMessage({
      type: 'create', sessionId, cols: 80, rows: 24,
    });
    await service.handleMessage({
      type: 'client-attached', sessionId, clientId: 'recovery-owner', socketGeneration: 6,
    });
    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'recovery-owner', socketGeneration: 6 }],
    });
    // Gaining the viewer forced its own (blank) keyframe; drop that from the replies this
    // test inspects -- it is proving the keyframe-req served DURING the nudge, not this one.
    replies.length = 0;
    await service.handleMessage({
      type: 'resize', sessionId, cols: 79, rows: 24, nudge: 'enter',
    });
    await service.handleMessage({
      type: 'keyframe-req',
      sessionId,
      clientId: 'recovery-owner',
      socketGeneration: 6,
      requestToken: 'recovery-9',
    });

    const servedDuringNudge = replies.filter((message) => (
      message.type === 'frame' && message.requestToken === 'recovery-9'
    ));
    assert.equal(servedDuringNudge.length, 1, 'the keyframe-req is served immediately, not deferred');
    assert.equal(servedDuringNudge[0].targetClientId, 'recovery-owner');
    assert.equal(servedDuringNudge[0].targetSocketGeneration, 6);
    const status = replies.filter((message) => message.type === 'keyframe-request-status'
      && message.requestToken === 'recovery-9');
    assert.equal(status.length, 1);
    assert.equal(status[0].disposition, 'emitted');
    assert.equal(status[0].emitted, true);

    await service.handleMessage({
      type: 'resize', sessionId, cols: 80, rows: 24, nudge: 'exit',
    });
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

// The background tier is deleted -- two states now (viewed or not), so there is nothing left to track "separately".
test('a session with zero declared viewers is counted as not-viewed, not a separate background tier', async () => {
  const service = bindHeadlessTerminalService({ postMessage() {} });
  const sessionId = `background-${Date.now()}`;

  try {
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    await service.handleMessage({ type: 'set-viewing', sessionId, viewers: [] });

    assert.equal(service.getStats().viewedSessions, 0);

    await service.handleMessage({
      type: 'set-viewing', sessionId, viewers: [{ clientId: 'client-a', socketGeneration: 1 }],
    });
    assert.equal(service.getStats().viewedSessions, 1);

    await service.handleMessage({ type: 'set-viewing', sessionId, viewers: [] });
    assert.equal(service.getStats().viewedSessions, 0);
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

// --- note-input arming and the input-priority hold
// -------------------------------------------------------------------------------------
// A mouse-only 'note-input' (server.js's mouse branch never posts one today -- this is the
// belt-and-braces guard for a future poster) must leave pendingInputSeq/lastUserInputAt/
// pendingInputBlockedBySyncSeq untouched; a real keystroke note-input still arms all three.
// Proven against the REAL dispatchHeadlessMessage 'note-input' case (getOrCreate is the same
// exported accessor tests/state-sync-grid-extract.test.js already uses to read entry.state),
// no source-slicing needed for this half.
test('a mouse-only note-input leaves pendingInputSeq/lastUserInputAt untouched; a keystroke note-input still arms them', async () => {
  const service = bindHeadlessTerminalService({ postMessage() {} });
  const sessionId = `mouse-only-note-input-state-${Date.now()}`;

  try {
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    const entry = getOrCreate(sessionId);
    assert.equal(entry.state.pendingInputSeq, 0);
    assert.equal(entry.state.lastUserInputAt, 0);

    await service.handleMessage({ type: 'note-input', sessionId, inputSeq: 41, mouseOnly: true });
    assert.equal(entry.state.pendingInputSeq, 0, 'a mouse-only note-input must not arm pendingInputSeq');
    assert.equal(entry.state.lastUserInputAt, 0, 'a mouse-only note-input must not stamp lastUserInputAt');
    assert.equal(entry.state.pendingInputBlockedBySyncSeq, 0);

    await service.handleMessage({ type: 'note-input', sessionId, inputSeq: 42 });
    assert.equal(entry.state.pendingInputSeq, 42, 'a real keystroke note-input must still arm pendingInputSeq');
    assert.ok(entry.state.lastUserInputAt > 0, 'a real keystroke note-input must still stamp lastUserInputAt');
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

// A mouse-only note-input arriving while a DEC-2026 block is open must not arm
// pendingInputSeq/lastUserInputAt even mid-transaction (the guard runs unconditionally,
// before the sync-open check).
test('a mouse-only note-input while a DEC-2026 block is open still leaves pendingInputSeq/lastUserInputAt untouched', async () => {
  const service = bindHeadlessTerminalService({ postMessage() {} });
  const sessionId = `mouse-only-note-input-sync-open-${Date.now()}`;

  try {
    await service.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    const entry = getOrCreate(sessionId);
    await service.handleMessage({ type: 'feed', sessionId, data: '\x1b[?2026hpartial' });
    await service.handleMessage({ type: 'note-input', sessionId, inputSeq: 7, mouseOnly: true });
    assert.equal(entry.state.pendingInputSeq, 0);
    assert.equal(entry.state.lastUserInputAt, 0);
    await service.handleMessage({ type: 'feed', sessionId, data: '\x1b[?2026l' });
  } finally {
    await service.handleMessage({ type: 'destroy', sessionId });
    service.close();
  }
});

// The scheduling half: _stateSyncOnMirrorWrite's own inputPriorityRemainingMs computation
// (headless-term-service.js, inside _stateSyncOnMirrorWrite, immediately above where `delay` is
// built from the REAL settleDelay) is what turns an armed lastUserInputAt into a forced wait up
// to the 100ms hold. Driving this end-to-end through dispatchHeadlessMessage with wall-clock
// timers is not a reliable ~40-line addition: interactiveEcho flips true the moment
// echoedThroughInputSeq catches up to pendingInputSeq (set by the SAME feed's onApplied, before
// _stateSyncOnMirrorWrite runs), which switches a keystroke's own echoing write onto the FAST
// interactive path -- so a naive single-feed test would show a keystroke settling just as fast
// as a mouse report and prove nothing. Sliced verbatim (equality-pinned so a future edit to the
// formula fails loudly) and exercised with the REAL settleDelay import against both an unarmed
// (mouse) and armed (keystroke) lastUserInputAt -- this is the "direct settleDelay-level
// assertion" in place of a flaky wall-clock proof. REPORTED as a gap below.
test('unarmed lastUserInputAt contributes no priority hold; an armed one forces ~100ms', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'headless-term-service.js')));
  const formula = 'STATE_SYNC_INPUT_PRIORITY_HOLD_MS > 0 && !interactiveEcho\n    ? Math.max(0, STATE_SYNC_INPUT_PRIORITY_HOLD_MS - (now - Number(entry?.state?.lastUserInputAt || 0)))\n    : 0;';
  assert.ok(
    source.includes(formula),
    'inputPriorityRemainingMs formula in _stateSyncOnMirrorWrite must match verbatim (a drift here invalidates this test)',
  );
  const STATE_SYNC_INPUT_PRIORITY_HOLD_MS = 100; // default (CTM_STATE_SYNC_INPUT_PRIORITY_HOLD_MS unset)
  const STATE_SYNC_SETTLE_MS = 8; // default (CTM_STATE_SYNC_SETTLE_MS unset)
  const now = 1_000_000;

  function inputPriorityRemainingMs(interactiveEcho, lastUserInputAt) {
    return STATE_SYNC_INPUT_PRIORITY_HOLD_MS > 0 && !interactiveEcho
      ? Math.max(0, STATE_SYNC_INPUT_PRIORITY_HOLD_MS - (now - Number(lastUserInputAt || 0)))
      : 0;
  }

  // Mouse: the mouse branch never stamps lastUserInputAt (stays 0/undefined) -- the hold contributes 0,
  // so the REAL settleDelay (no interactive fast-path either, since interactiveEcho is also
  // false) settles at its own default, never at 100ms.
  const mouseRemaining = inputPriorityRemainingMs(false, 0);
  assert.equal(mouseRemaining, 0, 'an unarmed lastUserInputAt must contribute no priority hold');
  const mouseDelay = Math.max(
    settleDelay({ firstPendingAt: now }, now, { settleMs: STATE_SYNC_SETTLE_MS }),
    mouseRemaining,
  );
  assert.ok(mouseDelay <= STATE_SYNC_SETTLE_MS, `a mouse-only write must settle at <= ${STATE_SYNC_SETTLE_MS}ms, got ${mouseDelay}`);

  // Keystroke: lastUserInputAt stamped at `now` -- the hold demands the full 100ms.
  const keyRemaining = inputPriorityRemainingMs(false, now);
  assert.equal(keyRemaining, 100, 'an armed lastUserInputAt (stamped this instant) must demand the full priority hold');
  const keyDelay = Math.max(
    settleDelay({ firstPendingAt: now }, now, { settleMs: STATE_SYNC_SETTLE_MS }),
    keyRemaining,
  );
  assert.equal(keyDelay, 100, 'the hold must not be weakened for a real keystroke (mouse only is exempt)');
});

// --- echo-prediction instrumentation (frame-posted) -----------
// Instrumentation only: the worker records each pending interaction's own inputSeq and, right
// after a frame actually SHIPS, stamps `frame-posted` for exactly the ids that frame's
// echoedThroughSeq already covers -- so `emit-offered -> frame-posted` separates "the offered
// frame did not contain this key's echo" from "worker->main delivery / main-thread queueing".
// No scheduling, timer, hold, settle or emitter constant changes with it.

test('armEchoPrediction records each pending id own inputSeq, earliest wins, undefined normalizes to 0', () => {
  const entry = { state: {} };
  workerStages.armEchoPrediction(entry, { interactionIds: ['A'], inputSeq: 5 });
  workerStages.armEchoPrediction(entry, { interactionIds: ['B'], inputSeq: 7 });
  assert.deepEqual(entry.state.pendingTypingInteractionIds, ['A', 'B']);
  assert.equal(entry.state.pendingTypingInputSeqById.get('A'), 5);
  assert.equal(entry.state.pendingTypingInputSeqById.get('B'), 7);
  // "keep the earliest seq if an id is seen twice".
  workerStages.armEchoPrediction(entry, { interactionIds: ['A'], inputSeq: 9 });
  assert.equal(entry.state.pendingTypingInputSeqById.get('A'), 5, 'the earliest seq wins');
  // Math.max(0, Number(msg.inputSeq) || 0) -- an absent seq is 0, never NaN/undefined.
  workerStages.armEchoPrediction(entry, { interactionIds: ['C'] });
  assert.equal(entry.state.pendingTypingInputSeqById.get('C'), 0);
  workerStages.armEchoPrediction(entry, { interactionIds: ['D'], inputSeq: 'not-a-number' });
  assert.equal(entry.state.pendingTypingInputSeqById.get('D'), 0);
});

test('the seq map is bounded like the pending-id list and drops ids that are no longer pending', () => {
  const entry = { state: {} };
  for (let index = 0; index < 30; index += 1) {
    workerStages.armEchoPrediction(entry, { interactionIds: [`k${index}`], inputSeq: index + 1 });
  }
  assert.equal(entry.state.pendingTypingInteractionIds.length, workerStages.PENDING_IDS_LIMIT);
  assert.equal(entry.state.pendingTypingInputSeqById.size, workerStages.PENDING_IDS_LIMIT);
  for (const id of entry.state.pendingTypingInputSeqById.keys()) {
    assert.ok(entry.state.pendingTypingInteractionIds.includes(id), `${id} must still be pending`);
  }
  assert.equal(entry.state.pendingTypingInputSeqById.get('k29'), 30, 'the newest key keeps its own seq');
  assert.equal(entry.state.pendingTypingInputSeqById.has('k0'), false, 'the oldest 6 keys were evicted');
});

test('one frame-posted for the covered ids only, and the un-echoed ids are returned', () => {
  const entry = { state: {} };
  const posted = [];
  const post = (message) => posted.push(message);
  workerStages.armEchoPrediction(entry, { interactionIds: ['A'], inputSeq: 5 });
  workerStages.armEchoPrediction(entry, { interactionIds: ['B'], inputSeq: 7 });

  const remaining = workerStages.noteFramePostedForEchoed(post, 'offered-session', entry, 5);
  assert.deepEqual(remaining, ['B'], 'only the ids the shipped frame does not cover stay pending');
  const framePosted = posted.filter((message) => message.stage === 'frame-posted');
  assert.equal(framePosted.length, 1, 'exactly one frame-posted message for this frame');
  assert.equal(framePosted[0].type, 'typing-stage');
  assert.equal(framePosted[0].sessionId, 'offered-session');
  assert.equal(framePosted[0].offeredEchoSeq, 5);
  assert.deepEqual(framePosted[0].interactionIds, ['A']);
  assert.ok(Number.isFinite(framePosted[0].at), 'stamped on the wall clock');
  // The echoed id leaves the seq map; the un-echoed one keeps its own seq for the next frame.
  assert.equal(entry.state.pendingTypingInputSeqById.has('A'), false);
  assert.equal(entry.state.pendingTypingInputSeqById.get('B'), 7);
});

test('an id with no recorded seq is treated as echoed (today\'s clearing behaviour)', () => {
  const posted = [];
  const post = (message) => posted.push(message);
  // Never seen by armEchoPrediction at all: no entry in the seq map.
  const unrecorded = { state: { pendingTypingInteractionIds: ['no-seq'] } };
  assert.deepEqual(workerStages.noteFramePostedForEchoed(post, 's', unrecorded, 0), []);
  assert.deepEqual(posted.map((message) => message.interactionIds), [['no-seq']]);
  // Tracked, but its own seq is 0 (a note-input with no inputSeq): also echoed.
  const zero = { state: {} };
  workerStages.armEchoPrediction(zero, { interactionIds: ['zero-seq'] });
  assert.equal(zero.state.pendingTypingInputSeqById.get('zero-seq'), 0);
  assert.deepEqual(workerStages.noteFramePostedForEchoed(post, 's', zero, 0), []);
  // Nothing pending => nothing posted, no throw.
  assert.deepEqual(workerStages.noteFramePostedForEchoed(post, 's', { state: {} }, 12), []);
  assert.equal(posted.length, 2);
});

test('frame-posted is posted only inside emitSettled\'s sent branch', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'headless-term-service.js')));
  assert.match(
    source,
    /if \(sent && currentEntry\?\.state\) \{[\s\S]{0,600}?noteFramePostedForEchoed\(/,
    'the frame-posted call must sit inside the `sent` branch -- an unsent frame posts no frame-posted',
  );
  assert.equal(
    (source.match(/noteFramePostedForEchoed\(/g) || []).length,
    1,
    'exactly one frame-posted call site, inside that branch',
  );
});

test('a shipped frame carries offeredEchoSeq on emit-offered and posts frame-posted', async () => {
  const replies = [];
  const service = bindHeadlessTerminalService({ postMessage: (message) => replies.push(message) });
  const sessionId = `offered-echo-${Date.now()}`;
  const clientId = 'offered-client';
  const stagesFor = (stage) => replies.filter(
    (message) => message?.type === 'typing-stage' && message.sessionId === sessionId && message.stage === stage,
  );
  try {
    await service.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
    await service.handleMessage({ type: 'client-attached', sessionId, clientId, socketGeneration: 1 });
    // An explicit view declaration is required for any extraction; gaining it forces its
    // own immediate keyframe, which this test acks so nothing is left in flight.
    await service.handleMessage({ type: 'set-viewing', sessionId, viewers: [{ clientId, socketGeneration: 1 }] });
    await waitFor(
      () => replies.some((message) => message.type === 'frame' && message.id === sessionId),
      { intervalMs: 10, label: `gain keyframe ${sessionId}` },
    );
    const gainFrame = replies.filter((message) => message.type === 'frame' && message.id === sessionId).at(-1);
    await service.handleMessage({ type: 'ack', sessionId, seq: gainFrame.seq, clientId, socketGeneration: 1 });

    await service.handleMessage({
      type: 'note-input', sessionId, inputSeq: 3, interactionIds: ['offered-int-1'],
    });
    await service.handleMessage({ type: 'feed', sessionId, data: 'offered hello\r\n' });
    await waitFor(() => stagesFor('emit-offered').length > 0, { intervalMs: 10, label: `emit-offered ${sessionId}` });

    const offered = stagesFor('emit-offered')[0];
    assert.equal(offered.offeredEchoSeq, 3, 'emit-offered carries the offered frame echoedThroughSeq');
    await waitFor(() => stagesFor('frame-posted').length > 0, { intervalMs: 10, label: `frame-posted ${sessionId}` });
    const framePosted = stagesFor('frame-posted')[0];
    assert.deepEqual(framePosted.interactionIds, ['offered-int-1']);
    assert.equal(framePosted.offeredEchoSeq, 3);
    // The frame carried the echo, so the pending set is cleared exactly as it was before.
    assert.deepEqual(getOrCreate(sessionId).state.pendingTypingInteractionIds, []);
  } finally {
    service.close();
  }
});

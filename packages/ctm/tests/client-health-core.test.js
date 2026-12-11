'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyWatchdogTick,
  classifyTerminalBoundary,
  firstTerminalBoundary,
  rendererModeForSession,
  resolveTabIdentity,
  boundedPush,
  boundedNearestRankP99,
  previousRunRecoveryCandidate,
  sameWatchdogGap,
  classifyPaintLiveness,
  classifyInteractionTiming,
  createKeyboardInteractionTracker,
  createLoafBurstTracker,
} = require('../public/js/client-health-core');

test('healthy worker reports a visible five-second main-thread stall', () => {
  const result = classifyWatchdogTick({
    now: 10_000,
    lastMainHeartbeatAt: 4_500,
    workerTickDeltaMs: 1_000,
    visibility: 'visible',
    lifecycle: 'active',
  });
  assert.equal(result.kind, 'renderer_main_stall');
  assert.equal(result.confidence, 'high');
});

test('sentinel opens before a five-second block can recover', () => {
  assert.equal(classifyWatchdogTick({
    now: 7_500,
    lastMainHeartbeatAt: 4_500,
    workerTickDeltaMs: 1_000,
    visibility: 'visible',
    lifecycle: 'active',
  }).kind, 'renderer_main_stall');
  assert.equal(classifyWatchdogTick({
    now: 7_399,
    lastMainHeartbeatAt: 4_500,
    workerTickDeltaMs: 1_000,
    visibility: 'visible',
    lifecycle: 'active',
  }), null);
});

test('visible active main-thread stalls win over advisory worker-gap evidence', () => {
  const visible = classifyWatchdogTick({
    now: 10_000,
    lastMainHeartbeatAt: 1_000,
    workerTickDeltaMs: 8_500,
    visibility: 'visible',
    lifecycle: 'active',
  });
  assert.equal(visible.kind, 'renderer_main_stall');
  assert.equal(visible.workerWasSuspended, true);
});

test('lifecycle suspension is reserved for hidden or frozen pages', () => {
  assert.equal(classifyWatchdogTick({
    now: 10_000,
    lastMainHeartbeatAt: 1_000,
    workerTickDeltaMs: 1_000,
    visibility: 'hidden',
    lifecycle: 'hidden',
  }), null);
  assert.equal(classifyWatchdogTick({
    now: 10_000,
    lastMainHeartbeatAt: 1_000,
    workerTickDeltaMs: 1_000,
    visibility: 'hidden',
    lifecycle: 'frozen',
  }).kind, 'browser_lifecycle_suspension');
});

test('paint liveness requires visible active rAF progress', () => {
  assert.equal(classifyPaintLiveness({
    now: 20_000,
    visible: true,
    lifecycleActive: true,
    lastPaintProgressAt: 4_000,
  }).kind, 'paint_drought');
  assert.equal(classifyPaintLiveness({
    now: 20_000,
    visible: false,
    lifecycleActive: false,
    lastPaintProgressAt: 4_000,
  }), null);
  assert.equal(classifyPaintLiveness({
    now: 10_000,
    visible: true,
    lifecycleActive: true,
    lastPaintProgressAt: 4_000,
  }), null);
});

// The default incident floor dropped 500ms -> 200ms (a 100-400ms typing stall was previously
// invisible). See tests/client-input-stall.test.js for the red-at-base proof against the
// pre-change file. recoveryMs stays at its pre-existing default (200), so the 'hold' band
// (reachable only when recoveryMs < stallMs) is exercised explicitly below via opts.
test('visible keyboard interactions open an interaction stall at 200ms', () => {
  assert.deepEqual(classifyInteractionTiming({
    type: 'keydown',
    duration: 200,
    at: 1_000,
    visibility: 'visible',
  }), {
    action: 'open',
    kind: 'interaction_stall',
    confidence: 'high',
    durationMs: 200,
    at: 1_000,
  });
  assert.equal(classifyInteractionTiming({
    type: 'keydown',
    duration: 199,
    at: 1_000,
    visibility: 'visible',
  }).action, 'recover');
});

test('interaction stalls recover only below the 200ms keyboard threshold', () => {
  assert.equal(classifyInteractionTiming({
    type: 'keydown',
    duration: 199,
    visibility: 'visible',
  }).action, 'recover');
  assert.equal(classifyInteractionTiming({
    type: 'keydown',
    duration: 200,
    visibility: 'visible',
  }).action, 'open');
  assert.equal(classifyInteractionTiming({
    type: 'keydown',
    duration: 900,
    visibility: 'hidden',
  }), null);
  assert.equal(classifyInteractionTiming({
    type: 'pointerdown',
    duration: 900,
    visibility: 'visible',
  }), null);
});

test('the hold band between recovery and stall thresholds still exists when opts widen it', () => {
  assert.equal(classifyInteractionTiming({
    type: 'keydown',
    duration: 300,
    visibility: 'visible',
  }, { interactionStallMs: 500, interactionRecoveryMs: 200 }).action, 'hold');
});

test('captured fast keyboard interactions recover when Event Timing suppresses them', () => {
  const scheduled = [];
  const interactions = [];
  const tracker = createKeyboardInteractionTracker({
    schedule: callback => scheduled.push(callback),
    onInteraction: interaction => interactions.push(interaction),
  });

  tracker.capture({
    at: 2_000,
    startTime: 50,
    visibility: 'visible',
  });
  assert.equal(interactions.length, 0);
  scheduled.shift()();

  assert.equal(interactions.length, 1);
  assert.equal(interactions[0].duration, 0);
  assert.equal(classifyInteractionTiming(interactions[0]).action, 'recover');
});

test('a captured slow keyboard interaction is not permanently self-recovered', () => {
  const scheduled = [];
  const interactions = [];
  const tracker = createKeyboardInteractionTracker({
    schedule: callback => scheduled.push(callback),
    onInteraction: interaction => interactions.push(interaction),
  });

  tracker.capture({
    at: 3_000,
    startTime: 75,
    visibility: 'visible',
  });
  tracker.observe({
    at: 3_650,
    startTime: 75,
    type: 'keydown',
    duration: 650,
    visibility: 'visible',
  });
  scheduled.shift()();

  assert.deepEqual(interactions.map(row => row.duration), [650]);
  assert.equal(classifyInteractionTiming(interactions.at(-1)).action, 'open');

  tracker.capture({
    at: 4_000,
    startTime: 100,
    visibility: 'visible',
  });
  scheduled.shift()();
  tracker.observe({
    at: 4_700,
    startTime: 100,
    type: 'keydown',
    duration: 700,
    visibility: 'visible',
  });
  assert.equal(classifyInteractionTiming(interactions.at(-1)).action, 'open');
});

test('one unchanged main-heartbeat gap keeps its original lifecycle classification', () => {
  const activeIncident = {
    kind: 'browser_lifecycle_suspension',
    heartbeatAt: 1_000,
  };
  assert.equal(sameWatchdogGap(activeIncident, { lastMainHeartbeatAt: 1_000 }), true);
  assert.equal(sameWatchdogGap(activeIncident, { lastMainHeartbeatAt: 2_000 }), false);
  assert.equal(sameWatchdogGap({ kind: 'renderer_main_stall' }, { lastMainHeartbeatAt: 1_000 }), false);
});

test('tab identity rotates when sessionStorage was copied from an active opener tab', () => {
  const identity = resolveTabIdentity({
    storedTabId: 'tab-shared',
    runId: 'run-new',
    startedAt: 200,
    claims: [{ tabId: 'tab-shared', runId: 'run-old', startedAt: 100 }],
    createId: () => 'tab-rotated',
  });
  assert.equal(identity.tabId, 'tab-rotated');
  assert.equal(identity.rotated, true);
});

test('state-sync boundary classifier names the first missing per-client stage', () => {
  assert.equal(classifyTerminalBoundary({ deliveredSeq: 7, receivedSeq: 6, applyStartedSeq: 6, renderedSeq: 6, ackSentSeq: 6, ackReceivedSeq: 6 }), 'terminal_delivery_gap');
  assert.equal(classifyTerminalBoundary({ deliveredSeq: 7, receivedSeq: 7, applyStartedSeq: 6, renderedSeq: 6, ackSentSeq: 6, ackReceivedSeq: 6 }), 'terminal_apply_gap');
  assert.equal(classifyTerminalBoundary({ deliveredSeq: 7, receivedSeq: 7, applyStartedSeq: 7, renderedSeq: 6, ackSentSeq: 6, ackReceivedSeq: 6 }), 'terminal_render_gap');
  assert.equal(classifyTerminalBoundary({ deliveredSeq: 7, receivedSeq: 7, applyStartedSeq: 7, renderedSeq: 7, ackSentSeq: 6, ackReceivedSeq: 6 }), 'terminal_ack_send_gap');
  assert.equal(classifyTerminalBoundary({ deliveredSeq: 7, receivedSeq: 7, applyStartedSeq: 7, renderedSeq: 7, ackSentSeq: 7, ackReceivedSeq: 6 }), 'terminal_ack_gap');
});

test('client health reports the first state-sync gap with stable session identity', () => {
  assert.deepEqual(firstTerminalBoundary([
    { sessionId: 'healthy', clientId: 'c1', socketGeneration: 2, deliveredSeq: 4, receivedSeq: 4, applyStartedSeq: 4, renderedSeq: 4, ackSentSeq: 4, ackReceivedSeq: 4 },
    { sessionId: 'stalled', clientId: 'c1', socketGeneration: 2, deliveredSeq: 7, receivedSeq: 7, applyStartedSeq: 7, renderedSeq: 6, ackSentSeq: 6, ackReceivedSeq: 6 },
  ]), {
    sessionId: 'stalled',
    clientId: 'c1',
    socketGeneration: 2,
    boundary: 'terminal_render_gap',
  });
  assert.equal(firstTerminalBoundary([]), null);
});

test('renderer policy gives WebGL only to the active terminal', () => {
  const visible = new Set(['active', 'split']);
  assert.equal(rendererModeForSession('active', 'active', visible), 'webgl');
  assert.equal(rendererModeForSession('split', 'active', visible), 'canvas');
  assert.equal(rendererModeForSession('hidden', 'active', visible), 'parked');
  assert.equal(rendererModeForSession('active', '', visible), 'canvas');
});

test('diagnostic rings stay bounded', () => {
  const ring = [];
  for (let index = 0; index < 20; index += 1) boundedPush(ring, index, 5);
  assert.deepEqual(ring, [15, 16, 17, 18, 19]);
});

test('bounded collector p99 uses exact nearest-rank boundaries without sorting', () => {
  assert.equal(boundedNearestRankP99(Array.from({ length: 99 }, (_, index) => index + 1)), 99);
  assert.equal(boundedNearestRankP99(Array.from({ length: 100 }, (_, index) => index + 1)), 99);
  assert.equal(boundedNearestRankP99(Array.from({ length: 120 }, (_, index) => index + 1)), 119);
  assert.equal(boundedNearestRankP99([5, 5, 1, 2]), 5);
});

test('previous runs produce factual advisory candidates without causal renderer verdicts', () => {
  assert.equal(previousRunRecoveryCandidate({ priorRun: { closedAt: 20 } }), null);
  assert.deepEqual(previousRunRecoveryCandidate({
    priorRun: { openedAt: 10, closedAt: 0, lifecycle: { visibility: 'visible', state: 'active' } },
  }), {
    priorRunUnclosed: true,
    runOpenedAtMs: 10,
    runClosedAtMs: 0,
    lifecycleState: 'active',
    lifecyclePersisted: false,
  });
  assert.deepEqual(previousRunRecoveryCandidate({
    priorRun: {
      openedAt: 10,
      closedAt: 0,
      lifecycle: { visibility: 'hidden', state: 'pagehide', persisted: true },
    },
  }), {
    priorRunUnclosed: true,
    runOpenedAtMs: 10,
    runClosedAtMs: 0,
    lifecycleState: 'pagehide',
    lifecyclePersisted: true,
  });
});

// The 27,871ms wake frame was a single frame — it never completed the old
// three-frame cluster, so the whole event was invisible. A frame >= soloEntryMs is a burst by
// itself; the field set now splits page-in (pauseMs/blockingMs/renderStartMs) from CPU.

test('a single >= 1000ms frame completes a burst alone, carrying the LoAF + visibility fields', () => {
  const tracker = createLoafBurstTracker({
    getVisibility: () => 'visible',
    getSinceVisibleMs: () => 1234,
  });
  const burst = tracker.record({
    duration: 6000,
    pauseDuration: 4200,
    blockingDuration: 6000,
    renderStart: 12,
    scripts: [{
      fn: 'runTick', source: 'sweep-registry.js', invoker: 'TimerHandler',
      invokerType: 'user-callback', charPos: 94, forcedStyleAndLayoutDuration: 10,
    }],
  }, 1_000_000);

  assert.ok(burst, 'a 6000ms frame must complete a burst on its own');
  assert.equal(burst.entries.length, 1);
  const entry = burst.entries[0];
  assert.equal(entry.dur, 6000);
  assert.equal(entry.frameDurMs, 6000);
  assert.equal(entry.pauseMs, 4200);
  assert.equal(entry.blockingMs, 6000);
  assert.equal(entry.renderStartMs, 12);
  assert.equal(entry.forcedLayoutMs, 10);
  assert.equal(entry.fn, 'runTick');
  assert.equal(entry.src, 'sweep-registry.js');
  assert.equal(entry.invoker, 'TimerHandler');
  assert.equal(entry.invokerType, 'user-callback');
  assert.equal(entry.charPos, 94);
  assert.equal(entry.visibility, 'visible');
  assert.equal(entry.sinceVisibleMs, 1234);
  assert.equal('at' in entry, false, 'the internal window bookkeeping must not leak into the row');
});

// The solo threshold dropped 5000 -> 1000 (5s left every 1-4.9s wake frame unreported) and the
// entry now names the LONGEST script instead of scripts[0], with scriptMs/scriptCount/scriptsTotalMs.
test('a single 1200ms frame names the longest script and adds the script-time fields', () => {
  const tracker = createLoafBurstTracker();
  const burst = tracker.record({
    duration: 1200,
    scripts: [{ duration: 10, fn: 'a' }, { duration: 900, fn: 'b', charPos: 42 }],
  }, 1_000_000);
  assert.ok(burst, 'a 1200ms frame must complete a burst alone');
  assert.equal(burst.entries.length, 1);
  const entry = burst.entries[0];
  assert.equal(entry.fn, 'b', 'the longest script wins, not scripts[0]');
  assert.equal(entry.charPos, 42);
  assert.equal(entry.scriptMs, 900);
  assert.equal(entry.scriptCount, 2);
  assert.equal(entry.scriptsTotalMs, 910);
  assert.equal(entry.dur, 1200);
});

test('a single 999ms frame produces no burst', () => {
  const tracker = createLoafBurstTracker();
  assert.equal(tracker.record({ duration: 999, scripts: [{ duration: 10, fn: 'a' }] }, 1_000_000), null);
});

test('ties pick the earliest script and a script with no finite duration falls back to scripts[0]', () => {
  const tied = createLoafBurstTracker().record({
    duration: 1200,
    scripts: [{ duration: 500, fn: 'first' }, { duration: 500, fn: 'second' }],
  }, 5).entries[0];
  assert.equal(tied.fn, 'first', 'a tie keeps the earliest index');
  assert.equal(tied.scriptMs, 500);
  assert.equal(tied.scriptsTotalMs, 1000);

  const noDuration = createLoafBurstTracker().record({
    duration: 1200,
    scripts: [{ fn: 'raw', source: 'x.js' }, { fn: 'also-raw' }],
  }, 5).entries[0];
  assert.equal(noDuration.fn, 'raw', 'with no finite duration the old scripts[0] behaviour stands');
  assert.equal(noDuration.scriptMs, 0);
  assert.equal(noDuration.scriptCount, 2);
  assert.equal(noDuration.scriptsTotalMs, 0);
});

test('without the injected context the new fields degrade to empty/-1, never undefined', () => {
  const tracker = createLoafBurstTracker();
  const burst = tracker.record({ duration: 9000, scripts: [{ charPos: 'x' }] }, 5);
  const entry = burst.entries[0];
  assert.equal(entry.visibility, '');
  assert.equal(entry.sinceVisibleMs, -1);
  assert.equal(entry.charPos, -1, 'a non-integer charPos degrades to -1 (unknown)');
  assert.equal(entry.fn, '');
  assert.equal(entry.src, '');
  assert.equal(entry.invoker, '');
  assert.equal(entry.invokerType, '');
  assert.equal(entry.pauseMs, 0);
  assert.equal(entry.blockingMs, 0);
});

test('an entry with no scripts still produces the full scalar shape', () => {
  const tracker = createLoafBurstTracker();
  const burst = tracker.record({ duration: 6000 }, 5);
  const entry = burst.entries[0];
  // Adds the four true-over-all-scripts fields (dominantRepeat, scriptCount stays as-is,
  // scriptsAllCount, scriptsAllSumMs, styleLayoutStartMs) and the probe adds the eight frame-stall probe
  // fields (startMs, renderDelayMs, firstUIEventMs, wallStartAt, heartbeatTicks, heartbeatMaxGapMs,
  // visibilityChangedInFrame, visibilityAtStart) — the shape assertion is widened, no pre-existing
  // key changed value.
  assert.deepEqual(Object.keys(entry).sort(), [
    'blockingMs', 'charPos', 'dominantRepeat', 'dur', 'firstUIEventMs', 'fn', 'forcedLayoutMs',
    'frameDurMs', 'heartbeatMaxGapMs', 'heartbeatTicks', 'invoker', 'invokerType', 'pauseMs',
    'renderDelayMs', 'renderStartMs', 'scriptCount', 'scriptMs', 'scriptsAllCount', 'scriptsAllSumMs',
    'scriptsTotalMs', 'sinceVisibleMs', 'src', 'startMs', 'styleLayoutStartMs', 'visibility',
    'visibilityAtStart', 'visibilityChangedInFrame', 'wallStartAt', 'wsTypes',
  ]);
});

test('three frames still cluster exactly as before (existing behaviour unchanged)', () => {
  const tracker = createLoafBurstTracker();
  assert.equal(tracker.record({ duration: 150, scripts: [{ fn: 'a', source: 'x.js', forcedStyleAndLayoutDuration: 5 }] }, 0), null);
  assert.equal(tracker.record({ duration: 200, scripts: [{ fn: 'b', source: 'x.js' }] }, 100), null);
  const burst = tracker.record({ duration: 250, scripts: [{ fn: 'c', source: 'x.js' }] }, 200);
  assert.ok(burst);
  assert.deepEqual(burst.entries.map((e) => e.fn), ['a', 'b', 'c']);
  assert.deepEqual(burst.entries.map((e) => e.dur), [150, 200, 250]);
});

// The 23,439ms wake frame reported
// `scriptCount 8, scriptsTotalMs 117` because client-health-main.js keeps only the first 8 scripts.
// The four new fields are computed over the RAW list there and merely carried through entryFields
// here; `scripts`/`scriptCount`/`scriptsTotalMs` keep their sliced meaning so existing rows/readers
// are unchanged.

// 20 raw scripts: 10 at the SAME (sourceURL, sourceCharPosition) — the rAF callback queued ten times
// — interleaved with 10 distinct positions of 2..11ms.
function twentyScriptFrame() {
  const scripts = [];
  const repeated = [];
  for (let i = 0; i < 10; i += 1) {
    repeated.push({ fn: 'scheduleTabNavigationRefresh', source: 'stream-view.js', charPos: 1206128, duration: 1 });
  }
  const distinct = [];
  for (let i = 0; i < 10; i += 1) {
    distinct.push({ fn: `other${i}`, source: 'other.js', charPos: 1000 + i, duration: 2 + i });
  }
  for (let i = 0; i < 20; i += 1) scripts.push(i % 2 === 0 ? distinct[i / 2] : repeated[(i - 1) / 2]);
  return scripts;
}

test('a 20-script frame reports the true script count/sum/repeat while scriptCount stays 8', () => {
  const scripts = twentyScriptFrame();
  const burst = createLoafBurstTracker().record({
    duration: 23_439,
    styleAndLayoutStart: 12.6,
    scriptsAllCount: 20,
    scriptsAllSumMs: 75, // 4 x 1ms + 2+3+4+5 ... i.e. the full 10x1 + (2..11) = 10 + 65
    dominantRepeat: 10,
    scripts: scripts.slice(0, 8),
  }, 1_000_000);

  assert.ok(burst, 'a 23,439ms frame completes a burst alone');
  const entry = burst.entries[0];
  assert.equal(entry.scriptsAllCount, 20, 'the RAW script list length, not the 8 kept for the row');
  assert.equal(entry.scriptsAllSumMs, 75, 'the true sum over ALL raw scripts');
  assert.equal(entry.dominantRepeat, 10, 'the ten identical (url, charPos) callbacks');
  assert.equal(entry.styleLayoutStartMs, 13, 'styleAndLayoutStart rounded');
  // Back-compat: the pre-existing three fields keep their sliced meaning.
  assert.equal(entry.scriptCount, 8);
  assert.equal(entry.scriptsTotalMs, 18, '4 x 1ms repeated + 2+3+4+5 distinct, over the 8 kept scripts');
});

test('a frame without the pre-computed fields falls back to the kept scripts list', () => {
  const entry = createLoafBurstTracker().record({
    duration: 23_439,
    scripts: [{ fn: 'a', source: 'x.js', charPos: 7, duration: 5 }, { fn: 'b', source: 'x.js', charPos: 8, duration: 6 }],
  }, 1_000_000).entries[0];
  assert.equal(entry.scriptsAllCount, 2, 'older callers: the kept list is the best available count');
  assert.equal(entry.scriptsAllSumMs, 11);
  assert.equal(entry.dominantRepeat, 0, 'no grouping information available -> no repeat claim');
  assert.equal(entry.styleLayoutStartMs, 0);
});

test('the new fields are non-negative integers even for a frame with no scripts', () => {
  const entry = createLoafBurstTracker().record({ duration: 6000 }, 5).entries[0];
  for (const key of ['scriptsAllCount', 'scriptsAllSumMs', 'dominantRepeat', 'styleLayoutStartMs']) {
    assert.ok(Number.isSafeInteger(entry[key]) && entry[key] >= 0, `${key} must be a non-negative safe integer`);
  }
});

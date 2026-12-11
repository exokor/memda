'use strict';

// Server ingest of a synthetic loaf-burst / keyboard-incident payload must call the mainloop diag
// logger with the right event — exercised here against the PURE routing helpers server.js
// calls (routeLoafBurstToMainloopDiag / routeKeyboardIncidentToMainloopDiag), with a fake
// injected logger, exactly as tests/mainloop-attribution.test.js does for
// buildEventLoopBlockEvidence. No server process, no ports, no timers.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  routeLoafBurstToMainloopDiag,
  routeKeyboardIncidentToMainloopDiag,
  createMainloopDiagLogger,
  sanitizeWakeFirstTick,
  routeWakeFirstTickToMainloopDiag,
} = require('../lib/kernel');

function fakeLogger() {
  const calls = [];
  return { calls, maybeLog: (event, details) => calls.push({ event, details }) };
}

test('a synthetic loaf-burst payload routes to client-loaf-burst naming the worst script', () => {
  const logger = fakeLogger();
  const routed = routeLoafBurstToMainloopDiag(logger, [
    { fn: 'refreshLiveNarration', src: 'memda-session.js', dur: 140, forcedLayoutMs: 20 },
    { fn: 'cleanupMessageAreaArtifacts', src: 'memda-session.js', dur: 310, forcedLayoutMs: 90 },
    { fn: 'resizeComposerTextarea', src: 'memda-session.js', dur: 180, forcedLayoutMs: 40 },
  ]);
  assert.ok(routed);
  assert.equal(logger.calls.length, 1);
  assert.equal(logger.calls[0].event, 'client-loaf-burst');
  assert.equal(logger.calls[0].details.op, 'cleanupMessageAreaArtifacts');
  assert.equal(logger.calls[0].details.ms, 310);
  assert.equal(logger.calls[0].details.count, 3);
});

test('an empty/malformed loaf-burst payload routes nothing', () => {
  const logger = fakeLogger();
  assert.equal(routeLoafBurstToMainloopDiag(logger, []), null);
  assert.equal(routeLoafBurstToMainloopDiag(logger, undefined), null);
  assert.equal(routeLoafBurstToMainloopDiag(logger, 'not-an-array'), null);
  assert.equal(logger.calls.length, 0);
});

test('loaf-burst entries beyond 10 are capped and malformed fields are sanitized to scalars', () => {
  const logger = fakeLogger();
  const rawEntries = Array.from({ length: 15 }, (_, i) => ({
    fn: `fn${i}`,
    src: 's.js',
    dur: i,
    forcedLayoutMs: i,
  }));
  rawEntries.push({ fn: () => {}, src: { nested: true }, dur: -5, forcedLayoutMs: 1.5 });
  const routed = routeLoafBurstToMainloopDiag(logger, rawEntries);
  assert.ok(routed);
  assert.equal(routed.entries.length, 10, 'entries must be capped at 10');
  for (const entry of routed.entries) {
    assert.equal(typeof entry.fn, 'string');
    assert.equal(typeof entry.src, 'string');
    assert.ok(Number.isSafeInteger(entry.dur) && entry.dur >= 0);
    assert.ok(Number.isSafeInteger(entry.forcedLayoutMs) && entry.forcedLayoutMs >= 0);
  }
});

test('a >=200ms interaction_stall incident routes to client-input-stall', () => {
  const logger = fakeLogger();
  const routed = routeKeyboardIncidentToMainloopDiag(logger, { kind: 'interaction_stall', ms: 300 });
  assert.equal(routed, true);
  assert.equal(logger.calls.length, 1);
  assert.equal(logger.calls[0].event, 'client-input-stall');
  assert.equal(logger.calls[0].details.op, 'interaction_stall');
  assert.equal(logger.calls[0].details.ms, 300);
});

test('an incident kind other than interaction_stall never routes, regardless of duration', () => {
  const logger = fakeLogger();
  assert.equal(routeKeyboardIncidentToMainloopDiag(logger, { kind: 'renderer_main_stall', ms: 5000 }), false);
  assert.equal(routeKeyboardIncidentToMainloopDiag(logger, { kind: 'paint_drought', ms: 5000 }), false);
  assert.equal(logger.calls.length, 0);
});

test('an interaction_stall under the 200ms floor does not route', () => {
  const logger = fakeLogger();
  assert.equal(routeKeyboardIncidentToMainloopDiag(logger, { kind: 'interaction_stall', ms: 199 }), false);
  assert.equal(routeKeyboardIncidentToMainloopDiag(logger, { kind: 'interaction_stall', ms: 200 }), true);
  assert.equal(logger.calls.length, 1);
});

// Both routing functions only ever call maybeLog with one of the two fixed, already-
// allowlisted event names (client-loaf-burst / client-input-stall). This proves that path
// still passes through the REAL logger's allowlist end to end, and that a made-up event
// name reaching the same real logger instance is still dropped (MAINLOOP_DIAG_LOG_EVENTS is
// the actual gate — these routing helpers never bypass it).
test('routing lands on the real logger and non-whitelisted kinds are still rejected', () => {
  const lines = [];
  const logger = createMainloopDiagLogger({ logFn: (line) => lines.push(line), boolFlagFn: () => true, now: () => 1000 });

  routeLoafBurstToMainloopDiag(logger, [{ fn: 'f', src: 's', dur: 150, forcedLayoutMs: 0 }, { fn: 'g', src: 's', dur: 200, forcedLayoutMs: 0 }]);
  routeKeyboardIncidentToMainloopDiag(logger, { kind: 'interaction_stall', ms: 250 });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[mainloop-diag\] event=client-loaf-burst op=g /);
  assert.match(lines[1], /^\[mainloop-diag\] event=client-input-stall op=interaction_stall /);
  assert.match(lines[1], /ms=250/);

  // A hypothetical un-allowlisted event name reaching the SAME real logger is dropped —
  // the allowlist gate is orthogonal to (and unaffected by) the new routing helpers above.
  logger.maybeLog('client-render-storm', { op: 'unregistered', ms: 999 });
  assert.equal(lines.length, 2, 'a non-whitelisted event must still be silently dropped');
});

// The wake-first-tick beacon routes one summary line to mainloop-diag naming the
// DOMINANT observer, and returns the sanitized object for the session diagnostic ring.

test('a synthetic wake-first-tick payload routes to client-wake-first-tick naming the first observer', () => {
  const logger = fakeLogger();
  const routed = routeWakeFirstTickToMainloopDiag(logger, {
    hiddenForMs: 26_552_045,
    tickMs: 27_871,
    observers: [{ name: 'visible-session-readiness', ms: 27_000 }, { name: 'terminal-presentation-runtime', ms: 871 }],
    loaf: null,
    memBefore: { used: 100, total: 200 },
    memAfter: { used: 300, total: 400 },
    liveTerminals: 60,
    demotedTerminals: 0,
  });
  assert.ok(routed);
  assert.equal(logger.calls.length, 1);
  assert.equal(logger.calls[0].event, 'client-wake-first-tick');
  assert.equal(logger.calls[0].details.op, 'visible-session-readiness');
  assert.equal(logger.calls[0].details.ms, 27_871);
  assert.equal(logger.calls[0].details.count, 2);
  assert.equal(routed.hiddenForMs, 26_552_045);
  assert.deepEqual(routed.memBefore, { used: 100, total: 200 });
});

test('a malformed/empty wake-first-tick payload routes nothing', () => {
  const logger = fakeLogger();
  assert.equal(routeWakeFirstTickToMainloopDiag(logger, undefined), null);
  assert.equal(routeWakeFirstTickToMainloopDiag(logger, null), null);
  assert.equal(routeWakeFirstTickToMainloopDiag(logger, 'not-an-object'), null);
  assert.equal(routeWakeFirstTickToMainloopDiag(logger, { tickMs: 0, observers: [] }), null);
  assert.equal(logger.calls.length, 0);
});

test('an unnamed first observer still routes, naming op=(none) rather than an empty label', () => {
  const logger = fakeLogger();
  const routed = routeWakeFirstTickToMainloopDiag(logger, {
    tickMs: 800,
    observers: [{ name: '', ms: 800 }],
  });
  assert.ok(routed);
  assert.equal(logger.calls.length, 1);
  assert.equal(logger.calls[0].details.op, '(none)');
  assert.equal(logger.calls[0].details.ms, 800);
});

test('wake-first-tick observers are capped at 8 and every scalar is bounded to a safe int/string', () => {
  const logger = fakeLogger();
  const routed = routeWakeFirstTickToMainloopDiag(logger, {
    hiddenForMs: -5,
    tickMs: 12.5,
    observers: Array.from({ length: 12 }, (_, i) => ({ name: `observer-${i}`, ms: i === 0 ? -3 : i * 1000 })),
    memBefore: { used: -1, total: 2 },
    memAfter: { used: 1.5, total: 2 },
    liveTerminals: Number.NaN,
    demotedTerminals: 'nope',
  });
  assert.ok(routed);
  assert.equal(routed.hiddenForMs, 0);
  assert.equal(routed.tickMs, 0, 'a non-integer tickMs is not a safe int and floors to 0');
  assert.equal(routed.observers.length, 8);
  assert.deepEqual(routed.observers[0], { name: 'observer-0', ms: 0 });
  assert.equal(routed.observers[1].ms, 1000);
  assert.equal(routed.memBefore, null);
  assert.equal(routed.memAfter, null);
  assert.equal(routed.liveTerminals, 0);
  assert.equal(routed.demotedTerminals, 0);
});

test('the wake-first-tick loaf entry keeps its new fields through the shared sanitizer, with caps', () => {
  const logger = fakeLogger();
  const routed = routeWakeFirstTickToMainloopDiag(logger, {
    tickMs: 900,
    observers: [{ name: 'a', ms: 900 }],
    loaf: {
      fn: 'f'.repeat(200), src: 's'.repeat(400), dur: 900, forcedLayoutMs: -4,
      pauseMs: 700, blockingMs: 899, frameDurMs: 900, renderStartMs: 55,
      invoker: 'i'.repeat(200), invokerType: 't'.repeat(200),
      charPos: -1, visibility: 'v'.repeat(40), sinceVisibleMs: -1,
      scripts: Array.from({ length: 15 }, (_, i) => ({ fn: `s${i}`, src: 'x.js', dur: i, charPos: -1 })),
    },
  });
  assert.ok(routed);
  const loaf = routed.loaf;
  assert.equal(loaf.fn.length, 80);
  assert.equal(loaf.src.length, 160);
  assert.equal(loaf.invoker.length, 80);
  assert.equal(loaf.invokerType.length, 24);
  assert.equal(loaf.visibility.length, 16);
  assert.equal(loaf.forcedLayoutMs, 0, 'a negative layout duration floors to 0');
  assert.equal(loaf.pauseMs, 700);
  assert.equal(loaf.blockingMs, 899);
  assert.equal(loaf.frameDurMs, 900);
  assert.equal(loaf.renderStartMs, 55);
  assert.equal(loaf.charPos, -1, '-1 (unknown) is preserved, not floored');
  assert.equal(loaf.sinceVisibleMs, -1);
  assert.equal(loaf.scripts.length, 10, 'scripts are capped at 10');
  assert.equal(loaf.scripts[0].fn, 's0');
  assert.equal(typeof loaf.scripts[0].charPos, 'number');
});

test('sanitizeWakeFirstTick is pure and returns a null loaf for a missing entry', () => {
  const routed = sanitizeWakeFirstTick({ tickMs: 5, observers: [{ name: 'x', ms: 5 }] });
  assert.equal(routed.loaf, null);
  assert.equal(routed.hiddenForMs, 0);
  assert.deepEqual(routed.observers, [{ name: 'x', ms: 5 }]);
});

test('wake-first-tick routing lands on the REAL logger and the allowlist gate still applies', () => {
  const lines = [];
  const logger = createMainloopDiagLogger({ logFn: (line) => lines.push(line), boolFlagFn: () => true, now: () => 1000 });
  routeWakeFirstTickToMainloopDiag(logger, { tickMs: 27_871, observers: [{ name: 'visible-session-readiness', ms: 27_871 }] });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[mainloop-diag\] event=client-wake-first-tick op=visible-session-readiness /);
  assert.match(lines[0], /ms=27871/);
  assert.match(lines[0], /count=1/);
});

// The wake-first-tick row gains a client-clock `timeline` (each field a bounded non-negative
// safe int) plus the server's own `receivedAt`, and a legacy payload without a timeline keeps
// its exact byte-for-byte shape.

test('a timeline payload comes back with the 8 client fields plus the server receivedAt', () => {
  const routed = sanitizeWakeFirstTick({
    tickMs: 5,
    observers: [{ name: 'x', ms: 5 }],
    timeline: {
      hiddenAt: 1_000,
      resumeAt: 5_000,
      visibleObservedAt: 6_000,
      visibleHandlerAt: 9_000,
      firstRafAt: 9_050,
      firstWsMessageAt: 9_100,
      lastWsMessageAtVisible: 7_000,
      sentAt: 9_500,
    },
  }, { receivedAt: 12_345 });
  assert.deepEqual(routed.timeline, {
    hiddenAt: 1_000,
    resumeAt: 5_000,
    visibleObservedAt: 6_000,
    visibleHandlerAt: 9_000,
    firstRafAt: 9_050,
    firstWsMessageAt: 9_100,
    lastWsMessageAtVisible: 7_000,
    sentAt: 9_500,
    receivedAt: 12_345,
  });
});

test('a legacy payload without a timeline sanitizes to exactly today\'s shape (no timeline key)', () => {
  const routed = sanitizeWakeFirstTick({
    hiddenForMs: 100,
    tickMs: 200,
    observers: [{ name: 'a', ms: 200 }],
    loaf: null,
    memBefore: { used: 1, total: 2 },
    memAfter: null,
    liveTerminals: 3,
    demotedTerminals: 0,
  });
  assert.equal('timeline' in routed, false);
  assert.deepEqual(routed, {
    hiddenForMs: 100,
    tickMs: 200,
    observers: [{ name: 'a', ms: 200 }],
    loaf: null,
    memBefore: { used: 1, total: 2 },
    memAfter: null,
    liveTerminals: 3,
    demotedTerminals: 0,
  });
});

test('negative / NaN / string timeline values are bounded to 0, and receivedAt is never echoed from the client', () => {
  const routed = sanitizeWakeFirstTick({
    tickMs: 7,
    observers: [{ name: 'a', ms: 7 }],
    timeline: {
      hiddenAt: -1,
      resumeAt: Number.NaN,
      visibleObservedAt: '6000',
      visibleHandlerAt: 9_000,
      firstRafAt: 9_050.5,
      firstWsMessageAt: null,
      lastWsMessageAtVisible: -1,
      sentAt: Infinity,
      receivedAt: 4_242,
    },
  }, { receivedAt: 999 });
  assert.deepEqual(routed.timeline, {
    hiddenAt: 0,
    resumeAt: 0,
    visibleObservedAt: 0,
    visibleHandlerAt: 9_000,
    firstRafAt: 0,
    firstWsMessageAt: 0,
    lastWsMessageAtVisible: 0,
    sentAt: 0,
    receivedAt: 999,
  });
});

test('routeWakeFirstTickToMainloopDiag threads opts through to the sanitized timeline', () => {
  const logger = fakeLogger();
  const routed = routeWakeFirstTickToMainloopDiag(logger, {
    tickMs: 321,
    observers: [{ name: 'visible-session-readiness', ms: 321 }],
    timeline: { hiddenAt: 10, sentAt: 20 },
  }, { receivedAt: 77 });
  assert.ok(routed);
  assert.equal(routed.timeline.receivedAt, 77);
  assert.equal(routed.timeline.hiddenAt, 10);
  assert.equal(logger.calls.length, 1);
});

test('a non-object timeline is ignored entirely (no timeline key, no throw)', () => {
  assert.equal('timeline' in sanitizeWakeFirstTick({ tickMs: 5, observers: [{ name: 'a', ms: 5 }], timeline: 'nope' }), false);
  assert.equal('timeline' in sanitizeWakeFirstTick({ tickMs: 5, observers: [{ name: 'a', ms: 5 }], timeline: [1, 2] }), false);
  assert.deepEqual(
    sanitizeWakeFirstTick({ tickMs: 5, observers: [{ name: 'a', ms: 5 }], timeline: {} }).timeline,
    {
      hiddenAt: 0, resumeAt: 0, visibleObservedAt: 0, visibleHandlerAt: 0, firstRafAt: 0,
      firstWsMessageAt: 0, lastWsMessageAtVisible: 0, sentAt: 0, receivedAt: 0,
    },
  );
});

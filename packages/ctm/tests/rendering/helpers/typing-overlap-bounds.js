'use strict';

// The compact-burst scenario's overlap witness must hold
// by construction. The background frame's nominal schedule is derived from limits the typist already
// has to meet (TYPE_DELAY_MS + P95_LIMIT_MS + a measured per-key overhead bound), so any run that
// keeps the typing SLO provably yields the five dual-overlap samples the scenario asserts.
//
// Pure arithmetic, no Playwright and no fixture import: the spec requires this module at module load
// (the window inequality below is asserted there), and tests/typing-latency-enforcement-wiring.test.js re-checks the same
// arithmetic in Node without a browser.
//
// Nominal window model (matches tests/rendering/helpers/compact-burst-producers.js): chunk 0 is
// written at t = 0, chunk 1 after firstGapMs, every later chunk one delayMs after the previous one.
// So for `chunks >= 2`: firstGapMs + (chunks - 2) * delayMs. A single-chunk payload is written at
// t = 0 and has no nominal span. Timers never fire early, so the real window is >= the nominal one.
function nominalWindowMs({ totalBytes, chunkBytes, firstGapMs, delayMs }) {
  const chunks = Math.ceil(Number(totalBytes) / Number(chunkBytes));
  if (!Number.isFinite(chunks) || chunks <= 1) return 0;
  return Number(firstGapMs) + (chunks - 2) * Number(delayMs);
}

// Window inequality: KEY_SPACING_BOUND_MS = TYPE_DELAY_MS + P95_LIMIT_MS + KEY_OVERHEAD_BOUND_MS, and the frame
// window (and the concurrent rollout append) must cover the lead-in plus (minDual - 1) spacings.
// The rollout pump uses the same delay as its first gap (fixtureSource: ROLLOUT_CHUNK_DELAY_MS).
//
// Rollout window: the rollout witness asserts its own sample count (`rolloutOverlap.length <
// MIN_ROLLOUT_OVERLAP_SAMPLES` in the spec), and that count is larger than the dual count, so the
// rollout append must survive a longer worst-case keystroke span than the dual witness: the same
// lead-in plus (minRollout - 1) spacings. Deriving that here -- rather than leaving the rollout
// window compared only against the dual bound -- is what makes the eight-key witness hold by
// construction instead of by timing luck. The comparison is the same inequality against the same
// keySpacingBoundMs: a run that keeps the typing SLO has every spacing <= 240 ms, so the last key
// lands at most d0BoundMs + (minRollout - 1) * 240 ms into the pump's nominal schedule.
function deriveBackgroundWindow({
  typeDelayMs,
  p95LimitMs,
  minDual,
  minRollout,
  keyOverheadBoundMs,
  d0BoundMs,
  frame: frameSpec,
  rollout: rolloutSpec,
}) {
  const keySpacingBoundMs = Number(typeDelayMs) + Number(p95LimitMs) + Number(keyOverheadBoundMs);
  const requiredMs = Number(d0BoundMs) + (Number(minDual) - 1) * keySpacingBoundMs;
  const requiredRolloutMs = Number(d0BoundMs) + (Number(minRollout) - 1) * keySpacingBoundMs;
  const frameNominalMs = nominalWindowMs(frameSpec);
  const rolloutNominalMs = nominalWindowMs({
    totalBytes: rolloutSpec.totalBytes,
    chunkBytes: rolloutSpec.chunkBytes,
    firstGapMs: rolloutSpec.delayMs,
    delayMs: rolloutSpec.delayMs,
  });
  return {
    keySpacingBoundMs,
    requiredMs,
    requiredRolloutMs,
    frameNominalMs,
    rolloutNominalMs,
    ok: frameNominalMs >= requiredMs
      && rolloutNominalMs >= requiredMs
      && rolloutNominalMs >= requiredRolloutMs,
  };
}

// Name the cause of a dual-overlap shortfall instead of reporting a bare count. Order matters --
// a breached key spacing is a product-side typing-SLO breach under burst, a stretched lead-in is a
// harness ordering breach, and a window shorter than its own nominal schedule means the pump changed.
// Anything else is recorded with its raw numbers and must never occur (the bound arithmetic pins it).
function classifyDualShortfall({ timeline, bounds }) {
  if (!timeline) return 'unexplained(no-timeline)';
  const spacing = Array.isArray(timeline.spacing) ? timeline.spacing : [];
  const { d0, D } = timeline;
  const lastIndex = Number.isFinite(bounds?.minDual) ? Number(bounds.minDual) - 2 : spacing.length - 1;
  for (let i = 0; i <= lastIndex && i < spacing.length; i += 1) {
    const value = Number(spacing[i]);
    if (Number.isFinite(value) && value > bounds.keySpacingBoundMs) {
      return `typing-slowed(spacing[${i}]=${value}>${bounds.keySpacingBoundMs})`;
    }
  }
  if (Number.isFinite(d0) && d0 > bounds.d0BoundMs) {
    return `lead-in(d0=${d0}>${bounds.d0BoundMs})`;
  }
  if (Number.isFinite(D) && D < bounds.frameNominalMs) {
    return `window(D=${D}<${bounds.frameNominalMs})`;
  }
  return `unexplained(D=${D},d0=${d0},spacing=[${spacing.join(',')}])`;
}

module.exports = { nominalWindowMs, deriveBackgroundWindow, classifyDualShortfall };

'use strict';

// Client half.
// CTM's S.telemetry was a no-op stub (server/init/04.js), so the update banner's
// prompt-shown POST — lib/api/worktrees.js trackFunnelStep('upgrade_prompt_shown') — never reached the
// collector (prompt_rate 0 while the banner showed). S.telemetry now forwards to the Memda telemetry
// pipeline behind the repair bridge, the funnel keys upgrade_* steps by the offered version, and
// every payload says whether it came from an owner machine.
//
// This file pins the forwarder itself (lib/ctm-telemetry-forward.js). The real
// POST /api/updates/telemetry route lives in tests-integration/api-restart-requester.test.js (the
// worktrees-route host); the Memda half — the funnel keyed by version and the payload's profile —
// is asserted against the real module in the Memda project's telemetry-cli-lifecycle test.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createCtmTelemetryForward } = require('../lib/ctm-telemetry-forward');

function recordingMemdaTelemetry() {
  const calls = [];
  return {
    calls,
    track: (event, props) => calls.push(['track', event, props]),
    trackFunnelStep: (step, options) => calls.push(['funnel', step, options]),
    flush: async () => { calls.push(['flush']); },
  };
}

test('the forwarder never throws, and stays a no-op when Memda telemetry is unavailable', async () => {
  const errors = [];
  const throwing = createCtmTelemetryForward({
    getTelemetry: () => ({
      track() { throw new Error('track boom'); },
      trackFunnelStep() { throw new Error('funnel boom'); },
      flush() { return Promise.reject(new Error('flush boom')); },
    }),
    onError: (label) => errors.push(label),
  });
  assert.doesNotThrow(() => throwing.track('ctm_update_check_started', {}));
  assert.doesNotThrow(() => throwing.trackFunnelStep('upgrade_prompt_shown', { latest: '1.0.0' }));
  await throwing.flush();
  assert.deepEqual(errors.sort(), ['flush', 'trackFunnelStep', 'track'].sort());

  const unresolvable = createCtmTelemetryForward({ getTelemetry: () => { throw new Error('load failed'); }, onError: () => {} });
  assert.doesNotThrow(() => unresolvable.track('ctm_update_check_started', {}));
  await unresolvable.flush();
  const absent = createCtmTelemetryForward({ getTelemetry: () => null });
  assert.doesNotThrow(() => { absent.track('x'); absent.trackFunnelStep('boot'); absent.start(); });
  await absent.stop();
});

test('track buffers and flushes once on a debounce; start/stop own only the periodic flush timer', async () => {
  const calls = [];
  const timers = [];
  const intervals = [];
  const fake = {
    track: (event) => calls.push(`track:${event}`),
    flush: async () => { calls.push('flush'); },
    start: () => calls.push('memda-start'),
    stop: () => calls.push('memda-stop'),
  };
  const forward = createCtmTelemetryForward({
    getTelemetry: () => fake,
    setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    setIntervalTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; intervals.push(t); return t; },
    clearIntervalTimer: (t) => { t.cleared = true; },
  });
  forward.track('ctm_update_a'); forward.track('ctm_update_b'); forward.track('ctm_update_c');
  assert.equal(timers.length, 1, 'three events, one pending flush');
  assert.deepEqual(calls, ['track:ctm_update_a', 'track:ctm_update_b', 'track:ctm_update_c']);
  timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.slice(3), ['flush']);

  forward.start(); forward.start();
  assert.equal(intervals.length, 1);
  await forward.stop();
  assert.equal(intervals[0].cleared, true);
  assert.equal(calls.includes('memda-start') || calls.includes('memda-stop'), false,
    "never Memda's own start/stop (that would drain the installer lifecycle file from CTM)");
});

test('only the update funnel is forwarded; resume metrics and other CTM events stay local', async () => {
  const memda = recordingMemdaTelemetry();
  const timers = [];
  const forward = createCtmTelemetryForward({
    getTelemetry: () => memda,
    setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; },
    clearTimer: () => {},
  });
  // Every shipped resume beacon metric (diagnostics.js tracks metric.metric), plus other local events.
  const { METRICS: RESUME_METRICS } = require('../lib/resume-client-metrics');
  assert.ok(RESUME_METRICS.size > 0);
  for (const metric of RESUME_METRICS) forward.track(metric, { sessionId: 's1', ms: 42 });
  forward.track('ctm_session', { type: 'shell' });
  forward.track('memda_spawn', { pid: 1 });
  forward.track(undefined);
  assert.deepEqual(memda.calls, [], 'nothing outside the update funnel reaches Memda telemetry');
  assert.equal(timers.length, 0, 'a dropped event does not even schedule a flush');

  forward.track('ctm_update_ui_prompt_shown', { surface: 'banner' });
  forward.trackFunnelStep('upgrade_prompt_shown', { latest: '0.10.8' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(memda.calls, [
    ['track', 'ctm_update_ui_prompt_shown', { surface: 'banner' }],
    ['funnel', 'upgrade_prompt_shown', { latest: '0.10.8' }],
    ['flush'],
  ]);
});

'use strict';

// Pure-logic unit coverage for the flow-control (backpressure) decision modules:
//   - lib/flow-control.js          (server: gen guard, pause cover, watchdog cap)
//   - public/js/flow-control-policy.js (client: watermark pause/resume decision)
// The thin PTY-pause/resume wiring is covered by tests/flow-handle.test.js (real
// handleFlow sliced from server.js) and tests/session-host-manager.test.js (real
// IPC pause/resume), and end-to-end by tests/rendering/scenarios/flow-control.spec.js.

const { test } = require('node:test');
const assert = require('node:assert');

const flow = require('../lib/flow-control');
const policy = require('../public/js/flow-control-policy');

test('flowControlEnabled: default on, opt-out only with exact "0"', () => {
  assert.equal(flow.flowControlEnabled({}), true);
  assert.equal(flow.flowControlEnabled({ CTM_FLOW_CONTROL: '1' }), true);
  assert.equal(flow.flowControlEnabled({ CTM_FLOW_CONTROL: 'off' }), true);
  assert.equal(flow.flowControlEnabled({ CTM_FLOW_CONTROL: '0' }), false);
});

test('maxPauseMs: default 5000, positive override wins, junk ignored', () => {
  assert.equal(flow.maxPauseMs({}), 5000);
  assert.equal(flow.maxPauseMs({ CTM_FLOW_MAX_PAUSE_MS: '1200' }), 1200);
  assert.equal(flow.maxPauseMs({ CTM_FLOW_MAX_PAUSE_MS: '0' }), 5000);
  assert.equal(flow.maxPauseMs({ CTM_FLOW_MAX_PAUSE_MS: '-3' }), 5000);
  assert.equal(flow.maxPauseMs({ CTM_FLOW_MAX_PAUSE_MS: 'abc' }), 5000);
});

test('flowGenAccept: strictly increasing — a stale resume cannot cancel a fresh pause', () => {
  assert.equal(flow.flowGenAccept(0, 1), true);
  assert.equal(flow.flowGenAccept(5, 6), true);
  assert.equal(flow.flowGenAccept(5, 5), false); // equal = stale
  assert.equal(flow.flowGenAccept(5, 4), false); // older = stale
  assert.equal(flow.flowGenAccept(undefined, 1), true);
});

test('shouldPausePty: pause only when the pauser set covers every raw consumer', () => {
  assert.equal(flow.shouldPausePty(0, 0), false); // no consumers -> never pause
  assert.equal(flow.shouldPausePty(1, 0), false); // no consumer to protect
  assert.equal(flow.shouldPausePty(1, 1), true);  // sole consumer saturated
  assert.equal(flow.shouldPausePty(1, 2), false); // a second fast viewer is clear
  assert.equal(flow.shouldPausePty(2, 2), true);  // both saturated
});

test('client policy: crosses HIGH to pause, drains below LOW to resume, hysteresis between', () => {
  const HIGH = policy.DEFAULTS.highWatermark;
  const LOW = policy.DEFAULTS.lowWatermark;
  // Below high while not paused -> nothing.
  assert.equal(policy.decide({ pendingBytes: HIGH - 1, paused: false }), 'none');
  // At/over high -> pause.
  assert.equal(policy.decide({ pendingBytes: HIGH, paused: false }), 'pause');
  // Already paused, still draining (between low and high) -> hold paused.
  assert.equal(policy.decide({ pendingBytes: LOW + 1, paused: true }), 'none');
  // Drained to/under low -> resume.
  assert.equal(policy.decide({ pendingBytes: LOW, paused: true }), 'resume');
  // Not paused and under low -> nothing.
  assert.equal(policy.decide({ pendingBytes: LOW, paused: false }), 'none');
});

test('client policy: interactiveRecent suppresses a NEW pause but never an in-flight resume', () => {
  const HIGH = policy.DEFAULTS.highWatermark;
  const LOW = policy.DEFAULTS.lowWatermark;
  // A redraw burst right after typing must not throttle echo.
  assert.equal(policy.decide({ pendingBytes: HIGH + 5000, paused: false, interactiveRecent: true }), 'none');
  // But if we are already paused, draining still resumes regardless of typing.
  assert.equal(policy.decide({ pendingBytes: LOW, paused: true, interactiveRecent: true }), 'resume');
});

test('client policy: watermark overrides are honored', () => {
  assert.equal(policy.decide({ pendingBytes: 100, paused: false, highWatermark: 100 }), 'pause');
  assert.equal(policy.decide({ pendingBytes: 10, paused: true, lowWatermark: 10 }), 'resume');
});

'use strict';

// Pure (no-DOM) logic backing the liveness WORK-bar line, the
// "Session interrupted" stranded-queue-item decision, and the out-of-band
// notification eligibility decision. Same seam as
// tests/memda-terminal-presentation.test.js — memda-session.js is an IIFE
// (not Node-requireable), loaded under vm with DOM stubs, read back through
// the _*ForTest hooks on the public API.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function loadMemdaSession() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const docStub = new Proxy({}, { get: () => noopProxy });
  const sandbox = {
    window: {}, document: docStub, navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (s) => s, DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

const WS = loadMemdaSession();

// ------------------------------------------------------- elapsed/ago

test('_formatElapsedClockForTest: seconds-only under a minute, "Nm Ss" past it', () => {
  assert.equal(WS._formatElapsedClockForTest(0), '0s');
  assert.equal(WS._formatElapsedClockForTest(45000), '45s');
  assert.equal(WS._formatElapsedClockForTest(59000), '59s');
  assert.equal(WS._formatElapsedClockForTest(60000), '1m 0s');
  assert.equal(WS._formatElapsedClockForTest(192000), '3m 12s'); // Codex mockup: "3m 12s"
});

test('_formatAgoClockForTest: seconds/minutes/hours, no seconds suffix past a minute', () => {
  assert.equal(WS._formatAgoClockForTest(8000), '8s');
  assert.equal(WS._formatAgoClockForTest(59000), '59s');
  assert.equal(WS._formatAgoClockForTest(60000), '1m');
  assert.equal(WS._formatAgoClockForTest(59 * 60000), '59m');
  assert.equal(WS._formatAgoClockForTest(60 * 60000), '1h');
});

// ------------------------------------------------------- WORK card line

test('_workLivenessLineForTest: null with no turnStartedAt (not generating)', () => {
  assert.equal(WS._workLivenessLineForTest(null, 1000), null);
  assert.equal(WS._workLivenessLineForTest({}, 1000), null);
});

test('_workLivenessLineForTest: elapsed only, no last-activity yet', () => {
  const now = 200000;
  const line = WS._workLivenessLineForTest({ turnStartedAt: now - 5000 }, now);
  assert.equal(line, 'Working · 5s');
});

test('_workLivenessLineForTest: matches the mockup shape', () => {
  const now = 1000000;
  const line = WS._workLivenessLineForTest({
    turnStartedAt: now - 192000, // 3m 12s
    lastActivityAt: now - 8000,  // 8s ago
    lastActivityLabel: 'read_file api-prompts.js',
  }, now);
  assert.equal(line, 'Working · 3m 12s · last activity 8s ago (read_file api-prompts.js)');
});

test('_workLivenessLineForTest: last-activity without a tool label omits the parens', () => {
  const now = 100000;
  const line = WS._workLivenessLineForTest({ turnStartedAt: now - 3000, lastActivityAt: now - 1000 }, now);
  assert.equal(line, 'Working · 3s · last activity 1s ago');
});

test('_workLivenessLineForTest: permission park freezes active time and uses paused copy', () => {
  const line = WS._workLivenessLineForTest({
    turnStartedAt: 1000,
    executionPhase: 'awaiting_permission',
    activeElapsedMs: 192000,
    requestedAtMs: 900000,
  }, 1000000);
  assert.equal(line, 'Awaiting your approval · execution paused at 3m 12s');
});

test('_workDrawerLivenessLineForTest: quiet active work is explicit about continued runtime state', () => {
  const now = 1_000_000;
  const line = WS._workDrawerLivenessLineForTest({
    isGenerating: true,
    turnStartedAt: now - 258_000,
    lastActivityAt: now - 120_000,
    lastActivityLabel: 'run_shell',
  }, now);
  assert.equal(line, 'Still running · 4m 18s · last activity 2m ago (run_shell)');
});

test('_workDrawerLivenessLineForTest: approval and stale transport have truthful distinct copy', () => {
  const now = 1_000_000;
  assert.equal(WS._workDrawerLivenessLineForTest({
    isGenerating: true,
    turnStartedAt: now - 258_000,
    executionPhase: 'awaiting_permission',
    activeElapsedMs: 72_000,
  }, now), 'Awaiting your approval · execution paused at 1m 12s');
  assert.equal(WS._workDrawerLivenessLineForTest({
    isGenerating: true,
    streamStale: true,
    turnStartedAt: now - 258_000,
  }, now), 'Live updates delayed · resyncing');
  assert.equal(WS._workDrawerLivenessLineForTest({ isGenerating: false }, now), null);
});

// ------------------------------------------------------- Retry line

test('_retryLivenessLineForTest: null when there is no retry in flight', () => {
  assert.equal(WS._retryLivenessLineForTest(null), null);
});

test('_retryLivenessLineForTest: prefers the server-composed message verbatim (never rebuilt)', () => {
  const line = WS._retryLivenessLineForTest({
    message: 'Reconnecting… 1/4 (provider MEMDA_STREAM_STALL)',
    attempt: 1, stepMax: 4,
  });
  assert.equal(line, 'Reconnecting… 1/4 (provider MEMDA_STREAM_STALL)');
});

test('_retryLivenessLineForTest: falls back to attempt/stepMax, then a bare ellipsis', () => {
  assert.equal(WS._retryLivenessLineForTest({ attempt: 2, stepMax: 4 }), 'Reconnecting… 2/4');
  assert.equal(WS._retryLivenessLineForTest({}), 'Reconnecting…');
});

test('_retryLivenessLineForTest: adds wait, deadline, run budget, and countdown details when present', () => {
  const now = 1_000_000;
  const line = WS._retryLivenessLineForTest({
    message: 'Reconnecting… 2/4 (provider deadline)',
    attempt: 2,
    stepMax: 4,
    runRetries: 1,
    runMax: 3,
    deadlineMs: 120_000,
    at: now - 7_000,
    nextAttemptAt: now + 3_000,
  }, now);
  assert.equal(
    line,
    'Reconnecting… 2/4 (provider deadline) · waiting 7s · deadline 2m 0s · run retry 1/3 · retry in 3s',
  );
});

test('_recordUnknownProgressEventForTest: retains a bounded diagnostic instead of silently dropping it', () => {
  const ws = {};
  const first = WS._recordUnknownProgressEventForTest(ws, {
    type: 'future_provider_signal',
    timestamp: 123,
  });
  assert.equal(first.type, 'future_provider_signal');
  assert.equal(first.timestamp, 123);
  assert.deepEqual(Array.from(ws._unknownProgressEvents), [first]);

  for (let i = 0; i < 25; i += 1) {
    WS._recordUnknownProgressEventForTest(ws, { type: `unknown_${i}`, timestamp: i });
  }
  assert.equal(ws._unknownProgressEvents.length, 20);
  assert.equal(ws._unknownProgressEvents[0].type, 'unknown_5');
  assert.equal(ws._unknownProgressEvents[19].type, 'unknown_24');
});

// ------------------------------------------------------- Stranded queue

test('_strandedQueueDecisionForTest: no queued items -> never stranded, even with a terminal record', () => {
  assert.equal(WS._strandedQueueDecisionForTest({ status: 'failed', reason: 'provider_error' }, false), false);
});

test('_strandedQueueDecisionForTest: queued items against a completed/absent terminal are NOT stranded', () => {
  assert.equal(WS._strandedQueueDecisionForTest(null, true), false);
  assert.equal(WS._strandedQueueDecisionForTest({ status: 'completed' }, true), false);
});

test('_strandedQueueDecisionForTest: queued items against any non-completed terminal ARE stranded', () => {
  assert.equal(WS._strandedQueueDecisionForTest({ status: 'stopped_user' }, true), true);
  assert.equal(WS._strandedQueueDecisionForTest({ status: 'stopped_early', reason: 'max_turns' }, true), true);
  assert.equal(WS._strandedQueueDecisionForTest({ status: 'failed', reason: 'provider_error' }, true), true);
  assert.equal(WS._strandedQueueDecisionForTest({ status: 'interrupted_infra', detectedBy: 'watchdog' }, true), true);
  // Legacy history (only stopReason, no `terminal.status`) is stranded too.
  assert.equal(WS._strandedQueueDecisionForTest({ stopReason: 'error' }, true), true);
  assert.equal(WS._strandedQueueDecisionForTest({ stopReason: 'cancelled' }, true), true);
});

// ------------------------------------------------------- Notification eligibility

test('_notificationEligibilityForTest: no status (completed/no card) -> never eligible', () => {
  assert.equal(WS._notificationEligibilityForTest({ status: '', documentHidden: true }), false);
});

test('_notificationEligibilityForTest: never fires while the tab is visible', () => {
  assert.equal(WS._notificationEligibilityForTest({ status: 'failed', documentHidden: false }), false);
});

test('_notificationEligibilityForTest: never fires with notifications denied', () => {
  assert.equal(WS._notificationEligibilityForTest({ status: 'failed', documentHidden: true, permissionDenied: true }), false);
});

test('_notificationEligibilityForTest: eligible when hidden + a needs-you status + permission not denied', () => {
  assert.equal(WS._notificationEligibilityForTest({ status: 'stopped_user', documentHidden: true }), true);
  assert.equal(WS._notificationEligibilityForTest({ status: 'stopped_early', documentHidden: true }), true);
  assert.equal(WS._notificationEligibilityForTest({ status: 'failed', documentHidden: true }), true);
  assert.equal(WS._notificationEligibilityForTest({ status: 'interrupted_infra', documentHidden: true }), true);
});

test('_notificationEligibilityForTest: rate-limited to one per session per 5 minutes', () => {
  const now = 1000000;
  const opts = { status: 'failed', documentHidden: true, lastNotifiedAt: now - 60000, now };
  assert.equal(WS._notificationEligibilityForTest(opts), false); // 1 minute ago -> still within 5m
  assert.equal(WS._notificationEligibilityForTest({ ...opts, lastNotifiedAt: now - (5 * 60000 + 1) }), true); // just past 5m
});

test('_notificationEligibilityForTest: rate limit is overridable (e.g. for tests that need a tighter/looser window)', () => {
  const now = 1000000;
  assert.equal(WS._notificationEligibilityForTest({
    status: 'failed', documentHidden: true, lastNotifiedAt: now - 2000, now, rateLimitMs: 1000,
  }), true);
});

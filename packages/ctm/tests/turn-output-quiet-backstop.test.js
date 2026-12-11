'use strict';
// Source-side "generating that never ends" backstop. turnOutputQuietBackstopDecision is the
// pure decision behind the server timer that emits an authoritative working:false when an
// open turn has produced no terminal output past the window (the codex approval / Trusted-
// Access wedge). server.js owns the actual timer + broadcast; this pins the decision logic.
const { test } = require('node:test');
const assert = require('node:assert');
const {
  turnOutputQuietBackstopDecision,
  TURN_OUTPUT_QUIET_BACKSTOP_MS,
} = require('../lib/turn-output-quiet-backstop');
const { evaluateTurnStall } = require('../lib/turn-stall-policy');
const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');

const WINDOW = TURN_OUTPUT_QUIET_BACKSTOP_MS;
const base = {
  enabled: true,
  hasLifecycle: true,
  isMemda: false,
  activeTurnOpen: true,
  waitingForInput: false,
  exited: false,
  intentionalKill: false,
  now: 1_000_000_000_000,
};

test('fires when an open turn has been output-silent past the window', () => {
  const d = turnOutputQuietBackstopDecision({
    ...base,
    lastLivenessAt: base.now - WINDOW - 1,
  });
  assert.strictEqual(d.action, 'fire');
});

test('fires exactly at the window boundary', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, lastLivenessAt: base.now - WINDOW });
  assert.strictEqual(d.action, 'fire');
});

test('rearms (does not fire) while still within the window', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, lastLivenessAt: base.now - (WINDOW - 60_000) });
  assert.strictEqual(d.action, 'rearm');
  assert.strictEqual(d.remainingMs, 60_000);
});

test('rearm remaining is floored so the timer never busy-loops', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, lastLivenessAt: base.now - (WINDOW - 10) });
  assert.strictEqual(d.action, 'rearm');
  assert.ok(d.remainingMs >= 250);
});

test('no liveness stamp at all is treated as fully quiet → fire', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, lastLivenessAt: 0 });
  assert.strictEqual(d.action, 'fire');
});

test('a future-dated liveness stamp (clock skew) rearms, never a spurious fire', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, lastLivenessAt: base.now + 5_000 });
  assert.strictEqual(d.action, 'rearm');
  assert.ok(d.remainingMs > WINDOW);
});

test('memda sessions are excluded (explicit turn lifecycle, long silent LLM calls are normal)', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, isMemda: true, lastLivenessAt: base.now - WINDOW - 1 });
  assert.strictEqual(d.action, 'skip');
});

test('sessions without active-turn lifecycle (shells) are excluded', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, hasLifecycle: false, lastLivenessAt: base.now - WINDOW - 1 });
  assert.strictEqual(d.action, 'skip');
});

test('a closed turn is a skip (nothing to gate)', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, activeTurnOpen: false, lastLivenessAt: base.now - WINDOW - 1 });
  assert.strictEqual(d.action, 'skip');
});

test('a waiting-for-input turn is a skip (the approval path already owns it)', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, waitingForInput: true, lastLivenessAt: base.now - WINDOW - 1 });
  assert.strictEqual(d.action, 'skip');
});

test('an exited / intentionally-killed session is a skip', () => {
  assert.strictEqual(
    turnOutputQuietBackstopDecision({ ...base, exited: true, lastLivenessAt: base.now - WINDOW - 1 }).action,
    'skip',
  );
  assert.strictEqual(
    turnOutputQuietBackstopDecision({ ...base, intentionalKill: true, lastLivenessAt: base.now - WINDOW - 1 }).action,
    'skip',
  );
});

test('disabled flag is a skip even when fully quiet', () => {
  const d = turnOutputQuietBackstopDecision({ ...base, enabled: false, lastLivenessAt: 0 });
  assert.strictEqual(d.action, 'skip');
});

test('a custom (shorter) window is honored', () => {
  const win = 60_000;
  assert.strictEqual(
    turnOutputQuietBackstopDecision({ ...base, windowMs: win, lastLivenessAt: base.now - win }).action,
    'fire',
  );
  assert.strictEqual(
    turnOutputQuietBackstopDecision({ ...base, windowMs: win, lastLivenessAt: base.now - (win - 5_000) }).action,
    'rearm',
  );
});

test('omitted args default safely to skip (no throw)', () => {
  assert.strictEqual(turnOutputQuietBackstopDecision().action, 'skip');
  assert.strictEqual(turnOutputQuietBackstopDecision({}).action, 'skip');
});

// The stall decision lives in the ledger. The pure decision above
// is its input; these assert the LEDGER transitions (running -> stalled -> running -> stalled) that the
// backstop timer merely surfaces, with no _activeTurnOpen / _turnStalledAt field involved.
test('evaluateTurnStall: lastCpuActiveAt is liveness (rearm) and sets the quiet clock when stalling', () => {
  const now = base.now;
  const quietFor = (ms) => ({ now, turnOpenAt: now - ms, lastPtyAt: 0, lastHookAt: now - ms, processAlive: true, thresholdMs: WINDOW });
  assert.strictEqual(evaluateTurnStall(quietFor(WINDOW + 1)).action, 'stall');
  assert.strictEqual(evaluateTurnStall({ ...quietFor(WINDOW + 1), lastCpuActiveAt: now - 10_000 }).action, 'rearm');
  const stalled = evaluateTurnStall({ ...quietFor(WINDOW * 3), lastCpuActiveAt: now - WINDOW - 5 });
  assert.strictEqual(stalled.action, 'stall');
  assert.strictEqual(stalled.quietMs, WINDOW + 5, 'quiet is measured from the newest liveness, the cpu sample');
});

test('ledger: an open authoritative turn stalls at stallMs, cpu-active evidence un-stalls it, and it stalls again stallMs after the last cpu sample', () => {
  const T0 = 2_000_000_000_000;
  const transitions = [];
  const ledger = new SessionStatusLedger({
    sessionId: 's', providerId: 'claude-code', now: T0 - 1000,
    onTransition: (prev, next) => transitions.push(`${prev.status}>${next.status}`),
  });
  const stallMs = ledger.policy.stallMs;
  ledger.record(EVIDENCE.AGENT_TURN_START, { at: T0, source: 'hook-start' });
  assert.strictEqual(ledger.verdict(T0 + stallMs - 1).status, 'running');
  assert.strictEqual(ledger.verdict(T0 + stallMs).status, 'stalled');
  ledger.record(EVIDENCE.PROCESS_CPU_ACTIVE, { at: T0 + stallMs + 1000, source: 'process:cpu-active' });
  assert.strictEqual(ledger.verdict(T0 + stallMs + 1000).status, 'running');
  assert.strictEqual(ledger.verdict(T0 + 2 * stallMs + 999).status, 'running');
  assert.strictEqual(ledger.verdict(T0 + 2 * stallMs + 1000).status, 'stalled');
  assert.ok(transitions.includes('stalled>running'), `un-stall is a recorded transition: ${transitions}`);
  ledger.record(EVIDENCE.AGENT_TURN_END, { at: T0 + 2 * stallMs + 2000, source: 'hook-stop' });
  assert.strictEqual(ledger.verdict(T0 + 2 * stallMs + 2000).status, 'idle', 'only an agent close ends the turn');
});

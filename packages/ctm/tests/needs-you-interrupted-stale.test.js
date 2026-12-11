'use strict';
// Regression: a session interrupted mid-turn at a CTM restart latches `_waitingForInputReason =
// 'interrupted'`, and _isServerWaitingForInput used to short-circuit it to waiting_input FOREVER
// (the 30-min staleness aging sat below the interrupted branch, so it never applied) — so a stale
// interruption kept outranking actively-worked sessions.
//
// Fix: the interrupted branch now ages out after RESTORE_INTERRUPTION_STALE_MS (2h) — a stale
// interruption the user never acted on demotes to idle (the interruption record is preserved).
// These pin the decision against the real function bodies sliced out of server.js — no live boot.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');


const HOUR = 60 * 60 * 1000;
const NOW = 10 * HOUR;

function loadWaiting(overrides = {}) {
  const names = [
    '_isRestoreInterruptedSession',
    '_restoreInterruptionWaitingMessage',
    '_markRestoreInterruptionWaiting',
    '_clearRestoreInterruption',
    '_isServerWaitingForInput',
  ];
  const body = names.map((n) => extractFunctionSource(server, n, { kind: 'function' }).text).join('\n');
  const ctx = Object.assign({
    console,
    process: { env: {} },
    RESTORE_INTERRUPTION_STALE_MS: 2 * HOUR,
    NON_BLOCKING_WAITING_INPUT_STALE_MS: 30 * 60 * 1000,
    idleNotifyState: new Map(),
    recordSessionDiagnostic: () => {},
    _recordStatusEvidence: () => null, // ledger wait recording is covered by status-hook-routes
    _recordWaitCleared: () => null, // ledger wait clears are covered by status-wait-parity
    STATUS_EVIDENCE: { AGENT_WAITING: 'agent:waiting' },
    telemetry: { track: () => {} },
    _providerIdFromCmd: () => '',
    _standupIsBlockingWaitingReason: (r) => r === 'approval' || r === 'choice' || r === 'plan',
    _standupHasRecentNonResolvingInput: () => false,
    _sessionHasPendingScheduledWake: () => false,
    _serverObservedTimeMs: (v) => Number(v) || 0,
    _clearServerWaitingForInput: () => {},
  }, overrides);
  vm.runInNewContext(body + '\nthis._fn = _isServerWaitingForInput;', ctx);
  return ctx._fn;
}

test('fresh interruption (observed 1m ago) ⇒ waiting (Needs You), not cleared', () => {
  const waiting = loadWaiting();
  const s = { id: 's1', _restoreInterruption: { interrupted: true, observedAt: NOW - 60_000 } };
  assert.strictEqual(waiting('s1', s, NOW), true);
  assert.ok(!s._restoreInterruptionClearedAt, 'a fresh interruption is not aged out');
  assert.strictEqual(s._waitingForInputReason, 'interrupted');
});

test('stale interruption (observed 3h ago) ⇒ NOT waiting, cleared as stale', () => {
  const waiting = loadWaiting();
  // Mirror reality: a session marked interrupted while fresh carries the reason + waiting flag.
  const s = {
    id: 's2',
    _restoreInterruption: { interrupted: true, observedAt: NOW - 3 * HOUR },
    _waitingForInput: true,
    _waitingForInputReason: 'interrupted',
    _waitingForInputAt: NOW - 3 * HOUR,
  };
  assert.strictEqual(waiting('s2', s, NOW), false);
  assert.ok(s._restoreInterruptionClearedAt, 'stale interruption is cleared');
  assert.strictEqual(s._waitingForInput, false);
  assert.strictEqual(s._waitingForInputReason, '');
});

test('stale interruption ages from markedAt when observedAt is absent', () => {
  const waiting = loadWaiting();
  const s = { id: 's3', _restoreInterruption: { interrupted: true }, _restoreInterruptionMarkedAt: NOW - 3 * HOUR };
  assert.strictEqual(waiting('s3', s, NOW), false);
  assert.ok(s._restoreInterruptionClearedAt, 'stale interruption cleared via markedAt');
});

test('interruption just under the 2h window still shows Needs You', () => {
  const waiting = loadWaiting();
  const s = { id: 's4', _restoreInterruption: { interrupted: true, observedAt: NOW - (2 * HOUR - 60_000) } };
  assert.strictEqual(waiting('s4', s, NOW), true);
  assert.ok(!s._restoreInterruptionClearedAt);
});

test('control: a NON-interrupted fresh non-blocking wait is unchanged (still waiting)', () => {
  const waiting = loadWaiting();
  const s = { id: 's5', _waitingForInput: true, _waitingForInputReason: 'input', _waitingForInputAt: NOW - 1000 };
  assert.strictEqual(waiting('s5', s, NOW), true);
});

test('control: a NON-interrupted STALE (>30m) non-blocking wait still ages out', () => {
  let cleared = false;
  const waiting = loadWaiting({ _clearServerWaitingForInput: () => { cleared = true; } });
  const s = { id: 's6', _waitingForInput: true, _waitingForInputReason: 'input', _waitingForInputAt: NOW - 31 * 60 * 1000 };
  assert.strictEqual(waiting('s6', s, NOW), false);
  assert.ok(cleared, 'the existing 30-min non-blocking staleness path still fires');
});

test('control: an already-cleared interruption is treated as not-interrupted', () => {
  const waiting = loadWaiting();
  const s = { id: 's7', _restoreInterruption: { interrupted: true, observedAt: NOW - 60_000 }, _restoreInterruptionClearedAt: NOW - 5000 };
  // Not interrupted anymore, no other wait → idle.
  assert.strictEqual(waiting('s7', s, NOW), false);
});

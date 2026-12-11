'use strict';
// Codex resume first-byte watchdog. `codex resume` on a genuinely stuck target (hung CLI,
// blocked auth prompt, etc.) can sit forever producing NOTHING — no bytes, no exit — which used
// to pin the resume-loading overlay until the 10-minute safety cap merely stopped the counter
// without ever telling the user anything actionable. CTM_CODEX_RESUME_FIRSTBYTE_MS (default
// 25000, floor 10000) declares that failed far sooner, with an honest error. It must be a
// strictly "zero bytes at all" check — cancelled by the very first PTY byte (real output), never
// by mere elapsed time on a session that's still genuinely loading.
//
// Same slice-and-vm-sandbox pattern as tests/codex-resume-loading-server.test.js /
// tests/resume-restore-quarantine.test.js: server.js can't be required directly, so pin the
// small pure/stubbable functions by literal source extraction.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const { resumeFirstFrameWatchdogDecision } = require('../lib/resume-firstframe-watchdog');


function load(name, sandbox) {
  // _killSessionProcess: server.js routes every PTY kill through the reason-stamping helper.
  const ctx = Object.assign({ console, process: { env: {} }, _killSessionProcess: (s) => { s && s.ptyProcess && s.ptyProcess.kill(); } }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

// --- provider-neutral first-byte watchdog: env parsing, default, floor ------------------------

test('_resumeFirstByteWatchdogMs: default is 25000ms when unset/invalid', () => {
  const fn = load('_resumeFirstByteWatchdogMs');
  assert.strictEqual(fn(undefined), 25000);
  assert.strictEqual(fn(''), 25000);
  assert.strictEqual(fn('not-a-number'), 25000);
  assert.strictEqual(fn('0'), 25000);
  assert.strictEqual(fn('-5000'), 25000);
});

test('_resumeFirstByteWatchdogMs: honors a valid env override above the floor', () => {
  const fn = load('_resumeFirstByteWatchdogMs');
  assert.strictEqual(fn('60000'), 60000);
  assert.strictEqual(fn(15000), 15000);
});

test('_resumeFirstByteWatchdogMs: floors at 10000ms even if the env asks for less', () => {
  const fn = load('_resumeFirstByteWatchdogMs');
  assert.strictEqual(fn('1'), 10000);
  assert.strictEqual(fn('9999'), 10000);
  assert.strictEqual(fn('10000'), 10000);
  assert.strictEqual(fn('10001'), 10001);
});

// --- _fireCodexResumeFirstByteWatchdog --------------------------------------------------------

function loadFire(sandboxOverrides) {
  return load('_fireResumeFirstByteWatchdog', Object.assign({
    getSessionResumeBlocked: () => null,
    getAgentCapabilities: () => ({ label: 'Codex' }),
    _logResumeOutcome: () => {},
    _blockResumeAttempt: () => {},
  }, sandboxOverrides || {}));
}

test('watchdog fire: still resume-loading declares an honest provider-neutral error and kills the attempt', () => {
  const calls = { block: [], killed: 0 };
  const fire = loadFire({
    _blockResumeAttempt: (_session, code, message, detail) => calls.block.push({ code, message, detail }),
  });
  const session = { id: 'sess-x', _resumeLoading: true, _resumeAgentType: 'codex', ptyProcess: { kill() { calls.killed++; } } };
  fire(session, 'sess-x');
  assert.strictEqual(calls.block.length, 1);
  assert.strictEqual(calls.block[0].code, 'resume_no_output');
  assert.match(calls.block[0].message, /Codex did not respond/);
  assert.strictEqual(calls.killed, 1);
});

test('watchdog fire: surfaces a known resume_blocked reason instead of the generic code', () => {
  const calls = [];
  const fire = loadFire({
    getSessionResumeBlocked: () => ({ code: 'missing_codex_rollout', message: 'rollout gone' }),
    _blockResumeAttempt: (_session, code, message) => calls.push({ code, message }),
  });
  fire({ id: 'sess-y', _resumeLoading: true, _resumeAgentType: 'codex' }, 'sess-y');
  assert.strictEqual(calls[0].code, 'missing_codex_rollout');
  assert.strictEqual(calls[0].message, 'rollout gone');
});

test('watchdog fire: a no-op session (null / missing) never touches clear or broadcast', () => {
  const calls = { block: 0 };
  const fire = loadFire({
    _blockResumeAttempt: () => { calls.block++; },
  });
  fire(null, 'sess-z');
  assert.strictEqual(calls.block, 0);
});

// Cancellation semantics: the REAL cancellation happens via clearTimeout on the raw PTY onData
// hook in server.js (any byte at all clears session._resumeFirstByteWatchdogTimer before this
// function could ever run). What this function itself must guarantee is that if the timer body
// somehow still runs after the session was already cleared by real output (a first-output /
// first-frame clear, or a pty-exit clear), firing is a pure no-op — it must never blow away a
// legitimately-loaded session's state or send a spurious error after the fact.
test('watchdog fire: is a no-op once resumeLoading was already cleared by real output (cancelled-in-spirit)', () => {
  const calls = { block: 0 };
  const fire = loadFire({
    _blockResumeAttempt: () => { calls.block++; },
  });
  // Mirrors: first PTY byte arrived -> onData cleared the watchdog timer AND (via the existing
  // activity/frame hooks) session._resumeLoading is already false by the time this runs.
  const session = { id: 'sess-w', _resumeLoading: false };
  fire(session, 'sess-w');
  assert.strictEqual(calls.block, 0, 'must not block a session that already loaded');
});

// End-to-end timing: prove the "fires after real, no-output silence" and "a real timer
// cancellation prevents any callback body from ever running" behaviors together, using actual
// (short) timers rather than asserting on internals.
test('end-to-end: a scheduled watchdog timer fires and reports failure when nothing cancels it', async () => {
  const events = [];
  const fire = loadFire({
    _blockResumeAttempt: (_session, code) => events.push(['block', code]),
  });
  const session = { id: 'e2e-1', _resumeLoading: true, _resumeAgentType: 'codex' };
  await new Promise((resolve) => {
    const timer = setTimeout(() => { fire(session, session.id); resolve(); }, 15);
    session._resumeFirstByteWatchdogTimer = timer;
  });
  assert.deepStrictEqual(events, [['block', 'resume_no_output']]);
});

test('end-to-end: cancelling the timer (simulating the first PTY byte) means the callback never runs', async (t) => {
  // FAKE: the fake clock is advanced past the cancelled deadline, so the empty event list
  // is a fact about the cancellation, not about a real delay outrunning the callback.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const fire = loadFire({
    _blockResumeAttempt: () => events.push('block'),
  });
  const session = { id: 'e2e-2', _resumeLoading: true };
  session._resumeFirstByteWatchdogTimer = setTimeout(() => { fire(session, session.id); }, 30);
  // "First byte arrives" at 10ms — mirrors the onData hook's clearTimeout of the SAME timer
  // handle server.js stores on the session.
  t.mock.timers.tick(10);
  clearTimeout(session._resumeFirstByteWatchdogTimer);
  session._resumeFirstByteWatchdogTimer = null;
  // Tick past the original 30ms deadline to prove the callback truly never fires.
  t.mock.timers.tick(40);
  assert.deepStrictEqual(events, [], 'the cancelled watchdog must never invoke its callback body');
});

test('first-frame watchdog blocks and kills a frame-capable resume gone SILENT (RESUME_WATCHDOG_KILL=1 restore)', () => {
  const calls = { blocked: [], killed: 0 };
  const fire = load('_fireResumeFirstFrameWatchdog', {
    resumeFirstFrameWatchdogDecision,
    RESUME_FIRSTFRAME_MS: 120000,
    // Bytes flowed (this watchdog only ever arms after a real byte), so the DEFAULT outcome
    // is now a downgrade, not a kill (see the dedicated test below). RESUME_WATCHDOG_KILL_ENABLED:
    // true pins that an operator can still restore the old kill behavior.
    RESUME_WATCHDOG_KILL_ENABLED: true,
    _providerResumeRequiresRenderedFrame: () => true,
    getAgentCapabilities: () => ({ label: 'Claude Code' }),
    resumeFailureDetail: () => 'startup warning then silence',
    _logResumeOutcome() {},
    clearTimeout() {},
    _blockResumeAttempt: (_session, code, message, detail) => {
      calls.blocked.push({ code, message, detail });
    },
  });
  const session = {
    id: 'frame-timeout',
    _resumeLoading: true,
    _resumeAgentType: 'claude',
    _resumeAttemptOutput: 'raw output',
    // Last byte landed a full window+ ago → genuinely stalled, not a live replay.
    _resumeLoadingLastOutputAt: Date.now() - 130000,
    ptyProcess: { kill() { calls.killed += 1; } },
  };
  fire(session, session.id);
  assert.deepStrictEqual(calls.blocked, [{
    code: 'resume_no_frame',
    message: 'Claude Code is producing output but never painted its screen.',
    detail: 'startup warning then silence',
  }]);
  assert.strictEqual(calls.killed, 1);
});

test('first-frame watchdog DOWNGRADES (default): marks slow, reschedules, never kills a byte-producing stall', () => {
  const calls = { blocked: 0, killed: 0, downgraded: [], rescheduled: 0 };
  const fire = load('_fireResumeFirstFrameWatchdog', {
    resumeFirstFrameWatchdogDecision,
    RESUME_FIRSTFRAME_MS: 120000,
    RESUME_WATCHDOG_KILL_ENABLED: false,
    _providerResumeRequiresRenderedFrame: () => true,
    getAgentCapabilities: () => ({ label: 'Claude Code' }),
    resumeFailureDetail: () => 'startup warning then silence',
    _logResumeOutcome() {},
    clearTimeout() {},
    setTimeout: () => { calls.rescheduled += 1; return { _t: 1 }; },
    _downgradeResumeAttempt: (_session, code, quietMs) => { calls.downgraded.push({ code, quietMs }); },
    _blockResumeAttempt: () => { calls.blocked += 1; },
  });
  const session = {
    id: 'frame-timeout-downgrade',
    _resumeLoading: true,
    _resumeAgentType: 'claude',
    _resumeAttemptOutput: 'raw output',
    _resumeLoadingLastOutputAt: Date.now() - 130000,
    ptyProcess: { kill() { calls.killed += 1; } },
  };
  fire(session, session.id);
  assert.strictEqual(calls.blocked, 0, 'must not block');
  assert.strictEqual(calls.killed, 0, 'must not kill');
  assert.strictEqual(calls.downgraded.length, 1);
  assert.strictEqual(calls.downgraded[0].code, 'resume_no_frame');
  assert.ok(calls.downgraded[0].quietMs >= 130000);
  assert.strictEqual(calls.rescheduled, 1, 'must keep monitoring instead of abandoning the watchdog');
});

test('first-frame watchdog REARMS (never kills) a resume still streaming its transcript replay', () => {
  const calls = { blocked: 0, killed: 0, rescheduled: 0 };
  const fire = load('_fireResumeFirstFrameWatchdog', {
    resumeFirstFrameWatchdogDecision,
    RESUME_FIRSTFRAME_MS: 120000,
    _providerResumeRequiresRenderedFrame: () => true,
    getAgentCapabilities: () => ({ label: 'Claude Code' }),
    resumeFailureDetail: () => 'still replaying',
    _logResumeOutcome() {},
    clearTimeout() {},
    setTimeout: () => { calls.rescheduled += 1; return { _t: 1 }; },
    _blockResumeAttempt: () => { calls.blocked += 1; },
  });
  const session = {
    id: 'still-streaming',
    _resumeLoading: true,
    _resumeAgentType: 'claude',
    // Bytes flowed 200ms ago — a healthy, large replay. Must NOT be killed.
    _resumeLoadingLastOutputAt: Date.now() - 200,
    ptyProcess: { kill() { calls.killed += 1; } },
  };
  fire(session, session.id);
  assert.strictEqual(calls.blocked, 0, 'a streaming resume must never be blocked');
  assert.strictEqual(calls.killed, 0, 'a streaming resume must never be killed');
  assert.strictEqual(calls.rescheduled, 1, 'it must reschedule the watchdog instead');
});

test('first-frame watchdog is inert after provider readiness clears the resume hold', () => {
  let blocked = 0;
  const fire = load('_fireResumeFirstFrameWatchdog', {
    resumeFirstFrameWatchdogDecision,
    RESUME_FIRSTFRAME_MS: 120000,
    _providerResumeRequiresRenderedFrame: () => true,
    clearTimeout() {},
    _blockResumeAttempt: () => { blocked += 1; },
  });
  fire({ id: 'ready', _resumeLoading: false }, 'ready');
  assert.strictEqual(blocked, 0);
});

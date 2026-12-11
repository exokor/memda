'use strict';

// A production session ran far past its 10-minute
// safety ceiling because the ceiling was mark-only once the PTY had produced any output --
// every quiet/safety deadline downgraded to a `slow` chip and RE-ARMED itself instead of ever
// reaching a terminal outcome. CTM_RESUME_WATCHDOG_KILL flips this: it stays the same flag, but
// its DEFAULT changes from '=== 1' (kill opt-in) to '!== 0' (kill opt-out) -- matching the repo's
// own default-ON convention used everywhere else in server.js.
//
// This source-pins the real `RESUME_WATCHDOG_KILL_ENABLED` expression AND the real
// `_fireResumeLoadingSafetyTimeout` branch (vm-slice idiom, same as tests/readiness-reconciler-
// hidden.test.js) so a regression in either fails this test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// The flag-default text assertion here (must flip to !== '0', must not regress to
// === '1') is now pinned in lint/source-pins.json (b4-resume-watchdog-kill-default); the
// behavior tests below still drive the REAL extracted expression + function body.

function extractFunctionBody(source, marker) {
  const idx = source.indexOf(marker);
  assert.ok(idx >= 0, `expected to find ${marker} in server.js`);
  const braceStart = source.indexOf('{', source.indexOf(')', idx));
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart + 1, i);
    }
  }
  assert.fail('unbalanced braces while extracting ' + marker);
}

function buildHarness(envValue) {
  const enabledExpr = server.match(/const RESUME_WATCHDOG_KILL_ENABLED = (process\.env\.CTM_RESUME_WATCHDOG_KILL[^;]+);/)[1];
  const body = extractFunctionBody(server, 'function _fireResumeLoadingSafetyTimeout(session) {');

  const calls = { downgrade: [], block: [], killed: false, rearmed: false };
  const fakeEnv = { CTM_RESUME_WATCHDOG_KILL: envValue };
  const _logResumeOutcome = () => {};
  const _downgradeResumeAttempt = (session, code, quietMs) => calls.downgrade.push({ code, quietMs });
  const _blockResumeAttempt = (session, code, message, detail) => calls.block.push({ code, message });
  const getAgentCapabilities = () => ({ label: 'The agent' });
  const resumeFailureDetail = () => '';
  const _providerResumeRequiresRenderedFrame = () => false;
  const _resumeLoadingMaxMs = () => 600000;
  const setTimeout_ = (fn) => { calls.rearmed = true; return { unref: () => {} }; };
  const clearTimeout_ = () => {};
  const Date_ = { now: () => 1_700_000_000_000 };
  // server.js routes every PTY kill through the reason-stamping helper.
  const _killSessionProcess = (s, reason) => { if (s) s._killReason = reason; s && s.ptyProcess && s.ptyProcess.kill(); };

  const fn = new Function(
    'process', 'session',
    'RESUME_WATCHDOG_KILL_ENABLED_UNUSED_PLACEHOLDER',
    '_logResumeOutcome', '_downgradeResumeAttempt', '_blockResumeAttempt',
    'getAgentCapabilities', 'resumeFailureDetail', '_providerResumeRequiresRenderedFrame',
    '_resumeLoadingMaxMs', 'setTimeout', 'clearTimeout', 'Date', '_killSessionProcess',
    `const RESUME_WATCHDOG_KILL_ENABLED = ${enabledExpr};\n${body}`,
  );

  function run(session) {
    session.ptyProcess = session.ptyProcess || { kill: () => { calls.killed = true; } };
    fn(
      { env: fakeEnv }, session, null,
      _logResumeOutcome, _downgradeResumeAttempt, _blockResumeAttempt,
      getAgentCapabilities, resumeFailureDetail, _providerResumeRequiresRenderedFrame,
      _resumeLoadingMaxMs, setTimeout_, clearTimeout_, Date_,
      _killSessionProcess,
    );
  }
  return { run, calls };
}

function quietByteProducingSession() {
  return {
    _resumeLoading: true,
    _resumeFirstByteLoggedAt: 1_699_999_990_000, // a byte DID arrive
    _resumeLoadingLastOutputAt: 1_699_999_990_000,
    _resumeAgentType: 'claude-code',
  };
}

test('GREEN (default, no env var set): a byte-producing quiet resume is TERMINATED, not marked-and-rearmed', () => {
  const { run, calls } = buildHarness(undefined);
  const session = quietByteProducingSession();
  run(session);
  assert.equal(calls.killed, true, 'default behavior must kill the PTY');
  assert.equal(calls.block.length, 1, 'a terminal block outcome must be reported');
  assert.equal(calls.downgrade.length, 0, 'must not downgrade-and-rearm by default');
  assert.equal(calls.rearmed, false, 'must not re-arm the same watchdog forever by default');
});

test('explicit CTM_RESUME_WATCHDOG_KILL=0 restores the old mark-only-forever downgrade', () => {
  const { run, calls } = buildHarness('0');
  const session = quietByteProducingSession();
  run(session);
  assert.equal(calls.killed, false, 'the escape hatch must still exist for an operator who sets =0');
  assert.equal(calls.downgrade.length, 1, 'flag OFF must downgrade instead of terminating');
  assert.equal(calls.rearmed, true, 'flag OFF must keep re-arming, matching the pre-fix contract exactly');
});

test('CTM_RESUME_WATCHDOG_KILL=1 (the old opt-in value) still kills -- no regression for an operator who already set it', () => {
  const { run, calls } = buildHarness('1');
  const session = quietByteProducingSession();
  run(session);
  assert.equal(calls.killed, true);
});

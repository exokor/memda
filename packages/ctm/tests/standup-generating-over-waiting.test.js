'use strict';
// Regression: a Claude (or any non-codex) session that is plainly still working must NOT
// read "Needs You".
//
// The bug: the idle-prompt detector can latch a NON-blocking 'input' wait onto a session
// — e.g. the bare `❯` pattern matching the agent's wrapped PROSE question while a long
// tool/shell runs — and _isServerWaitingForInput keeps it alive for up to 30 minutes. The
// standup live-status verdict (the spine the phase projection seeds) then returned
// 'waiting_input' → phase 'needs_you' for the whole window, because the
// "actively-working overrides a stale non-blocking wait" escape was gated to
// `providerId === 'codex'`. The escape is now provider-agnostic and driven by a fresh
// _lastActivelyGeneratingAt (claude's "esc to interrupt" footer) OR authority-gated PTY
// activity (codex). Status-truth deleted that spine: the verdict tests below now pin the same
// decisions against the ledger (lib/session-status-ledger.js); the `_providerActivelyGenerating` stamp
// tests still slice the real function out of server.js — no live server boot.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');


function load(name, sandbox) {
  const ctx = Object.assign({ console, process: { env: {} } }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

// ---- the verdict: generating-over-waiting is now the ledger's rule (rewritten for status-truth) ----
// The old spine promoted a non-blocking wait to running with a `generating:over-waiting` hold. The ledger
// needs no such branch: a probable/open turn outranks a NON-blocking wait in the verdict order, a BLOCKING
// wait outranks the turn, and a finished turn (no fresh evidence) leaves the wait as needs_you.

const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');

const NOW = 1_000_000;
const LEASE = 15_000;

function waitingLedger({ kind = 'input', blocking = false, providerId = 'claude-code' } = {}) {
  const l = new SessionStatusLedger({ sessionId: 'sid', providerId, now: NOW - 100_000 });
  l.record(EVIDENCE.AGENT_TURN_END, { at: NOW - 90_000, source: 'hook-stop' });
  l.record(EVIDENCE.AGENT_WAITING, { at: NOW - 60_000, source: 'idle-prompt', meta: { kind, blocking } });
  return l;
}

test('claude generating (fresh busy line) over a stale input wait ⇒ running', () => {
  const l = waitingLedger();
  l.record(EVIDENCE.AGENT_BUSY_LINE, { at: NOW - 2000, source: 'pty-busy-status' });
  const v = l.verdict(NOW);
  assert.strictEqual(v.status, 'running');
  assert.strictEqual(v.reason, 'probable:pty-busy-status');
});

test('a BLOCKING reason (approval) is never overridden, even while generating ⇒ needs_you', () => {
  const l = waitingLedger({ kind: 'approval', blocking: true });
  l.record(EVIDENCE.AGENT_BUSY_LINE, { at: NOW - 2000, source: 'pty-busy-status' });
  const v = l.verdict(NOW);
  assert.strictEqual(v.status, 'needs_you');
  assert.strictEqual(v.reason, 'waiting:approval');
});

test('a STALE busy line (genuinely finished turn) ⇒ the wait is preserved (needs_you)', () => {
  const l = waitingLedger();
  l.record(EVIDENCE.AGENT_BUSY_LINE, { at: NOW - (LEASE + 1), source: 'pty-busy-status' });
  const v = l.verdict(NOW);
  assert.strictEqual(v.status, 'needs_you');
  assert.strictEqual(v.reason, 'waiting:input');
});

test('the escape is provider-agnostic: a codex busy line lifts a non-blocking wait as well ⇒ running', () => {
  const l = waitingLedger({ providerId: 'codex' });
  l.record(EVIDENCE.AGENT_BUSY_LINE, { at: NOW - 1000, source: 'codex-busy-status' });
  assert.strictEqual(l.verdict(NOW).status, 'running');
});

test('viewer/user evidence never lifts a wait into running (the old authority-gated pty bytes are gone)', () => {
  const l = waitingLedger();
  l.record(EVIDENCE.VIEWER_OUTPUT, { at: NOW - 1000, source: 'pty' });
  l.record(EVIDENCE.USER_INPUT, { at: NOW - 500, source: 'input' });
  assert.strictEqual(l.verdict(NOW).status, 'needs_you');
});

// ---- the chokepoint stamp: _providerActivelyGenerating ----

function loadGen(detectImpl) {
  return load('_providerActivelyGenerating', {
    getStateDetector: () => ({ detectActivelyGenerating: detectImpl }),
    _providerIdFromCmd: () => 'claude-code',
    recordSessionDiagnostic: () => {},
    Date: { now: () => 42_000 },
  });
}

test('_providerActivelyGenerating stamps _lastActivelyGeneratingAt on a positive', () => {
  const gen = loadGen((t) => /esc to interrupt/.test(t));
  const s = { _providerId: 'claude-code' };
  assert.strictEqual(gen(s, 'Working…\n  esc to interrupt'), true);
  assert.strictEqual(s._lastActivelyGeneratingAt, 42_000);
});

test('_providerActivelyGenerating does NOT stamp when not generating (idle composer)', () => {
  const gen = loadGen((t) => /esc to interrupt/.test(t));
  const s = { _providerId: 'claude-code' };
  assert.strictEqual(gen(s, '❯ \n  ? for shortcuts'), false);
  assert.ok(!s._lastActivelyGeneratingAt);
});

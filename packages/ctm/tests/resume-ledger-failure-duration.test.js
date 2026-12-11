'use strict';

// `[resume]` ledger lines for a non-ready terminal outcome
// (cancelled / degraded / stale-epoch-dropped) used to carry durMs=0 whenever the attempt
// tracker never recorded a startedAt for that generation — a fabricated zero rather than the
// real elapsed time. This covers the fix: durMs now falls back to the same activation-requested
// anchor _resumePhaseFields already uses for every [resume] line (session._wakePhases.
// activationRequestedAt / session._wakeStartedAt), and only emits -1 (never 0) when even that
// anchor is missing. readyMs stays -1 for every non-ready outcome, and the field SET/ORDER is
// unchanged (append-only ledger rule) — verified by comparing the `key=` sequence against a
// ready line.
//
// _logResumeOutcome and its dependent block live inline in server.js (a huge file with process-
// level side effects on require) — matching this repo's established pattern (see
// tests/resume-phase-telemetry.test.js), we extract the real function bodies via anchors and
// eval them into a sandboxed module with minimal stubs, rather than re-implementing the logic or
// requiring server.js directly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function slice(startAnchor, endAnchor) {
  const start = src.indexOf(startAnchor);
  assert.ok(start >= 0, `anchor not found: ${startAnchor}`);
  const end = src.indexOf(endAnchor, start);
  assert.ok(end > start, `end anchor not found after start: ${endAnchor}`);
  return src.slice(start, end);
}

function buildSandbox({ attemptState } = {}) {
  const body = slice(
    'function _resumeAttemptTimings(state, endedAt) {',
    '\n// Clear the authoritative flag.',
  );
  const consoleLines = [];
  const sandbox = {
    process: { env: {} },
    serverConfig: {},
    console: { log: (line) => consoleLines.push(line) },
    normalizeAgentType: (t) => t || 'shell',
    detectAgentType: () => 'shell',
    recordSessionDiagnostic: () => {},
    _resumeAttemptTracker: { get: () => attemptState || null },
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${body}\nmodule.exports = { _logResumeOutcome };`,
    sandbox,
  );
  return { ...sandbox.module.exports, consoleLines };
}

// Splits a [resume] line into its ordered `key` sequence (ignores values), for asserting field
// SET/ORDER equality between two lines without caring about their (different) values.
function fieldKeys(line) {
  return line.trim().split(/\s+/).map((tok) => tok.split('=')[0]);
}

test('a cancelled activation with no tracked attempt-start uses the activation-requested anchor for durMs, never 0', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({ attemptState: null });
  const activationRequestedAt = 5_000_000;
  const session = {
    id: 'ledg0001-aaaa',
    cmd: ['codex'],
    _wakeStartedAt: activationRequestedAt,
    _wakePhases: { activationRequestedAt },
  };
  _logResumeOutcome(session, 'cancelled', { path: 'cold', endedAt: activationRequestedAt + 1234 });
  const line = consoleLines[0];
  assert.ok(line, 'expected a [resume] line');
  assert.match(line, /\bdurMs=1234\b/);
  assert.match(line, /\breadyMs=-1\b/);
});

test('field SET and ORDER of a cancelled line match a ready line', () => {
  const readySandbox = buildSandbox({ attemptState: { startedAt: 5_000_000 } });
  readySandbox._logResumeOutcome(
    { id: 'ledg0002-bbbb', cmd: ['codex'], _wakeStartedAt: 5_000_000, _wakePhases: { activationRequestedAt: 5_000_000 } },
    'ready',
    { path: 'cold', endedAt: 5_000_800 },
  );
  const readyLine = readySandbox.consoleLines[0];
  assert.ok(readyLine, 'expected a ready [resume] line');

  const cancelledSandbox = buildSandbox({ attemptState: null });
  cancelledSandbox._logResumeOutcome(
    {
      id: 'ledg0003-cccc',
      cmd: ['codex'],
      _wakeStartedAt: 6_000_000,
      _wakePhases: { activationRequestedAt: 6_000_000 },
    },
    'cancelled',
    { path: 'cold', endedAt: 6_001_234 },
  );
  const cancelledLine = cancelledSandbox.consoleLines[0];
  assert.ok(cancelledLine, 'expected a cancelled [resume] line');

  assert.deepEqual(fieldKeys(cancelledLine), fieldKeys(readyLine));
});

test('durMs is -1, never 0, when no activation-requested anchor is available at all', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({ attemptState: null });
  const session = { id: 'ledg0004-dddd', cmd: ['codex'] }; // no _wakeStartedAt / _wakePhases at all
  _logResumeOutcome(session, 'degraded', { path: 'cold', endedAt: 9_999 });
  const line = consoleLines[0];
  assert.ok(line, 'expected a [resume] line');
  assert.match(line, /\bdurMs=-1\b/);
  assert.match(line, /\breadyMs=-1\b/);
});

// _resumeAttemptTimings guarded durationMs
// against a missing startedAt (`startedAt ? ... : -1`) but not firstByteMs/frameMs, which
// computed `firstByteAt - 0` / `frameAt - 0` (a fabricated ~epoch-sized value) whenever the
// tracked attempt state carried a firstByteAt/frameAt stamp but no startedAt AND no
// _wakePhases/_wakeStartedAt anchor for _logResumeOutcome to fall back to.
test('firstByteMs/frameMs never fabricate an epoch-sized value when startedAt (and the wake anchor) are both missing', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({
    attemptState: { firstByteAt: 5_000_500, frameAt: 5_000_800 }, // no startedAt
  });
  const session = { id: 'ledg0006-ffff', cmd: ['codex'] }; // no _wakeStartedAt / _wakePhases at all
  _logResumeOutcome(session, 'degraded', { path: 'cold', endedAt: 9_999 });
  const line = consoleLines[0];
  assert.ok(line, 'expected a [resume] line');
  assert.match(line, /\bfirstByteMs=-1\b/);
  assert.match(line, /\bframeMs=-1\b/);
  assert.match(line, /\bdurMs=-1\b/);
});

test('a stale-epoch-dropped outcome also uses the anchor fallback', () => {
  const { _logResumeOutcome, consoleLines } = buildSandbox({ attemptState: null });
  const activationRequestedAt = 7_000_000;
  const session = {
    id: 'ledg0005-eeee',
    cmd: ['claude'],
    _wakeStartedAt: activationRequestedAt,
    _wakePhases: { activationRequestedAt },
  };
  _logResumeOutcome(session, 'stale-epoch-dropped', { path: 'cold', endedAt: activationRequestedAt + 42 });
  const line = consoleLines[0];
  assert.match(line, /\bdurMs=42\b/);
});

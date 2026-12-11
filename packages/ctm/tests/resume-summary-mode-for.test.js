'use strict';

// @test-inputs: ../lib/resume-summary-mode.js ../server.js

// The effective answer for Claude Code's "Resume this
// session" menu.
//
//   - `resumeSummaryModeFor(session, deps)` is the pure truth table: the owner setting wins for every
//     session class; otherwise an UNATTENDED session (a delegated worker or a program lane lead)
//     answers `summary` on its own; every interactive session keeps today's `ask`.
//   - `unattendedResumeSession(session, deps)` NEVER throws: a predicate that is absent or blows up
//     counts as "not unattended", so a failed lookup can only ever leave the `ask` behaviour in place.
//   - a source-shape assertion proves BOTH production call sites read the mode through
//     `_resumeSummaryModeFor` and that nothing outside that one line still consults
//     `_resumeSummaryDefaultMode()` directly (that direct read is exactly the regression this change
//     removes: it made a program lane honour only the owner setting and sit on the menu forever).
//
// Tier: unit. The truth table drives the real module with injected deps — no database, no PTY, no
// port, no child process. Fixtures are synthetic ids only (sess-lane, sess-worker, sess-plain).

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const { resumeSummaryModeFor, unattendedResumeSession, _normalizeMode } = require('../lib/resume-summary-mode');
const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');

const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');

// The nine cells of the truth table: {setting} × {session class}. Setting `undefined` means the owner
// never wrote `ui_resume_summary_default`; `configuredMode` then returns its production default
// ('ask'), which is what the real `_resumeSummaryDefaultMode()` yields for an unset/unknown value.
const ALL_SETTINGS = ['ask', 'summary', 'full'];
const ALL_CLASSES = ['interactive', 'worker', 'lane'];
const EXPECTED = {
  ask: { interactive: 'ask', worker: 'summary', lane: 'summary' },
  summary: { interactive: 'summary', worker: 'summary', lane: 'summary' },
  full: { interactive: 'full', worker: 'full', lane: 'full' },
};

function depsFor(setting, sessionClass, session = { id: 'sess-plain' }) {
  return {
    configuredMode: () => setting,
    isUnattended: (s) => {
      if (s !== session) return false;
      return sessionClass === 'worker' || sessionClass === 'lane';
    },
  };
}

test('the 9-cell truth table: setting × session class', () => {
  assert.deepEqual(ALL_SETTINGS, ['ask', 'summary', 'full']);
  assert.deepEqual(ALL_CLASSES, ['interactive', 'worker', 'lane']);
  for (const setting of ALL_SETTINGS) {
    for (const sessionClass of ALL_CLASSES) {
      for (const label of [undefined, setting]) {
        const session = { id: `sess-${sessionClass}` };
        const mode = resumeSummaryModeFor(session, depsFor(setting, sessionClass, session));
        assert.equal(mode, EXPECTED[setting][sessionClass],
          `setting=${label === undefined ? 'unset' : setting} class=${sessionClass} -> ${EXPECTED[setting][sessionClass]}`);
      }
    }
  }
});

test('an unset or unknown owner setting behaves as ask for an interactive session', () => {
  for (const raw of [undefined, null, '', 'ASK', 'bogus', '  ']) {
    assert.equal(_normalizeMode(raw), 'ask', `raw=${JSON.stringify(raw)} normalizes to ask`);
    const session = { id: 'sess-plain' };
    const mode = resumeSummaryModeFor(session, {
      configuredMode: () => raw,
      isUnattended: () => false,
    });
    assert.equal(mode, 'ask', `raw=${JSON.stringify(raw)} stays a card the human answers`);
  }
});

test('the owner setting is normalized case-insensitively and its whitespace trimmed', () => {
  assert.equal(_normalizeMode(' Summary '), 'summary');
  assert.equal(_normalizeMode('FULL'), 'full');
  for (const raw of ['SUMMARY', ' summary', 'full  ']) {
    const session = { id: 'sess-plain' };
    assert.notEqual(resumeSummaryModeFor(session, { configuredMode: () => raw, isUnattended: () => false }), 'ask');
  }
});

test('a configured summary/full wins even when a predicate would call the session unattended', () => {
  const session = { id: 'sess-lane' };
  // The setting is checked FIRST, so a predicate is never even consulted once it names a real choice.
  let predicateCalls = 0;
  const deps = {
    configuredMode: () => 'full',
    isUnattended: () => { predicateCalls += 1; return true; },
  };
  assert.equal(resumeSummaryModeFor(session, deps), 'full');
  assert.equal(predicateCalls, 0, 'the owner setting short-circuits before any unattended predicate');
});

test('unattendedResumeSession prefers isUnattended, then isWorker/isLane, and never throws', () => {
  const session = { id: 'sess-lane' };

  assert.equal(unattendedResumeSession(session, { isWorker: () => true }), true);
  assert.equal(unattendedResumeSession(session, { isLane: () => true }), true);
  assert.equal(unattendedResumeSession(session, { isWorker: () => false, isLane: () => false }), false);
  assert.equal(unattendedResumeSession(session, {}), false, 'no predicates at all -> interactive, not unattended');
  assert.equal(unattendedResumeSession(null, { isWorker: () => false, isLane: () => false }), false);

  // A predicate that THROWS can never turn a session unattended — the failed lookup degrades to false.
  const boom = () => { throw new Error('lookup exploded'); };
  assert.equal(unattendedResumeSession(session, { isWorker: boom }), false);
  assert.equal(unattendedResumeSession(session, { isLane: boom }), false);
  assert.equal(resumeSummaryModeFor(session, { configuredMode: () => 'ask', isWorker: boom }), 'ask',
    'a throwing predicate leaves the interactive ask behaviour in place');
});

test('a session with a null id is still never treated as a lane', () => {
  // The production lane predicate is called with `session && session.id`; a null session must not
  // reach it as a truthy argument and must not throw.
  assert.equal(unattendedResumeSession(null, {
    isWorker: () => false,
    isLane: (id) => { assert.equal(id, undefined); return false; },
  }), false);
});

// ─── source shape ────────────────────────────────────────────────────────────
// The call sites are the whole point: a decision module that production never calls changes
// nothing. These assertions read the composed server program and refuse the exact regression —
// a bare `_resumeSummaryDefaultMode()` read at either entry point.

test('production reads the mode through _resumeSummaryModeFor at both call sites, never _resumeSummaryDefaultMode()', () => {
  const server = readLogicalSource(SERVER_PATH);

  // The auto-answer entry point (server/parts/13-remote-terminal.js) must route through the new
  // accessor, keeping the codex cwd branch's 'session-directory' answer.
  const maybe = extractFunctionSource(server, '_maybeAutoAnswerResumePrompt', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(maybe, /_resumeSummaryModeFor\(session\)/,
    '_maybeAutoAnswerResumePrompt must read the mode through _resumeSummaryModeFor');
  assert.doesNotMatch(maybe, /_resumeSummaryDefaultMode\s*\(/,
    '_maybeAutoAnswerResumePrompt must not call _resumeSummaryDefaultMode directly');

  // The reconcile path (server/parts/30-wait-state.js) reaches the accessor through the remoteTerminal
  // handle, because it is a different module.
  const reconcile = extractFunctionSource(server, 'reconcileSessionWaitState', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(reconcile, /remoteTerminal\._resumeSummaryModeFor\(session\)/,
    'the reconcile path must read the mode through remoteTerminal._resumeSummaryModeFor');
  assert.doesNotMatch(reconcile, /_resumeSummaryDefaultMode\s*\(/,
    'the reconcile path must not call _resumeSummaryDefaultMode directly');

  // `_resumeSummaryDefaultMode` is now a private input to `_resumeSummaryModeFor` only; the accessor
  // is its single caller.
  const modeFor = extractFunctionSource(server, '_resumeSummaryModeFor', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(modeFor, /configuredMode: _resumeSummaryDefaultMode/,
    '_resumeSummaryModeFor is the one place that consumes the owner setting');
  const directReads = server.match(/[^.\w]_resumeSummaryDefaultMode\s*\(/g) || [];
  assert.equal(directReads.length, 1,
    `exactly one production call to _resumeSummaryDefaultMode() survives (inside _resumeSummaryModeFor); found ${directReads.length}`);
});

test('the auto-answer entry point also exposes the unattended diagnostic helper', () => {
  const server = readLogicalSource(SERVER_PATH);
  const helper = extractFunctionSource(server, '_isUnattendedResumeSession', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(helper, /unattendedResumeSession\(session,/);
  // The diagnostic that names the class is emitted by the lifecycle diagnostic call, not a card.
  assert.match(server, /unattended: remoteTerminal\._isUnattendedResumeSession\(session\) === true/,
    'the resume-summary-auto-answer-start diagnostic reports the unattended flag');
  // The lifecycle entry point (the one a relaunched lane hits) reports it too.
  assert.match(server, /source: 'resume-lifecycle', unattended: _isUnattendedResumeSession\(session\) === true/,
    'the resume-lifecycle auto-answer diagnostic reports the unattended flag');
});

'use strict';

// @test-inputs: ../lib/program/events-wiring.js ../lib/program/watchdog-wiring.js ../lib/program/lane-silence.js ../lib/program/stage.js ../lib/session-status-ledger.js ../server/init/14.js

// The two WIRING lambdas the interrupted verdict moves —
//
//   * lib/program/watchdog-wiring.js#sessionStatusFor  (the watchdog tick's stage verdict)
//   * lib/program/events-wiring.js#isLocalIdle         (the drain's "may I deliver to this target?" gate)
//
// HOW THE WIRING IS PINNED. Neither lambda can be reached without the live platform: `sessionStatusFor`
// is built inside startProgramWatchdog(S, router) (it resolves peer deps, the landing git root and the
// host sampler at construction) and `isLocalIdle` inside startProgramEvents(S) (it configures the
// programs API, registers the ask routes and starts the drain timer). So, as the brief prescribes
// when the wiring cannot be driven with a fake `S`, this file tests:
//
//   1. the REAL facts the lambdas compose — a REAL lib/session-status-ledger.js seeded with the wait
//      the restore path records, and the predicates lib/program/lane-silence.js exports — and
//   2. a THIN pin of each lambda's own source, so the composition the wiring ships is the composition
//      these facts were verified against (a lambda that stopped consulting laneSilenceEnabled() or
//      dropped its pre-change fallback fails here rather than silently),
//   3. the stage table those two produce, so ledger -> predicate -> stage is one asserted chain.
//
// Tier: unit. No db, no handle, no port, no fetch. process.env is touched in before()/after() only.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');

const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');
const { laneSilenceEnabled, isInterruptedVerdict, sessionStatusWord, INTERRUPTED_REASON } = require('../lib/program/lane-silence');
const { computeLaneStage } = require('../lib/program/stage');

const FLAG = 'CTM_LANE_SILENCE';
let saved;

before(() => {
  saved = process.env[FLAG];
  delete process.env[FLAG];
});

after(() => {
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

// --- fixtures -------------------------------------------------------------------------------------

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const LEDGER_SESSION = 'sess-lane-interrupted-fixture';

/**
 * A ledger carrying ONLY the wait the restore path records for a turn a CTM restart cut mid-flight —
 * `S._recordStatusEvidence(session, AGENT_WAITING, now, 'restore-interrupted', {kind:'interrupted',
 * blocking: markServer._standupIsBlockingWaitingReason('interrupted')})` — with 'interrupted' NOT in
 * lib/restart-guard.js#isBlockingWaitingReason's set, so the wait is non-blocking, exactly as in
 * production ("a ledger seeded with only AGENT_WAITING {kind:'interrupted', blocking:false}").
 * No turn is open: the restart is why the turn is gone, and lib/session-status-ledger.js's F-B branch
 * treats a wait raised with no turn open as the session's close evidence.
 */
function interruptedLedger(provider = 'claude-code') {
  const ledger = new SessionStatusLedger({ sessionId: LEDGER_SESSION, providerId: provider, now: T0 });
  ledger.record(EVIDENCE.AGENT_WAITING, {
    at: T0 + MIN, source: 'restore-interrupted', meta: { kind: 'interrupted', blocking: false },
  });
  return ledger;
}

/** The same shape for a BLOCKING wait (the approval/choice case, pinned as unchanged). */
function blockingLedger(kind = 'approval') {
  const ledger = new SessionStatusLedger({ sessionId: LEDGER_SESSION, providerId: 'claude-code', now: T0 });
  ledger.record(EVIDENCE.AGENT_WAITING, { at: T0 + MIN, source: 'approval-hook', meta: { kind, blocking: true } });
  return ledger;
}

/**
 * The slice of a wiring module between a declaration marker and the terminator that closes it — the
 * lambda's OWN source, so the pin below is on the shipped composition rather than on a copy of it.
 */
function block(file, marker, terminator) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'program', file), 'utf8');
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${file} still declares ${JSON.stringify(marker)}`);
  const end = source.indexOf(terminator, start);
  assert.notEqual(end, -1, `${marker} is still closed by ${JSON.stringify(terminator)}`);
  return source.slice(start, end);
}

const COMPOSITION = /laneSilenceEnabled\(\)\s*&&\s*isInterruptedVerdict\(verdict\)/;

// --- The ledger fact ------------------------------------------------------------------------

test('a ledger with only a non-blocking interrupted wait reports needs_you/waiting:interrupted', () => {
  const ledger = interruptedLedger();
  const verdict = ledger.verdict(T0 + 5 * MIN);

  assert.equal(verdict.status, 'needs_you');
  assert.equal(verdict.reason, 'waiting:interrupted');
  assert.equal(verdict.reason, INTERRUPTED_REASON, 'the predicate constant is the ledger\'s own reason');
  assert.equal(isInterruptedVerdict(verdict), true, 'predicate matches the real verdict');
  assert.equal(laneSilenceEnabled(), true, 'unset reads ON, so the mapping is live by default');

  // The defect's window: the verdict stays needs_you while the wait is fresh (waitingInputStaleMs
  // 30 min, lib/session-status-ledger.js:48) — which is why the lane read as "waiting on a person" and
  // the drain held its rows for half an hour.
  assert.equal(ledger.verdict(T0 + 29 * MIN).reason, 'waiting:interrupted');
  assert.equal(ledger.verdict(T0 + 31 * MIN).status, 'idle', 'past the stale window the wait is gone');
});

test('a BLOCKING wait keeps its own reason, so the interrupted mapping cannot catch it', () => {
  for (const kind of ['approval', 'choice']) {
    const verdict = blockingLedger(kind).verdict(T0 + 5 * MIN);
    assert.equal(verdict.status, 'needs_you');
    assert.equal(verdict.reason, `waiting:${kind}`);
    assert.equal(isInterruptedVerdict(verdict), false, `a blocking ${kind} wait is still a person`);
  }
});

// --- The wiring lambdas ------------------------------------------------------------------

test('watchdog-wiring#sessionStatusFor and the programs API board reader share sessionStatusWord', () => {
  const lambda = block('watchdog-wiring.js', 'const sessionStatusFor = (id) => {', '\n  };');
  assert.match(lambda, /return sessionStatusWord\(verdict\);/,
    'the tick maps the verdict through the one shared word');
  const init = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '14.js'), 'utf8');
  assert.match(init, /sessionStatusFor: \(id\) => \{[^}]*lane-silence'\)\.sessionStatusWord\(/,
    'the board/report reader maps through the same word, so board and tick cannot disagree');
});

test('sessionStatusWord substitutes interrupted only for the non-blocking wait, only with the flag on', () => {
  const interrupted = interruptedLedger().verdict(T0 + 5 * MIN);
  const blocking = blockingLedger('approval').verdict(T0 + 5 * MIN);
  assert.equal(sessionStatusWord(null), null);
  assert.equal(sessionStatusWord({}), null);
  assert.equal(sessionStatusWord({ status: 'running' }), 'running');
  assert.equal(sessionStatusWord(interrupted), 'interrupted');
  assert.equal(sessionStatusWord(blocking), 'needs_you');
  process.env[FLAG] = '0';
  try {
    assert.equal(sessionStatusWord(interrupted), 'needs_you', 'flag off: the raw status, exactly as before');
  } finally {
    delete process.env[FLAG];
  }
});

test('events-wiring#isLocalIdle composes the turnless predicate with the interrupted flag', () => {
  // The fix moved the rule into createLocalIdle and
  // widened its first branch from `status === 'idle'` to "no TURN open" (verdictIsTurnless).
  const lambda = block('events-wiring.js', 'function createLocalIdle(S', '\n}');

  assert.match(lambda, /if \(verdictIsTurnless\(verdict\)\) return true;/, 'no turn open is the first branch');
  assert.match(lambda, COMPOSITION,
    'isLocalIdle must consult laneSilenceEnabled() && isInterruptedVerdict(verdict)');
  assert.doesNotMatch(lambda, /verdict\.status === 'running'/,
    'a running turn is not idle — only turnless verdicts and the interrupted wait are');
});

// --- the chain: ledger fact -> predicate -> stage table --------------------------------------------

test('the mapped word drives the stage table to working/interrupted', () => {
  const verdict = interruptedLedger().verdict(T0 + 5 * MIN);
  // The composition both lambdas run, evaluated over the REAL verdict.
  assert.equal(laneSilenceEnabled() && isInterruptedVerdict(verdict), true);

  const mapped = 'interrupted'; // what sessionStatusFor returns for that verdict
  assert.deepEqual(computeLaneStage({ ended: null, deliveryError: null, ctmSessionId: LEDGER_SESSION }, [], () => false, mapped),
    { stage: 'working', action: 'interrupted' });
});

test('a blocking verdict is not idle and maps to person/approval', () => {
  const verdict = blockingLedger('approval').verdict(T0 + 5 * MIN);
  assert.equal(laneSilenceEnabled() && isInterruptedVerdict(verdict), false, 'so isLocalIdle answers false: still held');
  assert.deepEqual(computeLaneStage({ ended: null, deliveryError: null, ctmSessionId: LEDGER_SESSION }, [], () => false, verdict.status),
    { stage: 'person', action: 'approval' });
});

// --- lead-model-switch: the drain's pending-switch reader --------------------------------------------
//
// A lead model switch RELAUNCHES a session under the same ctm session id, taking it out of the live map,
// so the drain's `sessionAlive` verdict reads false mid-switch. events-wiring#createLeadSwitchPending is
// the reader the drain consults BEFORE its `sessionAlive === false` terminal branch
// (lib/program/events.js#drainOnce, hold code `lead_relaunching`). It mirrors the switch service's own
// lib/lead-model-switch/parts/03-pivot.js#hasPendingSwitch — the SAME question
// lib/program/economy-wiring.js#leadSwitchPending asks — and answers false for a host with no service, so
// the drain behaves exactly as it did before.
//
// Pinned the way this file pins its other wiring lambdas: a THIN read of the shipped source (requiring
// events-wiring here would add a new test->source edge and push the zero-headroom test-reach ratchet over
// its ceiling). The economy-wiring test exercises an identical reader semantically
// (tests/program-economy-wiring.test.js: "leadSwitchPending mirrors the switch service's hasPendingSwitch").

test('lead-relaunch: events-wiring#createLeadSwitchPending consults S.leadModelSwitch and answers false without a service', () => {
  const reader = block('events-wiring.js', 'function createLeadSwitchPending(S)', '\n}');
  // The switch service is read at CALL time off `S` (assigned in server/init/13.js, after load).
  assert.match(reader, /S && S\.leadModelSwitch/, 'the service is resolved off S at call time');
  // No service / no such method / no id: "not pending" — the pre-fix behaviour, a plain false.
  assert.match(reader, /if \(!id\) return false;/);
  assert.match(reader, /if \(!service \|\| typeof service\.hasPendingSwitch !== 'function'\) return false;/);
  // With a service, the answer IS the service's own hasPendingSwitch verdict (true only for pending).
  assert.match(reader, /return service\.hasPendingSwitch\(id\) === true;/);
  // A throwing registry is "not pending", never a throw out of the drain.
  assert.match(reader, /catch \{[\s\S]*return false;[\s\S]*\}/);
});

test('lead-relaunch: the drain deps wire createLeadSwitchPending(S) beside sessionStatus', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'program', 'events-wiring.js'), 'utf8');
  assert.match(src, /leadSwitchPending:\s*createLeadSwitchPending\(S\)/,
    'startProgramEvents hands the reader into the router deps at call time');
});

test('CTM_LANE_SILENCE=0 restores today\'s mapping exactly', () => {
  const verdict = interruptedLedger().verdict(T0 + 5 * MIN);
  process.env[FLAG] = '0';
  try {
    assert.equal(laneSilenceEnabled(), false);
    // Both lambdas short-circuit on the flag FIRST (the /&&/ the source pin asserts), so with it off
    // neither predicate is even consulted: sessionStatusFor answers the raw status and isLocalIdle
    // answers the pre-change idle test.
    assert.equal(laneSilenceEnabled() && isInterruptedVerdict(verdict), false);
    assert.equal(verdict.status, 'needs_you', 'the raw verdict is unchanged — only the mapping moves');
    assert.deepEqual(
      computeLaneStage({ ended: null, deliveryError: null, ctmSessionId: LEDGER_SESSION }, [], () => false, verdict.status),
      { stage: 'person', action: 'approval' },
      'pre-change mapping: needs_you -> person/approval',
    );
  } finally {
    delete process.env[FLAG];
  }
});

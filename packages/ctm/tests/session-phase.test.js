'use strict';

// session-phase.js: conditions → derivePhase (single source of truth).
// These tests pin the session-status contract:
//   * one pure derive function owns the phase
//   * signals are ranked by CONFIDENCE; a lower-confidence signal can never
//     demote a higher-confidence one (this is the reported false-idle bug fix)
//   * an authoritative `idle` may only be *promoted* by strictly-newer liveness
//     evidence, and that promotion is logged as a suspected missed event
//   * blocking prompts (approval/permission) are sticky; non-blocking prompts age out

const assert = require('node:assert/strict');
const test = require('node:test');

const Phase = require('../public/js/session-phase');
const { HIGH, MEDIUM, LOW } = Phase.CONFIDENCE;

function cond(phase, confidence, at, source, extra = {}) {
  return { phase, confidence, at, source, ...extra };
}

// ---------------------------------------------------------------- derivePhase

test('CONFIDENCE tiers are ordered HIGH > MEDIUM > LOW', () => {
  assert.ok(HIGH > MEDIUM && MEDIUM > LOW && LOW > 0);
});

test('a single condition is the verdict', () => {
  const now = 1000;
  const r = Phase.derivePhase([cond('running', MEDIUM, now - 10, 'turn-open')], { now });
  assert.equal(r.phase, 'running');
  assert.equal(r.source, 'turn-open');
  assert.equal(r.confidence, MEDIUM);
});

test('no conditions yields the unknown phase (server may defer to client)', () => {
  const r = Phase.derivePhase([], { now: 1000 });
  assert.equal(r.phase, '');
});

test('THE BUG: a low-confidence idle/silence never demotes a high-confidence running', () => {
  const now = 100000;
  const r = Phase.derivePhase([
    cond('running', HIGH, now - 100, 'turn-open:subagent'),
    cond('idle', LOW, now - 10, 'pty-silence'), // newer, but only an inference
  ], { now });
  assert.equal(r.phase, 'running', 'fresh silence must not override an authoritative running turn');
  assert.equal(r.source, 'turn-open:subagent');
});

test('a low-confidence idle never demotes a medium-confidence running either', () => {
  const now = 100000;
  const r = Phase.derivePhase([
    cond('running', MEDIUM, now - 100, 'stream'),
    cond('idle', LOW, now - 10, 'pty-silence'),
  ], { now });
  assert.equal(r.phase, 'running');
});

test('an authoritative idle is PROMOTED by strictly-newer running evidence and logs a missed-event note', () => {
  const now = 100000;
  const logs = [];
  const r = Phase.derivePhase([
    cond('idle', HIGH, now - 500, 'hook:stop'),
    cond('running', LOW, now - 100, 'recent-output'), // newer than the stop hook
  ], { now, log: (e) => logs.push(e) });
  assert.equal(r.phase, 'running', 'newer liveness should surface (do not miss a resumed turn)');
  assert.ok(logs.some((l) => String(l.event || l).includes('idle-promoted')),
    'promotion past an authoritative idle must be logged so we can learn from it');
});

test('an authoritative idle stays idle when the running evidence is older', () => {
  const now = 100000;
  const r = Phase.derivePhase([
    cond('idle', HIGH, now - 100, 'hook:stop'),
    cond('running', LOW, now - 500, 'recent-output'), // older than the stop hook
  ], { now });
  assert.equal(r.phase, 'idle');
  assert.equal(r.source, 'hook:stop');
});

test('within one confidence tier, needs_you beats running', () => {
  const now = 1000;
  const r = Phase.derivePhase([
    cond('running', HIGH, now - 10, 'turn-open'),
    cond('needs_you', HIGH, now - 20, 'notification', { blocking: true }),
  ], { now });
  assert.equal(r.phase, 'needs_you');
});

test('within one confidence tier, an actionable needs_you beats resuming', () => {
  const now = 1000;
  const r = Phase.derivePhase([
    cond('resuming', HIGH, now - 20, 'restore'),
    cond('needs_you', HIGH, now - 30, 'notification', { blocking: true }),
  ], { now });
  assert.equal(r.phase, 'needs_you');
});

test('ties on phase+confidence keep the freshest evidence as the source', () => {
  const now = 1000;
  const r = Phase.derivePhase([
    cond('running', MEDIUM, now - 50, 'stream'),
    cond('running', MEDIUM, now - 5, 'detector'),
  ], { now });
  assert.equal(r.phase, 'running');
  assert.equal(r.source, 'detector');
});

test('exited is absolute regardless of confidence or recency', () => {
  const now = 1000;
  const r = Phase.derivePhase([
    cond('exited', LOW, 1, 'exit'),
    cond('running', HIGH, now - 1, 'hook'),
  ], { now });
  assert.equal(r.phase, 'exited');
});

// ------------------------------------------------- renderFromRow
// The client renders the server's verdict row and derives nothing. These replace the
// resolve() derivation tests (a local-signal ladder that no longer exists on the client).

const NOW = 1_000_000;
const fresh = (over = {}) => ({ status: 'idle', statusReason: 'idle:hook-stop', verdictAt: NOW - 1000, ...over });

test('renderFromRow: running row is Running (was: resolve open-turn quiet agent is running)', () => {
  const r = Phase.renderFromRow(fresh({ status: 'running', statusReason: 'turn:hook-start' }), NOW);
  assert.equal(r.cls, 'running');
  assert.equal(r.label, 'Running');
  assert.equal(r.phase, 'running');
  assert.equal(r.stale, false);
});

test('renderFromRow: exited row is Exited and never stale (was: resolve exited short-circuits)', () => {
  const r = Phase.renderFromRow({ status: 'exited', verdictAt: NOW - 60000 }, NOW);
  assert.equal(r.cls, 'exited');
  assert.equal(r.label, 'Exited');
  assert.equal(r.stale, false);
});

test('renderFromRow: waiting_input (needs_you on the wire) is Needs You (was: blocking approval / plan / permission / fresh input prompts)', () => {
  for (const statusReason of ['waiting:approval', 'waiting:plan', 'waiting:input']) {
    const r = Phase.renderFromRow(fresh({ status: 'waiting_input', statusReason }), NOW);
    assert.equal(r.cls, 'waiting', statusReason);
    assert.equal(r.label, 'Needs You', statusReason);
  }
});

test('renderFromRow: stalled verdict is Stalled on the waiting class', () => {
  for (const row of [
    fresh({ status: 'stalled', statusReason: 'stalled:no-agent-evidence' }),
    fresh({ status: 'waiting_input', statusReason: 'stalled:no-agent-evidence', stalled: true }),
    fresh({ status: 'waiting_input', stalled: true }),
  ]) {
    const r = Phase.renderFromRow(row, NOW);
    assert.equal(r.cls, 'waiting');
    assert.equal(r.label, 'Stalled');
    assert.equal(r.stalled, true);
  }
});

test('renderFromRow: idle stays idle regardless of local output (was: recent PTY output alone is running / silence is idle / future timestamps ignored)', () => {
  const r = Phase.renderFromRow(fresh({ status: 'idle', lastAgentOutputAt: NOW + 4 * 3600 * 1000 }), NOW);
  assert.equal(r.cls, 'idle');
  assert.equal(r.label, 'Idle');
});

test('renderFromRow: unknown renders grey Unknown (idle class) with the agent-output age, never Running', () => {
  const r = Phase.renderFromRow(fresh({
    status: 'unknown', statusReason: 'unknown:no-close-evidence', lastAgentOutputAt: NOW - 5 * 60000,
  }), NOW);
  assert.equal(r.cls, 'idle');
  assert.equal(r.label, 'Unknown');
  assert.equal(r.unknown, true);
  assert.equal(r.ageLabel, '5m');
});

test('renderFromRow: resuming row is Resuming (was: restore-in-progress is resuming)', () => {
  const r = Phase.renderFromRow(fresh({ status: 'resuming', statusReason: 'restore:starting' }), NOW);
  assert.equal(r.cls, 'resuming');
  assert.equal(r.label, 'Resuming');
});

// Staleness is per CONNECTION (no session-activity frame for > 15 s),
// not per row. Old: "verdict older than 9 s renders Stale" / "exactly 9 s fresh" / "no verdictAt".
test('renderFromRow: no status frame for > 15 s renders Stale, never Running', () => {
  const r = Phase.renderFromRow(fresh({ status: 'running' }), NOW, { lastStatusFrameAt: NOW - 15001 });
  assert.equal(r.cls, 'stale');
  assert.equal(r.label, 'Stale');
  assert.equal(r.stale, true);
  assert.equal(r.phase, 'running');
});

test('renderFromRow: the boundary is exactly 15 s (strictly greater than)', () => {
  assert.equal(Phase.STALE_FRAME_MS, 15000);
  assert.equal(Phase.renderFromRow(fresh({ status: 'running' }), NOW, { lastStatusFrameAt: NOW - 15000 }).cls, 'running');
});

test('renderFromRow: an old row.verdictAt alone never makes a row Stale while frames keep arriving', () => {
  const r = Phase.renderFromRow({ status: 'idle', verdictAt: NOW - 600000 }, NOW, { lastStatusFrameAt: NOW - 2000 });
  assert.equal(r.cls, 'idle');
  assert.equal(r.stale, false);
  assert.equal(r.verdictAt, NOW - 600000);
});

test('renderFromRow: without a frame clock (no feed yet, or an exempt parked session) nothing is Stale', () => {
  assert.equal(Phase.renderFromRow({ status: 'running' }, NOW).stale, false);
  assert.equal(Phase.renderFromRow({ status: 'running' }, NOW, { lastStatusFrameAt: 0 }).cls, 'running');
});

test('renderFromRow: exited is never Stale', () => {
  assert.equal(Phase.renderFromRow({ status: 'exited' }, NOW, { lastStatusFrameAt: NOW - 99999 }).cls, 'exited');
});

test('renderFromRow: no row / empty status renders Idle', () => {
  assert.equal(Phase.renderFromRow(null, NOW).cls, 'idle');
  assert.equal(Phase.renderFromRow({ status: '' }, NOW).label, 'Idle');
});

test('the client no longer exports resolve()', () => {
  assert.equal(Phase.resolve, undefined);
});

test('phaseToCls maps needs_you to the legacy waiting class and Needs You text', () => {
  assert.equal(Phase.phaseToCls('needs_you'), 'waiting');
  assert.equal(Phase.PHASE_TEXT.needs_you, 'Needs You');
  assert.equal(Phase.phaseToCls('running'), 'running');
  assert.equal(Phase.phaseToCls('resuming'), 'resuming');
});

test('renderFromRow returns the verdict reason for the hover explanation (was: resolve returns a structured reason)', () => {
  const r = Phase.renderFromRow(fresh({ status: 'running', statusReason: 'probable:pty' }), NOW);
  assert.equal(r.reason, 'probable:pty');
});

// -------------------------------------------------------- describeMemdaLiveness
// A DISPLAY-ONLY quiet-time annotation for a memda "Running" chip. Must never
// touch derivePhase — these tests pin that
// describeMemdaLiveness is a pure function of (lastActivityAt, now,
// threshold) with no phase-decision side effects, and that the existing
// phase suite above is unaffected (already re-asserted by the untouched
// tests in this file).

test('describeMemdaLiveness: no lastActivityAt -> not quiet, empty label', () => {
  const r = Phase.describeMemdaLiveness(0, 100000);
  assert.equal(r.quiet, false);
  assert.equal(r.label, '');
});

test('describeMemdaLiveness: fresh activity reads "active Ns ago", not quiet', () => {
  const now = 100000;
  const r = Phase.describeMemdaLiveness(now - 8000, now);
  assert.equal(r.quiet, false);
  assert.equal(r.label, 'active 8s ago');
});

test('describeMemdaLiveness: past the default 90s threshold degrades to "quiet Nm"', () => {
  const now = 1000000;
  const r = Phase.describeMemdaLiveness(now - (12 * 60 * 1000), now);
  assert.equal(r.quiet, true);
  assert.equal(r.label, 'quiet 12m');
});

test('describeMemdaLiveness: threshold is exactly the boundary (>=), and is overridable', () => {
  const now = 100000;
  assert.equal(Phase.describeMemdaLiveness(now - Phase.MEMDA_QUIET_THRESHOLD_MS, now).quiet, true);
  assert.equal(Phase.describeMemdaLiveness(now - (Phase.MEMDA_QUIET_THRESHOLD_MS - 1), now).quiet, false);
  // A caller-supplied threshold overrides the module default.
  assert.equal(Phase.describeMemdaLiveness(now - 5000, now, 1000).quiet, true);
});

test('describeMemdaLiveness: an impossible future timestamp is ignored, not quiet', () => {
  const now = 100000;
  const r = Phase.describeMemdaLiveness(now + 5000, now);
  assert.equal(r.quiet, false);
  assert.equal(r.label, '');
});

test('formatLivenessAge: seconds/minutes/hours boundaries', () => {
  assert.equal(Phase.formatLivenessAge(0), '0s');
  assert.equal(Phase.formatLivenessAge(59000), '59s');
  assert.equal(Phase.formatLivenessAge(60000), '1m');
  assert.equal(Phase.formatLivenessAge(59 * 60 * 1000), '59m');
  assert.equal(Phase.formatLivenessAge(60 * 60 * 1000), '1h');
});

// Resume badge truth (invariant: the badge never reads
// 'Running' before the terminal is ready). The server ends restore-starting at the provider's
// ready frame; this client's terminal bootstrap can still be pending -- a running liveStatus
// must not clear the narration until that bootstrap has applied.
test('shouldRetainRestoreNarration: running + bootstrap pending + narration active -> retain', () => {
  const active = { _terminalBootstrapPending: true, _restoreResuming: true, meta: {} };
  assert.equal(Phase.shouldRetainRestoreNarration(active, 'running'), true);
  assert.equal(Phase.shouldRetainRestoreNarration({ ...active, _restoreResuming: false, _restoreStarting: true }, 'running'), true);
  assert.equal(Phase.shouldRetainRestoreNarration({ _terminalBootstrapPending: true, meta: { restore_starting: true } }, 'running'), true);
});

test('shouldRetainRestoreNarration: awaiting a live bootstrap retains narration until that route resolves', () => {
  const active = {
    _terminalBootstrapPending: false,
    _terminalBootstrapAwaitingLive: { since: 1, socketGeneration: 7 },
    _restoreResuming: true,
    meta: {},
  };
  assert.equal(Phase.shouldRetainRestoreNarration(active, 'running'), true);
  assert.equal(Phase.shouldRetainRestoreNarration({ ...active, _terminalBootstrapAwaitingLive: null }, 'running'), false);
});

test('shouldRetainRestoreNarration: bootstrap applied, no narration, or a non-running status -> do not retain', () => {
  const active = { _terminalBootstrapPending: true, _restoreResuming: true, meta: {} };
  assert.equal(Phase.shouldRetainRestoreNarration({ ...active, _terminalBootstrapPending: false }, 'running'), false);
  assert.equal(Phase.shouldRetainRestoreNarration({ _terminalBootstrapPending: true, meta: {} }, 'running'), false);
  assert.equal(Phase.shouldRetainRestoreNarration(active, 'idle'), false);
  assert.equal(Phase.shouldRetainRestoreNarration(active, 'waiting'), false);
  assert.equal(Phase.shouldRetainRestoreNarration(active, ''), false);
  assert.equal(Phase.shouldRetainRestoreNarration(null, 'running'), false);
});

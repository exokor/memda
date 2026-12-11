'use strict';

// This file is RED before
// lib/session-status.js exists. projectSessionStatus is a pure projection over the existing
// session lifecycle fields (server.js's `_lifecycleState`, lib/resume-attempt-state.js's
// RESUME_PHASE, `_resumeBlocked`, `_pendingApproval`, `_pressureShed`) — no field moves.
// requestTransition is the ONE gate for phase changes; the edge-table exhaustiveness test
// below is the acceptance test: every (phase, cause) pair either has an edge or is
// rejected loudly (never throws, never silently no-ops).

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  PHASES, FLAGS, EDGE_TABLE, projectSessionStatus, createSessionStatusRegistry,
} = require('../lib/session-status');

test('projectSessionStatus: null/undefined session projects to detached with no flags', () => {
  assert.deepEqual(projectSessionStatus(null), { phase: 'detached', activeFlags: [] });
  assert.deepEqual(projectSessionStatus(undefined), { phase: 'detached', activeFlags: [] });
});

test('projectSessionStatus: exited beats every other field', () => {
  assert.equal(projectSessionStatus({ _lifecycleState: 'exited' }).phase, 'exited');
  assert.equal(projectSessionStatus({ _resumeAttemptState: { phase: 'exited' } }).phase, 'exited');
  assert.equal(
    projectSessionStatus({ _exited: true, _lifecycleState: 'live' }).phase,
    'exited',
    'an explicit _exited flag wins even if _lifecycleState still says live'
  );
});

test('projectSessionStatus: parked/parking -> parked', () => {
  assert.equal(projectSessionStatus({ _lifecycleState: 'parked' }).phase, 'parked');
  assert.equal(projectSessionStatus({ _lifecycleState: 'parking' }).phase, 'parked');
});

test('projectSessionStatus: degraded lifecycle or a blocked resume phase -> degraded', () => {
  assert.equal(projectSessionStatus({ _lifecycleState: 'degraded' }).phase, 'degraded');
  assert.equal(
    projectSessionStatus({ _lifecycleState: 'live', _resumeAttemptState: { phase: 'blocked' } }).phase,
    'degraded'
  );
});

test('projectSessionStatus: an in-flight resume phase -> resuming, with waiting-input flag on awaiting_user', () => {
  for (const p of ['preparing', 'spawning', 'loading', 'streaming']) {
    const status = projectSessionStatus({ _resumeAttemptState: { phase: p } });
    assert.equal(status.phase, 'resuming', `resumePhase=${p}`);
    assert.deepEqual(status.activeFlags, []);
  }
  const awaiting = projectSessionStatus({ _resumeAttemptState: { phase: 'awaiting_user' } });
  assert.equal(awaiting.phase, 'resuming');
  assert.deepEqual(awaiting.activeFlags, ['waiting-input']);
});

test('projectSessionStatus: _resumeBlocked forces resuming + resume-blocked flag even with no resume phase', () => {
  const status = projectSessionStatus({ _lifecycleState: 'live', _resumeBlocked: true });
  assert.equal(status.phase, 'resuming');
  assert.deepEqual(status.activeFlags, ['resume-blocked']);
});

test('projectSessionStatus: waking/deferred -> attaching', () => {
  for (const s of ['waking', 'deferred']) {
    assert.equal(projectSessionStatus({ _lifecycleState: s }).phase, 'attaching', `lifecycleState=${s}`);
  }
});

test('projectSessionStatus: live lifecycle, ready resume phase, or no resume attempt at all -> live', () => {
  assert.equal(projectSessionStatus({ _lifecycleState: 'live' }).phase, 'live');
  assert.equal(projectSessionStatus({ _resumeAttemptState: { phase: 'ready' } }).phase, 'live');
  assert.equal(projectSessionStatus({}).phase, 'live');
});

test('projectSessionStatus: unrecognized lifecycleState falls back to detached, never silently to live', () => {
  assert.equal(projectSessionStatus({ _lifecycleState: 'some-future-unhandled-state' }).phase, 'detached');
});

test('projectSessionStatus: activeFlags are independent of phase and can combine', () => {
  const status = projectSessionStatus({
    _lifecycleState: 'degraded',
    _pendingApproval: true,
    _pressureShed: true,
  });
  assert.equal(status.phase, 'degraded');
  assert.deepEqual(status.activeFlags.sort(), ['pressure-shed', 'waiting-approval']);
});

test('activeFlags order is fixed: waiting-approval, waiting-input, resume-blocked, pressure-shed', () => {
  const status = projectSessionStatus({
    _resumeAttemptState: { phase: 'awaiting_user' },
    _resumeBlocked: true,
    _pendingApproval: true,
    _pressureShed: true,
  });
  assert.deepEqual(status.activeFlags, ['waiting-approval', 'waiting-input', 'resume-blocked', 'pressure-shed']);
});

// --- FSM edge-table exhaustiveness ---------------------------------------------

test('EDGE_TABLE: every entry in every phase points at a known phase, and every phase has a table row', () => {
  for (const phase of PHASES) {
    assert.ok(phase in EDGE_TABLE, `PHASES entry ${phase} has no EDGE_TABLE row`);
  }
  for (const [from, edges] of Object.entries(EDGE_TABLE)) {
    assert.ok(PHASES.includes(from), `EDGE_TABLE has an unknown from-phase ${from}`);
    for (const [cause, to] of Object.entries(edges)) {
      assert.ok(PHASES.includes(to), `EDGE_TABLE[${from}][${cause}] -> unknown phase ${to}`);
    }
  }
});

test('exited is terminal: no cause moves out of it', () => {
  assert.deepEqual(Object.keys(EDGE_TABLE.exited), []);
});

test('requestTransition: exhaustiveness — every (phase, cause) pair either has an edge or is rejected loudly, never throws', () => {
  const allCauses = new Set();
  for (const edges of Object.values(EDGE_TABLE)) {
    for (const cause of Object.keys(edges)) allCauses.add(cause);
  }
  allCauses.add('totally-unknown-cause'); // must also be rejected loudly, not just missing table entries

  for (const phase of PHASES) {
    for (const cause of allCauses) {
      const registry = createSessionStatusRegistry();
      // Force the registry's session into `phase` via a direct transition when reachable,
      // else drive it there through a short known path so every from-phase gets exercised.
      seedPhase(registry, phase);
      const edges = EDGE_TABLE[phase] || {};
      const expectedTo = edges[cause];

      let result;
      assert.doesNotThrow(() => {
        result = registry.requestTransition('s1', expectedTo || 'live', cause);
      }, `requestTransition(phase=${phase}, cause=${cause}) must never throw`);

      assert.equal(typeof result, 'object');
      assert.equal(typeof result.ok, 'boolean');
      if (expectedTo === undefined) {
        assert.equal(result.ok, false, `phase=${phase} cause=${cause} has no edge; must reject`);
        assert.equal(typeof result.reason, 'string');
        assert.ok(result.reason.length > 0);
      } else {
        assert.equal(result.ok, true, `phase=${phase} cause=${cause} has edge -> ${expectedTo}; must accept`);
        assert.equal(result.phase, expectedTo);
      }
    }
  }
});

// Drives a fresh registry's lone session ('s1') to `targetPhase` via known short edge paths,
// so the exhaustiveness test above can exercise every from-phase without hand-writing a
// parallel edge table. Throws if a path is missing (a signal to extend this helper, not the
// registry itself — PHASES/EDGE_TABLE stay the single source of truth).
function seedPhase(registry, targetPhase) {
  if (targetPhase === 'detached') return; // registry starts every session at 'detached'
  const paths = {
    attaching: [['attach-start', 'attaching']],
    resuming: [['attach-start', 'attaching'], ['resume-start', 'resuming']],
    degraded: [['attach-start', 'attaching'], ['resume-start', 'resuming'], ['resume-degrade', 'degraded']],
    live: [['attach-start', 'attaching'], ['attach-complete', 'live']],
    parked: [['attach-start', 'attaching'], ['attach-complete', 'live'], ['park', 'parked']],
    exited: [['attach-start', 'attaching'], ['attach-failed', 'exited']],
  };
  const path = paths[targetPhase];
  assert.ok(path, `seedPhase: no known path to ${targetPhase} — extend the helper`);
  for (const [cause, to] of path) {
    const r = registry.requestTransition('s1', to, cause);
    assert.equal(r.ok, true, `seedPhase(${targetPhase}) step ${cause}->${to} failed: ${r.reason}`);
  }
  assert.equal(registry.getPhase('s1'), targetPhase);
}

// --- requestTransition: behavior beyond the raw table walk -------------------------------

test('requestTransition: unknown sessionId defaults to detached as the from-phase', () => {
  const registry = createSessionStatusRegistry();
  const result = registry.requestTransition('never-seen', 'attaching', 'attach-start');
  assert.deepEqual(result.ok, true);
  assert.equal(registry.getPhase('never-seen'), 'attaching');
});

test('requestTransition: rejects a `to` that does not match the cause\'s actual edge target', () => {
  const registry = createSessionStatusRegistry();
  const result = registry.requestTransition('s1', 'live', 'attach-start'); // attach-start -> attaching, not live
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'edge-target-mismatch');
  assert.equal(registry.getPhase('s1'), 'detached', 'a rejected transition must not mutate state');
});

test('requestTransition: rejects an invalid target phase', () => {
  const registry = createSessionStatusRegistry();
  const result = registry.requestTransition('s1', 'not-a-real-phase', 'attach-start');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid-target-phase');
});

test('requestTransition: emits {type:"session-status",...} on a successful transition, and never on rejection', () => {
  const emitted = [];
  const registry = createSessionStatusRegistry({ now: () => 12345, emit: (payload) => emitted.push(payload) });

  registry.requestTransition('s1', 'live', 'attach-start'); // rejected: wrong target
  assert.equal(emitted.length, 0);

  const result = registry.requestTransition('s1', 'attaching', 'attach-start', { activeFlags: ['waiting-approval'] });
  assert.equal(result.ok, true);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], {
    type: 'session-status',
    sessionId: 's1',
    phase: 'attaching',
    activeFlags: ['waiting-approval'],
    changedAt: 12345,
  });
});

test('requestTransition: exited is terminal — every cause is rejected once a session has exited', () => {
  const registry = createSessionStatusRegistry();
  registry.requestTransition('s1', 'attaching', 'attach-start');
  registry.requestTransition('s1', 'exited', 'attach-failed');
  assert.equal(registry.getPhase('s1'), 'exited');

  for (const cause of ['attach-start', 'resume-start', 'wake', 'park', 'exit']) {
    const result = registry.requestTransition('s1', 'live', cause);
    assert.equal(result.ok, false, `cause=${cause} must not resurrect an exited session`);
  }
});

test('removeSession: forgets the phase (a later requestTransition treats it as a fresh, detached session)', () => {
  const registry = createSessionStatusRegistry();
  registry.requestTransition('s1', 'attaching', 'attach-start');
  registry.removeSession('s1');
  assert.equal(registry.getPhase('s1'), 'detached');
});

test('PHASES and FLAGS are the exact unions', () => {
  assert.deepEqual(PHASES, ['detached', 'attaching', 'resuming', 'live', 'degraded', 'parked', 'exited']);
  assert.deepEqual(FLAGS, ['waiting-approval', 'waiting-input', 'resume-blocked', 'pressure-shed']);
});

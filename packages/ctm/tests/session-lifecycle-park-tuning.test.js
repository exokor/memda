'use strict';
// Session-park tuning: the unit cases for the budget/margin/idle/cap rules, split out of
// tests/session-lifecycle.test.js when that file reached its 1500-line maxFileLines cap. Same
// fixtures and the same lib/session-lifecycle.js entry points -- no new contract.
// @test-inputs: ../lib/session-lifecycle.js ../lib/session-status-ledger.js ../lib/terminal-activity-evidence.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The viewer-vs-agent distinction belongs to the status ledger, driven here through
// the one PTY-chunk classifier rather than a hand-written field.
const { SessionStatusLedger } = require('../lib/session-status-ledger');
const { classifyPtyChunk } = require('../lib/terminal-activity-evidence');

const {
  MemoryBudgetController,
  defaultSessionRssBudgetMB,
  evaluatePark,
  lifecycleConfigFromEnv,
  selectParkVictim,
} = require('../lib/session-lifecycle');

const root = path.join(__dirname, '..');

// Mirrors the sibling fixture in tests/session-lifecycle.test.js (that fixture is pre-existing, so
// it stays there): a live, resumable, idle session with every protection cleared, so a case
// differs only in the signal under test.
function idleSession(overrides = {}) {
  return {
    id: 's1',
    state: 'live',
    liveStatus: 'idle',
    lastMeaningfulActivityAt: 1_000,
    createdAt: 0,
    lastActivatedAt: 0,
    rssMB: 100,
    queueDepth: 0,
    composerDraft: 'empty',
    pinned: false,
    isActiveTab: false,
    isMru: false,
    hasPendingApproval: false,
    hasPendingInput: false,
    hasBackgroundShell: false,
    recentNonStatusActivityAt: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------- budget and margin unit cases

// The budget is 40% of host RAM with NO ceiling. The old 8,192 MB cap is what made the
// lane fire on a normal working set rather than a runaway.
test('defaultSessionRssBudgetMB is 40% of host RAM, floored at 2048 MB and uncapped', () => {
  const GiB = 1024 ** 3;
  const cases = [
    { label: '64 GiB (this host)', bytes: 64 * GiB, expected: 26214 },
    { label: '16 GiB', bytes: 16 * GiB, expected: 6553 },
    { label: '4 GiB (below floor)', bytes: 4 * GiB, expected: 2048 },
    { label: '0 / unknown', bytes: 0, expected: 2048 },
    // The old ceiling would have clamped all three of these to 8192.
    { label: '20 GiB (was the ceiling)', bytes: 20 * GiB, expected: 8192 },
    { label: '32 GiB', bytes: 32 * GiB, expected: 13107 },
    { label: '128 GiB (far above the old ceiling)', bytes: 128 * GiB, expected: 52428 },
  ];
  for (const { label, bytes, expected } of cases) {
    assert.equal(defaultSessionRssBudgetMB(bytes), expected, label);
  }
  assert.ok(defaultSessionRssBudgetMB(128 * GiB) > 8192, 'the 8192 MB ceiling must be gone');
  console.log(`64 GiB -> ${defaultSessionRssBudgetMB(64 * GiB)} MB (old ceiling 8192)`);
});

// Hysteresis. Once the lane has been actionable, overSince survives a dip between the
// budget line and the reclaim-margin line; only a drop below that line disarms it.
test('once actionable the budget lane stays armed down to the reclaim-margin line', () => {
  const budget = new MemoryBudgetController({ budgetMB: 1_000, graceMs: 120_000, reclaimMarginPct: 10 });
  assert.equal(budget.disarmBelowMB, 900);
  const first = budget.observe({ now: 1_000, liveRssMB: 1_001, pressure: 'normal' });
  assert.equal(first.overBudget, true);
  assert.equal(first.actionable, false, 'grace has not elapsed yet');
  assert.equal(first.disarmBelowMB, 900);

  const armed = budget.observe({ now: 121_000, liveRssMB: 1_001, pressure: 'normal' });
  assert.equal(armed.actionable, true, 'over budget for the whole grace window');
  assert.equal(armed.overSince, 1_000);

  // 95% of budget: no longer over budget, still above the 900 MB line -> stays armed.
  const hovering = budget.observe({ now: 122_000, liveRssMB: 950, pressure: 'normal' });
  assert.equal(hovering.overBudget, true, 'still armed above the reclaim-margin line');
  assert.equal(hovering.actionable, true);
  assert.equal(hovering.overSince, 1_000, 'overSince is kept, not restarted');
  assert.equal(hovering.excessMB, 0);

  // 89% of budget: below the line -> disarmed, and the episode resets.
  const disarmed = budget.observe({ now: 123_000, liveRssMB: 890, pressure: 'normal' });
  assert.equal(disarmed.overBudget, false);
  assert.equal(disarmed.actionable, false);
  assert.equal(disarmed.overSince, 0);
  assert.equal(disarmed.disarmBelowMB, 900);
});

test('before the lane was ever actionable, any dip below budget resets the grace clock (today)', () => {
  const budget = new MemoryBudgetController({ budgetMB: 1_000, graceMs: 120_000, reclaimMarginPct: 10 });
  assert.equal(budget.observe({ now: 1_000, liveRssMB: 1_100, pressure: 'normal' }).overSince, 1_000);
  // A dip to 95% (above the margin line, but the lane never became actionable) resets.
  const dipped = budget.observe({ now: 60_000, liveRssMB: 950, pressure: 'normal' });
  assert.equal(dipped.overBudget, false);
  assert.equal(dipped.overSince, 0);
  assert.equal(budget.observe({ now: 61_000, liveRssMB: 1_100, pressure: 'normal' }).overSince, 61_000);
});

// The env override still wins, and 0 still disables the lane outright.
test('CTM_SESSION_RSS_BUDGET_MB overrides the derived budget and 0 disables the lane', () => {
  const forced = lifecycleConfigFromEnv({ CTM_SESSION_RSS_BUDGET_MB: '8192' });
  assert.equal(forced.rssBudgetMB, 8192);
  const controller = new MemoryBudgetController({
    budgetMB: forced.rssBudgetMB, graceMs: forced.rssBudgetGraceMs, reclaimMarginPct: forced.rssBudgetReclaimMarginPct,
  });
  assert.equal(controller.observe({ now: 1_000, liveRssMB: 12_288, pressure: 'normal' }).overBudget, true);

  const off = lifecycleConfigFromEnv({ CTM_SESSION_RSS_BUDGET_MB: '0' });
  assert.equal(off.rssBudgetMB, 0);
  const inert = new MemoryBudgetController({ budgetMB: off.rssBudgetMB, graceMs: off.rssBudgetGraceMs });
  const observed = inert.observe({ now: 1_000, liveRssMB: 999_999, pressure: 'critical' });
  assert.equal(observed.overBudget, false);
  assert.equal(observed.actionable, false);
  assert.equal(observed.disarmBelowMB, 0);
});

// The old fixed ceiling constant is gone; the budget is derived from host RAM.
test('the RSS ceiling constant is gone; the budget derives from the host RAM share', () => {
  const source = fs.readFileSync(path.join(root, 'lib', 'session-lifecycle.js'), 'utf8');
  assert.doesNotMatch(source, /RSS_BUDGET_CEILING_MB/);
  assert.match(source, /function defaultSessionRssBudgetMB/);
});

test('the reclaim margin is clamped to 0..50% at both the reader and the controller', () => {
  assert.equal(lifecycleConfigFromEnv({}).rssBudgetReclaimMarginPct, 10);
  assert.equal(lifecycleConfigFromEnv({ CTM_RSS_BUDGET_RECLAIM_MARGIN_PCT: '80' }).rssBudgetReclaimMarginPct, 50);
  assert.equal(lifecycleConfigFromEnv({ CTM_RSS_BUDGET_RECLAIM_MARGIN_PCT: '-5' }).rssBudgetReclaimMarginPct, 0);
  assert.equal(new MemoryBudgetController({ budgetMB: 1_000, reclaimMarginPct: 90 }).disarmBelowMB, 500);
  assert.equal(new MemoryBudgetController({ budgetMB: 1_000, reclaimMarginPct: -1 }).disarmBelowMB, 1_000);
});

// ---------------------------------------------------------------- idle unit cases

// Agent output 3 minutes ago is activity, so the idle lane must refuse the session.
test('a session still producing agent output is not idle-parked', () => {
  const now = 60 * 60_000;
  const config = lifecycleConfigFromEnv({});
  assert.equal(config.idleCountsOutput, true);
  const result = evaluatePark(idleSession({
    lastMeaningfulActivityAt: now - 40 * 60_000,
    lastPtyOutputAt: now - 3 * 60_000,
  }), { now, connectedClients: 1 }, config);
  assert.equal(result.eligible, false);
  assert.ok(result.protections.includes('idle-threshold'), result.protections.join(','));
  assert.equal(result.idleMs, 40 * 60_000);
  assert.equal(result.trueIdleMs, 3 * 60_000);
});

// With BOTH signals older than the threshold the session is reclaimable.
test('a session with no user activity and no agent output for 40 min is eligible', () => {
  const now = 60 * 60_000;
  const config = lifecycleConfigFromEnv({});
  const result = evaluatePark(idleSession({
    lastMeaningfulActivityAt: now - 40 * 60_000,
    lastPtyOutputAt: now - 40 * 60_000,
  }), { now, connectedClients: 1 }, config);
  assert.equal(result.eligible, true, result.protections.join(','));
  assert.equal(result.trueIdleMs, 40 * 60_000);
});

// CTM_PARK_IDLE_COUNTS_OUTPUT=0 restores the pre-change non-idle comparison.
test('CTM_PARK_IDLE_COUNTS_OUTPUT=0 reproduces today\'s idle decision', () => {
  const now = 60 * 60_000;
  const config = lifecycleConfigFromEnv({ CTM_PARK_IDLE_COUNTS_OUTPUT: '0' });
  assert.equal(config.idleCountsOutput, false);
  const session = idleSession({
    lastMeaningfulActivityAt: now - 40 * 60_000,
    lastPtyOutputAt: now - 3 * 60_000,
  });
  // Today: only user activity counts, so the session is idle enough to be reclaimed.
  const result = evaluatePark(session, { now, connectedClients: 1 }, config);
  assert.equal(result.eligible, true, result.protections.join(','));
  // …and the agent-output stamp still protects it on its own once it is recent enough.
  const protectedByOutput = evaluatePark(
    session,
    { now: (now - 3 * 60_000) + 30_000, connectedClients: 1 },
    config,
  );
  assert.ok(protectedByOutput.protections.includes('pty-output'));
});

// A viewer-provoked repaint is not agent output, so it must not stamp the park blocker.
// The view's lastPtyOutputAt is the status ledger's lastAgentOutputAt (26-record-lifecycle.js
// ); this drives the real classifier + ledger rather than a hand-written field.
test('viewer-provoked output does not count as agent activity', () => {
  const now = 60 * 60_000;
  const config = lifecycleConfigFromEnv({});
  const ledger = new SessionStatusLedger({ sessionId: 's1', providerId: 'claude', now });

  const viewer = classifyPtyChunk({ chunk: 'old prompt repainted by the viewer', viewerProvoked: true });
  assert.equal(viewer.kind, 'viewer:output');
  assert.equal(viewer.agentOutput, false);
  ledger.record(viewer.kind, { at: now - 3 * 60_000, source: 'viewer-repaint' });
  assert.equal(ledger.lastAgentOutputAt, 0, 'VIEWER_OUTPUT must not stamp the agent-output clock');

  // The lifecycle view reads exactly this field.
  const view = idleSession({
    lastMeaningfulActivityAt: now - 40 * 60_000,
    lastPtyOutputAt: Number(ledger.lastAgentOutputAt || 0),
  });
  assert.equal(evaluatePark(view, { now, connectedClients: 1 }, config).eligible, true);

  // Control: the same chunk classified as agent output is activity and refuses the park.
  const agent = classifyPtyChunk({ chunk: 'agent writes a line of output' });
  assert.equal(agent.kind, 'agent:output');
  ledger.record(agent.kind, { at: now - 3 * 60_000, source: 'pty' });
  assert.equal(ledger.lastAgentOutputAt, now - 3 * 60_000);
  const agentView = idleSession({
    lastMeaningfulActivityAt: now - 40 * 60_000,
    lastPtyOutputAt: Number(ledger.lastAgentOutputAt || 0),
  });
  const refused = evaluatePark(agentView, { now, connectedClients: 1 }, config);
  assert.equal(refused.eligible, false);
  assert.ok(refused.protections.includes('idle-threshold'));
});

// The pressure-relief config (idleParkAfterMs: 0) is unchanged -- same victim, same
// true-idle ranking as before.
test('pressure-relief victim selection is unchanged (same victim with the flag on and off)', () => {
  const now = 60 * 60_000;
  const sessions = [
    idleSession({ id: 'streaming-giant', rssMB: 300, lastMeaningfulActivityAt: now - 50 * 60_000, lastPtyOutputAt: now - 6 * 60_000 }),
    idleSession({ id: 'genuinely-idle', rssMB: 100, lastMeaningfulActivityAt: now - 20 * 60_000, lastPtyOutputAt: now - 20 * 60_000 }),
  ];
  const on = { ...lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' }), idleCountsOutput: true };
  const off = { ...on, idleCountsOutput: false };
  const host = { now, connectedClients: 1 };
  assert.equal(selectParkVictim(sessions, host, on, { pressure: true })?.id, 'genuinely-idle');
  assert.equal(
    selectParkVictim(sessions, host, off, { pressure: true })?.id,
    selectParkVictim(sessions, host, on, { pressure: true })?.id,
    'must not move pressure-lane victim ranking',
  );
});

// ---------------------------------------------------------------- cap unit cases

// Under the cap, recent non-status activity is a hard protection; activation cooldown
// stays a ranking penalty (the cap must remain enforceable).
test('the cap lane protects recent activity but still ranks a recently activated session last', () => {
  const now = 20 * 60_000;
  const config = {
    ...lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1' }),
    capEnforcement: true,
    idleParkAfterMs: 0,
    disconnectCollapseMs: 0,
  };
  assert.equal(config.capProtectRecent, true);
  const host = { now, connectedClients: 1 };

  const touched = evaluatePark(idleSession({
    id: 'touched', lastMeaningfulActivityAt: now - 10 * 60_000, recentNonStatusActivityAt: now - 30_000,
  }), host, config);
  assert.equal(touched.eligible, false);
  assert.ok(touched.protections.includes('recent-activity'), touched.protections.join(','));

  const activated = idleSession({
    id: 'activated', lastMeaningfulActivityAt: now - 12 * 60_000, lastActivatedAt: now - 30_000,
  });
  const decision = evaluatePark(activated, host, config);
  assert.equal(decision.eligible, true, decision.protections.join(','));
  assert.equal(decision.protections.includes('cooldown'), false, 'cooldown stays a ranking penalty under the cap');

  const cold = idleSession({ id: 'cold', lastMeaningfulActivityAt: now - 11 * 60_000 });
  const victim = selectParkVictim([activated, cold], host, config);
  assert.equal(victim?.id, 'cold', 'the recently activated session is ranked last');
});

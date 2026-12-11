'use strict';
const S = require('../state');
const pidleSession = require('../parts/01-idle-session');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');


// The park decision reads the
// agent's composer row from the server's own headless mirror. Browser keystroke presence never
// produces a `draft` protection.
// @test-inputs: ../../../lib/park-composer-draft.js ../../../lib/ws/lifecycle.js ../../../server.js ../../../public/js/terminal/runtime-06.js ../../../server/


{ const __split_t = require('node:test'); S.describe = __split_t.describe; }





{ const __split_t = require('../../helpers/source-slice'); S.extractFunctionSource = __split_t.extractFunctionSource; }
{ const __split_t = require('../../../lib/park-composer-draft'); S.composerDraftVerdict = __split_t.composerDraftVerdict; S.readComposerDraft = __split_t.readComposerDraft; S.PARK_COMPOSER_READ_TIMEOUT_MS = __split_t.PARK_COMPOSER_READ_TIMEOUT_MS; }

S.root = path.join(S.__dirname, '..');
S.row = (text, patch = {}) => ({ text, wrapped: false, dim: false, ...patch });

{ const __split_t = require('../../../lib/session-lifecycle'); S.ActivationGate = __split_t.ActivationGate; S.LifecycleDiagnostics = __split_t.LifecycleDiagnostics; S.MemoryBudgetController = __split_t.MemoryBudgetController; S.PressureController = __split_t.PressureController; S.WAKE_SKIP_REASONS = __split_t.WAKE_SKIP_REASONS; S.classifyWakeOutcome = __split_t.classifyWakeOutcome; S.derivePressure = __split_t.derivePressure; S.describePressureCause = __split_t.describePressureCause; S.lifecycleConfigFromEnv = __split_t.lifecycleConfigFromEnv; S.automaticParkSweepPolicy = __split_t.automaticParkSweepPolicy; S.defaultSessionRssBudgetMB = __split_t.defaultSessionRssBudgetMB; S.evaluateManualPark = __split_t.evaluateManualPark; S.evaluatePark = __split_t.evaluatePark; S.summarizeParkEligibility = __split_t.summarizeParkEligibility; S.selectParkVictim = __split_t.selectParkVictim; S.sessionMemoryMB = __split_t.sessionMemoryMB; }
{ const __split_t = require('../../../lib/status-sample-cadence'); S.statusSampleCadenceMs = __split_t.statusSampleCadenceMs; S.STATUS_FAST_SAMPLE_MS = __split_t.STATUS_FAST_SAMPLE_MS; }

test('lifecycle config keeps destructive rollout controls off while the live-session count limit stays removed', () => {
  const defaults = S.lifecycleConfigFromEnv({});
  // Idle reclaim is default-ON; the protections below are what keep it safe.
  assert.equal(defaults.idlePark, true);
  assert.equal(defaults.pressurePark, true);
  assert.equal(defaults.idleParkAfterMs, 30 * 60_000);
  assert.equal(defaults.parkIdleFloorMs, 5 * 60_000);
  assert.equal(defaults.parkCpuActivePct, 5);
  assert.equal(defaults.parkOutputQuietMs, 60_000);
  assert.equal(defaults.parkVisibilityGraceMs, 5 * 60_000);
  assert.equal(defaults.visibilityFailsafe, true);
  assert.equal(defaults.busyTruth, true);
  assert.equal(defaults.idleFloor, true);
  assert.equal(defaults.parkJournal, true);
  assert.equal(defaults.pressureTrimFirst, true);
  assert.equal(defaults.disconnectCollapseMs, 30 * 60_000);
  // The count limit is removed outright: there is no key for a reader to find (the flag is inert
  // and `ignoredLiveSessionCapNotice()` is the one boot line that says so).
  assert.equal('maxLiveSessions' in defaults, false);
  assert.equal(defaults.activateMaxConcurrent, 2);
  assert.equal(defaults.parkPreSignalGraceMs, 50);
  assert.equal(defaults.prewarm, false);
  assert.equal(defaults.prewarmTtlMs, 60_000);
  assert.equal(defaults.idleParkShadow, false);
  assert.equal(defaults.rssBudgetMB, S.defaultSessionRssBudgetMB());
  assert.ok(defaults.rssBudgetMB > 0);
  assert.equal(defaults.rssBudgetGraceMs, 120_000);
  // The session-park-aggressiveness knobs are
  // default-ON in source, except the reclaim margin, which defaults to 10%.
  assert.equal(defaults.rssBudgetReclaimMarginPct, 10);
  assert.equal(defaults.idleCountsOutput, true);
  assert.equal(defaults.capProtectRecent, true);
  // Read here so the sibling read sites share one config object.
  assert.equal(defaults.driftDeferForeground, true);
  assert.equal(defaults.parkRefusalDedup, true);
  assert.equal(defaults.parkRefusalRepeatMs, 10 * 60_000);
  assert.equal(defaults.rssWhaleMB, 2048);
  assert.equal(defaults.wakeAttributionMaxMs, 120_000);
  assert.equal(defaults.prewarmTopK, 1);
  // Warn's byte-freeing lever is default-ON, with a grace period before it
  // fires and a minimum trim-freed threshold below which trim is deemed not to be working.
  assert.equal(defaults.warnTierPark, true);
  assert.equal(defaults.warnParkGraceMs, 120_000);
  assert.equal(defaults.warnTrimMinMB, 16);

  // CTM_MAX_LIVE_SESSIONS is set here ON PURPOSE: the count limit is gone, so the value is
  // ignored and the key reads 0 ("unlimited") whatever the env holds (asserted in the deepEqual).
  const configured = S.lifecycleConfigFromEnv({
    CTM_IDLE_PARK: '1', CTM_PRESSURE_PARK: '0', CTM_IDLE_PARK_AFTER_MS: '1234',
    CTM_PARK_DISCONNECT_COLLAPSE_MS: '2345', CTM_PARK_MAX_PER_SWEEP: '3',
    CTM_PARK_COOLDOWN_MS: '4567', CTM_MAX_LIVE_SESSIONS: '4',
    CTM_ACTIVATE_MAX_CONCURRENT: '5', CTM_ACTIVATE_THROTTLE_MS: '6789',
    CTM_RESOURCE_SAMPLE_MS: '0', CTM_PARK_PRE_SIGNAL_GRACE_MS: '123',
    CTM_PARK_TERM_GRACE_MS: '9876',
    CTM_PREWARM: '1', CTM_PREWARM_TTL_MS: '4321',
    CTM_IDLE_PARK_SHADOW: '1',
    CTM_SESSION_RSS_BUDGET_MB: '512', CTM_RSS_BUDGET_GRACE_MS: '3456',
    CTM_SESSION_RSS_WHALE_MB: '256', CTM_WAKE_ATTRIBUTION_MAX_MS: '98765',
    CTM_PREWARM_TOP_K: '2', CTM_PRESSURE_SWAP_WARN: '0.7',
    CTM_PRESSURE_SWAP_CRIT: '0.85', CTM_PRESSURE_PAGEOUT_WARN: '400',
    CTM_PRESSURE_PAGEOUT_CRIT: '1500',
    CTM_PARK_IDLE_FLOOR_MS: '3000', CTM_PARK_CPU_ACTIVE_PCT: '7',
    CTM_PARK_OUTPUT_QUIET_MS: '4000', CTM_PARK_VISIBILITY_GRACE_MS: '5000',
    CTM_PARK_VISIBILITY_FAILSAFE: '0', CTM_PARK_BUSY_TRUTH: '0',
    CTM_PARK_IDLE_FLOOR: '0', CTM_PARK_JOURNAL: '0', CTM_PRESSURE_TRIM_FIRST: '0',
    // The new warn-tier-park knobs.
    CTM_WARN_TIER_PARK: '0', CTM_WARN_PARK_GRACE_MS: '111', CTM_WARN_TRIM_MIN_MB: '22',
    // The session-park-aggressiveness knobs (every boolean at '0'
    // reads false; the margin is numeric).
    CTM_RSS_BUDGET_RECLAIM_MARGIN_PCT: '25', CTM_PARK_IDLE_COUNTS_OUTPUT: '0',
    CTM_CAP_PROTECT_RECENT: '0', CTM_DRIFT_DEFER_FOREGROUND: '0',
    CTM_PARK_REFUSAL_DEDUP: '0', CTM_PARK_REFUSAL_REPEAT_MS: '60000',
  });
  assert.deepEqual(configured, {
    idlePark: true, pressurePark: false, idleParkAfterMs: 1234,
    disconnectCollapseMs: 2345, parkMaxPerSweep: 3, parkCooldownMs: 4567,
    capMruFloorMs: 5 * 60_000,
    activateMaxConcurrent: 5, activateThrottleMs: 6789,
    resourceSampleMs: 0, parkPreSignalGraceMs: 123, parkTermGraceMs: 9876,
    prewarm: true, prewarmTtlMs: 4321,
    idleParkShadow: true, rssBudgetMB: 512,
    rssBudgetGraceMs: 3456, rssWhaleMB: 256, wakeAttributionMaxMs: 98765,
    rssBudgetReclaimMarginPct: 25, idleCountsOutput: false, capProtectRecent: false,
    driftDeferForeground: false, parkRefusalDedup: false, parkRefusalRepeatMs: 60000,
    prewarmTopK: 2, pressureSwapWarn: 0.7, pressureSwapCrit: 0.85,
    pressurePageoutWarn: 400, pressurePageoutCrit: 1500,
    parkIdleFloorMs: 3000, parkCpuActivePct: 7, parkOutputQuietMs: 4000,
    parkVisibilityGraceMs: 5000, visibilityFailsafe: false, busyTruth: false,
    idleFloor: false, parkJournal: false, pressureTrimFirst: false,
    warnTierPark: false, warnParkGraceMs: 111, warnTrimMinMB: 22,
  });
});

// The live-session COUNT limit is removed, and so is the code that read it. Whatever
// CTM_MAX_LIVE_SESSIONS holds --
// unset, the old 50 default, or anything else -- the config object has no such key, no wake is
// refused for count (server/parts/26-record-lifecycle.js#_reserveLifecycleWakeSlot admits
// unconditionally) and no session is parked for count. Memory-pressure parking is the remaining
// protection and is untouched; the one trace of the flag is the boot notice
// (tests/lifecycle-live-session-cap-notice.test.js).
test('the live-session count limit is gone: the config object carries no maxLiveSessions key', () => {
  assert.equal('maxLiveSessions' in S.lifecycleConfigFromEnv({}), false, 'unset -> no key');
  assert.equal('maxLiveSessions' in S.lifecycleConfigFromEnv({ CTM_MAX_LIVE_SESSIONS: '50' }), false, 'the old default is ignored');
  assert.equal('maxLiveSessions' in S.lifecycleConfigFromEnv({ CTM_MAX_LIVE_SESSIONS: '4' }), false, 'any other value is ignored too');
  assert.equal('maxLiveSessions' in S.lifecycleConfigFromEnv({ CTM_MAX_LIVE_SESSIONS: '0' }), false, '0 is ignored as well');
  // No reader was left behind: the readers that treated `<= 0` as unlimited are deleted too.
  assert.equal(typeof S.lifecycleConfigFromEnv({}).maxLiveSessions, 'undefined');
});

// Honesty sweep: envBool used to run TWO parsers depending on whether
// it saw the real process.env (canonical env-flags registry: 1/true/yes/on vs
// 0/false/no/off) or an injected test env (a bespoke `=== '1'` check that
// silently rejected 'true'/'TRUE'/'yes'/'on'). Every test in this file injects
// env objects, so the suite was exercising a laxer parser than production ever
// saw. This proves the injected-env path now matches the canonical token set.
test('envBool (via lifecycleConfigFromEnv) treats injected-env "true"/"TRUE" as truthy like production', () => {
  assert.equal(
    S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_PRESSURE_PARK: 'true' }).pressurePark,
    true,
    'lowercase "true" must be truthy in the injected-env path, matching env-flags\' TRUTHY_TOKENS',
  );
  assert.equal(
    S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_PRESSURE_PARK: 'TRUE' }).pressurePark,
    true,
    'case-insensitive: "TRUE" must be truthy too',
  );
  assert.equal(
    S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_PRESSURE_PARK: 'no' }).pressurePark,
    false,
    '"no" must be falsy, matching env-flags\' FALSY_TOKENS',
  );
  // Unrecognized garbage falls back to the caller-supplied default (env-flags
  // behavior), not a hard `false` from a naive `=== '1'` comparison.
  assert.equal(
    S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_PRESSURE_PARK: 'banana' }).pressurePark,
    true,
    'unrecognized token falls back to the registered/caller default (true for CTM_PRESSURE_PARK)',
  );
});

test('park policy protects work, approvals, queues, drafts, pins, MRU, and cooldown', () => {
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_IDLE_PARK_AFTER_MS: '1000', CTM_PARK_IDLE_FLOOR: '0' });
  const host = { now: 10_000, connectedClients: 1 };
  assert.equal(S.evaluatePark(pidleSession.idleSession(), host, config).eligible, true);

  const protectedCases = [
    ['running', { liveStatus: 'running' }],
    ['restore', { isRestoring: true }],
    ['approval', { hasPendingApproval: true }],
    ['input', { hasPendingInput: true }],
    ['queue', { queueDepth: 1 }],
    ['draft', { composerDraft: 'text' }],
    ['pinned', { pinned: true }],
    ['active-tab', { isActiveTab: true }],
    ['mru', { isMru: true }],
    ['background-shell', { hasBackgroundShell: true }],
    ['recent-activity', { recentNonStatusActivityAt: 9_500 }],
    ['cooldown', { lastActivatedAt: 9_500 }],
  ];
  for (const [reason, patch] of protectedCases) {
    const result = S.evaluatePark(pidleSession.idleSession(patch), host, config);
    assert.equal(result.eligible, false, reason);
    assert.ok(result.protections.includes(reason), `${reason}: ${result.protections.join(',')}`);
  }
});

// The incident regression. Draft truth is the
// agent's composer row on screen; browser presence and any 24 h stamp are gone.
test('park policy protects non-resumable sessions and refuses only visible composer text', () => {
  const now = 100_000;
  const host = { now, connectedClients: 1 };
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_IDLE_PARK_AFTER_MS: '1000', CTM_PARK_IDLE_FLOOR: '0' });
  const notResumable = S.evaluatePark(pidleSession.idleSession({ resumable: false }), host, config);
  assert.ok(notResumable.protections.includes('not-resumable'));

  // Visible text is a real draft, for an automatic and for a user-requested park alike.
  const text = pidleSession.idleSession({ composerDraft: 'text' });
  assert.deepEqual(S.evaluatePark(text, host, config).protections.filter(p => p === 'draft'), ['draft']);
  assert.equal(S.evaluatePark(text, host, config).protections.includes('composer-unknown'), false);
  assert.ok(S.evaluateManualPark(text, host, config).protections.includes('draft'));

  // An empty composer row protects nothing (this is the phantom-draft incident).
  const empty = pidleSession.idleSession({ composerDraft: 'empty' });
  assert.equal(S.evaluatePark(empty, host, config).eligible, true);
  assert.equal(S.evaluateManualPark(empty, host, config).protections.includes('draft'), false);

  // An unreadable screen is its own protection; a user who asked proceeds anyway.
  const unknown = pidleSession.idleSession({ composerDraft: 'unknown' });
  const autoUnknown = S.evaluatePark(unknown, host, config);
  assert.ok(autoUnknown.protections.includes('composer-unknown'));
  assert.equal(autoUnknown.protections.includes('draft'), false);
  const manualUnknown = S.evaluateManualPark(unknown, host, config);
  assert.equal(manualUnknown.protections.includes('draft'), false);
  assert.equal(manualUnknown.protections.includes('composer-unknown'), false);
  assert.equal(manualUnknown.eligible, true);

  // 'unread' (never read yet) protects nothing either way.
  const unread = pidleSession.idleSession({ composerDraft: 'unread' });
  assert.equal(S.evaluatePark(unread, host, config).protections.includes('draft'), false);
  assert.equal(S.evaluatePark(unread, host, config).protections.includes('composer-unknown'), false);
  assert.equal(S.evaluateManualPark(unread, host, config).protections.includes('draft'), false);
});

test('disconnect collapse requires a continuous zero-client dwell', () => {
  const config = S.lifecycleConfigFromEnv({
    CTM_IDLE_PARK: '1',
    CTM_IDLE_PARK_AFTER_MS: '1000',
    CTM_PARK_DISCONNECT_COLLAPSE_MS: '5000',
  });
  const session = pidleSession.idleSession({ lastMeaningfulActivityAt: 1_000, lastClientDisconnectAt: 8_000 });
  const early = S.evaluatePark(session, { now: 10_000, connectedClients: 0 }, config);
  assert.ok(early.protections.includes('disconnect-dwell'));
  const elapsed = S.evaluatePark(session, { now: 13_001, connectedClients: 0 }, config);
  assert.equal(elapsed.protections.includes('disconnect-dwell'), false);
});

test('disconnect cannot shorten the configured automatic park threshold', () => {
  const config = S.lifecycleConfigFromEnv({
    CTM_IDLE_PARK: '1',
    CTM_IDLE_PARK_AFTER_MS: '30000',
    CTM_PARK_DISCONNECT_COLLAPSE_MS: '5000',
  });
  const session = pidleSession.idleSession({ lastMeaningfulActivityAt: 10_000 });
  const disconnected = S.evaluatePark(session, { now: 20_000, connectedClients: 0 }, config);
  assert.equal(disconnected.eligible, false);
  assert.equal(disconnected.thresholdMs, 5 * 60_000);
  assert.equal(S.evaluatePark(session, { now: 20_000, connectedClients: 1 }, config).eligible, false);
});

test('pressure changes ordering and sweep breadth without lowering the idle threshold', () => {
  const config = S.lifecycleConfigFromEnv({
    CTM_IDLE_PARK: '1',
    CTM_IDLE_PARK_AFTER_MS: '1800000',
    CTM_PARK_DISCONNECT_COLLAPSE_MS: '600000',
    CTM_PARK_MAX_PER_SWEEP: '2',
  });

  const normal = S.automaticParkSweepPolicy(config, { pressure: 'normal', liveCount: 9 });
  // Warn no longer gets an unconditional "+1" bump -- it now parks only once
  // warnPark is armed (warnPersistedMs past grace, trim freed less than warnTrimMinMB).
  // With neither passed here (both default 0), warnPark is false and warn.maxParks is 0 --
  // this is the intended "warn previously parked unconditionally" expectation change;
  // see the dedicated warn-tier-park test file for the armed case.
  const warn = S.automaticParkSweepPolicy(config, { pressure: 'warn', liveCount: 9 });
  const warnArmed = S.automaticParkSweepPolicy(config, {
    pressure: 'warn', liveCount: 9, warnPersistedMs: 120_000, trimFreedMB: 0,
  });
  const critical = S.automaticParkSweepPolicy(config, { pressure: 'critical', liveCount: 9 });

  for (const policy of [normal, warn, warnArmed, critical]) {
    assert.equal(policy.config.idleParkAfterMs, 30 * 60_000);
    assert.equal(policy.config.disconnectCollapseMs, 30 * 60_000);
  }
  assert.deepEqual(
    [normal.maxParks, normal.pressureMode, warn.maxParks, warn.pressureMode, warn.warnPark, critical.maxParks, critical.pressureMode],
    [2, false, 0, true, false, 9, true],
  );
  assert.equal(warnArmed.warnPark, true);
  assert.equal(warnArmed.maxParks, 2, 'armed warn parks parkMaxPerSweep, same as normal -- no +1 bump');
});

test('victim selection is LRU and uses higher RSS as the deterministic tie-break', () => {
  const sessions = [
    pidleSession.idleSession({ id: 'new', lastMeaningfulActivityAt: 8_000, rssMB: 900 }),
    pidleSession.idleSession({ id: 'old-small', lastMeaningfulActivityAt: 2_000, rssMB: 100 }),
    pidleSession.idleSession({ id: 'old-large', lastMeaningfulActivityAt: 2_000, rssMB: 400 }),
  ];
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1', CTM_IDLE_PARK_AFTER_MS: '1', CTM_PARK_IDLE_FLOOR: '0' });
  assert.equal(S.selectParkVictim(sessions, { now: 10_000, connectedClients: 1 }, config)?.id, 'old-large');
});

test('pressure controller requires two normal samples before clearing pressure', () => {
  const controller = new S.PressureController();
  assert.equal(controller.observe('critical'), 'critical');
  assert.equal(controller.observe('normal'), 'critical');
  assert.equal(controller.observe('warn'), 'warn');
  assert.equal(controller.observe('normal'), 'warn');
  assert.equal(controller.observe('normal'), 'normal');
});

test('pressure v2 derives critical from a synthetic high-swap sample even with a normal kernel level', () => {
  const sample = JSON.parse(fs.readFileSync(
    path.join(S.__dirname, 'fixtures/lifecycle-pressure-swap-sample.json'),
    'utf8',
  ));
  const result = S.derivePressure(sample);
  assert.equal(result.level, 'critical');
  assert.equal(result.components.swap, 'critical');
});

test('pressure v2 requires sustained pageouts and preserves controller hysteresis', () => {
  assert.equal(S.derivePressure({ kernelLevel: 'normal', pageoutRate: 2500, pageoutSustainedSamples: 1 }).level, 'normal');
  assert.equal(S.derivePressure({ kernelLevel: 'normal', pageoutRate: 2500, pageoutSustainedSamples: 2 }).level, 'critical');
  const controller = new S.PressureController();
  assert.equal(controller.observe({ kernelLevel: 'normal', swapPct: 0.95 }).level, 'critical');
  assert.equal(controller.observe({ kernelLevel: 'normal', swapPct: 0.1 }).level, 'critical');
  assert.equal(controller.observe({ kernelLevel: 'normal', swapPct: 0.1 }).level, 'normal');
});

test('pressure cause identifies the signal that crossed its configured threshold', () => {
  assert.deepEqual(
    S.describePressureCause(
      { kernelLevel: 'normal', swapPct: 0.9028, pageoutRate: 0, pageoutSustainedSamples: 0 },
      {},
      'critical',
    ),
    { kind: 'swap', level: 'critical', value: 0.9028 },
  );
  assert.deepEqual(
    S.describePressureCause(
      { kernelLevel: 'normal', swapPct: 0.1, pageoutRate: 0, pageoutSustainedSamples: 0 },
      {},
      'critical',
    ),
    { kind: 'recovering', level: 'critical', value: null },
  );
});

test('pressure relief explains one primary safety blocker per live session', () => {
  const now = 10_000;
  const config = {
    ...S.lifecycleConfigFromEnv({}),
    idleParkAfterMs: 0,
    disconnectCollapseMs: 0,
    parkCooldownMs: 0,
  };
  const result = S.summarizeParkEligibility([
    pidleSession.idleSession({ id: 'running', liveStatus: 'running', isMru: true }),
    pidleSession.idleSession({ id: 'selected', isActiveTab: true, isMru: true }),
  ], { now, connectedClients: 1 }, config);

  assert.deepEqual(result, {
    eligibleCount: 0,
    blockers: [
      { reason: 'running', count: 1 },
      { reason: 'active-tab', count: 1 },
    ],
  });
});

test('manual park eligibility ignores presentation protections but preserves active-work safety', () => {
  const now = 10_000;
  const host = { now, connectedClients: 1 };
  const config = S.lifecycleConfigFromEnv({});
  const selected = pidleSession.idleSession({
    id: 'selected',
    isActiveTab: true,
    isMru: true,
    pinned: true,
    recentNonStatusActivityAt: now,
    lastActivatedAt: now,
  });

  assert.equal(S.evaluateManualPark(selected, host, config).eligible, false);
  assert.ok(S.evaluateManualPark(selected, host, config).protections.includes('pinned'));
  assert.equal(selected.isActiveTab, true, 'manual evaluation must not mutate the live view');
  assert.equal(S.evaluateManualPark(
    pidleSession.idleSession({ id: 'running', liveStatus: 'running', isActiveTab: true }),
    host,
    config,
  ).eligible, false);
  assert.equal(S.evaluateManualPark(
    pidleSession.idleSession({ id: 'shell', hasBackgroundShell: true, isActiveTab: true }),
    host,
    config,
  ).eligible, false);
  assert.equal(S.evaluateManualPark(
    pidleSession.idleSession({ id: 'prompt', liveStatus: 'waiting_input', isActiveTab: true }),
    host,
    config,
  ).eligible, true);
  assert.equal(S.evaluateManualPark(
    pidleSession.idleSession({ id: 'resuming', liveStatus: 'resuming', isActiveTab: true }),
    host,
    config,
  ).eligible, true);
});

test('automatic parking fails closed on busy truth, queue uncertainty, and visibility grace', () => {
  const now = 10 * 60_000;
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const cases = [
    ['cpu-active', { cpuPct: 6 }],
    ['pty-output', { lastPtyOutputAt: now - 10_000 }],
    ['visibility-grace', { visibilityGraceUntil: now + 1 }],
    ['waiting-input', { liveStatus: 'waiting_input' }],
    ['waiting-input', { liveStatus: 'resuming' }],
    ['queue-unknown', { queueDepth: -1 }],
  ];
  for (const [protection, patch] of cases) {
    const result = S.evaluatePark(pidleSession.idleSession(patch), { now, connectedClients: 1 }, config);
    assert.equal(result.eligible, false, protection);
    assert.ok(result.protections.includes(protection), `${protection}: ${result.protections.join(',')}`);
  }
});

test('automatic idle floor cannot be zeroed while explicitly named manual parking is unchanged', () => {
  const now = 10 * 60_000;
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const recentlyIdle = pidleSession.idleSession({ lastMeaningfulActivityAt: now - 60_000 });
  const automatic = S.evaluatePark(recentlyIdle, { now, connectedClients: 1 }, config);
  assert.equal(automatic.eligible, false);
  assert.equal(automatic.thresholdMs, 5 * 60_000);
  assert.ok(automatic.protections.includes('idle-threshold'));
  assert.equal(S.evaluateManualPark(recentlyIdle, { now, connectedClients: 1 }, config).eligible, true);
});

test('pressure victim selection uses true PTY idle time instead of stale meaningful activity', () => {
  const now = 60 * 60_000;
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const sessions = [
    pidleSession.idleSession({
      id: 'streaming-giant', rssMB: 300,
      lastMeaningfulActivityAt: now - 50 * 60_000,
      lastPtyOutputAt: now - 6 * 60_000,
    }),
    pidleSession.idleSession({
      id: 'genuinely-idle', rssMB: 100,
      lastMeaningfulActivityAt: now - 20 * 60_000,
      lastPtyOutputAt: now - 20 * 60_000,
    }),
  ];
  assert.equal(S.selectParkVictim(
    sessions,
    { now, connectedClients: 1 },
    config,
    { pressure: true },
  )?.id, 'genuinely-idle');
});

test('RSS budget controller applies grace for soft pressure and bypasses it for critical pressure', () => {
  const budget = new S.MemoryBudgetController({ budgetMB: 512, graceMs: 120_000 });
  assert.deepEqual(budget.observe({ now: 1_000, liveRssMB: 700, pressure: 'normal' }), {
    overBudget: true, actionable: false, hard: false, overSince: 1_000, excessMB: 188,
    inputKind: 'rss', inputMB: 700, disarmBelowMB: 512 * 0.9,
  });
  assert.equal(budget.observe({ now: 121_001, liveRssMB: 700, pressure: 'normal' }).actionable, true);
  assert.equal(budget.observe({ now: 2_000, liveRssMB: 700, pressure: 'critical' }).actionable, true);
  assert.equal(budget.observe({ now: 3_000, liveRssMB: 400, pressure: 'normal' }).overBudget, false);
});

// Decisions run on footprint truth, not
// summed RSS, whenever every live session has a footprint sample.
test('budget observe() engages on footprint truth, not RSS, when every session has a sample', () => {
  const budget = new S.MemoryBudgetController({ budgetMB: 2_000, graceMs: 0 });
  // 6 sessions {rssMB 862, footprintMB 478}: RSS total is 5,172 (already over budget on
  // RSS too), but the assertion is on WHICH input the controller reports, not merely
  // whether it is over -- footprint totals 2,868, a materially different excess than RSS's.
  const liveFootprintMB = 6 * 478;
  const liveRssMB = 6 * 862;
  const result = budget.observe({ now: 10_000, liveRssMB, liveFootprintMB, pressure: 'normal' });
  assert.equal(result.overBudget, true);
  assert.equal(result.inputKind, 'footprint');
  assert.equal(result.inputMB, 2_868);
  assert.equal(result.excessMB, 868);
});

test('victim selection under pressure ranks by footprint, not RSS, when footprint disagrees with RSS', () => {
  const now = 60 * 60_000;
  const config = S.lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '0' });
  const sessions = [
    pidleSession.idleSession({
      id: 'big-rss-small-footprint', rssMB: 600, footprintMB: 200,
      lastMeaningfulActivityAt: now - 20 * 60_000,
      lastPtyOutputAt: now - 20 * 60_000,
    }),
    pidleSession.idleSession({
      id: 'small-rss-big-footprint', rssMB: 400, footprintMB: 350,
      lastMeaningfulActivityAt: now - 20 * 60_000,
      lastPtyOutputAt: now - 20 * 60_000,
    }),
  ];
  const victim = S.selectParkVictim(sessions, { now, connectedClients: 1 }, config, { pressure: true });
  assert.equal(victim?.id, 'small-rss-big-footprint');
});

// A session with no footprint sample yet falls back to RSS at every site.
test('sessionMemoryMB falls back to rssMB when footprintMB has not been sampled', () => {
  assert.equal(S.sessionMemoryMB({ rssMB: 400, footprintMB: null }), 400);
  assert.equal(S.sessionMemoryMB({ rssMB: 400, footprintMB: undefined }), 400);
  assert.equal(S.sessionMemoryMB({ rssMB: 400, footprintMB: 250 }), 250);
});

test('budget observe() falls back to RSS when footprint is null, and logs the fallback at most once per hour', () => {
  const budget = new S.MemoryBudgetController({ budgetMB: 500, graceMs: 0 });
  const originalLog = console.log;
  const logged = [];
  console.log = (...args) => logged.push(args.join(' '));
  try {
    const first = budget.observe({ now: 1_000, liveRssMB: 700, liveFootprintMB: null, pressure: 'normal' });
    assert.equal(first.inputKind, 'rss');
    assert.equal(first.inputMB, 700);
    assert.equal(first.overBudget, true);
    budget.observe({ now: 2_000, liveRssMB: 700, liveFootprintMB: null, pressure: 'normal' });
    budget.observe({ now: 3_000, liveRssMB: 700, liveFootprintMB: null, pressure: 'normal' });
    const fallbackLogs = logged.filter(line => line.includes('budget-input=rss-fallback'));
    assert.equal(fallbackLogs.length, 1);
    budget.observe({ now: 1_000 + 3_600_000, liveRssMB: 700, liveFootprintMB: null, pressure: 'normal' });
    const fallbackLogsAfterHour = logged.filter(line => line.includes('budget-input=rss-fallback'));
    assert.equal(fallbackLogsAfterHour.length, 2);
  } finally {
    console.log = originalLog;
  }
});

// The lifecycle sweep used to sum raw RSS/footprint
// itself and hand observe() the two aggregates. That aggregation now lives inside the seam
// (MemoryBudgetController.observe({ sessions })). This is the parity pin: controller A is fed
// the OLD sweep expressions (legacyBudgetInputs, copied verbatim from _runLifecycleSweep),
// controller B is handed the session array. Every verdict, across a stateful sequence
// (grace window, normal -> critical, a dip below the disarm line), must be byte-identical.
function legacyBudgetInputs(sessions) {
  const liveRssMB = sessions.reduce((sum, session) => sum + Number(session.rssMB || 0), 0);
  // Null (not a partial sum) the moment ANY live session lacks a footprint sample.
  const liveFootprintMB = sessions.some(session => session.footprintMB == null)
    ? null
    : sessions.reduce((sum, session) => sum + Number(session.footprintMB || 0), 0);
  return { liveRssMB, liveFootprintMB };
}

test('observe({ sessions }) derives byte-identical verdicts to the legacy sweep aggregation', () => {
  const ALL_FOOTPRINT = [{ id: 'a', rssMB: 800, footprintMB: 500 }, { id: 'b', rssMB: 700, footprintMB: 600 }];
  const ONE_LACKS = [{ id: 'a', rssMB: 800, footprintMB: 500 }, { id: 'b', rssMB: 700, footprintMB: null }];
  const GARBAGE = [{ id: 'a', rssMB: null, footprintMB: null }, { id: 'b' }, { id: 'c', rssMB: 900, footprintMB: null }];
  const BIG = [{ id: 'a', rssMB: 1_300, footprintMB: 1_300 }, { id: 'b', rssMB: 1_300, footprintMB: 1_300 }];
  const SMALL = [{ id: 'a', rssMB: 500, footprintMB: 500 }, { id: 'b', rssMB: 500, footprintMB: 500 }];
  const FP_UNDER_RSS_OVER = [{ id: 'a', rssMB: 1_200, footprintMB: 600 }, { id: 'b', rssMB: 1_200, footprintMB: 600 }];
  const FP_OVER_RSS_UNDER = [{ id: 'a', rssMB: 600, footprintMB: 1_200 }, { id: 'b', rssMB: 600, footprintMB: 1_200 }];

  const configs = [
    { budgetMB: 2_000, graceMs: 120_000, reclaimMarginPct: 10 },
    { budgetMB: 0, graceMs: 120_000, reclaimMarginPct: 10 },
  ];
  const scenarios = [
    { label: 'empty set', steps: [{ now: 1_000, pressure: 'normal', sessions: [] }, { now: 130_000, pressure: 'normal', sessions: [] }, { now: 140_000, pressure: 'critical', sessions: [] }] },
    { label: 'all footprint', steps: [{ now: 1_000, pressure: 'normal', sessions: ALL_FOOTPRINT }, { now: 130_000, pressure: 'normal', sessions: ALL_FOOTPRINT }, { now: 140_000, pressure: 'critical', sessions: ALL_FOOTPRINT }] },
    { label: 'one lacks footprint (rss fallback)', steps: [{ now: 1_000, pressure: 'normal', sessions: ONE_LACKS }, { now: 130_000, pressure: 'normal', sessions: ONE_LACKS }] },
    { label: 'missing/null rss', steps: [{ now: 1_000, pressure: 'normal', sessions: GARBAGE }, { now: 130_000, pressure: 'normal', sessions: GARBAGE }] },
    { label: 'footprint under budget, rss over', steps: [{ now: 1_000, pressure: 'normal', sessions: FP_UNDER_RSS_OVER }, { now: 130_000, pressure: 'normal', sessions: FP_UNDER_RSS_OVER }] },
    { label: 'footprint over budget, rss under', steps: [{ now: 1_000, pressure: 'normal', sessions: FP_OVER_RSS_UNDER }, { now: 130_000, pressure: 'normal', sessions: FP_OVER_RSS_UNDER }] },
    // stateful: over -> armed (past grace + critical) -> dip below the disarm line -> re-arm
    {
      label: 'armed then dip below disarm line',
      steps: [
        { now: 1_000, pressure: 'normal', sessions: BIG },
        { now: 130_000, pressure: 'normal', sessions: BIG },
        { now: 140_000, pressure: 'critical', sessions: BIG },
        { now: 200_000, pressure: 'normal', sessions: SMALL },
        { now: 260_000, pressure: 'normal', sessions: BIG },
      ],
    },
  ];

  for (const config of configs) {
    for (const { label, steps } of scenarios) {
      const legacy = new S.MemoryBudgetController(config);
      const seam = new S.MemoryBudgetController(config);
      for (const { now, pressure, sessions } of steps) {
        const expected = legacy.observe({ now, ...legacyBudgetInputs(sessions), pressure });
        const actual = seam.observe({ now, sessions, pressure });
        assert.deepStrictEqual(actual, expected, `${label} @ now=${now} pressure=${pressure}`);
      }
    }
  }
});

// When both are supplied, the sessions array is authoritative.
test('an explicit sessions array wins over passed liveRssMB/liveFootprintMB', () => {
  const budget = new S.MemoryBudgetController({ budgetMB: 2_000, graceMs: 0 });
  const result = budget.observe({
    now: 1_000,
    sessions: [{ rssMB: 100, footprintMB: 50 }],
    liveRssMB: 999_999,
    liveFootprintMB: 999_999,
    pressure: 'normal',
  });
  assert.equal(result.inputMB, 50);
  assert.equal(result.inputKind, 'footprint');
  assert.equal(result.overBudget, false);
});

test('cap victim ranking keeps a five-minute MRU floor but treats activation cooldown as a penalty', () => {
  const now = 20 * 60_000;
  const config = {
    ...S.lifecycleConfigFromEnv({ CTM_IDLE_PARK: '1' }),
    capEnforcement: true,
    idleParkAfterMs: 5 * 60_000,
    disconnectCollapseMs: 5 * 60_000,
  };
  const sessions = [
    pidleSession.idleSession({ id: 'focused-recently', isMru: true, lastFocusedAt: now - 60_000, lastMeaningfulActivityAt: now - 12 * 60_000 }),
    pidleSession.idleSession({ id: 'focused-stale', isMru: true, lastFocusedAt: now - 10 * 60_000, lastMeaningfulActivityAt: now - 11 * 60_000 }),
    pidleSession.idleSession({ id: 'activated-recently', lastMeaningfulActivityAt: now - 15 * 60_000, lastActivatedAt: now - 60_000 }),
    pidleSession.idleSession({ id: 'cold', lastMeaningfulActivityAt: now - 8 * 60_000 }),
  ];
  assert.equal(S.selectParkVictim(sessions, { now, connectedClients: 1 }, config)?.id, 'focused-stale');
  assert.ok(S.evaluatePark(sessions[0], { now, connectedClients: 1 }, config).protections.includes('mru'));
});

test('cap enforcement ranks recent activity instead of making burst-created idle sessions ineligible', () => {
  const now = 20 * 60_000;
  // This is the protect-recent flag-OFF golden -- CTM_CAP_PROTECT_RECENT=0
  // (capProtectRecent:false) reproduces today's decision exactly: recent activity is a
  // ranking input, not a protection.
  const result = S.evaluatePark(pidleSession.idleSession({
    lastMeaningfulActivityAt: now - 2_000,
    recentNonStatusActivityAt: now - 2_000,
  }), { now, connectedClients: 1 }, {
    idleParkAfterMs: 0,
    disconnectCollapseMs: 0,
    parkCooldownMs: 300_000,
    capEnforcement: true,
    capMruFloorMs: 300_000,
    capProtectRecent: false,
  });
  assert.equal(result.eligible, true);
  assert.equal(result.protections.includes('recent-activity'), false);
});

test('wake outcomes exclude resumed turns and attribution-window misses from prompt-ready latency', () => {
  assert.deepEqual(S.classifyWakeOutcome({ busyAt: 2_000, promptReadyAt: 3_000, wakeStartedAt: 1_000, maxMs: 120_000 }), {
    outcome: 'resumed-into-turn', promptReadyMs: null,
  });
  assert.deepEqual(S.classifyWakeOutcome({ promptReadyAt: 122_000, wakeStartedAt: 1_000, maxMs: 120_000 }), {
    outcome: 'unclassified', promptReadyMs: null,
  });
  assert.deepEqual(S.classifyWakeOutcome({ promptReadyAt: 4_000, wakeStartedAt: 1_000, maxMs: 120_000 }), {
    outcome: 'prompt-ready', promptReadyMs: 3_000,
  });
});

test('activation gate starts at most two jobs and preserves FIFO order', async () => {
  const gate = new S.ActivationGate({ maxConcurrent: 2, throttleMs: 0 });
  const started = [];
  const releases = [];
  const job = (id) => gate.run(id, async () => {
    started.push(id);
    await new Promise(resolve => releases.push(resolve));
    return id;
  });
  const promises = ['a', 'b', 'c', 'd'].map(job);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b']);
  releases.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b', 'c']);
  releases.shift()(); releases.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);
  releases.shift()();
  assert.deepEqual(await Promise.all(promises), ['a', 'b', 'c', 'd']);
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0, maxConcurrent: 2, prewarmActive: 0 });
});

test('prewarm is opportunistic, reserves one user-wake slot, and never queues', async () => {
  const gate = new S.ActivationGate({ maxConcurrent: 2, throttleMs: 0 });
  const started = [];
  const releases = [];
  const hold = (id) => async () => {
    started.push(id);
    await new Promise(resolve => releases.push(resolve));
    return id;
  };

  const prewarm = gate.tryRunPrewarm('warm', hold('warm'));
  assert.ok(prewarm, 'an idle gate admits one prewarm');
  const userWake = gate.run('user', hold('user'));
  const rejected = gate.tryRunPrewarm('warm-2', hold('warm-2'));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(rejected, null, 'a second prewarm is skipped instead of queued');
  assert.deepEqual(started, ['warm', 'user'], 'the reserved user slot starts immediately');
  assert.deepEqual(gate.snapshot(), { active: 2, queued: 0, maxConcurrent: 2, prewarmActive: 1 });

  releases.shift()();
  releases.shift()();
  assert.deepEqual(await Promise.all([prewarm, userWake]), ['warm', 'user']);
});

test('prewarm is rejected while normal activation work is active or queued', async () => {
  const gate = new S.ActivationGate({ maxConcurrent: 2, throttleMs: 0 });
  let release;
  const active = gate.run('user', async () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gate.tryRunPrewarm('warm', async () => true), null);
  release('done');
  assert.equal(await active, 'done');
});

test('activation gate waits out a crash-loop throttle without failing the wake', async () => {
  let now = 1_000;
  let scheduled = null;
  let scheduledAfterMs = 0;
  const gate = new S.ActivationGate({
    maxConcurrent: 1,
    throttleMs: 500,
    now: () => now,
    setTimer: (fn, delayMs) => {
      scheduled = fn;
      scheduledAfterMs = delayMs;
      return { unref() {} };
    },
  });
  // Throttle only applies to background-origin re-admission (an
  // interactive/user-click call bypasses it entirely) — this test's intent
  // is the crash-loop retry delay itself, so it must be tagged background
  // explicitly now that the default lane skips the throttle.
  assert.equal(await gate.run('s1', async () => 'first', { origin: 'background' }), 'first');
  await new Promise(resolve => setImmediate(resolve));
  let queuedPosition = 0;
  const second = gate.run('s1', async () => 'second', {
    onQueued: position => { queuedPosition = position; },
    origin: 'background',
  });
  assert.equal(scheduledAfterMs, 500);
  assert.equal(queuedPosition, 1);
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 1, maxConcurrent: 1, prewarmActive: 0 });
  now += scheduledAfterMs;
  scheduled();
  assert.equal(await second, 'second');
  assert.deepEqual(gate.snapshot(), { active: 0, queued: 0, maxConcurrent: 1, prewarmActive: 0 });
});

test('activation gate preserves queued position until the job actually starts', async () => {
  const gate = new S.ActivationGate({ maxConcurrent: 1, throttleMs: 0 });
  let release;
  const first = gate.run('first', async () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const states = [];
  const second = gate.run('second', async () => 'second', {
    onQueued: position => states.push(`queued:${position}`),
    onStarted: () => states.push('started'),
  });
  assert.deepEqual(states, ['queued:1']);
  release('first');
  assert.equal(await first, 'first');
  assert.equal(await second, 'second');
  assert.deepEqual(states, ['queued:1', 'started']);
});

test('activation gate drops a delayed wake when its session is no longer current', async () => {
  let now = 1_000;
  let scheduled = null;
  const gate = new S.ActivationGate({
    maxConcurrent: 1,
    throttleMs: 500,
    now: () => now,
    setTimer: fn => {
      scheduled = fn;
      return { unref() {} };
    },
  });
  // Tagged background so the throttle (and this delayed-drop path)
  // still applies — an interactive call would bypass the throttle entirely.
  assert.equal(await gate.run('s1', async () => 'first', { origin: 'background' }), 'first');
  let current = true;
  let starts = 0;
  const delayed = gate.run('s1', async () => { starts += 1; return true; }, {
    isCurrent: () => current,
    origin: 'background',
  });
  current = false;
  now += 500;
  scheduled();
  assert.equal(await delayed, false);
  assert.equal(starts, 0);
});

test('lifecycle diagnostics attribute reasons and expose bounded wake percentiles', () => {
  const diagnostics = new S.LifecycleDiagnostics({ maxEvents: 3 });
  diagnostics.recordActivation({ id: 'a', source: 'input', clientKind: 'desktop', deferredForMs: 60_000 });
  diagnostics.recordActivation({ id: 'b', source: 'attach', clientKind: 'mobile', deferredForMs: 120_000 });
  diagnostics.recordPark({ id: 'a', reason: 'idle', idleMs: 90_000 });
  diagnostics.recordWakeLatency({ provider: 'claude', firstOutputMs: 100, promptReadyMs: 500 });
  diagnostics.recordWakeLatency({ provider: 'claude', firstOutputMs: 300, promptReadyMs: 900 });
  diagnostics.recordPrewarm({ id: 'c', outcome: 'skipped', reason: 'gate-busy' });
  diagnostics.recordShadow({ id: 'e', action: 'candidate', rssMB: 512, reason: 'idle', signals: { swapPct: 0.91 } });
  diagnostics.recordShadow({ id: 'e', action: 'false-positive', rssMB: 512, activityAfterMs: 10_000 });
  diagnostics.recordPressure({
    previous: 'normal',
    effective: 'critical',
    observed: 'critical',
    signals: { kernelLevel: 'normal', swapPct: 0.916, pageoutRate: 0 },
  });
  const snapshot = diagnostics.snapshot();
  assert.deepEqual(snapshot.activationByReason, { input: 1, attach: 1 });
  assert.deepEqual(snapshot.activationByClient, { desktop: 1, mobile: 1 });
  assert.equal(snapshot.parkByReason.idle, 1);
  assert.deepEqual(snapshot.prewarmByOutcome, { skipped: 1 });
  assert.deepEqual(snapshot.shadow, { candidates: 1, falsePositives: 1, projectedReclaimMB: 512 });
  assert.equal(snapshot.pressureTransitions, 1);
  assert.deepEqual(snapshot.events.at(-1), {
    at: snapshot.events.at(-1).at,
    type: 'pressure-transition',
    previous: 'normal',
    effective: 'critical',
    observed: 'critical',
    signals: { kernelLevel: 'normal', swapPct: 0.916, pageoutRate: 0 },
  });
  assert.equal(snapshot.wakeLatency.claude.firstOutput.p50, 100);
  assert.equal(snapshot.wakeLatency.claude.firstOutput.p95, 300);
  assert.equal(snapshot.events.length, 3);
});

test('wake latency phases are recorded independently instead of inventing zero samples', () => {
  const diagnostics = new S.LifecycleDiagnostics();
  diagnostics.recordWakeLatency({ provider: 'codex', firstOutputMs: 250 });
  diagnostics.recordWakeLatency({ provider: 'codex', promptReadyMs: 750 });
  const wake = diagnostics.snapshot().wakeLatency.codex;
  assert.deepEqual(wake.firstOutput, { p50: 250, p95: 250, count: 1 });
  assert.deepEqual(wake.promptReady, { p50: 750, p95: 750, count: 1 });
});

// --- the wakeSkips counter -------------------------------------------------

test('wakeSkips counts by reason, mints a ring event, and is empty on a fresh instance', () => {
  const diagnostics = new S.LifecycleDiagnostics({ maxEvents: 3 });
  assert.deepEqual(diagnostics.snapshot().wakeSkips, {}, 'a fresh instance has no skip reasons');
  diagnostics.recordWakeSkip({ id: 's1', provider: 'claude', reason: 'CapacityRejected' });
  diagnostics.recordWakeSkip({ id: 's2', provider: 'codex', reason: 'CapacityRejected' });
  diagnostics.recordWakeSkip({ id: 's3', provider: 'codex', reason: 'DrainPaused' });
  const snapshot = diagnostics.snapshot();
  assert.deepEqual(snapshot.wakeSkips, { CapacityRejected: 2, DrainPaused: 1 });
  assert.deepEqual(snapshot.events.at(-1), {
    at: snapshot.events.at(-1).at, type: 'wake-skip', id: 's3', provider: 'codex', reason: 'DrainPaused',
  });
  // The ring stays bounded exactly like every other lifecycle event.
  assert.equal(snapshot.events.length, 3);
  assert.deepEqual(snapshot.events.map((e) => e.type), ['wake-skip', 'wake-skip', 'wake-skip']);
});

test('recordWakeSkip defaults are the sibling-of-recordWakeOutcome shape (id/provider/reason)', () => {
  const diagnostics = new S.LifecycleDiagnostics();
  diagnostics.recordWakeSkip();
  diagnostics.recordWakeSkip({ reason: 'GateBusy' });
  assert.deepEqual(diagnostics.snapshot().wakeSkips, { Unclassified: 1, GateBusy: 1 });
  assert.deepEqual(
    diagnostics.snapshot().events.map(({ type, id, provider, reason }) => ({ type, id, provider, reason })),
    [
      { type: 'wake-skip', id: '', provider: 'unknown', reason: 'Unclassified' },
      { type: 'wake-skip', id: '', provider: 'unknown', reason: 'GateBusy' },
    ],
  );
});

test('10k mixed-reason skips sum exactly and never leak into wakeOutcomes', () => {
  const diagnostics = new S.LifecycleDiagnostics({ maxEvents: 5 });
  const reasons = ['CapacityRejected', 'WakeBlocked', 'GateBusy', 'DrainPaused', 'BackoffSessionReplaced'];
  for (let i = 0; i < 10_000; i += 1) {
    diagnostics.recordWakeSkip({ id: `s${i % 17}`, provider: i % 2 ? 'claude' : 'codex', reason: reasons[i % reasons.length] });
  }
  const snapshot = diagnostics.snapshot();
  const total = Object.values(snapshot.wakeSkips).reduce((sum, n) => sum + n, 0);
  assert.equal(total, 10_000);
  assert.deepEqual(snapshot.wakeSkips, {
    CapacityRejected: 2000, WakeBlocked: 2000, GateBusy: 2000, DrainPaused: 2000, BackoffSessionReplaced: 2000,
  });
  assert.equal(snapshot.events.length, 5, 'the event ring stays bounded no matter how many skips arrive');
  assert.deepEqual(snapshot.wakeOutcomes, {}, 'skips are a separate surface from completed wake outcomes');
});

test('WAKE_SKIP_REASONS is the closed CamelCase vocabulary', () => {
  assert.ok(Array.isArray(S.WAKE_SKIP_REASONS));
  assert.equal(new Set(S.WAKE_SKIP_REASONS).size, S.WAKE_SKIP_REASONS.length, 'no duplicate tokens');
  for (const reason of S.WAKE_SKIP_REASONS) {
    assert.match(reason, /^[A-Z][A-Za-z0-9]*$/, `${reason} must be a CamelCase machine token`);
  }
  // Spot-pin the ends and a middle token so a silent re-ordering/renaming shows up in review.
  assert.equal(S.WAKE_SKIP_REASONS[0], 'OwnerRecoveryFence');
  assert.equal(S.WAKE_SKIP_REASONS.at(-1), 'AutoStartNotAttach');
  for (const reason of ['GateBusy', 'DrainIneligible', 'RetryAlreadyStarting', 'BackoffTaskMissingSessionId']) {
    assert.ok(S.WAKE_SKIP_REASONS.includes(reason), `${reason} must be in the closed set`);
  }
  assert.ok(Object.isFrozen(S.WAKE_SKIP_REASONS), 'the vocabulary is a frozen constant, not a mutable list');
});

// A full-but-STATIC swap must not mean "critical". macOS swap files never shrink once allocated,
// so `swapPct` is a STOCK metric: after one bad episode it stays ~1.0 until reboot. Deriving
// 'critical' from stock alone latches CTM into permanent pressure — measured live with
// swap 23020/23552 MB (0.977), kernel pressure normal, 61% of RAM free and ZERO pageouts/swapouts
// over a 10s sample. The consequences are not cosmetic: prewarm is gated on level === 'normal'
// (server.js `_prewarmLifecycleCandidatesOnConnect`), so every session cold-starts, and the
// pressure-park sweep runs forever against sessions it cannot reclaim.
// Escalation to critical must be corroborated by a FLOW signal — swap actively growing, or
// sustained pageouts. lib/load-pressure.js already uses swapSlope exactly this way.
test('derivePressure: a full but static swap is warn, not critical', () => {
  const thresholds = { swapWarn: 0.80, swapCrit: 0.90 };
  const stuckFullSwap = {
    kernelLevel: 'normal',
    swapPct: 0.977,
    flowObserved: true,    // the sampler HAS deltas — this is measured calm, not unknown
    swapSlope: 0,          // not growing
    pageoutRate: 0,        // nothing paging
    pageoutSustainedSamples: 0,
  };
  const derived = S.derivePressure(stuckFullSwap, thresholds);
  assert.equal(derived.components.swap, 'warn',
    'stock alone may warn, but must not declare critical');
  assert.equal(derived.level, 'warn');
});

test('derivePressure: a full swap that is still GROWING is critical', () => {
  const thresholds = { swapWarn: 0.80, swapCrit: 0.90 };
  const derived = S.derivePressure({
    kernelLevel: 'normal',
    swapPct: 0.977,
    flowObserved: true,
    swapSlope: 64 * 1024 * 1024, // 64 MB/s and climbing — real distress
    pageoutRate: 0,
    pageoutSustainedSamples: 0,
  }, thresholds);
  assert.equal(derived.components.swap, 'critical');
  assert.equal(derived.level, 'critical');
});

test('derivePressure: a full static swap plus sustained pageouts is still critical', () => {
  const derived = S.derivePressure({
    kernelLevel: 'normal',
    swapPct: 0.977,
    swapSlope: 0,
    pageoutRate: 4000,
    pageoutSustainedSamples: 3,
  }, { swapWarn: 0.80, swapCrit: 0.90, pageoutWarn: 500, pageoutCrit: 2000 });
  assert.equal(derived.level, 'critical', 'the pageout flow signal still escalates on its own');
});

test('derivePressure: kernel-reported critical is authoritative regardless of swap', () => {
  const derived = S.derivePressure({
    kernelLevel: 'critical', swapPct: 0.1, swapSlope: 0, pageoutRate: 0,
  }, { swapWarn: 0.80, swapCrit: 0.90 });
  assert.equal(derived.level, 'critical');
});

// The fail-safe itself, pinned. Absent flow data must NEVER be read as calm: the
// capture fixture (a real incident)
// carries swapSlope 0 / pageoutRate 0 purely because it was the first sample after a boot, when
// the sampler has no previous VM sample to difference against.
test('derivePressure: a full swap with UNKNOWN flow stays critical (fail-safe)', () => {
  const noFlowData = { kernelLevel: 'normal', swapPct: 0.977, swapSlope: 0, pageoutRate: 0 };
  assert.equal(S.derivePressure(noFlowData, {}).level, 'critical');
  assert.equal(S.derivePressure({ ...noFlowData, flowObserved: false }, {}).level, 'critical');
  assert.equal(S.derivePressure({ ...noFlowData, flowObserved: true }, {}).level, 'warn');
});

// The sampler must actually publish the fact, or the downgrade above can never happen in
// production — the "correct logic that never runs" failure this repo keeps repeating.
test('the resource sampler publishes flowObserved alongside the delta signals', () => {
  const src = fs.readFileSync(path.join(S.__dirname, '..', 'lib', 'session-resource-sampler.js'), 'utf8');
  assert.match(src, /flowObserved: this\.lastVmSampleAt > 0 && elapsedSec > 0/);
});

// Downgrading a full-but-static swap from critical to 'warn' was only half right: swap
// never shrinks until reboot, so 'warn' is ALSO permanent — the banner becomes wallpaper the user
// can never clear, and 'warn' still fails the `level === 'normal'` test that gates prewarm, so
// every session keeps cold-starting. A full swap only MATTERS when there is no headroom anywhere;
// with plenty of RAM free it is a historical scar from an earlier episode, not a condition the
// user can act on.
test('derivePressure: full static swap with healthy RAM headroom is normal', () => {
  const level = S.derivePressure({
    kernelLevel: 'normal',
    swapPct: 0.96,
    flowObserved: true,
    swapSlope: 0,
    pageoutRate: 0,
    memHeadroomFrac: 0.44,   // free + inactive / total — measured live
  }, {}).level;
  assert.equal(level, 'normal', 'a scar is not a warning when there is RAM to spare');
});

test('derivePressure: full static swap with LOW RAM headroom still warns', () => {
  const derived = S.derivePressure({
    kernelLevel: 'normal',
    swapPct: 0.96,
    flowObserved: true,
    swapSlope: 0,
    pageoutRate: 0,
    memHeadroomFrac: 0.04,   // nothing left in RAM either — genuinely no headroom
  }, {});
  assert.equal(derived.components.swap, 'warn');
  assert.equal(derived.level, 'warn');
});

test('derivePressure: unknown headroom keeps the conservative warn (fail-safe)', () => {
  // No memHeadroomFrac at all: we cannot prove there is room, so do not clear the signal.
  const derived = S.derivePressure({
    kernelLevel: 'normal', swapPct: 0.96, flowObserved: true, swapSlope: 0, pageoutRate: 0,
  }, {});
  assert.equal(derived.level, 'warn');
});

test('derivePressure: healthy headroom never suppresses a REAL distress signal', () => {
  const roomy = { memHeadroomFrac: 0.44, flowObserved: true, kernelLevel: 'normal', swapPct: 0.96 };
  // swap actively growing
  assert.equal(S.derivePressure({ ...roomy, swapSlope: 64 * 1024 * 1024 }, {}).level, 'critical');
  // sustained pageouts
  assert.equal(S.derivePressure({ ...roomy, pageoutRate: 4000, pageoutSustainedSamples: 3 }, {}).level, 'critical');
  // kernel says so
  assert.equal(S.derivePressure({ ...roomy, kernelLevel: 'critical' }, {}).level, 'critical');
});

test('the resource sampler publishes memHeadroomFrac', () => {
  const src = fs.readFileSync(path.join(S.__dirname, '..', 'lib', 'session-resource-sampler.js'), 'utf8');
  assert.match(src, /memHeadroomFrac:/);
});
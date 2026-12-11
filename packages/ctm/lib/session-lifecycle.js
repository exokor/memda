'use strict';

const os = require('os');

const { createLanePriorityQueue } = require('./lane-priority-queue');
const { boolFlag } = require('./env-flags');

// The same footprint-truth default as
// lib/session-resource-sampler.js -- decisions read the sweep's physical-footprint
// samples (session.footprintMB) when they exist, falling back to summed RSS only
// when a footprint sample is unavailable. `!== '0'`: an env override can only opt
// OUT, never silently opt out by omission.
const FOOTPRINT_TRUTH = boolFlag('CTM_FOOTPRINT_TRUTH', true);

// The single seam every rss-vs-footprint decision site reads
// through -- footprintMB when the sweep has sampled it, else the RSS rollup. A
// session with no footprint sample yet (fresh sweep, non-macOS, `footprint` failure)
// keeps behaving exactly as it did before.
function sessionMemoryMB(session) {
  if (session?.footprintMB != null) {
    const footprint = Number(session.footprintMB);
    if (Number.isFinite(footprint)) return footprint;
  }
  return sessionRssMB(session);
}
function sessionRssMB(session) { return Number(session?.rssMB) || 0; } // the one raw-RSS read; garbage reads 0

// The per-host live-session RSS budget is derived
// from the machine, not a magic constant — a 16 GB laptop and a 128 GB workstation
// should not share one hardcoded ceiling. 40% of host RAM, clamped so the budget is
// never so small that a single healthy session breaches it. A ceiling below ordinary
// use fires on a busy host rather than on a runaway, so the fraction is deliberately
// generous. CTM_SESSION_RSS_BUDGET_MB overrides the derived value; 0 remains the disable.
const RSS_BUDGET_HOST_FRACTION = 0.4;
const RSS_BUDGET_FLOOR_MB = 2048;

function defaultSessionRssBudgetMB(totalBytes = os.totalmem()) {
  const totalMB = Math.max(0, Number(totalBytes) || 0) / (1024 * 1024);
  const share = Math.floor(totalMB * RSS_BUDGET_HOST_FRACTION);
  return Math.max(RSS_BUDGET_FLOOR_MB, share);
}

const ACTIVATION_SOURCES = new Set([
  'input', 'attach', 'snapshot', 'reflow', 'auto-resume', 'remote-activate', 'queued-input', 'prewarm', 'terminal-bootstrap',
]);
const CLIENT_KINDS = new Set(['desktop', 'mobile', 'api']);

// This used to be TWO parsers -- the real process.env
// path delegated to the canonical env-flags registry (1/true/yes/on vs
// 0/false/no/off), while the injected-env path (the one every test in this file
// exercises) used a bespoke `=== '1'` check that silently rejected 'true'/'TRUE'/
// 'yes'/'on'. Tests were therefore never exercising the parser production uses.
// Both paths now go through the identical normalization: `boolFlag` reads the
// real singleton registry against process.env, and `createEnvFlags({ env })`
// scopes that exact same parser to the injected env object for tests.
function envBool(env, key, fallback) {
  const { boolFlag, createEnvFlags } = require('./env-flags');
  if (env === process.env) return boolFlag(key, fallback);
  return createEnvFlags({ env }).boolFlag(key, fallback);
}

function envInt(env, key, fallback, min = 0) {
  const value = Number(env[key]);
  return Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}

function envFloat(env, key, fallback, min = 0, max = Number.POSITIVE_INFINITY) {
  const value = Number(env[key]);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function lifecycleConfigFromEnv(env = process.env) {
  // Idle reclaim is default-ON in source. `CTM_IDLE_PARK=0` is the explicit
  // kill switch and restores the previous inert behaviour exactly; anything else
  // (including unset) leaves reclaim armed. Deliberately NOT `envBool(...,true)` —
  // the switch must be readable as "off only when explicitly turned off".
  const idlePark = env.CTM_IDLE_PARK !== '0';
  return {
    idlePark,
    idleParkShadow: envBool(env, 'CTM_IDLE_PARK_SHADOW', false),
    pressurePark: envBool(env, 'CTM_PRESSURE_PARK', true),
    idleParkAfterMs: envInt(env, 'CTM_IDLE_PARK_AFTER_MS', 30 * 60_000),
    parkIdleFloorMs: envInt(env, 'CTM_PARK_IDLE_FLOOR_MS', 5 * 60_000),
    parkCpuActivePct: envInt(env, 'CTM_PARK_CPU_ACTIVE_PCT', 5),
    parkOutputQuietMs: envInt(env, 'CTM_PARK_OUTPUT_QUIET_MS', 60_000, 1_000),
    parkVisibilityGraceMs: envInt(env, 'CTM_PARK_VISIBILITY_GRACE_MS', 5 * 60_000),
    visibilityFailsafe: env.CTM_PARK_VISIBILITY_FAILSAFE !== '0',
    busyTruth: env.CTM_PARK_BUSY_TRUTH !== '0',
    idleFloor: env.CTM_PARK_IDLE_FLOOR !== '0',
    parkJournal: env.CTM_PARK_JOURNAL !== '0',
    pressureTrimFirst: env.CTM_PRESSURE_TRIM_FIRST !== '0',
    // Trim runs first at warn, but a warn host
    // that never frees bytes from trim alone still needs its one byte-freeing lever -- park
    // -- so this is the gate that lets warn actually park once trim has had a fair chance
    // (grace period) and has shown it isn't working (freed less than warnTrimMinMB).
    warnTierPark: env.CTM_WARN_TIER_PARK !== '0',
    warnParkGraceMs: envInt(env, 'CTM_WARN_PARK_GRACE_MS', 120_000),
    warnTrimMinMB: envInt(env, 'CTM_WARN_TRIM_MIN_MB', 16),
    disconnectCollapseMs: envInt(env, 'CTM_PARK_DISCONNECT_COLLAPSE_MS', 30 * 60_000),
    parkMaxPerSweep: envInt(env, 'CTM_PARK_MAX_PER_SWEEP', 1),
    parkCooldownMs: envInt(env, 'CTM_PARK_COOLDOWN_MS', 5 * 60_000),
    capMruFloorMs: envInt(env, 'CTM_CAP_MRU_FLOOR_MS', 5 * 60_000),
    activateMaxConcurrent: envInt(env, 'CTM_ACTIVATE_MAX_CONCURRENT', 2, 1),
    activateThrottleMs: envInt(env, 'CTM_ACTIVATE_THROTTLE_MS', 10_000),
    resourceSampleMs: envInt(env, 'CTM_RESOURCE_SAMPLE_MS', 60_000),
    parkPreSignalGraceMs: envInt(env, 'CTM_PARK_PRE_SIGNAL_GRACE_MS', 50),
    parkTermGraceMs: envInt(env, 'CTM_PARK_TERM_GRACE_MS', 8_000),
    prewarm: envBool(env, 'CTM_PREWARM', false),
    prewarmTtlMs: envInt(env, 'CTM_PREWARM_TTL_MS', 60_000, 1_000),
    prewarmTopK: envInt(env, 'CTM_PREWARM_TOP_K', 1, 1),
    // Default is derived from host RAM (see defaultSessionRssBudgetMB), so the
    // MemoryBudgetController is live out of the box. `CTM_SESSION_RSS_BUDGET_MB=0`
    // remains the explicit disable — a 0 budget makes observe() inert again.
    rssBudgetMB: envInt(env, 'CTM_SESSION_RSS_BUDGET_MB', defaultSessionRssBudgetMB()),
    rssBudgetGraceMs: envInt(env, 'CTM_RSS_BUDGET_GRACE_MS', 120_000),
    // The park-tuning knobs.
    // Margin (a % of the budget, clamped 0..50) before the budget lane disarms; the four booleans
    // are default-ON in source (`!== '0'`, read off the env argument like CTM_IDLE_PARK above);
    // driftDeferForeground / parkRefusalDedup / parkRefusalRepeatMs are declared here so the drift
    // gate and the refusal log share one config object (their read sites land later).
    rssBudgetReclaimMarginPct: envFloat(env, 'CTM_RSS_BUDGET_RECLAIM_MARGIN_PCT', 10, 0, 50),
    idleCountsOutput: String(env.CTM_PARK_IDLE_COUNTS_OUTPUT ?? '') !== '0',
    capProtectRecent: String(env.CTM_CAP_PROTECT_RECENT ?? '') !== '0',
    driftDeferForeground: String(env.CTM_DRIFT_DEFER_FOREGROUND ?? '') !== '0',
    parkRefusalDedup: String(env.CTM_PARK_REFUSAL_DEDUP ?? '') !== '0',
    parkRefusalRepeatMs: envInt(env, 'CTM_PARK_REFUSAL_REPEAT_MS', 10 * 60_000),
    rssWhaleMB: envInt(env, 'CTM_SESSION_RSS_WHALE_MB', 2048, 1),
    wakeAttributionMaxMs: envInt(env, 'CTM_WAKE_ATTRIBUTION_MAX_MS', 120_000, 1_000),
    pressureSwapWarn: envFloat(env, 'CTM_PRESSURE_SWAP_WARN', 0.80, 0, 1),
    pressureSwapCrit: envFloat(env, 'CTM_PRESSURE_SWAP_CRIT', 0.90, 0, 1),
    pressurePageoutWarn: envFloat(env, 'CTM_PRESSURE_PAGEOUT_WARN', 500, 0),
    pressurePageoutCrit: envFloat(env, 'CTM_PRESSURE_PAGEOUT_CRIT', 2000, 0),
  };
}

function automaticParkSweepPolicy(config, options = {}) {
  const pressure = ['warn', 'critical'].includes(options.pressure) ? options.pressure : 'normal';
  const idleParkAfterMs = Math.max(0, Number(config?.idleParkAfterMs) || 0);
  const disconnectCollapseMs = Math.max(
    idleParkAfterMs,
    Number(config?.disconnectCollapseMs) || 0,
  );
  const parkMaxPerSweep = Math.max(0, Number(config?.parkMaxPerSweep) || 0);
  const pressureMode = pressure !== 'normal';
  // Trim gets first crack at freeing bytes at warn; park
  // is the fallback lever ONLY once warn has persisted past a grace period AND the
  // preceding trim did not free enough to matter. `warnPersistedMs`/`trimFreedMB` are the
  // sweep's own warn-episode clock and _trimMemoryPressureCaches's return -- both 0 by
  // default so a caller that doesn't pass them (e.g. every older site) gets warnPark
  // false, never a surprise park.
  const warnPark = pressure === 'warn'
    && config?.warnTierPark === true
    && (Math.max(0, Number(options.warnPersistedMs) || 0)) >= Math.max(0, Number(config?.warnParkGraceMs) || 0)
    && (Math.max(0, Number(options.trimFreedMB) || 0)) < Math.max(0, Number(config?.warnTrimMinMB) || 0);
  let maxParks = parkMaxPerSweep;
  if (pressure === 'warn') maxParks = warnPark ? parkMaxPerSweep : 0;
  if (pressure === 'critical') {
    maxParks = Math.max(maxParks, Math.max(0, Number(options.liveCount) || 0));
  }
  return {
    config: { ...config, idleParkAfterMs, disconnectCollapseMs },
    maxParks,
    pressureMode,
    warnPark,
  };
}

// The sweep's own lane arithmetic, extracted so it is unit-testable
// on its own -- previously this was inline as `maxParks = trimOnly ? 0 : …`, which zeroed
// EVERY lane (idle, rss-budget, pressure) the instant pressure was 'warn', regardless of
// whether anything was actually idle-eligible or over budget. Two independent lanes now
// combine by MAX, never a sum: the pressure lane (critical's live-count-vs-target formula,
// or warn's `automaticParkSweepPolicy(...).warnPark`-gated count) and the idle/rss-budget
// lane (`budget.actionable` or the plain idle policy count) -- computed exactly as they
// would be under normal pressure, so warn can no longer zero them.
function computeParkSweepMaxParks({
  pressure = 'normal',
  liveCount = 0,
  pressureTarget = 0,
  warnPark = false,
  parkMaxPerSweep = 1,
  idleEnabled = false,
  budgetActionable = false,
} = {}) {
  const parkMax = Math.max(0, Number(parkMaxPerSweep) || 0);
  const pressureLaneParks = pressure === 'critical'
    ? Math.max(0, (Math.max(0, Number(liveCount) || 0)) - (Math.max(0, Number(pressureTarget) || 0)))
    : (pressure === 'warn' && warnPark === true ? parkMax : 0);
  const idleLaneParks = budgetActionable === true ? 1 : (idleEnabled === true ? parkMax : 0);
  return {
    pressureLaneParks,
    idleLaneParks,
    maxParks: Math.max(pressureLaneParks, idleLaneParks),
  };
}

function normalizeActivationSource(value) {
  const source = String(value || '').trim();
  return ACTIVATION_SOURCES.has(source) ? source : 'attach';
}

function normalizeClientKind(value) {
  const kind = String(value || '').trim();
  return CLIENT_KINDS.has(kind) ? kind : 'api';
}

function evaluatePark(session, host, config) {
  const now = Number(host?.now) || Date.now();
  const protections = [];
  if (!session || session.state !== 'live') protections.push('not-live');
  if (session?.resumable === false) protections.push('not-resumable'); if (session?.parkable === false) protections.push('not-parkable-class');
  if (session?.liveStatus === 'running' || session?.liveStatus === 'generating' || session?.liveStatus === 'working') protections.push('running');
  if (session?.liveStatus === 'waiting_input' || session?.liveStatus === 'resuming') protections.push('waiting-input');
  if (config?.busyTruth && Number(session?.cpuPct) >= Math.max(0, Number(config?.parkCpuActivePct) || 0)) protections.push('cpu-active');
  const lastPtyOutputAt = Number(session?.lastPtyOutputAt) || 0;
  const outputQuietMs = Math.max(1_000, Number(config?.parkOutputQuietMs) || 60_000);
  if (config?.busyTruth && lastPtyOutputAt > 0 && lastPtyOutputAt > now - outputQuietMs) protections.push('pty-output');
  if (config?.visibilityFailsafe && Number(session?.visibilityGraceUntil) > now) protections.push('visibility-grace');
  if (session?.isRestoring) protections.push('restore');
  if (session?.hasPendingApproval) protections.push('approval');
  if (session?.hasPendingInput) protections.push('input');
  if (Number(session?.queueDepth) > 0) protections.push('queue');
  if (Number(session?.queueDepth) < 0) protections.push('queue-unknown');
  // `composerDraft` is the verdict the caller read
  // from the agent's own composer row (lib/park-composer-draft.js) — 'text' protects, 'unknown' gets
  // its own protection so only a user-requested park (evaluateManualPark) treats it as no draft.
  // Browser presence and the old keystroke stamp are no longer inputs here (both were deleted).
  if (session?.composerDraft === 'text') protections.push('draft');
  if (session?.composerDraft === 'unknown') protections.push('composer-unknown');
  if (session?.pinned) protections.push('pinned');
  if (session?.isActiveTab) protections.push('active-tab');
  if (session?.isMru) {
    const capFloorMs = Math.max(0, Number(config?.capMruFloorMs) || 0);
    const focusedRecently = Number(session?.lastFocusedAt) > now - capFloorMs;
    if (!config?.capEnforcement || focusedRecently) protections.push('mru');
  }
  if (session?.hasBackgroundShell) protections.push('background-shell');
  const recentWindow = Math.min(60_000, Math.max(1_000, Number(config?.parkCooldownMs) || 5 * 60_000));
  const recentNonStatusActivityAt = Number(session?.recentNonStatusActivityAt) || 0;
  const lastActivatedAt = Number(session?.lastActivatedAt) || 0;
  // Under the cap `recent-activity` is a hard protection; `cooldown`
  // below stays a ranking penalty only (see selectParkVictim), so the cap stays enforceable.
  if ((!config?.capEnforcement || config?.capProtectRecent)
    && recentNonStatusActivityAt > 0 && recentNonStatusActivityAt > now - recentWindow) protections.push('recent-activity');
  if (!config?.capEnforcement && lastActivatedAt > 0 && lastActivatedAt > now - (Number(config?.parkCooldownMs) || 0)) protections.push('cooldown');
  const lastMeaningfulActivityAt = Number(session?.lastMeaningfulActivityAt) || Number(session?.createdAt) || now;
  const idleMs = Math.max(0, now - lastMeaningfulActivityAt);
  const trueIdleMs = Math.max(0, now - Math.max(lastMeaningfulActivityAt, lastPtyOutputAt));
  const idleFloorMs = config?.idleFloor
    ? Math.max(0, Number(config?.parkIdleFloorMs) || 0)
    : 0;
  const idleParkAfterMs = Math.max(idleFloorMs, Math.max(0, Number(config?.idleParkAfterMs) || 0));
  const thresholdMs = Number(host?.connectedClients) === 0
    ? Math.max(idleParkAfterMs, Number(config?.disconnectCollapseMs) || 0)
    : idleParkAfterMs;
  // An agent still producing output is not idle, so compare the
  // threshold against trueIdleMs; CTM_PARK_IDLE_COUNTS_OUTPUT=0 restores the idleMs comparison.
  const idleForThresholdMs = config?.idleCountsOutput ? trueIdleMs : idleMs;
  if (idleForThresholdMs < Math.max(0, thresholdMs || 0)) protections.push('idle-threshold');
  if (Number(host?.connectedClients) === 0 && Number(config?.disconnectCollapseMs) > 0) {
    const disconnectedAt = Number(session?.lastClientDisconnectAt) || 0;
    if (!disconnectedAt || now - disconnectedAt < Number(config.disconnectCollapseMs)) protections.push('disconnect-dwell');
  }
  return { eligible: protections.length === 0, protections, idleMs, trueIdleMs, thresholdMs };
}

function evaluateManualPark(session, host, config) {
  // A manual park's resumability is decided by parkSession itself (a resume spec or a fresh relaunch, lib/park-fresh-relaunch.js), so the view must not refuse it.
  const view = {
    ...session,
    resumable: undefined,
    liveStatus: session?.liveStatus === 'waiting_input' || session?.liveStatus === 'resuming'
      ? 'idle'
      : session?.liveStatus,
    isActiveTab: false,
    isMru: false,
    recentNonStatusActivityAt: 0,
    lastActivatedAt: 0,
    // The user who asked is present, so an unreadable composer is not evidence of a draft --
    // same reason the manual view already drops active-tab and MRU.
    composerDraft: session?.composerDraft === 'text' ? 'text' : 'empty',
  };
  return evaluatePark(view, host, {
    ...config,
    idleParkAfterMs: 0,
    idleFloor: false,
    busyTruth: false,
    visibilityFailsafe: false,
    disconnectCollapseMs: 0,
    parkCooldownMs: 0,
  });
}

function selectParkVictim(sessions, host, config, options = {}) {
  const eligible = [];
  for (const session of sessions || []) {
    const result = evaluatePark(session, host, config);
    if (!result.eligible) continue;
    eligible.push({ session, result });
  }
  eligible.sort((a, b) => {
    if (options.pressure === true) {
      const aScore = (a.result.trueIdleMs / 60_000) * sessionMemoryMB(a.session);
      const bScore = (b.result.trueIdleMs / 60_000) * sessionMemoryMB(b.session);
      if (aScore !== bScore) return bScore - aScore;
    }
    if (config?.capEnforcement) {
      const cooldownMs = Math.max(0, Number(config?.parkCooldownMs) || 0);
      const cutoff = Number(host?.now || Date.now()) - cooldownMs;
      const aPenalty = Number(a.session.lastActivatedAt) > cutoff ? 1 : 0;
      const bPenalty = Number(b.session.lastActivatedAt) > cutoff ? 1 : 0;
      if (aPenalty !== bPenalty) return aPenalty - bPenalty;
    }
    const activityDelta = (Number(a.session.lastMeaningfulActivityAt) || 0) - (Number(b.session.lastMeaningfulActivityAt) || 0);
    if (activityDelta !== 0) return activityDelta;
    const rssDelta = sessionMemoryMB(b.session) - sessionMemoryMB(a.session);
    if (rssDelta !== 0) return rssDelta;
    return String(a.session.id).localeCompare(String(b.session.id));
  });
  return eligible[0]?.session || null;
}

const PARK_PROTECTION_PRIORITY = [
  'running',
  'waiting-input',
  'cpu-active',
  'pty-output',
  'restore',
  'approval',
  'input',
  'queue',
  'queue-unknown',
  'draft',
  'composer-unknown',
  'active-tab',
  'visibility-grace',
  'pinned',
  'background-shell',
  'not-resumable',
  'mru',
  'recent-activity',
  'cooldown',
  'idle-threshold',
  'disconnect-dwell',
  'not-live',
];

function summarizeParkEligibility(sessions, host, config) {
  let eligibleCount = 0;
  const counts = new Map();
  for (const session of sessions || []) {
    const result = evaluatePark(session, host, config);
    if (result.eligible) {
      eligibleCount += 1;
      continue;
    }
    const reason = PARK_PROTECTION_PRIORITY.find(item => result.protections.includes(item))
      || result.protections[0]
      || 'protected';
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  const orderedReasons = [
    ...PARK_PROTECTION_PRIORITY,
    ...[...counts.keys()].filter(reason => !PARK_PROTECTION_PRIORITY.includes(reason)).sort(),
  ];
  return {
    eligibleCount,
    blockers: orderedReasons
      .filter(reason => counts.has(reason))
      .map(reason => ({ reason, count: counts.get(reason) })),
  };
}

const PRESSURE_RANK = { normal: 0, warn: 1, critical: 2 };

function _pressureLevel(value) {
  return Object.hasOwn(PRESSURE_RANK, value) ? value : 'normal';
}

// Swap growth that corroborates a full swap as genuine distress. Matches the default in
// lib/load-pressure.js (16 MB/s), which already uses swap SLOPE as its flow signal.
const DEFAULT_SWAP_SLOPE_CRIT_BYTES_PER_SEC = 16 * 1024 * 1024;
// Below this fraction of RAM free-or-reclaimable (free + inactive), a full swap is real: there is
// nowhere left for the next allocation spike to go. At or above it, a full swap is a scar from an
// earlier episode and there is nothing for anyone to act on.
const DEFAULT_MEM_HEADROOM_FLOOR = 0.15;

function derivePressure(signals = {}, thresholds = {}) {
  const swapWarn = Number.isFinite(Number(thresholds.swapWarn)) ? Number(thresholds.swapWarn) : 0.80;
  const swapCrit = Number.isFinite(Number(thresholds.swapCrit)) ? Number(thresholds.swapCrit) : 0.90;
  const pageoutWarn = Number.isFinite(Number(thresholds.pageoutWarn)) ? Number(thresholds.pageoutWarn) : 500;
  const pageoutCrit = Number.isFinite(Number(thresholds.pageoutCrit)) ? Number(thresholds.pageoutCrit) : 2000;
  const swapSlopeCrit = Number.isFinite(Number(thresholds.swapSlopeCrit))
    ? Number(thresholds.swapSlopeCrit)
    : DEFAULT_SWAP_SLOPE_CRIT_BYTES_PER_SEC;
  const headroomFloor = Number.isFinite(Number(thresholds.memHeadroomFloor))
    ? Number(thresholds.memHeadroomFloor)
    : DEFAULT_MEM_HEADROOM_FLOOR;
  const kernel = _pressureLevel(signals.kernelLevel);
  const swapPct = Number(signals.swapPct) || 0;
  const sustained = Number(signals.pageoutSustainedSamples) >= 2;
  const pageoutRate = Number(signals.pageoutRate) || 0;
  const pageouts = !sustained ? 'normal'
    : (pageoutRate >= pageoutCrit ? 'critical' : (pageoutRate >= pageoutWarn ? 'warn' : 'normal'));
  // swapPct is a STOCK metric, not a flow one: macOS never shrinks a swap file once it has been
  // allocated, so after a single bad episode it stays pinned near 1.0 until the machine reboots.
  // Deriving 'critical' from stock alone therefore latches this controller into permanent
  // pressure -- yet CTM reported 'critical' indefinitely, which disables prewarm entirely
  // (server.js _prewarmLifecycleCandidatesOnConnect requires level === 'normal', so every session
  // cold-starts) and runs the pressure-park sweep forever against sessions it cannot reclaim.
  // A full swap still MATTERS -- it means the next allocation spike has nowhere to go -- so stock
  // alone still raises 'warn'. Escalation to 'critical' requires corroboration by a FLOW signal:
  // swap actively growing, or sustained pageouts (handled above, and independently authoritative).
  // lib/load-pressure.js already treats swapSlope as the flow signal this way.
  //
  // PRECEDENCE, refining the rule above:
  // (1) Observed flow distress (swap actively growing, or sustained pageouts) always wins and
  //     forces 'critical' -- this is the one case corroborated by an actual live signal.
  // (2) Otherwise, measured-healthy headroom suppresses the stock signal FLOW OR NO FLOW. This is
  //     the fix: memHeadroomFrac is a per-sample MEASURED STOCK value (the sampler computes it
  //     directly from the current sample with no delta against a prior one -- see
  //     lib/session-resource-sampler.js:387), so it is just as valid on the very first boot
  //     sample as on any later one, even though flow fields (swapSlope/pageoutRate) are
  //     structurally unknowable on that first sample. There is no reason to fail safe on a
  //     measured-healthy number merely because an unrelated flow field hasn't been derived yet.
  // (3) Only when flow is unknown/absent AND headroom is unknown or low does this fail safe to
  //     'critical' -- a boot with no headroom measurement that corroborated calm, so blindness to
  //     the crisis this controller exists to catch is the correct conservative reading.
  //
  // EVIDENCE (the pre-fix behavior this replaced): the pre-fix expression let `!flowObserved`
  // outrank measured headroom unconditionally, so a boot with a measured-healthy memHeadroomFrac
  // but flow structurally unknown on the first sample latched 'critical' for ~2 minutes: banner
  // stuck on "Memory pressure is recovering", prewarm disabled (server.js
  // _prewarmLifecycleCandidatesOnConnect requires level === 'normal'), and the stripped-relief
  // park sweep armed against sessions it could not reclaim from.
  //
  // HISTORY. Downgrading a full-but-static swap to 'warn' was only half the fix: swap does not
  // shrink until reboot, so 'warn' is equally permanent -- the banner becomes wallpaper nobody can
  // clear, and 'warn' still fails the `level === 'normal'` test that gates prewarm, so sessions
  // keep cold-starting. A full swap only constitutes pressure when there is no headroom in RAM
  // either -- swap alone may describe an episode that has already passed.
  // This rule only ever SUPPRESSES the stock signal; every real distress signal (kernel level,
  // swap growth, sustained pageouts) is evaluated independently and is unaffected by it.
  const flowObserved = signals.flowObserved === true;
  const swapGrowing = (Number(signals.swapSlope) || 0) >= swapSlopeCrit;
  const headroomFrac = Number(signals.memHeadroomFrac);
  // Unknown headroom must not clear anything — fail safe to the conservative reading.
  const headroomHealthy = Number.isFinite(headroomFrac) && headroomFrac >= headroomFloor;
  const swapStock = swapPct >= swapWarn && !headroomHealthy ? 'warn' : 'normal';
  const flowDistress = flowObserved && (swapGrowing || pageouts === 'critical');
  const swap = swapPct >= swapCrit
    ? (flowDistress ? 'critical'
       : headroomHealthy ? swapStock
       : !flowObserved ? 'critical'
       : swapStock)
    : swapStock;
  const level = [kernel, swap, pageouts].sort((a, b) => PRESSURE_RANK[b] - PRESSURE_RANK[a])[0];
  return {
    level,
    components: { kernel, swap, pageouts },
    signals: {
      kernelLevel: kernel,
      swapPct,
      swapSlope: Number(signals.swapSlope) || 0,
      pageoutRate,
      pageoutSustainedSamples: Number(signals.pageoutSustainedSamples) || 0,
    },
  };
}

function describePressureCause(signals = {}, thresholds = {}, effectiveLevel = '') {
  const derived = derivePressure(signals, thresholds);
  const level = _pressureLevel(effectiveLevel || derived.level);
  if (level === 'normal') return { kind: 'normal', level, value: null };
  const candidates = [
    { kind: 'kernel', level: derived.components.kernel, value: null },
    { kind: 'swap', level: derived.components.swap, value: derived.signals.swapPct },
    { kind: 'pageouts', level: derived.components.pageouts, value: derived.signals.pageoutRate },
  ];
  return candidates.find(candidate => candidate.level === level)
    || { kind: 'recovering', level, value: null };
}

class PressureController {
  constructor() {
    this.level = 'normal';
    this.normalSamples = 0;
  }

  observe(value, thresholds = {}) {
    const derived = typeof value === 'string'
      ? { level: _pressureLevel(value) }
      : derivePressure(value, thresholds);
    const next = derived.level;
    if (next === 'normal') {
      this.normalSamples += 1;
      if (this.normalSamples >= 2) this.level = 'normal';
    } else {
      this.level = next;
      this.normalSamples = 0;
    }
    return typeof value === 'string' ? this.level : { ...derived, observed: next, level: this.level };
  }
}

// The budget input is footprint truth when it is
// available, RSS otherwise -- the SAME fallback contract as sessionMemoryMB above, just
// applied to the aggregate. observe({ sessions }) sums the live set here (the sweep no longer
// does); the footprint sum is null, never partial, whenever ANY session lacks a footprint sample
// yet (a partial sum understates residency right after an activation). `sessions` wins over the
// explicit liveRssMB/liveFootprintMB aggregates, which legacy callers still pass.
const BUDGET_FALLBACK_LOG_INTERVAL_MS = 3_600_000;

class MemoryBudgetController {
  constructor({ budgetMB = 0, graceMs = 120_000, reclaimMarginPct = 10 } = {}) {
    this.budgetMB = Math.max(0, Number(budgetMB) || 0);
    this.graceMs = Math.max(0, Number(graceMs) || 0);
    // The reclaim margin, clamped 0..50 at the constructor too;
    // `_armedSeen` = "this lane has been actionable in the current armed episode", so before
    // ever actionable a dip below budget still disarms (today's behaviour).
    this.reclaimMarginPct = Math.min(50, Math.max(0, Number(reclaimMarginPct) || 0));
    this.overSince = 0;
    this._armedSeen = false;
    // -Infinity (not 0): a fake/replayed clock's `now` can itself be small (e.g. tests
    // starting at t=1000), and 0 would read as "already logged at the epoch", silently
    // swallowing the very first fallback log.
    this._lastFallbackLogAt = -Infinity;
  }

  // The line below which the lane disarms once it has been actionable: budget x (1 - margin%).
  get disarmBelowMB() {
    return this.budgetMB * (1 - this.reclaimMarginPct / 100);
  }

  observe({ now = Date.now(), liveRssMB = 0, liveFootprintMB = null, pressure = 'normal', sessions } = {}) {
    now = Number(now) || Date.now();
    const footprintInputMB = !Array.isArray(sessions) ? liveFootprintMB
      : (sessions.some(s => s.footprintMB == null) ? null : sessions.reduce((sum, s) => sum + Number(s.footprintMB || 0), 0));
    const useFootprint = FOOTPRINT_TRUTH && footprintInputMB != null;
    const inputKind = useFootprint ? 'footprint' : 'rss';
    const inputMB = useFootprint ? Number(footprintInputMB) || 0 : (Array.isArray(sessions) ? sessions.reduce((sum, s) => sum + sessionRssMB(s), 0) : Number(liveRssMB) || 0);
    if (!useFootprint && FOOTPRINT_TRUTH && (now - this._lastFallbackLogAt) >= BUDGET_FALLBACK_LOG_INTERVAL_MS) {
      this._lastFallbackLogAt = now;
      console.log('[lifecycle] budget-input=rss-fallback');
    }
    const disarmBelowMB = this.disarmBelowMB;
    const excessMB = Math.max(0, inputMB - this.budgetMB);
    const overBudget = this.budgetMB > 0 && excessMB > 0;
    // Hysteresis: once actionable, the lane stays armed down to the reclaim-margin line
    // even though it is no longer over budget (one victim per armed observation is
    // still the per-sweep bound); below the line it disarms and the episode resets.
    const armed = overBudget || (this._armedSeen && this.budgetMB > 0 && inputMB > disarmBelowMB);
    if (!armed) {
      this.overSince = 0;
      this._armedSeen = false;
      return { overBudget: false, actionable: false, hard: false, overSince: 0, excessMB: 0, inputKind, inputMB, disarmBelowMB };
    }
    if (!this.overSince || now < this.overSince) this.overSince = now;
    const hard = pressure === 'critical';
    const actionable = hard || now - this.overSince >= this.graceMs;
    if (actionable) this._armedSeen = true;
    return {
      overBudget: true,
      actionable,
      hard,
      overSince: this.overSince,
      excessMB,
      inputKind,
      inputMB,
      disarmBelowMB,
    };
  }
}

function classifyWakeOutcome({ wakeStartedAt, busyAt = 0, promptReadyAt = 0, maxMs = 120_000 } = {}) {
  wakeStartedAt = Number(wakeStartedAt) || 0;
  busyAt = Number(busyAt) || 0;
  promptReadyAt = Number(promptReadyAt) || 0;
  maxMs = Math.max(1, Number(maxMs) || 120_000);
  if (busyAt > wakeStartedAt && (!promptReadyAt || busyAt <= promptReadyAt)) {
    return { outcome: 'resumed-into-turn', promptReadyMs: null };
  }
  const latency = promptReadyAt > wakeStartedAt ? promptReadyAt - wakeStartedAt : 0;
  if (!latency || latency > maxMs) return { outcome: 'unclassified', promptReadyMs: null };
  return { outcome: 'prompt-ready', promptReadyMs: latency };
}

class ActivationGate {
  // `interactiveReserved` is a literal
  // constructor option (never env-read; the single instantiation site sets
  // it explicitly) that lets a user click reach ONE slot beyond
  // `maxConcurrent` when every base slot is currently held by background
  // work. Invariants enforced by _drain()/run() below ("background may
  // starve; the click may not"):
  //   (a) total running may reach `maxConcurrent + interactiveReserved` ONLY
  //       when every extra running task is interactive AND all
  //       `maxConcurrent` base slots are held by background tasks.
  //   (b) a background task admits only when `active < maxConcurrent`; it
  //       never takes the last base slot out from under a queued interactive
  //       task — this falls out of lane-priority `pop()` order for free
  //       (interactive is checked/popped first whenever it is admissible),
  //       so no separate free-slot check is needed here.
  //   (c) interactive `run()` calls skip the per-id `throttleMs` delay
  //       entirely (see run() below) — only background-origin calls are
  //       throttled.
  //   (d) single-flight/duplicate dedupe (the `isCurrent` cancel-on-stale
  //       check) is unchanged for both lanes.
  constructor({
    maxConcurrent = 2, throttleMs = 10_000, now = Date.now, setTimer = setTimeout,
    interactiveReserved = 1,
  } = {}) {
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 1);
    this.throttleMs = Math.max(0, Number(throttleMs) || 0);
    this.interactiveReserved = Math.max(0, Number(interactiveReserved) || 0);
    this.now = now;
    this.setTimer = setTimer;
    this.active = 0;
    this.activeInteractive = 0;
    this.activeBackground = 0;
    this.prewarmActive = 0;
    this.delayed = 0;
    // The admission queue used to be a single
    // FIFO array — a burst of background activations queued ahead of a real
    // user click just had to wait its turn. Two lanes (interactive/background,
    // see lib/lane-priority-queue.js) let a user-click `run()` jump straight to
    // the front of everything still-queued background work, while preserving
    // FIFO order within each lane. `run()` without an explicit origin defaults
    // to 'user-click' — i.e. a single (undefined-origin) caller degrades to
    // the old plain-FIFO gate, unchanged.
    this.queue = createLanePriorityQueue({ lanes: ['interactive', 'background'] });
    this.lastStartById = new Map();
  }

  _laneForOrigin(origin) {
    return origin === 'background' ? 'background' : 'interactive';
  }

  run(id, fn, { onQueued, onStarted, isCurrent, origin } = {}) {
    const lane = this._laneForOrigin(origin);
    const now = this.now();
    const lastStart = Number(this.lastStartById.get(id) || 0);
    // (c): the per-id crash-loop throttle only ever applies to
    // background-origin re-admission. A user click must never wait behind
    // its own previous activation's throttle window.
    if (lane === 'background' && lastStart && now - lastStart < this.throttleMs) {
      const retryAfterMs = this.throttleMs - (now - lastStart);
      const position = this.queue.size() + this.delayed + 1;
      this.delayed += 1;
      if (typeof onQueued === 'function') onQueued(position);
      return new Promise((resolve, reject) => {
        const timer = this.setTimer(() => {
          this.delayed = Math.max(0, this.delayed - 1);
          if (typeof isCurrent === 'function' && !isCurrent()) {
            resolve(false);
            return;
          }
          this.run(id, fn, { onQueued, onStarted, isCurrent, origin }).then(resolve, reject);
        }, retryAfterMs);
        timer?.unref?.();
      });
    }
    return new Promise((resolve, reject) => {
      const entry = { id, fn, resolve, reject, onStarted, lane };
      this.queue.push(lane, entry);
      if (this.active >= this.maxConcurrent && typeof onQueued === 'function') onQueued(this.queue.size());
      this._drain();
    });
  }

  tryRunPrewarm(id, fn) {
    const now = this.now();
    const lastStart = Number(this.lastStartById.get(id) || 0);
    const userCapacity = Math.max(0, this.maxConcurrent - 1);
    if (
      this.prewarmActive >= 1
      || this.delayed > 0
      || this.queue.size() > 0
      || this.active >= userCapacity
      || (lastStart && now - lastStart < this.throttleMs)
    ) return null;

    return new Promise((resolve, reject) => {
      // Prewarm is system-initiated speculative work, not a user click — it
      // counts against the background bucket for the reserved-slot
      // invariants even though it never enters the lane-priority queue.
      this._start({ id, fn, resolve, reject, prewarm: true, lane: 'background' });
    });
  }

  _start(entry) {
    this.active += 1;
    if (entry.lane === 'interactive') this.activeInteractive += 1;
    else this.activeBackground += 1;
    if (entry.prewarm) this.prewarmActive += 1;
    this.lastStartById.set(entry.id, this.now());
    if (typeof entry.onStarted === 'function') entry.onStarted();
    Promise.resolve().then(entry.fn).then(entry.resolve, entry.reject).finally(() => {
      this.active -= 1;
      if (entry.lane === 'interactive') this.activeInteractive -= 1;
      else this.activeBackground -= 1;
      if (entry.prewarm) this.prewarmActive -= 1;
      this._drain();
    });
  }

  _drain() {
    for (;;) {
      if (this.active < this.maxConcurrent) {
        const entry = this.queue.pop();
        if (!entry) break;
        this._start(entry);
        continue;
      }
      // (a): the base slots are full. One reserved slot beyond
      // `maxConcurrent` admits a queued interactive task, but ONLY when
      // every currently-running task is background — i.e. the extra slot
      // never lets a second interactive task preempt anything, and it never
      // fires while any base slot is already interactive-held (that case is
      // already covered by the branch above once a slot frees).
      const interactiveEligible = (
        this.activeBackground >= this.maxConcurrent
        && this.activeInteractive < this.interactiveReserved
        && this.queue.size('interactive') > 0
      );
      if (!interactiveEligible) break;
      // Lane-priority `pop()` always returns the interactive lane first when
      // it is non-empty, so this is guaranteed to be the queued interactive
      // entry we just checked for above.
      const entry = this.queue.pop();
      if (!entry) break;
      this._start(entry);
    }
  }

  snapshot() {
    return {
      active: this.active,
      queued: this.queue.size() + this.delayed,
      maxConcurrent: this.maxConcurrent,
      prewarmActive: this.prewarmActive,
    };
  }
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
}

// The skip-reason vocabulary lives in its own module (so server.js can name tokens
// without growing); re-exported here for the existing importers.
const { WAKE_SKIP_REASONS } = require('./wake-skip-reasons');

class LifecycleDiagnostics {
  constructor({ maxEvents = 200 } = {}) {
    this.maxEvents = Math.max(1, maxEvents);
    this.activationByReason = {};
    this.activationByClient = {};
    this.parkByReason = {};
    this.prewarmByOutcome = {};
    this.shadow = { candidates: 0, falsePositives: 0, projectedReclaimMB: 0 };
    this.pressureTransitions = 0;
    this.events = [];
    this.wake = new Map();
    this.wakeOutcomes = {};
    // Skip-reason counter for the pre-gate deferred-restore bails -- the ones that
    // precede _wakeStartedAt and so can never be counted by wakeOutcomes ("65 deferred, zero
    // wakes" was invisible for exactly this reason).
    this.wakeSkips = {};
  }

  _count(target, key) { target[key] = (target[key] || 0) + 1; }
  _event(event) {
    this.events.push({ at: Date.now(), ...event });
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
  }

  recordActivation({ id, source, clientKind, deferredForMs = 0, skipReason = 'none' }) {
    source = normalizeActivationSource(source);
    clientKind = normalizeClientKind(clientKind);
    this._count(this.activationByReason, source);
    this._count(this.activationByClient, clientKind);
    // The reason the last warm-drain
    // pass skipped this session ('budget'|'pressure'|'limit'|'none'), so the journal
    // shows WHY a session sat deferred rather than just for how long.
    this._event({
      type: 'activate', id, source, clientKind,
      deferredForMs: Math.max(0, deferredForMs),
      skipReason: String(skipReason || 'none').slice(0, 24),
    });
  }

  recordPark({ id, reason = 'idle', idleMs = 0 }) {
    this._count(this.parkByReason, reason);
    this._event({ type: 'park', id, reason, idleMs: Math.max(0, idleMs) });
  }

  recordPrewarm({ id, outcome, reason = '' }) {
    const normalized = String(outcome || 'unknown').slice(0, 32);
    this._count(this.prewarmByOutcome, normalized);
    this._event({ type: 'prewarm', id, outcome: normalized, reason: String(reason || '').slice(0, 48) });
  }

  recordShadow({ id, action = 'candidate', rssMB = 0, activityAfterMs = 0, reason = '', signals = {} }) {
    if (action === 'candidate') {
      this.shadow.candidates += 1;
      this.shadow.projectedReclaimMB += Math.max(0, Number(rssMB) || 0);
    } else if (action === 'false-positive') {
      this.shadow.falsePositives += 1;
    }
    this._event({
      type: 'shadow',
      id,
      action,
      rssMB: Math.max(0, Number(rssMB) || 0),
      activityAfterMs: Math.max(0, Number(activityAfterMs) || 0),
      reason: String(reason || '').slice(0, 48),
      signals: { ...signals },
    });
  }

  recordPressure({ previous = 'normal', effective = 'normal', observed = 'normal', signals = {} } = {}) {
    if (previous === effective) return;
    this.pressureTransitions += 1;
    this._event({
      type: 'pressure-transition',
      previous: String(previous || 'normal'),
      effective: String(effective || 'normal'),
      observed: String(observed || 'normal'),
      signals: { ...signals },
    });
  }

  recordWakeLatency({ provider = 'unknown', firstOutputMs, promptReadyMs }) {
    const entry = this.wake.get(provider) || { firstOutput: [], promptReady: [] };
    if (Number.isFinite(Number(firstOutputMs)) && Number(firstOutputMs) >= 0) entry.firstOutput.push(Number(firstOutputMs));
    if (Number.isFinite(Number(promptReadyMs)) && Number(promptReadyMs) >= 0) entry.promptReady.push(Number(promptReadyMs));
    if (entry.firstOutput.length > 500) entry.firstOutput.shift();
    if (entry.promptReady.length > 500) entry.promptReady.shift();
    this.wake.set(provider, entry);
  }

  recordWakeOutcome({ id, provider = 'unknown', outcome = 'unclassified', phases = {} }) {
    this._count(this.wakeOutcomes, outcome);
    this._event({ type: 'wake-outcome', id, provider, outcome, phases: { ...phases } });
  }

  // The sibling of recordWakeOutcome for the pre-gate bails. `reason` is a
  // WAKE_SKIP_REASONS token (CamelCase, machine-readable — the K8s-condition convention); a
  // caller that still passes a legacy human string is recorded verbatim rather than dropped.
  recordWakeSkip({ id = '', provider = 'unknown', reason = 'Unclassified' } = {}) {
    this._count(this.wakeSkips, reason);
    this._event({ type: 'wake-skip', id, provider, reason });
  }

  snapshot(extra = {}) {
    const wakeLatency = {};
    for (const [provider, entry] of this.wake) {
      wakeLatency[provider] = {
        firstOutput: { p50: percentile(entry.firstOutput, 0.5), p95: percentile(entry.firstOutput, 0.95), count: entry.firstOutput.length },
        promptReady: { p50: percentile(entry.promptReady, 0.5), p95: percentile(entry.promptReady, 0.95), count: entry.promptReady.length },
      };
    }
    return {
      activationByReason: { ...this.activationByReason },
      activationByClient: { ...this.activationByClient },
      parkByReason: { ...this.parkByReason },
      prewarmByOutcome: { ...this.prewarmByOutcome },
      shadow: { ...this.shadow },
      pressureTransitions: this.pressureTransitions,
      wakeOutcomes: { ...this.wakeOutcomes },
      wakeSkips: { ...this.wakeSkips },
      wakeLatency,
      events: [...this.events],
      ...extra,
    };
  }
}

module.exports = {
  ActivationGate,
  LifecycleDiagnostics,
  WAKE_SKIP_REASONS,
  MemoryBudgetController,
  PressureController,
  automaticParkSweepPolicy,
  computeParkSweepMaxParks,
  defaultSessionRssBudgetMB,
  lifecycleConfigFromEnv,
  normalizeActivationSource,
  normalizeClientKind,
  classifyWakeOutcome,
  derivePressure,
  describePressureCause,
  evaluateManualPark,
  evaluatePark,
  summarizeParkEligibility,
  selectParkVictim,
  sessionMemoryMB,
};

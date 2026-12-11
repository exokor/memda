'use strict';

// The warn tier's only byte-freeing
// lever -- park -- was structurally off. `maxParks = trimOnly ? 0 : …` zeroed EVERY park
// lane (idle, rss-budget, pressure) the instant pressure was 'warn', and the trim it ran
// instead (`_trimMemoryPressureCaches`) freed nothing. This
// file proves: the new automaticParkSweepPolicy warnPark gate's unit table,
// a visible/streaming session is never selected regardless of tier while a hidden idle one
// is, the pre-fix lane arithmetic was RED on an idle-eligible warn sweep and the
// extracted computeParkSweepMaxParks is GREEN, an alternating warn/normal flap does
// not produce a park storm, and the composed pieces (policy + selection + journal +
// follow-up) produce a `reason: 'warn'` park record carrying the preceding trim's freedMB.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  automaticParkSweepPolicy,
  computeParkSweepMaxParks,
  evaluatePark,
  lifecycleConfigFromEnv,
  selectParkVictim,
} = require('../lib/session-lifecycle');
const { appendParkRecord, armParkFollowup } = require('../lib/park-journal');

const NOW = 1_700_000_000_000;

// -------------------------------------------------------------------- warnPark policy

test('automaticParkSweepPolicy warnPark unit table + critical unchanged', () => {
  const config = lifecycleConfigFromEnv({ CTM_PARK_MAX_PER_SWEEP: '1' });

  // warn persisted 120s (== the default grace) + trim freed 0 (< the default 16 MB floor)
  // -> warnPark arms, pressure-lane maxParks == parkMaxPerSweep.
  const armed = automaticParkSweepPolicy(config, {
    pressure: 'warn', liveCount: 9, warnPersistedMs: 120_000, trimFreedMB: 0,
  });
  assert.equal(armed.warnPark, true);
  assert.equal(armed.maxParks, 1);

  // warn persisted only 60s (< grace) -> warnPark does not arm yet.
  const tooSoon = automaticParkSweepPolicy(config, {
    pressure: 'warn', liveCount: 9, warnPersistedMs: 60_000, trimFreedMB: 0,
  });
  assert.equal(tooSoon.warnPark, false);
  assert.equal(tooSoon.maxParks, 0);

  // warn persisted 120s but trim freed 20 MB (>= the 16 MB floor) -> trim is working, no park.
  const trimWorking = automaticParkSweepPolicy(config, {
    pressure: 'warn', liveCount: 9, warnPersistedMs: 120_000, trimFreedMB: 20,
  });
  assert.equal(trimWorking.warnPark, false);
  assert.equal(trimWorking.maxParks, 0);

  // Critical is unchanged: liveCount - pressureTarget. The count limit is gone
  // (server/parts/27-state-sync.js: critical pressure uses a FIXED memory-pressure target of 25,
  // there is no cap-derived `Math.max(1, Math.ceil(cap / 2))` any more, and the lifecycle config
  // carries no `maxLiveSessions` key at all), so the table below pins the arithmetic with an
  // EXPLICIT target rather than reading one off the config.
  const pressureTarget = 5;
  assert.equal('maxLiveSessions' in config, false, 'the count limit is removed, so critical has no cap-derived target');
  const critical = computeParkSweepMaxParks({
    pressure: 'critical', liveCount: 9, pressureTarget,
    parkMaxPerSweep: config.parkMaxPerSweep, idleEnabled: true, budgetActionable: false,
  });
  assert.equal(critical.maxParks, 4);
});

// --------------------------------------------------------------------- victim selection

function warnSession(id, overrides = {}) {
  return {
    id,
    state: 'live',
    resumable: true,
    liveStatus: 'idle',
    createdAt: NOW - 24 * 60 * 60_000,
    lastMeaningfulActivityAt: NOW - 24 * 60 * 60_000,
    recentNonStatusActivityAt: 0,
    lastActivatedAt: 0,
    lastFocusedAt: 0,
    lastClientDisconnectAt: NOW - 24 * 60 * 60_000,
    lastPtyOutputAt: 0,
    lastDraftAt: 0,
    cpuPct: 0,
    queueDepth: 0,
    hasDraft: false,
    hasPendingApproval: false,
    hasPendingInput: false,
    hasBackgroundShell: false,
    isRestoring: false,
    pinned: false,
    isMru: false,
    isActiveTab: false,
    visibilityGraceUntil: 0,
    rssMB: 200,
    ...overrides,
  };
}

test('a visible streaming session is never selected under warn or critical, but a hidden idle-6min one is', () => {
  // idleParkAfterMs pinned to the parkIdleFloorMs default (5 min) so a 6-minute-idle hidden
  // session is genuinely eligible under the plain (non-relief) config -- the point of this test
  // is the PREDICATE (busy/visible protections), not exercising the production 30-min default.
  const config = lifecycleConfigFromEnv({ CTM_IDLE_PARK_AFTER_MS: '300000' });
  const host = { now: NOW, connectedClients: 1 };
  const streaming = warnSession('streaming', {
    cpuPct: 30, lastPtyOutputAt: NOW - 2_000, isActiveTab: true, liveStatus: 'generating',
  });
  const hiddenIdle6m = warnSession('hidden-idle-6m', {
    lastMeaningfulActivityAt: NOW - 6 * 60_000, lastPtyOutputAt: NOW - 6 * 60_000,
  });

  // warn-tier selection config: the plain `config` (idle predicate), not the
  // stripped pressure-relief config -- mirrors automaticParkSweepPolicy(config, {pressure:
  // 'warn'}).config, which server.js's sweep now uses directly as `selectionConfig`.
  const warnConfig = automaticParkSweepPolicy(config, { pressure: 'warn' }).config;
  // critical-tier selection config: the stripped pressure-relief predicate is
  // reserved for critical alone -- mirrors server.js:34467 _lifecyclePressureReliefConfig().
  const criticalConfig = { ...config, idleParkAfterMs: 0, disconnectCollapseMs: 0 };

  for (const [tierName, tierConfig] of [['warn', warnConfig], ['critical', criticalConfig]]) {
    const soloStreaming = selectParkVictim([streaming], host, tierConfig, { pressure: true });
    assert.equal(soloStreaming, null, `${tierName}: a visible streaming session must never be the sole victim`);

    const pooled = selectParkVictim([streaming, hiddenIdle6m], host, tierConfig, { pressure: true });
    assert.equal(pooled?.id, 'hidden-idle-6m', `${tierName}: the hidden idle session must be picked over the streaming one`);

    const streamingDecision = evaluatePark(streaming, host, tierConfig);
    assert.equal(streamingDecision.eligible, false, `${tierName}: streaming session must be protected`);

    const hiddenDecision = evaluatePark(hiddenIdle6m, host, tierConfig);
    assert.equal(hiddenDecision.eligible, true, `${tierName}: hidden idle-6min session must be eligible after grace`);
  }
});

// --------------------------------------------------------------- pre-fix lane arithmetic

// Pre-fix base arithmetic (server.js before this change):
//   const trimOnly = pressure === 'warn' && _lifecycleConfig.pressureTrimFirst;
//   const maxParks = trimOnly ? 0 : (pressureMode
//     ? (pressure === 'critical' ? Math.max(0, liveCount - pressureTarget) : Math.max(1, parkMaxPerSweep))
//     : (budgetActionable ? 1 : (idleEnabled ? idlePolicyMaxParks : 0)));
// Reimplemented verbatim here (not imported -- it no longer exists in lib/session-lifecycle.js)
// so the defect it had can be demonstrated RED before asserting the replacement is GREEN.
function _baseSweepMaxParks({
  pressure, pressureTrimFirst, pressureMode, budgetActionable, idleEnabled,
  idlePolicyMaxParks, parkMaxPerSweep, liveCount, pressureTarget,
}) {
  const trimOnly = pressure === 'warn' && pressureTrimFirst;
  return trimOnly
    ? 0
    : (pressureMode
      ? (pressure === 'critical' ? Math.max(0, liveCount - pressureTarget) : Math.max(1, parkMaxPerSweep))
      : (budgetActionable ? 1 : (idleEnabled ? idlePolicyMaxParks : 0)));
}

test('idle lane with pressure warn is RED on the pre-fix base arithmetic, GREEN on computeParkSweepMaxParks', () => {
  const config = lifecycleConfigFromEnv({ CTM_PRESSURE_TRIM_FIRST: '1', CTM_PARK_MAX_PER_SWEEP: '1' });

  const baseResult = _baseSweepMaxParks({
    pressure: 'warn',
    pressureTrimFirst: config.pressureTrimFirst,
    pressureMode: true,
    budgetActionable: false,
    idleEnabled: true,
    idlePolicyMaxParks: config.parkMaxPerSweep,
    parkMaxPerSweep: config.parkMaxPerSweep,
    liveCount: 9,
    pressureTarget: 0,
  });
  assert.equal(baseResult, 0, 'RED: the pre-fix base arithmetic zeroed an idle-eligible sweep the moment pressure was warn');

  const fixed = computeParkSweepMaxParks({
    pressure: 'warn', liveCount: 9, pressureTarget: 0, warnPark: false,
    parkMaxPerSweep: config.parkMaxPerSweep, idleEnabled: true, budgetActionable: false,
  });
  assert.ok(fixed.maxParks >= 1, 'GREEN: the idle lane is never zeroed by warn, regardless of warnPark');
  assert.equal(fixed.idleLaneParks, config.parkMaxPerSweep);
  assert.equal(fixed.pressureLaneParks, 0, 'warnPark is false in this scenario, so the pressure lane contributes nothing');
});

// ---------------------------------------------------------------------------- anti-flap

test('an alternating warn/normal flap never exceeds one park per 5 minutes and never re-picks an id inside the cooldown', () => {
  const config = lifecycleConfigFromEnv({});
  const host = { connectedClients: 1 };
  // Five hidden, idle-long-enough-to-be-eligible candidates -- once one is "parked" it is
  // removed from the live pool, exactly as a real park removes a session from
  // _liveLifecycleSessions(). idleEnabled/budgetActionable are pinned false below so the
  // ONLY lane that can produce a park in this run is the pressure lane -- isolating the
  // warn-episode-clock's anti-flap property from the (deliberately unthrottled, by design)
  // idle lane, which is not the mechanism this test is pinning down.
  let pool = Array.from({ length: 5 }, (_, index) => warnSession(`s${index}`, {
    lastMeaningfulActivityAt: NOW - 60 * 60_000,
    lastPtyOutputAt: NOW - 60 * 60_000,
  }));
  const parks = []; // { id, at }
  let warnEpisodeStartedAt = 0;

  for (let sample = 0; sample < 60; sample += 1) {
    const now = NOW + sample * 60_000; // 60 samples, 60s apart -- a full hour of flapping
    const pressure = sample % 2 === 0 ? 'warn' : 'normal'; // strict alternation: the flap
    if (pressure === 'warn') {
      if (!warnEpisodeStartedAt) warnEpisodeStartedAt = now;
    } else {
      warnEpisodeStartedAt = 0; // leaving warn clears the episode clock
    }
    const warnPersistedMs = warnEpisodeStartedAt ? now - warnEpisodeStartedAt : 0;
    const policy = automaticParkSweepPolicy(config, {
      pressure, liveCount: pool.length, warnPersistedMs, trimFreedMB: 0,
    });
    const maxParks = computeParkSweepMaxParks({
      pressure, liveCount: pool.length, pressureTarget: 0, warnPark: policy.warnPark,
      parkMaxPerSweep: config.parkMaxPerSweep, idleEnabled: false, budgetActionable: false,
    }).maxParks;
    if (maxParks < 1) continue;
    const victim = selectParkVictim(pool, { ...host, now }, policy.config, { pressure: true });
    if (!victim) continue;
    parks.push({ id: victim.id, at: now });
    pool = pool.filter(session => session.id !== victim.id);
  }

  // Strict alternation means warnPersistedMs resets to 0 every other sample, so it can never
  // reach the 120s grace before flipping back -- the flap must produce ZERO pressure-lane
  // parks, not merely a bounded few. This is the anti-flap property these cases exist to pin down.
  assert.equal(parks.length, 0, `strict warn/normal alternation must never accumulate enough persisted warn time to park: ${JSON.stringify(parks)}`);

  // Property assertions still hold generically over whatever `parks` came out of the run
  // (defensive -- if the flap pattern above is ever loosened, these must still pass).
  for (let i = 0; i < parks.length; i += 1) {
    const windowStart = parks[i].at - 5 * 60_000;
    const inWindow = parks.filter(p => p.at > windowStart && p.at <= parks[i].at);
    assert.ok(inWindow.length <= 1, `more than one park within 5 minutes of ${parks[i].at}: ${JSON.stringify(inWindow)}`);
  }
  const seenIds = new Map();
  for (const park of parks) {
    const previousAt = seenIds.get(park.id);
    if (previousAt != null) {
      assert.ok(park.at - previousAt >= config.parkCooldownMs, `id ${park.id} was re-picked inside the cooldown window`);
    }
    seenIds.set(park.id, park.at);
  }

  // A second, less-trivial flap pattern that DOES let warnPark arm sometimes (3 consecutive
  // warn samples reach the 120s/180s grace on the 2nd/3rd, then 3 normal samples reset the
  // episode) -- this is the pattern that actually exercises the ≤1-per-5-min and
  // never-twice-in-cooldown properties instead of vacuously satisfying them at zero parks.
  let armedPool = Array.from({ length: 20 }, (_, index) => warnSession(`t${index}`, {
    lastMeaningfulActivityAt: NOW - 60 * 60_000,
    lastPtyOutputAt: NOW - 60 * 60_000,
  }));
  const armedParks = [];
  let armedEpisodeStartedAt = 0;
  for (let sample = 0; sample < 60; sample += 1) {
    const now = NOW + sample * 60_000;
    const pressure = Math.floor(sample / 3) % 2 === 0 ? 'warn' : 'normal'; // 3-on/3-off blocks
    if (pressure === 'warn') {
      if (!armedEpisodeStartedAt) armedEpisodeStartedAt = now;
    } else {
      armedEpisodeStartedAt = 0;
    }
    const warnPersistedMs = armedEpisodeStartedAt ? now - armedEpisodeStartedAt : 0;
    const policy = automaticParkSweepPolicy(config, {
      pressure, liveCount: armedPool.length, warnPersistedMs, trimFreedMB: 0,
    });
    const maxParks = computeParkSweepMaxParks({
      pressure, liveCount: armedPool.length, pressureTarget: 0, warnPark: policy.warnPark,
      parkMaxPerSweep: config.parkMaxPerSweep, idleEnabled: false, budgetActionable: false,
    }).maxParks;
    if (maxParks < 1) continue;
    const victim = selectParkVictim(armedPool, { ...host, now }, policy.config, { pressure: true });
    if (!victim) continue;
    armedParks.push({ id: victim.id, at: now });
    armedPool = armedPool.filter(session => session.id !== victim.id);
  }
  assert.ok(armedParks.length > 0, 'this pattern must actually arm warnPark at least once, or the assertions below are vacuous');
  for (let i = 0; i < armedParks.length; i += 1) {
    const windowStart = armedParks[i].at - 5 * 60_000;
    const inWindow = armedParks.filter(p => p.at > windowStart && p.at <= armedParks[i].at);
    assert.ok(inWindow.length <= 1, `more than one park within 5 minutes of ${armedParks[i].at}: ${JSON.stringify(inWindow)}`);
  }
  const armedSeenIds = new Map();
  for (const park of armedParks) {
    const previousAt = armedSeenIds.get(park.id);
    if (previousAt != null) {
      assert.ok(park.at - previousAt >= config.parkCooldownMs, `id ${park.id} was re-picked inside the cooldown window`);
    }
    armedSeenIds.set(park.id, park.at);
  }
});

// --------------------------------------------------------------------- composed park

test('the composed warn-tier park (policy + selection + journal + follow-up) carries reason:warn and the trim result', async () => {
  const config = lifecycleConfigFromEnv({});
  const host = { now: NOW, connectedClients: 1 };
  // A fake trim result, shaped like _trimMemoryPressureCaches's return (freedMB added).
  const fakeTrim = {
    responseBytes: 0, terminalBytes: 0, exitedBytes: 0, historyWindowBytes: 0,
    mirrorRowsTrimmed: 0, mirrorSessionsTrimmed: 0, critical: false, freedMB: 0,
  };
  const policy = automaticParkSweepPolicy(config, {
    pressure: 'warn', liveCount: 3, warnPersistedMs: 130_000, trimFreedMB: fakeTrim.freedMB,
  });
  assert.equal(policy.warnPark, true, 'the fake trim (0 MB freed, past grace) must arm warnPark');
  const maxParks = computeParkSweepMaxParks({
    pressure: 'warn', liveCount: 3, pressureTarget: 0, warnPark: policy.warnPark,
    parkMaxPerSweep: config.parkMaxPerSweep, idleEnabled: true, budgetActionable: false,
  }).maxParks;
  assert.ok(maxParks >= 1);

  const victim = warnSession('victim-1', {
    lastMeaningfulActivityAt: NOW - 60 * 60_000, lastPtyOutputAt: NOW - 60 * 60_000,
  });
  const decision = evaluatePark(victim, host, policy.config);
  assert.equal(decision.eligible, true);

  // A fake journal path -- never the user's real ~/.memda/logs journal.
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-journal-warn-test-'));
  const journalFilePath = path.join(journalDir, 'ctm-park-journal.jsonl');
  try {
    appendParkRecord({
      event: 'park', id: victim.id, reason: 'warn',
      gate: { protections: decision.protections, config: 'idle' },
      host: { pressureLevel: 'warn' }, victimRssMB: victim.rssMB, trim: fakeTrim,
    }, { filePath: journalFilePath });

    const lines = fs.readFileSync(journalFilePath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].event, 'park');
    assert.equal(lines[0].reason, 'warn');
    assert.equal(lines[0].trim.freedMB, 0);

    // Follow-up arming: the existing T+60s host after-measurement, unchanged.
    const timers = [];
    const followups = [];
    await new Promise((resolve, reject) => {
      armParkFollowup({
        id: victim.id,
        reason: 'warn',
        beforeHost: { freeMB: 1024, swapPct: 0.82 },
        delayMs: 60_000,
        filePath: journalFilePath,
        setTimeoutFn: (fn) => { timers.push(fn); return { unref() {} }; },
        sampleHost: async () => ({
          pressure: 'normal',
          signals: { swapPct: 0.70 },
          host: { memoryTotalBytes: 64 * 1024 * 1024 * 1024, memoryUsedBytes: 20 * 1024 * 1024 * 1024 },
        }),
        runtime: () => ({ pressureLevel: 'normal', liveCount: 2, liveRssMB: 400 }),
        onFollowup: (record) => { followups.push(record); resolve(); },
      });
      assert.equal(timers.length, 1, 'the follow-up must be armed on a timer');
      Promise.resolve().then(timers[0]).catch(reject);
    });
    assert.equal(followups.length, 1);
    assert.equal(followups[0].event, 'park-followup');
    assert.equal(followups[0].id, victim.id);
    assert.equal(followups[0].reason, 'warn');
    assert.ok(Number.isFinite(followups[0].deltaFreeMB));
  } finally {
    fs.rmSync(journalDir, { recursive: true, force: true });
  }
});

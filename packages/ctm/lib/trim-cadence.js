'use strict';

// The ONE trim cadence authority shared by both
// _trimMemoryPressureCaches callers (the 5 s capacity-pressure timer and the
// lifecycle-warn sweep). Before this module the pressure caller rate-limited
// itself to 30 s and the lifecycle-warn caller had no guard at all, so a
// permanently-constrained verdict trimmed every 30 s forever -- and each trim
// retired read-pool workers that demand respawned seconds later.
//
// The cadence replaces that fixed 30 s with a back-off that starts at 30 s and
// DOUBLES after any trim that reclaimed nothing (freedMB below the reclaim
// floor) or ran while retireNoReclaim was latched (the last 3 read-pool
// retirements freed < 50% of the retired heap -- retiring more is not working).
// A trim that DOES reclaim resets the interval to the minimum. Cap: 900 s
// (15 min). The pressure timer also calls relax() every tick: once
// capacityConstrained has been false for one full interval, the interval
// resets to the minimum, so relief observed between trims unwinds the back-off.
//
// Pure by design (no logging, no I/O, injectable `now`) so tests drive 10
// simulated minutes in milliseconds (tests/trim-cadence.test.js,
// tests-integration/read-pool-retire-oscillation.test.js).

function createTrimCadence(options = {}) {
  const minMs = Math.max(1, Number(options.minMs) || 30_000);
  const maxMs = Math.max(minMs, Number(options.maxMs) || 900_000);
  const reclaimFloorMB = Number(options.reclaimFloorMB) || 8;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;

  let intervalMs = minMs;
  let lastAt = 0;
  // relax(): the first tick at which capacityConstrained was observed false;
  // 0 means "currently constrained (or never observed)" -- the reset condition
  // is "false has persisted for >= intervalMs", so the stamp must survive
  // interval changes mid-episode, and a false->true->false flip restarts it.
  let firstFalseAt = 0;

  // Interval gate. `force` bypasses it (the existing critical path keeps an
  // unconditional trim); a run=true decision stamps lastAt, so two callers
  // inside the same interval produce exactly one trim.
  function shouldRun({ force = false } = {}) {
    const now = nowFn();
    if (!force && lastAt > 0 && now - lastAt < intervalMs) {
      return { run: false, nextAt: lastAt + intervalMs, intervalMs };
    }
    lastAt = now;
    return { run: true, nextAt: lastAt + intervalMs, intervalMs };
  }

  // Post-trim accounting. noReclaim = freed nothing worth having (below the
  // reclaim floor) OR the retirement ring says retirements stopped reclaiming;
  // either means back off. A genuinely reclaiming trim resets to the minimum.
  function record({ freedMB, retireNoReclaim } = {}) {
    const previousIntervalMs = intervalMs;
    const freed = Number(freedMB);
    const noReclaim = !Number.isFinite(freed)
      || freed < reclaimFloorMB
      || retireNoReclaim === true;
    intervalMs = noReclaim ? Math.min(maxMs, intervalMs * 2) : minMs;
    return { intervalMs, backedOff: intervalMs > previousIntervalMs, previousIntervalMs };
  }

  // Called every pressure-timer tick (5 s) with the live verdict: once
  // capacityConstrained has been false for >= intervalMs, unwind the back-off.
  // Only an explicit false counts as relief; true/undefined keep the back-off.
  function relax({ capacityConstrained } = {}) {
    const now = nowFn();
    if (capacityConstrained !== false) {
      firstFalseAt = 0;
      return intervalMs;
    }
    if (firstFalseAt === 0) firstFalseAt = now;
    if (now - firstFalseAt >= intervalMs) {
      intervalMs = minMs;
      firstFalseAt = 0;
    }
    return intervalMs;
  }

  function getStatus() {
    const now = nowFn();
    return {
      intervalMs,
      lastAt,
      nextAt: lastAt > 0 ? lastAt + intervalMs : 0,
      // 0 = never run yet (nextAt reports 0 alongside, so a cold cadence reads
      // as "never trimmed", not as "due since the epoch").
      minMs,
      maxMs,
      reclaimFloorMB,
    };
  }

  return { shouldRun, record, relax, getStatus };
}

module.exports = { createTrimCadence };

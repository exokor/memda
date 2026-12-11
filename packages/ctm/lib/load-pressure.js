'use strict';

// This controller feeds inputs to the single PressureVerdict
// authority (lib/pressure-verdict.js) and DELEGATES the formula to it -- thresholds and the 5 s
// cadence are unchanged; sample() keeps only the hysteresis memory and publishes on
// diagnostics_channel when shedding/pauseBatch/winningTerm change.
const { composePressureVerdict, publishPressureVerdict } = require('./pressure-verdict');

function clamp01(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

function createLoadPressureController(options = {}) {
  const enabled = options.enabled !== false;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const shedThreshold = clamp01(options.shedThreshold == null ? 0.7 : options.shedThreshold);
  const pauseThreshold = Math.max(shedThreshold, clamp01(options.pauseThreshold == null ? 0.9 : options.pauseThreshold));
  const swapThreshold = clamp01(options.swapThreshold ?? process.env.CTM_LOAD_SWAP_THRESHOLD ?? 0.85);
  const hysteresisMs = Math.max(0, Number(options.hysteresisMs == null ? 30000 : options.hysteresisMs) || 0);
  const minimumProgressMs = Math.max(1000, Number(options.minimumProgressMs) || 30000);
  const debtAlarmMs = Math.max(1000, Number(options.debtAlarmMs) || 300000);
  const rssHardBytes = Math.max(0, Number(options.rssHardBytes ?? process.env.CTM_PRIMARY_RSS_HARD_BYTES) || 1.25 * 1024 * 1024 * 1024);
  // The process-footprint
  // term's budget (MB). The verdict's default is 8192 MB (8 GiB); this controller-level
  // override (option or CTM_PROCESS_FOOTPRINT_BUDGET_MB, registered in
  // lint/flag-read-baseline.json for this file) is floored at 1024 MB so a bad env value
  // cannot make the process shed at a rounding error. It defaults ON at 8192 MB, so
  // behavior is unchanged when neither the option nor the env var is set.
  const processFootprintBudgetMB = Math.max(1024, Number(options.processFootprintBudgetMB ?? process.env.CTM_PROCESS_FOOTPRINT_BUDGET_MB) || 8192);
  const producerDebt = new Map();
  let sheddingUntil = 0;
  let activeThrashUntil = 0;
  let lastBatchProgressAt = now();
  let lastTokenIssuedAt = lastBatchProgressAt;
  let tokenOutstanding = false;
  let batchTokenGeneration = 0;
  let state = {
    enabled,
    hostPressure: 0,
    shedding: false,
    pauseBatch: false,
    capacityConstrained: false,
    activeThrash: false,
    allowBatchSlice: false,
    batchTokenGeneration,
    swapPressure: 0,
    memoTtlMultiplier: 1,
    timeoutMultiplier: 1,
    sampledAt: 0,
    ctxSwitchRate: 0, // 0 until the first sample() -- see the field's own comment below
  };

  function debtSnapshot() {
    const sampledAt = now();
    const freshnessDebt = {};
    let oldestDebtAgeMs = 0;
    for (const [producer, value] of producerDebt) {
      const count = Math.max(0, Number(value.count) || 0);
      const oldestAt = count > 0 ? Math.max(0, Number(value.oldestAt) || sampledAt) : 0;
      const oldestAgeMs = oldestAt > 0 ? Math.max(0, sampledAt - oldestAt) : 0;
      oldestDebtAgeMs = Math.max(oldestDebtAgeMs, oldestAgeMs);
      freshnessDebt[producer] = {
        count,
        oldestAt,
        oldestAgeMs,
        lastProgressAt: Math.max(0, Number(value.lastProgressAt) || 0),
        alarming: count > 0 && oldestAgeMs >= debtAlarmMs,
      };
    }
    return { freshnessDebt, oldestDebtAgeMs, debtAlarmMs };
  }

  function sample(input = {}) {
    const sampledAt = now();
    const swapPressure = clamp01(input.swapUsedFrac ?? input.swapPct);
    const primaryRssBytes = Math.max(0, Number(input.primaryRssBytes) || 0);
    // ONE pressure authority -- sample() DELEGATES to
    // composePressureVerdict for hostPressure/shedding/pauseBatch/capacityConstrained/
    // activeThrash/sheddingUntil/activeThrashUntil, fed the same inputs/thresholds/`now`
    // this function has always used, plus this controller's own persisted hysteresis
    // memory as `previous`. There is no second copy of the formula left in this file.
    // Changed the verdict's FORMULA on purpose: only elu, loop-stall, the
    // process's own footprint and kernel `critical` (gating swap/rss) drive
    // shedding/pauseBatch; memory-flow terms (pageout, swap slope, major faults, kernel warn)
    // and host load/ctx-switch are telemetry.
    // Added the process-footprint term: sample() reads input.processFootprintMB (number|null,
    // `null` before the sampler's first row) into memory.processFootprintMB and passes the
    // controller's processFootprintBudgetMB in thresholds; the verdict scales it against that
    // budget and feeds the SAME shed/pause/hysteresis bands.
    // The formula lives ONLY in lib/pressure-verdict.js -- if a test here fails after a
    // verdict change, fix the verdict there, never this delegation.
    const verdict = enabled
      ? composePressureVerdict({
        // The pressure timer's event-loop-delay p99 rides the
        // same `load` bucket and now DRIVES the loop-stall term in the verdict's formula.
        load: {
          loadPerCore: Number(input.loadPerCore) || 0,
          elu: Number(input.elu) || 0,
          loopDelayP99Ms: Number(input.loopDelayP99Ms) || 0,
        },
        memory: {
          swapUsedFrac: swapPressure,
          kernelLevel: input.kernelLevel,
          pageoutRate: input.pageoutRate,
          swapSlope: input.swapSlope,
          majorFaultRate: input.majorFaultRate,
          involuntaryContextSwitchRate: input.involuntaryContextSwitchRate,
          primaryRssBytes,
          // The CTM main process's own phys footprint in MB,
          // supplied by the caller (the memory sampler); null/absent until the first sample.
          processFootprintMB: input.processFootprintMB,
        },
        footprint: input.footprint || {},
        thresholds: {
          shed: shedThreshold, pause: pauseThreshold, hysteresisMs, swap: swapThreshold,
          rssHardBytes,
          // The footprint term's budget (option/env, floored 1024).
          processFootprintBudgetMB,
        },
        now: sampledAt,
        previous: { sheddingUntil, activeThrashUntil },
      })
      : {
        hostPressure: 0, shedding: false, pauseBatch: false, capacityConstrained: false, activeThrash: false,
        winningTerm: 'none', inputs: {}, rule: '', hysteresisUntil: 0, sheddingUntil, activeThrashUntil,
        hostContext: null,
      };
    // Persist the verdict's hysteresis memory for the NEXT sample() call -- the only
    // remaining mutable state this controller owns (composePressureVerdict itself is pure).
    sheddingUntil = verdict.sheddingUntil;
    activeThrashUntil = verdict.activeThrashUntil;
    const shedding = verdict.shedding;
    const pauseBatch = verdict.pauseBatch;

    if (shedding && !tokenOutstanding && sampledAt - lastTokenIssuedAt >= minimumProgressMs) {
      tokenOutstanding = true;
      lastTokenIssuedAt = sampledAt;
      batchTokenGeneration += 1;
    }
    if (!shedding) tokenOutstanding = false;
    state = {
      enabled,
      hostPressure: Math.round(verdict.hostPressure * 100) / 100,
      swapPressure: Math.round(swapPressure * 100) / 100,
      capacityConstrained: verdict.capacityConstrained,
      activeThrash: verdict.activeThrash,
      shedding,
      pauseBatch,
      allowBatchSlice: shedding && tokenOutstanding,
      batchTokenGeneration,
      minimumProgressMs,
      lastBatchProgressAt,
      memoTtlMultiplier: shedding ? 3 : 1,
      timeoutMultiplier: shedding ? 3 : 1,
      sampledAt,
      winningTerm: verdict.winningTerm,
      inputs: verdict.inputs,
      // host-context block (loadPerCore/ctx-switch/swap/rss stocks,
      // pageout/swapSlope/majorFault/kernelLevel/loopStallSignal) -- telemetry only, none of these drive the
      // verdict; next to `inputs`, never inside it, so the two surface as siblings.
      hostContext: verdict.hostContext || null,
      rule: verdict.rule,
      hysteresisUntil: verdict.hysteresisUntil,
      // read-only convenience mirror of inputs.involuntaryContextSwitchRate -- the
      // rollup's host sample reads this top-level field, not the nested one, per the
      // field name. Telemetry only -- it no longer feeds any threshold
      // check in the verdict's formula.
      ctxSwitchRate: Math.max(0, Number(verdict.inputs?.involuntaryContextSwitchRate) || 0),
      ...debtSnapshot(),
    };
    publishPressureVerdict({ shedding, pauseBatch, winningTerm: verdict.winningTerm, hostPressure: state.hostPressure, inputs: verdict.inputs, rule: verdict.rule, hysteresisUntil: verdict.hysteresisUntil });
    return { ...state };
  }

  function consumeBatchToken() {
    if (!tokenOutstanding) return false;
    tokenOutstanding = false;
    lastBatchProgressAt = now();
    state = { ...state, allowBatchSlice: false, lastBatchProgressAt };
    return true;
  }

  function recordProducerDebt(producer, value = {}) {
    const key = String(producer || '').trim();
    if (!key) return;
    const previous = producerDebt.get(key) || {};
    producerDebt.set(key, {
      count: Math.max(0, Number(value.count) || 0),
      oldestAt: Math.max(0, Number(value.oldestAt) || 0),
      lastProgressAt: Math.max(0, Number(previous.lastProgressAt) || 0),
    });
  }

  function recordProducerProgress(producer) {
    const key = String(producer || '').trim();
    if (!key) return;
    producerDebt.set(key, { count: 0, oldestAt: 0, lastProgressAt: now() });
  }

  function getStatus() { return { ...state, ...debtSnapshot() }; }

  return {
    sample,
    getStatus,
    consumeBatchToken,
    recordProducerDebt,
    recordProducerProgress,
  };
}

function canRunDbOwnerProducer(requestClass, pressure = {}) {
  return requestClass !== 'background'
    || pressure.shedding !== true
    || pressure.allowBatchSlice === true;
}

module.exports = { createLoadPressureController, canRunDbOwnerProducer };

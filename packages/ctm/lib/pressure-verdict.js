'use strict';

// ONE pressure authority. lib/load-pressure.js and the
// lifecycle footprint controller (lib/session-lifecycle.js derivePressure) stop reporting
// independently -- both feed this single composePressureVerdict(), which names the winning
// term. Consumers (perf-summary, lifecycle, ingest admission, guidance strings) read the
// verdict object, never a raw signal.
//
// composePressureVerdict is PURE: no I/O, deterministic given its inputs (including `now`
// and the caller-owned hysteresis memory `previous`). Thresholds (0.7 shed / 0.9 pause /
// 30s hysteresis), the 5s sampling cadence, the attribution shape (winningTerm, inputs,
// rule), and hysteresis logic are all unchanged.
//
// The formula was changed so only CTM-attributable terms
// drive a verdict. Before this change
// hostPressure = max(loadSignal, eluSignal, capacityConstrained?shed:0, activeThrash?pause:0),
// where loadSignal = clamp01(loadPerCore / 2) and ctx-switch >= 500/s both counted as
// thrash. On a shared workstation both terms are host-caused (os.loadavg() reports the
// whole host's run queue, and involuntary
// context switches are "a higher priority process becoming runnable", i.e. the host
// scheduler, not CTM work) and never clear, so the verdict could shed permanently at a low
// ELU with pageoutRate 0 and majorFaultRate 0, retiring and respawning read-pool
// workers every 30 s. The fix therefore removes load and ctx-switch as
// drivers: only CTM-attributable terms may drive shedding/pauseBatch. A second change replaces the
// run-queue term with a stall term: loopStallSignal = clamp01(loopDelayP99Ms /
// thresholds.loopStallPauseMs), the event-loop-delay p99 the pressure timer's own
// histogram measures per 5s window -- CTM's own loop being late is attributable; the
// host's run queue is not.
// Memory attribution: every memory flow input is HOST-scoped on macOS --
// vm_stat pageouts, the vm.swapusage delta, kern.memorystatus level -- and Darwin
// ru_majflt is pageins (xnu calcru: ru_majflt = pageins; compressor swap-ins are not
// counted), which rise when OTHER processes evict this process's file cache. So only the
// kernel's `critical` directive (addressed to every process) may drive a memory term;
// pageoutRate, swapSlope, majorFaultRate and kernelLevel 'warn' are telemetry in
// hostContext, as are loadPerCore and involuntaryContextSwitchRate.
//
// ONE new term,
// 'process-footprint'.
// The CTM main process can grow its own phys footprint
// while this function reported winningTerm:'none', shedding:false -- the earlier demotion
// of HOST swap/load to telemetry (correct: those are host-scoped) left CTM's OWN residency
// unbudgeted, so the one memory number this process both measures and can act on drove
// nothing. footprintSignal = clamp01(processFootprintMB / thresholds.processFootprintBudgetMB)
// (default 8192 MB = 8 GiB).
// It feeds the existing shed (0.7) / pause (0.9) / 30 s hysteresis thresholds UNCHANGED --
// >= 0.7 (>= 5735 MB) sheds, >= 0.9 (>= 7373 MB) pauses batch work, exactly as elu and
// loop-stall do. Host swap/load remain telemetry.
//
// diagnostics_channel publishing is a separate, explicitly impure concern kept in this file
// (a "small publisher") -- see publishPressureVerdict() below.

const diagnostics_channel = require('node:diagnostics_channel');

const PRESSURE_VERDICT_CHANNEL_NAME = 'ctm.pressure.verdict';
const pressureVerdictChannel = diagnostics_channel.channel(PRESSURE_VERDICT_CHANNEL_NAME);

const DEFAULT_THRESHOLDS = {
  shed: 0.7,
  pause: 0.9,
  hysteresisMs: 30000,
  swap: 0.85,
  rssHardBytes: 1.25 * 1024 * 1024 * 1024,
  // The stall term's scale reference.
  // loopStallSignal = clamp01(loopDelayP99Ms / loopStallPauseMs): shed at >= 0.7 (175 ms p99),
  // pause at >= 0.9 (225 ms p99). For scale, the perf tracker's PERF_CRITICAL_MS is 2000 ms
  // and the ctm-perf playbook treats any sync block over 50 ms as visible typing lag.
  loopStallPauseMs: 250,
  // The process-footprint term's scale
  // reference -- the CTM main process's own phys footprint budget, in MB. 8192 MB = 8 GiB.
  // With the
  // shared 0.7/0.9 bands this sheds at >= 5735 MB and pauses batch work at >= 7373 MB.
  processFootprintBudgetMB: 8192,
};

function clamp01(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

const RULE = 'pressure = max(elu, loopStall, footprint, capacityConstrained?shed:0, activeThrash?pause:0)';

// Attribution precedence when multiple inputs simultaneously exceed their threshold --
// order matches the winningTerm enum. Whichever named term appears earliest in this
// list AND is currently exceeded wins the report (the underlying hostPressure/shedding/
// pauseBatch formula does not depend on this ordering -- it is reporting-only).
// 'load', 'ctx-switch' and 'pageout', 'swap-slope', 'major-fault' are
// gone as terms; swap/rss attribute only behind kernel `critical`.
// 'process-footprint' is added after 'loop-stall' -- the process's
// own residency is a CTM-attributable term, so it precedes the memory-stock terms (which
// still attribute only behind kernel `critical`).
const TERM_ORDER = ['elu', 'loop-stall', 'process-footprint', 'kernel-critical', 'swap', 'rss'];

function composePressureVerdict(options = {}) {
  const load = options.load || {};
  const memory = options.memory || {};
  const footprint = options.footprint || {};
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) };
  const now = typeof options.now === 'function'
    ? options.now()
    : (options.now == null ? Date.now() : Number(options.now) || 0);
  // Caller-owned hysteresis memory (this function is pure -- it does not mutate anything;
  // the caller persists these two epoch-ms values across calls, e.g. lib/load-pressure.js's
  // closure state, and passes the previous call's output back in as `previous`).
  const previous = options.previous || {};
  const prevSheddingUntil = Math.max(0, Number(previous.sheddingUntil) || 0);
  const prevActiveThrashUntil = Math.max(0, Number(previous.activeThrashUntil) || 0);

  const loadPerCore = Number(load.loadPerCore) || 0;
  const elu = Number(load.elu) || 0;
  const swapUsedFrac = Number(memory.swapUsedFrac) || 0;
  const kernelLevel = String(memory.kernelLevel || '').toLowerCase();
  const pageoutRate = Number(memory.pageoutRate) || 0;
  const swapSlope = Number(memory.swapSlope) || 0;
  const majorFaultRate = Number(memory.majorFaultRate) || 0;
  const involuntaryContextSwitchRate = Number(memory.involuntaryContextSwitchRate) || 0;
  const primaryRssBytes = Math.max(0, Number(memory.primaryRssBytes) || 0);
  // event-loop delay p99 over the pressure timer's 5 s window, measured by
  // the histogram the pressure timer owns and resets every sample. loopStallSignal is the
  // CTM-side stall term that replaces the host run-queue term: shed at
  // loopStallSignal >= shed (175 ms p99), pause at >= pause (225 ms p99).
  // The max(0, ...|| 0) shape matches every other input's garbage tolerance.
  const loopDelayP99Ms = Math.max(0, Number(load.loopDelayP99Ms) || 0);
  const loopStallSignal = clamp01(loopDelayP99Ms / thresholds.loopStallPauseMs);
  // The CTM main process's own phys footprint (MB), sampled by
  // lib/server-memory-sampler.js and threaded through lib/load-pressure.js's sample() into
  // `memory`. null/absent/non-finite ("unknown") and any value <= 0 yield signal 0 -- the
  // echo below stays verbatim (null when unknown), so a reader can always tell "unmeasured"
  // from "measured and calm". This is the ONE memory number the process both measures and
  // can act on (see header): host swap/load stay telemetry.
  const rawProcessFootprintMB = memory.processFootprintMB;
  const processFootprintMB = rawProcessFootprintMB == null || !Number.isFinite(Number(rawProcessFootprintMB))
    ? null
    : Number(rawProcessFootprintMB);
  const footprintSignal = processFootprintMB == null
    ? 0
    : clamp01(processFootprintMB / thresholds.processFootprintBudgetMB);
  // A stock alone is not pressure (macOS never shrinks a swap file), and every
  // flow input is host-scoped (see header), so only the kernel's `critical` gates memory.
  const kernelCritical = kernelLevel === 'critical';

  const eluSignal = clamp01(elu);

  const swapExceeded = swapUsedFrac >= thresholds.swap;
  const rssExceeded = thresholds.rssHardBytes > 0 && primaryRssBytes >= thresholds.rssHardBytes;
  const capacityConstrained = kernelCritical && (swapExceeded || rssExceeded);

  const loopStallPauseExceeded = loopStallSignal >= thresholds.pause;
  const eluExceeded = eluSignal >= thresholds.pause;
  // The process's own residency is a pause-level thrash term, so a
  // footprint >= pause (>= 7373 MB at the default 8192 MB budget) pauses batch work exactly
  // as elu/loop-stall do -- the same instantaneousThrash / hysteresis machinery, unchanged.
  const footprintPauseExceeded = footprintSignal >= thresholds.pause;
  // No loadExceeded, no ctxSwitchExceeded -- loadPerCore (host-wide run
  // queue) and involuntaryContextSwitchRate (host scheduling) are telemetry-only now.
  const instantaneousThrash = kernelCritical || loopStallPauseExceeded || eluExceeded || footprintPauseExceeded;

  // Mirrors lib/load-pressure.js's sample() ORDER exactly (activeThrash resolved before
  // pressure/sheddingUntil, since activeThrash's pause-level contribution can itself push
  // pressure over the shed threshold even when nothing else does).
  const activeThrashUntil = instantaneousThrash ? now + thresholds.hysteresisMs : prevActiveThrashUntil;
  const activeThrash = instantaneousThrash || now < activeThrashUntil;
  // loopStallSignal replaces loadSignal in the max.
  const hostPressure = clamp01(Math.max(
    eluSignal,
    loopStallSignal,
    footprintSignal,
    capacityConstrained ? thresholds.shed : 0,
    activeThrash ? thresholds.pause : 0,
  ));
  const instantShedding = hostPressure >= thresholds.shed;
  const sheddingUntil = instantShedding ? now + thresholds.hysteresisMs : prevSheddingUntil;
  const shedding = instantShedding || now < sheddingUntil;
  const pauseBatch = activeThrash;

  // swap/rss attribute only when kernel `critical` let the stock drive the verdict.
  const exceeded = {
    elu: eluSignal >= thresholds.shed,
    'loop-stall': loopStallSignal >= thresholds.shed,
    // The process's own footprint over the shed band attributes here.
    'process-footprint': footprintSignal >= thresholds.shed,
    'kernel-critical': kernelCritical,
    swap: swapExceeded && kernelCritical,
    rss: rssExceeded && kernelCritical,
  };
  let winningTerm = TERM_ORDER.find(term => exceeded[term]) || 'none';
  if (winningTerm === 'none' && (shedding || pauseBatch)) winningTerm = 'hysteresis';

  const hysteresisUntil = Math.max(sheddingUntil, activeThrashUntil);

  return {
    hostPressure: Math.round(hostPressure * 10000) / 10000,
    shedding,
    pauseBatch,
    // Not part of the output shape verbatim, but load-pressure.js's state object has
    // always carried these two intermediate booleans (capacityConstrained feeds a >=30s
    // worker-retire gate in server.js) -- exposed here too now that sample() DELEGATES to
    // this function instead of keeping its own copy of the same math.
    capacityConstrained,
    activeThrash,
    winningTerm,
    inputs: {
      loadPerCore,
      elu,
      swapUsedFrac,
      kernelLevel: memory.kernelLevel || 'normal',
      pageoutRate,
      swapSlope,
      majorFaultRate,
      involuntaryContextSwitchRate,
      primaryRssBytes,
      // The loop-delay input, echoed verbatim -- the regression-guard test in
      // tests/pressure-verdict-attribution.test.js requires every formula-relevant input
      // to appear here. loadPerCore and involuntaryContextSwitchRate stay as telemetry.
      loopDelayP99Ms,
      // The process-footprint input, echoed verbatim (null when
      // unknown). Placed immediately after loopDelayP99Ms so the attribution test's
      // INPUT_KEYS ordering stays deterministic.
      processFootprintMB,
      footprint: {
        observed: footprint.observed ?? null,
        effective: footprint.effective ?? null,
        budgetInputMB: footprint.budgetInputMB ?? null,
      },
      sampledAt: now,
    },
    // Host terms and memory-flow signals are telemetry only; none drive the
    // verdict except kernelLevel === 'critical'.
    hostContext: {
      loadPerCore,
      involuntaryContextSwitchRate,
      swapUsedFrac,
      primaryRssBytes,
      pageoutRate,
      swapSlope,
      majorFaultRate,
      kernelLevel: memory.kernelLevel || 'normal',
      loopStallSignal: Math.round(loopStallSignal * 10000) / 10000,
      // The footprint term's own telemetry -- the raw input, the
      // budget it was scaled against, and the resulting signal (rounded to 4 dp).
      processFootprintMB,
      processFootprintBudgetMB: thresholds.processFootprintBudgetMB,
      footprintSignal: Math.round(footprintSignal * 10000) / 10000,
    },
    rule: RULE,
    hysteresisUntil: hysteresisUntil > now ? hysteresisUntil : 0,
    // Caller-persisted hysteresis memory for the NEXT call -- not part of the output
    // shape but required for this function to stay pure (no closed-over mutable state).
    sheddingUntil,
    activeThrashUntil,
  };
}

let _lastPublished = null;

function _publishKey(verdict) {
  return `${verdict.shedding}|${verdict.pauseBatch}|${verdict.winningTerm}`;
}

// Publishes on diagnostics_channel 'ctm.pressure.verdict' on every change of
// shedding/pauseBatch/winningTerm. Safe to call every sample tick -- it is a no-op
// unless one of those three fields actually changed since the last publish, and it never
// throws (diagnostics_channel.publish is synchronous and only invokes subscribers, which
// are the responsibility of whoever subscribed).
function publishPressureVerdict(verdict) {
  if (!verdict || typeof verdict !== 'object') return false;
  const key = _publishKey(verdict);
  if (key === _lastPublished) return false;
  _lastPublished = key;
  pressureVerdictChannel.publish(verdict);
  return true;
}

// Test/dev-only: reset the publisher's change-detection memory so a fresh process (or a
// test) doesn't inherit publish state from a previous verdict.
function _resetPublishMemoryForTest() {
  _lastPublished = null;
}

module.exports = {
  TERM_ORDER,
  composePressureVerdict,
  publishPressureVerdict,
  PRESSURE_VERDICT_CHANNEL_NAME,
  pressureVerdictChannel,
  _resetPublishMemoryForTest,
};

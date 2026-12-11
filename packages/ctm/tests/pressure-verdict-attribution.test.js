'use strict';

// Every {shedding:true} or {pauseBatch:true} verdict must carry a winningTerm != 'none' and the specific input that
// exceeds its own threshold -- a verdict without an attributable cause is a lint failure.
// This also covers the hysteresis contract: winningTerm stays 'hysteresis' for up to
// hysteresisMs after the instantaneous cause clears, then 'none'.
//
// Only CTM-attributable terms may drive shedding/pauseBatch. Host
// loadPerCore and involuntaryContextSwitchRate are telemetry (inputs/hostContext) and can
// no longer produce winningTerm='load' or 'ctx-switch'; the overnight-wedge case pins that the
// exact overnight-wedge input set (host noise + static swap/RSS stocks, zero flow, tiny
// loop delay) yields a fully quiet verdict.
//
// A SECOND CTM-attributable term, 'process-footprint' (the main process's own phys footprint / 8192 MB), joins elu and
// loop-stall. Host swap/load stay telemetry (the swap-stock rule is preserved, see the
// modest-footprint case).

const test = require('node:test');
const assert = require('node:assert/strict');
const { composePressureVerdict, TERM_ORDER } = require('../lib/pressure-verdict');
const { createLoadPressureController } = require('../lib/load-pressure');

const THRESHOLDS = { shed: 0.7, pause: 0.9, hysteresisMs: 30000, swap: 0.85 };

// 'processFootprintMB' rides immediately
// after 'loopDelayP99Ms' in verdict.inputs.
const INPUT_KEYS = ['loadPerCore', 'elu', 'swapUsedFrac', 'kernelLevel', 'pageoutRate', 'swapSlope',
  'majorFaultRate', 'involuntaryContextSwitchRate', 'primaryRssBytes', 'loopDelayP99Ms', 'processFootprintMB',
  'footprint', 'sampledAt'];

function inputExceedsOwnThreshold(verdict) {
  const t = verdict.winningTerm;
  const inputs = verdict.inputs;
  const hostContext = verdict.hostContext || {};
  switch (t) {
    case 'elu': return inputs.elu >= THRESHOLDS.shed;
    case 'loop-stall': return (inputs.loopDelayP99Ms / 250) >= THRESHOLDS.shed;
    case 'process-footprint': return inputs.processFootprintMB >= THRESHOLDS.shed * (hostContext.processFootprintBudgetMB || 8192);
    case 'swap': return inputs.swapUsedFrac >= THRESHOLDS.swap && hostContext.kernelLevel === 'critical';
    case 'rss': return inputs.primaryRssBytes >= (1.25 * 1024 * 1024 * 1024) && hostContext.kernelLevel === 'critical';
    case 'kernel-critical': return String(inputs.kernelLevel).toLowerCase() === 'critical';
    case 'hysteresis': return true; // no instantaneous input required -- carried by hysteresisUntil
    default: return false;
  }
}

test('composePressureVerdict: pure and deterministic given the same inputs+now', () => {
  const opts = {
    load: { loadPerCore: 1.6, elu: 0.1 },
    memory: { swapUsedFrac: 0, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: { observed: 0.1, effective: 'normal', budgetInputMB: 100 },
    thresholds: THRESHOLDS,
    now: 1000,
  };
  const a = composePressureVerdict(opts);
  const b = composePressureVerdict(opts);
  assert.deepEqual(a, b, 'no I/O, no hidden mutable state -- same inputs must produce the same verdict');
});

// A host under static load and stock pressure -- a run queue well over core count, a high
// involuntary context-switch rate, high swap and RSS stock -- but with ZERO memory FLOW,
// a low ELU and a small loop delay must yield a fully quiet verdict. Relying on the static
// levels alone used to produce shedding:true pauseBatch:true capacityConstrained:true
// winningTerm:'load' permanently.
test('host noise + static stocks with zero flow and a quiet loop never shed (winningTerm none, hostContext carries the host terms)', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 6, elu: 0.05, loopDelayP99Ms: 10 },
    memory: { swapUsedFrac: 0.9, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 5000, primaryRssBytes: 3 * 1024 ** 3 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.shedding, false);
  assert.equal(verdict.pauseBatch, false);
  assert.equal(verdict.capacityConstrained, false);
  assert.equal(verdict.winningTerm, 'none');
  // The host terms stay visible as telemetry even though they drive nothing.
  assert.equal(verdict.hostContext.loadPerCore, 6);
  assert.equal(verdict.hostContext.involuntaryContextSwitchRate, 5000);
  assert.equal(verdict.hostContext.memoryFlowObserved, undefined, 'the flow gate is gone');
  assert.equal(verdict.hostContext.loopStallSignal, 0.04, 'clamp01(10 / 250), rounded to 4 decimals');
  assert.equal(verdict.hostPressure, 0.05, 'max(elu 0.05, loopStall 0.04) -- no host term contributed');
});

test('elu alone above the pause band sheds and pauses, attributed to elu', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 6, elu: 0.95, loopDelayP99Ms: 0 },
    memory: { swapUsedFrac: 0, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 5000, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.shedding, true);
  assert.equal(verdict.pauseBatch, true);
  assert.equal(verdict.winningTerm, 'elu');
  assert.ok(inputExceedsOwnThreshold(verdict), 'winningTerm input must actually exceed its own threshold');
});

test('loopDelayP99Ms 240 alone pauses and sheds, attributed to loop-stall', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 0, elu: 0, loopDelayP99Ms: 240 },
    memory: { swapUsedFrac: 0, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.pauseBatch, true, 'clamp01(240/250)=0.96 >= pause 0.9 -- a CTM-side stall is thrash');
  assert.equal(verdict.shedding, true);
  assert.equal(verdict.winningTerm, 'loop-stall');
  assert.ok(inputExceedsOwnThreshold(verdict));
});

test('loopDelayP99Ms 180 alone sheds without pausing, attributed to loop-stall', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 0, elu: 0, loopDelayP99Ms: 180 },
    memory: { swapUsedFrac: 0, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.shedding, true, 'clamp01(180/250)=0.72 >= shed 0.7');
  assert.equal(verdict.pauseBatch, false, '0.72 < pause 0.9 -- shed-level stall does not stop progress outright');
  assert.equal(verdict.winningTerm, 'loop-stall');
  assert.ok(inputExceedsOwnThreshold(verdict));
});

// OLD: swap 0.9 with an active swap slope shed, attributed to
// swap. Every flow input is host-scoped, so only kernel `critical` gates the swap stock.
test('swap 0.9 with an active swap slope and kernel normal is NOT constrained and does not shed', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 0, elu: 0, loopDelayP99Ms: 0 },
    memory: { swapUsedFrac: 0.9, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 20 * 1024 * 1024, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.capacityConstrained, false);
  assert.equal(verdict.shedding, false);
  assert.equal(verdict.winningTerm, 'none');
  assert.equal(verdict.hostContext.swapSlope, 20 * 1024 * 1024, 'the flow stays visible as telemetry');
});

test('swap 0.9 with every flow input 0 is not capacity-constrained and does not shed', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 0, elu: 0, loopDelayP99Ms: 0 },
    memory: { swapUsedFrac: 0.9, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.capacityConstrained, false, 'a full-but-static swap stock is a scar, not pressure');
  assert.equal(verdict.shedding, false);
  assert.equal(verdict.winningTerm, 'none');
});

test('every pauseBatch:true verdict carries a winningTerm != none and the exceeding input (kernel-critical)', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 0, elu: 0 },
    memory: { swapUsedFrac: 0, kernelLevel: 'critical', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.pauseBatch, true);
  assert.notEqual(verdict.winningTerm, 'none');
  assert.equal(verdict.winningTerm, 'kernel-critical');
  assert.ok(inputExceedsOwnThreshold(verdict));
});

// Only kernel `critical` lets the swap stock drive a verdict;
// kernel critical is itself a thrash term, so it pauses and wins attribution.
test('a swap breach under kernel critical sheds, pauses and is attributed to kernel-critical; the same stock under kernel normal stays quiet', () => {
  const crit = composePressureVerdict({
    load: { loadPerCore: 0, elu: 0 },
    memory: { swapUsedFrac: 0.9, kernelLevel: 'critical', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(crit.shedding, true);
  assert.equal(crit.capacityConstrained, true);
  assert.equal(crit.winningTerm, 'kernel-critical', 'kernel-critical precedes swap in TERM_ORDER');
  assert.equal(crit.pauseBatch, true);

  const normal = composePressureVerdict({
    load: { loadPerCore: 0, elu: 0 },
    memory: { swapUsedFrac: 0.9, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(normal.shedding, false, 'a stock is not pressure');
  assert.equal(normal.pauseBatch, false);
  assert.equal(normal.capacityConstrained, false);
  assert.equal(normal.winningTerm, 'none');
});

test('hysteresis: winningTerm stays "hysteresis" for <=30s after the instantaneous cause clears, then "none"', () => {
  let now = 0;
  const base = {
    load: { loadPerCore: 0, elu: 0 },
    memory: { swapUsedFrac: 0, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
  };
  // instant thrash (kernel critical) at t=0
  let verdict = composePressureVerdict({ ...base, memory: { ...base.memory, kernelLevel: 'critical' }, now, previous: {} });
  assert.equal(verdict.winningTerm, 'kernel-critical');
  assert.equal(verdict.pauseBatch, true);

  // cause cleared at t=10000 (within hysteresisMs=30000) -- still attributed, now to hysteresis
  now = 10000;
  verdict = composePressureVerdict({ ...base, now, previous: { sheddingUntil: verdict.sheddingUntil, activeThrashUntil: verdict.activeThrashUntil } });
  assert.equal(verdict.pauseBatch, true, 'hysteresis keeps pauseBatch true for <=30s');
  assert.equal(verdict.winningTerm, 'hysteresis');
  assert.ok(inputExceedsOwnThreshold(verdict));

  // past hysteresisMs since the instantaneous cause -- pauseBatch's own window clears, but
  // shedding stays latched: every tick pauseBatch was true (t=10000) it re-contributed 0.9 to
  // hostPressure, which re-armed sheddingUntil to (that tick + hysteresisMs) -- this cascading
  // re-arm is the PRE-EXISTING lib/load-pressure.js formula (verified bit-for-bit against
  // createLoadPressureController above), unchanged by this WP.
  now = 30001;
  verdict = composePressureVerdict({ ...base, now, previous: { sheddingUntil: verdict.sheddingUntil, activeThrashUntil: verdict.activeThrashUntil } });
  assert.equal(verdict.pauseBatch, false, 'activeThrash\'s own hysteresis window (from t=0) has expired');
  assert.equal(verdict.shedding, true, 'shedding was re-armed at t=10000 while pauseBatch was still hysteresis-true');
  assert.equal(verdict.winningTerm, 'hysteresis');

  // past the re-armed shedding window too -- now fully cleared
  now = 60001;
  verdict = composePressureVerdict({ ...base, now, previous: { sheddingUntil: verdict.sheddingUntil, activeThrashUntil: verdict.activeThrashUntil } });
  assert.equal(verdict.pauseBatch, false);
  assert.equal(verdict.shedding, false);
  assert.equal(verdict.winningTerm, 'none');
});

test('a new sampler input that can flip shedding without appearing in inputs fails this property test (regression guard)', () => {
  // Every field the formula can threshold on must appear verbatim under verdict.inputs so a
  // reviewer can always answer "what fired". This walks every non-hysteresis winningTerm and
  // asserts inputs carries the exact field composePressureVerdict claims to have used.
  const cases = [
    // Memory terms attribute only behind kernel `critical`, which itself wins.
    { field: 'elu', memory: {}, load: { loadPerCore: 0, elu: 0.9 } },
    { field: 'loop-stall', memory: {}, load: { loadPerCore: 0, elu: 0, loopDelayP99Ms: 200 } },
    // The process-footprint term -- 6000 MB / 8192 MB = 0.732 >= shed 0.7.
    { field: 'process-footprint', memory: { processFootprintMB: 6000 }, load: {} },
    { field: 'kernel-critical', memory: { kernelLevel: 'critical' }, load: {} },
    { field: 'kernel-critical', memory: { kernelLevel: 'critical', swapUsedFrac: 0.9 }, load: {} },
  ];
  for (const c of cases) {
    const verdict = composePressureVerdict({ load: c.load, memory: c.memory, footprint: {}, thresholds: THRESHOLDS, now: 5000 });
    assert.equal(verdict.winningTerm, c.field, `case ${c.field}`);
    assert.deepEqual(Object.keys(verdict.inputs), INPUT_KEYS);
    assert.ok(Object.hasOwn(verdict.inputs, 'loadPerCore') && Object.hasOwn(verdict.inputs, 'swapUsedFrac')
      && Object.hasOwn(verdict.inputs, 'kernelLevel') && Object.hasOwn(verdict.inputs, 'pageoutRate')
      && Object.hasOwn(verdict.inputs, 'swapSlope') && Object.hasOwn(verdict.inputs, 'majorFaultRate')
      && Object.hasOwn(verdict.inputs, 'involuntaryContextSwitchRate') && Object.hasOwn(verdict.inputs, 'primaryRssBytes')
      && Object.hasOwn(verdict.inputs, 'elu') && Object.hasOwn(verdict.inputs, 'loopDelayP99Ms')
      && Object.hasOwn(verdict.inputs, 'processFootprintMB'), `${c.field}: every thresholded input field must appear on verdict.inputs`);
  }
});

const CALM_MEMORY = { swapUsedFrac: 0, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 };

test('regression guard: flipping any flow/stock input calm -> extreme with kernel != critical changes nothing', () => {
  const calm = composePressureVerdict({ load: { elu: 0.01, loopDelayP99Ms: 10 }, memory: CALM_MEMORY, now: 1000 });
  const extremes = [
    { pageoutRate: 1e6 }, { swapSlope: 1e12 }, { majorFaultRate: 1e6 }, { kernelLevel: 'warn' },
    { swapUsedFrac: 1 }, { primaryRssBytes: 1e12 },
    { pageoutRate: 1e6, swapSlope: 1e12, majorFaultRate: 1e6, kernelLevel: 'warn', swapUsedFrac: 1, primaryRssBytes: 1e12 },
  ];
  for (const extreme of extremes) {
    const v = composePressureVerdict({ load: { elu: 0.01, loopDelayP99Ms: 10 }, memory: { ...CALM_MEMORY, ...extreme }, now: 1000 });
    assert.equal(v.shedding, calm.shedding, JSON.stringify(extreme));
    assert.equal(v.pauseBatch, calm.pauseBatch, JSON.stringify(extreme));
    assert.equal(v.winningTerm, calm.winningTerm, JSON.stringify(extreme));
    assert.equal(v.capacityConstrained, false, JSON.stringify(extreme));
  }
});

test('randomized: 1,000 seeded vectors with kernel != critical never yield swap/rss/kernel-critical', () => {
  let seed = 0x2f6e2b1;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const kernels = ['normal', 'warn', '', 'NORMAL', 'urgent'];
  for (let i = 0; i < 1000; i += 1) {
    const v = composePressureVerdict({
      load: { loadPerCore: rand() * 8, elu: rand() * 0.6, loopDelayP99Ms: rand() * 150 },
      memory: {
        swapUsedFrac: rand(), kernelLevel: kernels[Math.floor(rand() * kernels.length)],
        pageoutRate: rand() * 1e5, swapSlope: (rand() - 0.5) * 1e9, majorFaultRate: rand() * 1e3,
        involuntaryContextSwitchRate: rand() * 1e4, primaryRssBytes: rand() * 4 * 1024 ** 3,
      },
      now: 1000 + i,
    });
    assert.ok(!['swap', 'rss', 'kernel-critical'].includes(v.winningTerm), `vector ${i}: ${v.winningTerm}`);
    assert.equal(v.capacityConstrained, false, `vector ${i}`);
    assert.equal(v.shedding, false, `vector ${i}`);
    assert.equal(v.pauseBatch, false, `vector ${i}`);
  }
});

test('idle host (high static swap, kernel warn, rare major faults, no flow) never sheds', () => {
  const v = composePressureVerdict({
    load: { elu: 0.01, loopDelayP99Ms: 23 },
    memory: { swapUsedFrac: 0.96, kernelLevel: 'warn', majorFaultRate: 0.0167, pageoutRate: 0, swapSlope: -1e5 },
    now: 1000,
  });
  assert.equal(v.shedding, false);
  assert.equal(v.pauseBatch, false);
  assert.equal(v.capacityConstrained, false);
  assert.equal(v.winningTerm, 'none');
  assert.equal(v.hostContext.kernelLevel, 'warn');
  assert.equal(v.hostContext.majorFaultRate, 0.0167);
  assert.equal(v.hostContext.memoryFlowObserved, undefined);
});

test('extreme pageout/swap-slope/major-fault under kernel normal still never sheds', () => {
  const v = composePressureVerdict({
    load: { elu: 0.01, loopDelayP99Ms: 23 },
    memory: { swapUsedFrac: 0.96, kernelLevel: 'normal', majorFaultRate: 500, pageoutRate: 5000, swapSlope: 64 * 1024 * 1024 },
    now: 1000,
  });
  assert.equal(v.shedding, false);
  assert.equal(v.pauseBatch, false);
  assert.equal(v.winningTerm, 'none');
});

test('kernel critical is the only memory driver', () => {
  const full = composePressureVerdict({ load: {}, memory: { swapUsedFrac: 0.9, kernelLevel: 'critical' }, now: 1000 });
  assert.equal(full.capacityConstrained, true);
  assert.equal(full.pauseBatch, true);
  assert.equal(full.shedding, true);
  assert.equal(full.winningTerm, 'kernel-critical');
  const low = composePressureVerdict({ load: {}, memory: { swapUsedFrac: 0.5, kernelLevel: 'critical', primaryRssBytes: 0 }, now: 1000 });
  assert.equal(low.capacityConstrained, false);
  assert.equal(low.pauseBatch, true);
  assert.equal(low.winningTerm, 'kernel-critical');
});

test('TERM_ORDER and inputs keys are pinned', () => {
  assert.deepEqual(TERM_ORDER, ['elu', 'loop-stall', 'process-footprint', 'kernel-critical', 'swap', 'rss']);
  const v = composePressureVerdict({ load: {}, memory: {}, now: 1000 });
  assert.deepEqual(Object.keys(v.inputs), INPUT_KEYS);
});

// ---------------------------------------------------------------------------
// The process-footprint term. The CTM main process's own phys footprint (MB) is the ONE memory
// number the process both measures and can act on; it feeds the EXISTING 0.7/0.9/30 s bands
// with the hysteresis machinery unchanged. Host swap/load stay telemetry.
// ---------------------------------------------------------------------------

test('footprint unknown (null/absent/0/garbage) is signal 0 -- verdict identical to today', () => {
  const base = {
    load: { loadPerCore: 0.5, elu: 0.1, loopDelayP99Ms: 20 },
    memory: { swapUsedFrac: 0.9, kernelLevel: 'normal', pageoutRate: 100, swapSlope: 1e6, majorFaultRate: 2, involuntaryContextSwitchRate: 500, primaryRssBytes: 1e9 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  };
  const absent = composePressureVerdict(base);
  // Same verdict with the field explicitly present but unknown/zero/garbage.
  for (const value of [null, 0, undefined, -1, NaN, 'abc']) {
    const v = composePressureVerdict({ ...base, memory: { ...base.memory, processFootprintMB: value } });
    assert.equal(v.shedding, absent.shedding, `footprint ${String(value)}`);
    assert.equal(v.pauseBatch, absent.pauseBatch, `footprint ${String(value)}`);
    assert.equal(v.winningTerm, absent.winningTerm, `footprint ${String(value)}`);
    assert.equal(v.hostPressure, absent.hostPressure, `footprint ${String(value)}`);
    assert.equal(v.hostContext.footprintSignal, 0, `footprint ${String(value)} -> signal 0`);
  }
  // The echo is verbatim: a finite value is echoed, everything else reads null ("unmeasured").
  assert.equal(composePressureVerdict(base).inputs.processFootprintMB, null, 'absent -> null');
  assert.equal(composePressureVerdict({ ...base, memory: { ...base.memory, processFootprintMB: 0 } }).inputs.processFootprintMB, 0, 'a measured 0 echoes as 0');
  assert.equal(composePressureVerdict({ ...base, memory: { ...base.memory, processFootprintMB: 2048 } }).inputs.processFootprintMB, 2048);
  assert.equal(composePressureVerdict(base).hostContext.processFootprintBudgetMB, 8192, 'the default budget is echoed');
});

test('5800 MB alone sheds (no pause) with the default 8192 MB budget, attributed to process-footprint', () => {
  const verdict = composePressureVerdict({
    load: {}, memory: { processFootprintMB: 5800 }, thresholds: THRESHOLDS, now: 1000,
  });
  assert.equal(verdict.shedding, true, '5800 / 8192 = 0.708 >= shed 0.7');
  assert.equal(verdict.pauseBatch, false, '0.708 < pause 0.9');
  assert.equal(verdict.winningTerm, 'process-footprint');
  assert.equal(verdict.hostContext.footprintSignal, 0.708, 'rounded to 4 dp');
  assert.equal(verdict.hostPressure, 0.708, 'the footprint term is the max');
  assert.ok(inputExceedsOwnThreshold(verdict), 'winningTerm input must actually exceed its own threshold');
});

test('7400 MB alone sheds AND pauses batch work, attributed to process-footprint', () => {
  const verdict = composePressureVerdict({
    load: {}, memory: { processFootprintMB: 7400 }, thresholds: THRESHOLDS, now: 1000,
  });
  assert.equal(verdict.shedding, true);
  assert.equal(verdict.pauseBatch, true, '7400 / 8192 = 0.903 >= pause 0.9 (>= 7373 MB)');
  assert.equal(verdict.winningTerm, 'process-footprint');
  assert.equal(verdict.hostContext.footprintSignal, 0.9033);
  assert.ok(inputExceedsOwnThreshold(verdict));
});

test('swap-stock rule preserved -- a modest footprint with a full swap stock under kernel normal does not shed', () => {
  const verdict = composePressureVerdict({
    load: {}, memory: { processFootprintMB: 2048, swapUsedFrac: 0.95, kernelLevel: 'normal' },
    thresholds: THRESHOLDS, now: 1000,
  });
  assert.equal(verdict.shedding, false, '2048 / 8192 = 0.25 < 0.7 and the swap stock is inert without kernel critical');
  assert.equal(verdict.pauseBatch, false);
  assert.equal(verdict.capacityConstrained, false);
  assert.equal(verdict.winningTerm, 'none');
});

test('a custom processFootprintBudgetMB 4096 with 3000 MB sheds', () => {
  const verdict = composePressureVerdict({
    load: {}, memory: { processFootprintMB: 3000 },
    thresholds: { ...THRESHOLDS, processFootprintBudgetMB: 4096 }, now: 1000,
  });
  assert.equal(verdict.hostContext.footprintSignal, 0.7324, '3000 / 4096');
  assert.equal(verdict.shedding, true);
  assert.equal(verdict.winningTerm, 'process-footprint');
  assert.equal(verdict.hostContext.processFootprintBudgetMB, 4096, 'the custom budget is echoed');
});

test('hysteresis -- a footprint pause latches shedding for <=30s, then clears', () => {
  const base = {
    load: {}, thresholds: THRESHOLDS,
  };
  // t=0: 7400 MB is pause-level thrash.
  let verdict = composePressureVerdict({ ...base, memory: { processFootprintMB: 7400 }, now: 0, previous: {} });
  assert.equal(verdict.winningTerm, 'process-footprint');
  assert.equal(verdict.pauseBatch, true);
  assert.equal(verdict.sheddingUntil, 30000);

  // t=10s: the footprint drops to 1000 MB (0.122, well under shed) but the pause window is
  // still open, so the verdict stays latched -- and, exactly as the pre-existing kernel-critical
  // hysteresis test above documents, that latched 0.9 contribution RE-ARMS sheddingUntil.
  verdict = composePressureVerdict({ ...base, memory: { processFootprintMB: 1000 }, now: 10000, previous: { sheddingUntil: verdict.sheddingUntil, activeThrashUntil: verdict.activeThrashUntil } });
  assert.equal(verdict.shedding, true, 'shedding stays true through the 30 s hysteresis');
  assert.equal(verdict.pauseBatch, true);
  assert.equal(verdict.winningTerm, 'hysteresis');
  assert.ok(inputExceedsOwnThreshold(verdict));
  assert.equal(verdict.sheddingUntil, 40000, 're-armed at t=10s (pre-existing formula, unchanged)');

  // t=31s: the ORIGINAL pause window (armed at t=0) has expired -- pauseBatch clears -- but the
  // re-armed shedding window holds until t=40s (the same cascade the kernel-critical case pins).
  verdict = composePressureVerdict({ ...base, memory: { processFootprintMB: 1000 }, now: 31000, previous: { sheddingUntil: verdict.sheddingUntil, activeThrashUntil: verdict.activeThrashUntil } });
  assert.equal(verdict.pauseBatch, false, 'activeThrash window from t=0 has expired');
  assert.equal(verdict.shedding, true, 'shedding was re-armed at t=10s (pre-existing cascade)');
  assert.equal(verdict.winningTerm, 'hysteresis');

  // t=41s: the re-armed shedding window has expired too -- fully clear.
  verdict = composePressureVerdict({ ...base, memory: { processFootprintMB: 1000 }, now: 41000, previous: { sheddingUntil: verdict.sheddingUntil, activeThrashUntil: verdict.activeThrashUntil } });
  assert.equal(verdict.pauseBatch, false);
  assert.equal(verdict.shedding, false, 'both windows closed after the re-armed sheddingUntil (t=40s)');
  assert.equal(verdict.winningTerm, 'none');

  // A footprint that never leaves the shed-free band latches nothing at all (20-min calm soak shape).
  const calm = composePressureVerdict({ ...base, memory: { processFootprintMB: 4000 }, now: 0, previous: {} });
  assert.equal(calm.shedding, false, '4000 / 8192 = 0.488 < 0.7');
  assert.equal(calm.winningTerm, 'none');
});

test('a calm system reports winningTerm "none" and neither sheds nor pauses', () => {
  const verdict = composePressureVerdict({
    load: { loadPerCore: 0.1, elu: 0.05 },
    memory: { swapUsedFrac: 0.1, kernelLevel: 'normal', pageoutRate: 0, swapSlope: 0, majorFaultRate: 0, involuntaryContextSwitchRate: 0, primaryRssBytes: 0 },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  });
  assert.equal(verdict.shedding, false);
  assert.equal(verdict.pauseBatch, false);
  assert.equal(verdict.winningTerm, 'none');
});

test('lib/load-pressure.js sample() is the ONE authority: its returned state carries winningTerm/inputs/rule/hysteresisUntil from the same composePressureVerdict formula, and thresholds/cadence are unchanged', () => {
  let now = 0;
  const controller = createLoadPressureController({ now: () => now, hysteresisMs: 30000 });
  // The same shed-level breach is driven through loopDelayP99Ms now --
  // clamp01(200/250)=0.8 -- exercising the SAME thresholds via the CTM-attributable term
  // that replaced loadPerCore (which no longer drives anything).
  let state = controller.sample({ loadPerCore: 1.6, elu: 0.2, loopDelayP99Ms: 200 });
  assert.equal(state.hostPressure, 0.8, 'loop-stall drives the same 0.8 band load used to');
  assert.equal(state.shedding, true);
  assert.notEqual(state.winningTerm, 'none');
  assert.equal(state.winningTerm, 'loop-stall');
  assert.ok(state.inputs && typeof state.inputs === 'object');
  assert.equal(state.rule, 'pressure = max(elu, loopStall, footprint, capacityConstrained?shed:0, activeThrash?pause:0)');

  now += 10000;
  state = controller.sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 10 });
  assert.equal(state.shedding, true, 'hysteresis keeps shedding active during a short dip');
  assert.equal(state.winningTerm, 'hysteresis');

  now += 30001;
  state = controller.sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 10 });
  assert.equal(state.shedding, false);
  assert.equal(state.winningTerm, 'none');
});

// An earlier test pinned these inputs to the base-commit behaviour
// {shedding:true, capacityConstrained:true, winningTerm:'load'} while loopDelayP99Ms and
// hostContext were report-only. The formula was rewritten on
// purpose: this same input set is now the overnight-wedge guard, and the assertions below pin the
// NEW truth -- host terms and static stocks drive nothing; the reported surface
// (inputs.loopDelayP99Ms + hostContext) still carries everything a reader needs to see why.
test('loopDelayP99Ms drives the loop-stall term; hostContext reports the host terms that no longer drive anything', () => {
  const options = {
    load: { loadPerCore: 6, elu: 0.05, loopDelayP99Ms: 10 },
    memory: {
      swapUsedFrac: 0.9,
      kernelLevel: 'normal',
      pageoutRate: 0,
      swapSlope: 0,
      majorFaultRate: 0,
      involuntaryContextSwitchRate: 5000,
      primaryRssBytes: 3 * 1024 ** 3,
    },
    footprint: {},
    thresholds: THRESHOLDS,
    now: 1000,
  };
  const quiet = composePressureVerdict(options);
  assert.equal(quiet.inputs.loopDelayP99Ms, 10);
  assert.equal(quiet.hostContext.loadPerCore, 6);
  assert.equal(quiet.hostContext.involuntaryContextSwitchRate, 5000);
  assert.equal(quiet.hostContext.swapUsedFrac, 0.9);
  assert.equal(quiet.hostContext.primaryRssBytes, 3 * 1024 ** 3);
  assert.equal(quiet.hostContext.memoryFlowObserved, undefined, 'the flow gate is gone');
  assert.equal(quiet.hostContext.loopStallSignal, 0.04, 'clamp01(10 / 250), rounded to 4 decimals');
  assert.equal(quiet.shedding, false, 'host load + ctx-switch + static stocks no longer shed');
  assert.equal(quiet.capacityConstrained, false);

  // Same shape with the loop actually stalling: the stall term now DRIVES the verdict
  // (it was report-only before; the formula change wired it in), attributed to 'loop-stall'.
  const stalled = composePressureVerdict({
    ...options,
    load: { loadPerCore: 6, elu: 0.05, loopDelayP99Ms: 240 },
  });
  assert.equal(stalled.hostContext.loopStallSignal, 0.96, 'clamp01(240 / 250)');
  assert.equal(stalled.shedding, true, 'a CTM-side stall still sheds');
  assert.equal(stalled.pauseBatch, true);
  assert.equal(stalled.capacityConstrained, false, 'still no flow -- stocks stay inert');
  assert.equal(stalled.winningTerm, 'loop-stall');
});

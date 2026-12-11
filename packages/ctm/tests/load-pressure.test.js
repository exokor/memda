'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLoadPressureController, canRunDbOwnerProducer } = require('../lib/load-pressure');

// Rewritten.
// OLD name/assertions: "pressure uses the worse of
// normalized load and ELU and applies shedding bands" -- sample({loadPerCore: 1.6, elu: 0.2})
// asserted hostPressure 0.8 from clamp01(1.6/2). It removed host load as a driver (it is
// the whole host's run queue, not CTM's own cost),
// and replaced it with the CTM-attributable loop-stall term: loopDelayP99Ms/250. The
// SAME thresholds/bands are exercised through loopDelayP99Ms (200 ms -> 0.8, exactly the
// loadSignal 1.6 used to produce) and ELU; loadPerCore is still sampled and reported as
// telemetry (hostContext) but can no longer move the bands.
test('pressure uses the worse of loop-stall and ELU and applies shedding bands (host loadPerCore is telemetry only)', () => {
  let now = 0;
  const controller = createLoadPressureController({ now: () => now, hysteresisMs: 30000 });
  let state = controller.sample({ loadPerCore: 1.6, elu: 0.2, loopDelayP99Ms: 200 });
  assert.equal(state.hostPressure, 0.8, 'clamp01(200/250) -- the same 0.8 the load term used to produce');
  assert.equal(state.shedding, true);
  assert.equal(state.pauseBatch, false);
  assert.equal(state.memoTtlMultiplier, 3);
  assert.equal(state.hostContext.loadPerCore, 1.6, 'the host term is still reported verbatim');
  assert.equal(state.winningTerm, 'loop-stall');

  // Host noise alone (the OLD driver at these very numbers) no longer moves the bands.
  state = controller.sample({ loadPerCore: 1.6, elu: 0.2, loopDelayP99Ms: 0 });
  assert.equal(state.hostPressure, 0.2, 'loadPerCore contributes nothing');
  assert.equal(state.shedding, true, 'hysteresis from the previous sample, not the host term');
  state = controller.sample({ loadPerCore: 1.6, elu: 0.2, loopDelayP99Ms: 0 });
  assert.equal(state.hostPressure, 0.2);

  state = controller.sample({ loadPerCore: 0.2, elu: 0.95, loopDelayP99Ms: 0 });
  assert.equal(state.hostPressure, 0.95);
  assert.equal(state.pauseBatch, true);

  now += 10000;
  state = controller.sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 10 });
  assert.equal(state.shedding, true, 'hysteresis keeps shedding active during a short dip');
  now += 30001;
  state = controller.sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 10 });
  assert.equal(state.shedding, false);
});

// Rewritten. OLD assertions drove the overrides
// through loadPerCore (1.2 -> shedding, 1.7 -> pauseBatch); removed host load as a
// driver, so the SAME shed/pause override thresholds are exercised through loopDelayP99Ms
// (the stall term: 125 ms -> 0.5, 200 ms -> 0.8) instead. The kill switch is unchanged.
test('kill switch disables pressure and threshold overrides are honored (via loop-stall)', () => {
  const disabled = createLoadPressureController({ enabled: false });
  assert.equal(disabled.sample({ loadPerCore: 99, elu: 1, loopDelayP99Ms: 400 }).hostPressure, 0);
  const custom = createLoadPressureController({ shedThreshold: 0.5, pauseThreshold: 0.8, hysteresisMs: 0 });
  assert.equal(custom.sample({ loopDelayP99Ms: 125, elu: 0 }).shedding, true, 'clamp01(125/250)=0.5 >= custom shed 0.5');
  assert.equal(custom.sample({ loopDelayP99Ms: 200, elu: 0 }).pauseBatch, true, 'clamp01(200/250)=0.8 >= custom pause 0.8');
  // The host term that used to trip these same custom thresholds is inert now.
  assert.equal(custom.sample({ loadPerCore: 1.7, elu: 0, loopDelayP99Ms: 0 }).pauseBatch, false, 'loadPerCore drives nothing');
});

test('shedding gates only background DB-owner producers', () => {
  const shedding = { shedding: true };
  assert.equal(canRunDbOwnerProducer('background', shedding), false);
  assert.equal(canRunDbOwnerProducer('background', { shedding: true, allowBatchSlice: true }), true);
  assert.equal(canRunDbOwnerProducer('batch', shedding), true);
  assert.equal(canRunDbOwnerProducer('service', shedding), true);
  assert.equal(canRunDbOwnerProducer('interactive', shedding), true);
  assert.equal(canRunDbOwnerProducer('background', { shedding: false }), true);
});

// Rewritten. Only kernel `critical` lets a swap stock drive the verdict
// (every flow input is host-scoped); critical is itself a thrash term, so it also pauses.
test('fixed high swap occupancy under kernel critical grants bounded background progress every 30 seconds', () => {
  let now = 1_000;
  const controller = createLoadPressureController({
    now: () => now,
    hysteresisMs: 0,
    minimumProgressMs: 30_000,
    swapThreshold: 0.85,
  });
  let state = controller.sample({ swapUsedFrac: 0.88, kernelLevel: 'critical' });
  assert.equal(state.capacityConstrained, true, 'stock 0.88 with kernel critical is constrained');
  assert.equal(state.allowBatchSlice, false);
  now += 30_001;
  state = controller.sample({ swapUsedFrac: 0.88, kernelLevel: 'critical' });
  assert.equal(state.allowBatchSlice, true);
  assert.equal(canRunDbOwnerProducer('background', state), true);

  // The same stock under kernel warn / flow inputs: quiet, background work never needs the token.
  const quiet = createLoadPressureController({ hysteresisMs: 0, minimumProgressMs: 30_000, swapThreshold: 0.85 });
  const quietState = quiet.sample({ swapUsedFrac: 0.88, kernelLevel: 'warn', pageoutRate: 5000, swapSlope: 64 * 1024 * 1024 });
  assert.equal(quietState.swapPressure, 0.88, 'the stock stays visible as telemetry');
  assert.equal(quietState.capacityConstrained, false, 'kernel != critical -> not constrained');
  assert.equal(quietState.shedding, false);
  assert.equal(canRunDbOwnerProducer('background', quietState), true);
});

// Rewritten. OLD: kernel warn + swap 0.91 was capacity-constrained.
test('swap pressure stays a first-class input, gated by kernel critical', () => {
  const controller = createLoadPressureController({ hysteresisMs: 0, swapThreshold: 0.85 });
  const state = controller.sample({ loadPerCore: 0.1, elu: 0.1, swapUsedFrac: 0.91, kernelLevel: 'critical' });
  assert.equal(state.swapPressure, 0.91);
  assert.equal(state.capacityConstrained, true, 'stock 0.91 >= 0.85 AND kernel critical');
  assert.equal(state.shedding, true);
  assert.equal(state.winningTerm, 'kernel-critical');
  const warn = controller.sample({ loadPerCore: 0.1, elu: 0.1, swapUsedFrac: 0.91, kernelLevel: 'warn' });
  assert.equal(warn.capacityConstrained, false, 'kernel warn is host telemetry, not pressure');
  assert.equal(warn.shedding, false);
  assert.equal(warn.pauseBatch, false);
});

// Delegation intact for the idle-dev measurement that used to shed on winningTerm 'swap'.
test('sample() with swap 0.96, kernel warn and a 1/60s major-fault rate does not shed', () => {
  const controller = createLoadPressureController({ hysteresisMs: 0 });
  const state = controller.sample({
    elu: 0.01, loopDelayP99Ms: 23, swapUsedFrac: 0.96, kernelLevel: 'warn',
    majorFaultRate: 0.0167, pageoutRate: 0, swapSlope: -1e5,
  });
  assert.equal(state.shedding, false);
  assert.equal(state.pauseBatch, false);
  assert.equal(state.winningTerm, 'none');
  assert.equal(state.hostContext.kernelLevel, 'warn');
});

test('active thrash pauses briefly, then grants one minimum-progress token', () => {
  let now = 1_000;
  const controller = createLoadPressureController({
    now: () => now,
    hysteresisMs: 0,
    minimumProgressMs: 30_000,
  });
  let state = controller.sample({ pageoutRate: 500, kernelLevel: 'critical' });
  assert.equal(state.activeThrash, true);
  assert.equal(state.pauseBatch, true);
  assert.equal(state.allowBatchSlice, false);

  now += 30_001;
  state = controller.sample({ pageoutRate: 500, kernelLevel: 'critical' });
  assert.equal(state.pauseBatch, true);
  assert.equal(state.allowBatchSlice, true);
  assert.equal(controller.consumeBatchToken(), true);
  assert.equal(controller.getStatus().allowBatchSlice, false);
});

test('freshness debt is reported per producer and alarms after five minutes', () => {
  let now = 400_000;
  const controller = createLoadPressureController({ now: () => now, debtAlarmMs: 300_000 });
  controller.recordProducerDebt('provider-index', { count: 2, oldestAt: 50_000 });
  controller.recordProducerDebt('row-import', { count: 1, oldestAt: 390_000 });
  let status = controller.getStatus();
  assert.equal(status.freshnessDebt['provider-index'].oldestAgeMs, 350_000);
  assert.equal(status.freshnessDebt['provider-index'].alarming, true);
  assert.equal(status.oldestDebtAgeMs, 350_000);
  controller.recordProducerProgress('provider-index');
  status = controller.getStatus();
  assert.equal(status.freshnessDebt['provider-index'].count, 0);
});

// Rewritten. OLD assertions: the two tests sampled
// involuntaryContextSwitchRate and (implicitly, via the verdict) its >= 500/s threshold could
// flip pauseBatch. removed ctx-switch as a thrash driver: involuntary switches are caused
// by the host scheduler ("a higher priority process becoming runnable"), not CTM work. The
// mirror field stays: it is telemetry.
test('ctxSwitchRate mirrors the sampled involuntaryContextSwitchRate via getStatus(), but never flips pauseBatch', () => {
  const controller = createLoadPressureController({ involuntarySwitchRateThreshold: 500 });
  const sampled = controller.sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 10, involuntaryContextSwitchRate: 640 });
  assert.equal(sampled.ctxSwitchRate, 640, 'the mirror still reports the sampled rate');
  assert.equal(controller.getStatus().ctxSwitchRate, 640);
  assert.equal(sampled.pauseBatch, false, 'a ctx-switch rate over the old 500/s threshold no longer pauses');
  assert.equal(sampled.shedding, false);
  assert.equal(sampled.hostContext.involuntaryContextSwitchRate, 640, 'telemetry under hostContext, same value');

  // Same numbers through the CTM-attributable stall term instead: the pause the ctx-switch
  // rate used to produce is still reachable, but only via CTM's own loop being late.
  const stalled = createLoadPressureController({ involuntarySwitchRateThreshold: 500 })
    .sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 240, involuntaryContextSwitchRate: 640 });
  assert.equal(stalled.pauseBatch, true, 'clamp01(240/250)=0.96 >= pause 0.9 via the loop-stall term');
  assert.equal(stalled.winningTerm, 'loop-stall');
});

test('ctxSwitchRate is 0 when never sampled, never negative on garbage input', () => {
  const controller = createLoadPressureController();
  assert.equal(controller.getStatus().ctxSwitchRate, 0);
  const state = controller.sample({ loadPerCore: 0.1, elu: 0.1, involuntaryContextSwitchRate: -5 });
  assert.equal(state.ctxSwitchRate, 0);
});

// Sample() carries the memory
// sampler's processFootprintMB through to the verdict's footprint term, and the controller's
// processFootprintBudgetMB (option or CTM_PROCESS_FOOTPRINT_BUDGET_MB) is floored at 1024 MB.
test('processFootprintMB 9000 sheds and pauses, attributed to process-footprint', () => {
  const controller = createLoadPressureController({ hysteresisMs: 0 });
  const state = controller.sample({ processFootprintMB: 9000 });
  assert.equal(state.inputs.processFootprintMB, 9000, 'echoed verbatim under inputs');
  assert.equal(state.hostContext.processFootprintMB, 9000);
  assert.equal(state.hostContext.processFootprintBudgetMB, 8192, 'the default 8 GiB budget');
  assert.equal(state.shedding, true);
  assert.equal(state.pauseBatch, true, '9000 / 8192 = 1.0 (clamped) >= pause 0.9');
  assert.equal(state.winningTerm, 'process-footprint');
  assert.equal(state.rule, 'pressure = max(elu, loopStall, footprint, capacityConstrained?shed:0, activeThrash?pause:0)');
});

test('a processFootprintBudgetMB override is floored at 1024 MB and honored', () => {
  const clamped = createLoadPressureController({ hysteresisMs: 0, processFootprintBudgetMB: 512 });
  // 512 would be a nonsense budget; the floor is 1024, so 900 MB is 0.879 -- still a shed.
  const state = clamped.sample({ processFootprintMB: 900 });
  assert.equal(state.hostContext.processFootprintBudgetMB, 1024, 'floored at 1024 MB');
  assert.equal(state.shedding, true, '900 / 1024 = 0.879 >= 0.7');
  assert.equal(state.pauseBatch, false, '0.879 < 0.9');
  assert.equal(state.winningTerm, 'process-footprint');
});

test('sample({}) with no footprint behaves exactly as before (the term is 0)', () => {
  const controller = createLoadPressureController({ hysteresisMs: 0 });
  const state = controller.sample({});
  assert.equal(state.inputs.processFootprintMB, null, 'unknown reads as null, not 0');
  assert.equal(state.hostContext.footprintSignal, 0);
  assert.equal(state.shedding, false);
  assert.equal(state.pauseBatch, false);
  assert.equal(state.winningTerm, 'none');
});

// Originally pinned this as report-only: "a huge loop delay must NOT change
// shedding/pauseBatch before ". wired loopDelayP99Ms into the
// formula on purpose -- it is now THE CTM-attributable stall term. Rewritten to pin the new
// truth: the input still rides through to inputs/hostContext, and a stall now drives.
test('loopDelayP99Ms is echoed under inputs/hostContext and drives the loop-stall term', () => {
  const controller = createLoadPressureController({ hysteresisMs: 0 });
  const state = controller.sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 42 });
  assert.equal(state.inputs.loopDelayP99Ms, 42);
  assert.ok(state.hostContext && typeof state.hostContext === 'object');
  assert.equal(state.hostContext.loadPerCore, 0.1);
  assert.equal(state.hostContext.loopStallSignal, 0.168, 'clamp01(42/250), rounded to 4 decimals');
  assert.equal(state.shedding, false, 'clamp01(42/250)=0.168 stays under the shed band');
  const stalled = controller.sample({ loadPerCore: 0.1, elu: 0.1, loopDelayP99Ms: 240 });
  assert.equal(stalled.shedding, true, 'a 240 ms p99 loop delay sheds -- the term drives now');
  assert.equal(stalled.pauseBatch, true, 'clamp01(240/250)=0.96 >= pause 0.9');
  assert.equal(stalled.winningTerm, 'loop-stall');
});

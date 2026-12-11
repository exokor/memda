'use strict';

// The planner telemetry Memda's recall result carries is admitted by ONE pure helper module
// (packages/ctm/lib/agent-memory-plan-fields.js). The contract fixes the SHAPE: the recall result
// gains `observation.plan_outcome`, `observation.planner_ms` and a top-level `shadow_ids`. This suite
// pins that contract — the three fields with their bounds, and, just as important, that EVERYTHING ELSE
// is dropped.
//
// The module is pure (no db, no env, no CTM hub import) and this suite loads it directly: no server,
// no port, no clock, no filesystem. The broker wiring is pinned separately below (it is the module's one
// caller), because that is the integration the contract names.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const helper = require('../lib/agent-memory-plan-fields');
const broker = require('../lib/agent-memory-broker');
const {
  PLAN_OUTCOMES,
  MAX_PLANNER_MS,
  MAX_SHADOW_IDS,
  MAX_SHADOW_ID_CHARS,
  MEMORY_CONTEXT_MAX_CHARS,
  boundedPlanOutcome,
  boundedPlannerMs,
  boundedShadowIds,
  withObservationPlan,
  shadowFields,
  boundContextTail,
} = helper;

describe('the plan-fields helper admits the planner telemetry with bounds', () => {
  it('names the closed PLAN_OUTCOMES vocabulary', () => {
    assert.deepEqual([...PLAN_OUTCOMES], [
      'planned', 'declined', 'fallback_timeout', 'fallback_error', 'fallback_parse',
      'planner_unavailable', 'planner_off',
    ]);
    assert.equal(MAX_PLANNER_MS, 60000);
    assert.equal(MAX_SHADOW_IDS, 5);
    assert.equal(MAX_SHADOW_ID_CHARS, 64);
    assert.equal(MEMORY_CONTEXT_MAX_CHARS, 4000);
  });

  it('plan_outcome: only a member of the closed vocabulary survives', () => {
    for (const outcome of PLAN_OUTCOMES) assert.equal(boundedPlanOutcome(outcome), outcome);
    for (const bad of ['PLANNED', 'planned ', 'other', '', 'null', null, undefined, 7, true, {}, ['planned']]) {
      assert.equal(boundedPlanOutcome(bad), undefined, `${JSON.stringify(bad)} is not an outcome`);
    }
  });

  it('planner_ms: a non-negative integer of at most 60,000, never coerced', () => {
    for (const ms of [0, 1, 640, 59999, MAX_PLANNER_MS]) assert.equal(boundedPlannerMs(ms), ms);
    for (const bad of [-1, MAX_PLANNER_MS + 1, 1.5, 0.5, '1500', Number.NaN, Number.POSITIVE_INFINITY, null, undefined, true, {}]) {
      assert.equal(boundedPlannerMs(bad), undefined, `${JSON.stringify(bad)} is not a bounded ms`);
    }
  });

  it('shadow_ids: at most 5 distinct non-empty strings of at most 64 chars, in order', () => {
    assert.deepEqual(boundedShadowIds(['a', 'b', 'c']), ['a', 'b', 'c']);
    // Over the count cap: the FIRST five in producer order are kept.
    assert.deepEqual(boundedShadowIds(['a', 'b', 'c', 'd', 'e', 'f']), ['a', 'b', 'c', 'd', 'e']);
    // Malformed entries are dropped whole, never truncated into a different id.
    const long = 'x'.repeat(MAX_SHADOW_ID_CHARS);
    assert.deepEqual(boundedShadowIds([long, 'y']), [long, 'y']);
    assert.deepEqual(
      boundedShadowIds(['ok', '', long + 'z', 'ok', 7, null, undefined, {}, ['ok']]),
      ['ok'],
      'empty/over-long/non-string/duplicate entries never ride',
    );
    for (const bad of ['a', 7, null, undefined, {}, [], new Set(['a'])]) {
      assert.equal(boundedShadowIds(bad), undefined, `${JSON.stringify(bad)} is not an id list`);
    }
    assert.equal(boundedShadowIds(['', 5, null]), undefined, 'a list with nothing admissible is no list');
  });

  it('withObservationPlan folds the two observation fields in and reads no key it was not told about', () => {
    // Only counts present: byte-identical to the prior observation.
    assert.deepEqual(withObservationPlan({ scanned: 50, window_exhausted: true }, { scanned: 50, window_exhausted: true }, 2),
      { scanned: 50, window_exhausted: true });
    // The producer's plan fields are admitted, bounded, in order.
    assert.deepEqual(withObservationPlan({ scanned: 50 }, { scanned: 50, plan_outcome: 'planned', planner_ms: 640 }, 1),
      { scanned: 50, plan_outcome: 'planned', planner_ms: 640 });
    assert.deepEqual(withObservationPlan({}, { plan_outcome: 'planner_off' }, 0), { plan_outcome: 'planner_off' });
    // A malformed value is OMITTED; an observation that held nothing valid still lands on null.
    assert.deepEqual(withObservationPlan({ scanned: 50 }, { plan_outcome: 'bogus', planner_ms: -1 }, 1), { scanned: 50 });
    assert.equal(withObservationPlan({}, { plan_outcome: 'bogus', planner_ms: -1 }, 0), null);
    const hostile = { plan_outcome: 'declined' };
    Object.defineProperty(hostile, 'target', { enumerable: true, get() { throw new Error('getter must not run'); } });
    assert.deepEqual(withObservationPlan({}, hostile, 0), { plan_outcome: 'declined' });
  });

  it('shadowFields admits the result-level ids and nothing else', () => {
    assert.deepEqual(shadowFields({ shadow_ids: ['n1', 'n2'], plan_outcome: 'planned', secret: 'PRIVATE-NOTE' }), { shadow_ids: ['n1', 'n2'] });
    assert.deepEqual(shadowFields({ shadow_ids: [''] }), {}, 'nothing admissible is no field');
    assert.deepEqual(shadowFields({}), {}, 'an absent field stays absent');
    for (const bad of [null, undefined, 7, 'ids', [], true]) assert.deepEqual(shadowFields(bad), {}, `${JSON.stringify(bad)} is not a payload`);
  });

  it('boundContextTail re-bounds to 4,000 chars, newest kept, and omits a non-string', () => {
    assert.equal(boundContextTail('USER: hi'), 'USER: hi');
    assert.equal(boundContextTail('a'.repeat(MEMORY_CONTEXT_MAX_CHARS)).length, MEMORY_CONTEXT_MAX_CHARS);
    const long = `${'O'.repeat(1000)}${'N'.repeat(5000)}`;
    const bounded = boundContextTail(long);
    assert.equal(bounded.length, MEMORY_CONTEXT_MAX_CHARS, 'an over-long tail is cut to the bound');
    assert.ok(bounded.endsWith('N'.repeat(100)), 'the NEWEST characters are kept, the oldest dropped');
    assert.ok(!bounded.includes('O'), 'the oldest run is gone');
    for (const bad of ['', null, undefined, 7, {}, ['a']]) {
      assert.equal(boundContextTail(bad), undefined, `${JSON.stringify(bad)} yields no argument at all`);
    }
  });
});

describe('the broker wires the helper so nothing is dropped at the seam', () => {
  it('boundedObservation keeps observation.plan_outcome / observation.planner_ms', () => {
    assert.deepEqual(broker.boundedObservation({ scanned: 50, plan_outcome: 'planned', planner_ms: 640 }),
      { scanned: 50, plan_outcome: 'planned', planner_ms: 640 });
    assert.deepEqual(broker.boundedObservation({ plan_outcome: 'planner_off' }), { plan_outcome: 'planner_off' });
    // The prior shape is unchanged when no plan field is present, and a bad value is dropped.
    assert.deepEqual(broker.boundedObservation({ scanned: 50, window_exhausted: true }), { scanned: 50, window_exhausted: true });
    assert.deepEqual(broker.boundedObservation({ scanned: 50, plan_outcome: 'bogus', planner_ms: 1e9 }), { scanned: 50 });
    assert.equal(broker.boundedObservation({}), null);
  });

  it('normalizeRecallPayload carries the top-level shadow_ids and drops an invalid one', () => {
    const ok = broker.normalizeRecallPayload({ status: 'ok', prompt_context: 'brief', included_ids: [], shadow_ids: ['n1', 'n2'] });
    assert.deepEqual(ok.shadow_ids, ['n1', 'n2']);
    const dropped = broker.normalizeRecallPayload({ status: 'ok', prompt_context: 'brief', included_ids: [], shadow_ids: ['', 7] });
    assert.equal(Object.prototype.hasOwnProperty.call(dropped, 'shadow_ids'), false, 'nothing admissible is no field');
    const absent = broker.normalizeRecallPayload({ status: 'ok', prompt_context: 'brief', included_ids: [] });
    assert.equal(Object.prototype.hasOwnProperty.call(absent, 'shadow_ids'), false, 'no ids, no key');
  });
});

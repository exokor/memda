'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  assertCausalBoundarySequence,
  childRequestContext,
  createCausalTraceLedger,
  createRequestContext,
  currentRequestContext,
  formatTraceparent,
  requestContextFromHeaders,
  redactDiagnosticValue,
  runWithRequestContext,
  serializeRequestContext,
  traceHeaders,
} = require('../request-context');
const {
  END_9C_BOUNDARIES,
  causalTraceDiagnostics,
  recordCausalBoundary,
  resetCausalTraceForTests,
} = require('../causal-trace');
const {
  computeUsageMetrics,
  deriveCounterIntervals,
  reduceUsageObservations,
} = require('../usage-accounting');
const {
  describeUsageCapability,
  reconcileUsageEvidence,
} = require('../usage-reconciliation');

function usageObservation(overrides = {}) {
  return {
    id: 'observation-1',
    source_record_id: 'record-1',
    source: 'test',
    owner: 'owner-1',
    observation_type: 'attempt',
    attempt_id: 'attempt-1',
    logical_call_id: 'logical-1',
    source_stream_id: 'stream-1',
    epoch: 0,
    sequence: 0,
    revision: 1,
    session_id: 'session-1',
    origin_prompt_id: 'prompt-1',
    execution_id: 'execution-1',
    agent_run_id: 'agent-root',
    requested_model: 'model-a',
    served_model: 'model-a',
    provider: 'memda',
    occurred_at: '2026-09-27T00:00:00.000Z',
    observed_at: '2026-09-27T00:00:01.000Z',
    status: 'completed',
    usage_final: true,
    usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 10 },
    cost_usd: 0.01,
    pricing_basis: 'test',
    cache: null,
    outcome: 'verified_success',
    active: false,
    ...overrides,
  };
}

test('AsyncLocalStorage isolates concurrent roots and propagates opaque child identity', async () => {
  const observed = [];
  await Promise.all(['trace-a', 'trace-b'].map((traceId) => runWithRequestContext({ traceId, requestId: `req-${traceId}` }, async () => {
    await new Promise((resolve) => setImmediate(resolve));
    observed.push(currentRequestContext());
  })));
  assert.deepEqual(observed.map((row) => row.traceId).sort(), ['trace-a', 'trace-b']);
  const child = childRequestContext(observed[0], { boundary: 'worker', spanId: 'span-child' });
  assert.equal(child.parentSpanId, observed[0].spanId);
  assert.equal(child.traceId, observed[0].traceId);
  assert.deepEqual(Object.keys(serializeRequestContext(child)).sort(), ['boundary', 'parentSpanId', 'requestId', 'spanId', 'traceId']);
});

test('diagnostic redaction removes prompts, credentials, environment values, and private paths', () => {
  const redacted = redactDiagnosticValue({
    prompt: 'private prompt',
    authorization: 'Bearer secret',
    env: { TOKEN: 'secret' },
    path: '/Users/example-private-person/project/file.js',
    nested: { payload: 'provider body', safeCount: 3 },
  });
  const text = JSON.stringify(redacted);
  assert.doesNotMatch(text, /private prompt|Bearer secret|provider body|private-person|TOKEN/);
  assert.equal(redacted.nested.safeCount, 3);
});

test('causal trace ledger is bounded, reconstructable, and payload-free', () => {
  const ledger = createCausalTraceLedger({ limit: 2 });
  ledger.record({ traceId: 't1', spanId: 's1', event: 'reconnect', reason: 'client-reconnect', payload: 'secret' });
  ledger.record({ traceId: 't1', spanId: 's2', parentSpanId: 's1', event: 'geometry', reason: 'claim' });
  ledger.record({ traceId: 't1', spanId: 's3', parentSpanId: 's2', event: 'paint', reason: 'presented' });
  const trace = ledger.trace('t1');
  assert.equal(trace.length, 2);
  assert.deepEqual(trace.map((row) => row.event), ['geometry', 'paint']);
  assert.equal(JSON.stringify(trace).includes('secret'), false);
});

test('W3C traceparent crosses HTTP with a new child span and no baggage', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const spanId = '00f067aa0ba902b7';
  const root = createRequestContext({
    traceId,
    spanId,
    requestId: 'request-1',
    boundary: 'ctm.memda.outbound',
  });
  assert.equal(formatTraceparent(root), `00-${traceId}-${spanId}-00`);
  assert.deepEqual(traceHeaders(root), {
    traceparent: `00-${traceId}-${spanId}-00`,
  });

  const remote = requestContextFromHeaders({
    TraceParent: `00-${traceId}-${spanId}-01`,
    authorization: 'Bearer must-not-propagate',
  }, {
    requestId: 'request-1',
    boundary: 'memda.http.ingress',
  });
  assert.equal(remote.traceId, traceId);
  assert.equal(remote.parentSpanId, spanId);
  assert.match(remote.spanId, /^[0-9a-f]{16}$/);
  assert.notEqual(remote.spanId, spanId);
  assert.equal(JSON.stringify(remote).includes('Bearer'), false);
});

test('malformed or all-zero traceparent starts a fresh bounded trace', () => {
  for (const traceparent of [
    'garbage',
    '00-00000000000000000000000000000000-00f067aa0ba902b7-00',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-00',
  ]) {
    const context = requestContextFromHeaders({ traceparent }, { boundary: 'memda.http.ingress' });
    assert.match(context.traceId, /^[0-9a-f]{32}$/);
    assert.doesNotMatch(context.traceId, /^0+$/);
    assert.equal(context.parentSpanId, '');
  }
});

test('registered causal boundary loss fails with the exact missing boundary', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const ledger = createCausalTraceLedger({ limit: 20 });
  const expected = [
    'ctm.ws.ingress',
    'ctm.viewer.event',
    'ctm.runtime.transition',
    'ctm.runtime.obligation',
    'memda.http.ingress',
    'memda.turn',
    'memda.tool',
    'memda.write',
    'memda.sse.outbound',
    'ctm.memda.inbound',
    'ctm.ws.outbound',
  ];
  for (const [index, event] of expected.entries()) {
    ledger.record({
      traceId,
      spanId: index.toString(16).padStart(16, '1').slice(-16),
      event,
      reason: 'contract-test',
      prompt: 'must not survive',
    });
  }
  const rows = ledger.trace(traceId);
  assert.doesNotThrow(() => assertCausalBoundarySequence(rows, expected));
  assert.throws(
    () => assertCausalBoundarySequence(rows.filter((row) => row.event !== 'memda.tool'), expected),
    /missing causal boundary: memda\.tool/,
  );
  assert.equal(JSON.stringify(rows).includes('must not survive'), false);
});

test('process causal diagnostics are bounded, content-free, and queryable by trace id', () => {
  resetCausalTraceForTests();
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  runWithRequestContext({ traceId, spanId: '00f067aa0ba902b7', boundary: 'ctm.ws.ingress' }, () => {
    recordCausalBoundary('ctm.ws.ingress', 'memda-message', { prompt: 'private' });
    recordCausalBoundary('ctm.viewer.event', 'memda-message', { authorization: 'private' });
  });
  const diagnostics = causalTraceDiagnostics(traceId);
  assert.deepEqual(diagnostics.rows.map((row) => row.event), ['ctm.ws.ingress', 'ctm.viewer.event']);
  assert.equal(JSON.stringify(diagnostics).includes('private'), false);
  assert.ok(diagnostics.status.limit >= diagnostics.status.size);
  assert.ok(END_9C_BOUNDARIES.includes('memda.write'));
});

test('usage reducer deduplicates attempts and preserves final precedence', () => {
  const first = usageObservation();
  const identical = usageObservation({ id: 'observation-2', observed_at: '2026-09-27T00:00:02.000Z' });
  const provisional = usageObservation({
    id: 'observation-3',
    revision: 1,
    observed_at: '2026-09-27T00:00:03.000Z',
    usage_final: false,
    usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0 },
    cost_usd: null,
  });
  const conflictingFinal = usageObservation({
    id: 'observation-4',
    revision: 1,
    observed_at: '2026-09-27T00:00:04.000Z',
    usage: { input: 200, output: 30, cacheRead: 20, cacheWrite: 5 },
    cost_usd: 0.02,
  });

  const result = reduceUsageObservations([
    first,
    identical,
    provisional,
    conflictingFinal,
  ]);

  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].usage.input_total, 100);
  assert.equal(result.attempts[0].usage.output_total, 20);
  assert.equal(result.coverage.known_attempts, 1);
  assert.equal(result.coverage.final_usage_attempts, 1);
  assert.equal(result.coverage.conflicts, 1);
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === 'conflicting_final_usage'));
  assert.equal(JSON.stringify(result).includes('observation-2'), false);
});

test('usage reducer: a correction row read before its original wins without a conflict diagnostic (order independent)', () => {
  const original = usageObservation({ usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, cost_usd: 0.01 });
  const correction = usageObservation({ id: 'corr-obs', revision: 2, correction: true, correctionReason: 'reprice:no_tariff', usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, cost_usd: 0.5 });
  for (const order of [[correction, original], [original, correction]]) {
    const result = reduceUsageObservations(order);
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].cost_usd, 0.5);
    assert.deepEqual(result.diagnostics, []);
  }
});

test('usage reducer preserves accepted correction reasons and scopes cache evidence', () => {
  const original = usageObservation({ usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 } });
  const correction = usageObservation({
    id: 'corrected-observation',
    revision: 2,
    correction: true,
    correctionReason: 'provider settlement correction',
    usage: { input: 11, output: 1, cacheRead: 0, cacheWrite: 0 },
  });
  const result = reduceUsageObservations([
    original,
    correction,
    { observation_type: 'cache', session_id: 'session-1', origin_prompt_id: 'prompt-1', cache: { layer: 'application_response', direction: 'output', decision: 'hit' } },
    { observation_type: 'cache', session_id: 'session-2', origin_prompt_id: 'prompt-2', cache: { layer: 'application_response', direction: 'output', decision: 'miss' } },
  ], { scope: 'prompt_tree', promptId: 'prompt-1' });
  assert.equal(result.attempts[0].usage.input_total, 11);
  assert.equal(result.attempts[0].correction_reason, 'provider settlement correction');
  assert.equal(result.cache_observations.length, 1);
});

test('usage reducer scopes late prompt children without stealing new-prompt ownership', () => {
  const root = usageObservation({ agent_run_id: 'agent-root', attempt_id: 'attempt-root' });
  const child = usageObservation({
    id: 'observation-child',
    source_record_id: 'record-child',
    attempt_id: 'attempt-child',
    agent_run_id: 'agent-child',
    parent_agent_run_id: 'agent-root',
    logical_call_id: 'logical-child',
    occurred_at: '2026-09-27T00:00:05.000Z',
    usage: { input: 50, output: 10, cacheRead: 10, cacheWrite: 0 },
  });
  const newPrompt = usageObservation({
    id: 'observation-new',
    source_record_id: 'record-new',
    attempt_id: 'attempt-new',
    origin_prompt_id: 'prompt-2',
    agent_run_id: 'agent-new-root',
    logical_call_id: 'logical-new',
    usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
  });

  const firstPrompt = reduceUsageObservations([root, child, newPrompt], {
    scope: 'prompt_tree',
    promptId: 'prompt-1',
  });
  assert.deepEqual(firstPrompt.attempts.map((attempt) => attempt.attempt_id).sort(), ['attempt-child', 'attempt-root']);
  assert.equal(firstPrompt.totals.input_total, 150);
  // Memda input/output are inclusive: 100 + 20 + 50 + 10; the child's cache read is a subset.
  assert.equal(firstPrompt.totals.provider_total, 180);

  const secondPrompt = reduceUsageObservations([root, child, newPrompt], {
    scope: 'prompt_tree',
    promptId: 'prompt-2',
  });
  assert.deepEqual(secondPrompt.attempts.map((attempt) => attempt.attempt_id), ['attempt-new']);
});

test('usage reducer detects missing parents and cycles without fabricating ownership', () => {
  const missingParent = usageObservation({
    id: 'observation-missing',
    source_record_id: 'record-missing',
    attempt_id: 'attempt-missing',
    agent_run_id: 'agent-missing-child',
    parent_agent_run_id: 'agent-absent',
  });
  const cycleA = usageObservation({
    id: 'observation-cycle-a',
    source_record_id: 'record-cycle-a',
    attempt_id: 'attempt-cycle-a',
    agent_run_id: 'agent-cycle-a',
    parent_agent_run_id: 'agent-cycle-b',
  });
  const cycleB = usageObservation({
    id: 'observation-cycle-b',
    source_record_id: 'record-cycle-b',
    attempt_id: 'attempt-cycle-b',
    agent_run_id: 'agent-cycle-b',
    parent_agent_run_id: 'agent-cycle-a',
  });

  const result = reduceUsageObservations([missingParent, cycleA, cycleB], {
    scope: 'agent_tree',
    agentRunId: 'agent-missing-child',
  });
  assert.deepEqual(result.attempts.map((attempt) => attempt.attempt_id), ['attempt-missing']);
  assert.equal(result.coverage.orphan_agents, 1);
  assert.equal(result.coverage.conflicts, 0);
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.code === 'missing_agent_parent'));
  assert.ok(reduceUsageObservations([cycleA, cycleB], {
    scope: 'agent_tree',
    agentRunId: 'agent-cycle-a',
  }).diagnostics.some((diagnostic) => diagnostic.code === 'agent_parent_cycle'));
});

test('usage reducer rejects missing attributed sessions, oversized input, and secret copying', () => {
  const attributed = usageObservation({ session_id: null });
  assert.ok(reduceUsageObservations([attributed]).diagnostics.some((entry) => entry.code === 'missing_attributed_session'));
  assert.throws(
    () => reduceUsageObservations(Array.from({ length: 10001 }, (_, index) => usageObservation({ id: `o-${index}`, attempt_id: `a-${index}` }))),
    /observations exceed maximum 10000/,
  );

  const safe = reduceUsageObservations([usageObservation({
    usage: { input: 10, output: 2, metadata: 'must-not-copy' },
    authorization: 'Bearer secret',
  })]);
  assert.equal(JSON.stringify(safe).includes('must-not-copy'), false);
  assert.equal(JSON.stringify(safe).includes('Bearer secret'), false);
});

test('usage reducer groups served model on the attempt and distinguishes unknown from zero price', () => {
  const first = usageObservation({ served_model: 'model-a', cost_usd: 0.01 });
  const second = usageObservation({
    id: 'observation-2',
    source_record_id: 'record-2',
    attempt_id: 'attempt-2',
    logical_call_id: 'logical-2',
    served_model: 'model-b',
    requested_model: 'model-a',
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
    cost_usd: null,
  });

  const result = reduceUsageObservations([first, second]);
  assert.deepEqual(Object.keys(result.byModel).sort(), ['model-a', 'model-b']);
  assert.equal(result.attempts.find((attempt) => attempt.attempt_id === 'attempt-2').requested_model, 'model-a');
  assert.equal(result.pricing.known_estimate_usd, 0.01);
  assert.equal(result.pricing.unpriced_attempts, 1);
  assert.equal(result.pricing.complete, false);

  const zeroPriced = reduceUsageObservations([usageObservation({ cost_usd: 0 })]);
  assert.equal(zeroPriced.pricing.known_estimate_usd, 0);
  assert.equal(zeroPriced.pricing.unpriced_attempts, 0);
  assert.equal(zeroPriced.pricing.complete, true);
});

test('usage reducer safely groups opaque keys and deduplicates cross-source response replays', () => {
  const replay = usageObservation({
    id: 'telemetry-record', attempt_id: 'telemetry-attempt', source: 'telemetry',
    response_id: 'response-1', served_model: '__proto__', agent_run_id: 'constructor',
  });
  const transcriptReplay = usageObservation({
    id: 'transcript-record', attempt_id: 'transcript-attempt', source: 'transcript',
    response_id: 'response-1', served_model: '__proto__', agent_run_id: 'constructor',
  });
  const result = reduceUsageObservations([replay, transcriptReplay]);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.byModel.__proto__.input_total, 100);
  assert.equal(result.byAgent.constructor.input_total, 100);
  assert.equal(Object.prototype.hasOwnProperty.call(result.byModel, '__proto__'), true);
});

test('usage reducer flags equal-total final records with different cache buckets', () => {
  const first = usageObservation({
    id: 'final-one', response_id: 'response-conflict',
    usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
  });
  const changedCache = usageObservation({
    id: 'final-two', attempt_id: 'alias-attempt', source: 'transcript', response_id: 'response-conflict',
    usage: { input: 100, output: 20, cacheRead: 20, cacheWrite: 0 },
  });
  const result = reduceUsageObservations([first, changedCache]);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].usage.cache_read_input, 10);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'conflicting_final_usage'));
});

test('counter intervals distinguish repeat, reset, decrease, and aggregate baselines', () => {
  const snapshot = (sequence, value, overrides = {}) => ({
    owner: 'owner-1',
    source_stream_id: 'stream-1',
    scope: 'session-1',
    epoch: 0,
    sequence,
    model: 'model-a',
    occurred_at: `2026-09-27T00:00:${String(sequence).padStart(2, '0')}.000Z`,
    usage: { input: value, output: value },
    ...overrides,
  });

  const result = deriveCounterIntervals([
    snapshot(0, 100, { baseline: true }),
    snapshot(1, 100),
    snapshot(2, 150),
    snapshot(3, 10, { reset: true }),
    snapshot(4, 5),
  ]);
  assert.deepEqual(result.intervals.map((interval) => interval.usage?.input_total ?? null), [50, 10, null]);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'counter_discontinuity'));

  const aggregateFirst = deriveCounterIntervals([snapshot(0, 100), snapshot(1, 130)]);
  assert.deepEqual(aggregateFirst.intervals, []);
  assert.deepEqual(aggregateFirst.aggregate_only_observations.map((row) => row.kind), ['baseline_missing']);

  const decreasing = deriveCounterIntervals([snapshot(0, 100, { baseline: true }), snapshot(1, 90)]);
  assert.deepEqual(decreasing.intervals.map((interval) => interval.usage?.input_total ?? null), [null]);
  assert.ok(decreasing.diagnostics.some((diagnostic) => diagnostic.code === 'counter_discontinuity'));
});

test('counter intervals isolate scopes, mixed models, and request overlap residual', () => {
  const snapshot = (sequence, value, overrides = {}) => ({
    owner: 'owner-1',
    source_stream_id: 'stream-1',
    scope: 'session-1',
    epoch: 0,
    sequence,
    model: 'model-a',
    occurred_at: `2026-09-27T00:00:${String(sequence).padStart(2, '0')}.000Z`,
    usage: { input: value, output: value },
    ...overrides,
  });

  const scoped = deriveCounterIntervals([
    snapshot(0, 100, { baseline: true }),
    snapshot(1, 130, { scope: 'session-2' }),
  ]);
  assert.deepEqual(scoped.intervals.map((interval) => interval.usage.input_total), []);

  const mixed = deriveCounterIntervals([
    snapshot(0, 100, { baseline: true }),
    snapshot(1, 130, { model: 'model-b' }),
  ]);
  assert.equal(mixed.intervals[0].model, null);
  assert.equal(mixed.intervals[0].usage.input_total, 30);

  const overlap = deriveCounterIntervals([
    snapshot(0, 100, { baseline: true }),
    snapshot(1, 130, { from: '2026-09-27T00:00:00.500Z', to: '2026-09-27T00:00:01.000Z' }),
  ], {
    knownAttempts: [{ occurred_at: '2026-09-27T00:00:00.800Z', usage: { input: 5 } }],
  });
  assert.deepEqual(overlap.counter_attempt_overlap[0].known_input, 5);
  assert.equal(overlap.counter_attempt_overlap[0].counter_input, 30);
  assert.ok(overlap.diagnostics.some((diagnostic) => diagnostic.code === 'counter_attempt_overlap'));
});

test('usage metrics expose cache ratios, unknown outcomes, cohort cost, and latency separately', () => {
  const result = computeUsageMetrics([
    usageObservation({
      id: 'metric-1',
      source_record_id: 'metric-record-1',
      attempt_id: 'metric-attempt-1',
      logical_call_id: 'metric-logical-1',
      origin_prompt_id: 'metric-task-1',
      usage: { input: 100, output: 20, cacheRead: 80, cacheWrite: 10 },
      cost_usd: 2,
      outcome: 'verified_success',
    }),
    usageObservation({
      id: 'metric-2',
      source_record_id: 'metric-record-2',
      attempt_id: 'metric-attempt-2',
      logical_call_id: 'metric-logical-2',
      origin_prompt_id: 'metric-task-2',
      usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 },
      cost_usd: 2,
      outcome: 'failure',
    }),
    usageObservation({
      id: 'metric-3',
      source_record_id: 'metric-record-3',
      attempt_id: 'metric-attempt-3',
      logical_call_id: 'metric-logical-3',
      origin_prompt_id: 'metric-task-3',
      usage: { input: 25, output: 5, cacheRead: 0, cacheWrite: 0 },
      cost_usd: 8,
      outcome: null,
    }),
  ], {
    cacheObservations: [
      { layer: 'application_response', direction: 'output', decision: 'hit', eligible_tokens: 1, hit_tokens: 1, reused_response_tokens: 120 },
      { layer: 'application_response', direction: 'output', decision: 'miss', eligible_tokens: 2, miss_tokens: 2 },
      { layer: 'application_response', direction: 'output', decision: 'bypass', eligible_tokens: 3 },
    ],
    latency: [
      { start_ms: 0, end_ms: 10 },
      { start_ms: 5, end_ms: 15 },
    ],
  });

  assert.equal(result.usage.input_total, 175);
  assert.equal(result.usage.input_without_cache_hit, 95);
  assert.equal(result.usage.cache_write_input, 10);
  assert.equal(result.cache.input_cache_read_ratio, 80 / 175);
  assert.deepEqual(result.cache.input_cache_read_denominator, { attempts: 3, tokens: 175 });
  assert.equal(result.cache.response_hit_ratio, 1 / 2);
  assert.deepEqual(result.cache.response_lookup_denominator, { hits: 1, misses: 1, bypass_or_disabled_or_unknown: 1 });
  assert.equal(result.cache.reused_response_tokens, null, 'two lookups have unknown delivered token counts');
  assert.equal(result.cost.per_verified_success_usd, 12);
  assert.deepEqual(result.cost.outcomes, { verified_success: 1, failure: 1, unknown: 1 });
  assert.deepEqual(result.latency, { model_additive_ms: 20, wall_union_ms: 15, intervals: [{ start_ms: 0, end_ms: 15 }] });
});

test('usage metrics calculate cohort cost over five verified task successes and two failures', () => {
  const attempts = Array.from({ length: 7 }, (_, index) => usageObservation({
    id: `cohort-${index}`,
    source_record_id: `cohort-record-${index}`,
    attempt_id: `cohort-attempt-${index}`,
    logical_call_id: `cohort-logical-${index}`,
    origin_prompt_id: `cohort-task-${index}`,
    cost_usd: index === 0 ? 6 : 1,
    outcome: index < 5 ? 'verified_success' : 'failure',
  }));
  const result = computeUsageMetrics(attempts);
  assert.equal(result.cost.known_estimate_usd, 12);
  assert.equal(result.cost.per_verified_success_usd, 2.4);
  assert.deepEqual(result.cost.outcomes, { verified_success: 5, failure: 2, unknown: 0 });
});


test('usage settlement includes dispatched descendants before their first attempt and keeps other sessions separate', () => {
  const at = '2026-09-27T00:00:00.000Z';
  const run = (agent, parent, status, extra = {}) => ({ observation_type: 'agent_run', owner: 'memda', session_id: 'session-1', origin_prompt_id: 'prompt-1', agent_run_id: agent, parent_agent_run_id: parent, status, active: status === 'started', revision: 1, occurred_at: at, observed_at: at, ...extra });
  const root = usageObservation({ agent_run_id: 'root', parent_agent_run_id: null, session_id: 'session-1', origin_prompt_id: 'prompt-1' });
  const observations = [root, run('root', null, 'completed'), run('child', 'root', 'started'), run('foreign', 'missing', 'started', { session_id: 'session-2' })];
  const result = reduceUsageObservations(observations, { sessionId: 'session-1', scope: 'agent_tree', agentRunId: 'root' });
  assert.deepEqual(result.settlement.pending_descendants, ['child']);
  assert.equal(result.settlement.settled, false);
  assert.equal(result.coverage.orphan_agents, 0);
  const activeRoot = reduceUsageObservations([root, run('root', null, 'started')], { sessionId: 'session-1' });
  assert.equal(activeRoot.settlement.settled, false, 'final attempt does not settle a still-running agent');
});

test('usage metrics keep zero denominators unknown and group partial prices explicit', () => {
  const row = usageObservation({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost_usd: null });
  const metrics = computeUsageMetrics([row]);
  assert.equal(metrics.cache.input_cache_read_ratio, null);
  assert.equal(metrics.reasoning.ratio, null);
  assert.equal(metrics.cache.eligible_input_misses, null);
  assert.equal(metrics.cache.reused_response_tokens, null);
  const result = reduceUsageObservations([row]);
  assert.equal(result.byModel[row.served_model].unpriced_attempts, 1);
  assert.equal(result.byModel[row.served_model].pricing_complete, false);
});


test('usage outcome coverage counts observed prompts as unknown when no outcome events arrive', () => {
  const metrics = computeUsageMetrics([usageObservation({ outcome: null })], { outcomes: [] });
  assert.deepEqual(metrics.cost.outcomes, { verified_success: 0, failure: 0, unknown: 1 });
  assert.equal(metrics.cost.per_verified_success_usd, null);
});


test('invalid cache evidence cannot inflate response hit or miss metrics', () => {
  const metrics = computeUsageMetrics([usageObservation()], { cacheObservations: [{ layer: 'application_response', decision: 'hit', reused_response_tokens: 100 }] });
  assert.equal(metrics.cache.invalid_observations, 1);
  assert.equal(metrics.cache.response_hit_ratio, null);
  assert.equal(metrics.cache.response_lookup_denominator, null);
  assert.equal(metrics.cache.reused_response_tokens, null);
});


test('eligible prefix misses include partial hits and retain fully-hit lookup denominators', () => {
  const metrics = computeUsageMetrics([usageObservation()], { cacheObservations: [
    { layer: 'provider_prefix', direction: 'input', decision: 'hit', eligible_tokens: 100, hit_tokens: 100 },
    { layer: 'provider_prefix', direction: 'input', decision: 'partial_hit', eligible_tokens: 100, hit_tokens: 70 },
  ] });
  assert.equal(metrics.cache.eligible_input_misses, 30);
  assert.deepEqual(metrics.cache.eligible_input_miss_denominator, { lookups: 2, eligible_tokens: 200, unknown_lookups: 0 });
});


test('SDK main-loop aggregates never claim complete subagent-tree accounting', () => {
  const row = usageObservation({ scope: 'sdk_main_loop' });
  const run = { observation_type: 'agent_run', session_id: row.session_id, origin_prompt_id: row.origin_prompt_id, agent_run_id: row.agent_run_id, status: 'completed', active: false };
  const result = reduceUsageObservations([row, run]);
  assert.equal(result.attempts[0].scope, 'sdk_main_loop');
  assert.equal(result.settlement.settled, false);
  assert.equal(result.settlement.incomplete_reason, 'opaque_sdk_tree');
  assert.equal(result.coverage.sdk_tree_visibility, 'unknown');
});

test('usage reconciliation selects revised details and reconciles a compatible tree aggregate once', () => {
  const base = usageObservation({
    accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' },
    usage: { input: 1000, output: 120 },
  });
  const revised = usageObservation({
    id: 'root-revision', revision: 2, correction: true, correction_reason: 'terminal',
    accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' },
    usage: { input: 1000, output: 120 },
  });
  const child = usageObservation({
    id: 'child', source_record_id: 'child-record', attempt_id: 'child-attempt',
    accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' },
    usage: { input: 400, output: 80 },
  });
  const aggregate = {
    id: 'tree-final', owner: 'owner-1', scope_identity: 'tree-1', epoch: 0,
    normalization_version: '1', served_model: 'model-a',
    covered_attempt_ids: ['attempt-1', 'child-attempt'], usage: { input: 1600, output: 220 },
    usage_final: true, comparable: true,
  };
  const result = reconcileUsageEvidence({ attempts: [base, revised, child], aggregates: [aggregate, aggregate] });
  assert.equal(result.residuals[0].usage.input_total, 200);
  assert.equal(result.residuals[0].usage.output_total, 20);
  assert.equal(result.totals.processed_total, 1820);
  assert.equal(result.coverage.selected_attempts, 2);
  assert.equal(result.coverage.additive_aggregates, 1);
});

test('usage reconciliation preserves unknowns, conflicts, and strict aggregate scope evidence', () => {
  const attempt = usageObservation({
    accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' },
    usage: { input: 100, output: 10 },
  });
  const aggregate = (overrides = {}) => ({
    id: 'aggregate-1', owner: 'owner-1', scope_identity: 'tree-1', epoch: 0,
    normalization_version: '1', served_model: 'model-a', covered_attempt_ids: ['attempt-1'],
    usage: { input: 99, output: null }, usage_final: true, comparable: true, ...overrides,
  });
  const result = reconcileUsageEvidence({ attempts: [attempt], aggregates: [aggregate()] });
  assert.equal(result.residuals.length, 0);
  assert.equal(result.comparisons[0].signed_residual.input_total, -1);
  assert.equal(result.comparisons[0].signed_residual.output_total, null);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'negative_residual_conflict'));

  const incompatible = reconcileUsageEvidence({ attempts: [attempt], aggregates: [
    aggregate({ id: 'wrong-epoch', epoch: 1 }),
    aggregate({ id: 'wrong-scope', scope_identity: 'tree-2' }),
    aggregate({ id: 'wrong-model', served_model: 'model-b' }),
    aggregate({ id: 'unknown-coverage', covered_attempt_ids: [] }),
  ] });
  assert.equal(incompatible.coverage.additive_aggregates, 0);
  assert.equal(incompatible.comparisons.filter((row) => row.comparable === false).length, 4);
  assert.ok(incompatible.diagnostics.some((entry) => entry.code === 'aggregate_only_unknown_overlap'));
});

test('usage reconciliation isolates owners and rejects overlapping aggregate additions', () => {
  const attempt = usageObservation({ accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' } });
  const aggregate = (id, owner = 'owner-1') => ({
    id, owner, scope_identity: 'tree-1', epoch: 0, normalization_version: '1', served_model: 'model-a',
    covered_attempt_ids: ['attempt-1'], usage: { input: 120, output: 20 }, usage_final: true, comparable: true,
  });
  const result = reconcileUsageEvidence({ attempts: [attempt], aggregates: [aggregate('first'), aggregate('second'), aggregate('other-owner', 'owner-2')] });
  assert.equal(result.coverage.additive_aggregates, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'overlapping_aggregate_coverage'));
  assert.ok(result.comparisons.some((entry) => entry.id === 'other-owner' && entry.comparable === false));
});

test('usage reconciliation is permutation-invariant for conflicting aggregate revisions and overlap', () => {
  const attempt = usageObservation({ accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' } });
  const aggregate = (id, input, coverage = ['attempt-1']) => ({
    id, source_record_id: 'stable-source', owner: 'owner-1', scope_identity: 'tree-1', epoch: 0,
    normalization_version: '1', served_model: 'model-a', covered_attempt_ids: coverage,
    usage: { input, output: 20 }, usage_final: true, comparable: true,
  });
  const revisions = [aggregate('arrival-a', 120), aggregate('arrival-b', 121)];
  const first = reconcileUsageEvidence({ attempts: [attempt], aggregates: revisions });
  const second = reconcileUsageEvidence({ attempts: [attempt], aggregates: [...revisions].reverse() });
  assert.equal(first.residuals.length, 0);
  assert.equal(second.residuals.length, 0);
  assert.ok(first.diagnostics.some((entry) => entry.code === 'conflicting_aggregate_revision'));

  const left = { ...aggregate('left', 120, ['attempt-1']), source_record_id: 'left' };
  const right = { ...aggregate('right', 120, ['attempt-1']), source_record_id: 'right' };
  assert.equal(reconcileUsageEvidence({ attempts: [attempt], aggregates: [left, right] }).residuals.length, 0);
  assert.equal(reconcileUsageEvidence({ attempts: [attempt], aggregates: [right, left] }).residuals.length, 0);
});

test('usage reconciliation requires selected final valid detail and its selected revision metadata', () => {
  const provisional = usageObservation({
    source_record_id: 'old', revision: 1, usage_final: false,
    accounting_metadata: { scope_identity: 'wrong', normalization_version: '1' },
  });
  const final = usageObservation({
    id: 'new', source_record_id: 'selected', revision: 2, correction: true, correction_reason: 'terminal',
    accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' },
  });
  const aggregate = { id: 'aggregate', owner: 'owner-1', scope_identity: 'tree-1', epoch: 0, normalization_version: '1', served_model: 'model-a', covered_attempt_ids: ['attempt-1'], usage: { input: 100, output: 20 }, usage_final: true, comparable: true };
  assert.equal(reconcileUsageEvidence({ attempts: [provisional, final], aggregates: [aggregate] }).residuals.length, 1);
  assert.equal(reconcileUsageEvidence({ attempts: [provisional], aggregates: [aggregate] }).residuals.length, 0);
  const invalid = reconcileUsageEvidence({ attempts: [final], aggregates: [{ ...aggregate, usage: { input_total: -1, output_total: 20 } }] });
  assert.equal(invalid.residuals.length, 0);
  assert.ok(invalid.comparisons[0].reasons.includes('invalid_aggregate_usage'));
});

test('usage capability descriptions require a matching fixture-pinned descriptor', () => {
  const unknown = describeUsageCapability({ adapter: 'codex', runtimeVersion: '9.9.9' });
  assert.equal(unknown.verified, false);
  assert.equal(unknown.counter_scope, 'unavailable');
  const described = describeUsageCapability({
    adapter: 'codex', runtimeVersion: '1.0.0',
    descriptor: { adapter: 'codex', runtime_version: '1.0.0', adapter_version: '2', fixture_id: 'fixture-1', counter_scope: 'tree_inclusive', final_output: 'terminal', count_semantics: 'inclusive' },
  });
  assert.equal(described.verified, true);
  assert.equal(described.tree_model_usage, 'unavailable');
  assert.equal(described.universal_completeness, false);
  const invalid = describeUsageCapability({
    adapter: 'codex', runtimeVersion: '1.0.0',
    descriptor: { adapter: 'codex', runtime_version: '1.0.0', adapter_version: {}, fixture_id: 'x'.repeat(161), counter_scope: 'invented' },
  });
  assert.equal(invalid.verified, false);
  assert.equal(invalid.adapter_version, 'unavailable');
});

test('usage reconciliation chooses highest positive revision independent of arrival and exposes equal-revision conflicts', () => {
  const attempt = usageObservation({ accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' } });
  const aggregate = (id, revision, input) => ({
    id, source_record_id: 'stable-aggregate', owner: 'owner-1', scope_identity: 'tree-1', epoch: 0,
    normalization_version: '1', served_model: 'model-a', covered_attempt_ids: ['attempt-1'],
    usage: { input, output: 20 }, usage_final: true, comparable: true, revision,
  });
  const old = aggregate('old-observation-id', 2, 110);
  const latest = aggregate('new-observation-id', 3, 120);
  for (const rows of [[old, latest], [latest, old]]) {
    const result = reconcileUsageEvidence({ attempts: [attempt], aggregates: rows });
    assert.equal(result.residuals.length, 1);
    assert.equal(result.residuals[0].usage.input_total, 20);
  }
  const conflict = reconcileUsageEvidence({ attempts: [attempt], aggregates: [
    aggregate('equal-a', 4, 120), aggregate('equal-b', 4, 121),
  ] });
  assert.equal(conflict.residuals.length, 0);
  assert.ok(conflict.diagnostics.some((entry) => entry.code === 'conflicting_aggregate_revision'));
});

test('usage reconciliation rejects invalid residual categories and non-primitive aggregate identifiers', () => {
  const attempt = usageObservation({
    accounting_metadata: { scope_identity: 'tree-1', normalization_version: '1' },
    usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 },
  });
  const invalidResidual = { id: 'invalid-residual', owner: 'owner-1', scope_identity: 'tree-1', epoch: 0, normalization_version: '1', served_model: 'model-a', covered_attempt_ids: ['attempt-1'], usage: { input: 300, output: 20, cacheRead: 300 }, usage_final: true, comparable: true };
  const result = reconcileUsageEvidence({ attempts: [attempt], aggregates: [invalidResidual] });
  assert.equal(result.residuals.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'invalid_residual_usage'));
  const malformed = reconcileUsageEvidence({ attempts: [attempt], aggregates: [{ ...invalidResidual, id: {}, covered_attempt_ids: [{ id: 'attempt-1' }] }] });
  assert.equal(malformed.comparisons[0].comparable, false);
  const capability = describeUsageCapability({ adapter: { name: 'codex' }, runtimeVersion: 'x'.repeat(161) });
  assert.equal(capability.adapter, null);
  assert.equal(capability.runtime_version, null);
});

test('usage metadata keeps typed transcript-ledger provenance and drops unknown or malformed keys', () => {
  const { normalizeUsageMetadata } = require('../usage-evidence-metadata');
  const kept = normalizeUsageMetadata({
    count_fidelity: 'transcript_output_lower_bound', prompt_resolution: 'unresolved', tariff_source: 'seed', member_kind: 'subagent',
    tariff_snapshot_id: 'snap:abc', agent_id: 'a1b2c3', source_event: 'codex.sse_event', file_identity: `dev1:ino2:${'f'.repeat(200)}`,
    unpriced_reason: 'no_tariff', priced_components: ['ordinary_input', 'ordinary_input', 'generated_output'], derived_rates: ['cache_write_1h'],
    line_byte_start: 1234, scope_identity: 'tree-1', unknown_key: 'dropped', prompt: 'dropped',
  });
  assert.deepEqual(kept, {
    scope_identity: 'tree-1', count_fidelity: 'transcript_output_lower_bound', prompt_resolution: 'unresolved', tariff_source: 'seed', member_kind: 'subagent',
    tariff_snapshot_id: 'snap:abc', agent_id: 'a1b2c3', source_event: 'codex.sse_event', file_identity: `dev1:ino2:${'f'.repeat(200)}`, unpriced_reason: 'no_tariff',
    priced_components: ['ordinary_input', 'generated_output'], derived_rates: ['cache_write_1h'], line_byte_start: 1234,
  });
  const rejected = normalizeUsageMetadata({
    count_fidelity: 'guess', prompt_resolution: 'maybe', tariff_source: 'web', member_kind: 'other', tariff_snapshot_id: 'has space', agent_id: 'x'.repeat(161),
    file_identity: 'y'.repeat(241), unpriced_reason: 'bad reason', priced_components: ['ok', 'not ok', 7], derived_rates: 'cache_write_1h', line_byte_start: -1,
  });
  assert.deepEqual(rejected, { priced_components: ['ok'] });
  assert.deepEqual(normalizeUsageMetadata({ line_byte_start: 1.5 }), {});
  assert.deepEqual(normalizeUsageMetadata({ line_byte_start: '7' }), {});
  const many = normalizeUsageMetadata({ derived_rates: Array.from({ length: 40 }, (_, index) => `rate_${index}`) });
  assert.equal(many.derived_rates.length, 16);
});

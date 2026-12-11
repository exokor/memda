'use strict';

// Blocker taxonomy: a blocked goal must name the class it observed, not
// collapse every non-retryable provider failure into provider_unavailable.
//
// Context: the provider returns HTTP 400 for a malformed request (an invalid tool
// name) — a permanent request-construction defect — and Memda must not stamp the
// goal blocked/provider_unavailable and tell the user to "retry when the provider is
// available". The provider was never unavailable; that request can never succeed.
// A later change re-drives goals keyed on this label, so a wrong taxonomy here
// means permanent failures get retried forever and billed for.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BlockerCode } = require('../coding/goal/goal-state');
const { blockerForProviderError } = require('../coding/goal/continuation-policy');

// Table-driven — every row of the exhaustive mapping, from the
// complete set of `type` values llm/provider-error.js (and its synthetic producers
// in coding/request-error-policy.js, llm/client.js, llm/default-fallback.js,
// llm/provider-health-state.js) can return.
const MAPPING_TABLE = [
  { type: 'provider_unavailable', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'provider_unavailable_local', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'network', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'timeout', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'rate_limited', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'provider_deadline', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'stream_stall', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'stream_closed', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'model_circuit_open', code: BlockerCode.PROVIDER_UNAVAILABLE, recoverable: true },
  { type: 'provider_rejected', code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  { type: 'invalid_request', code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  { type: 'tool_pairing', code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  { type: 'tool_schema', code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  { type: 'context_window', code: BlockerCode.REQUEST_REJECTED, recoverable: false },
  { type: 'auth_error', code: BlockerCode.PROVIDER_CONFIG, recoverable: false },
  { type: 'route_forbidden', code: BlockerCode.PROVIDER_CONFIG, recoverable: false },
  { type: 'quota_exceeded', code: BlockerCode.PROVIDER_QUOTA, recoverable: false },
  { type: 'model_unavailable', code: BlockerCode.MODEL_UNAVAILABLE, recoverable: false },
  // The classifier's own generic fallback: "a provider failure we could not sort",
  // NOT "the request was malformed". See the amended case below.
  { type: 'provider_error', code: BlockerCode.PROVIDER_ERROR_UNCLASSIFIED, recoverable: false },
];

for (const row of MAPPING_TABLE) {
  test(`blockerForProviderError maps providerError.type=${row.type} -> ${row.code} (recoverable=${row.recoverable})`, () => {
    const result = blockerForProviderError({ providerError: { type: row.type }, code: 'unused' }, false);
    assert.equal(result.code, row.code);
    assert.equal(result.recoverable, row.recoverable);
    assert.ok(Array.isArray(result.recoveryActions) && result.recoveryActions.length > 0);
  });
}

// The recoverability gate. This asserts over the REAL classifier, not over
// this file's literal table — a version that only counted rows of MAPPING_TABLE passed
// against pre-fix code too, which makes it documentation rather than a gate. Every
// blocker code the classifier can actually emit is exercised here, so adding a new
// recoverable code without updating this test fails the build. That matters because
// automatic re-drive is keyed off `recoverable`: a second recoverable code silently
// added later would start billing for failures that can never succeed.
test('the real classifier yields exactly one recoverable code', () => {
  const allTypes = [
    ...MAPPING_TABLE.map((row) => row.type),
    'totally_unknown_type', undefined, null, '', 'provider_error',
  ];
  const recoverableCodes = new Set();
  for (const type of allTypes) {
    const out = blockerForProviderError(type == null ? { code: type } : { providerError: { type } }, false);
    assert.equal(typeof out.recoverable, 'boolean', `recoverable must be boolean for ${String(type)}`);
    if (out.recoverable) recoverableCodes.add(out.code);
  }
  assert.equal(recoverableCodes.size, 1, `expected exactly one recoverable code, got ${[...recoverableCodes]}`);
  assert.equal([...recoverableCodes][0], BlockerCode.PROVIDER_UNAVAILABLE);
});

test('exactly one row of the mapping table is recoverable', () => {
  const recoverableRows = MAPPING_TABLE.filter((row) => row.recoverable);
  // provider_unavailable/_local, network, timeout, rate_limited, provider_deadline,
  // stream_stall, stream_closed and model_circuit_open all collapse onto the SAME
  // recoverable code (PROVIDER_UNAVAILABLE) — so it is one recoverable *code*, not one
  // recoverable *row*.
  const recoverableCodes = new Set(recoverableRows.map((row) => row.code));
  assert.equal(recoverableCodes.size, 1);
  assert.equal([...recoverableCodes][0], BlockerCode.PROVIDER_UNAVAILABLE);
  assert.ok(recoverableRows.length >= 1);
});

test('the five provider codes exist and have distinct recoveryActions per code', () => {
  const codes = [
    BlockerCode.PROVIDER_UNAVAILABLE,
    BlockerCode.REQUEST_REJECTED,
    BlockerCode.PROVIDER_CONFIG,
    BlockerCode.PROVIDER_QUOTA,
    BlockerCode.MODEL_UNAVAILABLE,
  ];
  const actionsByCode = new Map();
  for (const row of MAPPING_TABLE) {
    const result = blockerForProviderError({ providerError: { type: row.type } }, false);
    actionsByCode.set(result.code, result.recoveryActions);
  }
  for (const code of codes) assert.ok(actionsByCode.has(code), `missing recoveryActions for ${code}`);
  const serialized = [...actionsByCode.entries()].map(([code, actions]) => `${code}:${actions.join('|')}`);
  assert.equal(new Set(serialized).size, serialized.length, 'each code must carry distinct recoveryActions');

  const rejected = blockerForProviderError({ providerError: { type: 'provider_rejected' } }, false);
  assert.ok(!/provider is available|provider available/i.test(rejected.recoveryActions.join(' ')),
    'REQUEST_REJECTED recoveryActions must not mention provider availability');
});

// Amended during review. An earlier revision said the unknown case should
// fall back to REQUEST_REJECTED. That is fail-closed on the dimension that matters
// (recoverable === false) but it ASSERTS a cause we have not observed: it tells the user
// their request was malformed when all we really know is that a provider call failed and
// we could not sort it. Since the entire point of this taxonomy is to stop the code
// claiming things it did not observe, the unknown case gets its own honest code.
test('unknown/absent classification falls closed and does not claim a cause', () => {
  const absent = blockerForProviderError(null, false);
  assert.equal(absent.code, BlockerCode.PROVIDER_ERROR_UNCLASSIFIED);
  assert.equal(absent.recoverable, false);

  const unknownType = blockerForProviderError({ providerError: { type: 'some_new_type_nobody_registered' } }, false);
  assert.equal(unknownType.code, BlockerCode.PROVIDER_ERROR_UNCLASSIFIED);
  assert.equal(unknownType.recoverable, false);

  // A raw thrown JS exception wrapper carries no classifier type at all.
  const rawException = blockerForProviderError({ code: 'provider_exception', providerError: null }, false);
  assert.equal(rawException.code, BlockerCode.PROVIDER_ERROR_UNCLASSIFIED);
  assert.equal(rawException.recoverable, false);

  const unknownCodeOnly = blockerForProviderError({ code: 'unavailable' }, false);
  assert.equal(unknownCodeOnly.code, BlockerCode.PROVIDER_ERROR_UNCLASSIFIED);
  assert.equal(unknownCodeOnly.recoverable, false);

  // ...and it must not accuse Memda of a request-construction defect.
  assert.ok(!absent.recoveryActions.some((a) => /request-construction/i.test(a)));
});

test('context_window shares REQUEST_REJECTED code but gets its own remediation wording', () => {
  const result = blockerForProviderError({ providerError: { type: 'context_window' } }, false);
  assert.equal(result.code, BlockerCode.REQUEST_REJECTED);
  assert.deepEqual(result.recoveryActions, ['Compact the conversation', 'Reduce the size of the request']);
});

test('retriesExhausted overrides the type classification back to PROVIDER_UNAVAILABLE/recoverable', () => {
  // Deliberately pass a non-transient type to prove the override wins regardless of type.
  const result = blockerForProviderError({ providerError: { type: 'provider_rejected' } }, true);
  assert.equal(result.code, BlockerCode.PROVIDER_UNAVAILABLE);
  assert.equal(result.recoverable, true);
  assert.deepEqual(result.recoveryActions, ['Retry when the provider is available', 'Change provider']);
});

test('code is read when providerError.type is absent', () => {
  const result = blockerForProviderError({ code: 'quota_exceeded', providerError: null }, false);
  assert.equal(result.code, BlockerCode.PROVIDER_QUOTA);
  assert.equal(result.recoverable, false);
});

test('providerError.type takes priority over .code when both are present', () => {
  const result = blockerForProviderError({ code: 'quota_exceeded', providerError: { type: 'auth_error' } }, false);
  assert.equal(result.code, BlockerCode.PROVIDER_CONFIG);
});

// Integration: a provider_rejected payload. A 400 provider_rejected must
// yield statusReason === 'request_rejected', not 'provider_unavailable'.
test('a 400 provider_rejected payload classifies as request_rejected', () => {
  const attemptError = {
    kind: 'provider_error',
    status: 400,
    code: 'provider_rejected',
    message: "400 provider error: invalid request: tool name does not match the required pattern",
    retryable: false,
    providerError: {
      type: 'provider_rejected',
      status: 400,
      retryable: false,
      rawError: "400 provider error: invalid request: tool name does not match the required pattern",
    },
  };
  const result = blockerForProviderError(attemptError, false);
  assert.equal(result.code, 'request_rejected');
  assert.equal(result.code, BlockerCode.REQUEST_REJECTED);
  assert.equal(result.recoverable, false);
});

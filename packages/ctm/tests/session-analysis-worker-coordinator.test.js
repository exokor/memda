'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSessionAnalysisWorkerCoordinator,
  normalizeSessionAnalysisWorkerResult,
  summarizeSessionAnalysisShadowComparison,
} = require('../lib/session-analysis-worker-coordinator');

function result(generation, candidates = []) {
  return {
    generation,
    candidates,
    cachedCount: 0,
    scannedFiles: 1000,
    skippedByReason: {},
    sessionInventoryArtifact: {
      schemaVersion: 1,
      path: `/tmp/session-analysis-inventory-${generation}.json`,
      count: 1000,
      generation,
      byteLength: 10_000,
      complete: true,
    },
  };
}

test('runtime coordinator reports worker failures and defers without fallback', async () => {
  const reported = [];
  const coordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: async () => { throw Object.assign(new Error('worker crashed'), { code: 'WORKER_EXIT' }); },
    reportError: (error, context) => reported.push({ error, context }),
  });
  const outcome = await coordinator.load({ tick: 1 });
  assert.deepEqual(outcome, { deferred: true, reason: 'WORKER_EXIT' });
  assert.equal(reported.length, 1);
  assert.equal(reported[0].error.message, 'worker crashed');
});

test('accepted input increments generation, aborts active request, and discards an ignored stale result', async () => {
  let resolveWorker;
  let receivedSignal;
  const coordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: (payload, options) => {
      assert.equal(payload.generation, 0);
      receivedSignal = options.signal;
      return new Promise((resolve) => { resolveWorker = resolve; });
    },
  });
  const loading = coordinator.load({ tick: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(coordinator.recordAcceptedInput(), 1);
  assert.equal(receivedSignal.aborted, true);
  resolveWorker(result(0));
  assert.deepEqual(await loading, { deferred: true, reason: 'stale-generation' });
});

test('coordinator exposes generation ownership after candidate selection has completed', async () => {
  const coordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: async (payload) => result(payload.generation),
  });

  const selected = await coordinator.load({ tick: 1 });
  assert.equal(coordinator.isCurrentGeneration(selected.generation), true);
  const generationSignal = coordinator.signalForGeneration(selected.generation);
  assert.equal(generationSignal.aborted, false);
  coordinator.recordAcceptedInput();
  assert.equal(generationSignal.aborted, true);
  assert.equal(coordinator.isCurrentGeneration(selected.generation), false);
  assert.equal(coordinator.isCurrentGeneration(coordinator.getGeneration()), true);
  assert.equal(coordinator.signalForGeneration(selected.generation), null);
});

test('coordinator treats expected cancellation as observable defer without error report', async () => {
  const reported = [];
  const coordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: (_payload, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'ABORT_ERR' }));
      }, { once: true });
    }),
    reportError: (error) => reported.push(error),
  });
  const loading = coordinator.load({});
  await new Promise((resolve) => setImmediate(resolve));
  coordinator.recordAcceptedInput();
  assert.deepEqual(await loading, { deferred: true, reason: 'candidate-request-cancelled' });
  assert.equal(reported.length, 0);
});

test('shadow comparison is surfaced as an observable worker event and remains default-off', async () => {
  const events = [];
  const coordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: async (payload) => ({
      ...result(payload.generation),
      shadowComparison: {
        status: 'agreement', primaryCount: 0, referenceCount: 0,
        missingFromPrimary: [], unexpectedInPrimary: [],
      },
    }),
    onEvent: (event) => events.push(event),
  });
  const outcome = await coordinator.load({ shadow: false });
  assert.equal(outcome.shadowComparison.status, 'agreement');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'shadow-comparison');

  let calls = 0;
  const disabled = createSessionAnalysisWorkerCoordinator({
    enabled: false,
    runWorker: async () => { calls += 1; },
  });
  assert.deepEqual(await disabled.load({}), { deferred: true, reason: 'worker-v2-disabled' });
  assert.equal(calls, 0);
});

test('shadow-only rollout runs the worker without inventory and always returns an observable defer', async () => {
  const events = [];
  const calls = [];
  const coordinator = createSessionAnalysisWorkerCoordinator({
    enabled: false,
    shadowEnabled: true,
    runWorker: async (payload) => {
      calls.push(payload);
      return {
        generation: payload.generation,
        candidates: [],
        cachedCount: 3,
        scannedFiles: 1000,
        sessionCount: 1000,
        skippedByReason: {},
        shadowComparison: {
          status: 'mismatch', primaryCount: 0, referenceCount: 1,
          missingFromPrimary: ['legacy-only'], unexpectedInPrimary: [],
        },
      };
    },
    onEvent: (event) => events.push(event),
  });

  const outcome = await coordinator.load({ inventoryArtifactDir: '/must/not/be/used' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shadow, true);
  assert.equal(calls[0].includeInventory, false);
  assert.equal('inventoryArtifactDir' in calls[0], false);
  assert.deepEqual(outcome, {
    deferred: true,
    reason: 'shadow-only',
    shadowComparison: calls.length && events[0].comparison,
  });
  assert.equal(events[0].type, 'shadow-comparison');
});

test('main result normalization preserves the bounded candidate array and rejects full inventories', () => {
  const candidates = Array.from({ length: 25 }, (_, index) => ({
    sessionId: `session-${index}`,
    analysisInput: `ID: session-${index}`,
  }));
  const input = result(4, candidates);
  const normalized = normalizeSessionAnalysisWorkerResult(input);
  assert.equal(normalized.candidates, candidates, 'bounded candidate array is not rebuilt');
  assert.throws(
    () => normalizeSessionAnalysisWorkerResult({ ...input, candidates: [...candidates, {}] }),
    (error) => error?.code === 'CTM_ANALYSIS_WORKER_RESULT_INVALID',
  );
  assert.throws(
    () => normalizeSessionAnalysisWorkerResult({ ...input, currentSessionIds: ['must-not-cross-main'] }),
    (error) => error?.code === 'CTM_ANALYSIS_WORKER_RESULT_INVALID',
  );
});

test('shadow log summary exposes bounded category counts without session IDs or content', () => {
  const summary = summarizeSessionAnalysisShadowComparison({
    status: 'mismatch',
    primaryCount: 4,
    referenceCount: 3,
    missingFromPrimary: ['private-missing-a', 'private-missing-b'],
    unexpectedInPrimary: ['private-unexpected'],
    referenceParseErrors: 2,
  });
  assert.deepEqual(summary, {
    status: 'mismatch',
    primaryCount: 4,
    referenceCount: 3,
    missingFromPrimaryCount: 2,
    unexpectedInPrimaryCount: 1,
    referenceParseErrors: 2,
  });
  assert.doesNotMatch(JSON.stringify(summary), /private-|sessionId|content/);
});

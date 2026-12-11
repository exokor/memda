'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { orchestrateScheduledAnalysisTick } = require('../lib/session-analysis-scheduled-flow');
const { createSessionAnalysisWorkerCoordinator } = require('../lib/session-analysis-worker-coordinator');

function completeSelection(count = 25) {
  const candidates = Array.from({ length: count }, (_, index) => ({ sessionId: `s-${index}` }));
  return {
    generation: 4,
    candidates,
    cachedCount: 7,
    sessionInventoryArtifact: {
      schemaVersion: 1,
      path: '/tmp/session-analysis-inventory-4.json',
      count: 1000,
      generation: 4,
      byteLength: 20_000,
      complete: true,
    },
  };
}

test('deferred scheduled selections never invoke legacy scan, stale deletion, LLM, or upsert', async () => {
  for (const reason of ['worker-v2-disabled', 'WORKER_EXIT', 'stale-generation', 'shadow-only']) {
    const calls = { scan: 0, stale: 0, llm: 0, upsert: 0 };
    const outcome = await orchestrateScheduledAnalysisTick({
      loadSelection: async () => ({ deferred: true, reason }),
      legacyScan: () => { calls.scan += 1; },
      deleteStale: async () => { calls.stale += 1; },
      analyzeCandidates: async () => { calls.llm += 1; calls.upsert += 1; },
    });
    assert.deepEqual(outcome, { deferred: true, reason });
    assert.deepEqual(calls, { scan: 0, stale: 0, llm: 0, upsert: 0 });
  }
});

test('successful scheduled composition applies one complete artifact and at most 25 candidates', async () => {
  const selection = completeSelection();
  const calls = [];
  const outcome = await orchestrateScheduledAnalysisTick({
    loadSelection: async () => selection,
    deleteStale: async (artifact) => {
      calls.push(['stale', artifact]);
      return { removed: 2 };
    },
    analyzeCandidates: async (candidates, selected) => {
      calls.push(['analysis', candidates, selected]);
      return { analyzedCount: candidates.length };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1], selection.sessionInventoryArtifact);
  assert.equal(calls[1][1], selection.candidates);
  assert.equal(outcome.analyzedCount, 25);
  assert.equal(outcome.removed, 2);
  assert.equal(outcome.selection, selection);

  for (const invalid of [
    completeSelection(26),
    { ...completeSelection(1), sessionInventoryArtifact: { ...completeSelection(1).sessionInventoryArtifact, complete: false } },
  ]) {
    await assert.rejects(orchestrateScheduledAnalysisTick({
      loadSelection: async () => invalid,
      deleteStale: async () => { throw new Error('must reject before stale delete'); },
      analyzeCandidates: async () => { throw new Error('must reject before analysis'); },
    }), (error) => error?.code === 'CTM_ANALYSIS_SCHEDULED_SELECTION_INVALID');
  }
});

test('accepted input while stale deletion is awaited defers before candidate analysis', async () => {
  let releaseDelete;
  let markDeleteStarted;
  const deleteStarted = new Promise((resolve) => { markDeleteStarted = resolve; });
  const deleteReleased = new Promise((resolve) => { releaseDelete = resolve; });
  const coordinator = createSessionAnalysisWorkerCoordinator({
    runWorker: async (payload) => ({
      ...completeSelection(1),
      generation: payload.generation,
      sessionInventoryArtifact: {
        ...completeSelection(1).sessionInventoryArtifact,
        generation: payload.generation,
      },
    }),
  });
  let analyzed = 0;
  let upserted = 0;

  const running = orchestrateScheduledAnalysisTick({
    loadSelection: () => coordinator.load({ tick: 1 }),
    isCurrentGeneration: (generation) => coordinator.isCurrentGeneration(generation),
    deleteStale: async () => {
      markDeleteStarted();
      await deleteReleased;
      return { removed: 1 };
    },
    analyzeCandidates: async () => {
      analyzed += 1;
      upserted += 1;
      return { analyzedCount: 1 };
    },
  });

  await deleteStarted;
  coordinator.recordAcceptedInput();
  releaseDelete();

  assert.deepEqual(await running, { deferred: true, reason: 'stale-generation' });
  assert.equal(analyzed, 0);
  assert.equal(upserted, 0);
});

test('a stale-generation signal from candidate analysis becomes an observable defer', async () => {
  const staleError = Object.assign(new Error('new input arrived while LLM was pending'), {
    code: 'CTM_ANALYSIS_STALE_GENERATION',
  });
  const outcome = await orchestrateScheduledAnalysisTick({
    loadSelection: async () => completeSelection(1),
    isCurrentGeneration: () => true,
    deleteStale: async () => ({ removed: 0 }),
    analyzeCandidates: async () => { throw staleError; },
  });
  assert.deepEqual(outcome, { deferred: true, reason: 'stale-generation' });
});

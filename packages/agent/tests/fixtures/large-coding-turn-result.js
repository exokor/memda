'use strict';

const LARGE_FIELD_BYTES = 1_300_000;

function buildLargeCodingTurnResult(overrides = {}) {
  return {
    reply: 'finished',
    output: 'finished',
    messageId: 'message-fixture',
    model: 'fixture-model',
    provider: 'fixture-provider',
    latencyMs: 42,
    latencyBreakdown: { providerMs: 40, finalizeMs: 2 },
    tokens: { input: 10, output: 5 },
    cost: 0.01,
    completion: { status: 'changed' },
    outcome: { status: 'changed' },
    runOutcome: 'verified',
    changedFiles: ['packages/agent/example.js'],
    codingRunId: 'coding-fixture-run',
    sessionId: 'fixture-session',
    runtimeMode: 'coding',
    resume: null,
    remediation: null,
    stderr: '',
    // The real response object always
    // sets these (coding-run-controller.js's runTurn), never `undefined` —
    // JSON.stringify silently drops undefined-valued keys, so a fixture that
    // omitted them would mask the SSE/JSON round trip while still passing
    // Object.keys() checks on the un-serialized object. Defaults here mirror
    // a successful, non-failed turn.
    failureKind: '',
    failureDetail: '',
    finalAnswerAuthor: null,
    hasAnswer: true,
    finalizationResult: {
      schemaVersion: 2,
      runId: 'coding-fixture-run',
      verdict: 'committed',
      summary: 'finished',
      objective: { contractVersion: 1, objectiveHash: 'fixture-objective', mode: 'mutation' },
      workspaceRevision: 1,
      changedFiles: ['packages/agent/example.js'],
      verification: null,
      claimResults: [],
      evidenceRefs: [],
      remainingWork: [],
      error: null,
      metadata: { source: 'fixture' },
    },
    agentRun: { authorityMode: 'typed-authoritative', finalization: { verdict: 'committed' } },
    log: [{ output: 'l'.repeat(LARGE_FIELD_BYTES) }],
    toolCalls: [{ result: 't'.repeat(LARGE_FIELD_BYTES) }],
    contextSnapshot: { transcript: 'c'.repeat(LARGE_FIELD_BYTES) },
    ...overrides,
  };
}

module.exports = { LARGE_FIELD_BYTES, buildLargeCodingTurnResult };

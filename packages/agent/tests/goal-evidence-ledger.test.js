'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { parseObjectiveContract } = require('../coding/goal/objective-contract');
const {
  createGoalState,
  createAttemptResult,
  GoalStatus,
  GoalPhase,
  AttemptStopKind,
  GoalVerdictAction,
} = require('../coding/goal/goal-state');
const { createFinalizationFromGoalEvaluation, evaluateGoalCompletion } = require('../coding/goal/completion-evaluator');
const completionAudit = require('../coding/completion-audit');

let evidenceApi = {};
try {
  evidenceApi = require('../coding/goal/evidence-ledger');
} catch (error) {
  if (error?.code !== 'MODULE_NOT_FOUND') throw error;
}

function contract() {
  const objectiveText = 'Update src/app.js. Run npm test. Review src/app.js. Read README.md.';
  const requirement = (requirementId, text, kind, proofPolicy) => ({
    requirementId,
    text,
    source: 'user',
    sourceSpan: {
      start: objectiveText.indexOf(text),
      end: objectiveText.indexOf(text) + text.length,
    },
    kind,
    proofPolicy,
  });
  return parseObjectiveContract({
    contractVersion: 3,
    objectiveText,
    mode: 'mixed',
    requirements: [
      requirement('req_edit', 'Update src/app.js', 'deliverable', 'artifact'),
      requirement('req_test', 'Run npm test', 'verification', 'runtime_check'),
      requirement('req_review', 'Review src/app.js', 'verification', 'runtime_check'),
      requirement('req_read', 'Read README.md', 'behavior', 'read_evidence'),
    ],
    residualText: [],
    explicitVerificationCommands: [{
      command: 'npm test',
      cwdHint: 'pkg',
      requirementId: 'req_test',
    }],
    createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'input-1' },
  });
}

function attempt(overrides = {}) {
  return {
    goalId: 'goal-1',
    attemptNo: 2,
    providerRunId: 'provider-run-2',
    candidateAnswer: { text: 'Everything is complete.', transcriptRef: 'transcript:answer' },
    modelTodos: [{ text: 'all done', status: 'completed' }],
    toolEvents: [],
    emittedEvents: [],
    ...overrides,
  };
}

test('evidence module exposes the durable normalization API', () => {
  assert.equal(typeof evidenceApi.normalizeAttemptEvidence, 'function');
  assert.equal(typeof evidenceApi.EvidenceLedger, 'function');
  assert.equal(typeof evidenceApi.EvidenceSourceConflictError, 'function');
});

test('normalizes edit, exact test, trusted review, and read facts with explicit provenance', () => {
  const objective = contract();
  const facts = evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: 11,
    attempt: attempt({
      toolEvents: [
        {
          sourceEventId: 'provider-run-2:edit:1',
          type: 'tool_pair',
          toolCallId: 'edit-1',
          toolName: 'write_file',
          input: { file_path: 'src/app.js', content: 'module.exports = 1;\n' },
          result: { toolCallId: 'edit-1', ok: true, result: { bytes: 20 } },
        },
        {
          sourceEventId: 'provider-run-2:test:1',
          type: 'tool_pair',
          toolCallId: 'test-1',
          toolName: 'run_shell',
          input: { command: 'npm test', cwd: '/repo/pkg' },
          result: { toolCallId: 'test-1', ok: true, exitCode: 0, stdout: '42 passing\n' },
        },
        {
          sourceEventId: 'provider-run-2:read:1',
          type: 'tool_pair',
          toolCallId: 'read-1',
          toolName: 'read_file',
          input: { file_path: 'README.md' },
          result: { toolCallId: 'read-1', ok: true, result: { bytes: 120 } },
        },
      ],
      emittedEvents: [{
        sourceEventId: 'review-gate:2',
        type: 'review_completed',
        passed: true,
        transcriptRef: 'review:2',
        subject: { files: ['src/app.js'], reviewer: 'code-review' },
      }],
    }),
    requirementBindings: {
      'provider-run-2:edit:1': ['req_edit'],
      'provider-run-2:read:1': ['req_read'],
      'review-gate:2': ['req_review'],
    },
    trustedEmittedEventIds: ['review-gate:2'],
  });

  assert.deepEqual(facts.map(({ kind, authority, requirementIds, result }) => ({
    kind, authority, requirementIds, result,
  })), [
    { kind: 'artifact', authority: 'authoritative', requirementIds: ['req_edit'], result: 'observed' },
    { kind: 'runtime_check', authority: 'authoritative', requirementIds: ['req_test'], result: 'passed' },
    { kind: 'read_evidence', authority: 'authoritative', requirementIds: ['req_read'], result: 'observed' },
    { kind: 'runtime_check', authority: 'authoritative', requirementIds: ['req_review'], result: 'passed' },
  ]);
  for (const fact of facts) {
    assert.match(fact.evidenceId, /^evidence_[0-9a-f]{24}$/);
    assert.match(fact.digest, /^[0-9a-f]{64}$/);
    assert.equal(fact.workspaceRevision, 11);
    assert.equal(fact.subject.provenance.goalId, 'goal-1');
    assert.equal(fact.subject.provenance.attemptNo, 2);
    assert.equal(fact.subject.provenance.providerRunId, 'provider-run-2');
    assert.equal(fact.subject.provenance.contractVersion, 3);
    assert.equal(fact.subject.provenance.objectiveHash, objective.objectiveHash);
    assert.equal(fact.subject.provenance.sourceEventId, fact.sourceEventId);
    assert.ok(fact.transcriptRef);
    assert.equal(Object.isFrozen(fact), true);
  }
});

test('normalization is deterministic and exact-command binding cannot be widened by similar shell prose', () => {
  const input = {
    contract: contract(),
    workspaceRevision: 12,
    attempt: attempt({
      toolEvents: [{
        sourceEventId: 'shell:similar',
        type: 'tool_pair',
        toolCallId: 'shell-1',
        toolName: 'run_shell',
        input: { command: 'npm test -- --runInBand', cwd: '/repo/pkg' },
        result: { toolCallId: 'shell-1', ok: true, exitCode: 0 },
      }],
    }),
  };
  const first = evidenceApi.normalizeAttemptEvidence(input);
  const second = evidenceApi.normalizeAttemptEvidence(input);
  assert.deepEqual(second, first);
  assert.equal(first.length, 1);
  assert.equal(first[0].authority, 'informative');
  assert.deepEqual(first[0].requirementIds, []);
});

test('model prose, todos, unpaired calls, and untrusted emitted evidence cannot manufacture authority', () => {
  const facts = evidenceApi.normalizeAttemptEvidence({
    contract: contract(),
    workspaceRevision: 4,
    attempt: attempt({
      candidateAnswer: { text: 'npm test passed and every requirement is met.', transcriptRef: 'answer:lie' },
      modelTodos: [{ text: 'Run npm test', status: 'completed' }],
      toolEvents: [{
        sourceEventId: 'call:no-result',
        type: 'tool_call',
        toolCallId: 'test-missing',
        toolName: 'run_shell',
        input: { command: 'npm test', cwd: '/repo/pkg' },
        result: null,
      }],
      emittedEvents: [{
        sourceEventId: 'model:fake-evidence',
        type: 'review_completed',
        passed: true,
        requirementIds: ['req_test'],
      }],
    }),
  });
  assert.deepEqual(facts, []);
});

test('read-only facts remain distinct and never become edit or runtime-test evidence', () => {
  const facts = evidenceApi.normalizeAttemptEvidence({
    contract: contract(),
    workspaceRevision: 8,
    attempt: attempt({
      toolEvents: [{
        sourceEventId: 'read:only',
        type: 'tool_pair',
        toolCallId: 'read-only',
        toolName: 'read_file',
        input: { file_path: 'README.md' },
        result: { toolCallId: 'read-only', ok: true, result: { contentDigest: 'abc' } },
      }],
    }),
    requirementBindings: { 'read:only': ['req_read'] },
  });
  assert.equal(facts.length, 1);
  assert.equal(facts[0].kind, 'read_evidence');
  assert.equal(facts[0].result, 'observed');
  assert.deepEqual(facts[0].subject.paths, ['README.md']);
});

test('duplicate source events are suppressed and conflicting reuse fails closed', () => {
  const normalized = evidenceApi.normalizeAttemptEvidence({
    contract: contract(),
    workspaceRevision: 8,
    attempt: attempt({
      toolEvents: [{
        sourceEventId: 'read:dedupe',
        type: 'tool_pair',
        toolCallId: 'read-dedupe',
        toolName: 'read_file',
        input: { file_path: 'README.md' },
        result: { toolCallId: 'read-dedupe', ok: true, result: { bytes: 10 } },
      }],
    }),
    requirementBindings: { 'read:dedupe': ['req_read'] },
  });
  const ledger = new evidenceApi.EvidenceLedger();
  assert.equal(ledger.append(normalized[0]).status, 'inserted');
  assert.equal(ledger.append(structuredClone(normalized[0])).status, 'duplicate');
  assert.equal(ledger.snapshot().length, 1);

  const conflict = structuredClone(normalized[0]);
  conflict.digest = 'f'.repeat(64);
  assert.throws(
    () => ledger.append(conflict),
    (error) => error instanceof evidenceApi.EvidenceSourceConflictError
      && error.sourceEventId === 'read:dedupe'
  );
});

test('unknown requirement bindings and malformed durable provenance fail closed', () => {
  const objective = contract();
  assert.throws(() => evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: 1,
    attempt: attempt({ toolEvents: [{
      sourceEventId: 'read:bad-binding',
      type: 'tool_pair',
      toolCallId: 'read-bad',
      toolName: 'read_file',
      input: { file_path: 'README.md' },
      result: { toolCallId: 'read-bad', ok: true },
    }] }),
    requirementBindings: { 'read:bad-binding': ['req_missing'] },
  }), /unknown requirement/i);
});

test('completion accepts matching durable objective provenance and rejects stale or malformed bindings', () => {
  const objectiveText = 'Read README.md';
  const objective = parseObjectiveContract({
    contractVersion: 4,
    objectiveText,
    mode: 'read_only',
    requirements: [{
      requirementId: 'req_read', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'behavior',
      proofPolicy: 'read_evidence',
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const durableEvidence = evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: 6,
    attempt: attempt({
      goalId: 'goal-provenance',
      toolEvents: [{
        sourceEventId: 'read:provenance', type: 'tool_pair', toolCallId: 'read',
        toolName: 'read_file', input: { file_path: 'README.md' },
        result: { toolCallId: 'read', ok: true },
      }],
    }),
    requirementBindings: { 'read:provenance': ['req_read'] },
  });
  const evaluatorInput = {
    goal: createGoalState({
      goalId: 'goal-provenance', status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING,
      contractVersion: 4, version: 2,
    }),
    contract: objective,
    durableEvidence: { goalId: 'goal-provenance', records: durableEvidence },
    revision: 6,
    attempt: createAttemptResult({
      goalId: 'goal-provenance', attemptNo: 2, providerRunId: 'provider-run-2',
      stopKind: AttemptStopKind.NO_TOOL_ANSWER,
      candidateAnswer: { text: 'Read complete.', transcriptRef: 'transcript:answer' },
      toolEvents: [], changedFiles: [], usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      modelTodos: [], modelTransitionProposal: 'complete', modelBlockerText: null,
    }),
    verification: null,
    finalizationFacts: {
      acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
      reviewGate: { required: false, passed: false },
      pendingApprovalIds: [], pendingUserInputIds: [],
    },
    blockers: [],
  };
  assert.equal(evaluateGoalCompletion(evaluatorInput).action, GoalVerdictAction.COMPLETE);
  const finalization = createFinalizationFromGoalEvaluation(evaluatorInput, { runId: 'run-provenance' });
  assert.equal(finalization.verdict, 'committed');
  assert.equal(finalization.schemaVersion, 2);
  assert.deepEqual(finalization.claimResults[0].evidenceIds, [durableEvidence[0].evidenceId]);
  assert.equal(finalization.evidenceRefs[0].digest, durableEvidence[0].digest);

  const stale = structuredClone(durableEvidence);
  stale[0].subject.provenance.contractVersion = 3;
  assert.equal(evaluateGoalCompletion({
    ...evaluatorInput,
    durableEvidence: { goalId: 'goal-provenance', records: stale },
  }).action, GoalVerdictAction.CONTINUE);
  const blocked = createFinalizationFromGoalEvaluation({
    ...evaluatorInput,
    durableEvidence: { goalId: 'goal-provenance', records: stale },
  }, { runId: 'run-stale' });
  assert.equal(blocked.verdict, 'blocked');
  assert.deepEqual(blocked.remainingWork, ['Read README.md']);

  const malformed = structuredClone(durableEvidence);
  malformed[0].subject.provenance.objectiveHash = '';
  assert.throws(() => evaluateGoalCompletion({
    ...evaluatorInput,
    durableEvidence: { goalId: 'goal-provenance', records: malformed },
  }), /objectiveHash/i);
});

test('durable completion audit consumes the immutable contract and persisted evidence but never proposes success', () => {
  assert.equal(typeof completionAudit.auditDurableCompletion, 'function');
  const objectiveText = 'Read README.md';
  const objective = parseObjectiveContract({
    contractVersion: 2,
    objectiveText,
    mode: 'read_only',
    requirements: [{
      requirementId: 'req_read', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'behavior',
      proofPolicy: 'read_evidence',
    }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const evidence = evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: 9,
    attempt: attempt({ toolEvents: [{
      sourceEventId: 'read:audit', type: 'tool_pair', toolCallId: 'read-audit',
      toolName: 'read_file', input: { file_path: 'README.md' },
      result: { toolCallId: 'read-audit', ok: true },
    }] }),
    requirementBindings: { 'read:audit': ['req_read'] },
  });
  const ready = completionAudit.auditDurableCompletion({
    goalId: 'goal-1',
    contract: objective,
    durableEvidence: { goalId: 'goal-1', records: evidence },
    workspaceRevision: 9,
  });
  assert.deepEqual(ready, {
    action: 'continue',
    reason: 'requires_completion_evaluator',
    contractVersion: 2,
    workspaceRevision: 9,
    unsatisfiedRequirementIds: [],
    evidenceIds: [evidence[0].evidenceId],
  });
  assert.notEqual(ready.action, 'complete');
  assert.notEqual(ready.ok, true);

  const noProgress = completionAudit.auditDurableCompletion({
    goalId: 'goal-1',
    contract: objective,
    durableEvidence: { goalId: 'goal-1', records: [] },
    workspaceRevision: 9,
    noProgress: true,
  });
  assert.equal(noProgress.action, 'block');
  assert.equal(noProgress.reason, 'no_progress');
  assert.deepEqual(noProgress.unsatisfiedRequirementIds, ['req_read']);
  assert.notEqual(noProgress.action, 'complete');
});

test('durable completion requires an evidence envelope and rejects legacy or unprovenanced records', () => {
  const objectiveText = 'Read README.md';
  const objective = parseObjectiveContract({
    contractVersion: 5,
    objectiveText,
    mode: 'read_only',
    requirements: [{
      requirementId: 'req_read', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'behavior',
      proofPolicy: 'read_evidence',
    }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const base = {
    goal: createGoalState({
      goalId: 'goal-envelope', status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING,
      contractVersion: 5, version: 2,
    }),
    contract: objective,
    revision: 3,
    attempt: createAttemptResult({
      goalId: 'goal-envelope', attemptNo: 1, providerRunId: 'run-envelope',
      stopKind: AttemptStopKind.NO_TOOL_ANSWER,
      candidateAnswer: { text: 'Done.', transcriptRef: 'transcript:envelope' },
      toolEvents: [], changedFiles: [], usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      modelTodos: [], modelTransitionProposal: 'complete', modelBlockerText: null,
    }),
    verification: null,
    finalizationFacts: {
      acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
      reviewGate: { required: false, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
    },
    blockers: [],
  };
  const legacy = [{
    evidenceId: 'legacy-read', kind: 'read_evidence', authority: 'authoritative',
    requirementIds: ['req_read'], workspaceRevision: 3, result: 'observed',
  }];
  assert.throws(() => evaluateGoalCompletion({ ...base, evidence: legacy }), /durableEvidence/i);
  assert.throws(() => evaluateGoalCompletion({ ...base }), /durableEvidence/i);
  assert.throws(() => evaluateGoalCompletion({
    ...base,
    durableEvidence: { goalId: 'goal-envelope', records: legacy },
  }), /provenance|durable|goalId/i);
});

test('cross-goal evidence cannot complete even with the same objective, version, revision, and requirement', () => {
  const objectiveText = 'Read README.md';
  const objective = parseObjectiveContract({
    contractVersion: 2,
    objectiveText,
    mode: 'read_only',
    requirements: [{
      requirementId: 'req_read', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'behavior',
      proofPolicy: 'read_evidence',
    }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const foreign = evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: 7,
    attempt: attempt({
      goalId: 'goal-foreign',
      toolEvents: [{
        sourceEventId: 'read:foreign', type: 'tool_pair', toolCallId: 'read-foreign',
        toolName: 'read_file', input: { file_path: 'README.md' },
        result: { toolCallId: 'read-foreign', ok: true, result: { content: 'same' } },
      }],
    }),
    requirementBindings: { 'read:foreign': ['req_read'] },
  });
  const input = {
    goal: createGoalState({
      goalId: 'goal-local', status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING,
      contractVersion: 2, version: 3,
    }),
    contract: objective,
    durableEvidence: { goalId: 'goal-local', records: foreign },
    revision: 7,
    attempt: createAttemptResult({
      goalId: 'goal-local', attemptNo: 1, providerRunId: 'run-local',
      stopKind: AttemptStopKind.NO_TOOL_ANSWER,
      candidateAnswer: { text: 'Done.', transcriptRef: 'transcript:local' },
      toolEvents: [], changedFiles: [], usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      modelTodos: [], modelTransitionProposal: 'complete', modelBlockerText: null,
    }),
    verification: null,
    finalizationFacts: {
      acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
      reviewGate: { required: false, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
    },
    blockers: [],
  };
  assert.throws(() => evaluateGoalCompletion(input), /goalId|cross-goal/i);
  assert.throws(() => evaluateGoalCompletion({
    ...input,
    durableEvidence: { goalId: 'goal-foreign', records: foreign },
  }), /goalId|cross-goal/i);
});

test('source conflict detection hashes exact raw edit/read/shell payloads, including binary and large bytes', () => {
  const objective = contract();
  const cases = [{
    name: 'edit bytes',
    requirementBindings: { 'source:edit': ['req_edit'] },
    first: {
      sourceEventId: 'source:edit', type: 'tool_pair', toolCallId: 'edit', toolName: 'write_file',
      input: { file_path: 'src/app.js', content: Buffer.alloc(256 * 1024, 0x61) },
      result: { toolCallId: 'edit', ok: true, result: { bytes: 256 * 1024 } },
    },
    second: {
      sourceEventId: 'source:edit', type: 'tool_pair', toolCallId: 'edit', toolName: 'write_file',
      input: { file_path: 'src/app.js', content: Buffer.alloc(256 * 1024, 0x62) },
      result: { toolCallId: 'edit', ok: true, result: { bytes: 256 * 1024 } },
    },
  }, {
    name: 'read result bytes',
    requirementBindings: { 'source:read': ['req_read'] },
    first: {
      sourceEventId: 'source:read', type: 'tool_pair', toolCallId: 'read', toolName: 'read_file',
      input: { file_path: 'README.md' },
      result: { toolCallId: 'read', ok: true, result: { content: Buffer.from([0, 1, 2, 255]) } },
    },
    second: {
      sourceEventId: 'source:read', type: 'tool_pair', toolCallId: 'read', toolName: 'read_file',
      input: { file_path: 'README.md' },
      result: { toolCallId: 'read', ok: true, result: { content: Buffer.from([0, 1, 3, 255]) } },
    },
  }, {
    name: 'read result digest',
    requirementBindings: { 'source:read-digest': ['req_read'] },
    first: {
      sourceEventId: 'source:read-digest', type: 'tool_pair', toolCallId: 'read-digest', toolName: 'read_file',
      input: { file_path: 'README.md' },
      result: { toolCallId: 'read-digest', ok: true, result: { contentDigest: 'a'.repeat(64) } },
    },
    second: {
      sourceEventId: 'source:read-digest', type: 'tool_pair', toolCallId: 'read-digest', toolName: 'read_file',
      input: { file_path: 'README.md' },
      result: { toolCallId: 'read-digest', ok: true, result: { contentDigest: 'b'.repeat(64) } },
    },
  }, {
    name: 'shell output',
    requirementBindings: {},
    first: {
      sourceEventId: 'source:shell', type: 'tool_pair', toolCallId: 'shell', toolName: 'run_shell',
      input: { command: 'npm test', cwd: '/repo/pkg' },
      result: { toolCallId: 'shell', ok: true, exitCode: 0, stdout: '42 passing\n' },
    },
    second: {
      sourceEventId: 'source:shell', type: 'tool_pair', toolCallId: 'shell', toolName: 'run_shell',
      input: { command: 'npm test', cwd: '/repo/pkg' },
      result: { toolCallId: 'shell', ok: true, exitCode: 0, stdout: '41 passing\n1 skipped\n' },
    },
  }, {
    name: 'shell exit status',
    requirementBindings: {},
    first: {
      sourceEventId: 'source:shell-exit', type: 'tool_pair', toolCallId: 'shell-exit', toolName: 'run_shell',
      input: { command: 'npm test', cwd: '/repo/pkg' },
      result: { toolCallId: 'shell-exit', ok: true, exitCode: 0, stdout: 'done\n' },
    },
    second: {
      sourceEventId: 'source:shell-exit', type: 'tool_pair', toolCallId: 'shell-exit', toolName: 'run_shell',
      input: { command: 'npm test', cwd: '/repo/pkg' },
      result: { toolCallId: 'shell-exit', ok: false, exitCode: 1, stdout: 'done\n' },
    },
  }];

  for (const scenario of cases) {
    const normalize = (event) => evidenceApi.normalizeAttemptEvidence({
      contract: objective,
      workspaceRevision: 13,
      attempt: attempt({ toolEvents: [event] }),
      requirementBindings: scenario.requirementBindings,
    })[0];
    const first = normalize(scenario.first);
    const exactReplay = normalize(structuredClone(scenario.first));
    const changed = normalize(scenario.second);
    assert.equal(first.subject.provenance.sourceDigest, exactReplay.subject.provenance.sourceDigest, scenario.name);
    assert.notEqual(first.subject.provenance.sourceDigest, changed.subject.provenance.sourceDigest, scenario.name);
    assert.equal(Object.hasOwn(first.subject, 'input'), false, 'raw input must not be persisted');
    assert.equal(Object.hasOwn(first.subject, 'result'), false, 'raw result must not be persisted');
    const ledger = new evidenceApi.EvidenceLedger();
    assert.equal(ledger.append(first).status, 'inserted');
    assert.equal(ledger.append(exactReplay).status, 'duplicate');
    assert.throws(() => ledger.append(changed), evidenceApi.EvidenceSourceConflictError, scenario.name);
    assert.throws(() => evidenceApi.normalizeAttemptEvidence({
      contract: objective,
      workspaceRevision: 13,
      attempt: attempt({ toolEvents: [scenario.first, scenario.second] }),
      requirementBindings: scenario.requirementBindings,
    }), evidenceApi.EvidenceSourceConflictError, `${scenario.name} raw event pair`);
  }
});

test('real nested tool wrappers fail closed on inner failures and require adequate success authority', () => {
  const objective = contract();
  const wrapper = ({ toolCallId, result, ok = true, truncated = false, error = null }) => ({
    toolCallId,
    name: toolCallId.startsWith('shell') ? 'run_shell' : 'tool',
    ok,
    result,
    envelope: {
      version: 1,
      ok,
      error,
      outputForModel: truncated
        ? { ok, truncated: true, bytes: 100_000, sha256: 'a'.repeat(64), preview: 'bounded' }
        : result,
      telemetry: { truncated, errorType: '', outputBytes: 100_000 },
    },
  });
  const cases = [{
    name: 'failed npm test overrides wrapper ok',
    toolName: 'run_shell',
    sourceEventId: 'nested:shell-failed',
    result: wrapper({
      toolCallId: 'shell-failed',
      result: { stdout: '1 failing\n', stderr: '', exitCode: 1 },
    }),
    expected: 'failed',
  }, {
    name: 'timeout overrides wrapper ok',
    toolName: 'run_shell',
    sourceEventId: 'nested:shell-timeout',
    result: wrapper({
      toolCallId: 'shell-timeout',
      result: { stdout: 'partial', exitCode: 124, timed_out: true, error: 'command timed out' },
    }),
    expected: 'failed',
  }, {
    name: 'signal and cancellation override wrapper ok',
    toolName: 'run_shell',
    sourceEventId: 'nested:shell-signal',
    result: wrapper({
      toolCallId: 'shell-signal',
      result: { stdout: '', stderr: '', signal: 'SIGTERM', cancelled: true },
    }),
    expected: 'failed',
  }, {
    name: 'truncated model envelope with retained raw result remains authoritative',
    toolName: 'run_shell',
    sourceEventId: 'nested:shell-truncated-full',
    result: wrapper({
      toolCallId: 'shell-truncated-full',
      result: { stdout: 'large structured output', stderr: '' },
      truncated: true,
    }),
    expected: 'passed',
  }, {
    name: 'truncated summary alone cannot prove verification',
    toolName: 'run_shell',
    sourceEventId: 'nested:shell-truncated-summary',
    result: {
      toolCallId: 'shell-truncated-summary',
      name: 'run_shell',
      ok: true,
      envelope: {
        version: 1,
        ok: true,
        outputForModel: {
          ok: true, truncated: true, bytes: 100_000, sha256: 'b'.repeat(64), preview: 'all tests pass',
        },
        telemetry: { truncated: true, errorType: '', outputBytes: 100_000 },
      },
    },
    expected: null,
  }, {
    name: 'partial edit failure overrides wrapper ok without relying on prose',
    toolName: 'write_file',
    sourceEventId: 'nested:edit-partial',
    result: wrapper({
      toolCallId: 'edit-partial',
      result: { edits_applied: 1, edits_failed: 1, first_failure_index: 1 },
    }),
    expected: 'failed',
  }, {
    name: 'nested read error overrides wrapper ok',
    toolName: 'read_file',
    sourceEventId: 'nested:read-error',
    result: wrapper({
      toolCallId: 'read-error',
      result: { error: { code: 'EACCES', message: 'permission denied' } },
    }),
    expected: 'failed',
  }, {
    name: 'clean nested shell success passes despite failure-looking stdout prose',
    toolName: 'run_shell',
    sourceEventId: 'nested:shell-clean',
    result: wrapper({
      toolCallId: 'shell-clean',
      result: { stdout: 'the string FAIL is fixture data', stderr: '' },
    }),
    expected: 'passed',
  }];

  for (const scenario of cases) {
    const records = evidenceApi.normalizeAttemptEvidence({
      contract: objective,
      workspaceRevision: 20,
      attempt: attempt({
        toolEvents: [{
          sourceEventId: scenario.sourceEventId,
          type: 'tool_pair',
          toolCallId: scenario.result.toolCallId,
          toolName: scenario.toolName,
          input: scenario.toolName === 'run_shell'
            ? { command: 'npm test', cwd: '/repo/pkg' }
            : { file_path: 'src/app.js' },
          result: scenario.result,
        }],
      }),
      requirementBindings: scenario.toolName === 'write_file'
        ? { [scenario.sourceEventId]: ['req_edit'] }
        : {},
    });
    if (scenario.expected == null) {
      assert.deepEqual(records, [], scenario.name);
    } else {
      assert.equal(records.length, 1, scenario.name);
      assert.equal(records[0].result, scenario.expected, scenario.name);
    }
  }
});

test('evidence ledger scopes source-event idempotency to a goal', () => {
  const objective = contract();
  const normalize = (goalId, content, sourceEventId = 'provider-shared:step:0:call:0') => evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: 21,
    attempt: attempt({
      goalId,
      toolEvents: [{
        sourceEventId,
        type: 'tool_pair', toolCallId: 'shared', toolName: 'write_file',
        input: { file_path: 'src/app.js', content },
        result: { toolCallId: 'shared', ok: true },
      }],
    }),
    requirementBindings: { [sourceEventId]: ['req_edit'] },
  })[0];
  const goalA = normalize('goal-a', 'a');
  const goalB = normalize('goal-b', 'b');
  const ledger = new evidenceApi.EvidenceLedger();
  assert.equal(ledger.append(goalA).status, 'inserted');
  assert.equal(ledger.append(goalB).status, 'inserted');
  assert.equal(ledger.append(structuredClone(goalA)).status, 'duplicate');
  assert.equal(ledger.snapshot().length, 2);
  const changedA = normalize('goal-a', 'changed');
  assert.throws(() => ledger.append(changedA), evidenceApi.EvidenceSourceConflictError);

  const delimiterSafe = new evidenceApi.EvidenceLedger();
  assert.equal(delimiterSafe.append(normalize('goal-a', 'a', 'provider\0tail')).status, 'inserted');
  assert.equal(delimiterSafe.append(normalize('goal-a\0provider', 'b', 'tail')).status, 'inserted');
  assert.equal(delimiterSafe.snapshot().length, 2, 'tuple identity must not collide on embedded delimiters');
});

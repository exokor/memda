'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createFinalizationResult,
  projectFinalizationResultV1,
} = require('../runtime/finalization-result');
const { parseObjectiveContract } = require('../coding/goal/objective-contract');
const { buildFinalizationReceipt } = require('../coding/finalization-service');

function contract({ mode = 'mutation', proofPolicy = 'artifact', text = 'Update app.js' } = {}) {
  return parseObjectiveContract({
    contractVersion: 1,
    objectiveText: text,
    mode,
    requirements: [{
      requirementId: 'req-1', text, source: 'user', sourceSpan: { start: 0, end: text.length },
      kind: mode === 'read_only' ? 'behavior' : 'deliverable', proofPolicy,
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'input-1' },
  });
}

function evidence({ kind, result = 'observed', revision = 2 } = {}) {
  return {
    evidenceId: 'evidence-1',
    kind,
    authority: 'authoritative',
    result,
    workspaceRevision: revision,
    requirementIds: ['req-1'],
    digest: 'a'.repeat(64),
    transcriptRef: 'transcript:run-1#evidence-1',
  };
}

function committed(objectiveContract, ref) {
  return createFinalizationResult({
    runId: 'run-1',
    verdict: 'committed',
    summary: 'Done.',
    objectiveContract,
    workspaceRevision: 2,
    claimResults: [{
      requirementId: 'req-1',
      proofPolicy: objectiveContract.requirements[0].proofPolicy,
      verdict: 'satisfied',
      reason: 'authoritative_current_evidence',
      evidenceIds: ref ? [ref.evidenceId] : [],
    }],
    evidenceRefs: ref ? [ref] : [],
  });
}

test('committed mutation requires current artifact evidence', () => {
  assert.throws(() => committed(contract(), null), /evidence/i);
});

test('committed result cannot exploit an empty objective contract', () => {
  const empty = parseObjectiveContract({
    contractVersion: 1, objectiveText: 'No mapped requirements', mode: 'read_only',
    requirements: [], residualText: ['No mapped requirements'], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  assert.throws(() => createFinalizationResult({
    runId: 'run-empty', verdict: 'committed', objectiveContract: empty,
    workspaceRevision: 0, claimResults: [], evidenceRefs: [],
  }), /residual objective text|current objective requirement/);
});

test('failed runtime verification cannot back a committed claim', () => {
  const objective = contract({ proofPolicy: 'runtime_check', text: 'Run npm test' });
  assert.throws(() => committed(objective, evidence({ kind: 'runtime_check', result: 'failed' })), /positive evidence/i);
});

test('localhost success claim requires a successful current runtime check', () => {
  const objective = contract({ proofPolicy: 'runtime_check', text: 'Verify localhost is reachable' });
  assert.throws(() => committed(objective, evidence({ kind: 'runtime_check', result: 'observed' })), /positive evidence/i);
});

test('failed fetch cannot be presented as reviewed read evidence', () => {
  const objective = contract({ mode: 'read_only', proofPolicy: 'read_evidence', text: 'Review the referenced page' });
  assert.throws(() => committed(objective, evidence({ kind: 'read_evidence', result: 'failed' })), /positive evidence/i);
});

test('evidence from before a later edit is stale and cannot commit', () => {
  const objective = contract({ proofPolicy: 'runtime_check', text: 'Run npm test' });
  assert.throws(() => committed(objective, evidence({ kind: 'runtime_check', result: 'passed', revision: 1 })), /current workspace revision/i);
});

test('read-only objective commits with fresh authoritative read evidence', () => {
  const objective = contract({ mode: 'read_only', proofPolicy: 'read_evidence', text: 'Read README.md' });
  const result = committed(objective, evidence({ kind: 'read_evidence', result: 'observed' }));
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.verdict, 'committed');
  assert.deepEqual(result.claimResults[0].evidenceIds, ['evidence-1']);
  assert.equal(result.evidenceRefs[0].workspaceRevision, 2);
  assert.equal(projectFinalizationResultV1(result).schemaVersion, 1);
});

test('blocked result is first-class and carries explicit remaining work', () => {
  const result = createFinalizationResult({
    runId: 'run-blocked', verdict: 'blocked', summary: 'Access required.',
    remainingWork: ['grant access', 'retry the read'],
  });
  assert.deepEqual(result.remainingWork, ['grant access', 'retry the read']);
  assert.throws(() => createFinalizationResult({ runId: 'run-bad-block', verdict: 'blocked' }), /remainingWork/);
});

test('finalization service cannot turn a green legacy report into committed without proof claims', () => {
  const objective = contract();
  assert.throws(() => buildFinalizationReceipt({
    runId: 'run-report', report: { success: true, files_changed: ['app.js'], gates: [] },
    objectiveContract: objective, workspaceRevision: 2,
  }), /claim|evidence/i);
  const blocked = buildFinalizationReceipt({
    runId: 'run-report-blocked',
    report: { success: false, blockers: [{ name: 'verification', detail: 'npm test failed' }], gates: [] },
  });
  assert.equal(blocked.verdict, 'blocked');
  assert.deepEqual(blocked.remainingWork, ['npm test failed']);
});

test('FinalizationResult rejects prototype-pollution keys in compatibility metadata', () => {
  const metadata = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(() => createFinalizationResult({
    runId: 'run-metadata', verdict: 'failed', metadata,
  }), /unsafe key/);
  assert.equal({}.polluted, undefined);
});

'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createOrdinaryFinalizationResult } = require('../coding/ordinary-finalization-adapter');
const { createObjectiveContractForRequest, parseObjectiveContract } = require('../coding/goal/objective-contract');
const { projectFinalizationResultV1 } = require('../runtime/finalization-result');

function objective(text, request = {}) {
  return createObjectiveContractForRequest({
    objectiveText: text, sessionId: 'session-1', runtimeTurnId: 'run-1', request,
  });
}

function input(overrides = {}) {
  return {
    runId: 'run-1',
    objectiveContract: objective('Update app.js'),
    result: { changedFiles: [], log: [], finalization: null },
    outcome: { success: true, status: 'read_only_answer', reason: 'answer_delivered', changedFiles: [] },
    summary: 'Done.',
    ...overrides,
  };
}

// Codex-aligned trust model (coding-run-controller.js deriveCodingOutcome): a turn
// that delivered a final answer is a success even with zero file changes — a
// question answered with no edits is legitimate, and a change request that ended
// without editing is caught mid-loop by the execution guard, never by failing or
// blocking the whole turn after the fact. Without this, an answer-only turn would
// be reported "Blocked — needs you" with the prompt echoed as remaining work,
// because the default (intent-less) contract is MUTATION/ARTIFACT and only
// changed files counted.
test('mutation prose with a delivered read-only answer is committed, not blocked', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    outcome: { success: true, status: 'read_only_answer', reason: 'answer_delivered', hasAnswer: true, changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'committed');
  assert.deepEqual(receipt.remainingWork, []);
  assert.equal(receipt.evidenceRefs.length, 1);
  assert.equal(receipt.evidenceRefs[0].kind, 'read_evidence');
  assert.equal(receipt.evidenceRefs[0].result, 'observed');
});

test('R9b explicitly requested artifacts remain unsatisfied on an answer-only success', () => {
  for (const intent of [{ expectsChange: true }, { expects_change: true }]) {
    const contract = objective('Update app.js', { codingIntent: intent });
    const receipt = createOrdinaryFinalizationResult(input({
      objectiveContract: contract,
      outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] },
    }));
    assert.equal(receipt.verdict, 'blocked');
    assert.deepEqual(receipt.remainingWork, ['Update app.js']);
    assert.equal(receipt.claimResults[0].proofPolicy, 'artifact');
    assert.equal(receipt.claimResults[0].verdict, 'unsatisfied');
    assert.deepEqual(receipt.evidenceRefs, []);
    assert.deepEqual(receipt.metadata.requirementProofPolicyOrigins, [{ requirementId: contract.requirements[0].requirementId, proofPolicyOrigin: 'explicit_request' }]);
  }
});

test('R9b historical, omitted, unknown and build artifact defaults retain answer-only compatibility', () => {
  const historical = JSON.parse(JSON.stringify(objective('Update app.js')));
  delete historical.requirements[0].proofPolicyOrigin;
  for (const contract of [parseObjectiveContract(historical), objective('Update app.js'), objective('Update app.js', { mode: 'build' }), objective('Update app.js', { mode: 'unknown' })]) {
    const receipt = createOrdinaryFinalizationResult(input({ objectiveContract: contract,
      outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] } }));
    assert.equal(receipt.verdict, 'committed');
    assert.equal(receipt.claimResults[0].proofPolicy, 'read_evidence');
    if (!Object.hasOwn(contract.requirements[0], 'proofPolicyOrigin')) assert.equal(Object.hasOwn(receipt.metadata, 'requirementProofPolicyOrigins'), false);
    else assert.equal(receipt.metadata.requirementProofPolicyOrigins[0].proofPolicyOrigin, 'legacy_default');
  }
});

test('R9b changed-artifact receipts and v1 projection preserve frozen producer provenance', () => {
  const initial = objective('Update app.js', { intent: { expectsChange: true } });
  const contract = parseObjectiveContract({ ...initial, requirements: [{ ...initial.requirements[0], requirementId: 'constructor' }] });
  const receipt = createOrdinaryFinalizationResult(input({ objectiveContract: contract,
    outcome: { success: true, status: 'completed_with_changes', changedFiles: ['app.js'] } }));
  assert.equal(receipt.verdict, 'committed');
  assert.equal(receipt.claimResults[0].proofPolicy, 'artifact');
  const rows = [{ requirementId: 'constructor', proofPolicyOrigin: 'explicit_request' }];
  assert.deepEqual(receipt.metadata.requirementProofPolicyOrigins, rows);
  assert.deepEqual(JSON.parse(JSON.stringify(receipt)).metadata.requirementProofPolicyOrigins, rows);
  assert.deepEqual(projectFinalizationResultV1(receipt).metadata.requirementProofPolicyOrigins, rows);
  assert.equal(Object.isFrozen(receipt.metadata.requirementProofPolicyOrigins), true);
  assert.equal(Object.isFrozen(receipt.metadata.requirementProofPolicyOrigins[0]), true);
  assert.throws(() => { receipt.metadata.requirementProofPolicyOrigins[0].proofPolicyOrigin = 'legacy_default'; }, TypeError);
});

test('R9b mixed contracts downgrade only implicit artifacts and preserve runtime/external requirements', () => {
  const original = objective('Update app.js', { codingIntent: { expectsChange: true } });
  const extras = [
    { requirementId: 'legacy', text: 'Answer the question', proofPolicy: 'artifact', proofPolicyOrigin: 'legacy_default' },
    { requirementId: 'external', text: 'Perform the external action', proofPolicy: 'external_action' },
    { requirementId: 'runtime', text: 'Verify the runtime', proofPolicy: 'runtime_check' },
  ].map((item) => ({ ...item, source: 'user_steering', sourceSpan: null, kind: 'deliverable' }));
  const contract = parseObjectiveContract({ ...original, mode: 'mixed', requirements: [...original.requirements, ...extras] });
  const receipt = createOrdinaryFinalizationResult(input({ objectiveContract: contract,
    outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [], verified: false } }));
  assert.equal(receipt.verdict, 'blocked');
  assert.deepEqual(receipt.claimResults.map((claim) => [claim.proofPolicy, claim.verdict]), [['artifact', 'unsatisfied'], ['read_evidence', 'satisfied'], ['external_action', 'unsatisfied'], ['runtime_check', 'unsatisfied']]);
  assert.deepEqual(receipt.remainingWork, ['Update app.js', 'Perform the external action', 'Verify the runtime']);
  assert.deepEqual(receipt.metadata.requirementProofPolicyOrigins, [{ requirementId: original.requirements[0].requirementId, proofPolicyOrigin: 'explicit_request' }, { requirementId: 'legacy', proofPolicyOrigin: 'legacy_default' }]);
});

test('R9b provenance never launders failed reads or runner failed/canceled/blocked outcomes', () => {
  for (const explicit of [false, true]) {
    const contract = objective('Update app.js', explicit ? { codingIntent: { expectsChange: true } } : {});
    const readFailure = createOrdinaryFinalizationResult(input({ objectiveContract: contract,
      result: { log: [{ toolCalls: [{ id: 'read', name: 'read_file' }], toolResults: [{ toolCallId: 'read', name: 'read_file', ok: false }] }] },
      outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] } }));
    assert.equal(readFailure.verdict, 'blocked');
    for (const [status, success, verdict] of [['failed', false, 'failed'], ['canceled', false, 'canceled'], ['blocked', true, 'blocked']]) {
      assert.equal(createOrdinaryFinalizationResult(input({ objectiveContract: contract,
        outcome: { success, status, hasAnswer: true, changedFiles: [] } })).verdict, verdict);
    }
  }
});

test('mutation prose without any delivered answer stays blocked with remaining work', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    outcome: { success: true, status: 'read_only_answer', reason: 'answer_delivered', hasAnswer: false, changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'blocked');
  assert.deepEqual(receipt.remainingWork, ['Update app.js']);
});

test('a runner-reported blocked outcome stays blocked even with an answer', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    outcome: { success: true, status: 'blocked', reason: 'needs_credentials', hasAnswer: true, changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'blocked');
  assert.deepEqual(receipt.remainingWork, ['Update app.js']);
});

test('successful changed files produce current artifact evidence and a committed receipt', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    result: { changedFiles: ['app.js'], log: [] },
    outcome: { success: true, status: 'completed_with_changes', changedFiles: ['app.js'] },
  }));
  assert.equal(receipt.verdict, 'committed');
  assert.equal(receipt.evidenceRefs[0].kind, 'artifact');
  assert.deepEqual(receipt.changedFiles, ['app.js']);
});

test('read-only completion requires a successful read fact', () => {
  const readObjective = objective('Read README.md', { mode: 'review' });
  const success = createOrdinaryFinalizationResult(input({
    objectiveContract: readObjective,
    result: { changedFiles: [], log: [{
      toolCalls: [{ name: 'read_file', input: { file_path: 'README.md' } }],
      toolResults: [{ name: 'read_file', ok: true, result: { content: 'ok' } }],
    }] },
    outcome: { success: true, status: 'read_only_answer', changedFiles: [] },
  }));
  assert.equal(success.verdict, 'committed');
  assert.equal(success.evidenceRefs[0].kind, 'read_evidence');

  const failed = createOrdinaryFinalizationResult(input({
    objectiveContract: readObjective,
    result: { changedFiles: [], log: [{
      toolCalls: [{ name: 'read_file', input: { file_path: 'README.md' } }],
      toolResults: [{ name: 'read_file', ok: false, error: 'fetch failed' }],
    }] },
    outcome: { success: true, status: 'read_only_answer', changedFiles: [] },
  }));
  assert.equal(failed.verdict, 'blocked');
});

test('read evidence requires a matched successful result and preserves compatible void results', () => {
  const readObjective = objective('Read README.md', { mode: 'review' });
  const outcome = { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] };
  const receiptFor = (toolCalls, toolResults) => createOrdinaryFinalizationResult(input({
    objectiveContract: readObjective,
    result: { changedFiles: [], log: [{ toolCalls, toolResults }] },
    outcome,
  }));
  const read = (id = 'read-1') => ({ id, name: 'read_file', input: { file_path: 'README.md' } });

  for (const [name, toolCalls, toolResults] of [
    ['missing result', [read()], []],
    ['empty result row', [read()], [{}]],
    ['named empty result row', [read()], [{ name: 'read_file' }]],
    ['outer failed result', [read()], [{ name: 'read_file', ok: false }]],
    ['nested error result', [read()], [{ name: 'read_file', result: { error: 'denied' } }]],
    ['nested ok false result', [read()], [{ name: 'read_file', result: { ok: false } }]],
    ['nested success false result', [read()], [{ name: 'read_file', result: { success: false } }]],
    ['nonzero exit result', [read()], [{ name: 'read_file', exitCode: 1 }]],
    ['reordered identified results', [read(), { id: 'write-1', name: 'write_file' }], [
      { toolCallId: 'write-1', name: 'write_file', ok: true },
      { toolCallId: 'read-1', name: 'read_file', ok: false },
    ]],
    ['unmatched identified result', [read()], [{ toolCallId: 'other', name: 'read_file', ok: true }]],
    ['duplicate identified result', [read()], [
      { toolCallId: 'read-1', name: 'read_file', ok: true },
      { toolCallId: 'read-1', name: 'read_file', ok: true },
    ]],
    ['id-less name mismatch', [read()], [{ name: 'list_files', ok: true }]],
  ]) {
    assert.equal(receiptFor(toolCalls, toolResults).verdict, 'blocked', name);
  }

  for (const [name, toolCalls, toolResults] of [
    ['identified success', [read()], [{ toolCallId: 'read-1', name: 'read_file', ok: true }]],
    ['historical id-less aligned success', [read()], [{ name: 'read_file', ok: true }]],
    ['explicit void success', [read()], [{ toolCallId: 'read-1', name: 'read_file', ok: true, result: undefined }]],
    ['canonical void success without outer ok', [read()], [{ toolCallId: 'read-1', name: 'read_file', result: undefined }]],
    ['reordered identified successes', [read(), { id: 'write-1', name: 'write_file' }], [
      { toolCallId: 'write-1', name: 'write_file', ok: true },
      { toolCallId: 'read-1', name: 'read_file', ok: true },
    ]],
    ['id-less successful fallback after failed read', [read('first'), read('second')], [
      { name: 'read_file', ok: false },
      { name: 'read_file', ok: true },
    ]],
    ['identified successful fallback after failed read', [read('first'), read('second')], [
      { toolCallId: 'first', name: 'read_file', ok: false },
      { toolCallId: 'second', name: 'read_file', ok: true },
    ]],
  ]) {
    assert.equal(receiptFor(toolCalls, toolResults).verdict, 'committed', name);
  }
});

test('read evidence rejects an identified row whose name does not match its call', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    objectiveContract: objective('Read README.md', { mode: 'review' }),
    result: { changedFiles: [], log: [{
      toolCalls: [{ id: 'read-1', name: 'read_file' }],
      toolResults: [{ toolCallId: 'read-1', name: 'list_files', ok: true }],
    }] },
    outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'blocked');
});

test('read evidence refuses positional pairing in a mixed identified and id-less result list', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    objectiveContract: objective('Read README.md', { mode: 'review' }),
    result: { changedFiles: [], log: [{
      toolCalls: [{ id: 'read-1', name: 'read_file' }, { id: 'write-1', name: 'write_file' }],
      toolResults: [
        { name: 'read_file', ok: true },
        { toolCallId: 'write-1', name: 'write_file', ok: true },
      ],
    }] },
    outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'blocked');
});

test('read evidence requires a plain object result row', () => {
  const arrayRow = Object.assign([], { name: 'read_file', ok: true });
  const receipt = createOrdinaryFinalizationResult(input({
    objectiveContract: objective('Read README.md', { mode: 'review' }),
    result: { changedFiles: [], log: [{
      toolCalls: [{ name: 'read_file' }],
      toolResults: [arrayRow],
    }] },
    outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'blocked');
});

test('implicit artifact adaptation does not commit a delivered answer after a failed read', () => {
  const failed = createOrdinaryFinalizationResult(input({
    result: { changedFiles: [], log: [{
      toolCalls: [{ name: 'read_file' }],
      toolResults: [{ name: 'read_file', ok: false }],
    }] },
    outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] },
  }));
  assert.equal(failed.verdict, 'blocked');
});

test('implicit artifact adaptation commits a delivered answer with no read attempt', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    outcome: { success: true, status: 'read_only_answer', hasAnswer: true, changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'committed');
});

test('runtime failure remains failed and cannot be laundered into a blocker or commit', () => {
  const receipt = createOrdinaryFinalizationResult(input({
    outcome: { success: false, status: 'failed', reason: 'provider_network', failureDetail: 'unreachable', changedFiles: [] },
  }));
  assert.equal(receipt.verdict, 'failed');
  assert.equal(receipt.error.message, 'unreachable');
});

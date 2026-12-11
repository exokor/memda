'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const {
  requestManualReviewReevaluation,
  createReviewEvaluationKey,
  createReviewEvaluationRuntime,
  reviewEvaluationChanged,
  validateReviewReevaluation,
  reviewEvidenceDetail,
  createReviewEvaluationToken,
  reviewEvaluationIdentityIsCurrent,
  reviewEvaluationTokenIsCurrent,
  reviewEvaluationStaleReason,
} = require('../lib/manual-review-reevaluation');

test('actual sequenced browser provider advances without filesystem notifications and releases its poll', () => {
  const source = fs.readFileSync(path.join(__dirname, 'rendering/scenarios/approval-manual-review-hold.spec.js'), 'utf8');
  const factory = extractFunctionSource(source, 'writeSequencedCodexNetworkApprovalPrompts').text;
  const files = new Map();
  const intervals = new Map();
  const writes = [];
  let nextTimer = 1;
  let onInput;
  const inertFs = {
    mkdtempSync: () => '/inert/sequence',
    writeFileSync: (name, value) => files.set(name, String(value)),
    appendFileSync: (name, value) => files.set(name, (files.get(name) || '') + String(value)),
    existsSync: name => files.has(name),
    chmodSync() {},
    // Deliberately no notification: readiness must not depend on OS delivery.
    watch: () => ({ close() {} }),
  };
  const fixture = vm.runInNewContext(`(${factory})(['slides.googleapis.com', 'example.com'], 'Task running')`, {
    fs: inertFs, os: { tmpdir: () => '/inert' }, path, test: { info: () => ({ timeout: 70_000 }) },
  });
  vm.runInNewContext(files.get(fixture.runner), {
    require: name => { assert.equal(name, 'fs'); return inertFs; }, Buffer,
    process: {
      stdin: { isTTY: true, setRawMode() {}, resume() {}, on: (event, fn) => { assert.equal(event, 'data'); onInput = fn; } },
      stdout: { write: text => writes.push(text) }, exit() {},
    },
    setInterval: (fn, ms) => { const id = nextTimer++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: id => intervals.delete(id), setTimeout: () => 0,
  });
  const secondDraws = () => writes.filter(text => text.includes('Do you want to approve network access to "example.com"')).length;
  const tick = () => { for (const timer of [...intervals.values()]) timer.fn(); };
  onInput(Buffer.from('y'));
  assert.equal(files.get(fixture.readyFile), '1');
  tick();
  assert.equal(secondDraws(), 0, 'without explicit advance the provider stays paused');
  files.set(fixture.advanceFile, 'advance');
  tick();
  assert.equal(secondDraws(), 1, 'the durable advance file presents the second actual prompt');
  assert.equal([...intervals.values()].filter(timer => timer.ms === 100).length, 0, 'advance releases the handshake poll');
  onInput(Buffer.from('y'));
  tick();
  tick();
  assert.equal(secondDraws(), 1, 'released timers cannot re-present a resolved prompt');
  assert.equal(intervals.size, 0);
  assert.equal(files.get(fixture.inputLog), '0:79\n1:79\n');
});

test('manual reevaluation needs only the session lookup capability, not the session map', () => {
  const sessionId = 'lookup-session';
  const approvalId = 'lookup-approval';
  const fingerprint = 'lookup-prompt';
  const episode = { sessionId, approvalId, fingerprint };
  const buffer = { manualReview: { approvalId, fingerprint, requestRevision: 0, humanInputGeneration: 0 } };
  const lookups = [];
  let detections = 0;
  const result = requestManualReviewReevaluation({
    sessionId, approvalId, snapshotText: 'current prompt',
    getSession: id => { lookups.push(id); return {}; },
    buffers: new Map([[sessionId, buffer]]),
    approvalAgent: {
      classifyProviderInteraction: () => ({ valid: true, interaction: { promptId: fingerprint } }),
      humanInputGeneration: () => 0,
    },
    providerIdForSession: () => 'claude',
    attentionFrame: () => ({ state: { kind: 'pending_review', state: 'waiting', requestId: approvalId } }),
    currentEpisode: () => episode,
    handleDetection: () => { detections += 1; },
  });
  assert.deepEqual(result, { ok: true, state: 'accepted', joined: false });
  assert.deepEqual(lookups, [sessionId]);
  assert.equal(buffer.manualReview.requestRevision, 1);
  assert.equal(detections, 1);
});

test('review evaluation key changes only with prompt, action, policy, evidence, or explicit request', () => {
  const input = {
    fingerprint: 'prompt-1', actionDigest: 'action-1', policyRevision: 'policy-1',
    evidenceVersion: 'parser-1', requestRevision: 0,
  };
  const key = createReviewEvaluationKey(input);
  assert.equal(createReviewEvaluationKey({ ...input }), key);
  assert.equal(reviewEvaluationChanged({ evaluationKey: key }, input), false);
  for (const [field, value] of [
    ['fingerprint', 'prompt-2'], ['actionDigest', 'action-2'],
    ['policyRevision', 'policy-2'], ['evidenceVersion', 'parser-2'],
    ['requestRevision', 1],
  ]) assert.equal(reviewEvaluationChanged({ evaluationKey: key }, { ...input, [field]: value }), true, field);
});

test('legacy blocklist match is described as text evidence rather than execution proof', () => {
  const detail = reviewEvidenceDetail({
    blocklistPatternId: 'legacy-raw-1',
    reasoning: 'Dangerous-command blocklist matched shutdown text.',
  });
  assert.match(detail, /Raw-text policy rule matched/);
  assert.match(detail, /has not verified.*operation will execute/);
});

test('raw blocklist id zero gets neutral evidence copy while analyzed evidence does not', () => {
  assert.match(reviewEvidenceDetail({ blocklistPatternId: 0, reasoning: 'filesystem rule' }), /Raw-text policy rule matched/);
  assert.doesNotMatch(reviewEvidenceDetail({ blocklistPatternId: 0, analysisRevision: 'parser-v1', reasoning: 'filesystem rule' }), /Raw-text/);
  assert.doesNotMatch(reviewEvidenceDetail({ blocklistPatternId: 3, reasoning: 'filesystem delete rule' }), /shutdown/i);
});

test('actual custom raw blocklist decision shape gets neutral evidence copy', () => {
  assert.match(reviewEvidenceDetail({
    decidedBy: 'blocklist', blocklistPatternId: null, analysisRevision: '',
    reasoning: 'custom raw rule',
  }), /Raw-text policy rule matched/);
});

test('raw semantic roles retain the disclaimer even when structural analysis also ran', () => {
  assert.match(reviewEvidenceDetail({
    decidedBy: 'blocklist', blocklistPatternId: null, analysisRevision: 'parser-v1',
    semanticRole: 'raw_invocation', reasoning: 'custom raw rule',
  }), /Raw-text policy rule matched/);
  assert.doesNotMatch(reviewEvidenceDetail({
    decidedBy: 'blocklist', analysisRevision: 'parser-v1',
    semanticRole: 'executable_action', reasoning: 'executable rule',
  }), /Raw-text/);
});

test('evaluation runtime compensates unpublished escalation on policy change or a stale fresh snapshot', async () => {
  for (const invalidate of ['policy', 'snapshot', 'fingerprint']) {
    const episode = { sessionId: 's1', fingerprint: 'p1', settled: false };
    const buffer = { runtimeApproval: episode, manualReview: { requestRevision: 0 } };
    let policyRevision = 'r1';
    const expired = [];
    const runtime = createReviewEvaluationRuntime({
      episode, sessionId: 's1', fingerprint: 'p1', buffer,
      evaluationInput: { actionDigest: 'provider-digest', policyRevision: 'r1', requestRevision: 0 },
      humanInputGeneration: 0,
      currentEpisode: () => episode,
      currentHumanInputGeneration: () => 0,
      currentPolicyRevision: () => policyRevision,
      broadcast: () => 1,
      expireDecision: async input => { expired.push(input); return { ok: true, changed: 1 }; },
    });
    runtime.capture('s1', {}, { type: 'approval-decision', decision: 'escalated', decisionId: 9 });
    if (invalidate === 'policy') policyRevision = 'r2';
    const valid = await runtime.validateEscalation({
      result: { auditDecision: 'escalated', decisionId: 9 },
      requestSnapshot: async () => invalidate === 'snapshot' ? { state: 'missing' } : { state: 'present', text: 'same' },
      classify: () => ({ valid: true, interaction: { promptId: invalidate === 'fingerprint' ? 'p2' : 'p1' } }),
    });
    assert.equal(valid, false, invalidate);
    assert.deepEqual(expired, [{
      decisionId: 9, sessionId: 's1', permissionContextId: 'p1', actionHash: 'provider-digest',
    }]);
  }
});

test('hold evaluation key remains symmetric when assessed analysis revision differs from admitted evidence version', () => {
  const evaluationInput = { fingerprint: 'p', actionDigest: 'a', policyRevision: 'r', evidenceVersion: '', requestRevision: 0 };
  const hold = require('../lib/manual-review-reevaluation').manualReviewHold({
    fingerprint: 'p', approvalId: 'id', decision: { analysisRevision: 'parser-v2' },
    evaluationInput, humanInputGeneration: 0,
  });
  assert.equal(reviewEvaluationChanged(hold, evaluationInput), false);
  assert.equal(hold.assessedEvidenceVersion, 'parser-v2');
});

test('evaluation token fences episode, human input, policy, and explicit request revision', () => {
  const episode = { sessionId: 's1', fingerprint: 'p', settled: false };
  const buffer = { runtimeApproval: episode, manualReview: { requestRevision: 2 } };
  const token = createReviewEvaluationToken({ episode, sessionId: 's1', fingerprint: 'p', humanInputGeneration: 1, policyRevision: 'r1', requestRevision: 2 });
  const base = { token, sessionId: 's1', buffer, currentEpisode: episode, humanInputGeneration: 1, policyRevision: 'r1' };
  assert.equal(reviewEvaluationTokenIsCurrent(base), true);
  assert.equal(reviewEvaluationTokenIsCurrent({ ...base, humanInputGeneration: 2 }), false);
  assert.equal(reviewEvaluationTokenIsCurrent({ ...base, policyRevision: 'r2' }), false);
  assert.equal(reviewEvaluationTokenIsCurrent({ ...base, currentEpisode: {} }), false);
  assert.equal(reviewEvaluationTokenIsCurrent({ ...base, sessionId: 's2' }), false);
  buffer.manualReview.requestRevision = 3;
  assert.equal(reviewEvaluationTokenIsCurrent(base), false);
});

test('evaluation identity token also fences the owning session', () => {
  const episode = { sessionId: 's1', fingerprint: 'p', settled: false };
  const buffer = { runtimeApproval: episode, manualReview: { requestRevision: 2 } };
  const token = createReviewEvaluationToken({
    episode, sessionId: 's1', fingerprint: 'p', humanInputGeneration: 1,
    policyRevision: 'r1', requestRevision: 2,
  });
  const base = { token, sessionId: 's1', buffer, currentEpisode: episode, humanInputGeneration: 1 };
  assert.equal(reviewEvaluationIdentityIsCurrent(base), true);
  assert.equal(reviewEvaluationIdentityIsCurrent({ ...base, sessionId: 's2' }), false);
  episode.sessionId = 's2';
  assert.equal(reviewEvaluationIdentityIsCurrent(base), false);
});

test('reviewEvaluationStaleReason names the FIRST failing identity term, in fixed order', () => {
  const episode = { sessionId: 's1', fingerprint: 'p', settled: false };
  const buffer = { runtimeApproval: episode, manualReview: { requestRevision: 2 } };
  const token = createReviewEvaluationToken({
    episode, sessionId: 's1', fingerprint: 'p', humanInputGeneration: 1,
    policyRevision: 'r1', requestRevision: 2,
  });
  const base = { token, sessionId: 's1', buffer, currentEpisode: episode, humanInputGeneration: 1 };
  assert.equal(reviewEvaluationStaleReason(base), '');
  assert.equal(reviewEvaluationStaleReason({ ...base, token: null }), 'buffer');
  assert.equal(reviewEvaluationStaleReason({ ...base, buffer: null }), 'buffer');
  assert.equal(reviewEvaluationStaleReason({ ...base, buffer: { ...buffer, runtimeApproval: {} } }), 'runtimeApproval');
  assert.equal(reviewEvaluationStaleReason({ ...base, currentEpisode: {} }), 'currentEpisode');
  assert.equal(reviewEvaluationStaleReason({ ...base, sessionId: 's2' }), 'session');
  episode.settled = true;
  assert.equal(reviewEvaluationStaleReason(base), 'settled');
  episode.settled = false;
  assert.equal(reviewEvaluationStaleReason({ ...base, token: createReviewEvaluationToken({ episode, sessionId: 's1', fingerprint: 'other', humanInputGeneration: 1, policyRevision: 'r1', requestRevision: 2 }) }), 'fingerprint');
  assert.equal(reviewEvaluationStaleReason({ ...base, humanInputGeneration: 2 }), 'humanInputGeneration');
  assert.equal(reviewEvaluationStaleReason({ ...base, buffer: { ...buffer, manualReview: { requestRevision: 99 } } }), 'requestRevision');
});

test('rejectIfStale returns the stale reason string, not a bare boolean', async () => {
  const episode = { sessionId: 's1', fingerprint: 'p1', settled: false };
  const buffer = { runtimeApproval: episode, manualReview: { requestRevision: 0 } };
  let humanInputGeneration = 0;
  const expired = [];
  const runtime = createReviewEvaluationRuntime({
    episode, sessionId: 's1', fingerprint: 'p1', buffer,
    evaluationInput: { actionDigest: 'digest', policyRevision: 'r1', requestRevision: 0 },
    humanInputGeneration: 0,
    currentEpisode: () => episode,
    currentHumanInputGeneration: () => humanInputGeneration,
    currentPolicyRevision: () => 'r1',
    broadcast: () => 1,
    expireDecision: async input => { expired.push(input); return { ok: true, changed: 1 }; },
  });
  assert.equal(await runtime.rejectIfStale({}), '');
  humanInputGeneration = 1;
  const reason = await runtime.rejectIfStale({ auditDecision: 'escalated', decisionId: 5 });
  assert.equal(reason, 'humanInputGeneration');
  assert.deepEqual(expired, [{ decisionId: 5, sessionId: 's1', permissionContextId: 'p1', actionHash: 'digest' }]);
});

test('capture() invokes onStale with phase/reason/payloadType when the identity has gone stale, then returns 0', () => {
  const episode = { sessionId: 's1', fingerprint: 'p1', settled: false };
  const buffer = { runtimeApproval: episode, manualReview: { requestRevision: 0 } };
  let humanInputGeneration = 0;
  const staleCalls = [];
  const runtime = createReviewEvaluationRuntime({
    episode, sessionId: 's1', fingerprint: 'p1', buffer,
    evaluationInput: { actionDigest: 'digest', policyRevision: 'r1', requestRevision: 0 },
    humanInputGeneration: 0,
    currentEpisode: () => episode,
    currentHumanInputGeneration: () => humanInputGeneration,
    currentPolicyRevision: () => 'r1',
    broadcast: () => 1,
    onStale: info => staleCalls.push(info),
  });
  humanInputGeneration = 1; // identity now stale (humanInputGeneration term)
  const result = runtime.capture('s1', {}, { type: 'approval-decision', decision: 'approved' });
  assert.equal(result, 0);
  assert.deepEqual(staleCalls, [{ phase: 'capture', reason: 'humanInputGeneration', payloadType: 'approval-decision' }]);
});

test('manual re-evaluation accepts only the exact live owned review episode', () => {
  const base = {
    sessionId: 's1', approvalId: 'a1', fingerprint: 'p1',
    attention: { kind: 'pending_review', state: 'waiting', requestId: 'a1' },
    hold: { fingerprint: 'p1', approvalId: 'a1' },
    episode: { sessionId: 's1', approvalId: 'a1', fingerprint: 'p1', settled: false },
    providerOwned: false,
  };
  assert.deepEqual(validateReviewReevaluation(base), { ok: true, state: 'accepted' });
  assert.equal(validateReviewReevaluation({ ...base, approvalId: 'old' }).state, 'stale');
  assert.equal(validateReviewReevaluation({ ...base, sessionId: 's2' }).state, 'stale');
  assert.equal(validateReviewReevaluation({ ...base, fingerprint: 'p2' }).state, 'stale');
  assert.equal(validateReviewReevaluation({ ...base, episode: { ...base.episode, settled: true } }).state, 'expired');
  assert.equal(validateReviewReevaluation({ ...base, providerOwned: true }).state, 'unverified');
  assert.equal(validateReviewReevaluation({
    ...base, humanInputGeneration: 2, hold: { ...base.hold, humanInputGeneration: 1 },
  }).state, 'stale');
});

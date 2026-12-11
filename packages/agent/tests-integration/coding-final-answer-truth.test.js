'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildHarnessFallbackReport, buildStoppedEarlyNotice } = require('../coding/finalization-service');
const { runAgentLoop } = require('../coding-orchestrator');

test('fallback report is substantive and provenance-marked', () => {
  const report = buildHarnessFallbackReport({
    completedTodos: [{ content: 'implemented parser' }],
    unfinishedTodos: [{ content: 'run browser test' }],
    changedFiles: ['lib/parser.js'],
    reason: 'output_cap',
    lastAssistantText: 'I finished the parser.',
  });
  assert.match(report, /^\*\*Memda summary\*\*/);
  assert.match(report, /implemented parser/);
  assert.match(report, /run browser test/);
  assert.match(report, /lib\/parser\.js/);
  assert.match(report, /response-size limit/);
});

test('stopped-early copy is plain and includes bounded remaining work', () => {
  const text = buildStoppedEarlyNotice({
    reason: 'completion_audit',
    unfinishedTodos: ['one', 'two', 'three', 'four'],
  });
  assert.equal(text, 'I stopped before finishing — the model finished without proving the remaining plan items. Remaining: one; two; three.');
});

test('final assistant transcript row is parented to the turn envelope', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parent-envelope-'));
  let userOptions = null;
  let assistantOptions = null;
  const transcript = {
    ensureSession() {},
    appendUserMessage(_text, opts) { userOptions = opts; return null; },
    appendAssistantMessage(_text, opts) { assistantOptions = opts; return null; },
    appendPart() { return null; },
    appendRuntimeEvent() { return null; },
    appendLaneEvent() { return null; },
  };
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'Done.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const priorFinalization = process.env.MEMDA_CODING_FINALIZATION_V2;
  process.env.MEMDA_CODING_FINALIZATION_V2 = '0';
  try {
    const result = await runAgentLoop('Answer directly.', {
      cwd,
      provider,
      model: 'fake',
      transcript,
      maxTurns: 1,
      completionAudit: false,
      headless: true,
    });
    assert.equal(result.output, 'Done.');
    assert.ok(userOptions.uuid);
    assert.equal(assistantOptions.parentUuid, userOptions.uuid);
  } finally {
    if (priorFinalization === undefined) delete process.env.MEMDA_CODING_FINALIZATION_V2;
    else process.env.MEMDA_CODING_FINALIZATION_V2 = priorFinalization;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- Failure truth: the harness fallback report must
// carry the classified, sanitized provider failure detail -------------------
//
// A provider refusal classified into `result.failureDetail` and the durable
// error event must also reach the user-visible harness fallback report, so a
// billing/quota refusal is distinguishable from any other failure. These cases
// drive the real `runAgentLoop`; every one of them fails on the pre-fix call
// site, where no `detail` ever reached buildHarnessFallbackReport.

function makeProviderThrowingFailureDetail(message, status) {
  return {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      const error = new Error(message);
      if (status !== undefined) error.status = status;
      throw error;
    },
  };
}

function failureDetailRunOptions(cwd, provider) {
  return {
    cwd,
    provider,
    model: 'fake',
    maxTurns: 1,
    headless: true,
    headlessPolicy: 'allow',
    permissionTimeoutMs: 0,
    persistTranscript: false,
  };
}

function failureDetailOutput(result) {
  // `finalOutput` is what the loop assigns the harness fallback report to;
  // `output` is the older field name. Callers assert the string is non-empty,
  // so a missing field can never turn these assertions into a silent pass.
  return String(result.output || '');
}

test('regression: a provider 402 detail reaches the harness fallback output (DeepSeek Insufficient Balance)', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-failure-detail-402-'));
  try {
    const result = await runAgentLoop(
      'do the task',
      failureDetailRunOptions(cwd, makeProviderThrowingFailureDetail('Insufficient Balance', 402)),
    );

    assert.equal(result.success, false, 'a 402 provider failure must never read as success');
    assert.equal(result.finalAnswerAuthor, 'harness', 'the fallback report is harness-authored');
    const output = failureDetailOutput(result);
    assert.ok(output.length > 0, 'the run must still produce fallback output');
    assert.match(output, /balance|billing|quota|credit/i, `fallback output must stay actionable, got: ${JSON.stringify(output)}`);
    assert.ok(result.failureDetail, 'failureDetail must remain populated');
    assert.ok(output.includes(result.failureDetail), `fallback output must contain failureDetail, got: ${JSON.stringify(output)}`);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('control: a raw credential in a provider failure is redacted out of the fallback output', async () => {
  const secret = 'fixture-secret-1';
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-failure-detail-secret-'));
  try {
    const result = await runAgentLoop(
      'do the task',
      failureDetailRunOptions(cwd, makeProviderThrowingFailureDetail(`bad request token=${secret}`, 400)),
    );

    assert.equal(result.success, false);
    const output = failureDetailOutput(result);
    assert.ok(output.length > 0, 'the run must still produce fallback output');
    assert.ok(!output.includes(secret), `the fallback output must not carry the raw credential, got: ${JSON.stringify(output)}`);
    assert.ok(!output.includes(`token=${secret}`), 'the token= assignment must not survive into the fallback output');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('control: a failure with no provider detail still renders the generic fallback', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-failure-detail-none-'));
  try {
    const result = await runAgentLoop(
      'do the task',
      failureDetailRunOptions(cwd, makeProviderThrowingFailureDetail('', undefined)),
    );

    assert.equal(result.success, false);
    const output = failureDetailOutput(result);
    assert.ok(output.length > 0, 'the generic fallback must still be produced');
    assert.ok(!/Insufficient Balance/i.test(output), 'no detail may be invented when the provider reported none');
    assert.ok(!output.includes('undefined'), 'an absent detail must never render as the literal undefined');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("precedence: a known blocker reason outranks provider detail (plainBlocker reason key 'output_cap')", () => {
  const report = String(buildHarnessFallbackReport({
    completedTodos: [],
    unfinishedTodos: [],
    changedFiles: [],
    reason: 'output_cap',
    lastAssistantText: '',
    detail: 'Insufficient Balance',
  }));

  assert.ok(!/Insufficient Balance/.test(report), `a named PLAIN_BLOCKERS reason must outrank the detail, got: ${JSON.stringify(report)}`);
  assert.match(report, /response-size limit/i);
});

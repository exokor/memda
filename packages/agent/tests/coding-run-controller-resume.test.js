'use strict';

// "A failed turn must be resumable without retyping." A turn that
// failed with a RETRYABLE provider classification (the
// `providerError.retryable`) exposes a resume handle carrying the original
// prompt; a non-retryable failure (e.g. MODEL_REQUIRES_DATA_RETENTION) does
// not, and surfaces remediation instead.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  CodingRunController,
  deriveResumeHandle,
} = require('../coding/coding-run-controller');
const { summarizeFailedTurnForRetry } = require('../coding-orchestrator');
const { assertToolPairing } = require('../llm/message-guard');

test('deriveResumeHandle exposes a resume handle carrying the prompt for a retryable failure', () => {
  const result = {
    success: false,
    exitCode: -1,
    output: '',
    providerError: { type: 'network', retryable: true, signatureCode: '' },
  };
  const { resume, remediation } = deriveResumeHandle(result, {
    prompt: 'add a login button',
    codingRunId: 'run-1',
    outcome: { success: false },
  });
  assert.ok(resume, 'a retryable failure must expose a resume handle');
  assert.equal(resume.prompt, 'add a login button');
  assert.equal(resume.codingRunId, 'run-1');
  assert.equal(resume.retryable, true);
  assert.equal(remediation, null);
});

test('deriveResumeHandle does NOT offer resume for a non-retryable failure, and surfaces remediation', () => {
  const result = {
    success: false,
    exitCode: -1,
    output: '',
    providerError: {
      type: 'model_unavailable',
      retryable: false,
      signatureCode: 'MODEL_REQUIRES_DATA_RETENTION',
      remediation: { label: 'Open Anthropic Console', url: 'https://console.anthropic.com/settings/workspaces' },
    },
  };
  const { resume, remediation } = deriveResumeHandle(result, {
    prompt: 'use claude-fable-5',
    codingRunId: 'run-2',
    outcome: { success: false },
  });
  assert.equal(resume, null, 'a non-retryable failure must not offer a resume handle');
  assert.ok(remediation, 'remediation must be surfaced instead');
  assert.equal(remediation.label, 'Open Anthropic Console');
});

test('deriveResumeHandle offers no resume handle for a successful outcome', () => {
  const result = { success: true, exitCode: 0, output: 'done' };
  const { resume } = deriveResumeHandle(result, {
    prompt: 'add a login button',
    codingRunId: 'run-3',
    outcome: { success: true },
  });
  assert.equal(resume, null);
});

test('CodingRunController.runTurn surfaces the resume handle end-to-end on a retryable failure', async () => {
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: false,
      exitCode: -1,
      output: '',
      stderr: 'network error',
      log: [],
      usage: { input: 1, output: 0 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'resume-run',
      providerError: { type: 'network', retryable: true },
    }),
  });
  const response = await controller.runTurn({
    message: 'add a login button',
    codingRunId: 'resume-run',
    cwd: process.cwd(),
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });
  assert.equal(response.success, false);
  assert.ok(response.resume, 'the response must carry a resume handle');
  assert.equal(response.resume.prompt, 'add a login button');
  assert.equal(response.resume.codingRunId, 'resume-run');
});

test('CodingRunController.runTurn does not surface a resume handle on success', async () => {
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'Done — added the login button.',
      changedFiles: ['app.js'],
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'success-run',
    }),
  });
  const response = await controller.runTurn({
    message: 'add a login button',
    codingRunId: 'success-run',
    cwd: process.cwd(),
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });
  assert.equal(response.success, true);
  assert.equal(response.resume, null);
});

test('the pairing-unsafe fallback (summarizeFailedTurnForRetry) is always well-formed and pairable', () => {
  // The exact shape preserveFailedTurnHistory guards against: a failed turn
  // whose assistant message carries an unpaired tool_use (the model called a
  // tool and the turn died before the result came back) — appending it
  // verbatim would 400 the next provider call.
  const unpairedCandidate = [
    { role: 'user', content: 'add a login button' },
    { role: 'assistant', content: [
      { type: 'text', text: 'Adding the login button now.' },
      { type: 'tool_use', id: 'call-1', name: 'write_file', input: { path: 'login.html' } },
    ] },
    // no matching tool_result — this is exactly what makes the raw candidate unsafe.
  ];
  assert.throws(
    () => assertToolPairing(unpairedCandidate, { strict: true }),
    'the raw candidate must indeed fail strict pairing validation (sanity check on the fixture)',
  );

  const turn = {
    assistantMessage: unpairedCandidate[1],
    toolCalls: [{ name: 'write_file', input: { path: 'login.html' } }],
  };
  const summaryText = summarizeFailedTurnForRetry(turn);
  assert.equal(typeof summaryText, 'string');
  assert.match(summaryText, /write_file/);

  const safeCandidate = [
    { role: 'user', content: 'add a login button' },
    { role: 'assistant', content: summaryText },
  ];
  assert.doesNotThrow(
    () => assertToolPairing(safeCandidate, { strict: true }),
    'the summary fallback must never produce an unpaired tool_use/tool_result sequence',
  );
});

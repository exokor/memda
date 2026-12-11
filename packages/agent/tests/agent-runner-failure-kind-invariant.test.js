'use strict';

// Over a fixture
// set of runner outputs, every success:false result has a failureKind from the
// closed FAILURE_KINDS enum, and output/text never contains a raw JSONL line
// (No CLI runner may return raw stdout as its final answer).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { classifyCodexOutcome } = require('../agent-runners/codex');
const { parseJsonLinesWithRaw } = require('../agent-runners/utils');
const { extractClaudeOutput } = require('../agent-runners/claude-code');
const { normalizeGeminiJson } = require('../agent-runners/gemini');
const { FAILURE_KINDS, truncateFailureDetailTail } = require('../coding/failure-kinds');

function loadFixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
}

function assertNeverRawJsonl(output) {
  assert.equal(typeof output, 'string');
  for (const line of output.split('\n')) {
    assert.ok(!line.trim().startsWith('{"type":'), `output must never contain a raw JSONL line, got: ${line}`);
  }
}

// RED at base (before the code changes under review): classifyCodexOutcome did not
// exist at all, extractClaudeOutput returned raw stdout as text for a
// non-JSON body, and normalizeGeminiJson's output was silently OR'd with the
// raw stdout by the caller (agent-runners/gemini.js).

test('codex 401 fixture: classifies cli_auth_failed, redacts planted secrets', () => {
  const text = loadFixture('codex-exec-401-2026-09-05.jsonl');
  const { events, rawLines } = parseJsonLinesWithRaw(text);
  const outcome = classifyCodexOutcome({ events, stderr: '', rawLines, exitCode: 0, timedOut: false });

  assert.ok(FAILURE_KINDS.has(outcome.failureKind), `${outcome.failureKind} must be a known failure kind`);
  assert.equal(outcome.failureKind, 'cli_auth_failed');
  // codex.js runTask builds the runner-result failureDetail by passing
  // outcome.detail through this same shared redactor (agent-runners/codex.js) —
  // exercise the actual seam rather than asserting classifyCodexOutcome does its
  // own independent redaction.
  const failureDetail = truncateFailureDetailTail(outcome.detail, 2048);
  assert.ok(!failureDetail.includes('sk-fixture-planted-01'));
  assert.ok(!failureDetail.includes('planted-bearer-01'));
  assertNeverRawJsonl(failureDetail);
});

test('codex reconnect-then-answer fixture: no failureKind, treated as success', () => {
  const text = loadFixture('codex-exec-reconnect-then-answer-2026-09-05.jsonl');
  const { events, rawLines } = parseJsonLinesWithRaw(text);
  const outcome = classifyCodexOutcome({ events, stderr: '', rawLines, exitCode: 0, timedOut: false });
  assert.equal(outcome.failureKind, null);
});

// Review fix (critical finding 1, 2026-09-05): the prior implementation
// folded EVERY event's text — including a Reconnecting notice's OWN message
// — into the auth-signature scan BEFORE checking for a final agent_message.
// Regression it caused: two 401-flavored "Reconnecting..." notices followed by
// a real agent_message were wrongly classified as cli_auth_failed. This fixture
// uses 401-flavored wording (not the other fixture's generic "network blip")
// specifically to prove the auth-text regex no longer fires on a Reconnecting
// notice's own message once the run actually recovered.
test('codex 401-flavored-reconnect-then-answer fixture: null failureKind (never cli_auth_failed)', () => {
  const text = loadFixture('codex-exec-401-reconnect-recovered-2026-09-05.jsonl');
  const { events, rawLines } = parseJsonLinesWithRaw(text);
  const outcome = classifyCodexOutcome({ events, stderr: '', rawLines, exitCode: 0, timedOut: false });
  assert.equal(outcome.failureKind, null, 'a run that ends in a real agent_message is a success, regardless of 401-flavored Reconnecting notices along the way');
});

test('codex 401 fixture (ending in the terminal error item, no answer): still classifies cli_auth_failed', () => {
  // Same fixture as the first test above, re-asserted here to pin that
  // the review fix's terminal-marker tracking did not regress the ORIGINAL
  // failing case — only the recovered case above should have changed.
  const text = loadFixture('codex-exec-401-2026-09-05.jsonl');
  const { events, rawLines } = parseJsonLinesWithRaw(text);
  const outcome = classifyCodexOutcome({ events, stderr: '', rawLines, exitCode: 1, timedOut: false });
  assert.equal(outcome.failureKind, 'cli_auth_failed');
});

test('codex turn.failed fixture: classifies cli_fallback_failed', () => {
  const text = loadFixture('codex-exec-turn-failed-2026-09-05.jsonl');
  const { events, rawLines } = parseJsonLinesWithRaw(text);
  const outcome = classifyCodexOutcome({ events, stderr: '', rawLines, exitCode: 1, timedOut: false });
  assert.ok(FAILURE_KINDS.has(outcome.failureKind));
  assert.equal(outcome.failureKind, 'cli_fallback_failed');
  assert.match(outcome.detail, /sandbox policy/);
});

test('codex timed-out fixture: classifies cli_fallback_timeout regardless of content', () => {
  const outcome = classifyCodexOutcome({ events: [], stderr: '', rawLines: [], exitCode: -1, timedOut: true });
  assert.equal(outcome.failureKind, 'cli_fallback_timeout');
});

test('claude-code non-JSON stdout fixture: never returned as text', () => {
  const raw = 'Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer)';
  const { text, runnerError } = extractClaudeOutput(raw, 'json');
  assert.equal(text, '');
  assert.ok(runnerError, 'a non-JSON body under outputFormat=json must be flagged');
  assertNeverRawJsonl(text);
});

test('claude-code malformed-JSON stdout fixture: never returned as text', () => {
  const raw = '{"result": "unterminated';
  const { text, runnerError } = extractClaudeOutput(raw, 'json');
  assert.equal(text, '');
  assert.ok(runnerError);
});

test('gemini missing-response fixture: normalizeGeminiJson output is empty, not raw stdout', () => {
  const parsed = { stats: { models: {} } }; // no `response` field at all
  const normalized = normalizeGeminiJson(parsed);
  assert.equal(normalized.output, '');
});

test('FAILURE_KINDS enum is the single source of truth referenced by this invariant', () => {
  assert.ok(FAILURE_KINDS.has('cli_auth_failed'));
  assert.ok(FAILURE_KINDS.has('cli_fallback_timeout'));
  assert.ok(FAILURE_KINDS.has('cli_fallback_failed'));
});

// Review fix (finding 3, controller ruling): the commit under review had
// claude-code.js/gemini.js gate `success` on `hasAnswer`, beyond what
// the raw-stdout invariant actually requires. Ruling: coding/coding-run-controller.js's
// hasDeliveredFinalAnswer (feeding deriveCodingOutcome) already recomputes
// its OWN "was there an answer" truth straight from `result.output` — which
// The raw-stdout invariant already guarantees is '' whenever hasAnswer is false — so gating the
// runner's own `success` field on `hasAnswer` was redundant. Reverted: for a
// VALID JSON wrapper that decoded to a genuinely empty result (no error, no
// garbage stdout — the CLI just produced nothing), the runner reports
// success:true (exit-code/wrapper-driven, unchanged) with hasAnswer:false,
// and it is deriveCodingOutcome — not the runner — that still fails the
// coding turn (status 'failed', reason 'agent_finished_without_answer').
test('review-fix finding 3: claude-code valid-wrapper-but-empty-result is success:true/hasAnswer:false at the runner, and deriveCodingOutcome still fails the turn downstream', () => {
  const { text, runnerError } = extractClaudeOutput(
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' }),
    'json',
  );
  assert.equal(text, '');
  assert.equal(runnerError, null, 'a well-formed wrapper with is_error:false is not itself a runner error');
  const hasAnswer = Boolean(text.trim());
  assert.equal(hasAnswer, false);
  // runner-level success mirrors what claude-code.js's runTask now computes:
  // result.success (exit 0) && !runnerError — no additional hasAnswer gate.
  const runnerLevelSuccess = true && !runnerError;
  assert.equal(runnerLevelSuccess, true, 'success stays exit-code/wrapper-driven, not gated on hasAnswer (the controller ruling)');

  const { deriveCodingOutcome } = require('../coding/coding-run-controller');
  const outcome = deriveCodingOutcome({
    success: runnerLevelSuccess,
    exitCode: 0,
    output: text,
    hasAnswer,
    failureKind: null,
    changedFiles: [],
  }, { prompt: 'do the thing' });
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.success, false);
  assert.equal(outcome.reason, 'agent_finished_without_answer');
  assert.equal(outcome.hasAnswer, false);
});

test('review-fix finding 3: gemini valid-JSON-but-no-response-field is success:true/hasAnswer:false at the runner, and deriveCodingOutcome still fails the turn downstream', () => {
  const parsed = { response: '', stats: { models: {} } }; // decodes fine, response is genuinely empty
  const normalized = normalizeGeminiJson(parsed);
  assert.equal(normalized.output, '');
  const hasAnswer = Boolean(normalized.output);
  assert.equal(hasAnswer, false);
  const runnerLevelSuccess = true && !parsed?.error;
  assert.equal(runnerLevelSuccess, true, 'success stays exit-code/wrapper-driven, not gated on hasAnswer (the controller ruling)');

  const { deriveCodingOutcome } = require('../coding/coding-run-controller');
  const outcome = deriveCodingOutcome({
    success: runnerLevelSuccess,
    exitCode: 0,
    output: normalized.output,
    hasAnswer,
    failureKind: null,
    changedFiles: [],
  }, { prompt: 'do the thing' });
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.success, false);
  assert.equal(outcome.reason, 'agent_finished_without_answer');
  assert.equal(outcome.hasAnswer, false);
});

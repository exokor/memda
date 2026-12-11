'use strict';

// An interrupted Memda coding turn must render a color-coded, plain-words
// card ("Nothing is running now.") with the right Resume/Retry/Details
// buttons for the status — and must still work for history that
// only carries the legacy 2-bucket stopReason. terminalPresentation() /
// terminalReasonPhrase() / decideTerminalActions() are the pure (no-DOM)
// helpers that own that mapping. memda-session.js is an IIFE (not
// Node-requireable) — loaded under vm like memda-branch-tree.test.js /
// memda-user-message-upsert.test.js, and read back through the
// _terminal*ForTest hooks on the public API (same pattern as the existing
// _renderToolCardForTest / _renderFinalAnswerForTest hooks).

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function loadMemdaSession() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const noopProxy = new Proxy(function () {}, { get: () => noopProxy, apply: () => noopProxy });
  const docStub = new Proxy({}, { get: () => noopProxy });
  const sandbox = {
    window: {}, document: docStub, navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    send: () => {}, state: { sessions: new Map() }, escHtml: (s) => s, DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

const WS = loadMemdaSession();
const MEMDA_SESSION_SOURCE = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');

// Objects returned from the vm sandbox carry that realm's Object.prototype,
// so assert.deepEqual (strict) rejects an otherwise-identical structural
// match against a plain object literal here — normalize into THIS realm
// first (same pattern as memda-branch-tree.test.js's `rc()` helper).
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('terminalPresentation returns null for completed / empty terminal info', () => {
  assert.equal(WS._terminalPresentationForTest(null), null);
  assert.equal(WS._terminalPresentationForTest({ status: 'completed' }), null);
  assert.equal(WS._terminalPresentationForTest({ status: 'completed', outcome: 'verified' }), null);
  assert.equal(WS._terminalPresentationForTest({}), null);
});

test('completed caveats render as non-blocking outcome truth with no resume actions', () => {
  const unverified = WS._terminalPresentationForTest({
    status: 'completed',
    outcome: 'delivered_unverified',
    message: 'Completed — not independently verified.',
  });
  assert.equal(unverified.family, 'completed-caveat');
  assert.match(unverified.title, /not independently verified/i);
  assert.equal(unverified.detail, 'The answer was delivered, but Memda could not independently verify every requirement.');

  const partial = WS._terminalPresentationForTest({
    status: 'completed',
    outcome: 'partial_answer',
    message: 'Completed with gaps — see Unsolved / Blocked.',
  });
  assert.equal(partial.family, 'completed-caveat');
  assert.match(partial.title, /completed with gaps/i);
  assert.match(partial.detail, /unresolved/i);

  assert.deepEqual(plain(WS._terminalActionsForTest({ status: 'completed', outcome: 'partial_answer' })), {
    resume: false,
    retry: false,
    details: false,
  });
});

test('completed caveat presentation is wired into completed activity cards, not stopped cards only', () => {
  assert.match(MEMDA_SESSION_SOURCE, /var presentation = isDone \? terminalPresentation\(terminalInfo\) : null;/);
  assert.doesNotMatch(MEMDA_SESSION_SOURCE, /var presentation = \(isDone && options\.stopped\)/);
  assert.match(MEMDA_SESSION_SOURCE, /_renderLiveActivityForTest: renderLiveActivity/);
});

// Client parity: the
// repeat-ask-with-no-fresh-evidence outcome ('answered_from_context' /
// 'unverified_replay') renders the SAME honest "completed-caveat" family as
// delivered_unverified/partial_answer — a non-blocking outcome-truth card,
// title driven by terminal.message (the server's own
// COMPLETED_MESSAGE_BY_OUTCOME copy), never a client-invented story.
test('answered_from_context / unverified_replay render as completed-caveat, title from terminal.message', () => {
  for (const outcome of ['answered_from_context', 'unverified_replay']) {
    const p = WS._terminalPresentationForTest({
      status: 'completed',
      outcome,
      message: 'Answered from prior context — no new evidence this turn.',
    });
    assert.equal(p.family, 'completed-caveat', outcome);
    assert.equal(p.title, 'Answered from prior context — no new evidence this turn.', outcome);
    assert.deepEqual(plain(WS._terminalActionsForTest({ status: 'completed', outcome }, {})), {
      resume: false,
      retry: false,
      details: false,
    }, outcome);
  }
});

test('stopped_user: blue "waiting on you" family, resume-only copy', () => {
  const p = WS._terminalPresentationForTest({ status: 'stopped_user', reason: 'user_stop', source: 'user' });
  assert.equal(p.status, 'stopped_user');
  assert.equal(p.family, 'stopped-user');
  assert.match(p.title, /you stopped this run/i);
  assert.match(p.detail, /Nothing is running now\.$/);
  assert.equal(WS._terminalReasonPhraseForTest({ status: 'stopped_user' }), 'you stopped this run');
});

test('typed blocked and canceled terminals keep distinct user-facing families', () => {
  const blocked = WS._terminalPresentationForTest({
    status: 'blocked', reason: 'agent_run_blocked',
    finalizationResult: { remainingWork: ['grant deploy access'] },
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.label, 'Blocked — needs you');
  assert.match(blocked.detail, /grant deploy access/i);

  const canceled = WS._terminalPresentationForTest({ status: 'canceled', reason: 'user_stop' });
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.label, 'You stopped this run');
  assert.match(canceled.detail, /nothing is running now/i);
});

test('stopped_early: amber "needs you" family, maps the orchestrator reason to a plain phrase', () => {
  const p = WS._terminalPresentationForTest({ status: 'stopped_early', reason: 'max_turns', source: 'cap' });
  assert.equal(p.family, 'stopped-early');
  assert.match(p.title, /Stopped early/i);
  assert.match(p.detail, /turn limit was reached/i);
  assert.match(p.detail, /Nothing is running now\.$/);

  // Unknown/future reason codes still produce a safe generic phrase instead
  // of leaking a raw enum value or throwing.
  const unknown = WS._terminalReasonPhraseForTest({ status: 'stopped_early', reason: 'some_future_reason' });
  assert.match(unknown, /limit was reached/i);
});

test('failed: red family, prefers providerError.userMessage over a generic phrase', () => {
  const withProvider = WS._terminalPresentationForTest({
    status: 'failed',
    reason: 'provider_error',
    providerError: { channelCode: 'MEMDA_STREAM_STALL', userMessage: 'Anthropic timed out mid-stream' }
  });
  assert.equal(withProvider.family, 'failed');
  // A `failed` terminal reads "Run failed", not "Run interrupted" — that copy
  // stays reserved for interrupted_infra/stopped_*.
  assert.match(withProvider.title, /Run failed.*Anthropic timed out mid-stream/);

  const withoutProvider = WS._terminalPresentationForTest({ status: 'failed', reason: 'unknown' });
  assert.match(withoutProvider.reasonPhrase, /failed before a final response/i);
});

test('failed/cli_auth_failed: title reads "Run failed — Codex could not authenticate…"', () => {
  const p = WS._terminalPresentationForTest({ status: 'failed', reason: 'cli_auth_failed' });
  assert.equal(p.family, 'failed');
  assert.match(p.title, /^Run failed — Codex could not authenticate/);
});

test('request invariant failures render the exact fail-closed copy and no-tool guarantee', () => {
  const p = WS._terminalPresentationForTest({
    status: 'failed',
    reason: 'request_validation_failed',
    providerError: {
      type: 'request_invariant',
      requestValidation: {
        provider: 'anthropic',
        modelFamily: 'claude-4',
        code: 'ANTHROPIC_EMPTY_THINKING',
        diagnosticId: 'diag-safe-123',
        repairAttempted: true,
        providerCalled: false,
        toolExecutionAllowed: false,
      },
    },
  });
  assert.equal(p.title, 'Memda stopped before sending an invalid provider request.');
  assert.match(p.detail, /No tool was run after this error was detected\./);
  assert.match(p.detail, /Nothing is running now\./);
  assert.deepEqual(plain(WS._terminalActionsForTest({ status: 'failed', reason: 'request_validation_failed' }, {})), {
    resume: true,
    retry: false,
    details: true,
  });
});

test('zero-output terminal evidence creates a stopped activity response instead of leaving the prompt waiting', () => {
  const terminal = {
    status: 'failed',
    reason: 'request_validation_failed',
    providerError: {
      type: 'request_invariant',
      userMessage: 'Anthropic rejected an invalid tool catalog.',
      providerCalled: false,
      toolExecutionAllowed: false,
    },
  };
  const activity = WS._stoppedLiveActivityMessageForTest(
    { toolCalls: [], providerAttempts: [], codingSummary: null },
    1234,
    'error',
    '',
    terminal,
    'prompt-1',
  );

  assert.ok(activity, 'terminal truth is renderable even when the model produced no output');
  assert.equal(activity.liveActivity, true);
  assert.equal(activity.metadata.completed, true);
  assert.equal(activity.metadata.stopped, true);
  assert.equal(activity.metadata.ownerMessageUuid, 'prompt-1');
  assert.deepEqual(plain(activity.metadata.terminal), terminal);
});

test('zero-output terminal evidence appends a terminal response when no assistant object exists', () => {
  const terminal = { status: 'failed', reason: 'provider_error' };
  const ws = {
    messages: [{ role: 'user', uuid: 'prompt-zero-output', content: 'work' }],
    messageCount: 1,
  };

  assert.equal(WS._appendStoppedTurnActivityForTest(ws, 'error', '', 2345, terminal), true);
  assert.equal(ws.messages.length, 2);
  assert.equal(ws.messageCount, 2);
  assert.equal(ws.messages[1].liveActivity, true);
  assert.equal(ws.messages[1].metadata.ownerMessageUuid, 'prompt-zero-output');
  assert.deepEqual(plain(ws.messages[1].metadata.terminal), terminal);
});

test('terminal-less zero-output legacy stop remains hidden until real activity exists', () => {
  assert.equal(WS._stoppedLiveActivityMessageForTest(
    { toolCalls: [], providerAttempts: [], codingSummary: null },
    1234,
    'error',
    '',
    null,
    'prompt-1',
  ), null);
});

test('late durable terminal upgrades an existing stopped activity instead of duplicating it', () => {
  const existing = WS._stoppedLiveActivityMessageForTest(
    { toolCalls: [], providerAttempts: [{ attempt: 1, message: 'Provider rejected request' }] },
    1234,
    'error',
    '',
    null,
    'prompt-1',
  );
  const ws = { messages: [{ role: 'user', uuid: 'prompt-1', content: 'work' }, existing], messageCount: 2 };
  const terminal = { status: 'failed', reason: 'provider_error' };

  assert.equal(WS._appendStoppedTurnActivityForTest(ws, 'error', '', 2345, terminal), true);
  assert.equal(ws.messages.length, 2);
  assert.deepEqual(plain(existing.metadata.terminal), terminal);
});

test('duplicate terminal delivery reuses the existing stopped activity', () => {
  const terminal = { status: 'failed', reason: 'provider_error', turnId: 'turn-1' };
  const existing = WS._stoppedLiveActivityMessageForTest(
    { toolCalls: [] },
    1234,
    'error',
    '',
    terminal,
    'prompt-1',
  );
  const ws = { messages: [{ role: 'user', uuid: 'prompt-1', content: 'work' }, existing], messageCount: 2 };

  assert.equal(WS._appendStoppedTurnActivityForTest(ws, 'error', '', 2345, terminal), true);
  assert.equal(ws.messages.length, 2);
  assert.strictEqual(ws.messages[1], existing);
});

test('replay-only omitted reasoning is suppressed while provider model_step_finished omissions remain visible', () => {
  assert.equal(WS._reasoningStatePresentationForTest({
    availability: 'enabled',
    visibility: 'omitted',
    source: 'replay',
    evidence: 'codec_only',
    reason: 'history_replay',
  }, 't1'), null);

  const genuine = WS._reasoningStatePresentationForTest({
    availability: 'enabled',
    visibility: 'omitted',
    source: 'provider',
    evidence: 'model_step_finished',
  }, 't2');
  assert.equal(genuine.label, 'No reasoning output was provided for this model step');
});

test('provider attempts are grouped into bounded unique classes with counts', () => {
  const grouped = plain(WS._providerAttemptClassesForTest([
    { attempt: 1, message: 'fetch failed for api key sk-secret-111111111111', providerError: { channel: 'transient_transport', status: 529 } },
    { attempt: 2, message: 'fetch failed for api key sk-secret-222222222222', providerError: { channel: 'transient_transport', status: 529 } },
    { attempt: 3, message: 'overloaded', providerError: { channel: 'retryable_infra', status: 529 } },
  ]));
  assert.deepEqual(grouped.map((item) => ({ count: item.count, channel: item.channel, status: item.status })), [
    { count: 2, channel: 'transient_transport', status: '529' },
    { count: 1, channel: 'retryable_infra', status: '529' },
  ]);
  assert.equal(JSON.stringify(grouped).includes('sk-secret'), false);
});

test('provider attempt summary stays compact instead of repeating class labels', () => {
  assert.equal(WS._providerAttemptSummaryForTest(11, [
    { channel: 'transient_transport', count: 10 },
    { channel: 'retryable_infra', count: 1 },
  ]), '11 attempts · 2 error types');
});

test('unclassified provider attempts never use raw error text as a grouping key', () => {
  const grouped = plain(WS._providerAttemptClassesForTest([
    { attempt: 1, message: 'request failed for private document alpha' },
    { attempt: 2, rawError: 'request failed for private document beta' },
  ]));
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].messageClass, 'unclassified');
  assert.equal(grouped[0].count, 2);
  assert.equal(JSON.stringify(grouped).includes('private document'), false);
});

test('interrupted_infra: red family, boot_sweep gets a distinct phrase from watchdog', () => {
  const bootSwept = WS._terminalPresentationForTest({ status: 'interrupted_infra', detectedBy: 'boot_sweep' });
  assert.equal(bootSwept.family, 'interrupted-infra');
  assert.match(bootSwept.reasonPhrase, /restarted/i);

  const watchdog = WS._terminalPresentationForTest({ status: 'interrupted_infra', detectedBy: 'watchdog' });
  assert.match(watchdog.reasonPhrase, /provider stopped responding/i);
});

test('legacy fallback (history with no `terminal`, only stopReason) still renders a card', () => {
  const legacyError = WS._terminalPresentationForTest({ stopReason: 'error' });
  assert.equal(legacyError.status, 'legacy');
  assert.match(legacyError.reasonPhrase, /error before a final response/i);
  assert.match(legacyError.detail, /Nothing is running now\.$/);

  const legacyCancelled = WS._terminalPresentationForTest({ stopReason: 'cancelled' });
  assert.match(legacyCancelled.reasonPhrase, /stopped before a final response/i);

  // Not a recognized legacy shape either (e.g. an unrelated object) -> no card.
  assert.equal(WS._terminalPresentationForTest({ foo: 'bar' }), null);
});

test('every non-completed status states "Nothing is running now." (mandatory copy rule)', () => {
  const cases = [
    { status: 'stopped_user' },
    { status: 'stopped_early', reason: 'deadline' },
    { status: 'failed', reason: 'timeout' },
    { status: 'interrupted_infra', detectedBy: 'watchdog' },
    { stopReason: 'error' },
    { stopReason: 'cancelled' },
  ];
  for (const terminal of cases) {
    const p = WS._terminalPresentationForTest(terminal);
    assert.ok(p, 'expected a presentation for ' + JSON.stringify(terminal));
    assert.match(p.detail, /Nothing is running now\.$/, JSON.stringify(terminal));
  }
});

test('decideTerminalActions: no card -> no buttons', () => {
  assert.deepEqual(plain(WS._terminalActionsForTest(null, {})), { resume: false, retry: false, details: false });
  assert.deepEqual(plain(WS._terminalActionsForTest({ status: 'completed' }, {})), { resume: false, retry: false, details: false });
});

test('decideTerminalActions: Resume + Details always render for every non-completed status; Retry only with a retryable attempt', () => {
  const statuses = [
    { status: 'stopped_user' },
    { status: 'stopped_early', reason: 'max_turns' },
    { status: 'failed', reason: 'provider_error' },
    { status: 'interrupted_infra', detectedBy: 'boot_sweep' },
    { stopReason: 'error' },   // legacy
    { stopReason: 'cancelled' }, // legacy
  ];
  for (const terminal of statuses) {
    const withoutAttempt = plain(WS._terminalActionsForTest(terminal, { hasRetryableAttempt: false }));
    assert.deepEqual(withoutAttempt, { resume: true, retry: false, details: true }, JSON.stringify(terminal));

    const withAttempt = plain(WS._terminalActionsForTest(terminal, { hasRetryableAttempt: true }));
    assert.deepEqual(withAttempt, { resume: true, retry: true, details: true }, JSON.stringify(terminal));
  }
});

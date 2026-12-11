'use strict';

// Reason-coverage gate:
// every member of memda's closed failureKind enum
// (packages/agent/coding/failure-kinds.js) must have a client-side phrase in
// memda-session.js's TERMINAL_FAILED_KIND_PHRASES — an enum addition without a
// rendering phrase fails here instead of silently falling back to the generic
// 'the run failed before a final response'. The reverse direction is enforced
// too: a phrase for a kind the enum no longer contains is dead copy.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { FAILURE_KINDS } = require('@memda/agent/coding/failure-kinds');

// Same IIFE-sandbox loader pattern as tests/memda-terminal-presentation.test.js.
function loadMemdaSessionForTest() {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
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
  vm.runInNewContext(code, sandbox);
  return sandbox.window.MemdaSession;
}

test('every memda failureKind has a client phrase, and no phrase is orphaned', () => {
  const WS = loadMemdaSessionForTest();
  const phrases = WS._terminalFailedKindPhrasesForTest;
  assert.ok(phrases && typeof phrases === 'object', 'phrase map must be exported for this gate');
  const kinds = [...FAILURE_KINDS].sort();
  // WORKSPACE_* are ledger reason codes (not failureKind enum members) that
  // carry their own phrase; they are the only allowed extras.
  const REASON_CODE_PHRASES = ['WORKSPACE_NOT_GIT', 'WORKSPACE_REVISION_ERROR'];
  const phraseKeys = Object.keys(phrases).filter((k) => !REASON_CODE_PHRASES.includes(k)).sort();
  for (const k of REASON_CODE_PHRASES) assert.ok(phrases[k], `reason-code phrase ${k} must exist`);
  assert.deepEqual(phraseKeys, kinds,
    'packages/agent/coding/failure-kinds.js and memda-session.js TERMINAL_FAILED_KIND_PHRASES must list the same kinds');
  for (const kind of kinds) {
    const phrase = phrases[kind];
    assert.equal(typeof phrase, 'string');
    assert.ok(phrase.trim().length >= 10, `phrase for ${kind} must be a real sentence fragment, got: ${JSON.stringify(phrase)}`);
  }
});

test('terminalReasonPhrase uses the kind phrase when no providerError/message detail exists', () => {
  const WS = loadMemdaSessionForTest();
  const phrase = WS._terminalReasonPhraseForTest({ status: 'failed', reason: 'provider_deadline' });
  assert.equal(phrase, 'the provider did not answer before its deadline');
  // Specific detail still wins over the kind phrase:
  const withMessage = WS._terminalReasonPhraseForTest({ status: 'failed', reason: 'provider_deadline', message: 'X detail' });
  assert.equal(withMessage, 'X detail');
  // Unknown kind falls back to the generic phrase, never throws:
  const unknown = WS._terminalReasonPhraseForTest({ status: 'failed', reason: 'kind_from_the_future' });
  assert.equal(unknown, 'the run failed before a final response');
});

test('failureDetail feeds the failed phrase: below message/providerError, above the kind phrase', () => {
  const WS = loadMemdaSessionForTest();
  const detail = 'relevant untracked path must be a regular file: ./scratch/';
  const t = { status: 'failed', reason: 'WORKSPACE_REVISION_ERROR', message: '', failureDetail: detail };
  assert.equal(WS._terminalReasonPhraseForTest(t), detail);
  assert.equal(WS._terminalPresentationForTest(t).title, 'Run failed — ' + detail);
  assert.equal(WS._terminalReasonPhraseForTest({ status: 'failed', reason: 'WORKSPACE_REVISION_ERROR', message: '', failureDetail: '' }), 'the workspace could not be snapshotted');
  assert.equal(WS._terminalReasonPhraseForTest({ status: 'failed', reason: 'WORKSPACE_NOT_GIT' }), 'the working directory is not a git worktree');
  assert.equal(WS._terminalReasonPhraseForTest({ ...t, message: 'M wins' }), 'M wins');
  assert.equal(WS._terminalReasonPhraseForTest({ ...t, message: 'M', providerError: { userMessage: 'P wins' } }), 'P wins');
});

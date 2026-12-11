'use strict';
// Honest reads at the choice-select verdict sites (Bug A) + click repair for a resume
// prompt latched AWAITING_USER when a click-time read PROVES the menu is gone (Bug B).
//
// server.js is a monolith with no exported internals, so — following the established pattern in
// tests/codex-resume-loading-server.test.js — the functions under test are sliced out of the
// source text by name and run in an isolated vm context with their free variables stubbed. This
// exercises the REAL code that ships, not a reimplementation of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const {
  RESUME_EVENT,
  RESUME_PHASE,
  createResumeAttempt,
  reduceResumeAttempt,
  serializeResumeAttempt,
  shouldVacatePrompt,
} = require('../lib/resume-attempt-state');

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'remote-sessions.js'))); // shard S1: the remote handlers live in the module
const mobileSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');


// The select_choice body calls these top-level helpers (same parts file); slice them with it.
const CHOICE_BODY_HELPERS = ['_parseRemoteChoiceNav', '_deliverRemoteChoiceNav', '_reconcileRemoteChoiceFingerprint', '_remoteChoiceCommitFrames'];

function loadFn(src, name, sandboxExtra) {
  const ctx = Object.assign({ console }, sandboxExtra || {});
  const names = name === '_selectRemoteTerminalChoiceBody' ? [...CHOICE_BODY_HELPERS, name] : [name];
  const text = names.map((n) => extractFunctionSource(src, n, { kind: 'function' }).text).join('\n');
  vm.runInNewContext(`${text}\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

// ── helper: build an attempt latched AWAITING_USER with a live prompt, via the real reducer ────
// (SPAWNED -> PTY_BYTES first, same as beginLoading() in resume-attempt-state.test.js — the
// reducer only accepts BLOCKING_PROMPT from SPAWNING/LOADING/STREAMING, never from PREPARING.)
function awaitingUserAttempt(generation = 1) {
  const created = createResumeAttempt({ sessionId: 's1', generation, startedAt: 0 });
  const spawned = reduceResumeAttempt(created, { type: RESUME_EVENT.SPAWNED, generation, at: 1 }).attempt;
  const loading = reduceResumeAttempt(spawned, {
    type: RESUME_EVENT.PTY_BYTES, generation, at: 5, byteCount: 32,
  }).attempt;
  const waiting = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation,
    at: 10,
    prompt: {
      kind: 'choice',
      fingerprint: 'fp-1',
      title: 'Pick one',
      options: [{ value: '1', label: 'Yes', selected: true }],
      canSelectStructurally: true,
    },
  });
  assert.equal(waiting.attempt.phase, RESUME_PHASE.AWAITING_USER);
  return waiting.attempt;
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// _getHeadlessTextRead — Bug A building block
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('_getHeadlessTextRead: success resolves {ok:true, text, reason:""}', async () => {
  const listeners = [];
  const headlessWorker = {
    on(evt, cb) { listeners.push(cb); },
    off(evt, cb) { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); },
    postMessage(msg) {
      queueMicrotask(() => listeners.forEach((cb) => cb({ type: 'text', requestId: msg.requestId, text: 'hello screen' })));
    },
  };
  const fn = loadFn(serverSrc, '_getHeadlessTextRead', {
    headlessWorker,
    CODEX_TERMINAL_TEXT_TIMEOUT_MS: 1200,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    String,
  });
  const result = JSON.parse(JSON.stringify(await fn('s1', 200)));
  assert.deepEqual(result, { ok: true, text: 'hello screen', reason: '' });
});

test('_getHeadlessTextRead: worker timeout resolves {ok:false, text:"", reason:"timeout"} — NOT collapsed to blank text', async () => {
  const headlessWorker = { on() {}, off() {}, postMessage() { /* never responds */ } };
  const fn = loadFn(serverSrc, '_getHeadlessTextRead', {
    headlessWorker,
    CODEX_TERMINAL_TEXT_TIMEOUT_MS: 1200,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    String,
  });
  const result = JSON.parse(JSON.stringify(await fn('s1', 20)));
  assert.deepEqual(result, { ok: false, text: '', reason: 'timeout' });
});

test('_getHeadlessTextRead: post throwing resolves {ok:false, reason:"post-failed"}', async () => {
  const headlessWorker = {
    on() {}, off() {},
    postMessage() { throw new Error('worker gone'); },
  };
  const fn = loadFn(serverSrc, '_getHeadlessTextRead', {
    headlessWorker,
    CODEX_TERMINAL_TEXT_TIMEOUT_MS: 1200,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    String,
  });
  const result = JSON.parse(JSON.stringify(await fn('s1', 200)));
  assert.deepEqual(result, { ok: false, text: '', reason: 'post-failed' });
});

test('_getHeadlessTextRead posts the SAME getText worker message _getHeadlessText posts (surface unchanged)', () => {
  const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'remote-sessions.js')));
  const readFn = extractFunctionSource(src, '_getHeadlessTextRead', { kind: 'function' }).text;
  const textFn = extractFunctionSource(src, '_getHeadlessText', { kind: 'function' }).text;
  assert.match(readFn, /type:\s*'getText'/);
  assert.match(textFn, /type:\s*'getText'/);
  // The guard: must NOT be wired to getViewportText/_getHeadlessViewportRead.
  assert.doesNotMatch(readFn, /getViewportText/);
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// Read failure at the selection site is honest, and the mobile outbox pauses it
// ═══════════════════════════════════════════════════════════════════════════════════════════════

function loadSelectRemoteTerminalChoice(overrides) {
  const sandbox = Object.assign({
    console,
    sessions: new Map([['s1', { id: 's1' }]]),
    _isLiveTerminalSession: () => true,
    _runtimeInputBaseForSession: () => ({}),
    _recordRuntimeInputAcceptedForSession: () => {},
    _recordRuntimeInputResultForSession: () => {},
    recordSessionDiagnostic: () => {},
    _getHeadlessTextRead: async () => ({ ok: true, text: '', reason: '' }),
    terminalChoice: { extractTerminalChoice: () => null, tappedOptionStillPresent: () => false, planChoiceKeystrokes: () => null, planFormSubmitKeystrokes: () => null },
    _resumeChoiceClickRepair: () => {},
    handleInput: () => {},
    _waitForTerminalRenderSettle: async () => {},
    SELECT_CHOICE_FRAME_GAP_MS: 0,
    setTimeout,
    Promise,
    String,
  }, overrides || {});
  sandbox._deps = sandbox; // shard S1: the moved body reads its server.js deps as `_deps.<name>`
  return loadFn(serverSrc, '_selectRemoteTerminalChoiceBody', sandbox);
}

test('a simulated read failure (worker timeout) yields choice_read_unavailable, not choice_prompt_not_found', async () => {
  const repairCalls = [];
  const fn = loadSelectRemoteTerminalChoice({
    _getHeadlessTextRead: async () => ({ ok: false, text: '', reason: 'timeout' }),
    _resumeChoiceClickRepair: (...args) => repairCalls.push(args),
  });
  const result = await fn({ ctmAuth: {} }, 's1', { value: '1' }, { id: 'm1' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'choice_read_unavailable');
  assert.notEqual(result.error, 'choice_prompt_not_found');
  // Returns BEFORE any repair logic — an unreadable screen is not proof of anything.
  assert.equal(repairCalls.length, 0);
});

test('(contrast): a genuinely readable screen with no menu still yields choice_prompt_not_found', async () => {
  const fn = loadSelectRemoteTerminalChoice({
    _getHeadlessTextRead: async () => ({ ok: true, text: 'nothing interesting here', reason: '' }),
  });
  const result = await fn({ ctmAuth: {} }, 's1', { value: '1' }, { id: 'm1' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'choice_prompt_not_found');
});

test('mobile outbox settles choice_read_unavailable as not_delivered; choice_prompt_not_found and choice_stale remain non-retryable', () => {
  // remoteOutboxFailureIsRetryable and its dependencies, sliced from the REAL public/m/app.js,
  // with the actual command outcome policy supplied as its window dependency.
  function sliceConst(src, name) {
    const marker = `const ${name} =`;
    const start = src.indexOf(marker);
    assert.ok(start >= 0, 'missing const ' + name);
    let i = start + marker.length;
    let depth = 0;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (c === ';' && depth === 0) { i++; break; }
    }
    return src.slice(start, i);
  }

  const commandOutcomePolicy = require('../public/m/command-outcome-policy');
  // The sliced const and helpers read the phone's global instance exactly as the page does, so the
  // real principal-access module is supplied alongside the outcome policy — TRANSIENT_AUTH_RETRY_CODES
  // is app.js's own reference to window.CTMMobilePrincipalAccess.TRANSIENT_AUTH_RETRY_CODES.
  const principalAccess = require('../public/m/principal-access');
  const ctx = {
    console,
    window: {
      CTMMobileCommandOutcomePolicy: commandOutcomePolicy,
      CTMMobilePrincipalAccess: principalAccess,
    },
  };
  const parts = [
    sliceConst(mobileSrc, 'REMOTE_OUTBOX_MESSAGE_TYPES'),
    sliceConst(mobileSrc, 'REMOTE_OUTBOX_RETRYABLE_ERRORS'),
    sliceConst(mobileSrc, 'REMOTE_OUTBOX_NON_RETRYABLE_ERRORS'),
    sliceConst(mobileSrc, 'TRANSIENT_AUTH_RETRY_CODES'),
    extractFunctionSource(mobileSrc, 'remoteOutboxEntryIsMessage', { kind: 'function' }).text,
    extractFunctionSource(mobileSrc, 'responseErrorCode', { kind: 'function' }).text,
    extractFunctionSource(mobileSrc, 'normalizedAuthErrorCode', { kind: 'function' }).text,
    extractFunctionSource(mobileSrc, 'responseAuthErrorCode', { kind: 'function' }).text,
    extractFunctionSource(mobileSrc, 'remoteOutboxErrorCode', { kind: 'function' }).text,
    extractFunctionSource(mobileSrc, 'remoteOutboxFailureIsRetryable', { kind: 'function' }).text,
  ];
  vm.runInNewContext(parts.join('\n') + '\nthis._fn = remoteOutboxFailureIsRetryable;', ctx);
  const isRetryable = ctx._fn;

  const controlEntry = { type: 'session.select_choice' };
  const readUnavailable = { payload: { error: 'choice_read_unavailable' } };
  assert.equal(
    isRetryable(controlEntry, readUnavailable),
    false,
    'choice_read_unavailable must not be auto-retried',
  );
  assert.equal(
    commandOutcomePolicy.classifyFailure(controlEntry, readUnavailable),
    'not_delivered',
    'the registry marks choice_read_unavailable effect:none, retry:user — a definite no-effect refusal offering Send again, never the deleted park',
  );
  assert.equal(
    isRetryable(controlEntry, { payload: { error: 'choice_prompt_not_found' } }),
    false,
    'choice_prompt_not_found must stay non-retryable',
  );
  assert.equal(
    isRetryable(controlEntry, { payload: { error: 'choice_stale' } }),
    false,
    'unrelated choice_* codes are unaffected',
  );
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// Click repair: vacate vs mark-stale, asserted on the SERIALIZED wire payload
// ═══════════════════════════════════════════════════════════════════════════════════════════════

function loadClickRepair(overrides) {
  const sandbox = Object.assign({
    console,
    sessions: new Map(),
    RESUME_CLICK_REPAIR_ENABLED: true,
    RESUME_PHASE,
    RESUME_EVENT,
    shouldVacatePrompt,
    _providerActivelyGenerating: () => false,
    stripAnsi: (s) => String(s || ''),
    _resumeLifecycleCoordinator: { dispatch: () => {} },
    recordSessionDiagnostic: () => {},
    serializeResumeAttempt,
    _publishResumeLifecycle: () => {},
    errorSink: { report: () => {} },
    String,
    Date,
  }, overrides || {});
  return loadFn(serverSrc, '_resumeChoiceClickRepair', sandbox);
}

test('activelyGenerating:true dispatches PROMPT_VACATED', () => {
  const attempt = awaitingUserAttempt(3);
  const session = { id: 's1', _resumeAttemptState: attempt, _launchPlanGeneration: 3 };
  const dispatched = [];
  const fn = loadClickRepair({
    sessions: new Map([['s1', session]]),
    _providerActivelyGenerating: () => true,
    _resumeLifecycleCoordinator: { dispatch: (sess, event) => dispatched.push({ sess, event }) },
  });

  fn('s1', session, 'live viewport text with no menu');

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].event.type, RESUME_EVENT.PROMPT_VACATED);
  assert.equal(dispatched[0].event.generation, 3);
  assert.equal(dispatched[0].event.reason, 'click-repair');
});

test('activelyGenerating:false sets prompt.stale===true on the SERIALIZED (wire) payload', () => {
  const attempt = awaitingUserAttempt(3);
  const session = { id: 's1', _resumeAttemptState: attempt, _launchPlanGeneration: 3 };
  let publishedWire = null;
  const fn = loadClickRepair({
    sessions: new Map([['s1', session]]),
    _providerActivelyGenerating: () => false,
    _publishResumeLifecycle: (sess, wire) => { publishedWire = wire; },
  });

  fn('s1', session, 'live viewport text with no menu');

  // This is the whole point of the clonePrompt allowlist trap: assert on the SERIALIZED
  // wire object handed to _publishResumeLifecycle, not the internal attempt.prompt.
  assert.ok(publishedWire, 'expected a republish');
  assert.equal(publishedWire.prompt.stale, true);
  // Prove it really went through serializeResumeAttempt's allowlisted clonePrompt, not a raw
  // pass-through of the internal object.
  assert.notEqual(publishedWire.prompt, session._resumeAttemptState.prompt);
  // And the internal attempt was mutated too (the source of truth for future reads).
  assert.equal(session._resumeAttemptState.prompt.stale, true);
});

test('a genuine choice_prompt_not_found on a session NOT latched AWAITING_USER repairs nothing', () => {
  const readyAttempt = { ...awaitingUserAttempt(3), phase: RESUME_PHASE.READY };
  const session = { id: 's1', _resumeAttemptState: readyAttempt, _launchPlanGeneration: 3 };
  const dispatched = [];
  let published = false;
  const fn = loadClickRepair({
    sessions: new Map([['s1', session]]),
    _providerActivelyGenerating: () => true,
    _resumeLifecycleCoordinator: { dispatch: (...a) => dispatched.push(a) },
    _publishResumeLifecycle: () => { published = true; },
  });

  fn('s1', session, 'anything');

  assert.equal(dispatched.length, 0);
  assert.equal(published, false);
});

test('CTM_RESUME_CLICK_REPAIR=0 (RESUME_CLICK_REPAIR_ENABLED false) — repair never runs', () => {
  const attempt = awaitingUserAttempt(3);
  const session = { id: 's1', _resumeAttemptState: attempt, _launchPlanGeneration: 3 };
  const dispatched = [];
  let published = false;
  const fn = loadClickRepair({
    RESUME_CLICK_REPAIR_ENABLED: false,
    sessions: new Map([['s1', session]]),
    _providerActivelyGenerating: () => true,
    _resumeLifecycleCoordinator: { dispatch: (...a) => dispatched.push(a) },
    _publishResumeLifecycle: () => { published = true; },
  });

  fn('s1', session, 'anything');

  assert.equal(dispatched.length, 0);
  assert.equal(published, false);
  // Untouched — clonePrompt already stamps stale:false at prompt creation; the gate must leave it
  // exactly as-is rather than flip it.
  assert.equal(session._resumeAttemptState.prompt.stale, false);
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// closed-loop verify block: only the unreadable-read branch was added
// ═══════════════════════════════════════════════════════════════════════════════════════════════

test('closed-loop verify still refuses to commit when the option did not land (choice_verify_failed unchanged)', async () => {
  const results = [];
  const fn = loadSelectRemoteTerminalChoice({
    _getHeadlessTextRead: async () => ({ ok: true, text: 'menu still here', reason: '' }),
    terminalChoice: {
      extractTerminalChoice: (text) => {
        if (text === 'menu still here') {
          return { fingerprint: 'fp', options: [{ value: '1', label: 'A' }, { value: '2', label: 'B' }], selectedIndex: 0, requiresSubmit: false };
        }
        // post-navigation verify read: target ordinal not selected -> did not land
        return { fingerprint: 'fp2', options: [{ value: '1', label: 'A', selected: false }, { value: '2', label: 'B', selected: false }] };
      },
      tappedOptionStillPresent: () => true,
      planChoiceKeystrokes: () => ({ strategy: 'arrows', navFrames: ['\x1b[B'], commitFrame: '\r', targetOrdinal: 1, delta: 1 }),
      planFormSubmitKeystrokes: () => null,
    },
    _recordRuntimeInputResultForSession: (...a) => results.push(a),
  });
  const result = await fn({ ctmAuth: {} }, 's1', { value: '2' }, { id: 'm1' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'choice_verify_failed');
});

test('verify-stage read failure reports choice_read_unavailable (unverified), not choice_verify_failed', async () => {
  let verifyCalls = 0;
  const fn = loadSelectRemoteTerminalChoice({
    _getHeadlessTextRead: async () => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        return { ok: true, text: 'menu still here', reason: '' };
      }
      return { ok: false, text: '', reason: 'timeout' };
    },
    terminalChoice: {
      extractTerminalChoice: () => ({ fingerprint: 'fp', options: [{ value: '1', label: 'A' }, { value: '2', label: 'B' }], selectedIndex: 0, requiresSubmit: false }),
      tappedOptionStillPresent: () => true,
      planChoiceKeystrokes: () => ({ strategy: 'arrows', navFrames: ['\x1b[B'], commitFrame: '\r', targetOrdinal: 1, delta: 1 }),
      planFormSubmitKeystrokes: () => null,
    },
  });
  const result = await fn({ ctmAuth: {} }, 's1', { value: '2' }, { id: 'm1' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'choice_read_unavailable');
  assert.notEqual(result.error, 'choice_verify_failed');
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════
// The "still waiting" watchdog's tail re-request: `resubscribeTerminalTail()` in
// public/m/app.js is the ONE send the watchdog body makes (armChoiceStillWaitingTimer, ~12811).
// It is a no-op unless the socket is OPEN by the app's own `isWsOpen` definition, so a fake
// socket that is not open at that instant silently swallows the re-request. Sliced from the REAL
// app.js; this pins the helper's send/no-send contract without a browser.
// ═══════════════════════════════════════════════════════════════════════════════════════════════

function loadResubscribeTerminalTail(ws, extraState = {}) {
  const ctx = {
    console,
    WebSocket: { OPEN: 1, CONNECTING: 0 },
    state: { ws, activeStreamSessionId: '', activeSession: null, ...extraState },
    window: { ClientErrors: { report: () => {} } },
  };
  const parts = [
    extractFunctionSource(mobileSrc, 'wsOpenState', { kind: 'function' }).text,
    extractFunctionSource(mobileSrc, 'isWsOpen', { kind: 'function' }).text,
    extractFunctionSource(mobileSrc, 'resubscribeTerminalTail', { kind: 'function' }).text,
  ];
  vm.runInNewContext(parts.join('\n') + '\nthis._fn = resubscribeTerminalTail;', ctx);
  return ctx._fn;
}

const openWs = (sent) => ({ readyState: 1, send: (data) => sent.push(JSON.parse(data)) });

test('resubscribeTerminalTail sends one subscribe-terminal-tail on an OPEN socket', () => {
  const sent = [];
  const resubscribe = loadResubscribeTerminalTail(openWs(sent), { activeStreamSessionId: 's1' });
  assert.equal(resubscribe(), true);
  assert.deepEqual(sent, [{ type: 'subscribe-terminal-tail', sessionId: 's1' }]);
});

test('resubscribeTerminalTail falls back to the active session id', () => {
  const sent = [];
  const resubscribe = loadResubscribeTerminalTail(openWs(sent), { activeSession: { id: 's2' } });
  assert.equal(resubscribe(), true);
  assert.deepEqual(sent, [{ type: 'subscribe-terminal-tail', sessionId: 's2' }]);
});

test('resubscribeTerminalTail sends NOTHING on a closed/connecting socket (the harness must answer the app ping to reach the open state)', () => {
  for (const readyState of [0, 2, 3, undefined]) {
    const sent = [];
    const resubscribe = loadResubscribeTerminalTail(readyState === undefined ? null : { readyState, send: (d) => sent.push(d) }, { activeStreamSessionId: 's1' });
    assert.equal(resubscribe(), false, `readyState ${readyState} must not claim a re-request`);
    assert.deepEqual(sent, [], `readyState ${readyState} must not send`);
  }
});

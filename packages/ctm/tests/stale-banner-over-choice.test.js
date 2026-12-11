'use strict';

// Regression for "Approval needed: <prose> — <verifier reasoning>" stranded on top of
// a Claude AskUserQuestion (the agent asking the USER to pick): a
// stale escalation banner. Encodes the decisions the
// server makes, over a representative frame, using the real modules so the contract
// can't silently regress:
//   Fix 1 — the auto-approver SKIPS a choice/question menu (evaluateWaitState=choice),
//           so the verifier never runs on it and no bogus "Approval needed" banner.
//   Fix 2 — the menu classifies as choice even with the interleaved ALLOW/ASK table
//           and even when rendered inside a box frame (border-prefixed option rows).
//   Fix 3 — reconcile supersedes an ESCALATION-owned banner the moment the live frame
//           is a choice (shouldSupersedeEscalation), even inside the quiet window.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { evaluateWaitState, shouldSupersedeEscalation } = require('../lib/wait-state');
const { extractFunctionSource } = require('./helpers/source-slice');
const promptIntent = require('../lib/prompt-intent');

const SERVER_SRC = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// _startPromptIntentClassification (extracted below) only chains promise
// microtasks (Promise.resolve().then()...finally()) -- it never schedules a
// real timer -- so settling it needs a macrotask boundary to drain those
// microtasks, not a numeric sleep.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

const PROVIDER = 'claude-code';

// A SYNTHETIC frame, invented for this test (not captured from any session). It has the shape this
// guards against: an "Example menu scope" AskUserQuestion with the ALLOW/ASK/DENY table interleaved to
// the right of the option rows, and a short agent message above it (the prose a stale banner had
// scraped as a label).
const CHOICE_FRAME = [
  '  A synthetic agent message that the stale banner must not scrape as a label:',
  '  it sits above the question menu and is not the question itself.',
  '',
  ' ☐ Example menu scope',
  '',
  'How broadly should the coding agent auto-approve shell commands? (A synthetic',
  'question written for this test — it decides which file-mutating commands run',
  'unattended, per run.)',
  '',
  '❯ 1. Standard (recommended)        ALLOW  mkdir / touch / ln / mktemp',
  '  2. Broad                         ALLOW  git add / commit / init / checkout',
  '  3. Basic                         ASK    cp / mv / tee',
  '  4. Point elsewhere now           ASK    curl / wget / git push',
  '                                   DENY   rm / chmod / chown / sudo / dd',
  '',
  '  Notes: press n to add notes',
  'Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel',
].join('\n');

describe('stale approval banner over an AskUserQuestion', () => {
  test('Fix 1: the reported AskUserQuestion classifies as choice (approver skips it)', () => {
    const ws = evaluateWaitState({ providerId: PROVIDER, viewportText: CHOICE_FRAME });
    assert.equal(ws.kind, 'choice', 'the menu (with the interleaved ALLOW/ASK table) must read as a choice, not an approval');
    // The server guard in _handleApprovalDetection returns when kind === 'choice', so
    // the verifier never runs on the question and no escalation banner is raised here.
    assert.ok(/auto-approve shell commands/i.test(ws.label), 'label is the question, not the scraped prose');
  });

  test('Fix 3: reconcile supersedes an escalation-owned banner once the frame is a choice', () => {
    const ws = evaluateWaitState({ providerId: PROVIDER, viewportText: CHOICE_FRAME });
    // The stale banner was raised by an earlier real-command escalation (owner:escalation).
    assert.equal(shouldSupersedeEscalation({ prevOwner: 'escalation', wsKind: ws.kind }), true,
      'an escalation-owned card must yield to a live choice frame');
  });

  test('Fix 3: the supersede predicate is narrow (only escalation + choice)', () => {
    assert.equal(shouldSupersedeEscalation({ prevOwner: 'escalation', wsKind: 'choice' }), true);
    // A reconcile-owned card is handled by the normal choice/clear branches, not this path.
    assert.equal(shouldSupersedeEscalation({ prevOwner: 'reconcile', wsKind: 'choice' }), false);
    // A genuine escalation whose approval is still live must NOT be dropped.
    assert.equal(shouldSupersedeEscalation({ prevOwner: 'escalation', wsKind: 'approval' }), false);
    assert.equal(shouldSupersedeEscalation({ prevOwner: 'escalation', wsKind: 'none' }), false);
    assert.equal(shouldSupersedeEscalation({}), false);
  });
});

// On a structural `choice` frame (e.g. the AskUserQuestion above), the
// prompt-intent classifier settles (AI verdict or timeout fallback) but never
// re-entered the wait-state machinery -- only 'approval' did. On a loaded host
// the load-gated sweep (_runReconcileWaitStateSweep) never fires either, so the
// card silently never gets raised. Fix: BOTH settle paths (.then and .catch) of
// _startPromptIntentClassification re-enter reconcileSessionWaitState(sessionId).
describe('prompt-intent settle re-enters reconcile', () => {
  function loadStartPromptIntentClassification(overrides) {
    // The function arms a deadline timer; a fake setTimeout records it (never runs a real timer).
    const armedTimers = [];
    const evaluationRequests = [];
    const sandbox = Object.assign({
      console: { log() {} },
      armedTimers,
      evaluationRequests,
      PROMPT_INTENT_HOLD_MS: 6000,
      setTimeout: (callback, ms) => { const timer = { callback, ms, unrefCalled: false, unref() { timer.unrefCalled = true; return timer; } }; armedTimers.push(timer); return timer; },
      _statusBindings: { scheduleWaitEvaluation: (session, reason) => { evaluationRequests.push([session && session.id, reason]); } },
      sessions: new Map([['sess-1', { id: 'sess-1', title: 't', cwd: '/tmp' }]]),
      _promptIntentInflight: new Set(),
      _promptIntentCache: promptIntent.createIntentVerdictCache(4),
      _promptIntentPending: new Map([['sess-1', { fp: 'intent:abc', deadline: Date.now() + 6000 }]]),
      evaluateWaitState: () => ({ kind: 'choice' }),
      promptIntent: { classifyPromptIntent: async () => ({ intent: 'unknown', error: 'no provider' }) },
      _handleApprovalDetection: () => { throw new Error('_handleApprovalDetection should not be called'); },
      reconcileSessionWaitState: () => { throw new Error('reconcileSessionWaitState stub not provided'); },
    }, overrides || {});
    const ctx = vm.createContext(sandbox);
    vm.runInContext(
      extractFunctionSource(SERVER_SRC, '_startPromptIntentClassification', { kind: 'function' }).text
        + '\nthis._fn = _startPromptIntentClassification;',
      ctx
    );
    return { fn: ctx._fn, sandbox: ctx };
  }

  test('1. AI unavailable (resolves unknown), structural choice -> reconcile re-entered once, pending cleared, cache fallback', async () => {
    let reconcileCalls = [];
    const { fn, sandbox } = loadStartPromptIntentClassification({
      reconcileSessionWaitState: (sid) => { reconcileCalls.push(sid); return Promise.resolve(); },
    });
    fn('sess-1', 'intent:abc', 'claude-code', 'some viewport text', ['nonyesno-menu-with-approval-question']);
    await flush();
    assert.deepEqual(reconcileCalls, ['sess-1'], 'reconcileSessionWaitState must be called exactly once with the session id');
    assert.equal(sandbox._promptIntentPending.has('sess-1'), false, 'pending entry must be cleared');
    const cached = sandbox._promptIntentCache.get('sess-1', 'intent:abc');
    assert.ok(cached, 'cache entry must be written');
    assert.equal(cached.intent, null);
    assert.equal(cached.source, 'fallback');
  });

  test('2. classifier REJECTS -> reconcile re-entered once, cache written as fallback, pending cleared', async () => {
    let reconcileCalls = [];
    const { fn, sandbox } = loadStartPromptIntentClassification({
      promptIntent: { classifyPromptIntent: async () => { throw new Error('classifier boom'); } },
      reconcileSessionWaitState: (sid) => { reconcileCalls.push(sid); return Promise.resolve(); },
    });
    fn('sess-1', 'intent:abc', 'claude-code', 'some viewport text', ['nonyesno-menu-with-approval-question']);
    await flush();
    assert.deepEqual(reconcileCalls, ['sess-1'], 'reconcileSessionWaitState must be called exactly once even on classifier rejection');
    assert.equal(sandbox._promptIntentPending.has('sess-1'), false, 'pending entry must be cleared');
    const cached = sandbox._promptIntentCache.get('sess-1', 'intent:abc');
    assert.ok(cached, 'cache entry must be written');
    assert.equal(cached.intent, null);
    assert.equal(cached.source, 'fallback');
  });

  test('3. AI says approval -> _handleApprovalDetection called AND reconcile re-entered once', async () => {
    let reconcileCalls = [];
    let approvalCalls = [];
    const { fn } = loadStartPromptIntentClassification({
      promptIntent: { classifyPromptIntent: async () => ({ intent: 'approval' }) },
      evaluateWaitState: () => ({ kind: 'approval' }),
      _handleApprovalDetection: (sid, text, providerId, source) => { approvalCalls.push([sid, source]); },
      reconcileSessionWaitState: (sid) => { reconcileCalls.push(sid); return Promise.resolve(); },
    });
    fn('sess-1', 'intent:abc', 'claude-code', 'some viewport text', []);
    await flush();
    assert.deepEqual(approvalCalls, [['sess-1', 'intent-resolved']], '_handleApprovalDetection must still run for an approval verdict');
    assert.deepEqual(reconcileCalls, ['sess-1'], 'reconcile must ALSO be re-entered for an approval verdict');
  });

  test('4. re-entry is loop-safe: a concurrent call with the same in-flight key is a no-op', async () => {
    let reconcileCalls = [];
    const { fn, sandbox } = loadStartPromptIntentClassification({
      reconcileSessionWaitState: (sid) => { reconcileCalls.push(sid); return Promise.resolve(); },
    });
    fn('sess-1', 'intent:abc', 'claude-code', 'some viewport text', []);
    // Second call with the identical (sessionId, fp) key while the first is still
    // in-flight (inflight Set is only cleared in .finally, which has not run yet
    // because we have not awaited/flushed between the two calls).
    fn('sess-1', 'intent:abc', 'claude-code', 'some viewport text', []);
    await flush();
    assert.deepEqual(reconcileCalls, ['sess-1'], 'a duplicate in-flight call must not double the reconcile re-entry');
  });

  test('5. the intent deadline timer is armed at PROMPT_INTENT_HOLD_MS + 50, unref\'d, and re-enters the wait-evaluation scheduler', () => {
    const { fn, sandbox } = loadStartPromptIntentClassification({
      reconcileSessionWaitState: () => Promise.resolve(),
    });
    fn('sess-1', 'intent:abc', 'claude-code', 'some viewport text', []);
    assert.equal(sandbox.armedTimers.length, 1, 'exactly one deadline timer is armed');
    const [timer] = sandbox.armedTimers;
    assert.equal(timer.ms, sandbox.PROMPT_INTENT_HOLD_MS + 50);
    assert.equal(timer.unrefCalled, true, 'the timer must not hold the process open');
    timer.callback();
    assert.deepEqual(sandbox.evaluationRequests, [['sess-1', 'intent-deadline']]);
  });

  test('resolveIntentDecision: a cached fallback for the same fp yields {action: fallback} (the property loop-safety rests on)', () => {
    const decision = promptIntent.resolveIntentDecision({
      cachedFp: 'intent:abc', cachedIntent: null,
      pendingFp: undefined, pendingDeadline: undefined,
      fp: 'intent:abc', now: Date.now(), holdMs: 6000,
    });
    assert.deepEqual(decision, { action: 'fallback' });
  });
});

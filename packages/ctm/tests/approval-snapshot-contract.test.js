'use strict';

// The approval-delivery / host-skew contract, "Old-host replay" /
// "Stable-frame delivery under load"):
// A headless snapshot's `writesPending` is advisory
// only (never sets state:'missing'), a reply lacking `contractVersion` fails
// closed as `host_contract_mismatch`, and two-sample stability drives
// `stable`/`prompt_not_stable`.

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');

const { getProvider } = require('../providers');
const approvalAgent = require('../approval-agent');
const { _requestHeadlessSnapshot, _currentProviderInteraction, classifyProviderInteraction } = approvalAgent;
const threadedWidget = require('./fixtures/codex-threaded-widget');

const CODEX_APPROVAL = [
  'Would you like to run the following command?',
  'Reason: Inspect the local repository.',
  '$ git status',
  '› 1. Yes, proceed (y)',
  '  2. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel',
].join('\n');

function admittedCodexInteraction() {
  const classified = classifyProviderInteraction(CODEX_APPROVAL, 'codex');
  assert.equal(classified.valid, true, 'fixture must classify as a valid codex approval');
  return classified.interaction;
}

test('approval-block stability survives viewport churn but refuses a changed block', async () => {
  const interaction = admittedCodexInteraction();
  const sample = (text, fp) => Object.freeze({ state: 'present', contractVersion: 2, text, fp });
  const a = await _currentProviderInteraction('block-proof', interaction, null, async () => sample('Working 1\n' + CODEX_APPROVAL, 'a'), { requireStable: false });
  const b = await _currentProviderInteraction('block-proof', interaction, null, async () => sample('Working 2\n' + CODEX_APPROVAL, 'b'), { priorApprovalFp: a.snapshot.approvalFp });
  assert.equal(b.samePrompt, true);
  assert.equal(b.stable, true);
  const changed = await _currentProviderInteraction('block-proof', interaction, null, async () => sample(CODEX_APPROVAL.replace('git status', 'git diff'), 'b'), { priorApprovalFp: a.snapshot.approvalFp });
  assert.equal(changed.unavailable, true);
});

// A fake headlessWorker: postMessage(req) triggers `reply(req)` (via `on('message', cb)`)
// on the next microtask, letting each test script an exact getViewportText answer.
function fakeHeadlessWorker(replyFn) {
  const emitter = new EventEmitter();
  return {
    postMessage(msg) {
      const reply = replyFn(msg);
      if (reply === undefined) return; // simulate "never answers" (timeout path)
      queueMicrotask(() => emitter.emit('message', reply));
    },
    on: (...args) => emitter.on(...args),
    off: (...args) => emitter.off(...args),
  };
}

test('writesPending:true with missing:false yields state:present (advisory only)', async () => {
  const worker = fakeHeadlessWorker(req => ({
    type: 'viewport-text', sessionId: req.sessionId, requestId: req.requestId,
    contractVersion: 2, text: 'hello', fp: 'fp-1', missing: false, writesPending: true,
    frameGeneration: 1, queueWaitMs: 5,
  }));
  const snapshot = await _requestHeadlessSnapshot(worker, 'sess-ac1a');
  assert.equal(snapshot.state, 'present');
  assert.equal(snapshot.writesPending, true);
  assert.equal(snapshot.contractVersion, 2);
});

test('writesPending:true never contributes to `state` in _currentProviderInteraction either', async () => {
  const interaction = admittedCodexInteraction();
  const worker = fakeHeadlessWorker(req => ({
    type: 'viewport-text', sessionId: req.sessionId, requestId: req.requestId,
    contractVersion: 2, text: CODEX_APPROVAL, fp: 'fp-1', missing: false, writesPending: true,
    frameGeneration: 1, queueWaitMs: 5,
  }));
  const result = await _currentProviderInteraction('sess-ac1a-2', interaction, worker, undefined, { requireStable: false });
  assert.notEqual(result.unavailable, true, 'must not be unavailable due to writesPending');
  assert.equal(result.samePrompt, true);
  assert.equal(result.evidenceCode, 'same_prompt');
});

test('a reply without contractVersion fails closed as host_contract_mismatch, terminal, zero retries', async () => {
  const interaction = admittedCodexInteraction();
  let calls = 0;
  const snapshotProvider = async () => {
    calls += 1;
    // Old host shape: present text, no contractVersion field at all.
    return { state: 'present', missing: false, text: CODEX_APPROVAL, fp: 'fp-1', writesPending: true };
  };
  const result = await _currentProviderInteraction('sess-ac1b', interaction, null, snapshotProvider);
  assert.equal(result.unavailable, true);
  assert.equal(result.terminal, true);
  assert.equal(result.evidenceCode, 'host_contract_mismatch');
  assert.equal(calls, 1, 'zero retries — the function itself never re-samples');
});

test('exactly one [approval-host] log line per session per 60s (throttled)', async () => {
  const interaction = admittedCodexInteraction();
  const snapshotProvider = async () => ({ state: 'present', missing: false, text: CODEX_APPROVAL, contractVersion: 1 });
  const originalWarn = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    await _currentProviderInteraction('sess-ac1b-throttle', interaction, null, snapshotProvider);
    await _currentProviderInteraction('sess-ac1b-throttle', interaction, null, snapshotProvider);
    await _currentProviderInteraction('sess-ac1b-throttle', interaction, null, snapshotProvider);
  } finally {
    console.warn = originalWarn;
  }
  const hostLines = lines.filter(l => l.startsWith('[approval-host]'));
  assert.equal(hostLines.length, 1, `expected exactly one throttled log line, got: ${JSON.stringify(hostLines)}`);
  // sessionId is truncated to 8 chars in the log line, matching spec's `session=<8>`.
  assert.match(hostLines[0], /^\[approval-host\] session=sess-ac1 evidenceCode=host_contract_mismatch contractVersion=1 required=2$/);
});

test('a contractVersion:2 reply (or legacy string) is NOT a contract mismatch', async () => {
  const interaction = admittedCodexInteraction();
  const objectResult = await _currentProviderInteraction(
    'sess-ac1b-ok', interaction, null,
    async () => ({ state: 'present', missing: false, text: CODEX_APPROVAL, contractVersion: 2, fp: 'fp-1' }),
    { requireStable: false },
  );
  assert.notEqual(objectResult.evidenceCode, 'host_contract_mismatch');

  const legacyStringResult = await _currentProviderInteraction(
    'sess-ac1b-legacy', interaction, null, async () => CODEX_APPROVAL, { requireStable: false },
  );
  assert.notEqual(legacyStringResult.evidenceCode, 'host_contract_mismatch');
  assert.equal(legacyStringResult.samePrompt, true);
});

test('two samples with the same fp -> stable:true', async () => {
  const interaction = admittedCodexInteraction();
  const result = await _currentProviderInteraction(
    'sess-ac1c-stable', interaction, null,
    async () => ({ state: 'present', missing: false, text: CODEX_APPROVAL, contractVersion: 2, fp: 'same-fp' }),
    { requireStable: true, priorFp: 'same-fp' },
  );
  assert.equal(result.stable, true);
  assert.notEqual(result.evidenceCode, 'prompt_not_stable');
  assert.equal(result.samePrompt, true);
});

test('two samples with a different fp -> stable:false, evidenceCode prompt_not_stable', async () => {
  const interaction = admittedCodexInteraction();
  let calls = 0;
  const result = await _currentProviderInteraction(
    'sess-ac1c-unstable', interaction, null,
    async () => { calls += 1; return { state: 'present', missing: false, text: CODEX_APPROVAL, contractVersion: 2, fp: 'fp-B' }; },
    { requireStable: true, priorFp: 'fp-A' },
  );
  assert.equal(result.stable, false);
  assert.equal(result.evidenceCode, 'prompt_not_stable');
  assert.equal(result.unavailable, true);
  assert.equal(calls, 1, 'zero retries — the function samples exactly once per call');
});

test('requireStable:false (today\'s scheduler behavior) never gates on fp', async () => {
  const interaction = admittedCodexInteraction();
  const result = await _currentProviderInteraction(
    'sess-ac1c-off', interaction, null,
    async () => ({ state: 'present', missing: false, text: CODEX_APPROVAL, contractVersion: 2, fp: 'whatever' }),
    { requireStable: false, priorFp: '' },
  );
  assert.equal(result.samePrompt, true);
  assert.notEqual(result.evidenceCode, 'prompt_not_stable');
});

test('a missing snapshot maps to a valid enum evidenceCode, never state=missing from writesPending alone', async () => {
  const interaction = admittedCodexInteraction();
  const result = await _currentProviderInteraction(
    'sess-missing', interaction, null,
    async () => ({ state: 'missing', missing: true, text: '', contractVersion: 2, writesPending: false }),
  );
  assert.equal(result.unavailable, true);
  assert.equal(result.evidenceCode, 'headless_mirror_missing');
});

test('no headlessWorker and no snapshotProvider degrades to headless_mirror_missing, not host_contract_mismatch', async () => {
  const interaction = admittedCodexInteraction();
  const result = await _currentProviderInteraction('sess-no-worker', interaction, null, undefined, { requireStable: false });
  assert.equal(result.unavailable, true);
  assert.equal(result.evidenceCode, 'headless_mirror_missing');
});

test('_requestHeadlessSnapshot: no worker -> missing/headless_mirror_missing, contractVersion 0', async () => {
  const snapshot = await _requestHeadlessSnapshot(null, 'sess-x');
  assert.equal(snapshot.state, 'missing');
  assert.equal(snapshot.evidenceCode, 'headless_mirror_missing');
  assert.equal(snapshot.contractVersion, 0);
});

test('_requestHeadlessSnapshot: timeout -> state missing, evidenceCode headless_snapshot_timeout, writesPending stays false', async () => {
  const worker = fakeHeadlessWorker(() => undefined); // never answers
  const snapshot = await _requestHeadlessSnapshot(worker, 'sess-timeout', { timeoutMs: 10 });
  assert.equal(snapshot.state, 'missing');
  assert.equal(snapshot.evidenceCode, 'headless_snapshot_timeout');
  assert.equal(snapshot.writesPending, false);
});

test('_requestHeadlessSnapshot: positional timeoutMs (legacy call shape) still works', async () => {
  const worker = fakeHeadlessWorker(() => undefined);
  const snapshot = await _requestHeadlessSnapshot(worker, 'sess-positional', 10);
  assert.equal(snapshot.state, 'missing');
  assert.equal(snapshot.evidenceCode, 'headless_snapshot_timeout');
});

test('_requestHeadlessSnapshot: a synchronous postMessage throw is missing/headless_snapshot_post_failed', async () => {
  const worker = {
    postMessage() { throw new Error('boom'); },
    on() {}, off() {},
  };
  const snapshot = await _requestHeadlessSnapshot(worker, 'sess-throw');
  assert.equal(snapshot.state, 'missing');
  assert.equal(snapshot.evidenceCode, 'headless_snapshot_post_failed');
});

test('headless_snapshot_post_failed maps to reasonCode headless_mirror_missing one layer up', async () => {
  const interaction = admittedCodexInteraction();
  const worker = {
    postMessage() { throw new Error('boom'); },
    on() {}, off() {},
  };
  const result = await _currentProviderInteraction('sess-post-failed', interaction, worker, undefined);
  assert.equal(result.evidenceCode, 'headless_mirror_missing');
});

test('a provider revalidateInteraction throw yields provider_parse_failed and warns only the error name (never prompt text)', async () => {
  const interaction = admittedCodexInteraction();
  const provider = getProvider('codex');
  const original = provider.revalidateInteraction;
  provider.revalidateInteraction = () => { throw new TypeError('should not leak: ' + CODEX_APPROVAL); };
  const originalWarn = console.warn;
  const warnCalls = [];
  console.warn = (...args) => { warnCalls.push(args); };
  try {
    const result = await _currentProviderInteraction(
      'sess-revalidate-throw', interaction, null,
      async () => ({ state: 'present', missing: false, text: CODEX_APPROVAL, contractVersion: 2, fp: 'fp-1' }),
      { requireStable: false },
    );
    assert.equal(result.unavailable, true);
    assert.equal(result.evidenceCode, 'provider_parse_failed');
    assert.equal(warnCalls.length, 1);
    const joined = warnCalls[0].join(' ');
    assert.match(joined, /^\[approval-agent\] revalidate failed TypeError$/);
    assert.equal(joined.includes(CODEX_APPROVAL), false, 'must never log the prompt text');
  } finally {
    console.warn = originalWarn;
    provider.revalidateInteraction = original;
  }
});

test('an unstable unscoped sample still fires the approval_block_unscoped log (log moved before the stability return)', async (t) => {
  const dupText = threadedWidget.text + '\n' + threadedWidget.text;
  const classified = classifyProviderInteraction(threadedWidget.text, 'codex');
  assert.equal(classified.valid, true, 'threaded widget must classify as a valid codex approval');
  const interaction = classified.interaction;

  const originalWarn = console.warn;
  const warnLines = [];
  t.after(() => { console.warn = originalWarn; });
  console.warn = (...args) => { warnLines.push(args.join(' ')); };

  const sessionId = 'deadbeef-unscoped-log';
  const first = await _currentProviderInteraction(
    sessionId, interaction, null,
    async () => ({ state: 'present', missing: false, contractVersion: 2, text: dupText, fp: 'viewport-fp-1' }),
    { requireStable: false },
  );
  assert.equal(first.snapshot.approvalScoped, false, 'duplicate widget must not be scopeable');

  const second = await _currentProviderInteraction(
    sessionId, interaction, null,
    async () => ({ state: 'present', missing: false, contractVersion: 2, text: dupText, fp: 'viewport-fp-2' }),
    { requireStable: true, priorFp: first.snapshot.fp, priorApprovalFp: first.snapshot.approvalFp },
  );
  assert.equal(second.stable, false);
  assert.equal(second.evidenceCode, 'prompt_not_stable');

  const unscopedLines = warnLines.filter(l => l.startsWith('[approval-agent] approval_block_unscoped'));
  assert.equal(unscopedLines.length, 1, `expected exactly one unscoped log line, got: ${JSON.stringify(warnLines)}`);
  assert.match(unscopedLines[0], /^\[approval-agent\] approval_block_unscoped session=[0-9a-f]{8} prompt=[0-9a-f]{8}$/);
  assert.equal(unscopedLines[0].includes('Would you like'), false, 'must never log widget text');
});

test('clearSessionDedup evicts the host-contract-mismatch throttle so teardown+resume logs again (not just after 60s)', async () => {
  const interaction = admittedCodexInteraction();
  const sessionId = 'sess-teardown-evict';
  const snapshotProvider = async () => ({ state: 'present', missing: false, text: CODEX_APPROVAL, contractVersion: 1 });
  const originalWarn = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    await _currentProviderInteraction(sessionId, interaction, null, snapshotProvider);
    await _currentProviderInteraction(sessionId, interaction, null, snapshotProvider); // throttled — no 2nd line
    assert.equal(lines.filter(l => l.startsWith('[approval-host]')).length, 1);

    approvalAgent.clearSessionDedup(sessionId);

    await _currentProviderInteraction(sessionId, interaction, null, snapshotProvider); // throttle entry evicted — logs again
    assert.equal(lines.filter(l => l.startsWith('[approval-host]')).length, 2);
  } finally {
    console.warn = originalWarn;
  }
});

// The codex approval-preflight / terminal-identity contract,
// the sub-agent-
// thread widget's durable "(p)" option must declare a 'future'-scoped
// option, and the Thread:/Environment: metadata lines must never perturb
// promptId/actionDigest for an otherwise-identical `$`-less widget.
test('the threaded widget declares a future-scoped option (_optionIndexForScope finds it)', () => {
  const classified = classifyProviderInteraction(threadedWidget.text, 'codex');
  assert.equal(classified.valid, true);
  const { interaction } = classified;
  assert.ok(interaction.approval.options.some((o) => o.scope === 'future'));
  assert.ok(approvalAgent._optionIndexForScope(interaction, 'future') >= 0);
});

test('promptId is identical for a $-less widget with vs without Thread:/Environment: metadata', () => {
  // The thread id is SYNTHETIC — `00000001` (all zeros with a trailing 1), the same
  // value the shared fixture uses; the real footer renders `Agent (<8 lowercase hex>)`.
  const withMeta = [
    'Would you like to make the following edits?',
    'Thread: Agent (00000001)',
    'Environment: local',
    'Reason: Fix the failing assertion.',
    '  src/index.js:',
    '    + import React from "react";',
    '1. Yes, proceed (y)',
    '2. No (n)',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
  const withoutMeta = [
    'Would you like to make the following edits?',
    'Reason: Fix the failing assertion.',
    '  src/index.js:',
    '    + import React from "react";',
    '1. Yes, proceed (y)',
    '2. No (n)',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
  const a = classifyProviderInteraction(withMeta, 'codex');
  const b = classifyProviderInteraction(withoutMeta, 'codex');
  assert.equal(a.valid, true);
  assert.equal(b.valid, true);
  assert.equal(a.interaction.approval.actionDigest, b.interaction.approval.actionDigest);
  assert.equal(a.interaction.promptId, b.interaction.promptId);
});

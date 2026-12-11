'use strict';

// Stable-frame delivery under load and latch-free retry: the scheduler's two-sample stability
// protocol, budget-fitting under load, and latch-free (breaker-based) retry.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');

const approvalRows = [];
const mockDb = {
  listPermRules: () => [],
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => [],
  addApprovalDecision: row => { approvalRows.push(row); return approvalRows.length; },
  incrementApprovalRuleMatch: () => {},
  upsertApprovalRule: () => {},
  // This suite exercises scheduler budget/stability semantics. Keep the optional
  // LLM verifier off so a unit run cannot invoke the configured external model.
  getSetting: (key, fallback) => (key === 'auto_approval_verifier_enabled' ? false : fallback),
};
const dbPath = require.resolve('../db');
let savedCache;

before(() => {
  savedCache = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
});

after(() => {
  if (savedCache) require.cache[dbPath] = savedCache;
  else delete require.cache[dbPath];
  require('../lib/pty-approval-scheduler')._setApprovalClock(null);
});

const approvalAgent = require('../approval-agent');
const { createFakeApprovalClock } = require('./helpers/fake-approval-clock');
// The scheduler's delivery budget runs on a fake
// now/sleep pair (sleep advances the fake now), so no case waits on real time.
const fakeClock = createFakeApprovalClock();
require('../lib/pty-approval-scheduler')._setApprovalClock(fakeClock);

// approval-agent.js no longer writes session.ptyProcess.write directly -- it routes through an injected
// lifecycle PTY writer (server.js wires the real _writeLifecyclePty in production).
// Wire the SAME passthrough shape here so these tests' fake ptyProcess.write mocks still
// observe the byte, exactly like the old direct write did.
approvalAgent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });

function codexApproval(command = 'ls /tmp') {
  return [
    'Would you like to run the following command?',
    '',
    'Reason: Inspect local development state.',
    '',
    `  $ ${command}`,
    '',
    '› 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    '',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
}

function codexComposer() {
  return [
    '› Run /review on my current changes',
    '',
    'gpt-5 medium · ~/project',
  ].join('\n');
}

function fakeSession(id) {
  const writes = [];
  return { id, writes, ptyProcess: { write: data => writes.push(data) } };
}

describe('scheduler two-sample stability + budget-fitting + latch-free retry', () => {
  it('writesPending:true on every sample but a STABLE fp -> exactly one keystroke, episode approved', async () => {
    const text = codexApproval('git status');
    const session = fakeSession('stable-fp-' + Date.now());
    let samples = 0;
    const { handled, reasonCode } = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      {
        snapshotProvider: async () => {
          samples += 1;
          return {
            contractVersion: 2, state: 'present', missing: false, text, fp: 'stable-fp',
            writesPending: true, frameGeneration: samples, queueWaitMs: 5,
          };
        },
        verifySnapshotProvider: async () => codexComposer(),
        verifyDelayMs: 1,
        scheduleTimeoutMs: 2000,
      },
    );
    assert.strictEqual(handled, true);
    assert.strictEqual(reasonCode, 'same_prompt');
    assert.deepStrictEqual(session.writes, ['y']);
    assert.ok(samples >= 2, 'the two-sample protocol takes at least two preflight samples');
  });

  it('~1200ms provider latency per sample still fits the budget and delivers once', async () => {
    // The 1200ms-per-sample latency is the condition under test (the scheduler's budget
    // accounting must still fit it). The provider spends it on the same fake clock the
    // scheduler's now/sleep read, so no real time passes.
    const text = codexApproval('echo hi');
    const session = fakeSession('latency-virtual');
    let samples = 0;
    const { handled, reasonCode } = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      {
        snapshotProvider: async () => {
          samples += 1;
          fakeClock.advance(1200);
          return {
            contractVersion: 2, state: 'present', missing: false, text, fp: 'stable-fp-b',
            writesPending: false, frameGeneration: samples, queueWaitMs: 5,
          };
        },
        verifySnapshotProvider: async () => codexComposer(),
        verifyDelayMs: 1,
        // The scheduleTimeoutMs:8000 override that used
        // to sit here HID a plan defect — computeDeliveryBudget() priced one
        // sample per attempt while the scheduler runs two, so the real
        // default deadline (4350ms) could not fit attempt 2 at 1200ms
        // samples. The budget now models the two-sample protocol, so this
        // case must pass on the DEFAULT budget with no override at all.
      },
    );
    assert.strictEqual(handled, true);
    // "Completed inside the DEFAULT budget" is proved by reasonCode === 'same_prompt'
    // (a successful delivery), not a clock re-measurement in the test: the scheduler's
    // own budget accounting is what decides success vs 'approval_budget_exhausted' here, and
    // that decision is what this test exists to pin at the DEFAULT budget (no override).
    assert.strictEqual(reasonCode, 'same_prompt');
    assert.deepStrictEqual(session.writes, ['y']);
  });

  it('three pre-write (unstable-fp) failures end undelivered/approval_budget_exhausted, and the NEXT detection is not refused (no latch)', async () => {
    const text = codexApproval('never stable');
    const session = fakeSession('no-latch-' + Date.now());
    let calls = 0;
    const flappingOptions = {
      snapshotProvider: async () => {
        calls += 1;
        // Change the approval block itself, not unrelated viewport chrome.
        return {
          contractVersion: 2, state: 'present', missing: false, text: text.replace('Reason:', `Reason: revision ${calls}`), fp: `fp-${calls}`,
          writesPending: false, frameGeneration: calls, queueWaitMs: 5,
        };
      },
      verifySnapshotProvider: async () => codexComposer(),
      verifyDelayMs: 1,
      scheduleTimeoutMs: 8000,
    };

    const first = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null, flappingOptions,
    );
    assert.strictEqual(first.handled, false);
    assert.strictEqual(first.reasonCode, 'prompt_not_stable');
    assert.deepStrictEqual(session.writes, [], 'never sent a keystroke — every failure was pre-write');

    const callsAfterFirst = calls;
    // Clear the unrelated short (3s) dedup window (approval-agent.js's
    // DEDUP_WINDOW_MS) so this "next detection" actually reaches the
    // breaker gate + sampler, rather than short-circuiting on dedup — the
    // dedup window is a separate mechanism from the breaker under test here.
    approvalAgent.clearSessionDedup(session.id);
    const second = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null, flappingOptions,
    );
    // The regression this case guards: the old latch refused the SECOND
    // detection outright (reasonCode 'breaker_open') without sampling again.
    // The breaker only opens after a SENT-but-unverified delivery, so
    // a pre-write exhaustion must let the next detection actually retry.
    assert.notStrictEqual(second.reasonCode, 'breaker_open', 'a pre-write exhaustion must never open the breaker');
    assert.ok(calls > callsAfterFirst, 'the second detection must sample again, not short-circuit');
  }, { timeout: 15000 });

  it('onAttempt fires once per preflight attempt with attempt 1..N and evidenceCode; a throwing onAttempt never breaks the schedule', async () => {
    const text = codexApproval('never stable onattempt');
    const session = fakeSession('onattempt-' + Date.now());
    let calls = 0;
    const attempts = [];
    const flappingOptions = {
      snapshotProvider: async () => {
        calls += 1;
        return {
          contractVersion: 2, state: 'present', missing: false, text: text.replace('Reason:', `Reason: revision ${calls}`), fp: `fp-${calls}`,
          writesPending: false, frameGeneration: calls, queueWaitMs: 5,
        };
      },
      verifySnapshotProvider: async () => codexComposer(),
      verifyDelayMs: 1,
      scheduleTimeoutMs: 8000,
      onAttempt: a => { attempts.push(a); throw new Error('onAttempt handlers are best-effort and must never break delivery'); },
    };
    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null, flappingOptions,
    );
    assert.strictEqual(result.handled, false);
    assert.strictEqual(result.reasonCode, 'prompt_not_stable');
    assert.ok(attempts.length >= 1, 'onAttempt must be invoked at least once');
    attempts.forEach((a, i) => {
      assert.strictEqual(a.attempt, i + 1);
      assert.strictEqual(a.evidenceCode, 'prompt_not_stable');
    });
  }, { timeout: 15000 });

  it('onAttempt still fires once per attempt when every sample dies at sample A (never reaches sample B)', async () => {
    const text = codexApproval('sample A unavailable on every attempt');
    const session = fakeSession('onattempt-samplea-' + Date.now());
    const attempts = [];
    const flappingOptions = {
      // Every sample answers "missing" (headless mirror never came back) — this hits
      // the `!sampleA || sampleA.unavailable` early-return in sampleEvidence, which
      // never reaches sample B / the deliverable check at all.
      snapshotProvider: async () => ({ state: 'missing', evidenceCode: 'headless_snapshot_timeout' }),
      verifySnapshotProvider: async () => codexComposer(),
      verifyDelayMs: 1,
      scheduleTimeoutMs: 8000,
      onAttempt: a => attempts.push(a),
    };
    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null, flappingOptions,
    );
    assert.strictEqual(result.handled, false);
    assert.ok(attempts.length >= 1, 'onAttempt must be invoked at least once even when every attempt dies at sample A');
    attempts.forEach((a, i) => {
      assert.strictEqual(a.attempt, i + 1);
      assert.strictEqual(a.evidenceCode, 'headless_snapshot_timeout');
      assert.strictEqual(a.diagnostic, null);
    });
    assert.deepStrictEqual(session.writes, [], 'never sent a keystroke — sample A never delivered');
  }, { timeout: 15000 });
});

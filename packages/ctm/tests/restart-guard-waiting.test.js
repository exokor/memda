'use strict';

// The restart guard's WAITING rule: which `waiting_input` sessions hold a CTM restart. It reads the SAME
// host-survival evidence as the status and open-turn rules -- a prompt on a PROVEN-surviving host is
// CARRIED (the pty host is untouched by a CTM restart, so the prompt stays on
// its screen and a keystroke still reaches it), while an UNPROVEN/non-hosted wait keeps blocking.
//
// Split out of restart-guard.test.js (which was over its 1500-line cap) to keep that file smaller; the
// rest of the guard stays there. This file carries only the waiting-rule cases plus the host-survival
// pair that shares their comment.

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { summarizeRestartGuard } = require('../lib/restart-guard');

// The flag is read at CALL time, so a
// test pins it per call and restores the environment afterwards (never set at module top level).
function withEnv(name, value, fn) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

const OPEN_TURN_HOLD_FLAG = 'CTM_RESTART_OPEN_TURN_HOLD';

/** Run `fn` with the hold flag pinned, restoring the environment afterwards. */
function withHoldFlag(value, fn) {
  return withEnv(OPEN_TURN_HOLD_FLAG, value, fn);
}

const EVIDENCE_PROVEN = { proven: true, why: 'own_scope', basis: 'cgroup', hostPid: 4242 };

describe('summarizeRestartGuard waiting rule', () => {
  it('does not block restart for prompt-ready input waits when the caller marks them restorable', () => {
    const result = summarizeRestartGuard([
      {
        id: 'prompt-ready',
        label: 'UX design',
        standupStatus: 'waiting_input',
        waitingForInput: true,
        waitingReason: 'input',
      },
      {
        id: 'approval',
        label: 'Install approval',
        standupStatus: 'waiting_input',
        waitingForInput: true,
        waitingReason: 'approval',
      },
    ], {
      isBlockingWaitingForInput: (session) => session.waitingReason === 'approval',
    });

    assert.deepStrictEqual(result.blockers.map(item => item.id), ['approval']);
    assert.deepStrictEqual(result.restorable.map(item => item.id), ['prompt-ready']);
    assert.strictEqual(result.restorable[0].waitingReason, 'input');
  });

  it('does not block for stale bus-only waiting_input when the live caller has no blocking wait evidence', () => {
    const result = summarizeRestartGuard([
      { id: 'bus-only', label: 'Old approval bus state', standupStatus: 'waiting_input' },
      { id: 'running', label: 'Real work', standupStatus: 'running' },
    ], {
      isWaitingForInput: () => false,
      waitingReasonForSession: () => '',
      isBlockingWaitingForInput: (session) => session.id !== 'bus-only',
    });

    assert.deepStrictEqual(result.blockers.map(item => item.id), ['running']);
    assert.deepStrictEqual(result.restorable.map(item => item.id), ['bus-only']);
  });

  it('keeps unknown waiting_input rows blocking for older callers', () => {
    const result = summarizeRestartGuard([
      { id: 'unknown-wait', label: 'Unknown wait', standupStatus: 'waiting_input' },
    ]);

    assert.strictEqual(result.blockingCount, 1);
    assert.deepStrictEqual(result.blockers.map(item => item.id), ['unknown-wait']);
  });
});

describe('summarizeRestartGuard host survival evidence — the waiting rule', () => {
  // A running/busy HOSTED session
  // no longer counts as "would be interrupted" -- its live process survives
  // the restart itself (linger + boot adoption). A waiting prompt on a PROVEN host
  // is carried for the SAME reason (the prompt stays on the surviving
  // host's screen and a keystroke still reaches it); an UNPROVEN/non-hosted wait still blocks.
  it('does not block restart for a running HOSTED session', () => {
    const result = summarizeRestartGuard([
      { id: 'hosted-running', label: 'Live agent turn', standupStatus: 'running' },
      { id: 'legacy-running', label: 'Non-hosted turn', standupStatus: 'running' },
    ], {
      isHostedSession: (session) => session.id === 'hosted-running',
    });

    assert.deepStrictEqual(result.blockers.map(item => item.id), ['legacy-running']);
    assert.deepStrictEqual(result.restorable.map(item => item.id), ['hosted-running']);
  });

  it('carries a PROVEN-host session awaiting approval/choice, and blocks a non-hosted one', () => {
    const sessions = [
      { id: 'hosted-approval', label: 'Install approval', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' },
      { id: 'bare-approval', label: 'Bare approval', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' },
    ];
    const opts = {
      isHostedSession: (session) => session.id === 'hosted-approval',
      isBlockingWaitingForInput: (session) => session.waitingReason === 'approval',
    };

    // No evidence callback: survival is the pre-evidence truth -- a hosted session is PROVEN, so its
    // wait is carried; a non-hosted session has no host, so its wait still blocks.
    const preEvidence = summarizeRestartGuard(sessions, opts);
    assert.deepStrictEqual(preEvidence.blockers.map(item => item.id), ['bare-approval']);
    assert.deepStrictEqual(preEvidence.restorable.map(item => item.id), ['hosted-approval']);

    // Same answer with explicit evidence.
    const evidenced = summarizeRestartGuard(sessions, {
      ...opts,
      hostSurvival: (session) => (session.id === 'hosted-approval'
        ? { proven: true, why: 'own_scope', basis: 'cgroup' }
        : { proven: false, why: 'not_hosted', basis: 'none' }),
    });
    assert.deepStrictEqual(evidenced.blockers.map(item => item.id), ['bare-approval']);
    // the blocked row is a WAIT, so its reason is `approval_wait` (most specific first), and the row
    // still records the unproven survival evidence it was decided on.
    assert.strictEqual(evidenced.blockers[0].why, 'approval_wait');
    assert.deepStrictEqual(evidenced.blockers[0].survival, { proven: false, why: 'not_hosted', basis: 'none' });
    assert.strictEqual(evidenced.blockers[0].hostSurvives, null, 'a non-hosted session has no host survival');
    assert.deepStrictEqual(evidenced.restorable.map(item => item.id), ['hosted-approval']);
  });

  it('an approval/choice wait on a PROVEN host is CARRIED; the same wait on an UNPROVEN host still blocks', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const wait = {
      id,
      label: 'Install approval',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'approval',
    };
    const opts = {
      isHostedSession: () => true,
      // No open-turn reader: this case is about the WAIT rule alone, so the only possible block is the
      // waiting prompt (a young open turn would otherwise also block an unproven host and set `reason`).
      isBlockingWaitingForInput: (session) => session.waitingReason === 'approval',
    };

    // A PROVEN host carries its waiting prompt the same way it carries a running turn: the prompt is
    // still on the surviving host's screen and input still reaches it.
    const proven = withHoldFlag(undefined, () => summarizeRestartGuard([wait], {
      ...opts, hostSurvival: () => EVIDENCE_PROVEN,
    }));
    assert.strictEqual(proven.blockingCount, 0, 'a prompt on a proven host is not interrupted by the restart');
    assert.deepStrictEqual(proven.restorable.map((s) => s.id), [id]);
    assert.strictEqual(proven.restorable[0].survival.proven, true);

    // The SAME wait on an UNPROVEN host still blocks -- the guard holds what it cannot prove survives.
    const unproven = withHoldFlag(undefined, () => summarizeRestartGuard([wait], {
      ...opts, hostSurvival: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: 4242 }),
    }));
    assert.strictEqual(unproven.blockingCount, 1);
    assert.strictEqual(unproven.blockers[0].why, 'approval_wait');
    assert.strictEqual(unproven.blockers[0].reason, undefined, 'the wait is not an open-turn block');
    assert.strictEqual(unproven.restorableCount, 0);
  });

  it('a DIFFERENT blocking wait reason (a dialog) reads the SAME survival evidence', () => {
    // The caller, not this lib, decides which wait reasons block: `isBlockingWaitingForInput` is the
    // hook a server uses to add `dialog` (its own `_standupIsBlockingWaitingReason`). Whatever the
    // reason, the survival rule is identical -- a PROVEN host carries the prompt, an UNPROVEN one holds.
    const id = '11111111-2222-4333-8444-555555555555';
    const wait = {
      id,
      label: 'Permission dialog',
      standupStatus: 'waiting_input',
      waitingForInput: true,
      waitingReason: 'dialog',
    };
    const opts = {
      isHostedSession: () => true,
      isBlockingWaitingForInput: (session) => session.waitingReason === 'dialog',
    };

    const proven = withHoldFlag(undefined, () => summarizeRestartGuard([wait], {
      ...opts, hostSurvival: () => EVIDENCE_PROVEN,
    }));
    assert.strictEqual(proven.blockingCount, 0, 'a dialog on a proven host survives the restart');
    assert.deepStrictEqual(proven.restorable.map((s) => s.id), [id]);

    const unproven = withHoldFlag(undefined, () => summarizeRestartGuard([wait], {
      ...opts, hostSurvival: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: 4242 }),
    }));
    assert.strictEqual(unproven.blockingCount, 1);
    assert.strictEqual(unproven.blockers[0].why, 'approval_wait', 'a blocking wait names the same why token');
    assert.strictEqual(unproven.blockers[0].why_text, 'waiting for your approval or choice');
  });
});

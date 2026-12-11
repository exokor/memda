'use strict';

// Two truths: the deny lane's not-sent outcome, and that
// bucket tokens burn on every classified detection.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const state = {
  settings: { approval_blocklist_enabled: true, auto_approval_verifier_enabled: false },
  permRules: [],
};
let repeatState = { countWindow: 0, total: 0 };

const mockDb = {
  getSetting: (key, fallback) => (key in state.settings ? state.settings[key] : fallback),
  listPermRules: () => state.permRules,
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => [],
  addApprovalDecision: () => 1,
  incrementApprovalRuleMatch: () => {},
  upsertApprovalRule: () => {},
  getRepeatApprovalState: () => repeatState,
  isRuntimeApprovalTerminal: () => false,
};

const dbPath = require.resolve('../db');
let savedCache;

before(() => {
  savedCache = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
});

after(() => {
  require('../lib/pty-approval-scheduler')._setApprovalClock(null);
  if (savedCache) require.cache[dbPath] = savedCache;
  else delete require.cache[dbPath];
});

const approvalAgent = require('../approval-agent');
const { createFakeApprovalClock } = require('./helpers/fake-approval-clock');
// The scheduler's delivery budget runs on a fake
// now/sleep pair (sleep advances the fake now), so no case waits on real time.
require('../lib/pty-approval-scheduler')._setApprovalClock(createFakeApprovalClock());

// approval-agent.js
// no longer writes session.ptyProcess.write directly -- it routes through an injected
// lifecycle PTY writer (server.js wires the real _writeLifecyclePty in production).
// Wire the SAME passthrough shape here so these tests' fake ptyProcess.write mocks still
// observe the byte, exactly like the old direct write did.
approvalAgent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });

afterEach(() => {
  state.permRules = [];
  repeatState = { countWindow: 0, total: 0 };
});

const CODEX_NETWORK_APPROVAL = [
  'Do you want to approve network access to "blocked-egress.example.invalid"?',
  '',
  'Environment: local',
  '',
  'Reason: blocked-egress.example.invalid is not in the allowed_domains',
  '',
  '› 1. Yes, just this once (y)',
  '  2. Yes, and allow this host for this conversation (a)',
  '  3. Yes, and allow this host in the future (p)',
  '  4. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel or o to open thread',
].join('\n');

function codexApproval(command) {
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
  return ['› Run /review on my current changes', '', 'gpt-5.6-sol medium · ~/ws/project'].join('\n');
}

function fakeSession(id) {
  const writes = [];
  return { id, writes, ptyProcess: { write: data => writes.push(data) } };
}

describe('the deny lane\'s not-sent outcome is not reported as handled', () => {
  it('a durable-deny lane that engaged but never got the keystroke out returns handled:false with a human-facing reason', async () => {
    // The lane engages (codex + Network + a user deny rule) but the viewport
    // no longer shows the prompt, so preflight never becomes deliverable and
    // the deny keystroke is never sent. Pre-fix this returned
    // {handled:true, reasonCode:'policy_deny'} — CTM claimed it had answered a
    // prompt that is still live on screen, and server/approvals.js therefore
    // published no delivery_blocked chip at all.
    state.permRules = [{ rule: 'Network(blocked-egress.example.invalid)', list_type: 'deny' }];
    const session = fakeSession(`deny-not-sent-${Date.now()}`);
    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, CODEX_NETWORK_APPROVAL, () => {}, 'codex', null,
      {
        snapshotProvider: async () => 'a totally different screen with no prompt on it',
        verifySnapshotProvider: async () => '',
        verifyDelayMs: 1,
        scheduleTimeoutMs: 600,
      },
    );
    assert.equal(result.handled, false, 'a lane that never sent its keystroke has not handled the prompt');
    assert.equal(result.reasonCode, 'approval_budget_exhausted');
    assert.deepEqual(session.writes, [], 'nothing was written');
  });

  it('a durable-deny lane that DID send and verify still reports handled:true/policy_deny', async () => {
    state.permRules = [{ rule: 'Network(blocked-egress.example.invalid)', list_type: 'deny' }];
    const session = fakeSession(`deny-sent-${Date.now()}`);
    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, CODEX_NETWORK_APPROVAL, () => {}, 'codex', null,
      {
        snapshotProvider: async () => CODEX_NETWORK_APPROVAL,
        verifySnapshotProvider: async () => codexComposer(),
        verifyDelayMs: 1,
        scheduleTimeoutMs: 3000,
      },
    );
    assert.equal(result.handled, true);
    assert.equal(result.reasonCode, 'policy_deny');
    assert.ok(session.writes.length > 0, 'the deny option was actually pressed');
  });
});

describe('bucket tokens are spent per DELIVERY ATTEMPT, not per classified detection', () => {
  it('repeat detections of the same prompt that never reach delivery do not empty the bucket', async () => {
    const text = codexApproval('ls /tmp');
    const classified = approvalAgent.classifyProviderInteraction(text, 'codex');
    assert.equal(classified.valid, true);
    const promptId = classified.interaction.promptId;
    const sessionId = `bucket-tokens-${Date.now()}`;
    const session = fakeSession(sessionId);

    const options = {
      snapshotProvider: async () => text,
      verifySnapshotProvider: async () => codexComposer(),
      verifyDelayMs: 1,
      scheduleTimeoutMs: 3000,
    };

    // Detection 1 actually schedules a delivery → spends exactly one token.
    const first = await approvalAgent.handleApprovalCheck(
      sessionId, session, text, () => {}, 'codex', null, options,
    );
    assert.equal(first.handled, true);
    assert.equal(first.reasonCode, 'same_prompt');

    // A verified delivery closes the breaker and REFILLS the bucket, so
    // re-open it on a prompt whose delivery is never scheduled: detections 2
    // and 3 short-circuit in the dedup window, well before
    // _scheduleRescueAttempt. Pre-fix, `allow()` ran at the very top of
    // handleApprovalCheck and each of these burned a token anyway.
    const secondText = codexApproval('ls /tmp/other');
    const secondPromptId = approvalAgent.classifyProviderInteraction(secondText, 'codex').interaction.promptId;
    const dedupSession = fakeSession(`${sessionId}-dedup`);
    const notDelivered = {
      // A terminal, non-retryable contract skew: one sample, never delivered.
      snapshotProvider: async () => ({ state: 'present', missing: false, text: secondText, fp: 'fp-old-host', writesPending: true }),
      verifySnapshotProvider: async () => '',
      verifyDelayMs: 1,
    };
    const attempt = await approvalAgent.handleApprovalCheck(
      dedupSession.id, dedupSession, secondText, () => {}, 'codex', null, notDelivered,
    );
    assert.equal(attempt.handled, false);
    assert.equal(attempt.reasonCode, 'host_contract_mismatch');
    const afterOneAttempt = approvalAgent.approvalBreakerState(dedupSession.id, secondPromptId);
    assert.equal(afterOneAttempt.tokens, 2, 'exactly one token for one scheduled delivery attempt');

    // Three MORE detections of the same prompt that never reach delivery (the
    // dedup window returns first): the bucket must not move.
    for (let i = 0; i < 3; i += 1) {
      const dedup = await approvalAgent.handleApprovalCheck(
        dedupSession.id, dedupSession, secondText, () => {}, 'codex', null, notDelivered,
      );
      assert.equal(dedup.reasonCode, 'dedup_window', `detection ${i + 2} must short-circuit in the dedup window`);
    }
    const afterDedups = approvalAgent.approvalBreakerState(dedupSession.id, secondPromptId);
    assert.equal(afterDedups.tokens, 2, 'a detection that never reaches delivery must not spend a token');
    assert.equal(afterDedups.state, 'closed', 'and the breaker itself is still closed');
    void promptId;
  });

  it('an empty bucket surfaces attempts_exhausted, not breaker_open (the breaker is still closed)', async () => {
    const { createApprovalBreaker } = require('../lib/approval-breaker');
    const breaker = createApprovalBreaker({ bucket: { capacity: 1, refillMs: 600000 }, log: () => {} });
    assert.equal(breaker.allow('s', 'p').ok, true);
    const refused = breaker.allow('s', 'p');
    assert.equal(refused.reasonCode, 'bucket_empty');
    assert.equal(breaker.state('s', 'p').state, 'closed',
      'the state machine is CLOSED — reporting breaker_open here told the human a lie');

    const { APPROVAL_REASON, isApprovalReason } = require('../lib/approval-reason-codes');
    assert.equal(isApprovalReason('attempts_exhausted'), true);
    assert.equal(APPROVAL_REASON.attempts_exhausted.surface, 'chip');
    assert.match(APPROVAL_REASON.attempts_exhausted.text, /attempts exhausted/);
  });
});

// ---------------------------------------------------------------------------
// The breaker token is spent EXACTLY ONCE,
// inside lib/pty-approval-scheduler.js's sampleEvidence, on attempt 1 and
// strictly before the mirror is consulted -- never on a local bookkeeping
// rejection (identity rejection, dedup, policy kernel, deny lane, repeat-
// escalation, dispatch-fence) that never reaches the scheduler at all.
// ---------------------------------------------------------------------------

describe('the breaker is spent only when the terminal mirror is actually consulted', () => {
  const { schedulePtyApproval } = require('../lib/pty-approval-scheduler');
  const { createApprovalBreaker } = require('../lib/approval-breaker');
  const { createApprovalBroker } = require('../lib/approval-broker');

  it('a dead-identity early return (runtime_episode_terminal) never reaches the scheduler -- consulted:false, tokens unspent', async () => {
    const breaker = createApprovalBreaker({ log: () => {} });
    const sessionId = 'dead-identity';
    const interaction = { promptId: 'dead-identity-prompt', providerId: 'codex', approval: { options: [{}] } };
    const result = await schedulePtyApproval({
      sessionId,
      session: { id: sessionId, ptyProcess: null },
      context: {},
      headlessWorker: null,
      broadcastFn: () => {},
      decisionPayload: {},
      options: {
        interaction,
        runtimeEpisodeIdentity: {
          approvalId: 'shadow:dead-identity', sessionId, fingerprint: interaction.promptId, providerId: interaction.providerId,
        },
      },
    }, {
      broker: { get: () => null },
      humanInputGeneration: () => 1,
      currentProviderInteraction: async () => { throw new Error('the mirror must never be consulted for a dead identity'); },
      sendApprovalKeystroke: async () => { throw new Error('must not be called'); },
      getProvider: () => null,
      validateTransitionResult: () => true,
      issueApprovalWriteLease: () => { throw new Error('must not be called'); },
      breaker,
      isPersistedTerminal: async () => true,
    });
    assert.strictEqual(result.status, 'runtime_episode_terminal');
    assert.strictEqual(result.consulted, false);
    assert.strictEqual(breaker.state(sessionId, interaction.promptId).tokens, 3, 'the breaker must be untouched');
  });

  it('a real preflight that samples the mirror and fails 3x (prompt_not_stable) spends exactly one token', async () => {
    const text = codexApproval('flap forever');
    const session = fakeSession('flapping-' + Date.now());
    let calls = 0;
    const flappingOptions = {
      snapshotProvider: async () => {
        calls += 1;
        return {
          contractVersion: 2, state: 'present', missing: false,
          text: text.replace('Reason:', `Reason: revision ${calls}`), fp: `fp-${calls}`,
          writesPending: false, frameGeneration: calls, queueWaitMs: 5,
        };
      },
      verifySnapshotProvider: async () => codexComposer(),
      verifyDelayMs: 1,
      scheduleTimeoutMs: 8000,
    };
    const promptId = approvalAgent.classifyProviderInteraction(text, 'codex').interaction.promptId;
    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null, flappingOptions,
    );
    assert.strictEqual(result.handled, false);
    assert.strictEqual(result.reasonCode, 'prompt_not_stable');
    assert.ok(calls >= 3, 'sanity: the mirror was actually sampled repeatedly');
    assert.strictEqual(result.consulted, true, 'the mirror WAS consulted for this delivery attempt');
    const tokens = approvalAgent.approvalBreakerState(session.id, promptId).tokens;
    assert.strictEqual(tokens, 2, 'exactly one token spent for one scheduled delivery attempt, regardless of internal retry count');
  }, { timeout: 15000 });

  it('a dispatch-time policy-revision race returns before the scheduler is ever reached', async () => {
    const text = codexApproval('policy revision race');
    const session = fakeSession('policy-fence-' + Date.now());
    const promptId = approvalAgent.classifyProviderInteraction(text, 'codex').interaction.promptId;
    let listCalls = 0;
    const originalListPermRules = mockDb.listPermRules;
    mockDb.listPermRules = () => {
      listCalls += 1;
      // Changes strictly between decide-time (call 1) and dispatch-time
      // (call 2) so the two policy revisions computed inside
      // handleApprovalCheck differ, forcing the dispatch-fence.
      return listCalls === 1 ? [] : [{ rule: 'Bash(never-matches-this-race)', list_type: 'deny' }];
    };
    try {
      const result = await approvalAgent.handleApprovalCheck(
        session.id, session, text, () => {}, 'codex', null,
        {
          snapshotProvider: async () => text,
          verifySnapshotProvider: async () => codexComposer(),
          verifyDelayMs: 1,
          scheduleTimeoutMs: 3000,
        },
      );
      assert.strictEqual(result.handled, false);
      assert.strictEqual(result.reasonCode, 'revalidation_mismatch');
      assert.deepStrictEqual(session.writes, [], 'a policy-revision race must never schedule a delivery attempt');
      assert.strictEqual(
        approvalAgent.approvalBreakerState(session.id, promptId).tokens, 3,
        'a dispatch-fence rejection never reaches the scheduler, so it must never spend',
      );
    } finally {
      mockDb.listPermRules = originalListPermRules;
    }
  });

  it('an exhausted bucket refuses INSIDE sampleEvidence, before the mirror is consulted -- attempts_exhausted, consulted:false, breaker stays closed', async () => {
    const breaker = createApprovalBreaker({ bucket: { capacity: 1, refillMs: 600000 }, log: () => {} });
    const sessionId = 'exhausted-bucket';
    const promptId = 'exhausted-bucket-prompt';
    assert.strictEqual(breaker.allow(sessionId, promptId).ok, true, 'drain the single token');
    const broker = createApprovalBroker({
      evaluatePolicy: async () => ({ decision: 'allow', trace: ['test'] }),
      log: () => {},
    });
    let mirrorCalls = 0;
    const interaction = { promptId, providerId: 'codex', approval: { options: [{}] } };
    const result = await schedulePtyApproval({
      sessionId, session: { id: sessionId, ptyProcess: null }, context: {}, headlessWorker: null,
      broadcastFn: () => {}, decisionPayload: {},
      options: { interaction },
    }, {
      broker,
      humanInputGeneration: () => 1,
      currentProviderInteraction: async () => { mirrorCalls += 1; return { state: 'present', samePrompt: true, stable: true, snapshot: {} }; },
      sendApprovalKeystroke: async () => ({ sent: true }),
      getProvider: () => null,
      validateTransitionResult: () => true,
      issueApprovalWriteLease: () => ({}),
      breaker,
      isPersistedTerminal: async () => false,
    });
    assert.strictEqual(mirrorCalls, 0, 'the mirror must never be consulted once the bucket is empty');
    assert.strictEqual(result.consulted, false);
    assert.strictEqual(result.transition.evidenceCode, 'attempts_exhausted');
    assert.strictEqual(breaker.state(sessionId, promptId).state, 'closed', 'exhaustion is not the same as the breaker being open');
  });

  it('source:human_pending consults the mirror but never spends the breaker', async () => {
    const breaker = createApprovalBreaker({ log: () => {} });
    const sessionId = 'human-pending';
    const promptId = 'human-pending-prompt';
    const broker = createApprovalBroker({
      evaluatePolicy: async () => ({ decision: 'allow', trace: ['test'] }),
      log: () => {},
    });
    const interaction = { promptId, providerId: 'codex', approval: { options: [{}] } };
    let mirrorCalls = 0;
    const result = await schedulePtyApproval({
      sessionId, session: { id: sessionId, ptyProcess: null }, context: {}, headlessWorker: null,
      broadcastFn: () => {}, decisionPayload: {},
      options: { interaction, source: 'human_pending' },
    }, {
      broker,
      humanInputGeneration: () => 1,
      currentProviderInteraction: async () => { mirrorCalls += 1; return { state: 'present', samePrompt: true, stable: true, snapshot: {} }; },
      sendApprovalKeystroke: async () => ({ sent: true }),
      getProvider: () => ({ verifyTransition: () => ({ status: 'resolved', evidenceCode: 'provider_resolved' }) }),
      validateTransitionResult: () => true,
      issueApprovalWriteLease: () => ({}),
      breaker,
    });
    assert.ok(mirrorCalls > 0, 'sanity: the mirror WAS consulted');
    assert.strictEqual(result.consulted, true);
    assert.strictEqual(breaker.state(sessionId, promptId).tokens, 3, 'human_pending must never spend a breaker token');
  });
});

// ---------------------------------------------------------------------------
// Defect: `_terminalNotSentReasonCode` must use the PUBLISHER's
// predicate, not a near-miss of it. server/approvals.js's not-handled branch
// raises a delivery_blocked frame only for surface 'chip' | 'pending'.
// Forwarding on `surface !== 'none'` let surface:'log' through — and
// `provider_parse_failed` (approval-agent.js:326/:339, raised when a
// provider's revalidateInteraction is missing or throws) can be the episode's
// terminal evidence. The result was NO chip at all for a still-live prompt,
// strictly worse than the pre-fix code, which chipped approval_budget_exhausted.
// ---------------------------------------------------------------------------

describe('terminal reason forwarding matches the chip publisher predicate', () => {
  it('a provider whose revalidateInteraction throws every attempt surfaces approval_budget_exhausted, never the surface:\'log\' provider_parse_failed', async () => {
    const { reasonSurface } = require('../lib/approval-reason-codes');
    // The precondition this test exists for: provider_parse_failed is a real
    // enum key whose surface is 'log' — i.e. the publisher never chips it.
    assert.equal(reasonSurface('provider_parse_failed'), 'log');

    const codex = require('../providers').getProvider('codex');
    const realRevalidate = codex.revalidateInteraction;
    let revalidateCalls = 0;
    codex.revalidateInteraction = () => {
      revalidateCalls += 1;
      throw new TypeError('simulated provider parse crash');
    };

    const text = codexApproval('ls /var/log');
    const session = fakeSession(`parse-fail-${Date.now()}`);
    let result;
    try {
      result = await approvalAgent.handleApprovalCheck(
        session.id, session, text, () => {}, 'codex', null,
        {
          // Stable fp on every sample, so the episode gets all the way to
          // revalidation and the ONLY failure is the provider parse crash.
          snapshotProvider: async () => ({
            contractVersion: 2, state: 'present', missing: false, text,
            fp: 'stable-parse-fail-fp', writesPending: false, frameGeneration: 1, queueWaitMs: 1,
          }),
          verifySnapshotProvider: async () => '',
          verifyDelayMs: 1,
          scheduleTimeoutMs: 2500,
        },
      );
    } finally {
      codex.revalidateInteraction = realRevalidate;
    }

    assert.ok(revalidateCalls > 0, 'the crashing revalidate path was actually exercised');
    assert.equal(result.handled, false);
    assert.equal(result.reasonCode, 'approval_budget_exhausted',
      'a surface:\'log\' terminal evidence code must NOT be forwarded — the publisher would chip nothing');
    assert.deepEqual(session.writes, [], 'nothing was written');

    // The whole point: this reasonCode does reach a human.
    const surface = reasonSurface(result.reasonCode);
    assert.ok(surface === 'chip' || surface === 'pending',
      `the outward reason must be one the publisher chips, got surface:${surface}`);
  });

  it('the forwarding predicate is exactly the publisher predicate (chip|pending), for the whole enum', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { APPROVAL_REASON, reasonSurface } = require('../lib/approval-reason-codes');

    // The publisher's own predicate, read off server/approvals.js so the two
    // cannot drift apart silently.
    const approvals = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals.js'), 'utf8');
    assert.match(approvals, /surface === 'chip' \|\| surface === 'pending'/);

    // Exercise the extracted production predicate, rather than requiring
    // its implementation to remain physically inside approval-agent.js.
    const { terminalNotSentReasonCode } = require('../lib/approval-delivery-reasons');

    // And no enum key with a non-chip/pending surface can be forwarded.
    for (const [code, entry] of Object.entries(APPROVAL_REASON)) {
      assert.equal(terminalNotSentReasonCode(code),
        entry.surface === 'chip' || entry.surface === 'pending' ? code : 'approval_budget_exhausted',
        code);
      if (entry.surface === 'chip' || entry.surface === 'pending') continue;
      assert.equal(reasonSurface(code), entry.surface);
      assert.ok(entry.surface === 'none' || entry.surface === 'log',
        `${code} has an unexpected surface ${entry.surface}`);
    }
    assert.equal(terminalNotSentReasonCode('unknown-reason'), 'approval_budget_exhausted');
  });
});

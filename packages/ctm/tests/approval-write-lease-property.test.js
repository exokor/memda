'use strict';

// "Exactly-one-write property (meta-test)": for any interleaving of
// samples/deliveries/human input, never two writes for one lease.
// The single-writer lease and 'never two writes for one prompt'
// stay unchanged — this property test is the guard for that promise.
//
// 10,000 seeded runs use a lightweight synthetic interaction (no PTY/headless
// machinery) and a tiny amount of real
// concurrency (Promise.all racing several `write` attempts against ONE
// issued lease) per run.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyProviderInteraction,
  installProviderInteractionContract,
  issueApprovalWriteLease,
  executeApprovalWrite,
} = require('../lib/approval-admission');
const { schedulePtyApproval } = require('../lib/pty-approval-scheduler');

test('scheduler refuses generation changes between evidence and the final write guard', async () => {
  for (const mutation of ['human', 'process']) {
    let human = 0;
    const session = { id: 'generation-' + mutation, _processGeneration: 1 };
    let writes = 0;
    const broker = { get: () => null, processReceipt: async (_request, adapter) => {
      await adapter.sampleEvidence();
      const delivered = await adapter.deliver({ attemptId: 'attempt' });
      return { joined: false, episode: { outcome: 'unavailable', delivery: { state: delivered.state, reasonCode: delivered.evidenceCode } } };
    } };
    const result = await schedulePtyApproval({ sessionId: session.id, session, context: {}, broadcastFn: () => {}, options: { interaction: fixtureInteraction('echo safe'), optionIndex: 0 } }, {
      broker, humanInputGeneration: () => human,
      currentProviderInteraction: async () => ({ samePrompt: true, stable: true, snapshot: { fp: 'same' } }),
      issueApprovalWriteLease: () => ({}),
      sendApprovalKeystroke: async (_s, _c, _w, options) => {
        if (mutation === 'human') human += 1; else session._processGeneration += 1;
        const guard = options.preWriteValidate();
        if (!guard.valid) return { refusedBeforeWrite: true, reasonCode: guard.reasonCode };
        writes += 1;
        return { sent: true };
      },
      getProvider: () => null, validateTransitionResult: () => false,
      approveDelayMs: 0, stabilityGapMs: 0, budget: { attempts: 1, retryDelaysMs: [], leaseTtlMs: 5000, deadlineMs: 5000 },
    });
    assert.equal(writes, 0, mutation + ' generation must fence the write');
    assert.equal(result.sent, false);
  }
});

// A minimal synthetic provider — deterministic, no real terminal parsing —
// so this test owns its own fast, dependency-free fixture instead of
// reaching into a real CLI provider's regexes.
const fakeProvider = installProviderInteractionContract({
  id: 'fixture',
  detect: () => true,
  parse: (raw) => ({ toolName: 'Bash', command: raw }),
  approveKeystroke: () => 'y',
  denyKeystroke: () => 'n',
});

// mulberry32 — small, fast, seedable PRNG (deterministic across runs/CI).
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fixtureInteraction(command) {
  const classified = classifyProviderInteraction(fakeProvider, command, { observedAtMs: 0 });
  assert.equal(classified.kind, 'approval');
  return classified;
}

test('10,000 seeded interleavings never produce two writes for one lease', async () => {
  const rand = mulberry32(0xC7EA5);
  const RUNS = 10000;
  let totalDoubleWrites = 0;

  for (let i = 0; i < RUNS; i++) {
    const interaction = fixtureInteraction(`echo run-${i}`);
    const lease = issueApprovalWriteLease({
      sessionId: 'sess-property',
      interaction,
      optionIndex: 0,
      humanInputGeneration: 0,
      nowMs: 1000,
    });

    let writes = 0;
    const write = async () => {
      // A little jittered microtask delay so racers genuinely interleave
      // rather than resolving in call order — real timers (setTimeout) are
      // far too slow at 10,000 runs x several racers, so jitter with plain
      // microtask hops instead.
      const hops = Math.floor(rand() * 4);
      for (let hop = 0; hop < hops; hop++) await Promise.resolve();
      writes += 1;
    };

    // 2-4 concurrent "attempts" race for the SAME lease — this simulates a
    // retry firing while a prior attempt's write is still in flight, and/or
    // a human-pending action racing the auto-approver's own attempt.
    const racers = 2 + Math.floor(rand() * 3);
    // Occasionally interleave a human-input-generation bump mid-race (the
    // lease is generation-bound — see LEASE_BOUND_FIELDS/humanInputGeneration
    // in lib/approval-admission.js), which must make EVERY racer using the
    // stale generation fail closed, never write.
    const bumpedGeneration = rand() < 0.3;
    const attempts = await Promise.all(
      Array.from({ length: racers }, (_, idx) => executeApprovalWrite({
        lease,
        sessionId: 'sess-property',
        interaction,
        optionIndex: 0,
        humanInputGeneration: bumpedGeneration && idx > 0 ? 1 : 0,
        nowMs: 1000 + idx,
        write,
      })),
    );

    const executed = attempts.filter(a => a.status === 'executed');
    if (executed.length > 1 || writes > 1) totalDoubleWrites += 1;
    assert.ok(executed.length <= 1, `run ${i}: more than one racer reported "executed" (${executed.length})`);
    assert.ok(writes <= 1, `run ${i}: write() callback fired more than once (${writes})`);
  }

  assert.equal(totalDoubleWrites, 0);
});

test('policy guard runs inside the write mutex and rejects a queued stale revision before consuming its lease', async () => {
  const interactionA = fixtureInteraction('echo first');
  const interactionB = fixtureInteraction('echo second');
  const leaseA = issueApprovalWriteLease({ sessionId: 'sess-policy-mutex', interaction: interactionA, optionIndex: 0, humanInputGeneration: 0, nowMs: 1000 });
  const leaseB = issueApprovalWriteLease({ sessionId: 'sess-policy-mutex', interaction: interactionB, optionIndex: 0, humanInputGeneration: 0, nowMs: 1000 });
  let releaseFirst;
  const first = executeApprovalWrite({
    lease: leaseA, sessionId: 'sess-policy-mutex', interaction: interactionA, optionIndex: 0,
    humanInputGeneration: 0, nowMs: 1000,
    write: () => new Promise(resolve => { releaseFirst = resolve; }),
  });
  await new Promise(resolve => setImmediate(resolve));
  let revision = 'policy-v1';
  let secondWrites = 0;
  const second = executeApprovalWrite({
    lease: leaseB, sessionId: 'sess-policy-mutex', interaction: interactionB, optionIndex: 0,
    humanInputGeneration: 0, nowMs: 1000,
    preWriteValidate: () => revision === 'policy-v1'
      ? { valid: true }
      : { valid: false, reasonCode: 'revalidation_mismatch' },
    write: () => { secondWrites += 1; },
  });
  revision = 'policy-v2';
  releaseFirst();
  await first;
  const rejected = await second;
  assert.equal(rejected.reasonCode, 'revalidation_mismatch');
  assert.equal(secondWrites, 0);
  const retry = await executeApprovalWrite({
    lease: leaseB, sessionId: 'sess-policy-mutex', interaction: interactionB, optionIndex: 0,
    humanInputGeneration: 0, nowMs: 1001, preWriteValidate: () => ({ valid: true }),
    write: () => { secondWrites += 1; },
  });
  assert.equal(retry.status, 'executed', 'failed policy guard must not consume the lease');
  assert.equal(secondWrites, 1);
});

test('scheduler rechecks auto-pause inside the write mutex and leaves a refused lease reusable', async () => {
  const blockerInteraction = fixtureInteraction('echo blocker');
  const queuedInteraction = fixtureInteraction('echo queued');
  const blockerLease = issueApprovalWriteLease({ sessionId: 'sess-pause-mutex', interaction: blockerInteraction, optionIndex: 0, humanInputGeneration: 0, nowMs: Date.now() });
  let releaseBlocker;
  const blocker = executeApprovalWrite({
    lease: blockerLease, sessionId: 'sess-pause-mutex', interaction: blockerInteraction,
    optionIndex: 0, humanInputGeneration: 0, nowMs: Date.now(),
    write: () => new Promise(resolve => { releaseBlocker = resolve; }),
  });
  await new Promise(resolve => setImmediate(resolve));

  let paused = false;
  let queuedLease;
  let writes = 0;
  let leaseIssued;
  const issued = new Promise(resolve => { leaseIssued = resolve; });
  const broker = {
    get: () => null,
    processReceipt: async (request, adapter) => {
      await adapter.sampleEvidence();
      const delivery = await adapter.deliver({ attemptId: 'queued-attempt' });
      return {
        joined: false,
        episode: { outcome: 'undelivered', delivery: { state: delivery.state, reasonCode: delivery.evidenceCode } },
      };
    },
  };
  const scheduled = schedulePtyApproval({
    sessionId: 'sess-pause-mutex', session: { id: 'sess-pause-mutex' }, context: {},
    headlessWorker: null, broadcastFn: () => {}, decisionPayload: {},
    options: { interaction: queuedInteraction, optionIndex: 0, source: 'fast_path' },
  }, {
    broker,
    humanInputGeneration: () => 0,
    currentProviderInteraction: async () => ({ samePrompt: true, stable: true, snapshot: { fp: 'same' } }),
    issueApprovalWriteLease: args => {
      queuedLease = issueApprovalWriteLease(args);
      leaseIssued();
      return queuedLease;
    },
    sendApprovalKeystroke: (session, context, worker, options) => executeApprovalWrite({
      ...options, nowMs: Date.now(), write: () => { writes += 1; },
    }).then(result => result.status === 'executed'
      ? { sent: true }
      : { sent: false, refusedBeforeWrite: true, reasonCode: result.reasonCode }),
    getProvider: () => null,
    validateTransitionResult: () => false,
    isAutoPaused: () => paused,
    approveDelayMs: 0,
    stabilityGapMs: 0,
    budget: { attempts: 1, retryDelaysMs: [], leaseTtlMs: 5000, deadlineMs: 5000 },
  });
  await issued;
  paused = true;
  releaseBlocker();
  await blocker;
  const result = await scheduled;
  assert.equal(result.transition.evidenceCode, 'auto_paused');
  assert.equal(writes, 0);

  const retry = await executeApprovalWrite({
    lease: queuedLease, sessionId: 'sess-pause-mutex', interaction: queuedInteraction,
    optionIndex: 0, humanInputGeneration: 0, nowMs: Date.now(), write: () => { writes += 1; },
  });
  assert.equal(retry.status, 'executed');
  assert.equal(writes, 1);
});

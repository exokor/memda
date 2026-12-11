'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApprovalBroker } = require('../lib/approval-broker');

function request(suffix = '1') {
  return {
    approvalId: `approval-${suffix}`,
    episodeKey: `codex:request-${suffix}`,
    ctmSessionId: 'session-1',
    provider: 'codex',
    providerRequestIds: [`request-${suffix}`],
    actionHash: suffix.repeat(32).slice(0, 32),
    requestedAtMs: 100,
    processGeneration: 2,
    deadlineAtMs: 5000,
  };
}

function harness(overrides = {}) {
  const events = [];
  const sleeps = [];
  let id = 0;
  const broker = createApprovalBroker({
    evaluatePolicy: async () => ({ decision: 'allow', trace: ['fixture_allow'] }),
    recordEvent: async (name, episode, details) => events.push({ name, episode, details }),
    sleep: async ms => sleeps.push(ms),
    now: (() => { let now = 100; return () => ++now; })(),
    makeAttemptId: () => `attempt-${++id}`,
    ...overrides,
  });
  return { broker, events, sleeps };
}

test('pre-write missing evidence retries on the bounded schedule and delivers exactly once', async () => {
  const { broker, events, sleeps } = harness();
  let samples = 0;
  let writes = 0;
  const result = await broker.process(request('1'), {
    sampleEvidence: async () => (++samples === 1
      ? { state: 'missing', writesPending: true, frameGeneration: 17, queueWaitMs: 150, evidenceCode: 'snapshot_missing' }
      : { state: 'present', writesPending: false, frameGeneration: 18, queueWaitMs: 284, evidenceCode: 'same_prompt' }),
    deliver: async () => {
      writes++;
      return { state: 'sent', retryClass: 'none', evidenceCode: 'pty_callback_ran', providerRequestId: 'request-1' };
    },
    waitForResolution: async () => ({ resolution: 'accepted', evidenceCode: 'provider_composer' }),
  });

  assert.equal(samples, 2);
  assert.equal(writes, 1);
  assert.deepEqual(sleeps, [250]);
  assert.equal(result.phase, 'terminal');
  assert.equal(result.outcome, 'approved');
  assert.equal(result.delivery.state, 'acknowledged');
  assert.equal(events.filter(row => row.name === 'approval_preflight_sampled').length, 2);
  assert.equal(events.filter(row => row.name === 'approval_delivery_attempted').length, 1);
});

test('not_sent delivery may retry but sent delivery never does', async () => {
  const { broker, sleeps } = harness();
  let deliveries = 0;
  const result = await broker.process(request('2'), {
    sampleEvidence: async () => ({ state: 'present', evidenceCode: 'same_prompt' }),
    deliver: async () => {
      deliveries++;
      return deliveries === 1
        ? { state: 'not_sent', retryClass: 'safe_prewrite', evidenceCode: 'callback_not_run' }
        : { state: 'sent', retryClass: 'none', evidenceCode: 'callback_ran' };
    },
    waitForResolution: async () => ({ resolution: 'accepted', evidenceCode: 'provider_busy' }),
  });
  assert.equal(deliveries, 2);
  assert.deepEqual(sleeps, [250]);
  assert.equal(result.outcome, 'approved');
});

test('unknown delivery manualizes once and cannot be automatically resent', async () => {
  let deliveries = 0;
  let reviewerCalls = 0;
  const { broker, events } = harness({
    reviewer: async () => {
      reviewerCalls++;
      return { result: 'unavailable', reasonCode: 'reviewer_timeout' };
    },
  });
  const adapter = {
    sampleEvidence: async () => ({ state: 'present', evidenceCode: 'same_prompt' }),
    deliver: async () => {
      deliveries++;
      return { state: 'unknown', retryClass: 'unsafe_possible_duplicate', evidenceCode: 'callback_ambiguous' };
    },
    waitForResolution: async () => ({ resolution: 'unavailable', evidenceCode: 'provider_disconnected' }),
  };

  const first = await broker.process(request('3'), adapter);
  const second = await broker.process(request('3'), adapter);
  assert.equal(first, second);
  assert.equal(deliveries, 1);
  assert.equal(reviewerCalls, 1);
  assert.equal(first.outcome, 'unavailable');
  assert.equal(first.delivery.state, 'unknown');
  assert.equal(first.actionSurface, 'recovery');
  assert.equal(events.filter(row => row.name === 'approval_manual_review_started').length, 1);
});

test('concurrent observations coalesce to one policy decision and one provider write', async () => {
  let policyCalls = 0;
  let deliveries = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { broker } = harness({
    evaluatePolicy: async () => {
      policyCalls++;
      await gate;
      return { decision: 'allow', trace: ['coalesced'] };
    },
  });
  const adapter = {
    sampleEvidence: async () => ({ state: 'present', evidenceCode: 'same_prompt' }),
    deliver: async () => {
      deliveries++;
      return { state: 'sent', retryClass: 'none', evidenceCode: 'rpc_written' };
    },
    waitForResolution: async () => ({ resolution: 'accepted', evidenceCode: 'server_request_resolved' }),
  };
  const runs = Array.from({ length: 40 }, () => broker.process(request('4'), adapter));
  release();
  const results = await Promise.all(runs);
  assert.equal(new Set(results).size, 1);
  assert.equal(policyCalls, 1);
  assert.equal(deliveries, 1);
});

test('process receipts distinguish the one owner from joined observers', async () => {
  let release;
  let deliveries = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const { broker } = harness();
  const adapter = {
    deliver: async () => {
      deliveries++;
      await gate;
      return { state: 'sent', evidenceCode: 'rpc_written' };
    },
    waitForResolution: async () => ({ resolution: 'accepted', evidenceCode: 'resolved' }),
  };
  const receipts = [broker.processReceipt(request('10'), adapter), broker.processReceipt(request('10'), adapter)];
  release();
  const results = await Promise.all(receipts);
  assert.deepEqual(results.map(result => result.joined), [false, true]);
  assert.equal(results[0].episode, results[1].episode);
  assert.equal(deliveries, 1);
});

test('533 repeated rescue observations invoke one reviewer for one episode', async () => {
  let reviewerCalls = 0;
  const { broker } = harness({
    evaluatePolicy: async () => ({ decision: 'ask', trace: ['manual_review'] }),
    reviewer: async () => {
      reviewerCalls++;
      return { result: 'unavailable', reasonCode: 'not_safe' };
    },
  });
  const runs = Array.from({ length: 533 }, () => broker.process(request('5'), {}));
  const results = await Promise.all(runs);
  assert.equal(new Set(results).size, 1);
  assert.equal(reviewerCalls, 1);
  assert.equal(results[0].reviewerCalls, 1);
  assert.equal(results[0].actionSurface, 'recovery');
  assert.equal(results[0].outcome, 'unavailable');
});

test('preflight exhaustion terminalizes with sent=false and no reviewer denial fiction', async () => {
  let samples = 0;
  let deliveries = 0;
  const { broker, sleeps } = harness();
  const result = await broker.process(request('6'), {
    sampleEvidence: async () => {
      samples++;
      return { state: 'missing', evidenceCode: 'snapshot_unavailable' };
    },
    deliver: async () => { deliveries++; return { state: 'sent' }; },
  });
  assert.equal(samples, 3);
  assert.equal(deliveries, 0);
  assert.deepEqual(sleeps, [250, 750]);
  assert.equal(result.outcome, 'unavailable');
  assert.equal(result.delivery.state, 'not_sent');
  assert.notEqual(result.outcome, 'denied');
});

test('manual approval cannot fabricate success after preflight evidence is exhausted', async () => {
  let reviewerCalls = 0;
  const { broker } = harness({
    reviewer: async () => {
      reviewerCalls++;
      return { result: 'approved', reasonCode: 'user_wants_to_continue' };
    },
  });
  const result = await broker.process(request('8'), {
    sampleEvidence: async () => ({ state: 'missing', evidenceCode: 'snapshot_unavailable' }),
  });
  assert.equal(reviewerCalls, 1);
  assert.equal(result.phase, 'terminal');
  assert.equal(result.outcome, 'unavailable');
  assert.equal(result.delivery.state, 'not_sent');
});

test('manual approval cannot fabricate success after an ambiguous provider write', async () => {
  const { broker } = harness({
    reviewer: async () => ({ result: 'approved', reasonCode: 'user_wants_to_continue' }),
  });
  const result = await broker.process(request('9'), {
    deliver: async () => ({ state: 'unknown', evidenceCode: 'callback_ambiguous' }),
    waitForResolution: async () => ({ resolution: 'unavailable', evidenceCode: 'provider_disconnected' }),
  });
  assert.equal(result.phase, 'terminal');
  assert.equal(result.outcome, 'unavailable');
  assert.equal(result.delivery.state, 'unknown');
});

test('invalid adapter delivery states fail closed without inventing success', async () => {
  const { broker } = harness();
  const result = await broker.process(request('7'), {
    sampleEvidence: async () => ({ state: 'present', evidenceCode: 'same_prompt' }),
    deliver: async () => ({ state: 'maybe', evidenceCode: 'hostile' }),
  });
  assert.equal(result.outcome, 'provider_failed');
  assert.notEqual(result.outcome, 'approved');
});

// Terminal episodes are evicted lazily (no timers), on
// open()/get(), once older than episodeTtlMs — lib/approval-broker.js's
// episodes Map no longer grows without bound under a detection storm.
test('a terminal episode is evicted after episodeTtlMs, swept lazily on open()', async () => {
  let clock = 1000;
  const broker = require('../lib/approval-broker').createApprovalBroker({
    evaluatePolicy: async () => ({ decision: 'allow', trace: ['fixture_allow'] }),
    now: () => clock,
    sleep: async () => {},
    episodeTtlMs: 1000,
  });
  const req = request('evict-1');
  const result = await broker.process(req, {
    sampleEvidence: async () => ({ state: 'present', evidenceCode: 'same_prompt' }),
    deliver: async () => ({ state: 'sent', evidenceCode: 'rpc_written' }),
    waitForResolution: async () => ({ resolution: 'accepted', evidenceCode: 'resolved' }),
  });
  assert.equal(result.phase, 'terminal');
  assert.equal(broker.size(), 1);
  assert.ok(broker.get(req.episodeKey), 'still present before the TTL elapses');

  clock += 1001; // past episodeTtlMs
  assert.equal(broker.get(req.episodeKey), null, 'get() itself sweeps and evicts the stale terminal episode');
  assert.equal(broker.size(), 0);
});

test('a non-terminal (still in-flight) episode is never swept, no matter how old', async () => {
  let clock = 1000;
  const broker = require('../lib/approval-broker').createApprovalBroker({
    evaluatePolicy: async () => new Promise(() => {}), // never resolves — stays in-flight
    now: () => clock,
    episodeTtlMs: 1,
  });
  const req = request('evict-2');
  void broker.process(req, {});
  await new Promise(resolve => setTimeout(resolve, 5));
  clock += 100000;
  assert.ok(broker.get(req.episodeKey), 'an in-flight (non-terminal) episode is never evicted by the TTL sweep');
});

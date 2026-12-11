'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShadowRuntimeApprovalSettlement } = require('../lib/shadow-runtime-approval-lifecycle');
const { createShadowApprovalEpisodeRegistry } = require('../lib/shadow-approval-episode-registry');

function harness(overrides = {}) {
  let ids = 0;
  const calls = [];
  const registry = createShadowApprovalEpisodeRegistry({
    createId(input) {
      ids += 1;
      calls.push(['create', input]);
      return `shadow:episode:${ids}`;
    },
    async persistRequested(input) {
      calls.push(['request', input]);
      return { record: { approvalId: input.approvalId, status: 'pending' } };
    },
    async persistResolved(approvalId, patch) {
      calls.push(['resolve', { approvalId, patch }]);
      return { record: { approvalId, status: patch.status } };
    },
    onError(error, context) {
      calls.push(['error', { message: error.message, context }]);
    },
    ...overrides,
  });
  return { registry, calls, idCount: () => ids };
}

test('releaseTerminal releases a terminal not_sent identity with an attemptId set, without rewriting its terminal audit', async () => {
  const { registry, calls } = harness();
  const first = registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' }).episode;
  await first.requestReady;
  const terminal = { approvalId: first.approvalId, ctmSessionId: 's1', provider: 'codex', providerRequestIds: ['fp-1'], phase: 'terminal', outcome: 'unavailable', delivery: { state: 'not_sent', attemptId: 'approval-attempt-1', reasonCode: 'prompt_not_stable' } };
  // (b) sent/unknown/acknowledged must NOT be released.
  for (const state of ['sent', 'unknown', 'acknowledged']) {
    assert.equal(registry.releaseTerminal(first, { ...terminal, delivery: { ...terminal.delivery, state } }), false);
  }
  // (c) mismatched identity fields must NOT be released.
  assert.equal(registry.releaseTerminal(first, { ...terminal, approvalId: 'other' }), false);
  assert.equal(registry.releaseTerminal(first, { ...terminal, ctmSessionId: 'other-session' }), false);
  assert.equal(registry.releaseTerminal(first, { ...terminal, provider: 'other-provider' }), false);
  assert.equal(registry.releaseTerminal(first, { ...terminal, providerRequestIds: ['other-fp'] }), false);
  assert.equal(registry.releaseTerminal(first, { ...terminal, providerRequestIds: ['fp-1', 'fp-2'] }), false);
  // (a) terminal not_sent with attemptId set → released, next begin() gets a NEW id.
  assert.equal(registry.releaseTerminal(first, terminal), true);
  const next = registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' }).episode;
  await next.requestReady;
  assert.notEqual(next.approvalId, first.approvalId);
  // (e) late result cannot retire a newer identity.
  assert.equal(registry.releaseTerminal(first, terminal), false, 'late result cannot retire a newer identity');
  assert.equal(calls.filter(([kind]) => kind === 'resolve').length, 0);
});

test('releaseTerminal releases a terminal not_attempted identity', async () => {
  const { registry } = harness();
  const first = registry.begin({ sessionId: 's2', fingerprint: 'fp-2', providerId: 'codex' }).episode;
  await first.requestReady;
  const terminal = { approvalId: first.approvalId, ctmSessionId: 's2', provider: 'codex', providerRequestIds: ['fp-2'], phase: 'terminal', outcome: 'unavailable', delivery: { state: 'not_attempted', attemptId: null, reasonCode: 'runtime_episode_terminal' } };
  assert.equal(registry.releaseTerminal(first, terminal), true);
  const next = registry.begin({ sessionId: 's2', fingerprint: 'fp-2', providerId: 'codex' }).episode;
  await next.requestReady;
  assert.notEqual(next.approvalId, first.approvalId);
});

test('500 observations of one live prompt reuse one identity and one durable request', async () => {
  const { registry, calls, idCount } = harness();
  const first = registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
  for (let i = 0; i < 499; i += 1) {
    const repeat = registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
    assert.equal(repeat.created, false);
    assert.equal(repeat.episode, first.episode);
  }
  await first.episode.requestReady;
  assert.equal(first.created, true);
  assert.equal(idCount(), 1);
  assert.equal(calls.filter(([kind]) => kind === 'request').length, 1);
  assert.equal(registry.current('s1'), first.episode);
});

test('a new fingerprint returns the prior episode for explicit supersession', async () => {
  const { registry } = harness();
  const first = registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
  const second = registry.begin({ sessionId: 's1', fingerprint: 'fp-2', providerId: 'codex' });
  assert.equal(second.created, true);
  assert.equal(second.superseded, first.episode);
  assert.notEqual(second.episode.approvalId, first.episode.approvalId);
  assert.equal(registry.current('s1'), second.episode);
  await Promise.all([first.episode.requestReady, second.episode.requestReady]);
});

test('settlement waits for durable request persistence before resolving', async () => {
  let releaseRequest;
  const order = [];
  const { registry } = harness({
    persistRequested: async () => {
      order.push('request-start');
      await new Promise(resolve => { releaseRequest = resolve; });
      order.push('request-end');
      return { record: { status: 'pending' } };
    },
    persistResolved: async () => {
      order.push('resolve');
      return { record: { status: 'expired' } };
    },
  });
  registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
  const settling = registry.settle('s1', { status: 'expired', decision: 'moved_on' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['request-start']);
  releaseRequest();
  const result = await settling;
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['request-start', 'request-end', 'resolve']);
  assert.equal(registry.current('s1'), null);
});

test('concurrent settlement is single-flight', async () => {
  let resolveCalls = 0;
  const { registry } = harness({
    persistResolved: async (_approvalId, patch) => {
      resolveCalls += 1;
      await new Promise(resolve => setImmediate(resolve));
      return { record: { status: patch.status } };
    },
  });
  registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
  const one = registry.settle('s1', { status: 'approved', decision: 'allow' });
  const two = registry.settle('s1', { status: 'approved', decision: 'allow' });
  assert.equal(one, two);
  const [a, b] = await Promise.all([one, two]);
  assert.deepEqual(a, b);
  assert.equal(resolveCalls, 1);
});

test('a superseded episode can settle after its replacement becomes current', async () => {
  const { registry, calls } = harness();
  const first = registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
  const second = registry.begin({ sessionId: 's1', fingerprint: 'fp-2', providerId: 'codex' });
  const result = await registry.settleEpisode(first.episode, {
    status: 'superseded', decision: 'new_prompt',
  });
  assert.equal(result.ok, true);
  assert.equal(registry.current('s1'), second.episode);
  assert.equal(calls.filter(([kind]) => kind === 'resolve').length, 1);
});

test('request persistence failure is reported and never leaves a permanent settling latch', async () => {
  const { registry, calls } = harness({
    persistRequested: async () => { throw new Error('request store unavailable'); },
  });
  const { episode } = registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
  const result = await registry.settle('s1', { status: 'expired', decision: 'moved_on' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'request_persistence_failed');
  assert.equal(episode.settling, false);
  assert.equal(episode.settlePromise, null);
  assert.equal(calls.some(([kind]) => kind === 'error'), true);
});

test('remove releases session ownership without touching another session', () => {
  const { registry } = harness();
  registry.begin({ sessionId: 's1', fingerprint: 'fp-1', providerId: 'codex' });
  registry.begin({ sessionId: 's2', fingerprint: 'fp-2', providerId: 'codex' });
  assert.equal(registry.remove('s1'), true);
  assert.equal(registry.current('s1'), null);
  assert.notEqual(registry.current('s2'), null);
});

function settlementSetup() {
  const { registry, calls } = harness();
  const ep = registry.begin({ sessionId: 's1', fingerprint: 'fp1', providerId: 'codex' }).episode;
  const buffers = new Map([['s1', { runtimeApproval: ep }]]);
  const settle = createShadowRuntimeApprovalSettlement({
    buffers, episodes: registry, approvalAgent: { humanInputGeneration: () => 1 },
    logger: { warn: (...args) => assert.fail(`unexpected warning: ${args.join(' ')}`) },
  });
  const records = () => calls.filter(([kind]) => kind === 'resolve').map(([, payload]) => payload);
  return { ep, buffers, settle, records };
}

test('moved-on wait-clear expiry resolves without changing decision evidence or granting approval', async (t) => {
  for (const reason of ['actively-generating', 'fresh-output', 'reconcile-owned-none', 'moved-on:input', 'moved-on:finished']) {
    await t.test(reason, async () => {
      const { ep, buffers, settle, records } = settlementSetup();
      const patch = { source: `wait-clear:${reason}`, decision: reason, decidedBy: 'wait-clear', status: 'expired', metadata: { reason } };
      const snapshot = structuredClone(patch);
      assert.equal(settle('s1', patch), true);
      await ep.settlePromise;
      assert.deepEqual(records(), [{ approvalId: ep.approvalId, patch: { ...patch, fingerprint: 'fp1', status: 'resolved', ctmSessionId: 's1', adapter: 'codex' } }]);
      assert.deepEqual(patch, snapshot);
      assert.equal(buffers.get('s1').runtimeApproval, null);
    });
  }
});

test('settlement preserves actual expiry and explicit approval or denial', async (t) => {
  const cases = [
    ['session_closed', 'wait-clear', 'expired', 'expired'],
    ['unknown-reason', 'wait-clear', 'expired', 'expired'],
    ['reconcile-owned-none', 'provider-reconcile', 'expired', 'expired'],
    ['fresh-output', 'wait-clear', 'approved', 'approved'],
    ['fresh-output', 'wait-clear', 'denied', 'denied'],
    ['fresh-output', 'wait-clear', undefined, 'resolved'],
  ];
  for (const [decision, decidedBy, status, expected] of cases) {
    await t.test(`${decision}/${decidedBy}/${status}`, async () => {
      const { ep, settle, records } = settlementSetup();
      assert.equal(settle('s1', { decision, decidedBy, status }), true);
      await ep.settlePromise;
      assert.equal(records().length, 1);
      assert.equal(records()[0].patch.status, expected);
    });
  }
});

test('an unchanged in-flight review defers moved-on settlement until replay', async () => {
  const { ep, buffers, settle, records } = settlementSetup();
  const buf = buffers.get('s1');
  Object.assign(buf, { reviewing: true, reviewingEpisode: ep, reviewingHumanGeneration: 1 });
  const patch = { decision: 'reconcile-owned-none', decidedBy: 'wait-clear', status: 'expired' };
  assert.equal(settle('s1', patch), true);
  assert.deepEqual(records(), []);
  assert.equal(buf.runtimeApproval, ep);
  assert.deepEqual(buf.deferredRuntimeClear, { episode: ep, patch });
  assert.equal(patch.status, 'expired');
  buf.reviewing = false;
  assert.equal(settle('s1', patch), true);
  await ep.settlePromise;
  assert.equal(records().length, 1);
  assert.equal(records()[0].patch.status, 'resolved');
  assert.equal(buf.runtimeApproval, null);
  assert.equal(buf.deferredRuntimeClear, null);
});

test('settlement refuses a stale expected episode or a retired buffer identity', () => {
  const { ep, buffers, settle, records } = settlementSetup();
  const patch = { decision: 'reconcile-owned-none', decidedBy: 'wait-clear', status: 'expired' };
  assert.equal(settle('s1', patch, { fingerprint: 'stale' }), false);
  assert.deepEqual(records(), []);
  assert.equal(buffers.get('s1').runtimeApproval, ep);
  buffers.get('s1').runtimeApproval = null;
  assert.equal(settle('s1', patch, ep), false);
  assert.deepEqual(records(), []);
});

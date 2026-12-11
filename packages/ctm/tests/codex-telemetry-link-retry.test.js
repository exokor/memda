'use strict';

// parity-22: the hook-sourced Codex telemetry link is a single attempt, and that attempt is
// lost when the session's launch plan moves under the prepare (a boot restore re-planning it) or
// when the read pool cannot answer -- the tab then keeps agentSessionId null for its lifetime.
// `queueCodexTelemetryLink` keeps one bounded retry chain per session+thread and still hands the
// caller the FIRST attempt's promise.

const assert = require('node:assert/strict');
const test = require('node:test');

const { waitFor } = require('../../../tools/wait-for');
const { createMainTranscriptReads } = require('../lib/main-transcript-reads');

const SESSION_ID = 'ctm-session-1';
const THREAD_ID = 'codex-thread-1';
const ROLLOUT_PATH = '/home/example/.codex/sessions/2026/06/01/rollout-codex-thread-1.jsonl';
const LABEL = SESSION_ID.slice(0, 8);

function foundReply() {
  return {
    status: 'found', known: true,
    thread: { id: THREAD_ID, cwd: '/work', _source: 'codex_state', title: '' },
    resolved: { agentSessionId: THREAD_ID, providerResumeId: '', rolloutPath: ROLLOUT_PATH, fileSize: 42,
      mtimeMs: 1000, modifiedAt: 'time', historyMode: 'legacy', metadataPresent: true },
  };
}

// The worker's "nothing to link yet" answer: no state-index thread and no rollout to resolve.
function notFoundReply() {
  return { status: 'not_found', known: false, thread: null, resolved: null, modelTruth: null };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Mirrors the published fields of server/parts/23-load-messages.js#_linkCodexThreadToSession: the
// canonical agent session id, the provider resume alias, the rollout cache and the durable owner
// promise. `apply` overrides the return value (ownership refusals return false and mark the
// resolved DTO, exactly as the real linker does).
function fixture(t, { replyFor, apply } = {}) {
  const logs = [];
  const warns = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')));
  const session = { id: SESSION_ID, _providerId: 'codex', _claudeSessionId: '', _providerResumeId: '',
    _launchPlanGeneration: 1, cmd: 'codex', cwd: '/work', createdAt: 10, model_id: 'captured-model' };
  const registry = new Map([[SESSION_ID, session]]);
  const calls = [];
  const applies = [];
  const reports = [];
  let replacement = null;
  const reads = createMainTranscriptReads({
    getDbPath: () => '/db', getTimeoutMs: () => 1, getResolveTimeoutMs: () => 2345, getHomeDir: () => '/home',
    getSession: (id) => replacement || registry.get(id),
    getLiveSessionIds: () => [...registry.keys()],
    reportError: (error) => reports.push(error),
    runReadPoolOp: async (op, payload, options) => {
      calls.push({ op, payload, options });
      return replyFor ? replyFor(calls.length, payload) : foundReply();
    },
    applyCodexLink: (id, live, thread, source, resolved) => {
      applies.push({ id, live, thread, source, resolved });
      if (apply) return apply(live, thread, resolved);
      live._claudeSessionId = resolved.agentSessionId;
      live._providerResumeId = resolved.providerResumeId;
      live._agentMappingPromise = Promise.resolve({ durable: true });
      return true;
    },
  });
  return {
    reads, session, registry, calls, applies, reports, logs, warns,
    retryLines: () => logs.filter((line) => line.includes('telemetry link')),
    // getSession answers a different object from here on (the tab was re-created).
    replaceSession: () => { replacement = { id: SESSION_ID, _providerId: 'codex' }; },
  };
}

test('a telemetry attempt left stale by a launch-plan change is retried and links', async (t) => {
  const prepare = deferred();
  const f = fixture(t, { replyFor: (n) => (n === 1 ? prepare.promise : foundReply()) });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1, 1],
  });
  // The boot restore re-plans the launch while the first preparation is in flight.
  f.session._launchPlanGeneration += 1;
  prepare.resolve(foundReply());
  assert.deepEqual(await first, { linked: false, status: 'stale' });
  await waitFor(() => f.applies.length === 1, { label: 'telemetry retry links' });
  assert.equal(f.applies[0].thread.id, THREAD_ID, 'the retry links the thread the hook named');
  assert.equal(f.applies[0].source, 'telemetry');
  assert.deepEqual(f.retryLines(), [`[codex-link] telemetry link stale; retry 1/3 in 1ms (${LABEL})`]);
  assert.equal(f.warns.length, 0, 'a linked retry never warns');
  assert.equal(f.session._codexTelemetryLinkRetry, undefined, 'a linked retry releases its state');
});

test('a rejected preparation is retried and links', async (t) => {
  const f = fixture(t, { replyFor: (n) => {
    if (n === 1) throw new Error('read pool down');
    return foundReply();
  } });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1],
  });
  await assert.rejects(first, (error) => error.code === 'READ_POOL_UNAVAILABLE');
  await waitFor(() => f.applies.length === 1, { label: 'telemetry retry after a rejection' });
  assert.equal(f.applies[0].thread.id, THREAD_ID);
  assert.deepEqual(f.retryLines(), [`[codex-link] telemetry link unavailable; retry 1/2 in 1ms (${LABEL})`]);
});

test('a not-found preparation is retried and links', async (t) => {
  // A thread-bearing telemetry prepare fabricates an identity-only thread and links on the first
  // attempt, so the reachable `not_found` outcome is the cwd/time-discovery call (`threadId` empty).
  const f = fixture(t, { replyFor: (n) => (n === 1 ? notFoundReply() : foundReply()) });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: '', source: 'telemetry', delaysMs: [1, 1],
  });
  const outcome = await first;
  assert.equal(outcome.linked, false);
  assert.equal(outcome.status, 'not_found');
  await waitFor(() => f.applies.length === 1, { label: 'telemetry retry after not-found' });
  assert.equal(f.applies[0].thread.id, THREAD_ID);
  assert.deepEqual(f.retryLines(), [`[codex-link] telemetry link not_found; retry 1/2 in 1ms (${LABEL})`]);
});

test('a thread owned by another CTM session is never retried', async (t) => {
  const f = fixture(t, { replyFor: () => foundReply(), apply: (live, thread, resolved) => {
    Object.assign(resolved, { blocked: true, reason: 'agent-owned-by-other-ctm', ownerCtmSessionId: 'other' });
    return false;
  } });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1],
  });
  const outcome = await first;
  assert.equal(outcome.status, 'blocked');
  assert.equal(f.session._codexTelemetryLinkRetry, undefined, 'an ownership refusal ends the chain');
  assert.equal(f.calls.length, 1, 'no second attempt was made');
  assert.deepEqual(f.retryLines(), []);
  assert.equal(f.warns.length, 0);
});

test('a session replaced before the chain can schedule stops it with no retry', async (t) => {
  const prepare = deferred();
  const f = fixture(t, { replyFor: () => prepare.promise });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1],
  });
  f.session._launchPlanGeneration += 1;
  f.replaceSession();
  prepare.resolve(foundReply());
  assert.deepEqual(await first, { linked: false, status: 'stale' });
  assert.equal(f.session._codexTelemetryLinkRetry, undefined, 'no chain is held for a replaced session');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.retryLines(), []);
});

test('a session replaced while the retry waits stops the chain before its next attempt', async (t) => {
  const prepare = deferred();
  const f = fixture(t, { replyFor: (n) => (n === 1 ? prepare.promise : foundReply()) });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1],
  });
  f.session._launchPlanGeneration += 1;
  prepare.resolve(foundReply());
  assert.deepEqual(await first, { linked: false, status: 'stale' });
  assert.ok(f.session._codexTelemetryLinkRetry, 'the chain holds a retry for this session');
  f.replaceSession();
  await waitFor(() => f.session._codexTelemetryLinkRetry === undefined, { label: 'telemetry chain stops' });
  assert.equal(f.calls.length, 1, 'the waiting retry never issues a second attempt');
});

test('the chain gives up exactly once when its delays are exhausted', async (t) => {
  const f = fixture(t, { replyFor: () => { throw new Error('read pool down'); } });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1, 1],
  });
  await assert.rejects(first, (error) => error.code === 'READ_POOL_UNAVAILABLE');
  await waitFor(() => f.session._codexTelemetryLinkRetry === undefined, { label: 'telemetry chain gives up' });
  assert.equal(f.calls.length, 4, 'the first attempt plus three retries');
  assert.deepEqual(f.retryLines(), [1, 2, 3].map((n) => `[codex-link] telemetry link unavailable; retry ${n}/3 in 1ms (${LABEL})`));
  assert.deepEqual(f.warns, [`[codex-link] telemetry link gave up after 3 retries: unavailable (${LABEL})`]);
});

test('a rollout cache without a durable link does not stop the retry', async (t) => {
  const prepare = deferred();
  const f = fixture(t, { replyFor: (n) => (n === 1 ? prepare.promise : foundReply()) });
  // server/parts/46-heartbeat-token.js writes this cache without a durable agent_sessions row, so
  // it must never be read as "already linked" -- that state is exactly what the retry repairs.
  f.session._codexRolloutPathCache = { threadId: THREAD_ID, path: ROLLOUT_PATH };
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1],
  });
  f.session._launchPlanGeneration += 1;
  prepare.resolve(foundReply());
  assert.deepEqual(await first, { linked: false, status: 'stale' });
  await waitFor(() => f.applies.length === 1, { label: 'telemetry retry links past a bare rollout cache' });
  assert.equal(f.session._claudeSessionId, THREAD_ID, 'the durable identity is what ends the chain');
});

test('a retry waits for an in-flight link instead of superseding it', async (t) => {
  const firstPrepare = deferred();
  const inFlight = deferred();
  const f = fixture(t, { replyFor: (n) => (n === 1 ? firstPrepare.promise : inFlight.promise) });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1],
  });
  f.session._launchPlanGeneration += 1;
  firstPrepare.resolve(foundReply());
  assert.deepEqual(await first, { linked: false, status: 'stale' });
  // An independent restore/resume link is mid-prepare and holds the session's mapping promise.
  const inFlightLink = f.reads.queueCodexLink(SESSION_ID, f.session, { kind: 'resume', threadId: THREAD_ID, source: 'codex-resume' });
  assert.equal(f.session._agentMappingPromise, inFlightLink);
  // The retry timer fires while that link is still preparing: a retry that replaced the mapping
  // promise here would make the in-flight link read as stale.
  await waitFor(() => f.session._codexTelemetryLinkRetry?.timer === null, { label: 'the retry timer fires' });
  assert.equal(f.calls.length, 2, 'the retry waited instead of issuing an attempt of its own');
  assert.equal(f.session._agentMappingPromise, inFlightLink, 'the in-flight link still owns the mapping promise');
  inFlight.resolve(foundReply());
  assert.equal((await inFlightLink).linked, true, 'the in-flight link lands');
  await waitFor(() => f.session._codexTelemetryLinkRetry === undefined, { label: 'telemetry chain stops on a landed link' });
  assert.equal(f.calls.length, 2, 'the waiting retry never issued an attempt of its own');
  assert.equal(f.applies.length, 1, 'only the in-flight link applied');
});

test('a retry proceeds once an in-flight link it waited for has failed', async (t) => {
  const firstPrepare = deferred();
  const inFlight = deferred();
  const f = fixture(t, { replyFor: (n) => (n === 1 ? firstPrepare.promise : n === 2 ? inFlight.promise : foundReply()) });
  const first = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1, 1],
  });
  f.session._launchPlanGeneration += 1;
  firstPrepare.resolve(foundReply());
  assert.deepEqual(await first, { linked: false, status: 'stale' });
  const inFlightLink = f.reads.queueCodexLink(SESSION_ID, f.session, { kind: 'resume', threadId: THREAD_ID, source: 'codex-resume' });
  await waitFor(() => {
    const chain = f.session._codexTelemetryLinkRetry;
    return !chain || chain.timer === null;
  }, { label: 'the retry timer fires' });
  assert.equal(f.session._agentMappingPromise, inFlightLink, 'the waiting retry did not supersede the in-flight link');
  inFlight.reject(new Error('read pool down'));
  await assert.rejects(inFlightLink, (error) => error.code === 'READ_POOL_UNAVAILABLE');
  await waitFor(() => f.applies.length === 1, { label: 'telemetry retry after the in-flight link fails' });
  assert.equal(f.calls.length, 3, 'the waiting retry issued its own attempt');
  assert.equal(f.applies[0].thread.id, THREAD_ID);
});

test('a second call for the same thread joins the pending chain instead of starting one', async (t) => {
  const f = fixture(t, { replyFor: () => { throw new Error('read pool down'); } });
  const firstA = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1],
  });
  const chainA = f.session._codexTelemetryLinkRetry;
  assert.ok(chainA, 'the first call owns the chain');
  const firstB = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1],
  });
  assert.equal(f.session._codexTelemetryLinkRetry, chainA, 'the second call joins the same chain');
  await assert.rejects(firstB, (error) => error.code === 'READ_POOL_UNAVAILABLE');
  await waitFor(() => f.session._codexTelemetryLinkRetry === undefined, { label: 'the single chain gives up' });
  assert.equal(f.calls.length, 3, 'two caller attempts plus the chain\u2019s one retry');
  assert.equal(f.retryLines().length, 1, 'only the first call scheduled retries');
  assert.equal(f.warns.length, 1, 'only the first call warns');
});

test('the caller receives the first attempt\u2019s own promise', async (t) => {
  const prepare = deferred();
  const f = fixture(t, { replyFor: () => prepare.promise });
  const returned = f.reads.queueCodexTelemetryLink(SESSION_ID, f.session, {
    threadId: THREAD_ID, source: 'telemetry', delaysMs: [1],
  });
  assert.equal(returned, f.session._agentMappingPromise, 'the caller holds the first attempt\u2019s promise');
  f.session._launchPlanGeneration += 1;
  prepare.resolve(foundReply());
  const outcome = await returned;
  assert.deepEqual(outcome, { linked: false, status: 'stale' });
  assert.equal(f.applies.length, 0, 'the promise settled with the first attempt, not the retry');
});

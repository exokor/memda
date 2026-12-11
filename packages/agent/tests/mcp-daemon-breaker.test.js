'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { McpDaemonBreaker } = require('../lib/mcp-daemon-breaker');
const { runResumableWait, asCtmUnreachable, normalizeWaitToolBudget } = require('../lib/mcp-resumable-wait');
const landingTools = require('../lib/landing-mcp-tools');

function connectionFailure(message = 'connect ECONNREFUSED') {
  return Object.assign(new Error(message), { code: 'ECONNREFUSED' });
}

test('opens after a reachability failure and fails subsequent calls fast', async () => {
  let now = 1000;
  const breaker = new McpDaemonBreaker({ cooldownMs: 500, now: () => now });

  await assert.rejects(breaker.execute(() => Promise.reject(connectionFailure())), { code: 'ECONNREFUSED' });
  await assert.rejects(breaker.execute(() => Promise.resolve('must not run')), { code: 'MEMDA_MCP_DAEMON_BREAKER_OPEN' });
  assert.equal(breaker.snapshot().state, 'open');

  now += 500;
  assert.equal(await breaker.execute(() => Promise.resolve('recovered')), 'recovered');
  assert.equal(breaker.snapshot().state, 'closed');
});

test('allows only one half-open probe and never coalesces tool results', async () => {
  let now = 1000;
  let release;
  const breaker = new McpDaemonBreaker({ cooldownMs: 50, now: () => now });
  await assert.rejects(breaker.execute(() => Promise.reject(connectionFailure())));
  now += 50;

  const first = breaker.execute(() => new Promise((resolve) => { release = resolve; }));
  await assert.rejects(breaker.execute(() => Promise.resolve('second result')), { code: 'MEMDA_MCP_DAEMON_PROBE_IN_FLIGHT' });
  release('first result');
  assert.equal(await first, 'first result');
});

test('application errors do not mark the daemon unreachable', async () => {
  const breaker = new McpDaemonBreaker({ cooldownMs: 50 });
  const error = Object.assign(new Error('HTTP 500'), { code: 'MEMDA_MCP_HTTP_ERROR' });
  await assert.rejects(breaker.execute(() => Promise.reject(error)), { code: 'MEMDA_MCP_HTTP_ERROR' });
  assert.equal(breaker.snapshot().state, 'closed');
});

// With a `probe` hook the readiness check is its own request, so
// the caller's operation is never the probe.
test('a resolved probe closes the breaker and runs the operation as a normal call', async () => {
  let now = 1000;
  const breaker = new McpDaemonBreaker({ cooldownMs: 50, now: () => now });
  await assert.rejects(breaker.execute(() => Promise.reject(connectionFailure())));
  assert.equal(breaker.snapshot().state, 'open');
  now += 50;

  let probes = 0;
  let ranWith = null;
  const result = await breaker.execute(({ admission, state }) => {
    ranWith = { admission, state };
    return Promise.resolve('caller result');
  }, { probe: async () => { probes += 1; } });

  assert.equal(probes, 1, 'the probe runs exactly once, before the caller');
  assert.equal(result, 'caller result');
  assert.deepEqual(ranWith, { admission: 'normal', state: 'closed' }, 'the caller is NOT the probe');
  const snapshot = breaker.snapshot();
  assert.equal(snapshot.state, 'closed');
  assert.equal(snapshot.recoveries, 1);
  assert.equal(snapshot.probe_in_flight, false);
});

test('a rejected probe re-opens the breaker and never invokes the operation', async () => {
  let now = 1000;
  const breaker = new McpDaemonBreaker({ cooldownMs: 50, now: () => now });
  await assert.rejects(breaker.execute(() => Promise.reject(connectionFailure())));
  now += 50;

  let ran = false;
  await assert.rejects(
    breaker.execute(() => { ran = true; return Promise.resolve('must not run'); }, {
      probe: () => Promise.reject(connectionFailure('probe connect ECONNREFUSED')),
    }),
    { code: 'MEMDA_MCP_DAEMON_RECOVERING' },
  );

  assert.equal(ran, false, 'the caller\'s call is never sent after a failed probe');
  const snapshot = breaker.snapshot();
  assert.equal(snapshot.state, 'open');
  assert.ok(snapshot.retry_after_ms > 0, 'the refusal carries the remaining cooldown');
  assert.equal(snapshot.probe_in_flight, false);
});

// The resumable-wait loop, with every side effect injected. No daemon, no
// clock: `now`/`sleep` are the test's own virtual time, so the exact remaining-budget arithmetic
// is asserted rather than timed.
const WAIT_REQUEST = Object.freeze({
  jsonrpc: '2.0',
  id: 7,
  method: 'tools/call',
  params: { name: 'memda_landing_wait', arguments: { jobId: 'j1', timeout_ms: 20000 } },
});

test('a resumable failure re-issues the same request with the remaining budget', async () => {
  let now = 0;
  const sent = [];
  const reply = await runResumableWait({
    message: WAIT_REQUEST,
    toolName: 'memda_landing_wait',
    budgetArg: 'timeout_ms',
    totalMs: 20000,
    send: async (message) => {
      sent.push({ id: message.id, timeout_ms: message.params.arguments.timeout_ms });
      if (sent.length === 1) throw connectionFailure('socket hang up');
      return { jsonrpc: '2.0', id: message.id, result: { structuredContent: { woke_on: 'terminal' } } };
    },
    sleep: async (ms) => { now += ms; },
    now: () => now,
    cooldownMs: 1000,
    isResumable: (err) => err?.code === 'ECONNREFUSED',
  });

  assert.equal(reply.result.structuredContent.woke_on, 'terminal', 'the re-issued call\'s answer reaches the caller');
  assert.equal(sent.length, 2, 'one re-issue');
  assert.deepEqual(sent[0], { id: 7, timeout_ms: 20000 }, 'the first attempt keeps the caller\'s own budget');
  assert.deepEqual(sent[1], { id: 7, timeout_ms: 19000 }, 'the re-issue keeps the id and carries the remaining budget');
});

test('a daemon reply carrying ctm_unreachable is re-issued, never handed to the caller', async () => {
  let now = 0;
  const sent = [];
  const reply = await runResumableWait({
    message: WAIT_REQUEST,
    toolName: 'memda_landing_wait',
    budgetArg: 'timeout_ms',
    totalMs: 20000,
    send: async (message) => {
      sent.push(message.params.arguments.timeout_ms);
      if (sent.length === 1) {
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: 'Error: CTM unreachable: fetch failed' }], structuredContent: { error: { code: 'ctm_unreachable' } }, isError: true },
        };
      }
      return { jsonrpc: '2.0', id: message.id, result: { structuredContent: { woke_on: 'terminal' } } };
    },
    sleep: async (ms) => { now += ms; },
    now: () => now,
    cooldownMs: 500,
    isResumable: () => false,
  });

  assert.equal(sent.length, 2, 'the typed tool error is not the caller\'s answer');
  assert.equal(reply.result.structuredContent.woke_on, 'terminal');
  assert.deepEqual(sent, [20000, 19500], 'the re-issue carries the remaining budget');
});

test('a daemon that stays down past the budget ends as the typed refusal with resumed counted', async () => {
  let now = 0;
  let attempts = 0;
  await assert.rejects(
    runResumableWait({
      message: WAIT_REQUEST,
      toolName: 'memda_landing_wait',
      budgetArg: 'timeout_ms',
      totalMs: 4000,
      send: async () => { attempts += 1; throw connectionFailure('connect ECONNREFUSED'); },
      sleep: async (ms) => { now += ms; },
      now: () => now,
      cooldownMs: 1000,
      isResumable: () => true,
    }),
    (err) => {
      assert.equal(err.code, 'MEMDA_MCP_DAEMON_RECOVERING', 'the caller gets the typed refusal');
      assert.equal(err.resumed, 3, `resumed counts the attempts actually re-issued (got ${err.resumed})`);
      assert.ok(err.resumed >= 1, `resumed must count the re-issues (got ${err.resumed})`);
      return true;
    },
  );

  assert.equal(attempts, 4, 'the loop stops as soon as less than the 1000 ms floor remains -- no attempt is armed ON the expired boundary');
  assert.ok(now >= 4000, 'the loop really consumed the caller\'s whole budget');
  assert.ok(now <= 4000, 'and no sleep overshot it: each wait is capped at what is left of the budget');
});

test('a non-resumable failure is thrown after exactly one attempt', async () => {
  let attempts = 0;
  const failure = Object.assign(new Error('HTTP 500'), { code: 'MEMDA_MCP_HTTP_ERROR' });
  await assert.rejects(
    runResumableWait({
      message: WAIT_REQUEST,
      toolName: 'memda_landing_wait',
      budgetArg: 'timeout_ms',
      totalMs: 20000,
      send: async () => { attempts += 1; throw failure; },
      sleep: async () => { throw new Error('the loop must not wait for a non-resumable failure'); },
      now: () => 0,
      cooldownMs: 1000,
      isResumable: () => false,
    }),
    failure,
  );
  assert.equal(attempts, 1);
});

test('only a CTM-leg network failure becomes the typed ctm_unreachable', () => {
  const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  assert.equal(asCtmUnreachable(fetchFailed).code, 'ctm_unreachable');
  assert.equal(asCtmUnreachable(fetchFailed).message, 'CTM unreachable: fetch failed');
  assert.equal(asCtmUnreachable(connectionFailure('connect ECONNRESET')).code, 'ctm_unreachable');
  assert.equal(asCtmUnreachable(new Error('socket hang up')).code, 'ctm_unreachable');

  const http500 = Object.assign(new Error('HTTP 500'), { code: 'MEMDA_MCP_HTTP_ERROR' });
  assert.equal(asCtmUnreachable(http500), http500, 'an HTTP status keeps its current shape');
  const refusal = Object.assign(new TypeError('fetch failed but parsed'), { name: 'Error' });
  assert.equal(asCtmUnreachable(refusal), refusal, 'a non-network failure is never relabelled');
});

// The same discriminator end to end, through the daemon's real
// `tools/call` path (the one place an error code can reach the stdio proxy), with the CTM client
// stubbed -- no server fixture, no port. The whole `memda_landing_wait` handler runs; only the
// CTM leg under it is replaced.
test('a CTM-leg network failure reaches the caller as a typed ctm_unreachable; a 500 keeps its shape', async () => {
  const { handleMcpMessage } = require('../mcp-server');
  const ctmContextClient = require('../memory/ctm-context-client');
  const originalLandingStatus = ctmContextClient.landingStatus;
  const call = async () => (await handleMcpMessage({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'memda_landing_wait', arguments: { jobId: 'job-7', timeout_ms: 1000 } },
  }, { transport: 'stdio' })).response.result;

  try {
    ctmContextClient.landingStatus = async () => { throw new TypeError('fetch failed'); };
    const unreachable = await call();
    assert.equal(unreachable.isError, true);
    assert.equal(unreachable.structuredContent.error.code, 'ctm_unreachable');
    assert.equal(unreachable.content[0].text, 'Error: CTM unreachable: fetch failed');

    // An HTTP status is NOT this class: the caller sees today's isError text and no typed code.
    ctmContextClient.landingStatus = async () => { throw Object.assign(new Error('ctm_api_http_500:Internal Server Error'), { status: 500 }); };
    const relayed = await call();
    assert.equal(relayed.isError, true);
    assert.equal(relayed.content[0].text, 'Error: ctm_api_http_500:Internal Server Error');
    assert.equal('structuredContent' in relayed, false, 'a non-network CTM failure keeps its current shape');
  } finally {
    ctmContextClient.landingStatus = originalLandingStatus;
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// The two wait loops must
// never spend budget they do not have. Every case below runs the REAL production functions under
// the existing injected clock -- a fake status cost and a fake sleeper that can deliberately wake
// late -- so it asserts WHICH requests are admitted and with WHICH timeout, never wall-clock speed
// No real timer, no performance threshold, no sleep-as-synchronisation.
// ─────────────────────────────────────────────────────────────────────────────

// The landing wait loop on a virtual clock: the injected sleeper records what the loop asked for
// and moves the clock by exactly that (`wakeLate` models an OS-starved timer that fires late);
// `now` overrides the clock reader for the cases where the deadline is already spent before the
// loop head runs.
function landingHarness({ cost = 2000, pollMs = 5000, jobId = 'j1', state = () => 'running', jobs = null, wakeLate = null, now = null } = {}) {
  let clock = 0;
  const polls = [];
  const sleeps = [];
  const client = {
    landingStatus: async ({ timeoutMs }) => {
      polls.push({ at: clock, timeoutMs });
      clock += cost;
      return { ok: true, jobs: jobs ? jobs(polls.length) : [{ id: jobId, state: state(polls.length) }] };
    },
  };
  landingTools._setLandingWaitInjectionForTests({
    pollMs,
    now: now || (() => clock),
    sleep: async (ms) => { sleeps.push(ms); clock += wakeLate == null ? ms : wakeLate; },
  });
  return { polls, sleeps, clock: () => clock, run: (args) => landingTools.executeLandingWait(client, args) };
}

// Always restores the injection seam, even when an assertion throws.
async function runLandingWait(options, args) {
  const harness = landingHarness(options);
  try {
    return { ...harness, result: await harness.run(args) };
  } finally {
    landingTools._setLandingWaitInjectionForTests(null);
  }
}

test('45000 ms budget + 2000 ms status cost admits 7 polls at 0..42000 and ends at the deadline', async () => {
  const { polls, sleeps, clock, result } = await runLandingWait({ cost: 2000, pollMs: 5000 }, { jobId: 'j1', timeout_ms: 45000 });

  assert.deepEqual(polls.map((poll) => poll.at), [0, 7000, 14000, 21000, 28000, 35000, 42000],
    'the expiry guard runs BEFORE a poll, so no request is admitted at 49000');
  // The status request gets the EXACT remaining time, capped at 30000 -- never a 1000 ms floor.
  assert.deepEqual(polls.map((poll) => poll.timeoutMs), [30000, 30000, 30000, 24000, 17000, 10000, 3000]);
  assert.deepEqual(sleeps, [5000, 5000, 5000, 5000, 5000, 5000, 1000],
    'the sleep is capped at what is left (the last one is the remaining 1000 ms)');
  assert.equal(clock(), 45000, 'the loop never spends past the caller\'s deadline (it used to end at 50000)');
  assert.equal(result.woke_on, 'timeout');
  assert.equal(result.job.state, 'running');
});

test('a positive sub-second budget is spent exactly, not floored to 1000 ms', async () => {
  const { polls, sleeps, clock, result } = await runLandingWait({ cost: 300, pollMs: 5000 }, { jobId: 'j1', timeout_ms: 800 });

  assert.deepEqual(polls.map((poll) => poll.timeoutMs), [800], 'the first (and only) request keeps the caller\'s 800 ms');
  assert.deepEqual(sleeps, [500], 'the sleep is what is left of the budget after the poll, not the 5 s interval');
  assert.equal(clock(), 800);
  assert.equal(result.woke_on, 'timeout');
});

test('a SUBSEQUENT sub-second remainder is spent exactly too (poll interval truncated to fit)', async () => {
  // cost 0 + pollMs 600 + an 800 ms budget: the second request is admitted with the 200 ms that is
  // left, and the sleep is truncated to that same 200 ms -- never the 600 ms interval, never 1000.
  const { polls, sleeps, clock, result } = await runLandingWait({ cost: 0, pollMs: 600 }, { jobId: 'j1', timeout_ms: 800 });

  assert.deepEqual(polls.map((poll) => poll.at), [0, 600], 'two requests: the immediate one and the one after the 600 ms poll interval');
  assert.deepEqual(polls.map((poll) => poll.timeoutMs), [800, 200], 'the second request gets the exact remainder, not 1000');
  assert.deepEqual(sleeps, [600, 200], 'the last sleep is the 200 ms that is left, not the 600 ms interval');
  assert.equal(clock(), 800);
  assert.equal(result.woke_on, 'timeout');
});

test('a POSITIVE budget already spent before the first loop head starts no poll at all', async () => {
  // The lead's probe: `now` answers 0 when the deadline is created and 100 afterwards, with a
  // 1 ms budget. Only a NORMALIZED ZERO may take the one-observation exception -- a positive
  // budget that has run out must not be handed an unbudgeted 1000 ms request.
  let reads = 0;
  const { polls, sleeps, result } = await runLandingWait({ cost: 0, now: () => (reads++ === 0 ? 0 : 100) }, { jobId: 'j1', timeout_ms: 1 });

  assert.equal(polls.length, 0, 'the deadline was already past at the loop head, so no request is admitted');
  assert.deepEqual(sleeps, []);
  assert.deepEqual(result, { job: null, woke_on: 'timeout' });
});

test('a sleeper that wakes after the deadline buys no extra poll', async () => {
  // The Node timer can fire late. The loop re-checks the clock at the head, so a late wake
  // ends the wait instead of starting a request the caller never had budget for.
  const { polls, clock, result } = await runLandingWait({ cost: 1000, pollMs: 5000, wakeLate: 100000 }, { jobId: 'j1', timeout_ms: 20000 });

  assert.equal(polls.length, 1, 'exactly one poll: the initial observation');
  assert.equal(clock(), 101000, 'the late wake moved the clock past the 20000 ms deadline');
  assert.equal(result.woke_on, 'timeout');
});

test('a status reply with no matching job keeps the null/last-observation timeout shape', async () => {
  const { polls, result } = await runLandingWait({ cost: 5000, jobs: () => [] }, { jobId: 'j-missing', timeout_ms: 5000 });

  assert.equal(polls.length, 1);
  assert.deepEqual(result, { job: null, woke_on: 'timeout' });
});

test('a terminal state on the first poll returns immediately (no sleep, no second request)', async () => {
  const { polls, sleeps, result } = await runLandingWait({ cost: 1000, state: () => 'landed' }, { jobId: 'j1', timeout_ms: 20000 });

  assert.equal(polls.length, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(result.woke_on, 'terminal');
  assert.deepEqual(result.job, { id: 'j1', state: 'landed' });
});

test('a terminal reply from a poll that started before the deadline still wins over timeout', async () => {
  // The poll is admitted with 1000 ms left and the status call itself costs 5000: the deadline has
  // passed when the reply lands, and the terminal result keeps its existing priority.
  const { polls, clock, result } = await runLandingWait({ cost: 5000, state: () => 'landed' }, { jobId: 'j1', timeout_ms: 1000 });

  assert.equal(polls.length, 1);
  assert.equal(clock(), 5000, 'the poll overshot the deadline -- it was already in flight');
  assert.equal(result.woke_on, 'terminal');
});

test('a zero budget is exactly ONE immediate observation on the existing 1000 ms allowance', async () => {
  const running = await runLandingWait({ cost: 2000 }, { jobId: 'j1', timeout_ms: 0 });
  assert.equal(running.polls.length, 1, 'a zero budget never becomes a long wait');
  assert.equal(running.polls[0].at, 0, 'and the observation is immediate');
  assert.equal(running.polls[0].timeoutMs, 1000, 'the existing 1000 ms request allowance is the zero-budget exception');
  assert.deepEqual(running.sleeps, [], 'nothing is slept: there is no budget to wait on');
  assert.equal(running.result.woke_on, 'timeout');

  const terminal = await runLandingWait({ cost: 2000, state: () => 'landed' }, { jobId: 'j1', timeout_ms: 0 });
  assert.equal(terminal.polls.length, 1);
  assert.equal(terminal.result.woke_on, 'terminal', 'the single observation still reports a job that already finished');
});

test('the omitted budget is 540000 and the clamp caps a larger one at the same value', async () => {
  const omitted = await runLandingWait({}, { jobId: 'j1' });
  const explicitMax = await runLandingWait({}, { jobId: 'j1', timeout_ms: 540000 });
  const clamped = await runLandingWait({}, { jobId: 'j1', timeout_ms: 900000 });

  assert.equal(omitted.polls[0].timeoutMs, 30000, 'each request is still capped at 30000');
  assert.deepEqual(omitted.polls.map((poll) => poll.at), explicitMax.polls.map((poll) => poll.at), 'the omitted budget IS the 540000 maximum');
  assert.deepEqual(omitted.polls.map((poll) => poll.at), clamped.polls.map((poll) => poll.at), 'a larger budget is clamped to the maximum');
  assert.equal(omitted.polls.length, 78, '540000 ms of 2000 ms polls + 5000 ms sleeps');
  assert.equal(omitted.clock(), 541000, 'the loop stops at the first expiry check after the last admitted poll');
  assert.equal(omitted.result.woke_on, 'timeout');
});

// ─────────────────────────────────────────────────────────────────────────────
// The resumer never arms an attempt it cannot afford. The cooldown that follows a failed
// attempt is checked against the TRUE remaining budget before the re-issue is built, so a
// budget that has run out ends as the typed refusal instead of a fresh 1000 ms attempt.
// ─────────────────────────────────────────────────────────────────────────────

function resumableHarness({ totalMs, cooldownMs = 1000, wakeLate = null }) {
  let clock = 0;
  const attempts = [];
  const sleeps = [];
  // The caller's OWN request carries the budget being modelled (the proxy re-issues the same
  // message with only the budget argument replaced), so a 4000 ms case really is a 4000 ms caller.
  const message = { ...WAIT_REQUEST, params: { ...WAIT_REQUEST.params, arguments: { jobId: 'j1', timeout_ms: totalMs } } };
  return {
    attempts,
    sleeps,
    clock: () => clock,
    run: () => runResumableWait({
      message,
      toolName: 'memda_landing_wait',
      budgetArg: 'timeout_ms',
      totalMs,
      send: async (message) => {
        attempts.push({ at: clock, timeout_ms: message.params.arguments.timeout_ms });
        throw connectionFailure('connect ECONNREFUSED');
      },
      sleep: async (ms) => { sleeps.push(ms); clock += wakeLate == null ? ms : wakeLate; },
      now: () => clock,
      cooldownMs,
      isResumable: () => true,
    }),
  };
}

test('a 4000 ms budget that stays refused ends after 4 attempts / 3 re-issues', async () => {
  const harness = resumableHarness({ totalMs: 4000 });
  await assert.rejects(harness.run(), (err) => {
    assert.equal(err.code, 'MEMDA_MCP_DAEMON_RECOVERING', 'the caller still gets the typed refusal');
    assert.equal(err.resumed, 3, 'resumed counts the attempts actually re-issued');
    assert.equal(err.retryAfterMs, 1000, 'the refusal keeps the cooldown it was built from');
    return true;
  });

  assert.deepEqual(harness.attempts.map((attempt) => attempt.at), [0, 1000, 2000, 3000],
    'no 5th attempt is armed on the expired boundary (it used to start at 4000 on a 4000 ms budget)');
  assert.deepEqual(harness.attempts.map((attempt) => attempt.timeout_ms), [4000, 3000, 2000, 1000],
    'the first attempt is the caller\'s own 4000 ms request; each re-issue carries the true remainder');
  assert.deepEqual(harness.sleeps, [1000, 1000, 1000, 1000]);
  assert.equal(harness.clock(), 4000, 'the last cooldown IS the expiry check: the loop ends at the deadline, not past it');
});

test('a cooldown that wakes late is re-checked -- nothing is armed past the deadline', async () => {
  const harness = resumableHarness({ totalMs: 4000, wakeLate: 9000 });
  await assert.rejects(harness.run(), (err) => {
    assert.equal(err.code, 'MEMDA_MCP_DAEMON_RECOVERING');
    assert.equal(err.resumed, 0, 'no attempt was re-issued, so none is counted');
    return true;
  });

  assert.equal(harness.attempts.length, 1, 'the late wake is past the budget, so no re-issue is armed');
  assert.equal(harness.clock(), 9000);
});

test('zero, sub-floor and exactly-at-the-floor budgets refuse without the 1000 ms inflation', async () => {
  for (const [totalMs, expectedSleeps] of [[0, []], [500, []], [1000, [1000]], [1500, [1000]]]) {
    const harness = resumableHarness({ totalMs });
    await assert.rejects(harness.run(), (err) => {
      assert.equal(err.code, 'MEMDA_MCP_DAEMON_RECOVERING', `totalMs=${totalMs}`);
      assert.equal(err.resumed, 0, `totalMs=${totalMs}: nothing was re-issued`);
      return true;
    });
    assert.equal(harness.attempts.length, 1, `totalMs=${totalMs}: exactly the caller's own attempt`);
    assert.deepEqual(harness.sleeps, expectedSleeps, `totalMs=${totalMs}`);
    assert.ok(harness.clock() <= Math.max(totalMs, 1000), `totalMs=${totalMs}: the loop never sleeps past the budget`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ONE normalization policy, consumed by the daemon handlers, the proxy's re-issue spec and the
// proxy's transport deadline. The table is the contract: declared integer field, per-tool default,
// per-tool clamp, and `null` for every tool that is not a resumable wait.
// ─────────────────────────────────────────────────────────────────────────────

test('the shared wait-budget table covers missing/zero/negative/max/non-integer/string per tool', () => {
  const table = [
    ['memda_landing_wait', undefined, 540000],
    ['memda_landing_wait', {}, 540000],
    ['memda_landing_wait', { timeout_ms: 0 }, 0],
    ['memda_landing_wait', { timeout_ms: -1 }, 0],
    ['memda_landing_wait', { timeout_ms: 45000 }, 45000],
    ['memda_landing_wait', { timeout_ms: 540000 }, 540000],
    ['memda_landing_wait', { timeout_ms: 540001 }, 540000],
    ['memda_landing_wait', { timeout_ms: 1.5 }, 540000],
    ['memda_landing_wait', { timeout_ms: Infinity }, 540000],
    ['memda_landing_wait', { timeout_ms: '45000' }, 540000],
    ['memda_landing_wait', { timeout_ms: null }, 540000],
    ['memda_landing_wait', { wait_ms: 45000 }, 540000],
    ['memda_worker_wait', undefined, 240000],
    ['memda_worker_wait', {}, 240000],
    ['memda_worker_wait', { wait_ms: 0 }, 1000],
    ['memda_worker_wait', { wait_ms: -5000 }, 1000],
    ['memda_worker_wait', { wait_ms: 500 }, 1000],
    ['memda_worker_wait', { wait_ms: 3000 }, 3000],
    ['memda_worker_wait', { wait_ms: 540000 }, 540000],
    ['memda_worker_wait', { wait_ms: 900000 }, 540000],
    ['memda_worker_wait', { wait_ms: '3000' }, 240000],
    ['memda_worker_wait', { timeout_ms: 3000 }, 240000],
    ['ask_memda', {}, null],
    ['memda_context_hint', { timeout_ms: 3000 }, null],
    // A tool name that is an Object.prototype member must never resolve through the prototype: an
    // inherited `constructor` would otherwise be returned as if it were a budget (typeof function).
    ['constructor', {}, null],
    ['constructor', { timeout_ms: 3000 }, null],
    ['toString', { wait_ms: 3000 }, null],
    ['__proto__', {}, null],
    ['hasOwnProperty', {}, null],
  ];
  for (const [toolName, args, expected] of table) {
    assert.equal(normalizeWaitToolBudget(toolName, args), expected, `${toolName} ${JSON.stringify(args)}`);
  }
});

test('the stdio proxy takes a known wait\'s transport deadline and re-issue budget from that same policy', () => {
  const saved = {
    CTM_PROCESS_ROLE: process.env.CTM_PROCESS_ROLE,
    MEMDA_PROCESS_ROLE: process.env.MEMDA_PROCESS_ROLE,
    MEMDA_MCP_PROXY_TIMEOUT_MS: process.env.MEMDA_MCP_PROXY_TIMEOUT_MS,
  };
  const call = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  try {
    delete process.env.MEMDA_MCP_PROXY_TIMEOUT_MS;
    // Requiring the executable is inert (its body only runs as the entry point); the two seam
    // functions are the proxy's own builders, so their real runtime behavior is pinned here.
    const { proxyTimeoutForMessage, resumableWaitFor } = require('../bin/memda-mcp-stdio');

    // Transport deadline = the normalized budget + the existing 5000 ms grace.
    assert.equal(proxyTimeoutForMessage(call('memda_landing_wait', { jobId: 'j', timeout_ms: 45000 })), 50000);
    assert.equal(proxyTimeoutForMessage(call('memda_landing_wait', { jobId: 'j' })), 545000);
    assert.equal(proxyTimeoutForMessage(call('memda_landing_wait', { jobId: 'j', timeout_ms: 540000 })), 545000);
    assert.equal(proxyTimeoutForMessage(call('memda_landing_wait', { jobId: 'j', timeout_ms: 0 })), 5000, 'a zero landing budget still gets one observation inside the 5000 ms grace');
    assert.equal(proxyTimeoutForMessage(call('memda_landing_wait', { jobId: 'j', timeout_ms: '45000' })), 545000, 'a string is not the declared integer field: the daemon default applies');
    assert.equal(proxyTimeoutForMessage(call('memda_landing_wait', { jobId: 'j', timeoutMs: 45000 })), 545000, 'a generic alias never defines a different proxy-only wait budget');
    assert.equal(proxyTimeoutForMessage(call('memda_worker_wait', {})), 245000);
    assert.equal(proxyTimeoutForMessage(call('memda_worker_wait', { wait_ms: 540000 })), 545000);
    assert.equal(proxyTimeoutForMessage(call('memda_worker_wait', { wait_ms: 3000 })), 8000);
    assert.equal(proxyTimeoutForMessage(call('memda_worker_wait', { wait_ms: 0 })), 6000, 'the worker floor of 1000 plus the grace');
    // Every other tool keeps today's alias/table behavior.
    assert.equal(proxyTimeoutForMessage(call('ask_memda', { timeout_ms: 240000 })), 245000);
    assert.equal(proxyTimeoutForMessage(call('memda_context_hint', {})), 60000);
    assert.equal(proxyTimeoutForMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), 5000);
    assert.equal(proxyTimeoutForMessage([call('ask_memda', {}), call('memda_context_hint', {})]), 240000, 'a batch is still served under its widest item');

    // The re-issue spec uses the same normalization, so a zero landing budget means one attempt.
    assert.deepEqual(resumableWaitFor(call('memda_landing_wait', { jobId: 'j', timeout_ms: 45000 })),
      { toolName: 'memda_landing_wait', budgetArg: 'timeout_ms', totalMs: 45000 });
    assert.deepEqual(resumableWaitFor(call('memda_landing_wait', { jobId: 'j' })),
      { toolName: 'memda_landing_wait', budgetArg: 'timeout_ms', totalMs: 540000 });
    assert.deepEqual(resumableWaitFor(call('memda_landing_wait', { jobId: 'j', timeout_ms: 0 })),
      { toolName: 'memda_landing_wait', budgetArg: 'timeout_ms', totalMs: 0 }, 'zero stays zero: no retry after the first failure');
    assert.deepEqual(resumableWaitFor(call('memda_landing_wait', { jobId: 'j', timeout_ms: '45000' })),
      { toolName: 'memda_landing_wait', budgetArg: 'timeout_ms', totalMs: 540000 });
    assert.deepEqual(resumableWaitFor(call('memda_worker_wait', {})),
      { toolName: 'memda_worker_wait', budgetArg: 'wait_ms', totalMs: 240000 });
    assert.deepEqual(resumableWaitFor(call('memda_worker_wait', { wait_ms: 0 })),
      { toolName: 'memda_worker_wait', budgetArg: 'wait_ms', totalMs: 1000 });
    assert.equal(resumableWaitFor(call('ask_memda', {})), null);
    assert.equal(resumableWaitFor([call('memda_landing_wait', { jobId: 'j' })]), null, 'a batch keeps one attempt');
    // The proxy reads the same map: an inherited/prototype name is not a wait tool and must not
    // come back as a spec carrying an Object.prototype member as its budget argument.
    for (const prototypeName of ['constructor', 'toString', '__proto__']) {
      assert.equal(resumableWaitFor(call(prototypeName, {})), null, `${prototypeName} is not a resumable wait`);
      assert.ok(Number.isInteger(proxyTimeoutForMessage(call(prototypeName, {}))), `${prototypeName} never yields a non-numeric transport deadline`);
    }

    // An explicit operator override still wins over every policy above.
    process.env.MEMDA_MCP_PROXY_TIMEOUT_MS = '12345';
    assert.equal(proxyTimeoutForMessage(call('memda_landing_wait', { jobId: 'j', timeout_ms: 45000 })), 12345);
    assert.equal(proxyTimeoutForMessage(call('ask_memda', {})), 12345);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

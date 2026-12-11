'use strict';

// Resume is a first-class prompt submission -- resumeWorker mints its own clientMessageId (the CTM
// route 400s without one) and returns the server's {ok, code?, message?} body verbatim,
// never reshaping it or throwing away a structured 4xx/409 result. Pure unit test: stubs
// global.fetch, no network, no ports.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const ctmContextClient = require('../memory/ctm-context-client');

const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

let originalFetch;
let savedEnv;
let requests;
let responsePlan;

function fakeResponse(status, body) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    async text() {
      return text;
    },
  };
}

beforeEach(() => {
  originalFetch = global.fetch;
  savedEnv = {
    CTM_API_BASE_URL: process.env.CTM_API_BASE_URL,
    CTM_TOKEN: process.env.CTM_TOKEN,
  };
  process.env.CTM_API_BASE_URL = 'http://ctm-context-client-delegate.test';
  delete process.env.CTM_TOKEN;
  requests = [];
  responsePlan = { status: 202, body: { ok: true, status: 'accepted' } };
  global.fetch = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method: init && init.method, body });
    const plan = typeof responsePlan === 'function' ? responsePlan({ url, body }) : responsePlan;
    return fakeResponse(plan.status, plan.body);
  };
  ctmContextClient.resetApiState();
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('resumeWorker: body carries a clientMessageId matching the kernel regex', async () => {
  await ctmContextClient.resumeWorker('worker-1', 'please also fix the lint');
  assert.equal(requests.length, 1);
  const { url, method, body } = requests[0];
  assert.equal(String(url), 'http://ctm-context-client-delegate.test/api/sessions/worker-1/worker-resume');
  assert.equal(method, 'POST');
  assert.equal(body.text, 'please also fix the lint');
  assert.match(body.clientMessageId, CLIENT_MESSAGE_ID_PATTERN);
  assert.match(body.clientMessageId, /^mcp-/);
});

test('resumeWorker: two calls mint different clientMessageIds', async () => {
  await ctmContextClient.resumeWorker('worker-1', 'first');
  await ctmContextClient.resumeWorker('worker-1', 'second');
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.match(first.body.clientMessageId, CLIENT_MESSAGE_ID_PATTERN);
  assert.match(second.body.clientMessageId, CLIENT_MESSAGE_ID_PATTERN);
  assert.notEqual(first.body.clientMessageId, second.body.clientMessageId);
});

test('resumeWorker: forwards a caller-stable clientMessageId for retry', async () => {
  await ctmContextClient.resumeWorker('worker-1', 'fix', { clientMessageId: 'stable-retry-id' });
  assert.equal(requests[0].body.clientMessageId, 'stable-retry-id');
});

test('delegate and resume startup requests default to 30000 ms and caller overrides are honored', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });

  await ctmContextClient.delegateWorker({ brief_path: '/repo/brief.md', cwd: '/repo' });
  await ctmContextClient.resumeWorker('worker-1', 'fix');
  await ctmContextClient.resumeWorker('worker-1', 'fix again', { timeoutMs: 7000, clientMessageId: 'stable-2' });
  assert.deepEqual(delays, [30000, 30000, 7000]);
});

test('resumeWorker: returns a 202 accepted body verbatim', async () => {
  responsePlan = { status: 202, body: { accepted: true, status: 'starting', generation: 2, ctm_session_id: 'worker-1' } };
  const result = await ctmContextClient.resumeWorker('worker-1', 'go');
  assert.deepEqual(result, { accepted: true, status: 'starting', generation: 2, ctm_session_id: 'worker-1' });
});

test('resumeWorker: relays a 409 blocker body verbatim instead of throwing', async () => {
  responsePlan = {
    status: 409,
    body: { accepted: false, status: 'blocked', code: 'worker_busy', message: 'a worker process is already running', retryable: true },
  };
  const result = await ctmContextClient.resumeWorker('worker-1', 'retry');
  assert.deepEqual(result, { accepted: false, status: 'blocked', code: 'worker_busy', message: 'a worker process is already running', retryable: true });
});

test('resumeWorker: relays a 400 blocked body verbatim (client_message_id_required is unreachable, but any 400 blocker is relayed)', async () => {
  responsePlan = {
    status: 400,
    body: { ok: false, status: 'blocked', code: 'message_required', message: 'A message is required.' },
  };
  const result = await ctmContextClient.resumeWorker('worker-1', '');
  assert.deepEqual(result, { ok: false, status: 'blocked', code: 'message_required', message: 'A message is required.' });
});

// The user's explicit extra leases ride
// the POST body as extra_leases, and the task-ceiling 409 relays its refusal evidence
// (next_step/lease/task_requests/base_requests) verbatim so the lead can show the user.
test('resumeWorker: options.extraLeases rides the body as extra_leases; absent stays absent', async () => {
  await ctmContextClient.resumeWorker('worker-1', 'continue', { extraLeases: 2, clientMessageId: 'wp3-extra-2' });
  assert.equal(requests[0].body.extra_leases, 2, 'extraLeases 2 lands in the POST body');
  await ctmContextClient.resumeWorker('worker-2', 'continue', { clientMessageId: 'wp3-no-extra' });
  assert.equal('extra_leases' in requests[1].body, false, 'a resume without extraLeases omits the field entirely');
});

// Lead-aware wait: resume forwards the injected caller identity to CTM as
// parent_agent_session_id in the POST body, and memda_worker_wait's whole-set
// client splits a long wait into consecutive calls of at most 240000 ms each (F).
test('resumeWorker forwards parent_agent_session_id in the POST body; absent stays absent', async () => {
  await ctmContextClient.resumeWorker('worker-1', 'continue', { clientMessageId: 'wp5-parent-1', parentAgentSessionId: 'lead-thread-1' });
  assert.equal(requests[0].body.parent_agent_session_id, 'lead-thread-1', 'the lead identity rides the resume body');
  await ctmContextClient.resumeWorker('worker-2', 'continue', { clientMessageId: 'wp5-parent-2' });
  assert.equal('parent_agent_session_id' in requests[1].body, false, 'a resume without a caller identity omits the field');
});

// The resume's
// `owned_paths` -- the worker's complete new scope -- rides the POST body as owned_paths ONLY when
// the caller passed an array. Absent, null, or a non-array stays absent, so CTM keeps the stored
// scope (its own `Array.isArray(body.owned_paths)` gate reads the field, never a sentinel).
test('resumeWorker forwards options.ownedPaths as owned_paths; anything but an array stays absent', async () => {
  await ctmContextClient.resumeWorker('worker-1', 'you may also edit b.js', { clientMessageId: 'wp1-own-1', ownedPaths: ['a.js', 'b.js'] });
  assert.deepEqual(requests[0].body.owned_paths, ['a.js', 'b.js'], 'the replacement list lands in the POST body');
  assert.equal(requests[0].body.text, 'you may also edit b.js', 'the message is unchanged: the list is a separate channel');
  const cases = [
    ['no option', {}, false],
    ['an explicit empty list', { ownedPaths: [] }, true], // [] is still a list: CTM's own emptiness rule refuses it
    ['undefined', { ownedPaths: undefined }, false],
    ['null', { ownedPaths: null }, false],
    ['a string', { ownedPaths: 'a.js' }, false],
    ['an object', { ownedPaths: { 0: 'a.js' } }, false],
  ];
  for (const [label, options, expectedPresent] of cases) {
    await ctmContextClient.resumeWorker('worker-1', 'continue', { clientMessageId: `wp1-own-${label.replace(/\W+/g, '-')}`, ...options });
    const body = requests[requests.length - 1].body;
    assert.equal('owned_paths' in body, expectedPresent, `${label} -> ${expectedPresent ? 'present' : 'absent'}`);
    if (expectedPresent) assert.deepEqual(body.owned_paths, []);
  }
});

test('the memda_resume_worker tool schema declares owned_paths as a bounded cwd-relative string list', () => {
  const { MCP_TOOLS } = require('../mcp-contract');
  const tool = MCP_TOOLS.find((entry) => entry.name === 'memda_resume_worker');
  assert.ok(tool, 'memda_resume_worker is in the contract');
  const schema = tool.inputSchema.properties.owned_paths;
  assert.ok(schema, 'owned_paths is an accepted argument');
  assert.equal(schema.type, 'array');
  assert.deepEqual(schema.items, { type: 'string', minLength: 1, maxLength: 512 });
  assert.equal(schema.maxItems, 64);
  assert.match(schema.description, /complete list/i);
  assert.match(schema.description, /replaces/i);
  assert.match(schema.description, /message/, 'the description says a file named only in `message` is not writable');
  assert.equal(tool.inputSchema.required.includes('owned_paths'), false, 'a resume that omits it keeps the stored scope');
});

test('waitForWorkers calls the whole-set route and splits a 540000 ms wait into calls of at most 240000 ms', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  responsePlan = ({ url }) => {
    const waitMs = Number(new URL(String(url)).searchParams.get('wait_ms') || 0);
    return { status: 200, body: { woke_on: 'timeout', waited_ms: waitMs, worker: null, workers: [] } };
  };
  const result = await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 540000 });
  const waits = requests.map((r) => Number(new URL(String(r.url)).searchParams.get('wait_ms')));
  assert.equal(requests.length, 3, 'a 540000 ms wait is served as three consecutive calls');
  assert.deepEqual(waits, [240000, 240000, 60000], 'each call is at most 240000 ms, the last carries the remainder');
  for (const { url } of requests) assert.match(String(url), /\/api\/sessions\/workers\/wait\?include_report=1&lead_agent_session_id=lead-1/, 'the whole-set route is used, with include_report=1 first in the query');
  for (const { url } of requests) assert.equal(new URL(String(url)).searchParams.get('include_report'), '1', 'every split call reads the report so a delivered report_ready row is consumed');
  assert.deepEqual(delays, [250000, 250000, 70000], 'the HTTP timeout stays wait_ms + 10 s per call');
  assert.equal(result.woke_on, 'timeout');
  assert.equal(result.waited_ms, 540000, 'waited_ms is summed across the calls');
});

test('waitForWorkers returns at once on a non-timeout wake and relays the 400 wait_scope_unresolved body', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  responsePlan = { status: 200, body: { woke_on: 'terminal', waited_ms: 1234, worker: { ctm_session_id: 'w-2', status: 'failed' }, workers: [{ ctm_session_id: 'w-2', status: 'failed' }] } };
  const result = await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 540000 });
  assert.equal(requests.length, 1, 'a non-timeout wake on the first call returns at once');
  assert.equal(result.woke_on, 'terminal');
  assert.equal(result.worker.ctm_session_id, 'w-2');
  assert.deepEqual(delays, [250000]);

  responsePlan = { status: 400, body: { error: 'wait_scope_unresolved' } };
  const refused = await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'unresolvable', waitMs: 60000 });
  assert.deepEqual(refused, { error: 'wait_scope_unresolved' }, 'the 400 body is returned as a result, not thrown');
});

test('worker-admission-no-cap: a route wait of 300000 ms is two CTM calls carrying route=, and the first route_clear answer ends the split', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  global.setTimeout = () => 0;
  global.clearTimeout = () => {};
  t.after(() => { global.setTimeout = originalSetTimeout; global.clearTimeout = originalClearTimeout; });
  let call = 0;
  responsePlan = () => {
    call += 1;
    return { status: 200, body: call === 1 ? { woke_on: 'timeout', waited_ms: 240000 } : { woke_on: 'route_clear', waited_ms: 5000, route: 'A', admission: null } };
  };
  const result = await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 300000, route: 'A/b' });
  assert.equal(requests.length, 2);
  const waits = requests.map((r) => Number(new URL(String(r.url)).searchParams.get('wait_ms')));
  assert.deepEqual(waits, [240000, 60000]);
  for (const { url } of requests) assert.equal(new URL(String(url)).searchParams.get('route'), 'A/b', 'route rides every call, URL-encoded');
  for (const { url } of requests) assert.equal(new URL(String(url)).searchParams.get('include_report'), '1', 'include_report=1 rides the route= form as well');
  assert.equal(result.woke_on, 'route_clear');
  assert.equal(result.waited_ms, 245000);

  requests.length = 0;
  responsePlan = { status: 200, body: { woke_on: 'route_clear', waited_ms: 1 } };
  await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 300000, route: 'A' });
  assert.equal(requests.length, 1, 'a route_clear on the first call returns at once');
  requests.length = 0;
  await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 60000 });
  assert.equal(new URL(String(requests[0].url)).searchParams.has('route'), false, 'no route means no route param');
  assert.equal(new URL(String(requests[0].url)).searchParams.get('include_report'), '1', 'a whole-set call with neither route nor watch still reads the report');
});

test('workerStatus splits a long single-worker wait the same way', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  responsePlan = ({ url }) => {
    const waitMs = Number(new URL(String(url)).searchParams.get('wait_ms') || 0);
    return { status: 200, body: { woke_on: 'timeout', waited_ms: waitMs } };
  };
  const result = await ctmContextClient.workerStatus('worker-1', { waitMs: 540000 });
  const waits = requests.map((r) => Number(new URL(String(r.url)).searchParams.get('wait_ms')));
  assert.equal(requests.length, 3);
  assert.deepEqual(waits, [240000, 240000, 60000]);
  assert.deepEqual(delays, [250000, 250000, 70000]);
  assert.equal(result.waited_ms, 540000);
});

// _splitCtmWait returns the
// last CTM body object, so lead_next_step from the FINAL call passes through untouched -- the
// intermediate call's value is discarded and waited_ms is summed. No test pinned this before.
test('a split waitForWorkers keeps the last call\'s lead_next_step and sums waited_ms', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  global.setTimeout = () => 0;
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  let call = 0;
  responsePlan = () => {
    call += 1;
    return call === 1
      ? { status: 200, body: { woke_on: 'timeout', waited_ms: 240000, lead_next_step: 'A', worker: null, workers: [] } }
      : { status: 200, body: { woke_on: 'timeout', waited_ms: 60000, lead_next_step: 'B', worker: null, workers: [] } };
  };
  const result = await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 300000 });
  assert.equal(requests.length, 2, 'a 300000 ms wait is served as two consecutive calls');
  assert.equal(result.lead_next_step, 'B', 'the final call\'s lead_next_step wins; the first call\'s is discarded');
  assert.equal(result.waited_ms, 300000, 'waited_ms is summed across the calls');
});

test('a split wait that ends on a non-timeout wake relays that wake\'s lead_next_step (waitForWorkers and workerStatus)', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  global.setTimeout = () => 0;
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  let call = 0;
  responsePlan = () => {
    call += 1;
    return call === 1
      ? { status: 200, body: { woke_on: 'timeout', waited_ms: 240000, lead_next_step: 'A', workers: [] } }
      : { status: 200, body: { woke_on: 'advisory', waited_ms: 5, lead_next_step: 'C', workers: [] } };
  };
  const whole = await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 300000 });
  assert.equal(requests.length, 2, 'the first call times out, the second wakes');
  assert.equal(whole.woke_on, 'advisory', 'the second call\'s wake is the result');
  assert.equal(whole.lead_next_step, 'C');

  requests.length = 0;
  call = 0;
  responsePlan = () => {
    call += 1;
    return call === 1
      ? { status: 200, body: { woke_on: 'timeout', waited_ms: 240000, lead_next_step: 'A' } }
      : { status: 200, body: { woke_on: 'advisory', waited_ms: 5, lead_next_step: 'C' } };
  };
  const single = await ctmContextClient.workerStatus('worker-1', { waitMs: 300000 });
  assert.equal(requests.length, 2, 'workerStatus splits the same way');
  assert.equal(single.woke_on, 'advisory');
  assert.equal(single.lead_next_step, 'C');
});

test('resumeWorker: relays a 409 task_lease_ceiling body with its refusal evidence verbatim', async () => {
  responsePlan = {
    status: 409,
    body: {
      accepted: false, status: 'blocked', code: 'task_lease_ceiling', http_status: 409,
      message: 'This task used every lease it is allowed (8 of 8).',
      next_step: 'This helper has used every request it may use without an explicit grant. Tell the user what the helper is working on and ask whether to continue; only on their yes, resume with extra_leases.',
      lease: { current: 8, ceiling: 8 }, task_requests: 12, base_requests: 3, spend_usd: 0.05,
    },
  };
  const result = await ctmContextClient.resumeWorker('worker-1', 'continue');
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'task_lease_ceiling');
  assert.equal(result.next_step, 'This helper has used every request it may use without an explicit grant. Tell the user what the helper is working on and ask whether to continue; only on their yes, resume with extra_leases.');
  assert.deepEqual(result.lease, { current: 8, ceiling: 8 });
  assert.equal(result.task_requests, 12);
  assert.equal(result.base_requests, 3);
  assert.equal(result.spend_usd, 0.05, 'the relay surfaces the task total spent verbatim');
});

test('resumeWorker: a transport failure with no parsed body still throws', async () => {
  global.fetch = async () => {
    throw new Error('authorization secret must not appear');
  };
  await assert.rejects(
    () => ctmContextClient.resumeWorker('worker-1', 'go', { clientMessageId: 'retry-me-123' }),
    (error) => {
      assert.match(error.message, /client_message_id=retry-me-123/);
      assert.doesNotMatch(error.message, /authorization secret/);
      return true;
    },
  );
});

test('workerStatus: defaults to 30000 ms for progress capture and respects an explicit override', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });

  await ctmContextClient.workerStatus('worker-1');
  await ctmContextClient.workerStatus('worker-2', { timeoutMs: 8500 });
  assert.deepEqual(delays, [30000, 8500]);
  assert.match(String(requests[0].url), /include_report=1/);
});

test('workerStatus: waitMs appends wait_ms and extends the HTTP timeout to waitMs + 10 s', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  await ctmContextClient.workerStatus('worker-1', { waitMs: 240000 });
  assert.deepEqual(delays, [250000]);
  assert.match(String(requests.at(-1).url), /worker-status\?include_report=1&wait_ms=240000$/);
});

test('workerStatus: poll_after_ms and execution_profile pass through from the CTM body untouched', async () => {
  responsePlan = { status: 200, body: { status: 'working', generation: 1, poll_after_ms: 15000, execution_profile: { route: 'r' } } };
  const result = await ctmContextClient.workerStatus('worker-1');
  assert.equal(result.poll_after_ms, 15000);
  assert.deepEqual(result.execution_profile, { route: 'r' });
});

// delegateAdmission caches for 5 s, failures included,
// and concurrent callers share one in-flight request.
const admissionRequests = () => requests.filter((r) => /delegate\/admission/.test(String(r.url)));

test('delegateAdmission: ten calls inside 5 s make one CTM request; a call after 5 s makes a second', async () => {
  responsePlan = { status: 200, body: { 'route-a': { throttled_until: null } } };
  const t0 = 1_000_000;
  const results = [];
  for (let i = 0; i < 10; i += 1) results.push(await ctmContextClient.delegateAdmission({ now: () => t0 + i * 400 }));
  assert.equal(admissionRequests().length, 1);
  assert.ok(results.every((r) => r === results[0]));
  await ctmContextClient.delegateAdmission({ now: () => t0 + 5001 });
  assert.equal(admissionRequests().length, 2);
});

test('delegateAdmission: a failure is cached and rethrown inside the window without a new request', async () => {
  let calls = 0;
  global.fetch = async () => { calls += 1; throw new Error('network unreachable'); };
  const t0 = 2_000_000;
  await assert.rejects(() => ctmContextClient.delegateAdmission({ now: () => t0 }), /network unreachable/);
  await assert.rejects(() => ctmContextClient.delegateAdmission({ now: () => t0 + 1000 }), /network unreachable/);
  assert.equal(calls, 1);
});

test('delegateAdmission: concurrent callers share one in-flight request', async () => {
  responsePlan = { status: 200, body: {} };
  const t0 = 3_000_000;
  await Promise.all(Array.from({ length: 5 }, () => ctmContextClient.delegateAdmission({ now: () => t0 })));
  assert.equal(admissionRequests().length, 1);
});

// The conversation change-feed calls.
test('conversation feed: getConversationChanges / getConversationItems / ackConversationChanges hit the three routes', async () => {
  responsePlan = { status: 200, body: { ok: true, events: [] } };
  const changes = await ctmContextClient.getConversationChanges({ afterEventId: 7, afterDeleteId: 3, limit: 50, byteLimit: 65536 });
  assert.equal(changes.ok, true);
  const changesUrl = new URL(String(requests[0].url));
  assert.equal(changesUrl.pathname, '/api/ctm/conversation/changes');
  assert.deepEqual(Object.fromEntries(changesUrl.searchParams), {
    after_event_id: '7', after_delete_id: '3', limit: '50', byte_limit: '65536',
  });

  await ctmContextClient.getConversationItems({ afterKey: 'k-9', limit: 10 });
  const itemsUrl = new URL(String(requests[1].url));
  assert.equal(itemsUrl.pathname, '/api/ctm/conversation/items');
  assert.deepEqual(Object.fromEntries(itemsUrl.searchParams), { after_key: 'k-9', limit: '10' });

  await ctmContextClient.ackConversationChanges({ eventId: 12, deleteId: 4 });
  assert.equal(requests[2].method, 'POST');
  assert.equal(new URL(String(requests[2].url)).pathname, '/api/ctm/conversation/changes/ack');
  assert.deepEqual(requests[2].body, { event_id: 12, delete_id: 4 });
});

test('conversation feed: a 503 { deferred: true } is distinguishable from an unreachable CTM and starts no cooldown', async () => {
  responsePlan = { status: 503, body: { ok: false, deferred: true } };
  const deferred = await ctmContextClient.getConversationChanges();
  assert.equal(deferred.ok, false);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.retry, true);

  responsePlan = { status: 200, body: { ok: true, events: [] } };
  assert.equal((await ctmContextClient.getConversationChanges()).ok, true, 'no cooldown after a deferral');

  global.fetch = async () => { throw new Error('connect ECONNREFUSED'); };
  const unreachable = await ctmContextClient.getConversationItems();
  assert.equal(unreachable.ok, false);
  assert.notEqual(unreachable.deferred, true);
  assert.equal(unreachable.api_transport.reason, 'api_request_failed');
});

test('delegateWorker: a 400 brief_references_missing_paths keeps code and missing[] on the thrown error', async () => {
  responsePlan = {
    status: 400,
    body: { error: 'brief_references_missing_paths', detail: 'brief names 1 path(s) that do not exist under cwd: tests/host-adoption.test.js', missing: ['tests/host-adoption.test.js'] },
  };
  await assert.rejects(
    () => ctmContextClient.delegateWorker({ brief_path: '/repo/brief.md', cwd: '/repo' }),
    (error) => {
      assert.equal(error.code, 'brief_references_missing_paths');
      assert.deepEqual(error.body.missing, ['tests/host-adoption.test.js']);
      return true;
    },
  );
});

// delegateParent -> GET /api/sessions/delegate/parent?agent_session_id= (the lead's
// CTM session id, key of its session delegate-model preference).
test('delegateParent: GETs the parent route with the id percent-encoded and returns the body as is', async () => {
  responsePlan = { status: 200, body: { parent_ctm_session_id: 'ctm-lead', parent_resolution: 'owner' } };
  const result = await ctmContextClient.delegateParent('thread/with space&x=1');
  assert.deepEqual(result, { parent_ctm_session_id: 'ctm-lead', parent_resolution: 'owner' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, 'http://ctm-context-client-delegate.test/api/sessions/delegate/parent?agent_session_id=thread%2Fwith%20space%26x%3D1');
});

test('delegateParent: a CTM error rethrows with its code', async () => {
  responsePlan = { status: 400, body: { error: 'agent_session_id_invalid', detail: 'agent_session_id is required' } };
  await assert.rejects(() => ctmContextClient.delegateParent(''), (err) => err.code === 'agent_session_id_invalid');
});

// Delegated-worker stop verb: stopWorker posts the exact body, relays structured 4xx bodies, throws on transport errors.
test('stopWorker: posts {mode, reason, grace_ms, parent_agent_session_id} to /api/sessions/:id/worker-stop', async () => {
  responsePlan = { status: 202, body: { accepted: true, status: 'stopping' } };
  const result = await ctmContextClient.stopWorker('worker-1', { mode: 'now', reason: 'off scope', graceMs: 30000, parentAgentSessionId: 'lead-1' });
  assert.deepEqual(result, { accepted: true, status: 'stopping' });
  assert.equal(requests[0].method, 'POST');
  assert.match(requests[0].url, /\/api\/sessions\/worker-1\/worker-stop$/);
  assert.deepEqual(requests[0].body, { mode: 'now', reason: 'off scope', grace_ms: 30000, parent_agent_session_id: 'lead-1' });
});

test('stopWorker: defaults to after_turn / 120000 ms and relays a 403 body verbatim', async () => {
  responsePlan = { status: 403, body: { accepted: false, code: 'worker_not_owned' } };
  const result = await ctmContextClient.stopWorker('worker-1');
  assert.deepEqual(result, { accepted: false, code: 'worker_not_owned' });
  assert.equal(requests[0].body.mode, 'after_turn');
  assert.equal(requests[0].body.grace_ms, 120000);
});

test('stopWorker: a transport error throws', async () => {
  global.fetch = async () => { throw Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }); };
  await assert.rejects(() => ctmContextClient.stopWorker('worker-1'), (err) => typeof err.code === 'string');
});

// The landing
// queue's two CTM calls. GET status carries repo/session in the query (percent-encoded); POST
// submit carries {session} in the body. A structured non-2xx body is a result relayed verbatim;
// only a transport failure throws. Same `_ctmDelegateCall` helper as every worker/delegate call.
test('landingStatus: GETs /api/landing/status with repo and session percent-encoded in the query', async () => {
  responsePlan = { status: 200, body: { ok: true, repo: '/repo', queue: { depth: 1, order: ['j1'] }, jobs: [], radar: {}, forSession: {} } };
  const result = await ctmContextClient.landingStatus({ repo: '/repo with space', session: 's/1&x=2' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(
    requests[0].url,
    'http://ctm-context-client-delegate.test/api/landing/status?repo=%2Frepo+with+space&session=s%2F1%26x%3D2',
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.queue.order, ['j1']);
});

test('landingStatus: cached:true adds cached=1 (the hint\'s no-probe read); anything else does not', async () => {
  responsePlan = { status: 200, body: { ok: true, cached: true, repo: '/repo/.git', forSession: {} } };
  await ctmContextClient.landingStatus({ session: 's-1', cached: true });
  await ctmContextClient.landingStatus({ session: 's-1', cached: 'yes' });
  assert.equal(requests[0].url, 'http://ctm-context-client-delegate.test/api/landing/status?session=s-1&cached=1');
  assert.equal(requests[1].url, 'http://ctm-context-client-delegate.test/api/landing/status?session=s-1');
});

test('landingStatus: omits both query params when neither repo nor session is given', async () => {
  responsePlan = { status: 200, body: { ok: true } };
  await ctmContextClient.landingStatus();
  assert.equal(requests[0].url, 'http://ctm-context-client-delegate.test/api/landing/status');
});

test('landingStatus: relays a non-2xx structured body as a result instead of throwing', async () => {
  responsePlan = { status: 404, body: { ok: false, error: 'repo_unknown' } };
  const result = await ctmContextClient.landingStatus({ repo: '/nope' });
  assert.deepEqual(result, { ok: false, error: 'repo_unknown' });
});

test('landingStatus: a transport failure with no parsed body still throws', async () => {
  global.fetch = async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); };
  await assert.rejects(() => ctmContextClient.landingStatus({ repo: '/repo' }), (err) => typeof err.code === 'string');
});

test('landingStatus: defaults to 6000 ms and honors an explicit timeoutMs override', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  await ctmContextClient.landingStatus({ repo: '/repo' });
  await ctmContextClient.landingStatus({ repo: '/repo', timeoutMs: 300 });
  assert.deepEqual(delays, [6000, 300], 'default status timeout is 6000 ms; an explicit timeoutMs wins');
});

test('landingSubmit: POSTs {session} to /api/landing/submit and returns the CLI payload', async () => {
  responsePlan = { status: 200, body: { ok: true, jobId: 'j1', position: 1, runner: 'r', eta_s: 120 } };
  const result = await ctmContextClient.landingSubmit({ session: 's1' });
  assert.deepEqual(result, { ok: true, jobId: 'j1', position: 1, runner: 'r', eta_s: 120 });
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://ctm-context-client-delegate.test/api/landing/submit');
  assert.deepEqual(requests[0].body, { session: 's1' });
});

test('landingSubmit: an empty session posts an empty body (no session key)', async () => {
  responsePlan = { status: 200, body: { ok: true } };
  await ctmContextClient.landingSubmit({});
  assert.deepEqual(requests[0].body, {});
});

// The two optional
// priority fields ride along in the POST body, and nothing else about the call changes. CTM hands
// them straight to the CLI's `--priority` / `--reason`; the CLI is the one validator.
test('landingSubmit: the POST body carries priority/reason/branch when given', async () => {
  responsePlan = { status: 200, body: { ok: true, jobId: 'j1' } };
  await ctmContextClient.landingSubmit({ session: 's1', priority: 'urgent', reason: 'target branch is red', branch: 'feature/x' });
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://ctm-context-client-delegate.test/api/landing/submit');
  assert.deepEqual(requests[0].body, { session: 's1', priority: 'urgent', reason: 'target branch is red', branch: 'feature/x' });
});

// 2026-11-12 fix: `worktree` (the directory the submit runs in) rides along in the POST body, and
// nothing else about the call changes. CTM is the one validator (`worktree_invalid` /
// `worktree_foreign_repo`); an absent/blank/non-string value is not sent at all.
test('landingSubmit: the POST body carries worktree when given, and omits it otherwise', async () => {
  responsePlan = { status: 200, body: { ok: true, jobId: 'j1' } };
  await ctmContextClient.landingSubmit({ session: 's1', worktree: '/repo/.claude/worktrees/memory' });
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://ctm-context-client-delegate.test/api/landing/submit');
  assert.deepEqual(requests[0].body, { session: 's1', worktree: '/repo/.claude/worktrees/memory' });

  await ctmContextClient.landingSubmit({ session: 's1', worktree: '' });
  assert.deepEqual(requests[1].body, { session: 's1' }, 'an empty path is not a worktree');
  await ctmContextClient.landingSubmit({ session: 's1', worktree: 7 });
  assert.deepEqual(requests[2].body, { session: 's1' }, 'a non-string is never forwarded');
});

test('landingSubmit: omits priority/reason when absent, empty, or not a string', async () => {
  responsePlan = { status: 200, body: { ok: true } };
  await ctmContextClient.landingSubmit({ session: 's1' });
  assert.deepEqual(requests[0].body, { session: 's1' }, 'absent keys are not sent at all');
  await ctmContextClient.landingSubmit({ session: 's1', priority: '', reason: null });
  assert.deepEqual(requests[1].body, { session: 's1' }, 'empty/null values are not flags');
  await ctmContextClient.landingSubmit({ session: 's1', priority: 'high' });
  assert.deepEqual(requests[2].body, { session: 's1', priority: 'high' }, 'reason alone stays optional');
});

test('landingSubmit: relays a 409 typed refusal body verbatim instead of throwing', async () => {
  responsePlan = { status: 409, body: { ok: false, error: { code: 'branch_unmerged', message: 'the branch tip has unmerged paths' } } };
  const result = await ctmContextClient.landingSubmit({ session: 's1' });
  assert.deepEqual(result, { ok: false, error: { code: 'branch_unmerged', message: 'the branch tip has unmerged paths' } });
});

test('landingSubmit: a transport failure with no parsed body still throws', async () => {
  global.fetch = async () => { throw new Error('socket hang up'); };
  await assert.rejects(() => ctmContextClient.landingSubmit({ session: 's1' }), /socket hang up/);
});

// ─────────────────────── agentMemoryScope ───────────────────────
// agentMemoryScope forwards the OPTIONAL source binding verbatim; Memda interprets nothing locally.
test('agentMemoryScope: the unbound request is byte-for-byte what it always was', async () => {
  responsePlan = { status: 200, body: { ok: true, session_id: 's1', repository_id: '/repo' } };
  const result = await ctmContextClient.agentMemoryScope('s1');
  assert.deepEqual(result, { ok: true, session_id: 's1', repository_id: '/repo' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://ctm-context-client-delegate.test/api/agent-memory/scope?agent_session_id=s1');
});

test('agentMemoryScope: a source binding is forwarded verbatim and never interpreted locally', async () => {
  const hash = 'a'.repeat(64);
  responsePlan = { status: 200, body: { ok: true, source_authority: { state: 'unknown' } } };
  await ctmContextClient.agentMemoryScope('s1', { sourceKey: 'ctm/stable:1', sourceRevision: hash });
  assert.equal(requests.length, 1);
  const url = String(requests[0].url);
  assert.ok(url.startsWith('http://ctm-context-client-delegate.test/api/agent-memory/scope?agent_session_id=s1&'), url);
  const params = new URL(url).searchParams;
  assert.equal(params.get('source_key'), 'ctm/stable:1', 'the key is relayed, not normalized');
  assert.equal(params.get('source_revision'), hash);
});

test('agentMemoryScope: a PRESENT-BUT-EMPTY source field is malformed, never "absent"', async () => {
  // One field present-but-empty and the other genuinely absent is still a half-supplied pair: no
  // request. (Before the fix an empty string counted as absent, so this silently sent the OLD
  // unbound request instead of refusing.)
  await assert.rejects(
    () => ctmContextClient.agentMemoryScope('s1', { sourceKey: '' }),
    (error) => error.code === 'agent_memory_source_binding_incomplete',
  );
  await assert.rejects(
    () => ctmContextClient.agentMemoryScope('s1', { sourceRevision: '', sourceKey: null }),
    (error) => error.code === 'agent_memory_source_binding_incomplete',
  );
  assert.equal(requests.length, 0, 'no request is sent for a half-supplied binding');

  // Both present-but-empty is relayed verbatim so CTM's own validator refuses it — the fields are not
  // dropped into the old unbound request.
  responsePlan = { status: 400, body: { error: 'source_key_invalid' } };
  await assert.rejects(
    () => ctmContextClient.agentMemoryScope('s1', { sourceKey: '', sourceRevision: '' }),
    (error) => error.code === 'source_key_invalid',
  );
  assert.equal(requests.length, 1);
  const params = new URL(String(requests[0].url)).searchParams;
  assert.equal(params.get('source_key'), '', 'the empty key is relayed, not dropped');
  assert.equal(params.get('source_revision'), '', 'the empty revision is relayed, not dropped');
});

test('agentMemoryScope: a half-supplied source binding is refused before any request', async () => {
  await assert.rejects(
    () => ctmContextClient.agentMemoryScope('s1', { sourceKey: 'ctm/stable:1' }),
    (error) => error.code === 'agent_memory_source_binding_incomplete',
  );
  await assert.rejects(
    () => ctmContextClient.agentMemoryScope('s1', { sourceRevision: 'a'.repeat(64) }),
    (error) => error.code === 'agent_memory_source_binding_incomplete',
  );
  assert.equal(requests.length, 0, 'no request is sent for a malformed binding');
});

// Correction item 1: the shared source-content revision must be the SAME digest as the existing
// production evidence revision (`packages/agent/brain/agent-memory-evidence.js#hashSourceContent`) — plain
// sha256(utf8 text), no version prefix and no normalization. A prefix would silently reinterpret every
// revision already written, so this compares the shared helper against the REAL production helper for
// synthetic Unicode, multiline and empty strings.
test('Correction: shared source revision is byte-identical to the production evidence hash', () => {
  // Both modules are required by LITERAL relative path: the SHARED hash helper (cross-project) and
  // this project's own production evidence hash are the two real implementations under comparison.
  const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
  const { hashSourceContent } = require('../brain/agent-memory-evidence');
  const cases = [
    '',
    'plain ascii prompt',
    'multi\nline\n\ttext with\nnewlines',
    'Unicode: café ☕ 日本語 🚀 — emoji and combining é',
    '\\n literal backslash-n and \\u0000-free control test',
  ];
  for (const text of cases) {
    assert.equal(sourceTextSha256(text), hashSourceContent(text), `digest mismatch for ${JSON.stringify(text)}`);
  }
  // The helper still refuses a non-string rather than coercing one (the production helper stringifies,
  // this one is the strict producer seam).
  assert.throws(() => sourceTextSha256(42), TypeError);
});

// ─────────────────────────────────────────────────────────────────────────────
// getGithubSessionBinding — the one CTM read the
// GitHub tools use to resolve a caller's PERSISTED account selector. Same transport as every other
// call in this file (base URL + runtime bearer, one request, no retry), stubbed fetch, no ports.
// ─────────────────────────────────────────────────────────────────────────────

const SYNTHETIC_TOKEN = 'synthetic-fixture-token';
const CTM_SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';

test('getGithubSessionBinding: GET the encoded query with the runtime bearer, no body, and relay the binding', async () => {
  const sent = [];
  process.env.CTM_TOKEN = SYNTHETIC_TOKEN;
  responsePlan = { status: 200, body: { ctmSessionId: CTM_SESSION_ID, machineId: 'machine-1', accountId: ACCOUNT_ID, source: 'session', revision: 3 } };
  global.fetch = async (url, init) => {
    sent.push({ url: String(url), method: init && init.method, headers: init && init.headers, body: init && init.body });
    return fakeResponse(200, responsePlan.body);
  };
  const result = await ctmContextClient.getGithubSessionBinding({ agentSessionId: 'provider id/with spaces' });
  assert.deepEqual(result, { ctmSessionId: CTM_SESSION_ID, machineId: 'machine-1', accountId: ACCOUNT_ID, source: 'session', revision: 3 });
  assert.equal(sent.length, 1, 'exactly one request: no retry, no second lookup');
  assert.equal(sent[0].url, `http://ctm-context-client-delegate.test/api/sessions/github-account?agent_session_id=${encodeURIComponent('provider id/with spaces')}`);
  assert.equal(sent[0].method, 'GET');
  assert.equal(sent[0].body, undefined, 'a read sends no body');
  assert.equal(sent[0].headers.Authorization, `Bearer ${SYNTHETIC_TOKEN}`);
  assert.equal(sent[0].headers.Accept, 'application/json');
  assert.equal(JSON.stringify(result).includes(SYNTHETIC_TOKEN), false, 'a token never rides out on the answer');
});

test('getGithubSessionBinding: a structured non-2xx refusal is relayed verbatim for the tool layer to classify', async () => {
  // The CTM routes answer a refusal with the nested HTTP error object; it is relayed as-is, and the
  // tool layer does the fixed classification (never this transport).
  responsePlan = { status: 401, body: { error: { code: 'account_machine_mismatch', message: 'the account belongs to another machine' } } };
  assert.deepEqual(
    await ctmContextClient.getGithubSessionBinding({ agentSessionId: CTM_SESSION_ID }),
    { error: { code: 'account_machine_mismatch', message: 'the account belongs to another machine' } },
  );
  responsePlan = { status: 404, body: { error: { code: 'account_required' } } };
  assert.deepEqual(await ctmContextClient.getGithubSessionBinding({ agentSessionId: 'ctm-unknown' }), { error: { code: 'account_required' } });
  responsePlan = { status: 503, body: { error: { code: 'service_unavailable', message: 'temporarily unavailable' } } };
  assert.deepEqual(await ctmContextClient.getGithubSessionBinding({ agentSessionId: CTM_SESSION_ID }), { error: { code: 'service_unavailable', message: 'temporarily unavailable' } });
  responsePlan = { status: 401, body: { error: 'unauthorized' } };
  assert.deepEqual(await ctmContextClient.getGithubSessionBinding({ agentSessionId: 'ctm-x' }), { error: 'unauthorized' });
});

test('getGithubSessionBinding: a transport failure throws (never a default-session lookup)', async () => {
  const attempted = [];
  global.fetch = async (url) => { attempted.push(String(url)); throw new Error('socket hang up'); };
  await assert.rejects(() => ctmContextClient.getGithubSessionBinding({ agentSessionId: 'ctm-1' }), /socket hang up/);
  assert.equal(attempted.length, 1, 'one attempt only — a failure is never retried onto another session');
});

test('getGithubSessionBinding: a missing identity fails BEFORE any fetch', async () => {
  await assert.rejects(() => ctmContextClient.getGithubSessionBinding({ agentSessionId: '   ' }), /caller_unresolved/);
  await assert.rejects(() => ctmContextClient.getGithubSessionBinding({}), /caller_unresolved/);
  assert.equal(requests.length, 0, 'no request is made for an absent identity');
});

test('getGithubSessionBinding: the timeout defaults to 6000 ms and a caller override stays bounded', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const delays = [];
  global.setTimeout = (_callback, delay) => { delays.push(delay); return 0; };
  global.clearTimeout = () => {};
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  await ctmContextClient.getGithubSessionBinding({ agentSessionId: 'ctm-1' });
  await ctmContextClient.getGithubSessionBinding({ agentSessionId: 'ctm-1', timeoutMs: 900 });
  await ctmContextClient.getGithubSessionBinding({ agentSessionId: 'ctm-1', timeoutMs: 10_000_000 });
  await ctmContextClient.getGithubSessionBinding({ agentSessionId: 'ctm-1', timeoutMs: -5 });
  assert.deepEqual(delays, [6000, 900, 30000, 6000]);
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptPath = path.join(__dirname, '..', 'public', 'js', 'net-reliability.js');

function response(status, body, headers = {}) {
  const normalized = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalized.get(String(name).toLowerCase()) || null;
      },
    },
    async text() {
      return body === undefined ? '' : JSON.stringify(body);
    },
  };
}

function loadApi({ fetchFn, random = () => 0.5 } = {}) {
  const delays = [];
  const sandbox = {
    window: {},
    fetch: fetchFn,
    Math,
    Date,
    Promise,
    setTimeout(fn, delayMs) {
      delays.push(delayMs);
      fn();
      return delays.length;
    },
    clearTimeout() {},
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), sandbox, { filename: scriptPath });
  return {
    api: sandbox.window.CTMNetReliability.create({
      fetchFn,
      sleep(delayMs) {
        delays.push(delayMs);
        return Promise.resolve();
      },
      random,
      now: () => 0,
    }),
    delays,
  };
}

test('GET retries a deferred 503, honors Retry-After, and returns parsed JSON', async () => {
  let calls = 0;
  const retries = [];
  const { api, delays } = loadApi({
    fetchFn: async () => {
      calls += 1;
      return calls === 1
        ? response(503, { deferred: true, retry: true }, { 'Retry-After': '2' })
        : response(200, { prompts: [1] });
    },
  });

  const result = await api.reliableJsonFetch('/api/prompts', {
    onRetry(attempt, delayMs, reason) {
      retries.push({ attempt, delayMs, reason });
    },
  });

  assert.equal(JSON.stringify(result), JSON.stringify({ prompts: [1] }));
  assert.equal(calls, 2);
  assert.deepEqual(delays, [2000]);
  assert.deepEqual(retries, [{ attempt: 1, delayMs: 2000, reason: 'http_503' }]);
});

test('GET retries network errors with bounded jittered exponential delays', async () => {
  let calls = 0;
  const { api, delays } = loadApi({
    random: () => 1,
    fetchFn: async () => {
      calls += 1;
      if (calls < 3) throw new Error('socket unavailable');
      return response(200, { ok: true });
    },
  });

  const result = await api.reliableJsonFetch('/api/prompts', {
    retries: 2,
    retryBaseMs: 400,
    retryCapMs: 500,
  });

  assert.equal(JSON.stringify(result), JSON.stringify({ ok: true }));
  assert.equal(calls, 3);
  assert.deepEqual(delays, [500, 500]);
});

test('exposes the shared bounded jitter policy for durable transport relays', () => {
  const { api } = loadApi({ random: () => 0.5 });
  assert.equal(api.delayFor(1, null, 400, 10000), 400);
  assert.equal(api.delayFor(3, null, 400, 10000), 1600);
});

test('POST is never retried and preserves machine-readable server failure fields', async () => {
  let calls = 0;
  const { api, delays } = loadApi({
    fetchFn: async () => {
      calls += 1;
      return response(503, {
        deferred: true,
        code: 'CTM_READ_POOL_BREAKER_OPEN',
        error: 'Prompt writes are unavailable',
      }, { 'Retry-After': '1' });
    },
  });

  await assert.rejects(
    api.reliableJsonFetch('/api/prompts', { method: 'POST', retries: 9 }),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'CTM_READ_POOL_BREAKER_OPEN');
      assert.equal(error.serverMessage, 'Prompt writes are unavailable');
      assert.equal(error.deferred, true);
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
});

test('non-503 HTTP failures reject immediately and never resolve their body as data', async () => {
  let calls = 0;
  const { api } = loadApi({
    fetchFn: async () => {
      calls += 1;
      return response(500, { code: 'BROKEN', error: 'bad worker result' });
    },
  });

  await assert.rejects(
    api.reliableJsonFetch('/api/prompts'),
    (error) => error.status === 500
      && error.code === 'BROKEN'
      && error.serverMessage === 'bad worker result',
  );
  assert.equal(calls, 1);
});

test('permanent 503 is bounded to one initial request plus configured retries', async () => {
  let calls = 0;
  const { api } = loadApi({
    fetchFn: async () => {
      calls += 1;
      return response(503, { deferred: true, retry: true }, { 'Retry-After': '0' });
    },
  });

  await assert.rejects(api.reliableJsonFetch('/api/prompts', { retries: 3 }));
  assert.equal(calls, 4);
});

test('custom retry policy supports deterministic backoff floors for queue draft reads', async () => {
  let calls = 0;
  const { api, delays } = loadApi({
    fetchFn: async () => {
      calls += 1;
      return response(500, { error: 'temporarily unavailable' });
    },
  });

  await assert.rejects(api.reliableJsonFetch('/api/queue-draft/session', {
    retries: 3,
    backoffMs: [1000, 2000, 4000],
    retryOn: (status) => status === 0 || status >= 500,
  }));

  assert.equal(calls, 4);
  assert.deepEqual(delays, [1000, 2000, 4000]);
});

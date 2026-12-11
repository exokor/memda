'use strict';
// Unit tests for `MemdaTransport.phone()` — the transport the phone
// shell mounts (public/m/app.js).
//
// Two contracts are pinned here:
//   1. get/post/put/patch/del are the SAME request as `desktop()` makes, just
//      issued through CTM's leased private API instead of `fetch`, and they
//      resolve/reject with the same JSON shape — so a view never branches on
//      the surface.
//   2. `stream('/chat?stream=1', …)` maps onto the durable relay outbox
//      (`relaySend('memda.send_message', …)`) and then reads the reply back
//      from the thread history, because the outbox entry that `relaySend`
//      resolves with is a QUEUED command, not the server's answer.
//
// Everything runs the SHIPPED module against fakes for its two seams: `fetch`
// (desktop) and the phone's private API.

const test = require('node:test');
const assert = require('node:assert/strict');

const transport = require('../public/js/memda/transport.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── Fakes ───────────────────────────────────────────────────────────────────

// The phone's private API shape (public/m/private-api.js): request(path, opts)
// resolves the parsed JSON body, rejects with `err.status` + `err.payload`.
function createPrivateApi(handler) {
  const calls = [];
  return {
    calls,
    request(path, opts) {
      const call = { path, method: (opts && opts.method) || 'GET', body: opts && opts.body, opts: opts || {} };
      calls.push(call);
      try {
        return Promise.resolve(handler(call));
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
}

function stubFetch(handler) {
  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const call = { url, init: init || {} };
    calls.push(call);
    return Promise.resolve(handler(call));
  };
  calls.restore = () => { globalThis.fetch = previous; };
  return calls;
}

function jsonResponse(body, status) {
  return {
    ok: status === undefined || status < 400,
    status: status === undefined ? 200 : status,
    statusText: 'OK',
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

function rejectWith(payload, status) {
  const err = new Error(payload.message || payload.error || 'HTTP ' + status);
  err.status = status;
  err.payload = payload;
  return err;
}

// ── 1. Desktop/phone request parity ─────────────────────────────────────────

test('phone get() issues the same request as desktop() and resolves the same JSON', async () => {
  const fixture = { data: [{ id: 'fact-1', text: 'a memory' }], total: 1 };
  const fetchCalls = stubFetch(() => jsonResponse(fixture));
  try {
    const desktopValue = await transport.desktop({ base: '' }).get('/knowledge/facts?limit=5');
    const privateApi = createPrivateApi(() => fixture);
    const phoneValue = await transport.phone(privateApi).get('/knowledge/facts?limit=5');

    assert.deepEqual(phoneValue, desktopValue, 'the phone resolves the identical payload');
    assert.deepEqual(phoneValue, fixture);

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/memda/knowledge/facts?limit=5', 'desktop goes through the CTM proxy path');
    assert.equal(fetchCalls[0].init.method, 'GET');

    assert.equal(privateApi.calls.length, 1);
    assert.equal(privateApi.calls[0].path, '/api/memda/knowledge/facts?limit=5', 'the phone reaches the same Memda route, through its lease');
    assert.equal(privateApi.calls[0].method, 'GET');
    assert.equal(privateApi.calls[0].body, undefined);
  } finally {
    fetchCalls.restore();
  }
});

test('phone post()/put()/patch()/del() carry the same method, path and JSON body as desktop()', async () => {
  const body = { session_id: 'default', message: 'hello' };
  const fixture = { ok: true, session_id: 'default' };
  const fetchCalls = stubFetch(() => jsonResponse(fixture));
  const privateApi = createPrivateApi(() => fixture);
  try {
    const desktopApi = transport.desktop({ base: '' });
    const phoneApi = transport.phone(privateApi);

    assert.deepEqual(await phoneApi.post('/chat', body), await desktopApi.post('/chat', body));
    assert.deepEqual(await phoneApi.put('/knowledge/facts/1', body), await desktopApi.put('/knowledge/facts/1', body));
    assert.deepEqual(await phoneApi.patch('/settings', body), await desktopApi.patch('/settings', body));
    assert.deepEqual(await phoneApi.del('/threads/1'), await desktopApi.del('/threads/1'));

    assert.deepEqual(fetchCalls.map((c) => [c.init.method, c.url]), [
      ['POST', '/api/memda/chat'],
      ['PUT', '/api/memda/knowledge/facts/1'],
      ['PATCH', '/api/memda/settings'],
      ['DELETE', '/api/memda/threads/1'],
    ]);
    assert.deepEqual(privateApi.calls.map((c) => [c.method, c.path]), [
      ['POST', '/api/memda/chat'],
      ['PUT', '/api/memda/knowledge/facts/1'],
      ['PATCH', '/api/memda/settings'],
      ['DELETE', '/api/memda/threads/1'],
    ]);
    // Desktop JSON-encodes the body before fetch; the phone hands the object to
    // the private API, which serializes it. Same wire body either way.
    assert.equal(fetchCalls[0].init.body, JSON.stringify(body));
    assert.deepEqual(privateApi.calls[0].body, body);
  } finally {
    fetchCalls.restore();
  }
});

test('phone get() rejects with the same error shape desktop() produces', async () => {
  const payload = { error: 'provider cannot handle image', code: 'MODEL_CAPABILITY_MISSING', missing: ['image'] };
  const fetchCalls = stubFetch(() => jsonResponse(payload, 412));
  try {
    const desktopError = await transport.desktop({ base: '' }).get('/x').then(
      () => assert.fail('desktop must reject'),
      (error) => error,
    );
    const phoneError = await transport.phone(createPrivateApi(() => { throw rejectWith(payload, 412); })).get('/x').then(
      () => assert.fail('phone must reject'),
      (error) => error,
    );

    const shape = (error) => ({ status: error.status, code: error.code, missing: error.missing, message: error.message });
    assert.deepEqual(shape(phoneError), shape(desktopError));
    assert.equal(phoneError.status, 412);
    assert.equal(phoneError.code, 'MODEL_CAPABILITY_MISSING');
    assert.deepEqual(phoneError.missing, ['image']);
  } finally {
    fetchCalls.restore();
  }
});

test('phone rejects without a lease-bound private API instead of silently doing nothing', async () => {
  await assert.rejects(() => transport.phone(null).get('/x'), /private API/);
});

// ── 2. stream() → relay outbox ──────────────────────────────────────────────

const HISTORY = '/api/memda/chat/history?session_id=default&limit=50';

function historyResponse(messages) {
  return { data: messages };
}

function assistantAfterSend(state) {
  return [
    { role: 'user', content: 'ping' },
    { role: 'assistant', content: 'pong from memda', uuid: 'msg-2', context_sources: [{ id: 's1' }] },
  ];
}

test('stream() sends through the relay outbox with the thread id and text, then resolves the reply from history', async () => {
  const sends = [];
  let polls = 0;
  const privateApi = createPrivateApi((call) => {
    assert.equal(call.method, 'GET');
    assert.equal(call.path, HISTORY, 'the reply is read back from the thread history');
    polls += 1;
    // The reply is not there on the first poll — the phone must keep polling.
    return polls === 1 ? historyResponse([]) : historyResponse(assistantAfterSend());
  });

  const api = transport.phone(privateApi, {
    relaySend: (type, body) => { sends.push({ type, body }); return Promise.resolve({ id: 'cmd-1', status: 'queued' }); },
    pollMs: 1,
  });

  const result = await api.stream('/chat?stream=1', {
    message: 'ping',
    channel: 'ctm',
    session_id: 'default',
    clientMessageId: 'cm-1',
    attachments: [{ name: 'a.png' }],
    model: 'gpt-5',
    provider: 'openai',
    model_registry_id: 'reg-1',
    model_provider_id: 'prov-1',
  }, {});

  assert.deepEqual(sends, [{
    type: 'memda.send_message',
    body: {
      session_id: 'default',
      text: 'ping',
      attachments: [{ name: 'a.png' }],
      model: 'gpt-5',
      provider: 'openai',
      model_registry_id: 'reg-1',
      model_provider_id: 'prov-1',
    },
  }], 'the relay command carries the thread and text the server handler needs');

  assert.equal(result.reply, 'pong from memda');
  assert.equal(result.complete, true);
  assert.equal(result.data.messageId, 'msg-2', 'the reply node is in desktop SSE `done` shape');
  assert.deepEqual(result.data.context_sources, [{ id: 's1' }]);
  assert.equal(polls, 2, 'polling stops as soon as a NEW assistant turn appears');
});

test('stream() omits attachments/model keys the caller did not send', async () => {
  const sends = [];
  let reads = 0;
  const privateApi = createPrivateApi(() => {
    reads += 1;
    // The baseline read has no assistant turn yet; the reply appears on the
    // first poll. (An assistant turn in the BASELINE is an older turn, and the
    // transport keeps polling past it — that is the next test's subject.)
    return reads === 1 ? historyResponse([]) : historyResponse([{ role: 'assistant', content: 'ok', uuid: 'm1' }]);
  });
  const api = transport.phone(privateApi, {
    relaySend: (type, body) => { sends.push({ type, body }); return Promise.resolve({ id: 'cmd-1' }); },
    pollMs: 1,
  });

  await api.stream('/chat', { message: 'hi', session_id: 'chat-abc' }, {});

  assert.deepEqual(sends[0].body, { session_id: 'chat-abc', text: 'hi' });
  assert.equal(privateApi.calls[0].path, '/api/memda/chat/history?session_id=chat-abc&limit=50', 'polling follows the thread the send named');
});

test('stream() normalizes the default-thread aliases to the one default thread', async () => {
  const sends = [];
  let reads = 0;
  const privateApi = createPrivateApi(() => {
    reads += 1;
    return reads === 1 ? historyResponse([]) : historyResponse([{ role: 'assistant', content: 'ok', uuid: 'm1' }]);
  });
  const api = transport.phone(privateApi, {
    relaySend: (type, body) => { sends.push({ type, body }); return Promise.resolve({ id: 'cmd-1' }); },
    pollMs: 1,
  });

  await api.stream('/chat', { message: 'hi', session_id: 'memda-default-chat' }, {});

  assert.equal(sends[0].body.session_id, 'default', 'the alias is the same thread as `default` in Memda');
  assert.equal(privateApi.calls[0].path, HISTORY, 'polling looks in the thread the send actually wrote to');
});

test('stream() prefers a reply the relaySend already carries and never polls for it', async () => {
  const privateApi = createPrivateApi(() => historyResponse([{ role: 'assistant', content: 'already here', uuid: 'm0' }]));
  const api = transport.phone(privateApi, {
    relaySend: () => Promise.resolve({ ok: true, delivered: true, session_id: 'default', reply: 'delivered directly', result: { reply: 'delivered directly' } }),
    pollMs: 1,
  });

  const result = await api.stream('/chat', { message: 'ping', session_id: 'default' }, {});
  assert.equal(result.reply, 'delivered directly');
  assert.equal(result.complete, true);
  // One history read (the send-time baseline) — no poll loop ran.
  assert.equal(privateApi.calls.length, 1, 'a carried reply short-circuits polling');
});

test('stream() aborts the wait when the caller aborts', async () => {
  const controller = new AbortController();
  const pending = new Promise(() => {});
  const privateApi = createPrivateApi(() => (pending.then(() => historyResponse([]))));
  const api = transport.phone(privateApi, {
    relaySend: () => Promise.resolve({ id: 'cmd-1' }),
    pollMs: 60000,
  });

  const started = api.stream('/chat', { message: 'ping', session_id: 'default' }, { signal: controller.signal });
  started.catch(() => {});
  await flush();
  await flush();
  controller.abort();

  await assert.rejects(started, (error) => {
    assert.equal(error.name, 'AbortError', 'a user cancel must stay identifiable as an abort');
    return true;
  });
});

test('stream() rejects relay_reply_timeout when Memda never answers', async () => {
  const privateApi = createPrivateApi(() => historyResponse([{ role: 'user', content: 'ping' }]));
  const api = transport.phone(privateApi, {
    relaySend: () => Promise.resolve({ id: 'cmd-1' }),
    pollMs: 1,
    replyTimeoutMs: 5,
  });

  await assert.rejects(() => api.stream('/chat', { message: 'ping', session_id: 'default' }, {}), (error) => {
    assert.equal(error.code, 'relay_reply_timeout');
    return true;
  });
});

test('stream() rejects at once with the server error when the relay outcome reports a failed turn', async () => {
  const privateApi = createPrivateApi(() => historyResponse([]));
  const failure = Object.assign(new Error('The model provider rejected its credential.'), { code: 'provider_auth' });
  const api = transport.phone(privateApi, {
    relaySend: () => Promise.resolve({ id: 'cmd-1' }),
    relayOutcome: (entry) => {
      assert.deepEqual(entry, { id: 'cmd-1' }, 'the outcome is keyed by the outbox entry relaySend returned');
      return Promise.reject(failure);
    },
    pollMs: 10 * 60 * 1000,
  });

  // pollMs is far past the file timeout: settling here proves the failure did
  // not wait for a history poll tick.
  await assert.rejects(() => api.stream('/chat', { message: 'ping', session_id: 'default' }, {}), (error) => {
    assert.equal(error, failure, 'the conversation shows the server error, not a timeout');
    return true;
  });
});

test('stream() resolves the reply the relay outcome carries without waiting on history', async () => {
  const privateApi = createPrivateApi(() => historyResponse([]));
  const api = transport.phone(privateApi, {
    relaySend: () => Promise.resolve({ id: 'cmd-1' }),
    relayOutcome: () => Promise.resolve({ reply: 'answered via delivery' }),
    pollMs: 60000,
  });

  const result = await api.stream('/chat', { message: 'ping', session_id: 'default' }, {});
  assert.equal(result.reply, 'answered via delivery');
  assert.equal(result.complete, true);
  assert.equal(privateApi.calls.length, 1, 'only the send-time baseline read ran');
});

test('stream() keeps polling history when the relay outcome carries no reply', async () => {
  let reads = 0;
  const privateApi = createPrivateApi(() => {
    reads += 1;
    return reads === 1 ? historyResponse([]) : historyResponse([{ role: 'assistant', content: 'from history', uuid: 'm1' }]);
  });
  const api = transport.phone(privateApi, {
    relaySend: () => Promise.resolve({ id: 'cmd-1' }),
    relayOutcome: () => Promise.resolve(null),
    pollMs: 1,
  });

  const result = await api.stream('/chat', { message: 'ping', session_id: 'default' }, {});
  assert.equal(result.reply, 'from history');
});

test('stream() refuses a non-chat path with a typed code instead of hanging', async () => {
  const api = transport.phone(createPrivateApi(() => ({})), { relaySend: () => Promise.resolve({}) });
  await assert.rejects(() => api.stream('/jobs/stream', {}, {}), (error) => {
    assert.equal(error.code, 'stream_unsupported_on_phone');
    return true;
  });
});

test('stream() still sends after a failed history baseline read', async () => {
  const sends = [];
  let calls = 0;
  const privateApi = createPrivateApi(() => {
    calls += 1;
    if (calls === 1) throw rejectWith({ error: 'boom' }, 500);
    return historyResponse([{ role: 'assistant', content: 'answered anyway', uuid: 'm9' }]);
  });
  const api = transport.phone(privateApi, {
    relaySend: (type, body) => { sends.push({ type, body }); return Promise.resolve({ id: 'cmd-1' }); },
    pollMs: 1,
  });

  const result = await api.stream('/chat', { message: 'ping', session_id: 'default' }, {});
  assert.equal(sends.length, 1, 'the send must go out even when the baseline read failed');
  assert.equal(result.reply, 'answered anyway');
});

// ── 3. desktop is untouched ─────────────────────────────────────────────────

test('desktop() still exposes its SSE stream and is not the phone transport', () => {
  const api = transport.desktop({ base: '' });
  assert.equal(typeof api.stream, 'function');
  assert.equal(typeof transport.phone, 'function');
  assert.notEqual(transport.desktop, transport.phone);
  assert.equal(typeof transport.DEFAULT_BASE, 'string', 'the module export surface keeps its shape');
});

// ── 3. phone app → relay outcome (public/m/app.js) ─────────────────────────

function extractMobileAppFunction(name, scope) {
  const source = require('node:fs').readFileSync(require.resolve('../public/m/app'), 'utf8');
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} exists in the mobile app`);
  const open = source.indexOf('{', start);
  let depth = 0, quote = '', escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) {
      const implementation = source.slice(start, index + 1).replace(/^function [^(]+/, 'function');
      return new Function('scope', `with (scope) { return (${implementation}); }`)(scope);
    }
  }
  assert.fail(`could not extract ${name}`);
}

function relayOutcomeScope() {
  const scope = { memdaRelayOutcomes: new Map() };
  scope.memdaRelayOutcome = extractMobileAppFunction('memdaRelayOutcome', scope);
  scope.settleMemdaRelayOutcome = extractMobileAppFunction('settleMemdaRelayOutcome', scope);
  scope.memdaTurnFailureResult = extractMobileAppFunction('memdaTurnFailureResult', scope);
  return scope;
}

const MEMDA_ENTRY = { id: 'phone_1', type: 'memda.send_message' };

test('app: a delivery result with ok:false rejects the turn with the provider user message', async () => {
  const app = relayOutcomeScope();
  const pending = app.memdaRelayOutcome(MEMDA_ENTRY);
  app.settleMemdaRelayOutcome(MEMDA_ENTRY, {
    ok: false, error: 'No AI provider available', status: 503, submission_status: 'failed',
    providerError: { userMessage: 'Every provider is unhealthy.' },
  }, null);
  await assert.rejects(pending, (error) => {
    assert.equal(error.message, 'Every provider is unhealthy.');
    assert.equal(error.code, 'No AI provider available');
    return true;
  });
  assert.equal(app.memdaRelayOutcomes.size, 0, 'a settled turn is forgotten');
});

test('app: a delivered result resolves the carried reply, or null when none is carried', async () => {
  const app = relayOutcomeScope();
  const withReply = app.memdaRelayOutcome(MEMDA_ENTRY);
  app.settleMemdaRelayOutcome(MEMDA_ENTRY, { ok: true, delivered: true, reply: 'hi there' }, null);
  assert.deepEqual(await withReply, { reply: 'hi there' });
  const without = app.memdaRelayOutcome(MEMDA_ENTRY);
  app.settleMemdaRelayOutcome(MEMDA_ENTRY, { ok: true, delivered: true }, null);
  assert.equal(await without, null);
});

test('app: only memda.send_message entries settle, and a thrown delivery error rejects the turn', async () => {
  const app = relayOutcomeScope();
  const other = { id: 'phone_2', type: 'session.send_message' };
  app.memdaRelayOutcome(other);
  app.settleMemdaRelayOutcome(other, { ok: false }, null);
  assert.equal(app.memdaRelayOutcomes.size, 1, 'a terminal message never settles a chat turn');
  const pending = app.memdaRelayOutcome(MEMDA_ENTRY);
  const failure = new Error('offline');
  app.settleMemdaRelayOutcome(MEMDA_ENTRY, null, failure);
  await assert.rejects(pending, (error) => error === failure);
});

test('app: a server-reported failed Memda turn is final; ambiguous errors are not', () => {
  const app = relayOutcomeScope();
  const answered = { payload: { ok: false, result: { ok: false, error: 'No AI provider available', submission_status: 'failed' } } };
  assert.equal(app.memdaTurnFailureResult(MEMDA_ENTRY, answered), answered.payload.result);
  assert.equal(app.memdaTurnFailureResult({ id: 'x', type: 'session.send_message' }, answered), null, 'terminal sends keep the outbox policy');
  assert.equal(app.memdaTurnFailureResult(MEMDA_ENTRY, new Error('network down')), null, 'no server answer → stays in the outbox');
  assert.equal(app.memdaTurnFailureResult(MEMDA_ENTRY, { payload: { ok: false, error: 'unauthorized' } }), null, 'auth refusal is not a turn result');
});

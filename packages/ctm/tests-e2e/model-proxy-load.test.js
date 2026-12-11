'use strict';

// Exact concurrency/authentication/no-retry outcomes replace the retired
// partition-dependent transport-read/p95 oracle. No latency qualification.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const proxy = require('../oauth-proxy');
const routesMod = require('../lib/model-proxy/routes');
const tokensMod = require('../lib/model-proxy/tokens');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { readProxyEvents, openIncompleteBadRequest, endChatStream } = require('../tests/helpers/proxy-abuse-fixture');
const { testFetch } = require('../../../tools/test-http');
const { relayChatStream, LIVENESS_RELAY_MS } = require('../lib/model-proxy/anthropic-face');
const { ChatDeltaToAnthropicSse } = require('../lib/model-proxy/chat-upstream');

async function relayedPingEvents() {
  let clock = 0;
  const frames = [];
  const transformer = new ChatDeltaToAnthropicSse({ model: 'checker-control', route: {} });
  const body = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('data: {"choices":[{"delta":{"content":"c1"}}]}\n\n');
      clock += LIVENESS_RELAY_MS;
      yield Buffer.from(': real upstream keepalive bytes\n\n');
      yield Buffer.from('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      yield Buffer.from('data: [DONE]\n\n');
    },
  };
  assert.deepEqual(await relayChatStream({ body, transformer, res: { write: (frame) => { frames.push(frame); return true; } }, now: () => clock }), { sawDone: true, streamError: false });
  frames.push(...transformer.end({ interrupted: false }));
  return readProxyEvents(new Response(frames.join('')));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function connectedSocket(request) {
  return new Promise((resolve, reject) => {
    let socket;
    const clear = () => {
      request.off('socket', assigned);
      request.off('error', fail);
      request.off('close', closed);
      socket?.off('connect', connected);
    };
    const fail = (error) => { clear(); reject(error); };
    const closed = () => fail(new Error('Owned request closed before socket connect'));
    const connected = () => { const localPort = socket.localPort; clear(); resolve({ socket, localPort }); };
    const assigned = (value) => {
      socket = value;
      if (!socket.connecting && socket.remoteAddress) connected();
      else socket.once('connect', connected);
    };
    request.once('error', fail);
    request.once('close', closed);
    if (request.socket) assigned(request.socket);
    else request.once('socket', assigned);
  });
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function startStub(handler, owner) {
  const server = http.createServer((req, res) => {
    owner.responses.add(res);
    owner.responseCloses.push(new Promise((resolve) => res.once('close', resolve)));
    owner.listen(res, 'error', owner.fail);
    owner.listen(res, 'close', () => {
      owner.responses.delete(res);
      const cancelled = owner.cancelledResponses.delete(res);
      if (!res.writableFinished && !cancelled) owner.fail(new Error('Owned upstream response closed prematurely'));
    });
    owner.listen(req, 'error', owner.fail);
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => owner.track(Promise.resolve().then(() => handler(req, res, Buffer.concat(chunks)))));
  });
  owner.stub = server;
  owner.listen(server, 'connection', owner.ownSocket);
  owner.listen(server, 'error', owner.fail);
  return new Promise((resolve, reject) => {
    const failed = (error) => { server.off('listening', listening); reject(error); };
    const listening = () => { server.off('error', failed); resolve(server); };
    server.once('error', failed);
    server.once('listening', listening);
    server.listen(0, '127.0.0.1');
  });
}

async function withLoadProxy(alias, handler, testFn) {
  const failure = deferred();
  const owner = {
    responses: new Set(), cancelledResponses: new Set(), responseCloses: [], socketCloses: [], acceptWaiters: new Set(), tasks: [], badClients: [], cleanupDisposers: [], listenerDisposers: [], errors: [], controller: new AbortController(), closing: false,
    listen(emitter, event, listener) {
      emitter.on(event, listener);
      owner.listenerDisposers.push(() => emitter.off(event, listener));
    },
    destroyResponses() {
      for (const res of owner.responses) {
        owner.cancelledResponses.add(res);
        res.destroy();
      }
    },
    ownSocket(socket) {
      owner.socketCloses.push(new Promise((resolve) => socket.once('close', resolve)));
      owner.listen(socket, 'error', owner.fail);
    },
    fail(error) {
      owner.errors.push(error);
      if (owner.closing) return;
      owner.error ||= error;
      failure.resolve(owner.error);
      owner.controller.abort(owner.error);
      owner.destroyResponses();
    },
    track(promise) {
      owner.tasks.push(promise);
      promise.then(() => {}, owner.fail);
      return promise;
    },
    wait(promise) {
      return Promise.race([promise, failure.promise.then((error) => { throw error; })]);
    },
    nextConnection() {
      const accepted = deferred();
      const listener = (socket) => { owner.acceptWaiters.delete(cancel); accepted.resolve(socket); };
      const cancel = (reason) => {
        owner.acceptWaiters.delete(cancel);
        owner.server.off('connection', listener);
        accepted.reject(reason);
      };
      owner.acceptWaiters.add(cancel);
      owner.server.once('connection', listener);
      return owner.track(accepted.promise);
    },
    send(url, token, body) {
      return owner.track((async () => {
        const response = await testFetch(url, {
          method: 'POST', signal: owner.controller.signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^text\/event-stream\b/);
        return readProxyEvents(response);
      })());
    },
  };
  let original;
  try {
    const stub = await startStub(handler, owner);
    routesMod.setRoutes([{
      id: alias, type: 'openai-compatible', base_url: `http://127.0.0.1:${stub.address().port}/v1`,
      upstream_apis: ['openai-chat'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]);
    const port = await pickPortNumber();
    owner.server = await proxy.start({ port });
    owner.listen(owner.server, 'error', owner.fail);
    owner.listen(owner.server, 'connection', owner.ownSocket);
    await owner.wait(owner.track(testFn(owner, `http://127.0.0.1:${port}/r/${alias}/v1/messages`)));
    if (owner.error) throw owner.error;
  } catch (error) {
    original = error;
  } finally {
    owner.closing = true;
    const cancelled = new Error('Owned fetch cancelled by fixture cleanup');
    failure.resolve(cancelled);
    owner.controller.abort(cancelled);
    for (const cancel of owner.acceptWaiters) cancel(cancelled);
    owner.destroyResponses();
    const disposed = await Promise.allSettled(owner.cleanupDisposers.map((dispose) => Promise.resolve().then(dispose)));
    const cleanup = await Promise.allSettled(owner.badClients.map((client) => client.close()));
    const tasks = await Promise.allSettled(owner.tasks);
    const closed = await Promise.allSettled([closeServer(owner.server), closeServer(owner.stub)]);
    const physical = await Promise.allSettled([...owner.socketCloses, ...owner.responseCloses]);
    routesMod.resetRoutes();
    tokensMod.resetTokens();
    const expected = (error) => error === cancelled ||
      (owner.controller.signal.aborted && error === owner.controller.signal.reason) ||
      owner.badClients.some((client) => client.isCleanupCancellation(error));
    const errors = new Set(original ? [original] : []);
    for (const error of owner.errors) if (error === original || !expected(error)) errors.add(error);
    for (const outcome of [...disposed, ...cleanup, ...tasks, ...closed, ...physical]) {
      if (outcome.status === 'rejected' && (outcome.reason === original || !expected(outcome.reason))) errors.add(outcome.reason);
    }
    if (owner.responses.size || owner.acceptWaiters.size || owner.cancelledResponses.size) errors.add(new Error('Owned response or accept waiter remained after physical closure'));
    for (const dispose of owner.listenerDisposers) {
      try { dispose(); } catch (error) { errors.add(error); }
    }
    for (const collection of [owner.tasks, owner.badClients, owner.socketCloses, owner.responseCloses, owner.cleanupDisposers, owner.listenerDisposers, owner.errors]) collection.length = 0;
    if (errors.size > 1) original = new AggregateError([...errors], 'Fixture work or cleanup failed', { cause: original });
    else if (errors.size === 1) original = [...errors][0];
  }
  if (original) throw original;
}

function assertStream(events, texts) {
  const start = events.findIndex(({ event }) => event === 'message_start');
  const terminal = events.findIndex(({ event }) => event === 'message_delta' || event === 'message_stop');
  const contentEvents = events.filter(({ event, data }, index) => {
    if (event !== 'ping') return true;
    assert.deepEqual(data, { type: 'ping' }, 'only the declared ping payload is permitted');
    assert.ok(start >= 0 && index > start && terminal > index, 'ping must follow message_start and precede the terminal sequence');
    return false;
  });
  assert.deepEqual(contentEvents.map(({ event }) => event), [
    'message_start', 'content_block_start', ...texts.map(() => 'content_block_delta'),
    'content_block_stop', 'message_delta', 'message_stop',
  ], 'exact event sequence, no error, duplicate or extra event');
  for (const { event, data } of contentEvents) assert.equal(data.type, event);
  const deltas = contentEvents.filter(({ event }) => event === 'content_block_delta');
  assert.deepEqual(deltas.map(({ data }) => data.delta), texts.map((text) => ({ type: 'text_delta', text })));
  assert.deepEqual(deltas.map(({ data }) => data.index), texts.map(() => 0));
  assert.equal(contentEvents.at(-2).data.delta.stop_reason, 'end_turn');
}

// Each round-robin write owns completion, backpressure and failure listeners.
function writeDelta(response, text) {
  return new Promise((resolve, reject) => {
    let written = false;
    let drained = false;
    let returned = false;
    const clear = () => { response.off('error', fail); response.off('close', closed); response.off('drain', drain); };
    const fail = (error) => { clear(); reject(error); };
    const closed = () => fail(new Error('Round-robin upstream closed during write'));
    const done = () => { if (returned && written && drained) { clear(); resolve(); } };
    const drain = () => { drained = true; done(); };
    response.once('error', fail);
    response.once('close', closed);
    response.once('drain', drain);
    try {
      const ready = response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`, (error) => {
        if (error) return fail(error);
        written = true;
        done();
      });
      drained = ready || drained;
      returned = true;
      done();
    } catch (error) { fail(error); }
  });
}

describe('model-proxy load / abuse meta-tests', () => {
  it('exact stream checker accepts the real relay ping after fake-clock write silence', async () => {
    const events = await relayedPingEvents();
    assert.deepEqual(events.filter(({ event }) => event === 'ping'), [{ event: 'ping', data: { type: 'ping' } }]);
    assert.doesNotThrow(() => assertStream(events, ['c1']), 'declared real-byte relay ping must preserve exact content and terminal qualification');
  });

  it('exact stream checker rejects malformed or misplaced pings and every extra unknown/error/content event', async () => {
    const relayed = await relayedPingEvents();
    const clean = relayed.filter(({ event }) => event !== 'ping');
    const ping = { event: 'ping', data: { type: 'ping' } };
    const beforeTerminal = clean.findIndex(({ event }) => event === 'message_delta');
    const invalid = [
      [ping, ...clean], [...clean, ping],
      [...clean.slice(0, beforeTerminal + 1), ping, ...clean.slice(beforeTerminal + 1)],
      ...[null, {}, { type: 'wrong' }, { type: 'ping', extra: true }].map((data) => [...clean.slice(0, 1), { event: 'ping', data }, ...clean.slice(1)]),
      ...['unknown', 'error'].map((event) => [...clean.slice(0, 1), { event, data: { type: event } }, ...clean.slice(1)]),
      [...clean.slice(0, 3), clean[2], ...clean.slice(3)],
    ];
    for (const events of invalid) assert.throws(() => assertStream(events, ['c1']));
  });
  it('upstream 503 then 200 -> proxy makes exactly one request and returns the 503 (no retry, no fallback)', async () => {
    let requestCount = 0;
    await withLoadProxy('flaky', (req, res) => {
      requestCount += 1;
      if (requestCount === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporarily unavailable' }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'x', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: {} }));
      }
    }, async (owner, url) => {
      const token = tokensMod.mintWorkerToken({ ctmSessionId: 's1', aliases: ['flaky'], ttlMs: 60000 });
      const result = await owner.track((async () => {
        const resp = await testFetch(url, {
          method: 'POST', signal: owner.controller.signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
        });
        await resp.text();
        return resp;
      })());
      assert.equal(result.status, 503);
      assert.equal(requestCount, 1, 'exactly one upstream request; no retry');
    });
  });

  it('4 concurrent streaming requests never interleave frames across requests', async () => {
    const admitted = deferred();
    const streams = [];
    await withLoadProxy('slow', (req, res, rawBody) => {
      const id = JSON.parse(rawBody.toString('utf8')).model;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      streams.push({ id, res });
      if (streams.length === 4) admitted.resolve();
    }, async (owner, url) => {
      const runs = Array.from({ length: 4 }, (_, i) => {
        const token = tokensMod.mintWorkerToken({ ctmSessionId: `conc-${i}`, aliases: ['slow'], ttlMs: 60000 });
        return owner.send(url, token, { model: `req${i}`, stream: true, messages: [{ role: 'user', content: 'hi' }] });
      });
      await owner.wait(admitted.promise);
      assert.equal(streams.length, 4, 'all four streams admitted before any delta');
      for (let k = 1; k <= 5; k++) {
        for (const { id, res } of streams) await writeDelta(res, `${id}-chunk${k}`);
      }
      await Promise.all(streams.map(({ res }) => owner.track(endChatStream(res, []))));
      const events = await owner.wait(Promise.all(runs));
      for (let i = 0; i < events.length; i++) assertStream(events[i], Array.from({ length: 5 }, (_, k) => `req${i}-chunk${k + 1}`));
    });
  });

  it('200 incomplete-body bad-token requests receive early 401 denial while an admitted valid stream completes exactly', async () => {
    const admitted = deferred();
    let validUpstream;
    let requestCount = 0;
    await withLoadProxy('target', (req, res) => {
      requestCount += 1;
      validUpstream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      admitted.resolve();
    }, async (owner, url) => {
      const token = tokensMod.mintWorkerToken({ ctmSessionId: 'valid-1', aliases: ['target'], ttlMs: 60000 });
      const stream = owner.send(url, token, { model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] });
      await owner.wait(admitted.promise);
      for (let i = 0; i < 200; i++) {
        // Observe server acceptance before establishing the next socket. This
        // avoids making an HTTP contract depend on the host's TCP listen queue;
        // the valid stream stays held and no bad body is ended or awaited here.
        const accepted = owner.nextConnection();
        const client = openIncompleteBadRequest(`${url}/count_tokens`);
        owner.badClients.push(client);
        owner.track(client.response);
        const connected = owner.track(connectedSocket(client.request));
        const [serverSocket, clientSocket] = await owner.wait(Promise.all([accepted, connected]));
        assert.equal(serverSocket.remotePort, clientSocket.localPort, 'server accepted this specific bad client socket');
      }
      assert.equal(owner.badClients.length, 200);
      const texts = Array.from({ length: 20 }, (_, i) => `c${i + 1}`);
      await owner.track(endChatStream(validUpstream, texts));
      const replies = await owner.wait(Promise.all(owner.badClients.map(({ response }) => response)));
      for (const reply of replies) {
        assert.equal(reply.status, 401);
        const body = JSON.parse(reply.body);
        assert.equal(body.type, 'error');
        assert.equal(body.error.type, 'authentication_error');
      }
      assertStream(await owner.wait(stream), texts);
      assert.equal(requestCount, 1, 'only the valid request reaches upstream');
      for (const { request } of owner.badClients) assert.equal(request.writableEnded, false, 'bad request body remained incomplete through verification');
    });
  });

  it('fixture failure aborts owned reads and incomplete clients, awaits server closure and preserves the original error', async () => {
    const admitted = deferred();
    const trigger = deferred();
    const cancelledTrigger = Symbol('owned trigger cancelled');
    const sentinel = new Error('forced fixture failure');
    let captured;
    let clientWitness;
    let arrayWitnesses;
    await assert.rejects(withLoadProxy('failure-control', async (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      admitted.resolve();
      if (await trigger.promise === cancelledTrigger) return;
      throw sentinel;
    }, async (owner, url) => {
      captured = owner;
      arrayWitnesses = [owner.tasks, owner.badClients, owner.socketCloses, owner.responseCloses];
      owner.cleanupDisposers ||= [];
      arrayWitnesses.push(owner.cleanupDisposers);
      owner.cleanupDisposers.push(() => trigger.resolve(cancelledTrigger));
      const token = tokensMod.mintWorkerToken({ ctmSessionId: 'failure', aliases: ['failure-control'], ttlMs: 60000 });
      const read = owner.send(url, token, { model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] });
      await owner.wait(admitted.promise);
      const accepted = owner.nextConnection();
      const client = openIncompleteBadRequest(`${url}/count_tokens`);
      clientWitness = client;
      owner.badClients.push(client);
      owner.track(client.response);
      await owner.wait(Promise.all([accepted, owner.track(connectedSocket(client.request))]));
      captured.pendingAccept = owner.nextConnection();
      assert.equal(owner.acceptWaiters.size, 1, 'a real accept waiter is outstanding before failure');
      trigger.resolve();
      await owner.wait(read);
    }), (error) => error === sentinel);
    assert.equal(captured.server.listening, false);
    assert.equal(captured.stub.listening, false);
    assert.equal(captured.responses.size, 0);
    assert.equal(captured.acceptWaiters.size, 0, 'cleanup unregisters the outstanding accept waiter');
    await assert.rejects(captured.pendingAccept, /cancelled by fixture cleanup/);
    assert.equal(clientWitness.request.destroyed, true);
    assert.equal(clientWitness.request.closed, true);
    for (const collection of arrayWitnesses) assert.equal(collection.length, 0, 'settled owner bookkeeping releases retained elements');
  });

  it('cleanup preserves a distinct genuine task rejection after closing begins', async () => {
    const primary = new Error('primary late-fault control');
    const lateError = new Error('genuine task failure during close');
    lateError.name = 'AbortError';
    lateError.code = 'FIXTURE_CLEANUP'; // Matching labels must not grant a cancellation exemption.
    const listenerError = new Error('genuine request error after response completion');
    const late = deferred();
    let closingObserved = false;
    await assert.rejects(withLoadProxy('late-fault-control', () => {}, async (owner, url) => {
      owner.track(late.promise);
      const client = openIncompleteBadRequest(`${url}/count_tokens`);
      owner.badClients.push(client);
      owner.track(client.response);
      await owner.wait(client.response);
      const actualClose = client.close;
      client.close = async () => {
        closingObserved = owner.closing;
        late.reject(lateError);
        client.request.emit('error', listenerError);
        await actualClose();
      };
      throw primary;
    }), (error) => error.cause === primary && error.errors.includes(primary) && error.errors.includes(lateError) && error.errors.includes(listenerError));
    assert.equal(closingObserved, true);
  });

  it('an early fault disposes the held upstream trigger before task drain without rescue', async () => {
    const admitted = deferred();
    const trigger = deferred();
    const cancelledTrigger = Symbol('early held trigger cancelled');
    const primary = new Error('early failure before normal trigger release');
    let disposerCalled = false;
    let rescueUsed = false;
    let captured;
    let clientWitness;
    await assert.rejects(withLoadProxy('early-fault-control', async (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      admitted.resolve();
      if (await trigger.promise === cancelledTrigger) return;
      throw new Error('normal trigger branch should not be selected by early control');
    }, async (owner, url) => {
      captured = owner;
      owner.cleanupDisposers ||= [];
      owner.cleanupDisposers.push(() => { disposerCalled = true; trigger.resolve(cancelledTrigger); });
      const token = tokensMod.mintWorkerToken({ ctmSessionId: 'early-failure', aliases: ['early-fault-control'], ttlMs: 60000 });
      owner.send(url, token, { model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] });
      await owner.wait(admitted.promise);
      const accepted = owner.nextConnection();
      clientWitness = openIncompleteBadRequest(`${url}/count_tokens`);
      owner.badClients.push(clientWitness);
      owner.track(clientWitness.response);
      await owner.wait(Promise.all([accepted, owner.track(connectedSocket(clientWitness.request))]));
      const actualClose = clientWitness.close;
      clientWitness.close = async () => {
        // Test-only RED safety net: release the old owner's unowned held wait
        // rather than waiting for the tier timeout. The oracle rejects rescue.
        if (!disposerCalled) { rescueUsed = true; trigger.resolve(cancelledTrigger); }
        await actualClose();
      };
      captured.pendingAccept = owner.nextConnection();
      throw primary;
    }), (error) => error === primary);
    assert.equal(rescueUsed, false, 'cleanup disposer must release the held trigger before client-close rescue');
    assert.equal(disposerCalled, true);
    assert.equal(clientWitness.request.closed, true);
    assert.equal(captured.server.listening, false);
    assert.equal(captured.stub.listening, false);
    assert.equal(captured.responses.size, 0);
    assert.equal(captured.acceptWaiters.size, 0);
    await assert.rejects(captured.pendingAccept, /cancelled by fixture cleanup/);
  });
});

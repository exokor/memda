'use strict';
const S = require('../state');
const pharness = require('../parts/01-harness');
const test = require('node:test');
const assert = require('node:assert/strict');
const POP_POOL = 'popoolab23cde';
const WALL_T = 1_700_000_000_000;



test('one production runtime behind configure() — a config edit merges deps and never resets the budget', async () => {
  S.populationRuntime._resetForTests();
  const clock = { t: 1000 };
  const roots = ['box-0', 'box-1'];
  const sends = [];
  const shared = {
    selfInstanceId: () => 'box-9',
    poolId: () => POP_POOL,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: 1 }),
    machineRow: (id) => ({ instanceId: String(id), enabled: 1, url: `http://${id}:3560` }),
    allowAmbient: () => true,
    now: () => clock.t,
    wallNow: () => WALL_T,
    sendInterest: async (targetId, body) => {
      sends.push({ targetId: String(targetId), body });
      return { ok: true, ack: { ok: true, v: 1, instanceId: String(targetId), assignmentDigest: body.assignmentDigest, leaseMs: 90000 } };
    },
  };
  S.populationRuntime.configure({ ...shared, configuration: () => ({ configured: true, revision: 1, assignment: pharness.popAssignment(roots, 1), updatedAt: WALL_T }) });
  const first = await S.populationRuntime.tick();
  assert.deepEqual(first.results.map((entry) => entry.code), ['ok', 'ok']);
  assert.equal(sends.length, 2);
  assert.deepEqual(S.populationRuntime.snapshot().acknowledgedTargets, ['box-0', 'box-1']);
  assert.deepEqual(S.populationRuntime.admittedPeerIds(), [], 'a box is not a coordinator for its own roots');

  // The SAME runtime survives a configure() that swaps only the configuration accessor…
  S.populationRuntime.configure({ configuration: () => ({ configured: true, revision: 2, assignment: pharness.popAssignment(roots, 2), updatedAt: WALL_T }) });
  assert.equal(S.populationRuntime.isRunning(), false);
  S.populationRuntime.start();
  assert.equal(S.populationRuntime.isRunning(), true);
  S.populationRuntime.stop();
  clock.t += 29999;
  assert.equal((await S.populationRuntime.tick()).declined, 'rate_limited', '…and the edit did NOT reset the renewal budget');
  S.populationRuntime._resetForTests();
});

// --- the production transport: fixed shape, fixed bounds, no retry -------------------------------

S.TRANSPORT_BODY = { v: 1, assignmentDigest: 'a'.repeat(64), targetInstanceId: 'box-1' };
S.TRANSPORT_ROW = { instanceId: 'box-1', enabled: 1, url: 'http://box-1:3560' };

test('transport: only a registered HTTP(S) row URL is dialled, always the FIXED path and method', async () => {
  const calls = [];
  const transportFor = (row) => S.populationRuntime.createInterestTransport({
    machineRow: () => row,
    fetch: async (url, init) => { calls.push({ url, init }); return pharness.jsonResponse({ ok: true }).response; },
    peerHeadersFor: () => ({ 'x-ctm-peer': '1' }),
  });
  // A reserved (RFC 2606) host, with synthetic credentials assigned through the URL API: the
  // refusal under test is the real userinfo rejection, not a literal secret in the fixture.
  const userinfoRowUrl = new URL('http://box-1.example.test:3560');
  userinfoRowUrl.username = 'synthetic-user';
  userinfoRowUrl.password = 'synthetic-secret';
  const refusedRows = [
    null,
    { instanceId: 'box-1', enabled: 1, url: 'ftp://box-1:3560' },
    // A row URL carrying userinfo is refused outright: built through the URL API so no raw
    // credential-bearing literal (and no real secret) appears in this fixture.
    { instanceId: 'box-1', enabled: 1, url: userinfoRowUrl.href },
    { instanceId: 'box-1', enabled: 1, url: 'http://box-1:3560/?token=1' },
    { instanceId: 'box-1', enabled: 1, url: 'http://box-1:3560/#frag' },
    // A row URL is an ORIGIN: a non-root path is refused outright, never silently re-rooted.
    { instanceId: 'box-1', enabled: 1, url: 'http://box-1:3560/base' },
    { instanceId: 'box-1', enabled: 1, url: 'http://box-1:3560/../admin' },
    { instanceId: 'box-1', enabled: 1, url: '' },
    { instanceId: 'box-1', enabled: 0, url: 'http://box-1:3560' },
    { instanceId: 'somebody-else', enabled: 1, url: 'http://box-1:3560' },
  ];
  for (const row of refusedRows) {
    const result = await transportFor(row).sendInterest('box-1', S.TRANSPORT_BODY);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'population_target_invalid', JSON.stringify(row));
  }
  assert.deepEqual(calls, [], 'a refused row URL is never dialled');

  const accepted = await transportFor({ instanceId: 'box-1', enabled: 1, url: 'https://box-1.example:443' }).sendInterest('box-1', S.TRANSPORT_BODY);
  assert.equal(accepted.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://box-1.example${S.populationRuntime.INTEREST_PATH}`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers['x-ctm-peer'], '1');
  assert.deepEqual(JSON.parse(calls[0].init.body), S.TRANSPORT_BODY, 'the caller cannot add a path, method or URL');
});

test('transport: the request body is capped at 1 KiB and an oversize body is never sent', async () => {
  let called = 0;
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async () => { called += 1; return pharness.jsonResponse({ ok: true }).response; },
  });
  const oversize = await transport.sendInterest('box-1', { ...S.TRANSPORT_BODY, pad: 'x'.repeat(2000) });
  assert.equal(oversize.ok, false);
  assert.equal(oversize.code, 'population_request_too_large');
  assert.equal(called, 0, 'nothing left the process');
});

test('transport: the response is capped at 4 KiB WHILE streaming, and the oversize body is cancelled', async () => {
  const state = { cancelled: 0 };
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async () => ({
      status: 200,
      ok: true,
      body: {
        async *[Symbol.asyncIterator]() { for (let i = 0; i < 8; i += 1) yield Buffer.alloc(1024, 0x78); },
        async cancel() { state.cancelled += 1; },
      },
    }),
  });
  const result = await transport.sendInterest('box-1', S.TRANSPORT_BODY);
  assert.equal(result.code, 'population_response_too_large');
  assert.ok(state.cancelled >= 1, 'the oversize body is cancelled, not buffered to the end');
  assert.equal(JSON.stringify(result).includes('x'.repeat(64)), false, 'no body content is echoed back');
});

test('transport: a redirect is refused, so the shared credential never follows a Location', async () => {
  let seenRedirect = null;
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async (_url, init) => {
      seenRedirect = init.redirect;
      const error = new TypeError('fetch failed');
      error.cause = { code: 'ERR_INVALID_REDIRECT' };
      throw error;
    },
  });
  const result = await transport.sendInterest('box-1', S.TRANSPORT_BODY);
  assert.equal(result.code, 'population_redirect_refused');
  assert.equal(seenRedirect, 'error');
});

test('transport: ONE 15 s deadline covers the whole exchange and is cleared exactly once', async () => {
  let fire = null;
  let cleared = 0;
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
    setTimeoutFn: (fn, ms) => { fire = { fn, ms }; return 'timer-1'; },
    clearTimeoutFn: () => { cleared += 1; },
  });
  const pending = transport.sendInterest('box-1', S.TRANSPORT_BODY);
  await S.waitFor(() => fire !== null, { label: 'the transport armed its deadline' });
  assert.equal(fire.ms, S.populationRuntime.TRANSPORT_DEADLINE_MS);
  assert.equal(cleared, 0, 'the deadline is armed for the whole exchange');
  fire.fn();
  const result = await pending;
  assert.equal(result.code, 'population_deadline_exceeded');
  assert.equal(cleared, 1);
});

test('transport: the deadline is NOT cleared until the response body has been read', async () => {
  const gate = { release: null };
  const open = new Promise((resolve) => { gate.release = resolve; });
  const progress = { firstChunkRead: false };
  let cleared = 0;
  const payload = { ok: true, v: 1, instanceId: 'box-1', assignmentDigest: 'a'.repeat(64), leaseMs: 90000 };
  const text = JSON.stringify(payload);
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async () => ({
      status: 200,
      ok: true,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(text.slice(0, 10), 'utf8');
          progress.firstChunkRead = true;
          await open;
          yield Buffer.from(text.slice(10), 'utf8');
        },
        async cancel() {},
      },
    }),
    setTimeoutFn: () => 'timer-2',
    clearTimeoutFn: () => { cleared += 1; },
  });
  const pending = transport.sendInterest('box-1', S.TRANSPORT_BODY);
  await S.waitFor(() => progress.firstChunkRead === true, { label: 'the first response chunk arrived' });
  assert.equal(cleared, 0, 'still streaming — the deadline must still be armed over the body');
  gate.release();
  const result = await pending;
  assert.equal(result.ok, true, 'the split body was joined');
  assert.deepEqual(result.ack, payload);
  assert.equal(cleared, 1);
});

test('transport: encoded request/response bytes are accounted as domain control / kind checkpoint', async () => {
  const accounting = S.createPeerTrafficAccounting({ now: () => 0 });
  const payload = { ok: true, v: 1, instanceId: 'box-1', assignmentDigest: 'a'.repeat(64), leaseMs: 90000 };
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async () => pharness.jsonResponse(payload).response,
    accounting,
    now: () => 0,
    wallNow: () => 0,
  });
  const result = await transport.sendInterest('box-1', S.TRANSPORT_BODY);
  assert.equal(result.ok, true);
  const peer = accounting.snapshot().peers.find((row) => row.peerId === 'box-1');
  assert.equal(peer.byDomain.control.sent.jsonBytes, Buffer.byteLength(JSON.stringify(S.TRANSPORT_BODY), 'utf8'));
  assert.equal(peer.byDomain.control.received.jsonBytes, Buffer.byteLength(JSON.stringify(payload), 'utf8'));
  assert.equal(peer.byDomain.control.sent.kinds.checkpoint, 1);
  assert.equal(peer.byDomain.control.received.kinds.checkpoint, 1);
});

test('transport: a peer refusal surfaces its NAMED code, never a retry or an internal detail', async () => {
  let calls = 0;
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async () => { calls += 1; return pharness.jsonResponse({ ok: false, code: 'population_setup_required' }, 409).response; },
  });
  const result = await transport.sendInterest('box-1', S.TRANSPORT_BODY);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'population_setup_required');
  assert.equal(calls, 1, 'exactly one attempt — there is no operation retry');

  const garbage = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async () => pharness.jsonResponse('<html>nope</html>').response,
  });
  assert.equal((await garbage.sendInterest('box-1', S.TRANSPORT_BODY)).code, 'population_response_invalid');
});

test('transport: the constant body is validated BEFORE anything leaves the process', async () => {
  let called = 0;
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async () => { called += 1; return pharness.jsonResponse({ ok: true }).response; },
  });
  const rejected = [
    null,
    'not-an-object',
    { ...S.TRANSPORT_BODY, actor: 'box-1' }, // an extra field is a different body, never a superset
    { ...S.TRANSPORT_BODY, v: '1' },
    { ...S.TRANSPORT_BODY, v: 2 },
    { ...S.TRANSPORT_BODY, targetInstanceId: 'box-other' },
    { ...S.TRANSPORT_BODY, assignmentDigest: 'A'.repeat(64) },
    { ...S.TRANSPORT_BODY, assignmentDigest: 'a'.repeat(63) },
    { v: 1, assignmentDigest: 'a'.repeat(64) },
  ];
  for (const body of rejected) {
    const result = await transport.sendInterest('box-1', body);
    assert.equal(result.ok, false, JSON.stringify(body));
    assert.equal(result.code, 'population_request_invalid', JSON.stringify(body));
  }
  assert.equal(called, 0, 'a body this protocol does not define never becomes a request');
  assert.equal((await transport.sendInterest('box-1', S.TRANSPORT_BODY)).ok, true);
  assert.equal(called, 1);
});

test('transport: an abort DURING the body read is a deadline, not a malformed answer', async () => {
  let fire = null;
  let cleared = 0;
  const transport = S.populationRuntime.createInterestTransport({
    machineRow: () => S.TRANSPORT_ROW,
    fetch: async (_url, init) => ({
      status: 200,
      ok: true,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from('{"ok":', 'utf8');
          // The body hangs open exactly like a real socket until the deadline aborts it, and then
          // throws an AbortError — which readCappedBody reports as a plain read failure.
          await new Promise((resolve) => {
            if (init.signal.aborted) resolve();
            else init.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          const error = new Error('aborted');
          error.name = 'AbortError';
          throw error;
        },
        async cancel() {},
      },
    }),
    setTimeoutFn: (fn, ms) => { fire = { fn, ms }; return 'timer-3'; },
    clearTimeoutFn: () => { cleared += 1; },
  });
  const pending = transport.sendInterest('box-1', S.TRANSPORT_BODY);
  await S.waitFor(() => fire !== null, { label: 'the transport armed its deadline' });
  fire.fn();
  const result = await pending;
  assert.equal(result.code, 'population_deadline_exceeded', 'the abort is reported as the deadline it was');
  assert.equal(cleared, 1);
});
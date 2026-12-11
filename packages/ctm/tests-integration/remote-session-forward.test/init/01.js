'use strict';
const S = require('../state');
const plisten = require('../parts/01-listen');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const SESSION_ID = 'm-1';
const BOX_ID = 'box-instance-wp2';
const BOX_NAME = 'Box A';



// The hub-side BYTE-FAITHFUL session forwarder, unit half.
//
// Hermetic by construction: a REAL `http.createServer` stub box on port 0 (so bytes, headers and
// aborts are observed on a real socket) and a real hub-side http server on port 0 that calls
// `maybeForwardSessionRequest` with an INJECTED catalog, peer credential, machine row and timer
// harness. Nothing here loads db.js / server.js, no fixed port is bound, no wall clock is read and
// no `setTimeout` is used for synchronisation: every wait is an event (a response, a first data
// chunk, a socket close) and the injected deadline timer is fired by hand.
//
//   A non-forwarded route, or a non-mirror session id, resolves false and never touches the
//          request stream (`req.readableFlowing === null`) nor the fetch.
//   A 3 MiB random binary POST reaches the box byte-identical (sha256) with content-type
//          intact; outbound carries the PEER authorization (never the browser's, never a cookie)
//          and the query keeps provider/ordinal/request_id/filename/mode but drops token/machine.
//   A binary GET (PNG + etag + cache-control) comes back byte-identical with those headers.
//   The box's own 409/413/503 pass through verbatim (status + JSON body + its Retry-After).
//   Health 'unreachable', a missing peer credential and a connect error each answer 503
//          `machine_unreachable` naming the machine, with `Retry-After: 2`, and never run a local
//          handler.
//   The headers deadline (injected timer, fired manually) answers 503 {detail:'timeout'} and
//          the box sees its request aborted; a browser that destroys its request mid-upload makes
//          the box see the same abort.
//   meta: 3 concurrent 8 MiB uploads, one client aborted mid-stream — the two that finish
//          land byte-identical and the aborted one is observed aborted at the box.
//
// The live two-CTM path (a draft actually created on a box through the hub's real route) is
// tests-integration/remote-machine-create.test.js.

{ const __split_t = require('node:test'); S.test = __split_t.test; }




S.forward = require('../../../lib/remote-session-forward');
// The body-keyed "Clear N finished" forwarder lives in the REAL catalog module (its
// ownership decision runs on the mirror union, not on a pathname), and it dials the box through the
// REAL HTTP proxy — so the retire test below exercises hub → catalog → proxy → box for real.
S.catalog = require('../../../lib/remote-machine-catalog');
S.machineProxy = require('../../../lib/remote-machine-proxy');






S.PEER_HEADERS = Object.freeze({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' });
S.MIRROR = Object.freeze({ machineInstanceId: BOX_ID, machineName: BOX_NAME, health: 'reachable', source: 'catalog', at: 0 });

// ---------------------------------------------------------------------------------------------
// The local path is untouched
// ---------------------------------------------------------------------------------------------

// The "pins the closed forwarded set" assertion moved to tests/peer-control-auth.test.js
// Note: this file was at the 1500-line
// file-size cap, and that assertion needs only lib/remote-session-forward's frozen tables — no
// box/hub harness — so it sits beside the forwarded-route pairing meta-test there.

S.test('a non-forwarded route resolves false without reading the request or calling fetch', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const timers = plisten.timerHarness();
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers, fetchImpl: plisten.forbiddenFetch() });
  const hub = await plisten.startHub(() => wire.deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/park`);
    assert.equal(response.status, 404);
    assert.equal(plisten.jsonOf(response).code, 'local_handler', 'the local handler ran');
    assert.deepEqual(hub.seen.results, [false]);
    assert.deepEqual(hub.seen.flowingBefore, [null], 'the hook must not read the request stream');
    assert.deepEqual(hub.seen.flowingAfter, [null]);
    assert.equal(wire.fetchCalls.length, 0, 'fetch must not be called for a non-forwarded route');
    assert.equal(box.state.requests, 0, 'the box must see nothing');
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('a session id no machine claims (a LOCAL session) resolves false and calls fetch never', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const timers = plisten.timerHarness();
  // The injected catalog is what getMirrorSessionMachine uses: SESSION_ID is a mirror, anything else
  // (like the local id below) misses — exactly the local sessions-Map-first behaviour.
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers, fetchImpl: plisten.forbiddenFetch() });
  const hub = await plisten.startHub(() => wire.deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/local-session-9/image-drafts`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' } });
    assert.equal(response.status, 404);
    assert.equal(plisten.jsonOf(response).code, 'local_handler');
    assert.deepEqual(hub.seen.results, [false]);
    assert.equal(wire.fetchCalls.length, 0);
    assert.equal(box.state.requests, 0);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// image-ref RECORDING crosses to the box that owns the draft
// ---------------------------------------------------------------------------------------------

S.test('POST /api/sessions/:id/image-refs is forwarded for a MIRROR id and answered locally for a local id', async () => {
  // The box records exactly what the hub sent: method, path and body.
  const box = await plisten.startBox((req, res, state) => {
    state.method = req.method;
    state.path = req.url;
    plisten.collectBody(req).then((body) => {
      state.body = body;
      plisten.replyJson(res, 200, { ok: true, links: [{ label: '[Image #2]' }], skipped: [] });
    });
  });
  const timers = plisten.timerHarness();
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers });
  const hub = await plisten.startHub(() => wire.deps);
  const payload = JSON.stringify({
    sessionId: SESSION_ID,
    submissionId: 'submit_1',
    promptText: 'is this enforcement [Image #2]',
    images: [{ attachmentId: 'att-1', label: '[Image #2]' }],
  });
  try {
    // The route is a member of the closed set — purely lexical, no request read yet.
    assert.equal(S.forward.isForwardedSessionRoute('POST', `/api/sessions/${SESSION_ID}/image-refs`), true);

    // (1) A MIRROR session id: the box records the call, byte-identical body, method and path.
    const forwarded = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-refs?token=HUBTOKEN`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
      body: payload,
    });
    assert.equal(forwarded.status, 200);
    assert.deepEqual(plisten.jsonOf(forwarded), { ok: true, links: [{ label: '[Image #2]' }], skipped: [] });
    assert.deepEqual(hub.seen.results, [true], 'the hook answered — the local handler never ran');
    assert.equal(box.state.requests, 1);
    assert.equal(box.state.method, 'POST');
    assert.equal(new URL(box.state.path, 'http://box').pathname, `/api/sessions/${SESSION_ID}/image-refs`);
    assert.equal(new URL(box.state.path, 'http://box').searchParams.has('token'), false, 'the hub token is stripped');
    assert.equal(box.state.body.toString('utf8'), payload, 'the image-ref body crosses verbatim');
    assert.equal(wire.fetchCalls.length, 1);
    assert.equal(`${new URL(String(wire.fetchCalls[0][0])).origin}`, box.url);

    // (2) A LOCAL session id: the same route is still a member of the set, but the LOCAL handler
    // answers (the hub's own draft store is the right owner there).
    const local = await plisten.callHub(`${hub.url}/api/sessions/local-session-9/image-refs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
      body: payload,
    });
    assert.equal(local.status, 404);
    assert.equal(plisten.jsonOf(local).code, 'local_handler', 'the local handler ran for a local id');
    assert.deepEqual(hub.seen.results, [true, false]);
    assert.equal(box.state.requests, 1, 'the box saw only the mirror call');
    assert.equal(wire.fetchCalls.length, 1);

    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// A 3 MiB binary body arrives byte-identical, with the peer credential
// ---------------------------------------------------------------------------------------------

S.test('a 3 MiB POST reaches the box byte-identical with the peer credential and a stripped query', async () => {
  const box = await plisten.startBox((req, res, state) => {
    state.url = req.url;
    state.headers = req.headers;
    plisten.collectBody(req).then((body) => {
      state.body = body;
      plisten.replyJson(res, 201, { ok: true, id: 'att-1' });
    });
  });
  const payload = crypto.randomBytes(3 * 1024 * 1024);
  const timers = plisten.timerHarness();
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers });
  const hub = await plisten.startHub(() => wire.deps);
  try {
    const query = 'provider=claude&ordinal=1&request_id=r1&filename=a.png&mode=token&token=HUBTOKEN&machine=x';
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts?${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
        'X-CTM-Upload-Request-Id': 'r1',
        // Both of these belong to the FIRST hop and must never reach the box.
        Cookie: 'ctm_token=HUBTOKEN',
        Authorization: 'Bearer hub-device-token',
      },
      body: payload,
    });

    assert.equal(response.status, 201);
    assert.deepEqual(plisten.jsonOf(response), { ok: true, id: 'att-1' });
    assert.deepEqual(hub.seen.results, [true]);
    assert.equal(box.state.requests, 1);

    // The one upstream dial went to the box's own URL, on the forwarded path (never the hub's).
    assert.equal(wire.fetchCalls.length, 1);
    const target = new URL(String(wire.fetchCalls[0][0]));
    assert.equal(`${target.origin}`, box.url);
    assert.equal(target.pathname, `/api/sessions/${SESSION_ID}/image-drafts`);

    // Bytes: identical, whole, and the same length the browser sent.
    assert.equal(box.state.body.length, payload.length);
    assert.equal(plisten.sha256(box.state.body), plisten.sha256(payload));

    // Headers: the allowlist crossed; the peer credential replaced the browser's.
    assert.equal(box.state.headers['content-type'], 'application/octet-stream');
    assert.equal(box.state.headers['content-length'], String(payload.length));
    assert.equal(box.state.headers['x-ctm-upload-request-id'], 'r1');
    assert.equal(box.state.headers.authorization, S.PEER_HEADERS.Authorization);
    assert.equal(box.state.headers['x-ctm-sync-peer'], S.PEER_HEADERS['X-CTM-Sync-Peer']);
    assert.equal(box.state.headers.cookie, undefined, 'the hub cookie must never be forwarded');
    assert.notEqual(box.state.headers.authorization, 'Bearer hub-device-token');

    // Query: token/machine stripped, everything else intact and in order.
    const boxUrl = new URL(box.state.url, 'http://box');
    assert.equal(boxUrl.pathname, `/api/sessions/${SESSION_ID}/image-drafts`);
    assert.equal(boxUrl.searchParams.has('token'), false);
    assert.equal(boxUrl.searchParams.has('machine'), false);
    assert.deepEqual([...boxUrl.searchParams.keys()], ['provider', 'ordinal', 'request_id', 'filename', 'mode']);
    assert.equal(boxUrl.searchParams.get('mode'), 'token', 'a non-stripped parameter whose VALUE is "token" survives');

    // The deadline timer is cleared once the response started.
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// A binary response is served verbatim
// ---------------------------------------------------------------------------------------------

S.test('a binary GET response reaches the client byte-identical with its etag and cache headers', async () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(4096)]);
  const box = await plisten.startBox((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': String(png.length),
      ETag: '"rev-7"',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Set-Cookie': 'box_only=1', // not on the response allowlist: must not be copied
    });
    res.end(png);
  });
  const timers = plisten.timerHarness();
  const hub = await plisten.startHub(() => plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers }).deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts/att-1/content?v=7`);
    assert.equal(response.status, 200);
    assert.equal(response.body.length, png.length);
    assert.equal(plisten.sha256(response.body), plisten.sha256(png));
    assert.equal(response.headers['content-type'], 'image/png');
    assert.equal(response.headers.etag, '"rev-7"');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['content-length'], String(png.length));
    assert.equal(response.headers['set-cookie'], undefined, 'the response allowlist is closed');
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

// A box-owned session's
// conversation thumbnail URL is streamed from the owning box for GET and for the probe's HEAD; a down
// box is the forwarder's honest 503, never the hub's local image store.
S.test('GET and HEAD of a box-owned session image stream from the box; a down box is 503', async () => {
  const webp = Buffer.concat([Buffer.from('52494646', 'hex'), crypto.randomBytes(2048)]);
  const name = 'a'.repeat(64) + '.webp';
  const seenMethods = [];
  const box = await plisten.startBox((req, res) => {
    seenMethods.push(`${req.method} ${req.url}`);
    res.writeHead(200, {
      'Content-Type': 'image/webp',
      'Content-Length': String(webp.length),
      ETag: `"${'a'.repeat(64)}"`,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : webp);
  });
  const timers = plisten.timerHarness();
  const hub = await plisten.startHub(() => plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers }).deps);
  try {
    const got = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/images/${name}`);
    assert.equal(got.status, 200);
    assert.equal(plisten.sha256(got.body), plisten.sha256(webp), 'the bytes come from the box, byte-identical');
    assert.equal(got.headers['content-type'], 'image/webp');
    assert.equal(got.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(got.headers.etag, `"${'a'.repeat(64)}"`);
    const head = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/images/${name}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['content-type'], 'image/webp');
    assert.deepEqual(seenMethods, [`GET /api/sessions/${SESSION_ID}/images/${name}`, `HEAD /api/sessions/${SESSION_ID}/images/${name}`]);
    assert.deepEqual(hub.seen.results, [true, true], 'both answered by the forwarder, never the hub local handler');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }

  const down = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const wire = plisten.hubDeps({ machine: { ...plisten.reachableMachine(down.url), health: 'unreachable' }, timers: plisten.timerHarness(), fetchImpl: plisten.forbiddenFetch() });
  const hub2 = await plisten.startHub(() => wire.deps);
  try {
    for (const method of ['GET', 'HEAD']) {
      const response = await plisten.callHub(`${hub2.url}/api/sessions/${SESSION_ID}/images/${name}`, { method });
      assert.equal(response.status, 503, `${method} to a down box is the forwarder's 503`);
      if (method === 'GET') assert.equal(plisten.jsonOf(response).code, 'machine_unreachable');
    }
    assert.equal(wire.fetchCalls.length, 0);
    assert.equal(down.state.requests, 0);
  } finally {
    await plisten.stop(hub2.server);
    await plisten.stop(down.server);
  }
});

// ---------------------------------------------------------------------------------------------
// The box's own statuses pass through verbatim
// ---------------------------------------------------------------------------------------------

for (const status of [409, 413, 503]) {
  S.test(`the box's own ${status} passes through verbatim`, async () => {
    const payload = { ok: false, code: `box_says_${status}`, error: 'the box decided this' };
    const box = await plisten.startBox((req, res) => plisten.replyJson(res, status, payload, { 'Retry-After': '7', 'Cache-Control': 'no-store' }));
    const timers = plisten.timerHarness();
    const hub = await plisten.startHub(() => plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers }).deps);
    try {
      const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts?request_id=r${status}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify({ apply: true })),
      });
      assert.equal(response.status, status, 'the box status is returned verbatim, never rewritten to 503');
      assert.deepEqual(plisten.jsonOf(response), payload);
      assert.equal(response.headers['content-type'], 'application/json');
      assert.equal(response.headers['retry-after'], '7', "the box's own retry hint survives (not the hub's 2)");
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(hub.seen.results, [true]);
      assert.deepEqual(hub.seen.errors, []);
    } finally {
      await plisten.stop(hub.server);
      await plisten.stop(box.server);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// The three refusals
// ---------------------------------------------------------------------------------------------

S.test("an 'unreachable' machine is refused 503 machine_unreachable and fetch is never called", async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const timers = plisten.timerHarness();
  const machine = { ...plisten.reachableMachine(box.url), health: 'unreachable' };
  const wire = plisten.hubDeps({ machine, timers, fetchImpl: plisten.forbiddenFetch() });
  const hub = await plisten.startHub(() => wire.deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts`);
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.machine, BOX_ID);
    assert.equal(body.machineName, BOX_NAME);
    assert.match(body.error, /is unreachable/);
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(wire.fetchCalls.length, 0, 'a down box must not be dialled');
    assert.equal(box.state.requests, 0);
    assert.deepEqual(hub.seen.results, [true], 'the request was answered here, not by a local handler');
    assert.deepEqual(timers.pending(), []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('a missing peer credential is refused 503 machine_unreachable with a peer_credential_missing detail', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const timers = plisten.timerHarness();
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers, fetchImpl: plisten.forbiddenFetch() });
  const hub = await plisten.startHub(() => ({ ...wire.deps, buildPeerControlHeaders: () => null }));
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts`);
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.detail, 'peer_credential_missing');
    assert.equal(body.machineName, BOX_NAME);
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(wire.fetchCalls.length, 0);
    assert.equal(box.state.requests, 0);
    assert.deepEqual(hub.seen.results, [true]);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('a connect error to a closed box is refused 503 machine_unreachable', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const deadUrl = box.url;
  await plisten.stop(box.server); // nothing is listening on that port any more: a real ECONNREFUSED
  const timers = plisten.timerHarness();
  const hub = await plisten.startHub(() => plisten.hubDeps({ machine: plisten.reachableMachine(deadUrl), timers }).deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{}') });
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.machine, BOX_ID);
    assert.equal(body.machineName, BOX_NAME);
    assert.equal(response.headers['retry-after'], '2');
    assert.deepEqual(hub.seen.results, [true], 'a connect failure is answered here, never by a local handler');
    assert.deepEqual(timers.pending(), [], 'the deadline timer is cleared on the failure path too');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
  }
});

// ---------------------------------------------------------------------------------------------
// "never throws" — an unwritable box header is still answered, never rejected
// ---------------------------------------------------------------------------------------------

S.test('a box response header the runtime refuses to write is refused, not thrown at the caller', async () => {
  const timers = plisten.timerHarness();
  // A "\u0000" in a header value is ERR_INVALID_CHAR for res.writeHead; a real box would have to
  // be malformed to produce it, so the injected fetch returns one directly.
  const badResponse = () => Promise.resolve({
    status: 200,
    headers: { 'content-type': 'application/octet-stream', etag: 'bad\u0000etag' },
    body: null,
  });
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine('http://127.0.0.1:1'), timers, fetchImpl: badResponse });
  const hub = await plisten.startHub(() => wire.deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts/att-1/content`);
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.detail, 'invalid_response_headers');
    assert.equal(body.machineName, BOX_NAME);
    assert.equal(response.headers['retry-after'], '2');
    assert.deepEqual(hub.seen.errors, [], 'the hook must resolve, never reject, out of its caller');
    assert.deepEqual(hub.seen.results, [true]);
  } finally {
    await plisten.stop(hub.server);
  }
});

// ---------------------------------------------------------------------------------------------
// The deadline, and a browser that goes away
// ---------------------------------------------------------------------------------------------
S.test('the injected headers deadline aborts the upstream fetch and answers 503 {detail:timeout}', async () => {
  const boxSeen = plisten.deferred();
  const boxAborted = plisten.deferred();
  const box = await plisten.startBox((req, res, state) => {
    state.abortSeen = false;
    req.on('aborted', () => { state.abortSeen = true; boxAborted.resolve(); });
    res.on('close', () => { if (!res.writableEnded) { state.abortSeen = true; boxAborted.resolve(); } });
    boxSeen.resolve();
    // Never answers: this box is the "headers never arrive" case.
  });
  const timers = plisten.timerHarness();
  const hub = await plisten.startHub(() => plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers }).deps);
  try {
    const clientPromise = plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts/att-1/content`);
    await boxSeen.promise;
    assert.deepEqual(timers.pending(), [30_000], 'one headers deadline, at exactly FORWARD_DEADLINE_MS');

    timers.fireAll(); // the deadline expires — no real time passes

    const response = await clientPromise;
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_slow', 'a stall is SLOW, not down');
    assert.equal(body.retryable, true);
    assert.equal(body.detail, 'timeout');
    assert.equal(body.machineName, BOX_NAME);
    assert.equal(response.headers['retry-after'], '2');

    await boxAborted.promise;
    assert.equal(box.state.abortSeen, true, 'the box must observe its request aborted');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('a client that destroys its request mid-upload aborts the upstream fetch at the box', async () => {
  const boxSawChunk = plisten.deferred();
  const boxAborted = plisten.deferred();
  const box = await plisten.startBox((req, res, state) => {
    state.abortSeen = false;
    state.bytes = 0;
    req.on('aborted', () => { state.abortSeen = true; boxAborted.resolve(); });
    res.on('close', () => { if (!res.writableEnded) { state.abortSeen = true; boxAborted.resolve(); } });
    req.on('data', (chunk) => { state.bytes += chunk.length; boxSawChunk.resolve(); });
    // Never answers: the client is the one that goes away.
  });
  const timers = plisten.timerHarness();
  const hub = await plisten.startHub(() => plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers }).deps);
  const total = 3 * 1024 * 1024;
  const clientReq = http.request(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts`, {
    method: 'POST',
    agent: false,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(total) },
  });
  clientReq.on('error', () => { /* expected: the client tears its own socket down mid-upload */ });
  try {
    clientReq.write(crypto.randomBytes(64 * 1024));
    await boxSawChunk.promise; // the bytes are on the wire, so the upstream request really started
    clientReq.destroy(); // the browser tab went away mid-upload

    await boxAborted.promise;
    assert.equal(box.state.abortSeen, true, 'the box must observe the upstream request aborted');
    assert.ok(box.state.bytes < total, 'the box must not have received the whole body');
    assert.deepEqual(hub.seen.errors, [], 'the hub must not throw out of the hook');
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

// ---------------------------------------------------------------------------------------------
// Meta — three concurrent 8 MiB uploads, one aborted mid-stream
// ---------------------------------------------------------------------------------------------

S.test('meta: 3 concurrent 8 MiB uploads with one client aborted — the other two land byte-identical', async () => {
  const SIZE = 8 * 1024 * 1024;
  const ids = ['r1', 'r2', 'r3'];
  const started = new Map(ids.map((id) => [id, plisten.deferred()]));
  const aborted = new Map(ids.map((id) => [id, plisten.deferred()]));
  const box = await plisten.startBox((req, res, state) => {
    const rid = new URL(req.url, 'http://box').searchParams.get('request_id');
    if (!state.per) state.per = {};
    const record = state.per[rid] = { bytes: 0, aborted: false, completed: false };
    req.on('aborted', () => { record.aborted = true; aborted.get(rid).resolve(); });
    res.on('close', () => {
      if (!res.writableEnded) { record.aborted = true; aborted.get(rid).resolve(); }
    });
    let digest = null;
    let size = 0;
    req.on('data', (chunk) => {
      record.bytes += chunk.length;
      size += chunk.length;
      digest = digest ? digest.update(chunk) : crypto.createHash('sha256').update(chunk);
      started.get(rid).resolve();
    });
    req.on('end', () => {
      record.completed = true;
      plisten.replyJson(res, 201, { ok: true, id: rid, size, sha256: digest ? digest.digest('hex') : plisten.sha256(Buffer.alloc(0)) });
    });
  });
  const timers = plisten.timerHarness();
  const hub = await plisten.startHub(() => plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers }).deps);

  const bodies = { r1: crypto.randomBytes(SIZE), r2: crypto.randomBytes(SIZE), r3: crypto.randomBytes(SIZE) };
  const upload = (rid) => plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts?request_id=${rid}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(SIZE) },
    body: bodies[rid],
  });

  const aborting = http.request(`${hub.url}/api/sessions/${SESSION_ID}/image-drafts?request_id=r3`, {
    method: 'POST',
    agent: false,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(SIZE) },
  });
  aborting.on('error', () => { /* expected: this client tears its own socket down mid-upload */ });

  try {
    const first = upload('r1');
    const second = upload('r2');
    aborting.write(bodies.r3.subarray(0, 128 * 1024));
    await started.get('r3').promise;
    aborting.destroy(); // the third upload is cut off mid-stream

    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    const landed1 = plisten.jsonOf(r1);
    const landed2 = plisten.jsonOf(r2);
    assert.equal(landed1.id, 'r1');
    assert.equal(landed2.id, 'r2');
    assert.equal(landed1.size, SIZE, 'upload 1 arrived whole');
    assert.equal(landed2.size, SIZE, 'upload 2 arrived whole');
    assert.equal(landed1.sha256, plisten.sha256(bodies.r1), 'upload 1 landed byte-identical');
    assert.equal(landed2.sha256, plisten.sha256(bodies.r2), 'upload 2 landed byte-identical');

    await aborted.get('r3').promise;
    assert.equal(box.state.per.r3.aborted, true, 'the aborted upload is observed aborted at the box');
    assert.equal(box.state.per.r3.completed, false, 'the aborted upload never completed on the box');
    assert.equal(box.state.per.r1.completed, true);
    assert.equal(box.state.per.r2.completed, true);
    assert.deepEqual(hub.seen.errors, []);

    // NOT asserted: the RSS-growth bound. A process-RSS delta around a 24 MiB loopback
    // burst is not deterministic under the shared test host (GC timing, other files in the same
    // process), so it would be a wall-clock/host verdict rather than a contract verdict. The
    // streaming contract itself is proven above: no buffering path exists in the forwarder — the
    // body goes out as Readable.toWeb(req) and back as Readable.fromWeb(response.body).
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

// Dispatch seam (api-prompts.js): the SYNCHRONOUS ownership predicate. A local id must take the
// local handler in the same tick (its body listeners attach before an `aborted` can be missed), so the
// dispatch line asks this first and only awaits the forwarder for a mirror id.
S.test('isMirrorSessionRequest: true only for a forwarded route on a mirror id, decided synchronously', () => {
  const catalog = {
    getMirrorSessionMachine: (id) => (id === 'm-1' ? { machineInstanceId: 'box-1', machineName: 'Box' } : null),
  };
  const req = (method) => ({ method });
  const url = (p) => new URL(`http://hub.test${p}`);
  assert.equal(S.forward.isMirrorSessionRequest(req('POST'), url('/api/sessions/m-1/image-drafts'), 'm-1', { catalog }), true);
  assert.equal(S.forward.isMirrorSessionRequest(req('GET'), url('/api/sessions/m-1/image-drafts/a/content'), 'm-1', { catalog }), true);
  assert.equal(S.forward.isMirrorSessionRequest(req('POST'), url('/api/sessions/l-1/image-drafts'), 'l-1', { catalog }), false);
  assert.equal(S.forward.isMirrorSessionRequest(req('POST'), url('/api/sessions/m-1/image-drafts/diagnostics'), 'm-1', { catalog }), false);
  assert.equal(S.forward.isMirrorSessionRequest(req('POST'), url('/api/sessions/m-1/park'), 'm-1', { catalog }), false);
});

// ---------------------------------------------------------------------------------------------
// The ROUTE-TABLE half of the canonical Conv read. lib/api/sessions.js's registration is
//
//   { method: 'GET', path: '/api/session/messages',
//     handler: (req, res, url) =>
//       remoteSessionForward.serveMirrorOrLocal(req, res, url, url.searchParams.get('id'), local) }
//
// This route is the ONE forwarded member whose session id is a QUERY parameter, so the whole wiring
// rests on that fourth argument being `url.searchParams.get('id')`. The behaviour of the seam itself
// (page shape, query rewriting, refusals) is pinned in tests/remote-session-messages-forward.test.js;
// what this test adds is that the REAL router dispatches the path to a handler that passes that value.
// ---------------------------------------------------------------------------------------------

S.test('wiring: the registered /api/session/messages handler hands its ?id= to serveMirrorOrLocal', async () => {
  // The route-table inspection lives in the integration tier on purpose: `api-router` is a classed
  // heavy module, so tests/ cannot require it (tier-placement lint).
  const apiSessions = require('../../../lib/api/sessions');
  const { dispatchApi, listRegisteredRoutes } = require('../../../lib/api-router');

  const localRuns = [];
  apiSessions.configure({
    _perfWrap: (name, fn) => (...args) => { localRuns.push(name); return fn(...args); },
    apiSessionMessages: (req, res, url) => { localRuns.push('apiSessionMessages'); void req; void res; void url; },
  });
  apiSessions.register();

  // (a) The registration is an exact GET on the fixed path — no path segment for the session id.
  const route = listRegisteredRoutes().find((entry) => entry.group === 'sessions' && entry.spec === '/api/session/messages');
  assert.deepEqual(route, { group: 'sessions', method: 'GET', kind: 'exact', spec: '/api/session/messages' });

  // (b) …and its handler is the seam call, with the query value as the encoded id. The seam is a
  //     property read on the shared module object at call time, so this stands in for the whole
  //     branch: if the registration passed a path segment, a constant, or `undefined`, this fails.
  const realServe = S.forward.serveMirrorOrLocal;
  const calls = [];
  S.forward.serveMirrorOrLocal = (req, res, url, encodedSessionId, localHandler, deps) => {
    calls.push({ method: req.method, pathname: url.pathname, encodedSessionId, localHandler, deps });
    return 'dispatched';
  };

  try {
    const round = async (pathWithQuery) => {
      const req = { method: 'GET', url: pathWithQuery, headers: {} };
      const res = { writeHead() {}, end() {} };
      const handled = await dispatchApi(req, res, new URL(pathWithQuery, 'http://hub.test'));
      return handled;
    };

    const mirrorPath = `/api/session/messages?id=${SESSION_ID}&limit=200`;
    assert.equal(await round(mirrorPath), true, 'the router reports the route as answered');

    const mirrorCall = calls[0];
    assert.ok(mirrorCall, 'the route reached the seam exactly once');
    assert.equal(mirrorCall.method, 'GET');
    assert.equal(mirrorCall.pathname, '/api/session/messages');
    assert.equal(mirrorCall.encodedSessionId, SESSION_ID, 'the id is the ?id= QUERY value — this route has no path segment');
    assert.equal(typeof mirrorCall.localHandler, 'function');

    // The local handler handed to the seam IS the perf-wrapped apiSessionMessages: the local path is
    // unchanged for a local id (the seam calls it in the same tick, which is why it must be the real
    // one and not a stub of the route's own).
    localRuns.length = 0;
    mirrorCall.localHandler({ method: 'GET' }, { writeHead() {}, end() {} }, new URL(mirrorPath, 'http://hub.test'), SESSION_ID);
    assert.deepEqual(localRuns, ['apiSessionMessages', 'apiSessionMessages'],
      'the perf op still wraps apiSessionMessages exactly as it did before');

    // A LOCAL or unclaimed id still reaches the seam with its own query value — the seam is what
    // decides, not the registration (it never inspects ids).
    await round('/api/session/messages?id=local-session-9');
    assert.equal(calls[1].encodedSessionId, 'local-session-9');
    await round('/api/session/messages?limit=50');
    assert.equal(calls[2].encodedSessionId, null, 'a missing id is handed over as null, which the seam reads as "not a mirror"');

    // A different verb on the same path is not this route.
    const before = calls.length;
    const probe = { method: 'POST', url: '/api/session/messages?id=' + SESSION_ID, headers: {} };
    assert.equal(await dispatchApi(probe, { writeHead() {}, end() {} }, new URL(probe.url, 'http://hub.test')), false);
    assert.equal(calls.length, before, 'POST /api/session/messages is nobody\'s route here');
  } finally {
    S.forward.serveMirrorOrLocal = realServe;
  }
});

S.test('a box-owned history-window GET is forwarded byte-faithfully, query minus token, local handler untouched', async () => {
  const payload = Buffer.from(JSON.stringify({ ok: true, rows: [{ row: 1 }], next: null }));
  const box = await plisten.startBox((req, res, state) => {
    state.url = req.url;
    state.headers = req.headers;
    state.method = req.method;
    plisten.collectBody(req).then((body) => {
      state.body = body;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(payload.length) });
      res.end(payload);
    });
  });
  const timers = plisten.timerHarness();
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers });
  const hub = await plisten.startServeHub(() => wire.deps);
  try {
    const query = 'version=2&direction=older&maxRows=250&maxBytes=262144&cols=196&token=HUBTOKEN';
    const response = await plisten.callHub(`${hub.url}/api/session/${SESSION_ID}/history-window?${query}`, {
      headers: { Authorization: 'Bearer hub-device-token', Cookie: 'ctm_token=HUBTOKEN' },
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.length, payload.length);
    assert.equal(plisten.sha256(response.body), plisten.sha256(payload), 'the box body comes back verbatim');
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(hub.seen.localCalls, 0, 'the local handler must never run for a mirror id');
    assert.equal(hub.seen.calls, 1);
    assert.equal(box.state.requests, 1);

    assert.equal(box.state.method, 'GET');
    assert.equal(box.state.body.length, 0, 'a GET carries no body upstream');
    assert.equal(box.state.headers.authorization, S.PEER_HEADERS.Authorization);
    assert.equal(box.state.headers['x-ctm-sync-peer'], S.PEER_HEADERS['X-CTM-Sync-Peer']);
    assert.equal(box.state.headers.cookie, undefined, 'the hub cookie must never be forwarded');

    assert.equal(wire.fetchCalls.length, 1);
    const target = new URL(String(wire.fetchCalls[0][0]));
    assert.equal(target.origin, box.url);
    const boxUrl = new URL(box.state.url, 'http://box');
    assert.equal(boxUrl.pathname, `/api/session/${SESSION_ID}/history-window`);
    assert.equal(boxUrl.searchParams.has('token'), false);
    assert.deepEqual([...boxUrl.searchParams.keys()], ['version', 'direction', 'maxRows', 'maxBytes', 'cols']);
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('box-owned scrollback and painted-rows GETs are forwarded with their own queries', async () => {
  const cases = [
    ['/scrollback?fromRow=0&count=50', '/scrollback'],
    ['/painted-rows?epoch=e&from=0&count=10', '/painted-rows'],
  ];
  for (const [search, pathname] of cases) {
    const payload = Buffer.from(JSON.stringify({ ok: true, path: pathname }));
    const box = await plisten.startBox((req, res, state) => {
      state.url = req.url;
      state.method = req.method;
      plisten.collectBody(req).then((body) => {
        state.body = body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(payload);
      });
    });
    const timers = plisten.timerHarness();
    const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers });
    const hub = await plisten.startServeHub(() => wire.deps);
    try {
      const response = await plisten.callHub(`${hub.url}/api/session/${SESSION_ID}${search}`);
      assert.equal(response.status, 200, `${pathname} status`);
      assert.equal(plisten.sha256(response.body), plisten.sha256(payload), `${pathname} body`);
      assert.equal(hub.seen.localCalls, 0, `${pathname} must not run the local handler`);
      assert.equal(box.state.method, 'GET');
      assert.equal(box.state.body.length, 0);
      const boxUrl = new URL(box.state.url, 'http://box');
      assert.equal(boxUrl.pathname, `/api/session/${SESSION_ID}${pathname}`);
      assert.deepEqual([...boxUrl.searchParams.keys()], [...new URL(`http://x${search}`).searchParams.keys()]);
      assert.deepEqual(hub.seen.errors, []);
    } finally {
      await plisten.stop(hub.server);
      await plisten.stop(box.server);
    }
  }
});

S.test('a local or unclaimed id runs the local handler SYNCHRONOUSLY with the raw encoded id and never calls fetch', async () => {
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine('http://127.0.0.1:1'), timers: plisten.timerHarness(), fetchImpl: plisten.forbiddenFetch() });
  const calls = [];
  let returned = false;
  let ranBeforeReturn = null;
  const sentinel = { handled: 'local' };
  const req = { method: 'GET', headers: {} };
  const res = { writeHead() {}, end() {} };
  const url = new URL('http://hub.test/api/session/local-9/history-window?version=2');
  const localHandler = (r, s, u, encodedId) => {
    ranBeforeReturn = !returned;
    calls.push({ req: r, res: s, url: u, encodedId });
    return sentinel;
  };

  const result = S.forward.serveMirrorOrLocal(req, res, url, 'local-9', localHandler, wire.deps);
  returned = true;

  assert.equal(result, sentinel, 'the local handler\'s return value is passed through');
  assert.equal(calls.length, 1, 'the local handler ran exactly once');
  assert.equal(ranBeforeReturn, true, 'it ran in the SAME tick, before serveMirrorOrLocal returned');
  assert.equal(calls[0].req, req);
  assert.equal(calls[0].res, res);
  assert.equal(calls[0].url, url);
  assert.equal(calls[0].encodedId, 'local-9', 'the RAW path segment is handed to the local handler');
  assert.equal(wire.fetchCalls.length, 0, 'fetch is never called for a local id');
});

S.test('a malformed (undecodable) id falls through to the local handler, which owns its 4xx', async () => {
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine('http://127.0.0.1:1'), timers: plisten.timerHarness(), fetchImpl: plisten.forbiddenFetch() });
  const calls = [];
  const req = { method: 'GET', headers: {} };
  const res = { writeHead() {}, end() {} };
  const url = new URL('http://hub.test/api/session/%E0%A4%A/history-window');
  const localHandler = (r, s, u, encodedId) => { calls.push(encodedId); return 'local'; };

  const result = S.forward.serveMirrorOrLocal(req, res, url, '%E0%A4%A', localHandler, wire.deps);

  assert.equal(result, 'local');
  assert.deepEqual(calls, ['%E0%A4%A'], 'the local handler sees the raw segment it must 4xx on');
  assert.equal(wire.fetchCalls.length, 0);
});

S.test('an unreachable machine refuses a forwarded history read 503 machine_unreachable, local handler untouched', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const timers = plisten.timerHarness();
  const machine = { ...plisten.reachableMachine(box.url), health: 'unreachable' };
  const wire = plisten.hubDeps({ machine, timers, fetchImpl: plisten.forbiddenFetch() });
  const hub = await plisten.startServeHub(() => wire.deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/session/${SESSION_ID}/history-window?version=2&token=HUBTOKEN`);
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.machine, BOX_ID);
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(wire.fetchCalls.length, 0);
    assert.equal(box.state.requests, 0);
    assert.equal(hub.seen.localCalls, 0, 'a down box must not fall through to the local handler');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('only the three SINGULAR box-history GETs are forwarded routes', () => {
  assert.equal(S.forward.isForwardedSessionRoute('GET', '/api/session/x/history-window'), true);
  assert.equal(S.forward.isForwardedSessionRoute('GET', '/api/session/x/scrollback'), true);
  assert.equal(S.forward.isForwardedSessionRoute('GET', '/api/session/x/painted-rows'), true);
  assert.equal(S.forward.isForwardedSessionRoute('POST', '/api/session/x/history-window'), false);
  assert.equal(S.forward.isForwardedSessionRoute('GET', '/api/sessions/x/history-window'), false);
  assert.equal(S.forward.isForwardedSessionRoute('GET', '/api/session/x/history-window/extra'), false);
});

// ---------------------------------------------------------------------------------------------
// The three child-transcript routes of a BOX-owned (mirror) session are
// answered by the box — the transcript and the native runtime live there, and the hub holds no row
// for a mirror id. The two review GETs go through lib/remote-session-forward.js like the
// history-window family above; "Clear N finished" (workers/retire) carries its ids in the BODY, so
// lib/api/sessions.js hands it to the catalog's body-keyed forwarder instead.
// ---------------------------------------------------------------------------------------------

S.test('a box-owned native-subagents review GET is forwarded with its cursor query minus token, local handler untouched', async () => {
  const cases = [
    [200, { ok: true, items: [{ id: 'child-1' }], nextCursor: null }],
    [404, { ok: false, code: 'child_not_found' }],
    [409, { ok: false, code: 'cursor_mismatch' }],
  ];
  for (const [status, payload] of cases) {
    const box = await plisten.startBox((req, res, state) => {
      state.url = req.url;
      state.method = req.method;
      state.headers = req.headers;
      plisten.collectBody(req).then((body) => {
        state.body = body;
        plisten.replyJson(res, status, payload);
      });
    });
    const timers = plisten.timerHarness();
    const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers });
    const noLocal = () => { throw new Error('the local handler must never run for a mirror id'); };
    const hub = await plisten.startHub(() => wire.deps, noLocal);
    try {
      const response = await plisten.callHub(
        `${hub.url}/api/sessions/${SESSION_ID}/native-subagents/claude%3Aabc/messages?limit=50&cursor=c1&token=HUBTOKEN`,
        { headers: { Authorization: 'Bearer hub-device-token', Cookie: 'ctm_token=HUBTOKEN' } },
      );
      assert.equal(response.status, status, 'the box status is returned verbatim');
      assert.deepEqual(plisten.jsonOf(response), payload, 'the box body passes through verbatim');
      assert.deepEqual(hub.seen.results, [true]);
      assert.deepEqual(hub.seen.flowingBefore, [null], 'the forwarder never read the request stream');
      assert.equal(box.state.requests, 1);
      assert.equal(box.state.method, 'GET', 'the verb crosses unchanged');
      assert.equal(box.state.body.length, 0, 'a GET carries no body upstream');
      assert.equal(box.state.headers.authorization, S.PEER_HEADERS.Authorization, 'the peer credential is the only authorization');
      assert.equal(box.state.headers.cookie, undefined, 'the hub cookie must never be forwarded');

      assert.equal(wire.fetchCalls.length, 1);
      const boxUrl = new URL(box.state.url, 'http://box');
      assert.equal(boxUrl.pathname, `/api/sessions/${SESSION_ID}/native-subagents/claude%3Aabc/messages`);
      assert.equal(boxUrl.searchParams.has('token'), false, 'the hub token is stripped');
      assert.deepEqual([...boxUrl.searchParams.keys()], ['limit', 'cursor'], 'the cursor query crosses intact');
      assert.deepEqual(timers.pending(), []);
      assert.deepEqual(hub.seen.errors, []);
    } finally {
      await plisten.stop(hub.server);
      await plisten.stop(box.server);
    }
  }
});

// =============================================================================================
// The CLOSED box session: the catalog misses, the URL names the owner, the forwarder
// honours it.
//
// The failure this repairs: a box session that is CLOSED has left the box's live session list, so
// `getMirrorSessionMachine` answers null on the hub and the hub ran its LOCAL image handler (404
// `session_image_not_found`) instead of streaming the bytes that exist only on the box. The
// fixture below is exactly that state: the injected catalog MISSES the id, and the machine registry
// knows the box the URL names.
//
// Everything after the resolution — the health refusals, the peer credential, `buildTargetUrl`
// (which strips `machine`) and `streamForward` — is the UNCHANGED code path the live-mirror case above
// already covers.
// =============================================================================================

const HINT_SID = 'sess-1';
const HINT_OWNER_ID = 'box-a';
const HINT_OWNER_NAME = 'Box A';
const HINT_OTHER_ID = 'box-b';
const HINT_OTHER_NAME = 'Box B';
const HINT_LOCAL_ID = 'box-serving';
const HINT_NAME = `${'a'.repeat(64)}.webp`;
const HINT_IMAGE_PATH = `/api/sessions/${HINT_SID}/images/${HINT_NAME}`;

/**
 * A hub wired for the CLOSED-session shape: the catalog misses the id, `machineRowForMirror` answers
 * only for ids the registry knows (an unknown id is a row miss, never a dial), and this hub's own
 * instance id is injected (never read from the process identity in a test).
 *
 * @param {{boxUrl: string, urls?: Record<string,string>, localInstanceId?: string, health?: string,
 *          registered?: string[], mirror?: object|null, timers?: object}} opts
 */
function hintDeps({
  boxUrl,
  urls = {},
  localInstanceId = HINT_LOCAL_ID,
  health = 'reachable',
  registered = [HINT_OWNER_ID],
  mirror = null,
  timers = plisten.timerHarness(),
} = {}) {
  const fetchCalls = [];
  const rows = new Map(registered.map((id) => [id, {
    instanceId: id,
    displayName: id === HINT_OTHER_ID ? HINT_OTHER_NAME : HINT_OWNER_NAME,
    url: urls[id] || boxUrl,
    health,
    enabled: true,
  }]));
  return {
    timers,
    fetchCalls,
    deps: {
      catalog: {
        // The CLOSED session is not in the live catalog (this is the whole bug).
        getMirrorSessionMachine: () => mirror,
        machineRowForMirror: (m) => rows.get(String((m && m.machineInstanceId) || '')) || null,
      },
      localInstanceId,
      buildPeerControlHeaders: () => S.PEER_HEADERS,
      fetchImpl: (...args) => { fetchCalls.push(args); return globalThis.fetch(...args); },
      env: {},
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    },
  };
}

/** The local image handler's real refusal, so "the local handler ran" is unambiguous in the assertions. */
function localImageNotFound(res) {
  plisten.replyJson(res, 404, { ok: false, code: 'session_image_not_found', error: 'Image is not referenced by this session' });
}

const noLocalHandler = () => { throw new Error('the local image handler must never run for a hinted owner'); };

S.test('a CLOSED session image GET/HEAD (catalog miss + ?machine=) streams from the hinted box, which never sees machine', async () => {
  const webp = Buffer.concat([Buffer.from('52494646', 'hex'), crypto.randomBytes(2048)]);
  const seen = [];
  const box = await plisten.startBox((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, {
      'Content-Type': 'image/webp',
      'Content-Length': String(webp.length),
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    res.end(req.method === 'HEAD' ? undefined : webp);
  });
  const wire = hintDeps({ boxUrl: box.url });
  const hub = await plisten.startHub(() => wire.deps, noLocalHandler);
  try {
    const got = await plisten.callHub(`${hub.url}${HINT_IMAGE_PATH}?machine=${HINT_OWNER_ID}`);
    assert.equal(got.status, 200);
    assert.equal(plisten.sha256(got.body), plisten.sha256(webp), 'the bytes are the box’s, byte-identical');
    assert.equal(got.headers['content-type'], 'image/webp');
    assert.equal(got.headers['cache-control'], 'private, max-age=31536000, immutable');

    // Second half: the client's HEAD probe is forwarded too (both members exist because the
    // method match is exact).
    const head = await plisten.callHub(`${hub.url}${HINT_IMAGE_PATH}?machine=${HINT_OWNER_ID}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers['content-type'], 'image/webp');

    assert.deepEqual(hub.seen.results, [true, true], 'both requests were answered by the forwarder');
    assert.equal(wire.fetchCalls.length, 2, 'the hub dialled the box for each');
    // The hint is a hub-side routing decision — the box re-authorises against its own manifests,
    // and `machine` is in STRIPPED_QUERY_PARAMS, so it must not appear in the forwarded URL.
    assert.deepEqual(seen, [`GET ${HINT_IMAGE_PATH}`, `HEAD ${HINT_IMAGE_PATH}`]);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('an unregistered hint and this hub’s own id both stay local (404), and nothing is dialled', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const cases = [
    ['unknown machine', `?machine=box-unknown`, HINT_LOCAL_ID],
    ['no machine query', '', HINT_LOCAL_ID],
    ['local machine query', `?machine=${HINT_LOCAL_ID}`, HINT_LOCAL_ID],
  ];
  for (const [label, query, localInstanceId] of cases) {
    const wire = hintDeps({ boxUrl: box.url, localInstanceId, timers: plisten.timerHarness() });
    const hub = await plisten.startHub(() => wire.deps, (req, res) => localImageNotFound(res));
    try {
      const response = await plisten.callHub(`${hub.url}${HINT_IMAGE_PATH}${query}`);
      assert.equal(response.status, 404, `${label} ${query || '(no hint)'} must be the local answer`);
      assert.equal(plisten.jsonOf(response).code, 'session_image_not_found');
      assert.deepEqual(hub.seen.results, [false], `${label}: the forwarder declined`);
      assert.equal(wire.fetchCalls.length, 0, `${label}: nothing may be dialled`);
      assert.equal(box.state.requests, 0, `${label}: the box must see nothing`);
      assert.deepEqual(hub.seen.errors, []);
    } finally {
      await plisten.stop(hub.server);
    }
  }
  await plisten.stop(box.server);
});

S.test('a CATALOG hit still wins over the hint (the live case is unchanged)', async () => {
  const fromOwner = Buffer.from('owner-bytes');
  const fromOther = Buffer.from('catalog-owner-bytes');
  const boxOwner = await plisten.startBox((req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': String(fromOwner.length) });
    res.end(fromOwner);
  });
  const boxOther = await plisten.startBox((req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': String(fromOther.length) });
    res.end(fromOther);
  });
  const mirror = { machineInstanceId: HINT_OTHER_ID, machineName: HINT_OTHER_NAME, health: 'reachable', source: 'catalog', at: 0 };
  const wire = hintDeps({
    boxUrl: boxOwner.url,
    urls: { [HINT_OTHER_ID]: boxOther.url },
    registered: [HINT_OWNER_ID, HINT_OTHER_ID],
    mirror,
  });
  const hub = await plisten.startHub(() => wire.deps, noLocalHandler);
  try {
    const got = await plisten.callHub(`${hub.url}${HINT_IMAGE_PATH}?machine=${HINT_OWNER_ID}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.toString('utf8'), fromOther.toString('utf8'), 'the CATALOG owner served it, not the hint');
    assert.equal(boxOther.state.requests, 1);
    assert.equal(boxOwner.state.requests, 0, 'a stale hint must never override a live catalog row');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(boxOwner.server);
    await plisten.stop(boxOther.server);
  }
});

S.test('a non-hint forwarded route with a catalog miss stays local even when it carries machine=', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const wire = hintDeps({ boxUrl: box.url });
  const sid = `${HINT_SID}-scrollback`;
  const hub = await plisten.startServeHub(() => wire.deps, (req, res) => localImageNotFound(res));
  try {
    const response = await plisten.callHub(`${hub.url}/api/session/${sid}/scrollback?machine=${HINT_OWNER_ID}`);
    assert.equal(response.status, 404);
    assert.equal(hub.seen.localCalls, 1, 'the local handler ran');
    assert.equal(wire.fetchCalls.length, 0, 'a non-hint route never reads the hint');
    assert.equal(box.state.requests, 0);
    // …and the contrast, same deps: the image read DOES forward (the hint is read there).
    const hinted = new URL(`${HINT_IMAGE_PATH}?machine=${HINT_OWNER_ID}`, 'http://hub');
    assert.equal(S.forward.isMirrorSessionRequest({ method: 'GET' }, hinted, HINT_SID, wire.deps), true);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('a hinted owner whose registry row is unreachable is the forwarder’s honest 503, never a local serve', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const wire = hintDeps({ boxUrl: box.url, health: 'unreachable', timers: plisten.timerHarness() });
  const hub = await plisten.startHub(() => wire.deps, noLocalHandler);
  try {
    const response = await plisten.callHub(`${hub.url}${HINT_IMAGE_PATH}?machine=${HINT_OWNER_ID}`);
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.machine, HINT_OWNER_ID, 'the refusal names the hinted owner');
    assert.equal(body.machineName, HINT_OWNER_NAME);
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(wire.fetchCalls.length, 0, 'a down box is never dialled');
    assert.equal(box.state.requests, 0);
    assert.deepEqual(hub.seen.results, [true], 'the request was answered here');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

// meta: the forwarder multiplexes; it must never mix two clients' streams. 20 hinted GETs of two
// DIFFERENT images are in flight at once through ONE hub and ONE box, and each answer is compared to
// its own bytes by sha256 — a cross-wired or truncated stream fails on identity, not on length alone.
S.test('meta: 20 concurrent hinted GETs of two different images each return their own exact bytes', async () => {
  const nameA = `${'b'.repeat(64)}.webp`;
  const nameB = `${'c'.repeat(64)}.png`;
  const bytesA = Buffer.concat([Buffer.from('52494646', 'hex'), crypto.randomBytes(3072)]);
  const bytesB = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(5120)]);
  const box = await plisten.startBox((req, res) => {
    const name = new URL(req.url, 'http://box').pathname.split('/').pop();
    const bytes = name === nameA ? bytesA : bytesB;
    res.writeHead(200, { 'Content-Type': name === nameA ? 'image/webp' : 'image/png', 'Content-Length': String(bytes.length) });
    res.end(bytes);
  });
  const timers = plisten.timerHarness();
  const wire = hintDeps({ boxUrl: box.url, timers });
  const hub = await plisten.startHub(() => wire.deps, noLocalHandler);
  try {
    const requests = [];
    for (let i = 0; i < 20; i += 1) {
      const name = i % 2 === 0 ? nameA : nameB;
      requests.push(plisten.callHub(`${hub.url}/api/sessions/${HINT_SID}/images/${name}?machine=${HINT_OWNER_ID}`)
        .then((response) => ({ name, response })));
    }
    const results = await Promise.all(requests);
    assert.equal(results.length, 20);
    for (const { name, response } of results) {
      assert.equal(response.status, 200, `${name} must be served`);
      assert.equal(
        plisten.sha256(response.body),
        plisten.sha256(name === nameA ? bytesA : bytesB),
        `${name} came back wrong — the forwarder mixed or truncated a stream`,
      );
    }
    assert.equal(box.state.requests, 20);
    assert.deepEqual(hub.seen.results, new Array(20).fill(true), 'every request was forwarded');
    assert.deepEqual(timers.pending(), []);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});
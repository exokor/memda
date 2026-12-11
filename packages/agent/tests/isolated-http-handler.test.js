'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { runIsolatedHttpHandler } = require('../lib/isolated-http-handler');
const { proxyModelAdminApi, isRemoteModelAdminRoute } = require('../lib/model-admin-proxy');

function responseRecorder() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; },
    end(chunk = '') { this.body += String(chunk); },
  };
}

test('isolated HTTP handler preserves method, URL, body, status, and content type, and resolves a JSON body as a parsed object, not re-escaped by the IPC envelope', async () => {
  const response = await runIsolatedHttpHandler(async (req, res, url) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString('utf8');
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ method: req.method, path: url.pathname, body }));
    return true;
  }, {
    method: 'POST',
    path: '/api/models/test?mode=one',
    headers: { 'content-type': 'application/json' },
    body: '{"ok":true}',
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.headers['content-type'], 'application/json');
  assert.deepEqual(response.body, { method: 'POST', path: '/api/models/test', body: '{"ok":true}' });
});

test('isolated HTTP handler resolves a text/plain body as a string, unparsed', async () => {
  const response = await runIsolatedHttpHandler((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('{"looks":"like json but is not treated as such"}');
    return true;
  }, { method: 'GET', path: '/api/models/test' });

  assert.equal(response.headers['content-type'], 'text/plain');
  assert.equal(typeof response.body, 'string');
  assert.equal(response.body, '{"looks":"like json but is not treated as such"}');
});

test('isolated HTTP handler falls back to the raw string when a JSON content-type body does not parse', async () => {
  const response = await runIsolatedHttpHandler((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('not actually json');
    return true;
  }, { method: 'GET', path: '/api/models/test' });

  assert.equal(response.headers['content-type'], 'application/json');
  assert.equal(typeof response.body, 'string');
  assert.equal(response.body, 'not actually json');
});

test('isolated HTTP handler rejects oversized responses before returning them', async () => {
  await assert.rejects(
    runIsolatedHttpHandler((_req, res) => {
      res.end('x'.repeat(65));
      return true;
    }, {}, { maxResponseBytes: 64 }),
    { code: 'MEMDA_HTTP_RESPONSE_TOO_LARGE' },
  );
});

test('model admin proxy reserves query service for reads and owner for mutations', async () => {
  const calls = [];
  const brainService = {
    async readApi(operation, payload) {
      calls.push({ lane: 'read', operation, payload });
      return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"lane":"read"}' };
    },
    async writeBrain(method, args) {
      calls.push({ lane: 'owner', method, payload: args[0] });
      return { statusCode: 202, headers: { 'content-type': 'application/json' }, body: '{"lane":"owner"}' };
    },
  };

  const getResponse = responseRecorder();
  await proxyModelAdminApi(
    Object.assign(Readable.from([]), { method: 'GET', headers: {} }),
    getResponse,
    new URL('http://localhost/api/models/providers'),
    { brainService },
  );
  assert.equal(getResponse.statusCode, 200);
  assert.equal(calls[0].lane, 'read');
  assert.equal(calls[0].operation, 'modelAdminRequest');

  const postRequest = Readable.from(['{"enabled":true}']);
  postRequest.method = 'POST';
  postRequest.headers = { 'content-type': 'application/json' };
  const postResponse = responseRecorder();
  await proxyModelAdminApi(
    postRequest,
    postResponse,
    new URL('http://localhost/api/models/providers/test'),
    { brainService },
  );
  assert.equal(postResponse.statusCode, 202);
  assert.equal(calls[1].lane, 'owner');
  assert.equal(calls[1].method, 'modelAdminRequest');
  assert.equal(calls[1].payload.body, '{"enabled":true}');
});

test('model admin proxy sends only the two remote POST operations to the background transport', async () => {
  assert.equal(isRemoteModelAdminRoute('POST', '/api/models/test-connection'), true);
  assert.equal(isRemoteModelAdminRoute('POST', '/api/models/facts/sync'), true);
  assert.equal(isRemoteModelAdminRoute('GET', '/api/models/facts/sync'), false);
  assert.equal(isRemoteModelAdminRoute('POST', '/api/models/providers'), false);

  const calls = [];
  const remote = async (payload, options) => {
    calls.push({ payload, options });
    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: { ok: true, remote: true } };
  };
  const owner = { async writeBrain() { assert.fail('remote model-admin POST must not use the owner'); } };
  const request = Readable.from(['{"instance_id":"stored"}']);
  request.method = 'POST';
  request.headers = { 'content-type': 'application/json' };
  const response = responseRecorder();
  await proxyModelAdminApi(request, response, new URL('http://localhost/api/models/test-connection'), {
    brainService: owner,
    requestModelAdminRemote: remote,
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { ok: true, remote: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.path, '/api/models/test-connection');
  assert.deepEqual(calls[0].options, { timeoutMs: 60_000, priority: 'interactive' });
});

test('model admin proxy routes the MEASURED delegate-prefs GET to the background transport, and only that one', async () => {
  // A delegate-prefs GET carrying a non-empty `routing_job` is network-bound (it resolves
  // the rule against CTM's route listing) and must not ride the brain read pool. The predicate reads
  // the query from a URL or a (pathname, search) pair; the base GET stays on the read pool.
  assert.equal(isRemoteModelAdminRoute('GET', '/api/models/delegate-prefs', '?agent=claude&routing_job=%7B%7D'), true);
  assert.equal(isRemoteModelAdminRoute('GET', new URL('http://x/api/models/delegate-prefs?agent=claude&routing_job=%7B%7D')), true);
  // The whole `path?query` as one string is the same question, not "no query".
  assert.equal(isRemoteModelAdminRoute('GET', '/api/models/delegate-prefs?agent=claude&routing_job=%7B%7D'), true);
  assert.equal(isRemoteModelAdminRoute('GET', '/api/models/delegate-prefs?agent=claude'), false);
  assert.equal(isRemoteModelAdminRoute('GET', new URL('http://x/api/models/delegate-prefs?agent=claude')), false);
  assert.equal(isRemoteModelAdminRoute('GET', '/api/models/delegate-prefs', '?routing_job='), false);
  assert.equal(isRemoteModelAdminRoute('GET', '/api/models/delegate-prefs'), false);
  assert.equal(isRemoteModelAdminRoute('POST', '/api/models/delegate-prefs'), false);

  const calls = [];
  const remote = async (payload, options) => {
    calls.push({ payload, options });
    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"remote":true}' };
  };
  const rejectPool = { async readApi() { assert.fail('the measured GET must not use the brain read pool'); } };
  const request = Object.assign(Readable.from([]), { method: 'GET', headers: {} });
  const response = responseRecorder();
  await proxyModelAdminApi(request, response,
    new URL('http://localhost/api/models/delegate-prefs?agent=claude&routing_job=%7B%7D'),
    { brainService: rejectPool, requestModelAdminRemote: remote });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { remote: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.path, '/api/models/delegate-prefs?agent=claude&routing_job=%7B%7D');
  assert.deepEqual(calls[0].options, { timeoutMs: 60_000, priority: 'interactive' });

  // The base GET (no routing_job) is untouched: it still rides the read pool.
  const reads = [];
  const pool = { async readApi(operation, payload) { reads.push(payload.path); return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"pool":true}' }; } };
  const baseResponse = responseRecorder();
  await proxyModelAdminApi(Object.assign(Readable.from([]), { method: 'GET', headers: {} }), baseResponse,
    new URL('http://localhost/api/models/delegate-prefs?agent=claude'),
    { brainService: pool, requestModelAdminRemote: remote });
  assert.equal(baseResponse.statusCode, 200);
  assert.deepEqual(reads, ['/api/models/delegate-prefs?agent=claude']);
  assert.equal(calls.length, 1, 'the base GET never reaches the remote transport');
});

test('model admin proxy writeResponse serializes an object body to JSON, the isolated handler handing back a parsed body', async () => {
  const brainService = {
    async readApi() {
      return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: { lane: 'read', truncated: true } };
    },
  };
  const res = responseRecorder();
  await proxyModelAdminApi(
    Object.assign(Readable.from([]), { method: 'GET', headers: {} }),
    res,
    new URL('http://localhost/api/models/registry'),
    { brainService },
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { lane: 'read', truncated: true });
});

test('model admin proxy returns typed 503 when the query service is unavailable', async () => {
  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = {};
  const res = responseRecorder();
  await proxyModelAdminApi(req, res, new URL('http://localhost/api/models'), {
    brainService: {
      async readApi() {
        const error = new Error('query service unavailable');
        error.code = 'MEMDA_QUERY_SERVICE_UNAVAILABLE';
        error.retryAfterMs = 500;
        throw error;
      },
    },
  });
  assert.equal(res.statusCode, 503);
  assert.equal(JSON.parse(res.body).code, 'MEMDA_QUERY_SERVICE_UNAVAILABLE');
});

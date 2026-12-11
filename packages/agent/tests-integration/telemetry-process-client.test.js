'use strict';

// lib/telemetry-process-client.js is now a GENERIC transport seam.
// The one plugin caller that used the route-scoped behavior moved out of core
// (its route/transport contract is covered by that plugin's own tests); what stays
// here is the seam itself — proxy() options (maxRequestBytes, forwardHeaders,
// forwardClientAddress, refuse) and the unchanged behavior of the built-in
// telemetry routes.
//
// Everything below drives a REAL child process. The options tests use a generated
// echo worker (written under the OS tempdir, never in the repo) so they can assert
// exactly what crossed the IPC boundary; the built-in-route test uses the real
// workers/telemetry-worker.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TelemetryProcessClient } = require('../lib/telemetry-process-client');

const INGEST_PATH = '/api/memda/telemetry/ingest';

// A worker that never touches a database: it echoes back the exact IPC payload it
// received, so the assertions are about the TRANSPORT, not about any handler.
const ECHO_WORKER = `
process.on('message', (message) => {
  if (!message || message.type !== 'request') return;
  const payload = message.payload || {};
  const seen = {
    method: payload.method,
    path: payload.path,
    headers: payload.headers || {},
    clientAddress: Object.prototype.hasOwnProperty.call(payload, 'clientAddress') ? payload.clientAddress : null,
    bodyBytes: payload.body ? Buffer.from(payload.body, 'base64').length : 0,
  };
  process.send({
    type: 'response',
    requestId: message.requestId,
    result: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(seen) },
    metrics: { resultBytes: 0 },
  });
});
process.send({ type: 'ready', status: {} });
`;

function echoWorker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-echo-'));
  const workerPath = path.join(dir, 'echo-worker.js');
  fs.writeFileSync(workerPath, ECHO_WORKER);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return workerPath;
}

function buildClient(workerPath, extraEnv = {}) {
  return new TelemetryProcessClient({ workerPath, env: { ...process.env, ...extraEnv } });
}

// A minimal request/response pair: proxy() reads method/headers/socket and streams
// data/end, so an EventEmitter is a faithful stand-in for the real IncomingMessage.
function proxyCall(client, options = {}) {
  const { method = 'GET', path: requestPath = '/x', headers = {}, body = '', remoteAddress, abort } = options;
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  req.socket = remoteAddress === undefined ? undefined : { remoteAddress };
  req.destroy = () => {};
  const res = {
    statusCode: 0,
    headersSent: false,
    headers: {},
    // `status` is a readable alias for the SAME field writeHead set, so an
    // assertion can never compare against a property nothing ever wrote.
    get status() { return this.statusCode; },
    writeHead(status, responseHeaders) {
      this.statusCode = status;
      this.headersSent = true;
      this.headers = {};
      for (const [name, value] of Object.entries(responseHeaders || {})) {
        this.headers[String(name).toLowerCase()] = value;
      }
    },
    end(payload) {
      const text = payload === undefined || payload === null ? '' : String(payload);
      this.body = text;
      try { this.json = JSON.parse(text); } catch { this.json = null; }
      if (this.onEnd) this.onEnd();
    },
  };
  const settled = new Promise((resolve) => { res.onEnd = resolve; });
  const claimed = client.proxy(req, res, new URL(`http://127.0.0.1${requestPath}`), options.proxyOptions);
  assert.equal(claimed, true, 'proxy() must claim the request');
  if (abort) {
    req.emit('error', abort);
    return settled.then(() => res);
  }
  if (body) req.emit('data', Buffer.from(body));
  req.emit('end');
  return settled.then(() => res);
}

test('proxy() by default forwards the four base headers and NO clientAddress', async (t) => {
  const client = buildClient(echoWorker(t));
  t.after(() => client.close());
  const res = await proxyCall(client, {
    method: 'POST',
    path: '/api/memda/telemetry/ingest',
    headers: { 'content-type': 'application/json', origin: 'https://x.test', 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '1.2.3.4', 'user-agent': 'ua', 'fly-client-ip': '5.6.7.8' },
    body: '{}',
    remoteAddress: '198.51.100.7',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json.headers).sort(), ['content-type', 'origin', 'x-forwarded-for', 'x-real-ip']);
  assert.equal(res.json.clientAddress, null, 'the TCP peer is not forwarded unless asked');
});

test('proxy() options: maxRequestBytes refuses over-cap bodies BEFORE the IPC hop', async (t) => {
  const client = buildClient(echoWorker(t));
  t.after(() => client.close());
  assert.equal(client.child, null, 'fixture sanity: no child yet');

  const refuse = (res, status, code) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: code }));
  };
  const refused = await proxyCall(client, {
    method: 'POST',
    path: '/views',
    headers: { 'content-type': 'application/json' },
    body: 'x'.repeat(2048),
    proxyOptions: { maxRequestBytes: 1024, refuse },
  });
  assert.equal(refused.status, 413);
  assert.deepEqual(refused.json, { error: 'payload_too_large' });
  assert.equal(client.child, null, 'an over-cap body must be refused before any child is forked');
});

test('proxy() options: forwardHeaders adds headers on top of the base set', async (t) => {
  const client = buildClient(echoWorker(t));
  t.after(() => client.close());
  const res = await proxyCall(client, {
    method: 'POST',
    path: '/views',
    headers: { 'content-type': 'application/json', origin: 'https://memda.sh', 'user-agent': 'Mozilla/5.0', 'fly-client-ip': '9.9.9.9' },
    body: '{}',
    proxyOptions: { forwardHeaders: ['user-agent', 'fly-client-ip'] },
  });
  assert.equal(res.json.headers['user-agent'], 'Mozilla/5.0');
  assert.equal(res.json.headers['fly-client-ip'], '9.9.9.9');
  assert.equal(res.json.headers.origin, 'https://memda.sh', 'the base headers are never replaced');
});

test('proxy() options: forwardClientAddress carries the observed TCP peer', async (t) => {
  const client = buildClient(echoWorker(t));
  t.after(() => client.close());
  const res = await proxyCall(client, {
    method: 'GET',
    path: '/views',
    headers: {},
    remoteAddress: '203.0.113.77',
    proxyOptions: { forwardClientAddress: true },
  });
  assert.equal(res.json.clientAddress, '203.0.113.77');
});

test('proxy() options: refuse() answers a dead child and an aborted upload with sanitized bodies', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-dead-'));
  const workerPath = path.join(dir, 'dead-worker.js');
  fs.writeFileSync(workerPath, 'process.exit(7);\n');
  const client = new TelemetryProcessClient({ workerPath });
  t.after(async () => { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const refuse = (res, status, code) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: code }));
  };
  const failed = await proxyCall(client, {
    method: 'POST',
    path: '/views',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    proxyOptions: { refuse },
  });
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.json, { error: 'unavailable' });
  assert.equal(failed.body.includes('MEMDA_TELEMETRY'), false);
  assert.equal(failed.body.includes('exited'), false);
  assert.equal(failed.body.includes(dir), false, 'no filesystem detail may cross the boundary');

  const aborted = await proxyCall(client, {
    method: 'POST',
    path: '/views',
    headers: { 'content-type': 'application/json' },
    abort: new Error(`ECONNRESET while reading ${dir}/telemetry.db`),
    proxyOptions: { refuse },
  });
  assert.equal(aborted.status, 400);
  assert.deepEqual(aborted.json, { error: 'invalid_payload' });
  assert.equal(aborted.body.includes('ECONNRESET'), false);
  assert.equal(aborted.body.includes(dir), false);
});

test('without options the built-in telemetry routes keep their 2 MiB bound and error shape', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-process-'));
  const client = buildClient(null, { MEMDA_DATA_DIR: dataDir, MEMDA_TELEMETRY_SERVER: '1' });
  t.after(async () => { await client.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const ingestBody = {
    id: 'proxy-limit-check',
    v: '1.0.0',
    os: 'test',
    node: process.version,
    events: [{ e: 'telemetry_proxy_limit', m: { pad: 'y'.repeat(4096) }, t: Date.now() }],
  };
  const accepted = await proxyCall(client, {
    method: 'POST',
    path: INGEST_PATH,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ingestBody),
    remoteAddress: '203.0.113.32',
  });
  assert.equal(accepted.status, 200);
  assert.equal(JSON.parse(accepted.body).received, 1);

  const tooLarge = await proxyCall(client, {
    method: 'POST',
    path: INGEST_PATH,
    headers: { 'content-type': 'application/json' },
    body: `{"pad":"${'z'.repeat(2 * 1024 * 1024 + 16)}"}`,
    remoteAddress: '203.0.113.32',
  });
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(tooLarge.json, { error: 'Telemetry request exceeds 2 MiB' });
});

test('telemetry database requests execute in the isolated process', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-process-'));
  // The read routes require the admin secret (503 without one, 401 for a wrong key).
  const client = buildClient(null, { MEMDA_DATA_DIR: dataDir, MEMDA_TELEMETRY_SERVER: '1', MEMDA_TELEMETRY_SECRET: 'process-test-secret' });
  t.after(async () => { await client.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const ingestBody = {
    id: 'isolated-install',
    v: '1.0.0',
    os: 'test',
    node: process.version,
    events: [{ e: 'isolated_event', m: { ok: true }, t: Date.now() }],
  };
  const ingest = await client.request({
    method: 'POST',
    path: '/api/memda/telemetry/ingest',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(ingestBody)).toString('base64'),
  });
  assert.equal(ingest.status, 200);
  assert.equal(JSON.parse(ingest.body).received, 1);

  const summary = await client.request({
    method: 'GET',
    path: '/api/memda/telemetry/summary?key=process-test-secret&days=1',
    headers: {},
    body: '',
  });
  assert.equal(summary.status, 200);
  const parsed = JSON.parse(summary.body);
  assert.equal(parsed.data.total_events, 1);
  assert.equal(parsed.data.total_installs, 1);
  const status = client.getStatus();
  assert.ok(status.pid > 0);
  assert.ok(status.rssBytes > 0);
  for (const field of ['handlerMs', 'encodeMs', 'transferMs', 'decodeMs']) {
    assert.equal(typeof status.lastSerialization[field], 'number', `${field} must be measured`);
  }
  assert.equal(status.lastSerialization.legacyWire, false);
});

test('telemetry startup is deadline-bounded and reaps a never-ready process', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-never-ready-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, 'setInterval(() => {}, 1000);\n');
  // One-sided race: the fixture worker only spins an interval and never posts
  // {type:'ready'}, so only this startup deadline can settle start().
  const client = new TelemetryProcessClient({ workerPath, startupTimeoutMs: 100 /* timing-keep: one-sided — the never-ready fixture worker cannot post ready, so only this startup deadline settles start() */ });
  t.after(async () => { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await assert.rejects(client.start(), (error) => error.code === 'MEMDA_TELEMETRY_START_TIMEOUT');
  assert.equal(client.getStatus().pid, null);
  assert.equal(client.getStatus().ready, false);
});

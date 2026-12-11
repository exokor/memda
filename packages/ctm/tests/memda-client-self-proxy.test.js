'use strict';

// Self-proxy loop guard (self-connect storm): CTM proxies /api/models* + /api/memda* + /mcp to the
// agent (Memda) port. When that port IS CTM's own listening port the proxied request re-enters CTM's
// router and is proxied again, one socket per hop, until the box's ephemeral ports are exhausted.
//
// These are the request-time halves of the fix (the config-time half — MEMDA_PORT == CTM_PORT logs
// one line and marks the bridge disabled — lives in lib/server-config.js and is covered by the
// integration test alongside this file):
//   * upstream port == CTM's own port            -> 508, no socket opened
//   * upstream port == the port the request came in on (ephemeral bind) -> 508, no socket opened
//   * incoming request already carrying the hop header                  -> 508, not forwarded
//   * a distinct upstream port (control)                                -> forwarded, header stamped
//
// No real port is bound: http.request is intercepted and counted.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const memdaClient = require('../lib/memda-client');

// Invented ports; CTM_PORT is set for this file in before() so lib/memda-client.js's own-port
// resolution (strFlag('CTM_PORT') || '3456') sees them. 3456/3457 are never used in tests.
const OWN_PORT = 7490;
const ARRIVAL_PORT = 7495;
const AGENT_PORT = 7491;

function responseRecorder() {
  const res = {
    status: 0,
    headers: null,
    body: '',
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers || null;
      res.headersSent = true;
      return res;
    },
    end(body) {
      res.body = body === undefined || body === null ? '' : String(body);
      res.writableEnded = true;
      return res;
    },
  };
  return res;
}

function requestStub({ localPort = 0, url = '/api/models/pricing', method = 'GET', headers = {} } = {}) {
  return {
    method,
    url,
    headers,
    socket: { localPort },
    // proxyHttp() pipes the INBOUND request into the upstream one; the stub never carries a body.
    pipe() {},
  };
}

function interceptDial() {
  const original = http.request;
  const calls = [];
  http.request = (options, onResponse) => {
    calls.push({ options, onResponse });
    const fake = new EventEmitter();
    fake.setTimeout = () => fake;
    fake.write = () => true;
    fake.end = () => {};
    fake.destroy = () => {};
    return fake;
  };
  return {
    calls,
    restore() { http.request = original; },
  };
}

const _savedPort = process.env.CTM_PORT;

test.before(() => {
  process.env.CTM_PORT = String(OWN_PORT);
});

test.after(() => {
  if (_savedPort === undefined) delete process.env.CTM_PORT;
  else process.env.CTM_PORT = _savedPort;
});

test('proxyHttp refuses a proxy whose upstream port is CTM\'s own port: 508, no socket opened', async () => {
  const dial = interceptDial();
  try {
    const res = responseRecorder();
    const handled = await memdaClient.proxyHttp(requestStub({ localPort: OWN_PORT }), res, { port: OWN_PORT });
    assert.equal(handled, true);
    assert.equal(res.status, 508);
    assert.deepEqual(JSON.parse(res.body), {
      error: 'agent_self_proxy',
      code: 'CTM_MEMDA_SELF_PROXY',
      reason: 'port_self',
    });
    assert.equal(dial.calls.length, 0, 'a self-proxied request must never open a socket');
  } finally {
    dial.restore();
  }
});

test('proxyHttp refuses a proxy to the port the request arrived on (ephemeral CTM bind)', async () => {
  const dial = interceptDial();
  try {
    const res = responseRecorder();
    // OWN_PORT (7490) != ARRIVAL_PORT (7495): only the socket's own local port can catch this one.
    await memdaClient.proxyHttp(requestStub({ localPort: ARRIVAL_PORT }), res, { port: ARRIVAL_PORT });
    assert.equal(res.status, 508);
    assert.equal(JSON.parse(res.body).reason, 'port_self');
    assert.equal(dial.calls.length, 0);
  } finally {
    dial.restore();
  }
});

test('proxyHttp refuses an incoming request that already carries the hop header', async () => {
  const dial = interceptDial();
  try {
    const res = responseRecorder();
    const req = requestStub({ localPort: OWN_PORT, headers: { 'x-ctm-proxy-hop': '1' } });
    await memdaClient.proxyHttp(req, res, { port: AGENT_PORT });
    assert.equal(res.status, 508);
    assert.equal(JSON.parse(res.body).reason, 'hop_header');
    assert.equal(dial.calls.length, 0, 'a request CTM already proxied is never forwarded again');
  } finally {
    dial.restore();
  }
});

test('proxyHttp forwards to a distinct upstream port and stamps the hop header (control)', async () => {
  const dial = interceptDial();
  try {
    const res = responseRecorder();
    const req = requestStub({ localPort: OWN_PORT });
    const pending = memdaClient.proxyHttp(req, res, { port: AGENT_PORT });
    void pending; // never settles: the intercepted dial has no response side
    assert.equal(dial.calls.length, 1);
    assert.equal(dial.calls[0].options.host, '127.0.0.1');
    assert.equal(dial.calls[0].options.port, AGENT_PORT);
    assert.equal(dial.calls[0].options.headers['x-ctm-proxy-hop'], '1');
    assert.equal(res.headersSent, false, 'a legitimately forwarded request does not get a 508');
  } finally {
    dial.restore();
  }
});

test('requestJson fails fast instead of dialing CTM\'s own port', async () => {
  const dial = interceptDial();
  try {
    await assert.rejects(
      () => memdaClient.requestJson('/api/models/pricing', { port: OWN_PORT }),
      (err) => {
        assert.equal(err.code, 'CTM_MEMDA_SELF_PROXY');
        return true;
      },
    );
    assert.equal(dial.calls.length, 0);
  } finally {
    dial.restore();
  }
});

test('requestSse fails fast instead of dialing CTM\'s own port', async () => {
  const dial = interceptDial();
  try {
    await assert.rejects(
      () => memdaClient.requestSse('/api/models/stream', { port: OWN_PORT }),
      (err) => {
        assert.equal(err.code, 'CTM_MEMDA_SELF_PROXY');
        return true;
      },
    );
    assert.equal(dial.calls.length, 0);
  } finally {
    dial.restore();
  }
});

test('requestJson still dials a distinct port (control)', async () => {
  const dial = interceptDial();
  try {
    const pending = memdaClient.requestJson('/api/models/pricing', { port: AGENT_PORT });
    void pending; // the intercepted dial never answers; this asserts the guard did not fire
    assert.equal(dial.calls.length, 1);
    assert.equal(dial.calls[0].options.port, AGENT_PORT);
  } finally {
    dial.restore();
  }
});

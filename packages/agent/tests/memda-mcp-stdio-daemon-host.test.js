'use strict';

// Flowback: the stdio MCP client has ONE dial target, MEMDA_DAEMON_HOST. It is not
// MEMDA_HOST — that is the daemon's BIND address (packages/agent/server.js binds its listener on it),
// and a bind address such as 0.0.0.0/:: is never a dial target. Mirrors the destination's
// packages/agent/bin/memda-mcp-stdio.js (MEMDA_DAEMON_HOST, declared in its feature manifest
// as "distinct from the MEMDA_HOST bind address").
//
// The client is required in-process through its exported seam (bin/memda-mcp-stdio.js runs its
// proxy body only as the entry point), so these assertions drive the real resolution and the
// real header builder instead of a copy of them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CLIENT_PATH = path.join(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
const TOUCHED = ['MEMDA_DAEMON_HOST', 'MEMDA_HOST', 'MEMDA_API_TOKEN'];
const TOKEN = 'test-bearer-token';

// Env is set per assertion and restored in `finally` — never at module top level.
function withEnv(values, fn) {
  const saved = new Map(TOUCHED.map((name) => [name, process.env[name]]));
  for (const name of TOUCHED) delete process.env[name];
  for (const [name, value] of Object.entries(values)) process.env[name] = value;
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('MEMDA_DAEMON_HOST is the dial target and a non-loopback target never carries the runtime bearer', () => {
  const { daemonHostname, daemonRequestParts } = require('../bin/memda-mcp-stdio.js');
  withEnv({ MEMDA_DAEMON_HOST: '10.0.0.5', MEMDA_API_TOKEN: TOKEN }, () => {
    assert.equal(daemonHostname(), '10.0.0.5');
    const parts = daemonRequestParts({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(parts.hostname, '10.0.0.5', 'the /mcp POST goes to the daemon target');
    assert.equal(parts.headers.Authorization, undefined, 'the bearer only rides a loopback target');
  });
});

test('with no MEMDA_DAEMON_HOST the client dials loopback and attaches the runtime bearer', () => {
  const { daemonHostname, daemonRequestParts } = require('../bin/memda-mcp-stdio.js');
  withEnv({ MEMDA_API_TOKEN: TOKEN }, () => {
    assert.equal(daemonHostname(), '127.0.0.1');
    const parts = daemonRequestParts({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(parts.hostname, '127.0.0.1');
    assert.equal(parts.headers.Authorization, `Bearer ${TOKEN}`);
  });
});

test('MEMDA_HOST alone is a bind address and is never dialled', () => {
  const { daemonHostname, daemonRequestParts } = require('../bin/memda-mcp-stdio.js');
  withEnv({ MEMDA_HOST: '0.0.0.0', MEMDA_API_TOKEN: TOKEN }, () => {
    assert.equal(daemonHostname(), '127.0.0.1', '0.0.0.0 is a bind address, not a connect target');
    assert.equal(daemonRequestParts({}).hostname, '127.0.0.1');
  });
});

test('no dial site in the client reads MEMDA_HOST', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(CLIENT_PATH));
  assert.equal(
    /process\.env\.MEMDA_HOST\b/.test(source),
    false,
    'every dial site resolves through daemonHostname() (MEMDA_DAEMON_HOST); MEMDA_HOST stays the daemon bind address',
  );
  assert.equal(
    (source.match(/process\.env\.MEMDA_DAEMON_HOST/g) || []).length,
    1,
    'the MEMDA_DAEMON_HOST read is the single daemonHostname() resolution',
  );
});

// ── the writing-check timeout ──────────────────────
// The proxy's per-request transport deadline travels to the daemon as `x-memda-deadline-at`
// (epoch ms = this request's start + the resolved transport deadline - the 1,500 ms reply margin), so
// the daemon can drop a tools/call whose caller has already given up and fit the writing check
// into the budget that is left. Both the header and the timeout error are built from the SAME
// request start, which is what makes the daemon's `late_ms` and the proxy's own timeout agree.

/** A node:http double that records the request options and answers an empty JSON-RPC result. */
function fakeDaemonHttp(sent) {
  return {
    request(options, onResponse) {
      sent.push(options);
      const handlers = {};
      const res = {
        statusCode: 200,
        setEncoding() {},
        on(event, cb) { handlers[event] = cb; return res; },
        once() { return res; },
        destroy() {},
      };
      const req = {
        on(event, cb) { handlers[`req:${event}`] = cb; return req; },
        end() {
          onResponse(res);
          queueMicrotask(() => handlers.end && handlers.end());
          return req;
        },
        destroy() {},
      };
      return req;
    },
  };
}

test('the one request builder puts the absolute deadline on the daemon POST', () => {
  const { daemonRequestParts } = require('../bin/memda-mcp-stdio.js');
  const withDeadline = daemonRequestParts({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 1700000028500);
  assert.equal(withDeadline.headers['x-memda-deadline-at'], '1700000028500');
  const withoutDeadline = daemonRequestParts({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal('x-memda-deadline-at' in withoutDeadline.headers, false, 'a non-finite deadline is never sent');
});

test('_sendDaemonMessage sends x-memda-deadline-at = startedAt + timeoutMs - 1500', async () => {
  require('../bin/memda-mcp-stdio.js'); // the entry loads the part AND its init (the proxy body is inert)
  const S = require('../bin/memda-mcp-stdio/state');
  const breaker = require('../bin/memda-mcp-stdio/parts/01-daemon-breaker');
  const sent = [];
  const savedHttp = S.http;
  S.http = fakeDaemonHttp(sent);
  const startedAt = 1700000000000;
  try {
    const reply = await breaker._sendDaemonMessage(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { timeoutMs: 30000, kind: 'MCP', noun: 'request', label: 'tools/list', startedAt },
    );
    assert.equal(reply, null, 'a 202/empty body is a no-content reply, not a failure');
  } finally {
    S.http = savedHttp;
  }

  assert.equal(sent.length, 1, 'exactly one POST');
  assert.equal(sent[0].path, '/mcp');
  assert.equal(sent[0].port, S.resolveMemdaPort(process.env), 'the daemon port is resolved through _memdaPort()');
  assert.equal(sent[0].timeout, 30000, 'the request keeps its own transport deadline');
  assert.equal(sent[0].headers['x-memda-deadline-at'], String(startedAt + 30000 - 1500));
  assert.equal(breaker._deadlineAtFor(startedAt, 30000), startedAt + 30000 - 1500, 'one definition of the deadline');
});

test('the timeout error carries the same start and deadline the header did', async () => {
  require('../bin/memda-mcp-stdio.js');
  const S = require('../bin/memda-mcp-stdio/state');
  const breaker = require('../bin/memda-mcp-stdio/parts/01-daemon-breaker');
  const sent = [];
  const savedHttp = S.http;
  // This double never answers: the request's own 'timeout' listener is the only way out.
  S.http = {
    request(options) {
      sent.push(options);
      const handlers = {};
      const req = {
        on(event, cb) { handlers[event] = cb; return req; },
        end() {
          queueMicrotask(() => handlers.timeout && handlers.timeout());
          return req;
        },
        destroy() {},
      };
      return req;
    },
  };
  const startedAt = 1700000000000;
  let error = null;
  try {
    await breaker._sendDaemonMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memda_writing_check' } },
      { timeoutMs: 30000, kind: 'MCP', noun: 'request', label: 'tools/call:memda_writing_check', startedAt },
    );
  } catch (err) {
    error = err;
  } finally {
    S.http = savedHttp;
  }

  assert.ok(error, 'the abandoned request rejects');
  assert.equal(error.code, 'MEMDA_MCP_PROXY_TIMEOUT');
  assert.equal(error.timeoutMs, 30000);
  assert.equal(error.startedAt, startedAt, 'the timeout names the request start the deadline was built from');
  assert.equal(
    sent[0].headers['x-memda-deadline-at'],
    String(error.startedAt + error.timeoutMs - 1500),
    'the header and the timeout error agree on the deadline',
  );
});


test('memda_writing_pack has its own proxy deadline, not the 30 s fallback', () => {
  // A memo/doc voice pack can run far longer than the 30 s fallback, so it gets its own deadline.
  // The deadline is 300 s: the 240 s first-index wait
  // (lib/ai-shingle-index.js INDEX_WAIT_MS) + the pack phases + grace (init/01.js).
  require('../bin/memda-mcp-stdio.js'); // the entry loads its init (the proxy body is inert)
  const { TOOL_PROXY_TIMEOUTS_MS } = require('../bin/memda-mcp-stdio/state');
  assert.equal(TOOL_PROXY_TIMEOUTS_MS.memda_writing_pack, 300000);
});

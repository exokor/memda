'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  createRequestTerminalizer,
  getHttpRequestDiagnostics,
  resetHttpRequestDiagnosticsForTests,
} = require('../lib/http-request-terminalizer');

function fakeResponse({ headersSent = false, writableEnded = false, destroyed = false } = {}) {
  return {
    headersSent,
    writableEnded,
    destroyed,
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      this.headersSent = true;
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    },
    end(body = '') { this.body += String(body); this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  };
}

function fakeRequest() {
  const req = new EventEmitter();
  req.aborted = false;
  req.destroyed = false;
  return req;
}

function contract() {
  return { runForeground(_route, handler) { return handler(); } };
}

beforeEach(() => resetHttpRequestDiagnosticsForTests());

test('synchronous route throws become a sanitized terminal 500', async () => {
  const incidents = [];
  const dispatch = createRequestTerminalizer({ foregroundContract: contract(), recordIncident: (event) => incidents.push(event) });
  const req = fakeRequest();
  const res = fakeResponse();

  await dispatch(req, res, 'http.POST.mcp', () => { throw Object.assign(new Error('private detail'), { code: 'TEST_FAILURE' }); });

  assert.equal(res.statusCode, 500);
  assert.equal(res.writableEnded, true);
  assert.doesNotMatch(res.body, /private detail/);
  const parsed = JSON.parse(res.body);
  assert.equal(parsed.error, 'Internal server error');
  assert.match(parsed.correlation_id, /^[a-f0-9-]+$/);
  assert.deepEqual(incidents.map(({ route_class, response_phase, error_code }) => ({ route_class, response_phase, error_code })), [{
    route_class: 'mcp',
    response_phase: 'before_headers',
    error_code: 'TEST_FAILURE',
  }]);
});

test('rejection after headers destroys the socket without a second write', async () => {
  const dispatch = createRequestTerminalizer({ foregroundContract: contract() });
  const res = fakeResponse({ headersSent: true });
  await dispatch(fakeRequest(), res, 'http.GET.health', async () => { throw new Error('late failure'); });
  assert.equal(res.destroyed, true);
  assert.equal(res.writableEnded, false);
  assert.equal(res.body, '');
  assert.equal(getHttpRequestDiagnostics().unfinished_responses_total, 1);
});

test('aborted and already-ended responses are never written twice', async () => {
  const dispatch = createRequestTerminalizer({ foregroundContract: contract() });
  const aborted = fakeRequest();
  aborted.aborted = true;
  const abortedRes = fakeResponse();
  await dispatch(aborted, abortedRes, 'http.GET.status', () => Promise.reject(new Error('aborted')));
  assert.equal(abortedRes.writableEnded, false);

  const ended = fakeResponse({ writableEnded: true });
  await dispatch(fakeRequest(), ended, 'http.GET.status', () => Promise.reject(new Error('ended')));
  assert.equal(ended.body, '');
  assert.equal(ended.destroyed, false);
});

test('dispatch catches rejected handlers without emitting unhandledRejection', async () => {
  const seen = [];
  const onUnhandled = (error) => seen.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    const dispatch = createRequestTerminalizer({ foregroundContract: contract() });
    await dispatch(fakeRequest(), fakeResponse(), 'http.GET.test', () => Promise.reject(new Error('caught')));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

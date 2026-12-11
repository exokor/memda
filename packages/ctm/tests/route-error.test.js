'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

function responseStub() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = { ...headers };
    },
    end(body) {
      this.body = String(body || '');
      this.writableEnded = true;
    },
  };
}

function recordingSink() {
  const reports = [];
  return {
    reports,
    report(scope, error, details) {
      reports.push({ scope, error, details });
      return { first: reports.length === 1, count: reports.length };
    },
  };
}

test('routeError reports and writes a server error exactly once per response', () => {
  const { routeError } = require('../lib/route-error');
  const sink = recordingSink();
  const res = responseStub();
  const error = Object.assign(new Error('database exploded'), { code: 'SQLITE_IOERR_WRITE' });

  routeError(res, 'GET /api/prompts', error, { sink });
  routeError(res, 'GET /api/prompts', error, { sink });

  assert.equal(sink.reports.length, 1);
  assert.equal(sink.reports[0].scope, 'route:GET /api/prompts');
  assert.equal(res.statusCode, 500);
  assert.deepEqual(JSON.parse(res.body), {
    error: 'database exploded',
    code: 'SQLITE_IOERR_WRITE',
  });
});

test('routeError counts the same Error once for each distinct response', () => {
  const { routeError } = require('../lib/route-error');
  const sink = recordingSink();
  const error = new Error('shared worker rejection');

  routeError(responseStub(), 'GET /api/prompts', error, { sink });
  routeError(responseStub(), 'GET /api/prompts', error, { sink });

  assert.equal(sink.reports.length, 2);
});

test('routeError maps BUSY and LOCKED failures to retryable 503 responses', () => {
  const { routeError } = require('../lib/route-error');
  for (const code of ['SQLITE_BUSY', 'SQLITE_LOCKED']) {
    const sink = recordingSink();
    const res = responseStub();
    routeError(res, 'GET /api/settings', Object.assign(new Error('database is locked'), { code }), { sink });
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Retry-After'], '1');
    assert.equal(JSON.parse(res.body).code, code);
    assert.equal(sink.reports.length, 1);
  }
});

test('routeError maps request-control unavailability to the shared deferred contract', () => {
  const { routeError } = require('../lib/route-error');
  const res = responseStub();
  routeError(
    res,
    'GET /api/prompts/:id',
    Object.assign(new Error('Interactive control read unavailable'), {
      code: 'CTM_REQUEST_CONTROL_UNAVAILABLE',
    }),
    { sink: recordingSink() },
  );
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Retry-After'], '1');
  assert.deepEqual(JSON.parse(res.body), {
    error: 'temporarily_unavailable',
    code: 'CTM_REQUEST_CONTROL_UNAVAILABLE',
    deferred: true,
    retry: true,
    message: 'Interactive control read unavailable',
  });
});

test('routeError requires route-owned validation tagging for a 4xx response', () => {
  const { routeError, tagRouteValidationError } = require('../lib/route-error');
  const validationRes = responseStub();
  const validationError = tagRouteValidationError(new SyntaxError('Unexpected token'), {
    code: 'INVALID_BODY',
    error: 'invalid_body',
    status: 400,
  });
  routeError(validationRes, 'POST /api/reviews', validationError, { sink: recordingSink(), status: 400 });
  assert.equal(validationRes.statusCode, 400);
  assert.deepEqual(JSON.parse(validationRes.body), {
    error: 'invalid_body',
    code: 'INVALID_BODY',
    message: 'Unexpected token',
  });

  for (const error of [
    new SyntaxError('server JSON corruption'),
    Object.assign(new TypeError('bad internal argument'), { code: 'ERR_INVALID_ARG_TYPE' }),
    Object.assign(new Error('write failed'), { statusCode: 400 }),
  ]) {
    const serverRes = responseStub();
    routeError(serverRes, 'PUT /api/settings', error, {
      sink: recordingSink(),
      status: 400,
    });
    assert.equal(serverRes.statusCode, 500);
  }
});

test('routeError preserves stable legacy identifiers and adds exception diagnostics', () => {
  const { routeError } = require('../lib/route-error');
  const res = responseStub();

  routeError(res, 'POST /api/desktop/convert', Object.assign(new Error('fork write failed'), {
    code: 'SQLITE_IOERR_WRITE',
  }), {
    sink: recordingSink(),
    payload: {
      error: 'convert_failed',
      code: 'CONVERT_FAILED',
      retryable: false,
    },
  });

  assert.deepEqual(JSON.parse(res.body), {
    error: 'convert_failed',
    code: 'CONVERT_FAILED',
    retryable: false,
    message: 'fork write failed',
    exceptionCode: 'SQLITE_IOERR_WRITE',
  });
});

test('routeError supports visible degraded-success payloads while still reporting', () => {
  const { routeError } = require('../lib/route-error');
  const sink = recordingSink();
  const res = responseStub();
  routeError(res, 'GET /api/patterns', new Error('read failed'), {
    sink,
    status: 200,
    payload: { patterns: [], degraded: true },
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), {
    patterns: [],
    degraded: true,
    error: 'read failed',
    code: 'route_error',
  });
  assert.equal(sink.reports.length, 1);
});

test('shared SQLite classifier recognizes BUSY, LOCKED, missing relations, and duplicate schema objects', () => {
  const { classifySqliteError } = require('../lib/sqlite-driver');
  assert.equal(classifySqliteError(Object.assign(new Error('database is busy'), { code: 'SQLITE_BUSY' })), 'sqlite_busy');
  assert.equal(classifySqliteError(Object.assign(new Error('database table is locked'), { code: 'SQLITE_LOCKED' })), 'sqlite_busy');
  assert.equal(classifySqliteError(new Error('no such table: settings')), 'sqlite_missing_relation');
  assert.equal(classifySqliteError(new Error('duplicate column name: model')), 'sqlite_schema_exists');
  assert.equal(classifySqliteError(new Error('index idx_x already exists')), 'sqlite_schema_exists');
});

// A DB-owner request the
// client could not serve within its wait budget -- timed out, worker recycled, or request
// expired -- is a transient inability, not an internal fault, so every one maps to 503.
test('responseStatus maps each DB-owner-unavailable code to 503', () => {
  const { responseStatus } = require('../lib/route-error');
  for (const code of [
    'CTM_DB_OWNER_REQUEST_TIMEOUT',
    'CTM_DB_OWNER_ISOLATION_RECYCLED',
    'CTM_DB_OWNER_REQUEST_EXPIRED',
  ]) {
    assert.equal(responseStatus(Object.assign(new Error('x'), { code }), 400), 503, code);
    // The untagged relative is still 500: only these codes are the temporary-inability class.
    assert.equal(responseStatus(new Error('unrelated internal fault'), 400), 500, `${code} sanity`);
  }
});

// The 503 carries the retry hint, and the tagged code reaches the JSON body.
test('routeError writes 503 with Retry-After: 1 for a DB-owner wait timeout', () => {
  const { routeError } = require('../lib/route-error');
  const res = responseStub();
  routeError(
    res,
    'PUT /api/queue-draft/:id',
    Object.assign(new Error('DB owner worker request timed out: runDbMutation'), {
      code: 'CTM_DB_OWNER_REQUEST_TIMEOUT',
    }),
    { sink: recordingSink() },
  );
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Retry-After'], '1');
  assert.equal(JSON.parse(res.body).code, 'CTM_DB_OWNER_REQUEST_TIMEOUT');
});

// Recycled/expired: the sibling worker-unavailable codes share the retryable contract.
test('routeError writes 503 + Retry-After for recycled and expired DB-owner codes', () => {
  const { routeError } = require('../lib/route-error');
  for (const code of ['CTM_DB_OWNER_ISOLATION_RECYCLED', 'CTM_DB_OWNER_REQUEST_EXPIRED']) {
    const res = responseStub();
    routeError(res, 'POST /api/memda-draft', Object.assign(new Error('worker gone'), { code }), { sink: recordingSink() });
    assert.equal(res.statusCode, 503, code);
    assert.equal(res.headers['Retry-After'], '1', code);
  }
});

// A caller-supplied Retry-After must survive (a default is only supplied when none was set).
test('routeError does not add its own Retry-After when the response already has one', () => {
  const { routeError } = require('../lib/route-error');
  const res = responseStub();
  res.getHeader = (name) => (String(name).toLowerCase() === 'retry-after' ? '7' : undefined);
  routeError(
    res,
    'PUT /api/settings',
    Object.assign(new Error('DB owner worker request timed out: runDbMutation'), {
      code: 'CTM_DB_OWNER_REQUEST_TIMEOUT',
    }),
    { sink: recordingSink() },
  );
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Retry-After'], undefined, 'the pre-set value is not clobbered with the default');
});

// The client-side tag that
// responseStatus reads. No worker is spawned -- the constructor starts none -- and the request's
// own setTimeout is mocked, so the timeout fires deterministically while the fake worker stays
// silent. The message is unchanged (callers and the integration suite match on it).
test('a DB-owner wait timeout rejects with code CTM_DB_OWNER_REQUEST_TIMEOUT', async (t) => {
  const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = createDbOwnerWorkerClient({
    dbPath: '/tmp/ctm-route-error-ac2c.db',
    logger: { warn() {}, log() {}, error() {} },
    errorSink: { report() {} },
  });
  client._ready = true;
  client._worker = { postMessage() {}, terminate() {} };

  const promise = client.request('runDbMutation', { action: 'setSetting' }, { timeoutMs: 30_000, priority: 'high' });
  const observed = promise.then(() => null, (error) => error);
  // Let request() get past its `await start()` hop and arm the timeout before the clock moves.
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(30_000);

  const error = await observed;
  assert.ok(error instanceof Error, 'the request rejects on timeout');
  assert.equal(error.code, 'CTM_DB_OWNER_REQUEST_TIMEOUT');
  assert.equal(error.message, 'DB owner worker request timed out: runDbMutation');
});

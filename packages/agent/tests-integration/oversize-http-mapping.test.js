'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { apiReadErrorBody, apiReadErrorStatus } = require('../api-memda');
const { proxyModelAdminApi } = require('../lib/model-admin-proxy');

const TOO_LARGE_CODES = [
  'MEMDA_QUERY_RESULT_TOO_LARGE',
  'MEMDA_WORKER_RESULT_TOO_LARGE',
  'MEMDA_HTTP_RESPONSE_TOO_LARGE',
];

function responseCapture() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers || {};
    },
    end(body) {
      this.body = String(body || '');
    },
  };
}

test('api-memda maps every oversized read code to a structured 413', () => {
  for (const code of TOO_LARGE_CODES) {
    const error = Object.assign(new Error('too large'), {
      code,
      op: 'listSkills',
      resultBytes: 2_000_000,
      maxResultBytes: 1_048_576,
    });
    assert.equal(apiReadErrorStatus(error), 413);
    assert.deepEqual(apiReadErrorBody(error), {
      error: 'too large',
      code,
      op: 'listSkills',
      resultBytes: 2_000_000,
      maxResultBytes: 1_048_576,
    });
  }
  assert.equal(apiReadErrorStatus(Object.assign(new Error('unknown'), { code: 'UNKNOWN' })), 500);
});

test('model-admin proxy preserves oversized details and leaves unknown errors at 500', async () => {
  for (const code of TOO_LARGE_CODES) {
    const req = Readable.from([]);
    req.method = 'GET';
    req.headers = {};
    const res = responseCapture();
    await proxyModelAdminApi(req, res, new URL('http://localhost/api/models'), {
      brainService: {
        readApi() {
          throw Object.assign(new Error('too large'), {
            code,
            op: 'modelAdminRequest',
            resultBytes: 3_000_000,
            maxResultBytes: 1_048_576,
          });
        },
      },
    });
    assert.equal(res.statusCode, 413);
    assert.deepEqual(JSON.parse(res.body), {
      error: 'too large',
      code,
      op: 'modelAdminRequest',
      resultBytes: 3_000_000,
      maxResultBytes: 1_048_576,
    });
  }

  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = {};
  const res = responseCapture();
  await proxyModelAdminApi(req, res, new URL('http://localhost/api/models'), {
    brainService: { readApi() { throw new Error('unknown'); } },
  });
  assert.equal(res.statusCode, 500);
});

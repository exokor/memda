'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const api = require('../api-prompts');

function responseCapture() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers || {};
      this.headersSent = true;
    },
    end(body) {
      this.body = body ? String(body) : '';
    },
  };
}

test.afterEach(() => {
  api.setPromptsListOffThread(null);
});

test('cold prompt-list degradation preserves the exact retryable 503 contract', async () => {
  api.setPromptsListOffThread(async () => null);
  const res = responseCapture();

  await api.handlePromptApi(
    { method: 'GET' },
    res,
    new URL('http://localhost/api/prompts'),
  );

  assert.equal(res.status, 503);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.equal(res.headers['Retry-After'], '1');
  assert.deepEqual(JSON.parse(res.body), { deferred: true, retry: true });
});

test('an unavailable prompt-list reader uses the same contract', async () => {
  const res = responseCapture();

  await api.handlePromptApi(
    { method: 'GET' },
    res,
    new URL('http://localhost/api/prompts'),
  );

  assert.equal(res.status, 503);
  assert.equal(res.headers['Retry-After'], '1');
  assert.deepEqual(JSON.parse(res.body), { deferred: true, retry: true });
});

test('a warm degraded prompt list serves identical stale rows with an explicit header', async () => {
  const rows = [{ id: 7, title: 'last good prompt' }];
  api.setPromptsListOffThread(async () => ({ rows, stale: true }));
  const res = responseCapture();

  await api.handlePromptApi(
    { method: 'GET' },
    res,
    new URL('http://localhost/api/prompts?search=worker'),
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers['X-CTM-Stale'], '1');
  assert.deepEqual(JSON.parse(res.body), rows);
});

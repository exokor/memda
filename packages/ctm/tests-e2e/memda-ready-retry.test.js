'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  createMemdaUnavailableError,
  isRetriableMemdaReadyError,
  parseRetryDelays,
  retryMemdaReadyRequest,
} = require('../lib/memda-ready-retry');

function refusedError() {
  const err = new Error('connect ECONNREFUSED 127.0.0.1:3457');
  err.code = 'ECONNREFUSED';
  return err;
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function getText(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.end();
  });
}

test('parseRetryDelays accepts comma-separated millisecond delays', () => {
  assert.deepEqual(parseRetryDelays('1, 2, 3'), [1, 2, 3]);
  assert.deepEqual(parseRetryDelays('', [9]), [9]);
  assert.deepEqual(parseRetryDelays('bad', [9]), [9]);
});

test('isRetriableMemdaReadyError recognizes local readiness failures only', () => {
  assert.equal(isRetriableMemdaReadyError(refusedError()), true);
  assert.equal(isRetriableMemdaReadyError(createMemdaUnavailableError('starting', { status: 503 })), true);

  const provider = new Error('provider failed');
  provider.code = 'AI_PROVIDER_ERROR';
  provider.providerError = { title: 'Provider failed' };
  assert.equal(isRetriableMemdaReadyError(provider), false);

  const streamedReset = refusedError();
  streamedReset.memdaStreamStarted = true;
  assert.equal(isRetriableMemdaReadyError(streamedReset), false);
});

test('retryMemdaReadyRequest retries ECONNREFUSED before surfacing failure', async () => {
  let calls = 0;
  const retries = [];
  const result = await retryMemdaReadyRequest(async () => {
    calls += 1;
    if (calls === 1) throw refusedError();
    return 'ok';
  }, {
    delaysMs: [1],
    onRetry: (info) => retries.push(info),
  });

  assert.equal(result, 'ok');
  assert.equal(calls, 2);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].attempt, 1);
  assert.equal(retries[0].nextAttempt, 2);
});

test('retryMemdaReadyRequest marks exhausted readiness failures', async () => {
  await assert.rejects(
    retryMemdaReadyRequest(async () => {
      throw refusedError();
    }, { delaysMs: [1, 1] }),
    (err) => {
      assert.equal(err.memdaReadyRetryExhausted, true);
      assert.equal(err.memdaReadyAttempts, 3);
      assert.equal(isRetriableMemdaReadyError(err), true);
      return true;
    }
  );
});

test('retryMemdaReadyRequest waits through a real refused localhost connection', async () => {
  const reserved = http.createServer();
  const port = await listen(reserved);
  await close(reserved);

  let server = null;
  try {
    const retries = [];
    const result = await retryMemdaReadyRequest(async () => getText(port), {
      delaysMs: [10, 10],
      onRetry: async (info) => {
        retries.push(info);
        if (!server) {
          server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ready');
          });
          await listen(server, port);
        }
      },
    });

    assert.equal(result, 'ready');
    assert.equal(retries.length, 1);
  } finally {
    await close(server);
  }
});

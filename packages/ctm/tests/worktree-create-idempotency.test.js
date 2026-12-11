'use strict';

const assert = require('node:assert');
const test = require('node:test');

const {
  normalizeRequestId,
  findReusableJob,
} = require('../lib/worktree-create-idempotency');

test('worktree create retries reuse the job created for the same request', () => {
  const job = {
    id: 'job-1',
    requestId: 'request-12345678',
    cwd: '/repo',
    name: 'feature',
    namespace: 'memda',
    baseBranch: '',
    status: 'running',
  };
  const jobs = new Map([[job.id, job]]);

  assert.strictEqual(findReusableJob(jobs, {
    requestId: 'request-12345678',
    cwd: '/repo',
    name: 'feature',
    namespace: 'memda',
    baseBranch: '',
  }), job);
});

test('a request id cannot be reused for different worktree inputs', () => {
  const job = {
    id: 'job-1',
    requestId: 'request-12345678',
    cwd: '/repo',
    name: 'feature',
    namespace: 'memda',
    baseBranch: '',
  };

  assert.throws(() => findReusableJob(new Map([[job.id, job]]), {
    requestId: 'request-12345678',
    cwd: '/repo',
    name: 'different-feature',
    namespace: 'memda',
    baseBranch: '',
  }), (error) => {
    assert.strictEqual(error.code, 'WORKTREE_CREATE_REQUEST_CONFLICT');
    assert.strictEqual(error.statusCode, 409);
    return true;
  });
});

test('worktree create request ids are bounded opaque tokens', () => {
  assert.strictEqual(normalizeRequestId(' request-12345678 '), 'request-12345678');
  assert.strictEqual(normalizeRequestId('short'), '');
  assert.strictEqual(normalizeRequestId('../not-opaque'), '');
  assert.strictEqual(normalizeRequestId('x'.repeat(129)), '');
});

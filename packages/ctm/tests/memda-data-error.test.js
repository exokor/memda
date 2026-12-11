'use strict';

// Memda's structured error body (code) must survive into CTM callers
// (memdaDataError), and the AI Providers overview must say "degraded", not "unreachable",
// for a brain-read outage (overviewMemdaState).

const test = require('node:test');
const assert = require('node:assert/strict');

const { memdaDataError, overviewMemdaState } = require('../lib/memda-data-error');

test('memdaDataError keeps the message, status, code and structured upstream body', () => {
  const body = { error: 'x', code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE', hint: 'brain' };
  const err = memdaDataError({ status: 503, json: body });
  assert.equal(err.message, 'x');
  assert.equal(err.code, 'MEMDA_QUERY_SERVICE_UNAVAILABLE');
  assert.equal(err.status, 503);
  assert.equal(err.upstream, body);
});

test('a body with no code yields .code === undefined', () => {
  const err = memdaDataError({ status: 503, json: { error: 'x' } });
  assert.equal(err.message, 'x');
  assert.equal(err.code, undefined);
});

test('a plain-text body falls back to the raw text as the message', () => {
  const err = memdaDataError({ status: 500, body: 'boom' });
  assert.equal(err.message, 'boom');
  assert.equal(err.status, 500);
});

test('overviewMemdaState marks a brain-read outage reachable+degraded with the code', () => {
  const err = Object.assign(new Error('m'), { code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE' });
  assert.deepEqual(overviewMemdaState(err, 3457, 'm'), {
    reachable: true,
    degraded: true,
    port: 3457,
    code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE',
    error: 'm',
  });
});

test('a failed trial start (START_TIMEOUT) is the same outage, not an unreachable Memda', () => {
  const err = Object.assign(new Error('m'), { code: 'MEMDA_QUERY_SERVICE_START_TIMEOUT' });
  assert.equal(overviewMemdaState(err, 3457, 'm').reachable, true);
  assert.equal(overviewMemdaState(err, 3457, 'm').code, 'MEMDA_QUERY_SERVICE_START_TIMEOUT');
});

test('overviewMemdaState keeps today\'s unreachable shape for any other failure', () => {
  const err = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  assert.deepEqual(overviewMemdaState(err, 3457, 'm'), { reachable: false, port: 3457, error: 'm' });
});

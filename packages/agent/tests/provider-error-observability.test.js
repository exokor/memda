'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyProviderError } = require('../llm/provider-error');

test('provider errors retain bounded cause, status, and endpoint host without credentials', () => {
  const transport = Object.assign(new Error('fetch failed for token=secret-value'), {
    cause: Object.assign(new Error('upstream unavailable'), { status: 503 }),
  });
  const result = classifyProviderError(transport, {
    provider: 'openai',
    baseUrl: 'https://api.example.test/v1/chat?api_key=secret-value',
  });

  assert.equal(result.status, 503);
  assert.equal(result.endpointHost, 'api.example.test');
  assert.equal(result.retryable, true);
  assert.deepEqual(result.causeChain, [
    'fetch failed for token=[REDACTED]',
    'upstream unavailable',
  ]);
  assert.doesNotMatch(JSON.stringify(result), /secret-value/);
});

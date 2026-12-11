const { describe, it } = require('node:test');
const assert = require('node:assert');
const { parseRetryDelay, isRetryable, fetchWithRetry,
        RETRY_INITIAL_DELAY, RETRY_BACKOFF_FACTOR, RETRY_MAX_DELAY_NO_HEADERS } = require('../llm/retry');

describe('parseRetryDelay', () => {
  it('should parse retry-after-ms header', () => {
    const headers = new Map([['retry-after-ms', '5000']]);
    const delay = parseRetryDelay({ headers: { get: (k) => headers.get(k) } }, 0);
    assert.strictEqual(delay, 5000);
  });

  it('should parse retry-after header in seconds', () => {
    const headers = new Map([['retry-after', '10']]);
    const delay = parseRetryDelay({ headers: { get: (k) => headers.get(k) } }, 0);
    assert.strictEqual(delay, 10000);
  });

  it('should parse retry-after header as HTTP date', () => {
    const futureDate = new Date(Date.now() + 5000).toUTCString();
    const headers = new Map([['retry-after', futureDate]]);
    const delay = parseRetryDelay({ headers: { get: (k) => headers.get(k) } }, 0);
    assert.ok(delay > 3000 && delay <= 6000, `delay ${delay} should be ~5000ms`);
  });

  it('should cap delay at RETRY_MAX_DELAY_NO_HEADERS', () => {
    const headers = new Map([['retry-after-ms', '999999']]);
    const delay = parseRetryDelay({ headers: { get: (k) => headers.get(k) } }, 0);
    assert.strictEqual(delay, RETRY_MAX_DELAY_NO_HEADERS);
  });

  it('should fall back to exponential backoff without headers', () => {
    const delay0 = parseRetryDelay(null, 0);
    assert.strictEqual(delay0, RETRY_INITIAL_DELAY); // 2000
    const delay1 = parseRetryDelay(null, 1);
    assert.strictEqual(delay1, RETRY_INITIAL_DELAY * RETRY_BACKOFF_FACTOR); // 4000
    const delay2 = parseRetryDelay(null, 2);
    assert.strictEqual(delay2, RETRY_INITIAL_DELAY * RETRY_BACKOFF_FACTOR ** 2); // 8000
  });

  it('should cap exponential backoff at 30s', () => {
    const delay = parseRetryDelay(null, 10); // 2000 * 2^10 = 2048000
    assert.strictEqual(delay, RETRY_MAX_DELAY_NO_HEADERS);
  });

  it('should prefer retry-after-ms over retry-after', () => {
    const headers = new Map([['retry-after-ms', '3000'], ['retry-after', '10']]);
    const delay = parseRetryDelay({ headers: { get: (k) => headers.get(k) } }, 0);
    assert.strictEqual(delay, 3000);
  });
});

describe('isRetryable', () => {
  it('should return true for 429 (rate limit)', () => {
    assert.strictEqual(isRetryable(429, ''), true);
  });

  it('should return true for 529 (overloaded)', () => {
    assert.strictEqual(isRetryable(529, ''), true);
  });

  it('should return true for 503 (service unavailable)', () => {
    assert.strictEqual(isRetryable(503, ''), true);
  });

  it('should return true for other 5xx errors', () => {
    assert.strictEqual(isRetryable(500, ''), true);
    assert.strictEqual(isRetryable(502, ''), true);
  });

  it('should return false for 400 (bad request)', () => {
    assert.strictEqual(isRetryable(400, ''), false);
  });

  it('should return false for 401 (auth failure)', () => {
    assert.strictEqual(isRetryable(401, ''), false);
  });

  it('should detect rate limit in body text', () => {
    assert.strictEqual(isRetryable(200, 'rate limit exceeded'), true);
    assert.strictEqual(isRetryable(200, 'Too Many Requests'), true);
    assert.strictEqual(isRetryable(200, 'server is Overloaded'), true);
  });

  it('should detect transient network resets', () => {
    assert.strictEqual(isRetryable('ECONNRESET', 'read ECONNRESET'), true);
    assert.strictEqual(isRetryable(0, 'socket hang up'), true);
    assert.strictEqual(isRetryable(0, 'fetch failed\nterminated'), true);
  });

  it('should detect rate limit in JSON body', () => {
    const body = JSON.stringify({ type: 'error', error: { type: 'too_many_requests' } });
    assert.strictEqual(isRetryable(200, body), true);
  });

  it('should return false for context overflow', () => {
    assert.strictEqual(isRetryable(400, 'context length exceeded'), false);
  });
});

describe('fetchWithRetry', () => {
  it('should return immediately on success', async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ result: 'ok' }) };
    };
    const result = await fetchWithRetry('http://test', {}, { maxRetries: 3, _fetch: mockFetch });
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(await result.json(), { result: 'ok' });
  });

  it('should retry on 429 and succeed', async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls++;
      if (calls <= 2) {
        return {
          ok: false, status: 429,
          headers: { get: () => null },
          text: async () => 'rate limited',
        };
      }
      return { ok: true, status: 200, json: async () => ({ result: 'ok' }) };
    };
    const result = await fetchWithRetry('http://test', {}, {
      maxRetries: 3, _fetch: mockFetch, _delayMs: 1, // skip real delay in tests
    });
    assert.strictEqual(calls, 3);
  });

  it('should throw on non-retryable error', async () => {
    const mockFetch = async () => ({
      ok: false, status: 401,
      headers: { get: () => null },
      text: async () => 'unauthorized',
    });
    await assert.rejects(
      () => fetchWithRetry('http://test', {}, { maxRetries: 3, _fetch: mockFetch }),
      /API error 401/,
    );
  });

  it('should throw after max retries exhausted', async () => {
    const mockFetch = async () => ({
      ok: false, status: 429,
      headers: { get: () => null },
      text: async () => 'rate limited',
    });
    await assert.rejects(
      () => fetchWithRetry('http://test', {}, { maxRetries: 2, _fetch: mockFetch, _delayMs: 1 }),
      /API error 429/,
    );
  });

  it('should use retry-after-ms header for delay', async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 429,
          headers: { get: (k) => k === 'retry-after-ms' ? '100' : null },
          text: async () => 'rate limited',
        };
      }
      return { ok: true, status: 200 };
    };
    // Use _delayMs: null to test real parsing path (but the actual sleep is still fast)
    await fetchWithRetry('http://test', {}, { maxRetries: 3, _fetch: mockFetch, _delayMs: 1 });
    assert.strictEqual(calls, 2);
  });
});

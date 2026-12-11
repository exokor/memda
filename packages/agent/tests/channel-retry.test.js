'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  retryablePoll,
  classifyChannelError,
} = require('../channels/channel-retry');

describe('channel-retry (Item D)', () => {
  describe('classifyChannelError', () => {
    it('classifies 401/403 as auth', () => {
      assert.strictEqual(classifyChannelError({ status: 401 }), 'auth');
      assert.strictEqual(classifyChannelError({ status: 403 }), 'auth');
    });
    it('classifies "invalid_auth" message as auth', () => {
      assert.strictEqual(classifyChannelError({ message: 'invalid_auth' }), 'auth');
      assert.strictEqual(classifyChannelError({ message: 'unauthorized' }), 'auth');
      assert.strictEqual(classifyChannelError({ message: 'not_authed' }), 'auth');
    });
    it('classifies 429 / 5xx as transient', () => {
      assert.strictEqual(classifyChannelError({ status: 429 }), 'transient');
      assert.strictEqual(classifyChannelError({ status: 500 }), 'transient');
      assert.strictEqual(classifyChannelError({ status: 503 }), 'transient');
    });
    it('classifies network errors as transient', () => {
      assert.strictEqual(classifyChannelError({ message: 'ECONNRESET' }), 'transient');
      assert.strictEqual(classifyChannelError({ message: 'ETIMEDOUT' }), 'transient');
      assert.strictEqual(classifyChannelError({ message: 'socket hang up' }), 'transient');
    });
    it('classifies unknown as fatal', () => {
      assert.strictEqual(classifyChannelError({ message: 'something weird' }), 'fatal');
      assert.strictEqual(classifyChannelError(null), 'fatal');
      assert.strictEqual(classifyChannelError(undefined), 'fatal');
    });
  });

  describe('retryablePoll', () => {
    it('returns result on first-try success', async () => {
      let calls = 0;
      const result = await retryablePoll('test_chan', async () => { calls++; return { ok: true }; });
      assert.strictEqual(calls, 1);
      assert.deepStrictEqual(result, { ok: true });
    });

    it('retries on transient error and succeeds on 2nd', async () => {
      let calls = 0;
      const result = await retryablePoll('test_chan', async () => {
        calls++;
        if (calls === 1) {
          const e = new Error('ECONNRESET');
          throw e;
        }
        return { ok: true };
      }, { delay: () => Promise.resolve() });
      assert.strictEqual(calls, 2);
      assert.deepStrictEqual(result, { ok: true });
    });

    it('does NOT retry on auth error', async () => {
      let calls = 0;
      await assert.rejects(
        retryablePoll('test_chan', async () => {
          calls++;
          const e = new Error('invalid_auth');
          throw e;
        }, { delay: () => Promise.resolve() }),
        /invalid_auth/,
      );
      assert.strictEqual(calls, 1);
    });

    it('does NOT retry on fatal error', async () => {
      let calls = 0;
      await assert.rejects(
        retryablePoll('test_chan', async () => {
          calls++;
          throw new Error('weird unknown error');
        }, { delay: () => Promise.resolve() }),
      );
      assert.strictEqual(calls, 1);
    });

    it('throws after maxAttempts even when transient', async () => {
      let calls = 0;
      await assert.rejects(
        retryablePoll('test_chan', async () => {
          calls++;
          const e = new Error('ETIMEDOUT');
          throw e;
        }, { maxAttempts: 3, delay: () => Promise.resolve() }),
      );
      assert.strictEqual(calls, 3);
    });

    it('honors custom backoff schedule', async () => {
      const delays = [];
      let calls = 0;
      try {
        await retryablePoll('test_chan', async () => {
          calls++;
          throw new Error('ECONNRESET');
        }, {
          maxAttempts: 4,
          backoffMs: [10, 20, 40],
          delay: (ms) => { delays.push(ms); return Promise.resolve(); },
        });
      } catch {}
      assert.strictEqual(calls, 4);
      // 3 delays before the 4th call
      assert.deepStrictEqual(delays, [10, 20, 40]);
    });

    it('rejects bad inputs', async () => {
      await assert.rejects(retryablePoll('chan', null), /requires pollFn/);
      await assert.rejects(retryablePoll('chan', 'not a function'), /requires pollFn/);
    });
  });
});

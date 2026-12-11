'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  chatWithFallback,
  _resolveCandidates,
  _isTransient,
  _isEmptyOrGarbage,
} = require('../chat-fallback');

// ─── _resolveCandidates ─────────────────────────────────────────────

test('_resolveCandidates: model_candidates wins', () => {
  assert.deepStrictEqual(
    _resolveCandidates({ model_candidates: ['a', 'b'], model: 'c' }),
    ['a', 'b']
  );
});

test('_resolveCandidates: opts.model alone yields single-element list', () => {
  assert.deepStrictEqual(_resolveCandidates({ model: 'sonnet' }), ['sonnet']);
});

test('_resolveCandidates: empty when nothing specified', () => {
  assert.deepStrictEqual(_resolveCandidates({}), []);
  assert.deepStrictEqual(_resolveCandidates({ model_candidates: [] }), []);
});

// ─── _isTransient ───────────────────────────────────────────────────

test('_isTransient: matches 429 / rate-limit / 5xx / connection errors', () => {
  assert.strictEqual(_isTransient(new Error('429 Too Many Requests')), true);
  assert.strictEqual(_isTransient(new Error('rate limit exceeded')), true);
  assert.strictEqual(_isTransient(new Error('500 Internal Server Error')), true);
  assert.strictEqual(_isTransient(new Error('ECONNRESET')), true);
  assert.strictEqual(_isTransient(new Error('ETIMEDOUT')), true);
  assert.strictEqual(_isTransient(new Error('fetch failed')), true);
  assert.strictEqual(_isTransient(new Error('provider request aborted')), true);
});

test('_isTransient: does NOT match auth/refused/garbage', () => {
  assert.strictEqual(_isTransient(new Error('Invalid API key')), false);
  assert.strictEqual(_isTransient(new Error('refused to answer')), false);
  assert.strictEqual(_isTransient(new Error('content too short')), false);
});

// ─── _isEmptyOrGarbage ──────────────────────────────────────────────

test('_isEmptyOrGarbage: empty reply → true', () => {
  assert.strictEqual(_isEmptyOrGarbage({ reply: '' }), true);
  assert.strictEqual(_isEmptyOrGarbage({ reply: '   ' }), true);
});

test('_isEmptyOrGarbage: silentReply is NOT garbage', () => {
  assert.strictEqual(_isEmptyOrGarbage({ reply: '', silentReply: true }), false);
  assert.strictEqual(_isEmptyOrGarbage({ reply: 'NO_REPLY', silentReply: true }), false);
});

test('_isEmptyOrGarbage: short word and CJK replies are valid', () => {
  assert.strictEqual(_isEmptyOrGarbage({ reply: 'ok' }), false);
  assert.strictEqual(_isEmptyOrGarbage({ reply: '42' }), false);
  assert.strictEqual(_isEmptyOrGarbage({ reply: '是' }), false);
});

test('_isEmptyOrGarbage: short protocol punctuation is garbage without completion evidence', () => {
  assert.strictEqual(_isEmptyOrGarbage({ reply: '...' }), true);
  assert.strictEqual(_isEmptyOrGarbage({ reply: '...', stopReason: 'end_turn' }), false);
  assert.strictEqual(_isEmptyOrGarbage({
    reply: '...',
    toolCalls: [{ tool: 'mail_send' }],
  }), false);
});

test('_isEmptyOrGarbage: real reply → false', () => {
  assert.strictEqual(_isEmptyOrGarbage({ reply: 'Sure, here is the answer.' }), false);
});

// ─── chatWithFallback ──────────────────────────────────────────────

test('chatWithFallback: passes through when no candidates', async () => {
  const stubChat = async (m, opts) => ({ reply: 'hello', model: 'default', provider: 'test' });
  const result = await chatWithFallback(stubChat, 'hi', {});
  assert.strictEqual(result.reply, 'hello');
  assert.deepStrictEqual(result.attempts, []);
});

test('chatWithFallback: first candidate succeeds → no fallback', async () => {
  let calls = 0;
  const stubChat = async (m, opts) => {
    calls++;
    assert.deepStrictEqual(opts.finalizationModelCandidates, ['claude-sonnet']);
    return { reply: `from ${opts.model}`, model: opts.model, provider: 'test' };
  };
  const result = await chatWithFallback(stubChat, 'hi', {
    model_candidates: ['claude-haiku', 'claude-sonnet'],
  });
  assert.strictEqual(calls, 1);
  assert.match(result.reply, /from claude-haiku/);
  assert.strictEqual(result.attempts.length, 1);
  assert.strictEqual(result.attempts[0].model, 'claude-haiku');
  assert.strictEqual(result.attempts[0].success, true);
});

test('chatWithFallback: empty reply never replays the whole chat turn', async () => {
  let calls = 0;
  const stubChat = async (m, opts) => {
    calls++;
    assert.deepStrictEqual(opts.finalizationModelCandidates, ['claude-sonnet']);
    return { reply: '', model: 'claude-haiku', provider: 'anthropic' };
  };
  const result = await chatWithFallback(stubChat, 'hi', {
    model_candidates: ['claude-haiku', 'claude-sonnet'],
  });
  assert.strictEqual(calls, 1);
  assert.strictEqual(result.reply, '');
  assert.strictEqual(result.attempts.length, 1);
  assert.strictEqual(result.attempts[0].empty, true);
});

test('chatWithFallback: silentReply does NOT trigger fallback', async () => {
  let calls = 0;
  const stubChat = async (m, opts) => {
    calls++;
    return { reply: '', silentReply: true, model: opts.model, provider: 'test' };
  };
  const result = await chatWithFallback(stubChat, 'hi', {
    model_candidates: ['claude-haiku', 'claude-sonnet'],
  });
  assert.strictEqual(calls, 1, 'should not have tried fallback');
  assert.strictEqual(result.silentReply, true);
});

test('chatWithFallback: throw does not replay the whole chat turn', async () => {
  let calls = 0;
  const stubChat = async (m, opts) => {
    calls++;
    assert.deepStrictEqual(opts.finalizationModelCandidates, ['claude-sonnet']);
    throw new Error('refused: tool unavailable');
  };
  await assert.rejects(
    chatWithFallback(stubChat, 'hi', {
      model_candidates: ['claude-haiku', 'claude-sonnet'],
    }),
    (err) => {
      assert.strictEqual(err.attempts.length, 1);
      assert.strictEqual(err.attempts[0].error, 'refused: tool unavailable');
      return true;
    }
  );
  assert.strictEqual(calls, 1);
});

test('chatWithFallback: preserves an internal finalization attempt trace', async () => {
  const internalAttempts = [
    { model: 'claude-haiku', success: false, empty: true },
    { model: 'claude-sonnet', success: true, finalizationOnly: true },
  ];
  const stubChat = async () => ({
    reply: 'recovered',
    model: 'claude-sonnet',
    provider: 'anthropic',
    attempts: internalAttempts,
  });
  const result = await chatWithFallback(stubChat, 'hi', {
    model_candidates: ['claude-haiku', 'claude-sonnet'],
  });
  assert.strictEqual(result.reply, 'recovered');
  assert.strictEqual(result.attempts, internalAttempts);
});

test('chatWithFallback: later candidates are finalization-only options', async () => {
  const stubChat = async (m, opts) => {
    assert.strictEqual(opts.model_candidates, undefined);
    assert.strictEqual(opts.model, 'claude-haiku');
    assert.deepStrictEqual(opts.finalizationModelCandidates, ['claude-sonnet']);
    return { reply: 'ok', model: opts.model, provider: 'test' };
  };
  await chatWithFallback(stubChat, 'hi', {
    model_candidates: ['claude-haiku', 'claude-sonnet'],
  });
});

test('chatWithFallback: null first candidate preserves auto-routing attempt', async () => {
  const seen = [];
  const stubChat = async (m, opts) => {
    seen.push({
      hasModel: Object.prototype.hasOwnProperty.call(opts, 'model'),
      model: opts.model,
      finalizationModelCandidates: opts.finalizationModelCandidates,
    });
    return { reply: 'auto-routed', model: 'auto-model', provider: 'test' };
  };
  const result = await chatWithFallback(stubChat, 'hi', {
    model_candidates: [null, 'deepseek-default:deepseek-v4-flash'],
  });
  assert.strictEqual(result.reply, 'auto-routed');
  assert.deepStrictEqual(seen, [
    {
      hasModel: true,
      model: undefined,
      finalizationModelCandidates: ['deepseek-default:deepseek-v4-flash'],
    },
  ]);
});

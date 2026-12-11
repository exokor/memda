'use strict';

// A usage-field-name accounting bug in `llm/anthropic.js`:
// `normalizeAnthropicUsage()` emits camelCase SHORT field names (`cacheRead`,
// `cacheWrite`) on its normalized usage shape, but `normalizeUsageTokens()`
// in `../coding/run-metrics.js` only looked for LONG snake_case /
// long-camelCase names — so `cacheReadInputTokens` and
// `cacheCreationInputTokens` were ALWAYS 0 for the Anthropic provider. This
// pins the fix: the short aliases are now recognized, and the
// `uncachedInputTokens` arithmetic is correct for both the raw Anthropic
// snake_case shape (where `input_tokens` already EXCLUDES cached tokens) and
// the normalized camelCase shape (where `input` is a TOTAL that INCLUDES
// cached tokens).

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUsageTokens } = require('../coding/run-metrics');

test('A: raw Anthropic snake_case shape — input_tokens already excludes cache, no subtraction', () => {
  const result = normalizeUsageTokens({
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 6180,
    cache_creation_input_tokens: 0,
  });
  assert.equal(result.cacheReadInputTokens, 6180);
  assert.equal(result.uncachedInputTokens, 100);
});

test('B: normalized camelCase shape (the bug) — cacheRead/cacheWrite short names now recognized', () => {
  const result = normalizeUsageTokens({
    input: 6280,
    output: 20,
    cacheRead: 6180,
    cacheWrite: 0,
  });
  assert.equal(result.cacheReadInputTokens, 6180);
  assert.equal(result.cacheCreationInputTokens, 0);
  // `input` is a TOTAL that already includes cacheRead + cacheWrite, so
  // uncached = 6280 - 6180 - 0 = 100.
  assert.equal(result.uncachedInputTokens, 100);
});

test('C: normalized camelCase shape with a cache-write (creation) component', () => {
  const result = normalizeUsageTokens({
    input: 6400,
    output: 20,
    cacheRead: 6180,
    cacheWrite: 120,
  });
  assert.equal(result.cacheCreationInputTokens, 120);
  // uncached = 6400 - 6180 - 120 = 100.
  assert.equal(result.uncachedInputTokens, 100);
});

test('D: OpenAI-ish shape still resolves via the long-name precedence chain', () => {
  const result = normalizeUsageTokens({
    prompt_tokens: 500,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 400 },
  });
  assert.equal(result.cacheReadInputTokens, 400);
  // prompt_tokens is a TOTAL for OpenAI-style usage, so uncached = 500 - 400 = 100.
  assert.equal(result.uncachedInputTokens, 100);
});

test('E: empty/absent usage object yields all zeros and does not throw', () => {
  assert.doesNotThrow(() => normalizeUsageTokens({}));
  const result = normalizeUsageTokens({});
  assert.deepEqual(result, {
    uncachedInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0,
  });

  assert.doesNotThrow(() => normalizeUsageTokens());
  const resultUndefined = normalizeUsageTokens();
  assert.deepEqual(resultUndefined, {
    uncachedInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0,
  });
});

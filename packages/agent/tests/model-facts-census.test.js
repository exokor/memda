'use strict';

// formatModelFactsCensus (lib/model-facts.js) is the pure formatter
// server.js's printModelFactsBootCensus prints at boot -- extracted here so the exact
// wording is testable without booting a brain DB. Mirrors
// packages/ctm/tests/ctx-window-census.test.js's coverage of formatCtxWindowCensus.

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatModelFactsCensus } = require('../lib/model-facts');

test('formatModelFactsCensus renders the exact boot-census line', () => {
  const line = formatModelFactsCensus({
    total: 42,
    bySource: { seed: 30, litellm: 10, 'provider-api': 1, manual: 1 },
    routeRows: 12,
    withOverrides: 3,
    unresolved: 2,
  });
  assert.equal(
    line,
    '[model-facts] 42 facts (seed 30, litellm 10, provider-api 1, manual 1) '
      + '· 12 route rows · 3 with overrides · 2 enabled routes whose model has no fact',
  );
});

test('formatModelFactsCensus prints every count when all are 0', () => {
  const line = formatModelFactsCensus({
    total: 0,
    bySource: { seed: 0, litellm: 0, 'provider-api': 0, manual: 0 },
    routeRows: 0,
    withOverrides: 0,
    unresolved: 0,
  });
  assert.equal(
    line,
    '[model-facts] 0 facts (seed 0, litellm 0, provider-api 0, manual 0) '
      + '· 0 route rows · 0 with overrides · 0 enabled routes whose model has no fact',
  );
});

test('formatModelFactsCensus tolerates a missing/malformed census object', () => {
  assert.equal(
    formatModelFactsCensus(),
    '[model-facts] 0 facts (seed 0, litellm 0, provider-api 0, manual 0) '
      + '· 0 route rows · 0 with overrides · 0 enabled routes whose model has no fact',
  );
  assert.equal(
    formatModelFactsCensus({ bySource: null, total: 'nope' }),
    '[model-facts] 0 facts (seed 0, litellm 0, provider-api 0, manual 0) '
      + '· 0 route rows · 0 with overrides · 0 enabled routes whose model has no fact',
  );
});

test('formatModelFactsCensus ignores any bySource key outside the four known sources', () => {
  const line = formatModelFactsCensus({
    total: 5,
    bySource: { seed: 5, litellm: 0, 'provider-api': 0, manual: 0, bogus: 99 },
    routeRows: 1,
    withOverrides: 0,
    unresolved: 0,
  });
  assert.equal(
    line,
    '[model-facts] 5 facts (seed 5, litellm 0, provider-api 0, manual 0) '
      + '· 1 route rows · 0 with overrides · 0 enabled routes whose model has no fact',
  );
});

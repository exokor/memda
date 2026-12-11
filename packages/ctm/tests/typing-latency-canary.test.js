'use strict';
const assert = require('node:assert');
const test = require('node:test');
const { assessTypingLatency } = require('../bin/typing-latency-canary');

test('canary separates provider stage SLOs', () => {
  const result = assessTypingLatency({ typingInteractions: { providers: {
    codex: { applied: { count: 20, p95Ms: 301 }, painted: { count: 20, p50Ms: 40, p95Ms: 80, p99Ms: 120, maxMs: 180 } },
    claude: { applied: { count: 20, p95Ms: 40 }, painted: { count: 20, p50Ms: 30, p95Ms: 60, p99Ms: 90, maxMs: 120 } },
  } } });
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(result.failures, ['codex:applied']);
});

test('empty samples cannot authorize deployment and healthy coverage passes', () => {
  assert.deepStrictEqual(assessTypingLatency({}).failures, [
    'no-providers', 'codex:missing-provider', 'claude:missing-provider',
  ]);
  assert.strictEqual(assessTypingLatency({ typingInteractions: { providers: {
    codex: { applied: { count: 20, p95Ms: 80 }, painted: { count: 20, p50Ms: 35, p95Ms: 90, p99Ms: 180, maxMs: 220 } },
    claude: { applied: { count: 20, p95Ms: 40 }, painted: { count: 20, p50Ms: 25, p95Ms: 60, p99Ms: 100, maxMs: 130 } },
  } } }).ok, true);
});

test('default canary enforces the complete keydown-to-paint distribution', () => {
  const provider = (painted) => ({
    applied: { count: 20, p95Ms: 80 },
    painted: { count: 20, p50Ms: 40, p95Ms: 90, p99Ms: 200, maxMs: 400, ...painted },
  });
  assert.deepEqual(assessTypingLatency({ typingInteractions: { providers: {
    codex: provider({ p99Ms: 251, maxMs: 501 }),
    claude: provider({}),
  } } }).failures, ['codex:painted-p99', 'codex:painted-max']);
});

test('missing paint samples or a provider cohort cannot authorize deployment', () => {
  assert.deepStrictEqual(assessTypingLatency({ typingInteractions: { providers: {
    codex: { applied: { count: 20, p95Ms: 20 } },
  } } }).failures, ['codex:insufficient-painted-samples', 'claude:missing-provider']);
});

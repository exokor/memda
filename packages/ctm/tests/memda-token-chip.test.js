'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { shapeMemdaLedgerSummary } = require('../lib/memda-token-chip');

// A multi-turn coding session: cumulative tokens are huge, but the CURRENT context
// (latest turn, after pruning/compaction) is small. The chip must read the small
// current-context number, not the cumulative lifetime sum.
test('headline is current context, not cumulative lifetime tokens', () => {
  const raw = {
    total_tokens: 850000,            // cumulative across 13 turns
    context_tokens: 21869,           // latest turn's resident tokens
    latest_context_tokens: 21869,
    context_window: 1000000,
    context_pct: 2,
    input_tokens: 800000,
    output_tokens: 5000,
    cost_usd: 4.2,
    exact: true,
    capacity_verified: true,
    source: 'memda-ledger',
  };
  const shaped = shapeMemdaLedgerSummary(raw);
  assert.equal(shaped.total, 850000, 'total remains cumulative lifetime tokens for storage/cost');
  assert.equal(shaped.cumulativeTotal, 850000);
  assert.equal(shaped.label, '22k');
  assert.equal(shaped.ctx, 21869);
  assert.equal(shaped.ctxPct, 2);
  assert.equal(shaped.totalLabel, '850k');
  assert.equal(shaped.cumulativeTokens, 850000, 'cumulative retained for the tooltip');
  assert.equal(shaped.costUsd, 4.2);
  assert.equal(shaped.exact, true);
  assert.equal(shaped.breakdown, null, 'no cumulative breakdown against a current-context total');
});

test('falls back to the cumulative figure only when no per-turn context signal exists', () => {
  const shaped = shapeMemdaLedgerSummary({ total_tokens: 12345, context_window: 200000, exact: true, capacity_verified: true });
  assert.equal(shaped.total, 12345);
  assert.equal(shaped.ctx, 12345);
  assert.equal(shaped.label, '12k');
});

test('computes ctxPct from current context when not provided', () => {
  const shaped = shapeMemdaLedgerSummary({ total_tokens: 999999, context_tokens: 100000, context_window: 1000000, capacity_verified: true });
  assert.equal(shaped.total, 999999);
  assert.equal(shaped.ctx, 100000);
  assert.equal(shaped.ctxPct, 10);
});

test('uses the fallback context window when the row carries none', () => {
  const shaped = shapeMemdaLedgerSummary({ total_tokens: 50000, context_tokens: 20000, capacity_verified: true }, 1000000);
  assert.equal(shaped.window, 1000000);
  assert.equal(shaped.ctxPct, 2);
});

test('returns null for empty / no-usage input', () => {
  assert.equal(shapeMemdaLedgerSummary(null), null);
  assert.equal(shapeMemdaLedgerSummary({}), null);
  assert.equal(shapeMemdaLedgerSummary({ total_tokens: 0, context_tokens: 0 }), null);
});

test('passes the estimated flag through (exact:false stays estimated)', () => {
  const shaped = shapeMemdaLedgerSummary({ total_tokens: 1000, context_tokens: 800, exact: false });
  assert.equal(shaped.exact, false);
  assert.equal(shaped.ctxPct, null);
  assert.equal(shaped.suppressPct, true);
  assert.equal(shaped.fidelity, 'estimate');
});

test('exact resident usage still suppresses percent when capacity is unverified', () => {
  const shaped = shapeMemdaLedgerSummary({
    total_tokens: 1000,
    context_tokens: 800,
    context_window: 200000,
    exact: true,
    capacity_verified: false,
    window_source: 'family-heuristic',
  });
  assert.equal(shaped.exact, true);
  assert.equal(shaped.ctxPct, null);
  assert.equal(shaped.suppressPct, true);
  assert.equal(shaped.windowSource, 'family-heuristic');
});

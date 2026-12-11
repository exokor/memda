'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  selectHistoryLineCap,
  canReuseDurableHistoryRender,
  observeStaleRows,
} = require('../lib/codex-rollout-compose-policy');

test('history line cap uses the normal cap for non-reflow and same-width reflow', () => {
  assert.deepEqual(selectHistoryLineCap({
    isReflow: false,
    cols: 189,
    lastComposedCols: 120,
    normalMaxLines: 1000,
    reflowMaxLines: 5000,
  }), { cap: 1000, reflowWidthChanged: false });

  assert.deepEqual(selectHistoryLineCap({
    isReflow: true,
    cols: 189,
    lastComposedCols: 189,
    normalMaxLines: 1000,
    reflowMaxLines: 5000,
  }), { cap: 1000, reflowWidthChanged: false });
});

test('history line cap uses the deep cap only for a known width-change reflow', () => {
  assert.deepEqual(selectHistoryLineCap({
    isReflow: true,
    cols: 220,
    lastComposedCols: 189,
    normalMaxLines: 1000,
    reflowMaxLines: 5000,
  }), { cap: 5000, reflowWidthChanged: true });

  assert.deepEqual(selectHistoryLineCap({
    isReflow: true,
    cols: 220,
    lastComposedCols: 0,
    normalMaxLines: 1000,
    reflowMaxLines: 5000,
  }), { cap: 1000, reflowWidthChanged: false });
});

test('durable compose can reuse a same-width cached render while streaming even if rows grew', () => {
  const cacheEntry = {
    ansi: 'history',
    lookupId: 'session-a',
    sourceKey: 'rows',
    cols: 189,
    historyLineCap: 1000,
    rendererVersion: 2,
    historyRenderFidelity: true,
    rowBaseCount: 100,
    createdAt: 1000,
  };
  assert.equal(canReuseDurableHistoryRender({
    durable: true,
    cacheEntry,
    lookupId: 'session-a',
    sourceKey: 'rows',
    cols: 189,
    historyLineCap: 1000,
    rendererVersion: 2,
    historyRenderFidelity: true,
    rowBaseCount: 120,
    settled: false,
    now: 60 * 60 * 1000,
    maxAgeMs: 1,
  }), true);
});

test('durable compose reuses a fresh cached render while settled but rejects mismatched geometry/source', () => {
  const cacheEntry = {
    ansi: 'history',
    lookupId: 'session-a',
    sourceKey: 'rows',
    cols: 189,
    historyLineCap: 1000,
    rendererVersion: 2,
    historyRenderFidelity: true,
    rowBaseCount: 100,
    createdAt: 1000,
  };
  assert.equal(canReuseDurableHistoryRender({
    durable: true,
    cacheEntry,
    lookupId: 'session-a',
    sourceKey: 'rows',
    cols: 189,
    historyLineCap: 1000,
    rendererVersion: 2,
    historyRenderFidelity: true,
    rowBaseCount: 120,
    settled: true,
    now: 2000,
    maxAgeMs: 5000,
  }), true);
  assert.equal(canReuseDurableHistoryRender({
    durable: true,
    cacheEntry,
    lookupId: 'session-a',
    sourceKey: 'rows',
    cols: 200,
    historyLineCap: 1000,
    rendererVersion: 2,
    historyRenderFidelity: true,
    rowBaseCount: 120,
    settled: true,
    now: 2000,
    maxAgeMs: 5000,
  }), false);
  assert.equal(canReuseDurableHistoryRender({
    durable: true,
    cacheEntry,
    lookupId: 'session-a',
    sourceKey: 'rows-stale',
    cols: 189,
    historyLineCap: 1000,
    rendererVersion: 2,
    historyRenderFidelity: true,
    rowBaseCount: 120,
    settled: true,
    now: 2000,
    maxAgeMs: 5000,
  }), false);
});

test('durable compose never reuses a render from another renderer contract', () => {
  const cacheEntry = {
    ansi: 'history',
    lookupId: 'session-a',
    sourceKey: 'rows',
    cols: 189,
    historyLineCap: 1000,
    rendererVersion: 1,
    historyRenderFidelity: false,
    rowBaseCount: 100,
    createdAt: 1000,
  };
  const base = {
    durable: true,
    cacheEntry,
    lookupId: 'session-a',
    sourceKey: 'rows',
    cols: 189,
    historyLineCap: 1000,
    rowBaseCount: 100,
    settled: false,
    now: 2000,
  };
  assert.equal(canReuseDurableHistoryRender({
    ...base,
    rendererVersion: 2,
    historyRenderFidelity: false,
  }), false);
  assert.equal(canReuseDurableHistoryRender({
    ...base,
    rendererVersion: 1,
    historyRenderFidelity: true,
  }), false);
});

test('stale row observer emits a single persistent-stale alarm and resets on fresh rows', () => {
  const session = {};
  assert.equal(observeStaleRows(session, {
    staleRows: true,
    lookupId: 's',
    count: 10,
    state: 'lagging',
    cursorLagBytes: 200000,
    pendingEvents: 3,
    parserVersion: 7,
    now: 1000,
    thresholdMs: 5000,
  }), null);

  assert.deepEqual(observeStaleRows(session, {
    staleRows: true,
    lookupId: 's',
    count: 10,
    state: 'lagging',
    cursorLagBytes: 200000,
    pendingEvents: 3,
    parserVersion: 7,
    now: 7000,
    thresholdMs: 5000,
  }), {
    staleMs: 6000,
    lookupId: 's',
    count: 10,
    state: 'lagging',
    cursorLagBytes: 200000,
    pendingEvents: 3,
    parserVersion: 7,
  });

  assert.equal(observeStaleRows(session, {
    staleRows: true,
    lookupId: 's',
    count: 11,
    state: 'lagging',
    cursorLagBytes: 100000,
    pendingEvents: 2,
    parserVersion: 7,
    now: 8000,
    thresholdMs: 5000,
  }), null);

  assert.equal(observeStaleRows(session, { staleRows: false, now: 9000, thresholdMs: 5000 }), null);
  assert.equal(session._codexHistoryRowsStaleSince, 0);
  assert.equal(session._codexHistoryRowsStaleAlarmed, false);
});

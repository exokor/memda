'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyLoafEntry,
  entriesOverlappingWindow,
  partitionLoafEntries,
} = require('./rendering/helpers/typing-latency-contract');

test('LoAF attribution accepts CTM main assets and rejects unrelated scripts', () => {
  assert.equal(classifyLoafEntry({
    duration: 151,
    scripts: [{ sourceURL: 'http://127.0.0.1:4444/index.html', invoker: 'keydown' }],
  }).attributable, true);
  assert.equal(classifyLoafEntry({
    duration: 200,
    scripts: [{ sourceURL: 'http://127.0.0.1:4444/js/stream-view.js' }],
  }).attributable, true);
  assert.equal(classifyLoafEntry({
    duration: 220,
    scripts: [{ sourceURL: 'http://127.0.0.1:4444/js/state-sync-client.js' }],
  }).attributable, true);
  assert.equal(classifyLoafEntry({
    duration: 300,
    scripts: [{ sourceURL: 'https://cdn.example/xterm.js' }],
  }).attributable, true);
  assert.equal(classifyLoafEntry({
    duration: 300,
    scripts: [{ sourceURL: 'http://127.0.0.1:4444/vendor/xterm.min.js' }],
  }).attributable, true);
  assert.equal(classifyLoafEntry({
    duration: 300,
    scripts: [{ invoker: 'http://127.0.0.1:4444/js/vendor/renderer-webgl.js' }],
  }).attributable, true);
  assert.equal(classifyLoafEntry({
    duration: 300,
    scripts: [{ sourceURL: 'chrome-extension://abc/content.js' }],
  }).attributable, false);
  assert.equal(classifyLoafEntry({
    duration: 300,
    scripts: [{ sourceURL: 'https://analytics.example/third-party-renderer.js' }],
  }).attributable, false);
});

test('LoAF partition retains unattributed evidence without failing on it', () => {
  const entries = [
    { duration: 149, scripts: [{ sourceURL: '/index.html' }] },
    { duration: 180, scripts: [] },
    { duration: 190, scripts: [{ sourceURL: 'https://cdn.example/vendor.js' }] },
    { duration: 210, scripts: [{ invoker: 'http://127.0.0.1:4000/js/main-thread-budget.js' }] },
  ];
  const result = partitionLoafEntries(entries, 150);
  assert.equal(result.attributable.length, 1);
  assert.equal(result.unattributed.length, 1);
  assert.equal(result.unrelated.length, 1);
});

test('LoAF measurement window includes overlaps and excludes post-validation work', () => {
  const entries = [
    { startTime: 90, duration: 20 },
    { startTime: 100, duration: 10 },
    { startTime: 190, duration: 20 },
    { startTime: 200, duration: 10 },
  ];
  assert.deepEqual(entriesOverlappingWindow(entries, 100, 200), entries.slice(0, 3));
});

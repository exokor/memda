'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
// Perf fix: the Codex "busy status" detector was re-scanning the terminal viewport
// (translateToString + regex over ~rows lines) on essentially every write/render.
// `_terminalViewportHasCodexBusyStatus` was uncached, and `_terminalBufferShowsCodexBusyStatus`'s
// cache token includes the per-write seq, so a continuously-writing session changed the token
// every write → cache always missed → full re-scan every call. On a busy session these detectors
// (+ the repaints they trigger) dominate the main thread and can freeze the UI / wedge the loading
// overlay.
//
// Fix: a shared pure throttle decision `_codexBusyScanShouldReuse(cache, token, now, ttlMs)`:
//   - exact reuse when the buffer signature (token) is unchanged (behaviour-preserving);
//   - throttled reuse (≤ ttl) when the token changed but the last scan was < ttl ago, so a
//     streaming session re-scans at most ~once per ttl instead of once per write.
// Detection SEMANTICS are unchanged — only the re-scan FREQUENCY changes (status latency ≤ ttl,
// imperceptible and matched to the existing 140ms reconcile delay). The leaf detectors
// (_isCodexVisibleBusyTerminalLine / _translatedTerminalTextHasCodexBusyStatus) are untouched and
// covered by tests/rendering/scenarios/status-detector.spec.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));


function loadDecision() {
  // The default TTL const lives next to the function; pull it in so default-ttl behaviour matches prod.
  const ttlMatch = html.match(/const\s+CODEX_BUSY_SCAN_THROTTLE_MS\s*=\s*\d+\s*;/);
  assert.ok(ttlMatch, 'CODEX_BUSY_SCAN_THROTTLE_MS const must exist next to the throttle');
  const code = ttlMatch[0] + '\n' + extractFunctionSource(html, '_codexBusyScanShouldReuse', { kind: 'function' }).text
    + '\n; this.api = { _codexBusyScanShouldReuse, CODEX_BUSY_SCAN_THROTTLE_MS };';
  const sandbox = {};
  vm.runInNewContext(code, sandbox);
  return sandbox.api;
}

test('no cache → must scan (cannot reuse)', () => {
  const { _codexBusyScanShouldReuse } = loadDecision();
  assert.strictEqual(_codexBusyScanShouldReuse(null, 'tok', 1000, 120), false);
  assert.strictEqual(_codexBusyScanShouldReuse(undefined, 'tok', 1000, 120), false);
});

test('exact token match → reuse forever, regardless of elapsed time (behaviour-preserving)', () => {
  const { _codexBusyScanShouldReuse } = loadDecision();
  const cache = { token: 'tok', value: true, at: 0 };
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'tok', 5, 120), true);
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'tok', 10_000_000, 120), true,
    'identical buffer signature ⇒ identical result ⇒ reuse even long after ttl');
});

test('token changed but within ttl → throttled reuse (the streaming win)', () => {
  const { _codexBusyScanShouldReuse } = loadDecision();
  const cache = { token: 'seqA', value: false, at: 1000 };
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'seqB', 1000 + 119, 120), true);
});

test('token changed and ttl elapsed → must re-scan (status stays fresh ≤ ttl)', () => {
  const { _codexBusyScanShouldReuse } = loadDecision();
  const cache = { token: 'seqA', value: true, at: 1000 };
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'seqB', 1000 + 120, 120), false,
    'at exactly ttl we re-scan (>= ttl)');
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'seqB', 1000 + 500, 120), false);
});

test('default ttl is used when ttlMs is missing / non-positive', () => {
  const { _codexBusyScanShouldReuse, CODEX_BUSY_SCAN_THROTTLE_MS } = loadDecision();
  const cache = { token: 'seqA', value: false, at: 0 };
  // just under the default ttl → reuse; at/over → rescan
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'seqB', CODEX_BUSY_SCAN_THROTTLE_MS - 1), true);
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'seqB', CODEX_BUSY_SCAN_THROTTLE_MS), false);
  assert.strictEqual(_codexBusyScanShouldReuse(cache, 'seqB', 5, 0), true, 'ttl<=0 falls back to default');
});

test('streaming simulation: 100 rapid calls with an ever-changing token re-scan ~once per ttl, not every call', () => {
  const { _codexBusyScanShouldReuse } = loadDecision();
  const TTL = 120;
  let cache = null, scans = 0;
  // 100 calls over 600ms (every 6ms), token changes every call (continuous output).
  for (let i = 0; i < 100; i++) {
    const now = i * 6;
    const token = 'seq' + i;
    if (!_codexBusyScanShouldReuse(cache, token, now, TTL)) {
      scans++;
      cache = { token, value: false, at: now };
    }
  }
  // 600ms / 120ms ≈ 5 windows → ~6 scans total, NOT 100.
  assert.ok(scans <= 6, 'rescans must be bounded to ~duration/ttl; got ' + scans);
  assert.ok(scans >= 5, 'should still re-scan each ttl window for freshness; got ' + scans);
});

test('idle simulation: stable token ⇒ exactly one scan across many calls', () => {
  const { _codexBusyScanShouldReuse } = loadDecision();
  let cache = null, scans = 0;
  for (let i = 0; i < 50; i++) {
    const now = i * 50; // 2.5s of polling, buffer unchanged
    const token = 'stable';
    if (!_codexBusyScanShouldReuse(cache, token, now, 120)) {
      scans++;
      cache = { token, value: true, at: now };
    }
  }
  assert.strictEqual(scans, 1, 'an unchanging buffer must scan once, then reuse forever');
});

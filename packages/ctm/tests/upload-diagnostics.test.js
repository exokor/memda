'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');
const {
  computeUploadSeverity,
  uploadEpisodeKey,
  filterCanaryFromAgeSummary,
  markSyntheticTimeline,
} = require('../lib/upload-diagnostics');

// Severity precedence for the /api/diagnostics/uploads endpoint and the UI banner it drives.
test('computeUploadSeverity: canary failing is always error, regardless of other reasons', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: true, failureCount: 0, degraded: false, degradedReasons: [] }), 'error');
});

test('computeUploadSeverity: real upload failures are error even without a degraded reason', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 2, degraded: true, degradedReasons: ['journal-lag'] }), 'error');
});

test('computeUploadSeverity: upload-p95 reason is warning', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: true, degradedReasons: ['upload-p95'] }), 'warning');
});

test('computeUploadSeverity: journal-drain-deferred alone is info, not warning/error', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: true, degradedReasons: ['journal-drain-deferred'] }), 'info');
});

test('computeUploadSeverity: journal-lag alone is info', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: true, degradedReasons: ['journal-lag'] }), 'info');
});

test('computeUploadSeverity: not degraded at all is empty string', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: false, degradedReasons: [] }), '');
});

test('computeUploadSeverity: upload-p95 outranks a simultaneous journal reason', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: true, degradedReasons: ['upload-p95', 'journal-drain-deferred'] }), 'warning');
});

// host-stall is the calm tier -- it is degraded, but it is neither a failure nor a latency-SLI breach.
test('computeUploadSeverity: host-stall alone is info, and is outranked by upload-p95', () => {
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: true, degradedReasons: ['host-stall'] }), 'info');
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: true, degradedReasons: ['upload-p95', 'host-stall'] }), 'warning');
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 0, degraded: true, degradedReasons: ['host-stall', 'journal-lag'] }), 'info');
  assert.equal(computeUploadSeverity({ canaryFailing: false, failureCount: 1, degraded: true, degradedReasons: ['host-stall'] }), 'error');
});

// episodeKey = episodeId + ':' + severity, and '' whenever there is no run or no
// severity to fold in (a healthy status, or a severity that is not set).
test('uploadEpisodeKey: folds the episode id with its severity, empty when either is missing', () => {
  assert.equal(uploadEpisodeKey({ episodeId: 1_700_000_000_000, severity: 'warning' }), '1700000000000:warning');
  assert.equal(uploadEpisodeKey({ episodeId: 0, severity: 'warning' }), '');
  assert.equal(uploadEpisodeKey({ episodeId: 5, severity: '' }), '');
  assert.equal(uploadEpisodeKey({}), '');
  assert.equal(uploadEpisodeKey(), '');
  assert.equal(uploadEpisodeKey({ episodeId: 7, severity: 'info' }), '7:info');
  assert.equal(uploadEpisodeKey({ episodeId: 7, severity: 'error' }), '7:error');
  // Same run, escalating severity => different key (this is what re-shows a dismissed banner).
  assert.notEqual(uploadEpisodeKey({ episodeId: 7, severity: 'info' }), uploadEpisodeKey({ episodeId: 7, severity: 'warning' }));
  // New run, same severity => different key.
  assert.notEqual(uploadEpisodeKey({ episodeId: 7, severity: 'info' }), uploadEpisodeKey({ episodeId: 8, severity: 'info' }));
});

// Canary hygiene -- synthetic sessions must not leak into operator-facing surfaces.
test('filterCanaryFromAgeSummary strips canary sessions and recomputes alarmedCount', () => {
  const ageSummary = {
    sessions: {
      'real-session-1': { draftCount: 2, oldestAgeMs: 1000, alarmedCount: 1, updatedAt: 1 },
      '__ctm_image_canary__:boot-abc': { draftCount: 1, oldestAgeMs: 999999, alarmedCount: 1, updatedAt: 2 },
      'real-session-2': { draftCount: 1, oldestAgeMs: 500, alarmedCount: 0, updatedAt: 3 },
    },
    alarmedCount: 2, // global count from the reconciler, includes the canary's alarmed attachment
    ageAlarmMs: 30000,
    generatedAt: 123,
  };
  const filtered = filterCanaryFromAgeSummary(ageSummary);
  assert.deepEqual(Object.keys(filtered.sessions).sort(), ['real-session-1', 'real-session-2']);
  assert.equal(filtered.alarmedCount, 1); // only real-session-1's alarmedCount remains
  assert.equal(filtered.ageAlarmMs, 30000);
  assert.equal(filtered.generatedAt, 123);
});

test('filterCanaryFromAgeSummary is a no-op when there are no canary sessions', () => {
  const ageSummary = {
    sessions: { 'real-session-1': { draftCount: 1, oldestAgeMs: 0, alarmedCount: 0, updatedAt: 1 } },
    alarmedCount: 0,
    ageAlarmMs: 30000,
    generatedAt: 1,
  };
  const filtered = filterCanaryFromAgeSummary(ageSummary);
  assert.deepEqual(filtered.sessions, ageSummary.sessions);
  assert.equal(filtered.alarmedCount, 0);
});

test('filterCanaryFromAgeSummary handles null/missing input without throwing', () => {
  assert.equal(filterCanaryFromAgeSummary(null), null);
  assert.deepEqual(filterCanaryFromAgeSummary({}).sessions, {});
});

test('markSyntheticTimeline flags canary rows without mutating the originals', () => {
  const realRow = { sessionId: 'real-session-1', outcome: 'attached' };
  const canaryRow = { sessionId: '__ctm_image_canary__:boot-abc', outcome: 'orphaned' };
  const rows = [realRow, canaryRow];
  const marked = markSyntheticTimeline(rows);
  assert.equal(marked[0], realRow); // untouched real row is the SAME reference
  assert.equal(marked[0].synthetic, undefined);
  assert.notEqual(marked[1], canaryRow); // shallow copy, not the ring-buffer original
  assert.equal(marked[1].synthetic, true);
  assert.equal(canaryRow.synthetic, undefined); // original untouched
});

test('markSyntheticTimeline passes through non-arrays untouched', () => {
  assert.equal(markSyntheticTimeline(null), null);
});

// The endpoint's upload-episode
// fields are runtime-verified here by evaluating the REAL apiDiagnosticsUploads source
// (extracted from server.js) against stubbed module scope, so a field rename or a wrong key in the
// payload fails a test instead of only being visible by reading the handler.
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const serverAst = acorn.parse(serverSource, { ecmaVersion: 'latest', allowHashBang: true });
function handlerSource(name) {
  const stack = [serverAst];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node.type !== 'string') continue;
    if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression')
      && node.id && node.id.name === name) return serverSource.slice(node.start, node.end);
    for (const key of Object.keys(node)) {
      if (key === 'parent') continue;
      const value = node[key];
      if (Array.isArray(value)) stack.push(...value.filter(entry => entry && typeof entry.type === 'string'));
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  throw new Error(`${name} not found in server.js`);
}

async function callApiDiagnosticsUploads({ metrics, canary }) {
  const diagnostics = require('../lib/upload-diagnostics');
  const sandbox = {
    _uploadMetrics: { getStatus: () => metrics },
    _imageUploadCanary: { status: () => canary },
    imageDeliveryReconciler: null,
    computeUploadSeverity: diagnostics.computeUploadSeverity,
    uploadEpisodeKey: diagnostics.uploadEpisodeKey,
    filterCanaryFromAgeSummary: diagnostics.filterCanaryFromAgeSummary,
    markSyntheticTimeline: diagnostics.markSyntheticTimeline,
    _mediaStore: null,
    _mainThreadpoolMonitor: { snapshot: () => ({ state: 'ok', oldestPendingMs: 0, requestsPerMin: 0 }) },
    _journalLagAlarm: { getStatus: () => ({ active: false }) },
    _attachmentTimeline: { getRecent: () => [], getStatus: () => ({}) },
    _imageDeliveryCanary: { getStatus: () => ({}) },
  };
  const fn = vm.runInNewContext(`(${handlerSource('apiDiagnosticsUploads')})`, sandbox);
  let body = null;
  const res = { writeHead() {}, end(payload) { body = JSON.parse(payload); } };
  await fn({}, res, new URL('http://127.0.0.1/api/diagnostics/uploads'));
  return body;
}

test('apiDiagnosticsUploads: the episode and host-stall fields are additive and healthy/quiet when nothing is wrong', async () => {
  const payload = await callApiDiagnosticsUploads({
    metrics: { degraded: false, degradedReasons: [], failureCount: 0, episodeId: 0,
      hostStallSamples: 0, hostStallMaxMs: 0, hostStallSignal: '' },
    canary: { state: 'healthy' },
  });
  assert.equal(payload.severity, '');
  assert.equal(payload.episodeId, 0);
  assert.equal(payload.episodeKey, '');
  assert.deepEqual(payload.hostStall, { samples: 0, maxMs: 0, signal: '' });
  assert.equal(payload.threadpool.state, 'ok', 'the threadpool field is still there');
});

test('apiDiagnosticsUploads: a host-stall run reports its episode id, key and host fact', async () => {
  const payload = await callApiDiagnosticsUploads({
    metrics: { degraded: true, degradedReasons: ['host-stall'], failureCount: 0, episodeId: 1_700_000_000_000,
      hostStallSamples: 1, hostStallMaxMs: 3_186, hostStallSignal: 'main_descheduled' },
    canary: { state: 'healthy' },
  });
  assert.equal(payload.severity, 'info');
  assert.equal(payload.episodeId, 1_700_000_000_000);
  assert.equal(payload.episodeKey, '1700000000000:info');
  assert.deepEqual(payload.hostStall, { samples: 1, maxMs: 3_186, signal: 'main_descheduled' });
  assert.deepEqual(payload.degradedReasons, ['host-stall']);
});

test('apiDiagnosticsUploads: canary-only failure gets a non-empty, stable episode key', async () => {
  const payload = await callApiDiagnosticsUploads({
    // The upload metrics themselves are healthy: no run, so metrics.episodeId is 0.
    metrics: { degraded: false, degradedReasons: [], failureCount: 0, episodeId: 0,
      hostStallSamples: 0, hostStallMaxMs: 0, hostStallSignal: '' },
    canary: { state: 'failing', code: 'CTM_IMAGE_CANARY_FAILED',
      failingSince: '2023-11-14T22:13:20.500Z', failingSinceMs: 1_700_000_000_500 },
  });
  assert.equal(payload.degraded, true, 'the endpoint is degraded on the canary alone');
  assert.equal(payload.severity, 'error');
  assert.equal(payload.episodeId, 1_700_000_000_500);
  assert.equal(payload.episodeKey, '1700000000500:error');
  assert.deepEqual(payload.degradedReasons, ['synthetic-canary']);
});

test('apiDiagnosticsUploads: failing canary with no reported start yields episodeId 0 and empty key', async () => {
  const payload = await callApiDiagnosticsUploads({
    metrics: { degraded: false, degradedReasons: [], failureCount: 0, episodeId: 0,
      hostStallSamples: 0, hostStallMaxMs: 0, hostStallSignal: '' },
    canary: { state: 'failing', code: 'CTM_IMAGE_CANARY_FAILED', failingSinceMs: null },
  });
  assert.equal(payload.degraded, true);
  assert.equal(payload.severity, 'error');
  assert.equal(payload.episodeId, 0);
  assert.equal(payload.episodeKey, '');
});

test('server.js really binds uploadEpisodeKey from lib/upload-diagnostics', () => {
  // The vm harness above INJECTS the binding, so a missing import in server.js would still pass it
  // (the real handler would throw ReferenceError at runtime). Pin the destructure against the real
  // server source.
  const declarators = [];
  const stack = [serverAst];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node.type !== 'string') continue;
    if (node.type === 'VariableDeclarator') declarators.push(node);
    for (const key of Object.keys(node)) {
      if (key === 'parent') continue;
      const value = node[key];
      if (Array.isArray(value)) stack.push(...value.filter(entry => entry && typeof entry.type === 'string'));
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  const imported = declarators
    .filter(node => node.init && node.init.type === 'CallExpression'
      && node.init.callee.name === 'require'
      && node.init.arguments[0] && node.init.arguments[0].value === './lib/upload-diagnostics')
    .flatMap(node => (node.id.properties || []).map(property => property.key.name));
  assert.ok(imported.includes('uploadEpisodeKey'), `server.js imports: ${imported.join(', ')}`);
  assert.equal(typeof uploadEpisodeKey, 'function', 'lib/upload-diagnostics exports uploadEpisodeKey');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { waitFor } = require('../../../tools/wait-for');

const source = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in public/index.html`);
  const end = source.indexOf('\nfunction ', start + 1);
  assert.notEqual(end, -1, `top-level boundary after ${name} must exist`);
  return source.slice(start, end).trim();
}

function probeHarness(fetchImpl, windowOverrides = {}, timerOverrides = {}) {
  const state = {
    hostPathStatus: {},
    hostPathRequested: {},
    hostPathAttempts: 0,
    hostPathSeq: 0,
    hostPathInFlight: false,
    open: false,
    prefillCwd: '',
  };
  const sandbox = {
    window: windowOverrides,
    NS_PATH_PROBE_MAX_ATTEMPTS: 3,
    NS_PATH_PROBE_BACKOFF_MS: [250, 1000, 4000],
    _nsPathPickerState: state,
    _nsPathCandidatePaths: () => ['/tmp/project'],
    _nsNormalizeCwdForCompare: (value) => String(value || '').replace(/\/+$/, ''),
    _nsHostPathDirectoryStatus: (value) => {
      const key = String(value || '').replace(/\/+$/, '');
      const result = state.hostPathStatus[key];
      return result === 'unknown' ? undefined : result;
    },
    _nsPathOptimisticallyUsable: () => true,
    _nsPathRenderSuggestions: () => {},
    _nsPathUpdateValidation: () => {},
    _ctmDebugBreadcrumb: () => {},
    // Hub (session-commands.js): a local selection adds no X-CTM-Machine header.
    machineScopedHeaders: (headers) => Object.assign({}, headers || {}),
    getLastSessionCwd: () => '/tmp',
    document: { getElementById: () => null },
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    ...timerOverrides,
  };
  vm.runInNewContext(`${extractFunction('_nsPathRefreshHostStatus')}; this.probe = _nsPathRefreshHostStatus;`, sandbox);
  return { sandbox, state };
}

test('path-status failures terminate without a zero-backoff request storm', async () => {
  let requests = 0;
  // Every retry the probe schedules is recorded, so "no storm" is asserted as work
  // (no re-entry scheduled at all), not as elapsed time.
  const scheduledDelays = [];
  const { sandbox, state } = probeHarness(() => {
      requests += 1;
      // Keep the harness finite against the pre-fix synchronous retry tail.
      if (requests > 10) return new Promise(() => {});
      return Promise.resolve({ ok: false, json: async () => ({}) });
  }, {}, { setTimeout: (fn, ms, ...rest) => { scheduledDelays.push(ms); return setTimeout(fn, ms, ...rest); } });

  sandbox.probe();
  // Wait for the failure to be recorded (the file's hang guard bounds it) instead of
  // sleeping a fixed 20 ms and hoping the promise chain settled.
  await waitFor(() => state.hostPathStatus['/tmp/project'] === 'unknown', {
    label: 'the failed path probe records its candidate as unknown',
  });

  assert.ok(requests <= 3, `expected at most 3 path probes, observed ${requests}`);
  assert.deepEqual(scheduledDelays, [], 'a settled path probe must schedule no retry at all');
  assert.equal(state.hostPathStatus['/tmp/project'], 'unknown');
});

test('a successful response that omits a requested row resolves it as unknown', async () => {
  let requests = 0;
  const { sandbox, state } = probeHarness(() => {
    requests += 1;
    return Promise.resolve({ ok: true, json: async () => ({ ok: true, paths: [] }) });
  });

  sandbox.probe();
  await waitFor(() => state.hostPathStatus['/tmp/project'] === 'unknown', {
    label: 'an omitted requested row resolves as unknown',
  });

  assert.equal(requests, 1);
  assert.equal(state.hostPathStatus['/tmp/project'], 'unknown');
  assert.equal(state.hostPathRequested['/tmp/project'], true);
});

test('bounded probing can be disabled for rollback', async () => {
  let requests = 0;
  const { sandbox, state } = probeHarness(() => {
    requests += 1;
    if (requests > 2) return new Promise(() => {});
    return Promise.resolve({ ok: false, json: async () => ({}) });
  }, { CTM_NS_PATH_PROBE_BOUNDED: '0' });

  sandbox.probe();
  // The rollback path re-enters on a zero-delay timer: wait for the retry to actually
  // happen (the file's hang guard bounds it), never for a fixed 10 ms to pass.
  await waitFor(() => requests > 1, { label: 'the rollback path retries the probe' });

  assert.ok(requests > 1, 'legacy rollback path preserves retry behavior');
  assert.equal(state.hostPathAttempts, 0);
});

test('the bounded finally tail never directly re-enters the prober', () => {
  const body = extractFunction('_nsPathRefreshHostStatus');
  const finallyBody = body.slice(body.indexOf('.finally(function()'));
  assert.doesNotMatch(finallyBody, /if\s*\([^)]*\)\s*_nsPathRefreshHostStatus\(\)/);
  assert.match(finallyBody, /setTimeout\(_nsPathRefreshHostStatus, 0\)/);
  assert.match(finallyBody, /hostPathRetryTimer\s*=\s*setTimeout/);
});

test('new-session reset restores a fresh bounded probe budget', () => {
  const reset = extractFunction('_nsPathReset');
  assert.match(reset, /hostPathAttempts\s*=\s*0/);
  assert.match(reset, /hostPathRequested\s*=\s*\{\}/);
});

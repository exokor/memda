'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runGoliveAcceptance,
  CHECK_IDS,
  redactSecrets,
  acceptanceStepResult,
} = require('../lib/golive-acceptance');
const { createWanScan } = require('../lib/wan-scan');

// ---------------------------------------------------------------------------
// Fakes — no real network, no DB. All checks are driven purely through ctx.
// ---------------------------------------------------------------------------

function fakeFetch(handler) {
  return async (url, options = {}) => {
    const status = await handler(String(url), options);
    return {
      status,
      ok: status >= 200 && status < 300,
    };
  };
}

function statusRouter(routes, fallback = 404) {
  // routes: array of [matcher(url) => bool, status]
  return (url) => {
    for (const [matches, status] of routes) {
      if (matches(url)) return status;
    }
    return fallback;
  };
}

function findCheck(result, id) {
  return result.checks.find((c) => c.id === id);
}

test('acceptanceStepResult preserves verified, pending, and failed wizard result shapes', () => {
  const checks = [{ id: 'public_check', status: 'pass' }];
  assert.deepEqual(acceptanceStepResult({ ok: true, checks }), {
    status: 'verified',
    detail: 'All acceptance checks passed.',
    evidence: checks,
  });
  assert.deepEqual(acceptanceStepResult({ ok: false, checks }), {
    status: 'pending',
    detail: 'Required acceptance evidence is incomplete.',
    evidence: checks,
  });

  const failedChecks = [{ id: 'public_check', status: 'fail' }];
  assert.deepEqual(acceptanceStepResult({ ok: false, checks: failedChecks }), {
    status: 'failed',
    detail: 'One or more acceptance checks failed.',
    evidence: failedChecks,
  });
});

function baseCtx(overrides = {}) {
  return {
    publicOrigin: 'https://public.example.test',
    privateUrl: 'https://private.example.test',
    expectedInstanceId: 'ctm-box-a-3456',
    timeoutMs: 2000,
    ...overrides,
  };
}

function allRequiredHttpChecksPass(wanScan) {
  return baseCtx({
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
    wanScan,
  });
}

async function assertRequiredWanEvidenceIncomplete(scan) {
  const result = await runGoliveAcceptance(allRequiredHttpChecksPass({ scan }));
  const wanCheck = findCheck(result, 'wan_exposure_scan');
  assert.equal(wanCheck.status, 'skipped');
  assert.ok(wanCheck.evidence.length > 0, 'missing WAN evidence is explained');
  for (const check of result.checks.filter((item) => item.required && item.id !== 'wan_exposure_scan')) {
    assert.equal(check.status, 'pass', `${check.id} is supplied by a deterministic fake`);
  }
  assert.equal(result.complete, false);
  assert.equal(result.ok, false);
  return wanCheck;
}

// ---------------------------------------------------------------------------
// Shape / never-throws / ok computation
// ---------------------------------------------------------------------------

test('runGoliveAcceptance never throws and always returns the full check set', async () => {
  const result = await runGoliveAcceptance();
  assert.equal(typeof result.ok, 'boolean');
  assert.equal(typeof result.ran_at, 'string');
  assert.equal(result.checks.length, CHECK_IDS.length);
  const ids = result.checks.map((c) => c.id);
  assert.deepEqual(ids, CHECK_IDS.slice());
  for (const check of result.checks) {
    assert.ok(['pass', 'fail', 'skipped'].includes(check.status), `${check.id} has valid status`);
  }
});

test('runGoliveAcceptance treats undefined/empty ctx as all-skippable, not a crash', async () => {
  const result = await runGoliveAcceptance({});
  assert.equal(result.ok, false); // skipped required checks are not readiness
  assert.equal(result.complete, false);
  for (const check of result.checks) {
    assert.equal(check.status, 'skipped');
  }
});

test('runGoliveAcceptance marks required checks and reports required_check_ids', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    deviceToken: 'disposable-test-token-abc123',
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('/api/recent-sessions'), 200],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
    wanScan: { scan: async () => ({ findings: [] }) },
  }));
  assert.deepEqual(result.required_check_ids, [
    'public_unauth_api_rejected',
    'public_static_bootstrap_ok',
    'public_ws_ticket_required',
    'instance_identity_match',
    'scoped_token_limits',
    'revocation_closes_access',
    'private_path_alive',
    'wan_exposure_scan',
  ]);
  for (const check of result.checks) {
    assert.equal(typeof check.required, 'boolean');
  }
});

test('an empty device token does not require scoped-token or revocation checks', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    deviceToken: '',
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
  }));

  assert.ok(!result.required_check_ids.includes('scoped_token_limits'));
  assert.ok(!result.required_check_ids.includes('revocation_closes_access'));
  assert.equal(findCheck(result, 'scoped_token_limits').required, false);
  assert.equal(findCheck(result, 'revocation_closes_access').required, false);
});

test('a throwing check dependency fails only that check; the run continues and completes', async () => {
  const ctx = baseCtx({
    getManifest: () => {
      throw new Error('manifest reader exploded');
    },
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(result.ok, false);
  const identity = findCheck(result, 'instance_identity_match');
  assert.equal(identity.status, 'fail');
  assert.match(identity.error, /manifest reader exploded/);
  // Checks after the throwing one still ran.
  assert.equal(findCheck(result, 'scoped_token_limits').status, 'skipped');
  assert.equal(findCheck(result, 'private_path_alive').status, 'pass');
  assert.equal(findCheck(result, 'wan_exposure_scan').status, 'skipped');
});

test('a hanging check dependency is bounded by the per-check timeout and fails, run continues', async () => {
  const ctx = baseCtx({
    timeoutMs: 60,
    publicOrigin: 'https://public.example.test',
    privateUrl: 'https://private.example.test',
    fetchImpl: fakeFetch((url) => {
      if (url.endsWith('/api/sessions')) return new Promise(() => {}); // never resolves
      if (url.endsWith('/api/setup/network')) return 401;
      if (url.endsWith('/')) return 200;
      if (url.endsWith('/livez')) return 200;
      return 404;
    }),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
  });
  // Bounded-timeout correctness is proved below by the check failing with a "timed out"
  // error, not by wall-clock time; a real hang is caught by the runner's per-file timeout.
  const result = await runGoliveAcceptance(ctx);
  const unauth = findCheck(result, 'public_unauth_api_rejected');
  assert.equal(unauth.status, 'fail');
  assert.match(unauth.evidence + (unauth.error || ''), /timed out/i);
  // Later checks still executed.
  assert.equal(findCheck(result, 'public_static_bootstrap_ok').status, 'pass');
});

// ---------------------------------------------------------------------------
// 1. public_unauth_api_rejected
// ---------------------------------------------------------------------------

test('public_unauth_api_rejected: skipped without publicOrigin', async () => {
  const result = await runGoliveAcceptance(baseCtx({ publicOrigin: '' }));
  assert.equal(findCheck(result, 'public_unauth_api_rejected').status, 'skipped');
});

test('public_unauth_api_rejected: pass when both probed paths reject unauthenticated GETs', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
    ])),
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'public_unauth_api_rejected');
  assert.equal(check.status, 'pass');
  assert.match(check.evidence, /api\/sessions=403/);
  assert.match(check.evidence, /api\/setup\/network=401/);
});

test('public_unauth_api_rejected: fail when an unauthenticated GET returns 200', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 200],
      [(u) => u.endsWith('/api/setup/network'), 401],
    ])),
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'public_unauth_api_rejected');
  assert.equal(check.status, 'fail');
  assert.match(check.evidence, /returned 200/);
});

test('public_unauth_api_rejected: fail on an unexpected non-40x status', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 500],
    ])),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(findCheck(result, 'public_unauth_api_rejected').status, 'fail');
});

test('public_unauth_api_rejected: fail on network error', async () => {
  const ctx = baseCtx({
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'public_unauth_api_rejected');
  assert.equal(check.status, 'fail');
  assert.match(check.error, /ECONNREFUSED/);
});

// ---------------------------------------------------------------------------
// 2. public_static_bootstrap_ok
// ---------------------------------------------------------------------------

test('public_static_bootstrap_ok: skipped without publicOrigin', async () => {
  const result = await runGoliveAcceptance(baseCtx({ publicOrigin: '' }));
  assert.equal(findCheck(result, 'public_static_bootstrap_ok').status, 'skipped');
});

test('public_static_bootstrap_ok: pass on a non-5xx status', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([[(u) => u.endsWith('.test/'), 200]])),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(findCheck(result, 'public_static_bootstrap_ok').status, 'pass');
});

test('public_static_bootstrap_ok: fail on a 5xx status', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([[(u) => u.endsWith('.test/'), 503]])),
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'public_static_bootstrap_ok');
  assert.equal(check.status, 'fail');
  assert.match(check.evidence, /503/);
});

// ---------------------------------------------------------------------------
// 3. public_ws_ticket_required
// ---------------------------------------------------------------------------

test('public_ws_ticket_required: skipped without publicOrigin', async () => {
  const result = await runGoliveAcceptance(baseCtx({ publicOrigin: '' }));
  assert.equal(findCheck(result, 'public_ws_ticket_required').status, 'skipped');
});

test('public_ws_ticket_required: pass when upgrade never completes', async () => {
  const ctx = baseCtx({
    httpRequestImpl: async ({ url }) => {
      assert.match(url, /^wss:\/\//);
      return { upgraded: false, statusCode: 400 };
    },
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(findCheck(result, 'public_ws_ticket_required').status, 'pass');
});

test('public_ws_ticket_required: pass when upgrade completes (101) but closes promptly', async () => {
  const ctx = baseCtx({
    httpRequestImpl: async () => ({ upgraded: true, statusCode: 101, closedPromptly: true, closeCode: 4001 }),
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'public_ws_ticket_required');
  assert.equal(check.status, 'pass');
  assert.match(check.evidence, /101/);
});

test('public_ws_ticket_required: fail when the connection stays open without a ticket', async () => {
  const ctx = baseCtx({
    httpRequestImpl: async () => ({ upgraded: true, statusCode: 101, closedPromptly: false }),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(findCheck(result, 'public_ws_ticket_required').status, 'fail');
});

test('public_ws_ticket_required: fail on probe error', async () => {
  const ctx = baseCtx({
    httpRequestImpl: async () => ({ error: 'socket hang up' }),
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'public_ws_ticket_required');
  assert.equal(check.status, 'fail');
  assert.match(check.evidence, /socket hang up/);
});

// ---------------------------------------------------------------------------
// 4. instance_identity_match
// ---------------------------------------------------------------------------

test('instance_identity_match: skipped without a manifest getter', async () => {
  const result = await runGoliveAcceptance(baseCtx({ getManifest: undefined }));
  assert.equal(findCheck(result, 'instance_identity_match').status, 'skipped');
});

test('instance_identity_match: skipped without an expected instance id', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    expectedInstanceId: '',
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
  }));
  assert.equal(findCheck(result, 'instance_identity_match').status, 'skipped');
});

test('instance_identity_match: pass when the manifest instance id matches', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
  }));
  const check = findCheck(result, 'instance_identity_match');
  assert.equal(check.status, 'pass');
  assert.match(check.evidence, /ctm-box-a-3456/);
});

test('instance_identity_match: fail on mismatch, evidence carries both values', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    getManifest: async () => ({ instanceId: 'ctm-drifted-9999' }),
  }));
  const check = findCheck(result, 'instance_identity_match');
  assert.equal(check.status, 'fail');
  assert.match(check.evidence, /ctm-box-a-3456/);
  assert.match(check.evidence, /ctm-drifted-9999/);
});

// ---------------------------------------------------------------------------
// 5. scoped_token_limits
// ---------------------------------------------------------------------------

test('scoped_token_limits: skipped without a device token', async () => {
  const result = await runGoliveAcceptance(baseCtx({ deviceToken: undefined }));
  assert.equal(findCheck(result, 'scoped_token_limits').status, 'skipped');
  assert.match(findCheck(result, 'scoped_token_limits').evidence, /no test device token/);
});

test('scoped_token_limits: pass when read succeeds and admin probe is rejected', async () => {
  const ctx = baseCtx({
    deviceToken: 'disposable-test-token-abc123',
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/recent-sessions'), 200],
    ])),
    adminProbe: async ({ token }) => {
      assert.equal(token, 'disposable-test-token-abc123');
      return { status: 403 };
    },
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'scoped_token_limits');
  assert.equal(check.status, 'pass');
  assert.match(check.evidence, /read=200/);
  assert.match(check.evidence, /admin=403/);
});

test('scoped_token_limits: fail when the read probe does not succeed', async () => {
  const ctx = baseCtx({
    deviceToken: 'disposable-test-token-abc123',
    fetchImpl: fakeFetch(statusRouter([[(u) => u.endsWith('/api/recent-sessions'), 401]])),
    adminProbe: async () => ({ status: 403 }),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(findCheck(result, 'scoped_token_limits').status, 'fail');
});

test('scoped_token_limits: fail when the admin probe is allowed (200)', async () => {
  const ctx = baseCtx({
    deviceToken: 'disposable-test-token-abc123',
    fetchImpl: fakeFetch(statusRouter([[(u) => u.endsWith('/api/recent-sessions'), 200]])),
    adminProbe: async () => ({ status: 200 }),
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'scoped_token_limits');
  assert.equal(check.status, 'fail');
  assert.match(check.evidence, /admin probe returned 200/);
});

test('scoped_token_limits: default admin probe hits /api/setup/network when none injected', async () => {
  const ctx = baseCtx({
    deviceToken: 'disposable-test-token-abc123',
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/recent-sessions'), 200],
      [(u) => u.endsWith('/api/setup/network'), 403],
    ])),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(findCheck(result, 'scoped_token_limits').status, 'pass');
});

// ---------------------------------------------------------------------------
// 6. revocation_closes_access
// ---------------------------------------------------------------------------

test('revocation_closes_access: skipped without a revokeProbe', async () => {
  const result = await runGoliveAcceptance(baseCtx());
  const check = findCheck(result, 'revocation_closes_access');
  assert.equal(check.status, 'skipped');
  assert.match(check.evidence, /disposable device token/);
});

test('revocation_closes_access: pass when the probe reports access closed', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    revokeProbe: async () => ({ ok: true, evidence: 'ws closed within 400ms of revoke' }),
  }));
  const check = findCheck(result, 'revocation_closes_access');
  assert.equal(check.status, 'pass');
  assert.match(check.evidence, /closed within 400ms/);
});

test('revocation_closes_access: fail when the probe reports access stayed open', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    revokeProbe: async () => ({ ok: false, evidence: 'revoked device still connected after 2s' }),
  }));
  const check = findCheck(result, 'revocation_closes_access');
  assert.equal(check.status, 'fail');
  assert.match(check.evidence, /still connected/);
});

test('revocation_closes_access: fail when the probe throws', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    revokeProbe: async () => { throw new Error('revoke API unreachable'); },
  }));
  const check = findCheck(result, 'revocation_closes_access');
  assert.equal(check.status, 'fail');
  assert.match(check.error, /revoke API unreachable/);
});

// ---------------------------------------------------------------------------
// 7. private_path_alive
// ---------------------------------------------------------------------------

test('private_path_alive: skipped without privateUrl', async () => {
  const result = await runGoliveAcceptance(baseCtx({ privateUrl: '' }));
  assert.equal(findCheck(result, 'private_path_alive').status, 'skipped');
});

test('private_path_alive: pass on 200', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([[(u) => u.endsWith('/livez'), 200]])),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(findCheck(result, 'private_path_alive').status, 'pass');
});

test('private_path_alive: fail on non-200', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([[(u) => u.endsWith('/livez'), 503]])),
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'private_path_alive');
  assert.equal(check.status, 'fail');
  assert.match(check.evidence, /503/);
});

// ---------------------------------------------------------------------------
// 8. wan_exposure_scan
// ---------------------------------------------------------------------------

test('wan_exposure_scan: skipped when no wanScan is configured', async () => {
  const result = await runGoliveAcceptance(baseCtx());
  const check = findCheck(result, 'wan_exposure_scan');
  assert.equal(check.status, 'skipped');
  assert.match(check.evidence, /GW-7/);
});

test('wan_exposure_scan: pass when the scan finds no open ports', async () => {
  const ctx = baseCtx({
    wanScan: {
      scan: async () => ({
        ran_at: '2026-07-10T00:00:00.000Z',
        wan_ip: '203.0.113.5',
        method: 'direct_connect',
        findings: [
          { port: 22, state: 'closed', evidence: 'refused' },
          { port: 3456, state: 'closed', evidence: 'refused' },
          { port: 3457, state: 'filtered', evidence: 'timeout' },
        ],
        caveats: ['hairpin NAT caveat text'],
      }),
    },
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'wan_exposure_scan');
  assert.equal(check.status, 'pass');
  assert.match(check.evidence, /203\.0\.113\.5/);
  assert.match(check.evidence, /22=closed/);
  assert.match(check.evidence, /hairpin NAT caveat text/);
});

test('wan_exposure_scan: null scan result is skipped and blocks required readiness', async () => {
  const check = await assertRequiredWanEvidenceIncomplete(async () => null);
  assert.match(check.evidence, /usable result.*rerun/i);
});

test('wan_exposure_scan: empty discovery-failure result is skipped and blocks required readiness', async () => {
  const check = await assertRequiredWanEvidenceIncomplete(async () => ({
    ran_at: '2026-07-10T00:00:00.000Z',
    wan_ip: null,
    method: 'direct_connect',
    findings: [],
    caveats: [
      'WAN IP discovery failed: fixture discovery unavailable',
      'No findings — could not identify a target to probe.',
    ],
  }));
  assert.match(check.evidence, /valid WAN IPv4 address.*discovery.*rerun/i);
  assert.doesNotMatch(check.evidence, /fixture discovery unavailable/);
});

test('wan_exposure_scan: actual createWanScan discovery failure is skipped and blocks required readiness', async () => {
  const wanScan = createWanScan({
    discoverWanIp: async () => { throw new Error('fixture discovery unavailable'); },
  });
  const check = await assertRequiredWanEvidenceIncomplete(wanScan.scan);
  assert.match(check.evidence, /valid WAN IPv4 address.*discovery.*rerun/i);
  assert.doesNotMatch(check.evidence, /fixture discovery unavailable/);
});

test('wan_exposure_scan: malformed result, invalid address, and missing findings are skipped', async () => {
  const cases = [
    ['non-object result', 'unavailable', /usable result/i],
    ['invalid WAN IPv4', { wan_ip: '999.0.0.1', findings: [{ port: 22, state: 'closed' }] }, /valid WAN IPv4/i],
    ['missing WAN IPv4', { findings: [{ port: 22, state: 'closed' }] }, /valid WAN IPv4/i],
    ['empty findings', { wan_ip: '203.0.113.5', findings: [] }, /no port findings/i],
    ['non-array findings', { wan_ip: '203.0.113.5', findings: 'closed' }, /no port findings/i],
  ];

  for (const [name, scanResult, evidencePattern] of cases) {
    const check = await assertRequiredWanEvidenceIncomplete(async () => scanResult);
    assert.match(check.evidence, evidencePattern, name);
  }
});

test('wan_exposure_scan: unknown or invalid finding state is skipped and blocks required readiness', async () => {
  const check = await assertRequiredWanEvidenceIncomplete(async () => ({
    wan_ip: '203.0.113.5',
    method: 'direct_connect',
    findings: [
      { port: 22, state: 'closed' },
      { port: 3456, state: 'unknown', evidence: 'probe failed' },
      null,
    ],
    caveats: ['hairpin NAT caveat text'],
  }));
  assert.match(check.evidence, /invalid port state.*inspect.*rerun/i);
  assert.doesNotMatch(check.evidence, /probe failed/);
});

test('wan_exposure_scan: open finding fails even when the address is invalid', async () => {
  const result = await runGoliveAcceptance(allRequiredHttpChecksPass({
    scan: async () => ({
      wan_ip: null,
      method: 'direct_connect',
      findings: [{ port: 3456, state: 'open' }],
      caveats: [],
    }),
  }));
  const check = findCheck(result, 'wan_exposure_scan');
  assert.equal(check.status, 'fail');
  assert.match(check.error, /3456/);
  assert.equal(result.complete, false);
  assert.equal(result.ok, false);
});

test('wan_exposure_scan: fail when the scan finds an open port, naming it in the error', async () => {
  const ctx = baseCtx({
    wanScan: {
      scan: async () => ({
        ran_at: '2026-07-10T00:00:00.000Z',
        wan_ip: '203.0.113.5',
        method: 'direct_connect',
        findings: [
          { port: 22, state: 'closed', evidence: 'refused' },
          { port: 3456, state: 'open', evidence: 'connected' },
        ],
        caveats: [],
      }),
    },
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'wan_exposure_scan');
  assert.equal(check.status, 'fail');
  assert.match(check.error, /3456/);
});

test('wan_exposure_scan: fail when the scanner throws or times out, run continues', async () => {
  const ctx = baseCtx({
    wanScan: { scan: async () => { throw new Error('scanner exploded'); } },
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'wan_exposure_scan');
  assert.equal(check.status, 'fail');
  assert.match(check.error, /scanner exploded/);
});

// ---------------------------------------------------------------------------
// ok computation across the whole run
// ---------------------------------------------------------------------------

test('ok is false if any single check fails, even when others pass or skip', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 503], // fails
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(result.ok, false);
  assert.equal(findCheck(result, 'private_path_alive').status, 'fail');
});

test('ok is true when failing checks are absent and only skips remain among passes', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
    // deviceToken/revokeProbe intentionally omitted -> those two skip.
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(result.ok, true);
  const statuses = result.checks.map((c) => c.status);
  assert.ok(statuses.includes('skipped'));
  assert.ok(!statuses.includes('fail'));
});

test('a fully evidenced required set is complete while optional checks skip', async () => {
  const ctx = baseCtx({
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
  });
  const result = await runGoliveAcceptance(ctx);
  assert.equal(result.complete, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.required_check_ids, [
    'public_unauth_api_rejected',
    'public_static_bootstrap_ok',
    'public_ws_ticket_required',
    'instance_identity_match',
    'private_path_alive',
  ]);
  assert.equal(findCheck(result, 'revocation_closes_access').status, 'skipped');
  assert.equal(findCheck(result, 'wan_exposure_scan').status, 'skipped');
});

test('successful HTTP, WS, and private probes do not complete readiness without pinned identity proof', async () => {
  const probes = {
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
  };

  const wrongIdentity = await runGoliveAcceptance(baseCtx({
    ...probes,
    getManifest: async () => ({ instanceId: 'ctm-drifted-9999' }),
  }));
  assert.equal(findCheck(wrongIdentity, 'instance_identity_match').status, 'fail');
  assert.equal(wrongIdentity.complete, false);
  assert.equal(wrongIdentity.ok, false);

  const missingManifest = await runGoliveAcceptance(baseCtx({
    ...probes,
    getManifest: undefined,
  }));
  assert.equal(findCheck(missingManifest, 'instance_identity_match').status, 'skipped');
  assert.equal(missingManifest.complete, false);
  assert.equal(missingManifest.ok, false);
});

test('a configured device with omitted revocation evidence is incomplete', async () => {
  const result = await runGoliveAcceptance(baseCtx({
    deviceToken: 'disposable-test-token-abc123',
    fetchImpl: fakeFetch(statusRouter([
      [(u) => u.endsWith('/api/sessions'), 403],
      [(u) => u.endsWith('/api/setup/network'), 401],
      [(u) => u.endsWith('/api/recent-sessions'), 200],
      [(u) => u.endsWith('.test/'), 200],
      [(u) => u.endsWith('/livez'), 200],
    ])),
    httpRequestImpl: async () => ({ upgraded: false, statusCode: 400 }),
    getManifest: async () => ({ instanceId: 'ctm-box-a-3456' }),
    adminProbe: async () => ({ status: 403 }),
  }));
  assert.equal(findCheck(result, 'scoped_token_limits').status, 'pass');
  assert.equal(findCheck(result, 'revocation_closes_access').status, 'skipped');
  assert.ok(result.required_check_ids.includes('revocation_closes_access'));
  assert.equal(result.complete, false);
  assert.equal(result.ok, false);
});

// ---------------------------------------------------------------------------
// Evidence redaction
// ---------------------------------------------------------------------------

test('redactSecrets masks bearer tokens, key=value secrets, and long opaque tokens', () => {
  const raw = 'Authorization: Bearer fake-bearer-token token=test-secret-value plain status 403';
  const redacted = redactSecrets(raw);
  assert.ok(!redacted.includes('fake-bearer-token'));
  assert.ok(!redacted.includes('test-secret-value'));
  assert.match(redacted, /Bearer \[redacted\]/);
  assert.match(redacted, /token=\[redacted\]/);
  assert.match(redacted, /403/); // structural info survives
});

test('redactSecrets preserves short structural evidence (status codes, ids, hosts)', () => {
  const raw = 'unauthenticated GET /api/sessions returned 403; instance id ctm-box-a-3456';
  const redacted = redactSecrets(raw);
  assert.equal(redacted, raw);
});

test('end-to-end: a leaked secret inside a thrown error is redacted before reaching check evidence', async () => {
  // A lowercase identifier of >= 32 chars: still long enough for redactSecrets' opaque-token
  // fallback (lib/golive-acceptance.js:56 requires 32+), so the assertion below keeps its teeth.
  const secret = 'zzz-device-token-value-that-should-never-appear';
  const ctx = baseCtx({
    fetchImpl: async () => { throw new Error(`request to https://public.example.test/api/sessions?ws_ticket=${secret} failed`); },
  });
  const result = await runGoliveAcceptance(ctx);
  const check = findCheck(result, 'public_unauth_api_rejected');
  assert.equal(check.status, 'fail');
  assert.ok(!check.error.includes(secret), 'raw secret must not appear in check.error');
  assert.ok(!check.evidence.includes(secret), 'raw secret must not appear in check.evidence');
});

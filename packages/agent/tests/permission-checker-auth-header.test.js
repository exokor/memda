'use strict';

// Every CTM call site in tools/permission-checker.js sends the CTM token as
// `Authorization: Bearer <token>`, never as a `token` query parameter.
//
// Three call sites are covered, all of them through the REAL functions with a stubbed global.fetch:
//   checkPermission()       -> POST /api/permissions/check
//   registerEscalation()    -> POST /api/permissions/memda-register
//   recordPermissionEvent() -> POST /api/permissions/memda-record
//
// The stub records (url, headers) for every request, so the assertion is about the bytes that would
// have left the process — the same thing a proxy log or a crash report would see.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  checkPermission,
  registerEscalation,
  recordPermissionEvent,
  configure,
} = require('../tools/permission-checker');

const CTM_URL = 'http://localhost:59999';
const TOKEN = 'ctm-token-ac-s4b';

function installFetchStub(responder) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const headers = opts.headers || {};
    calls.push({
      url: String(url),
      method: String(opts.method || 'GET'),
      headers,
      authorization: headers.Authorization ?? headers.authorization ?? null,
    });
    return responder(String(url), opts);
  };
  return { calls, restore: () => { global.fetch = original; } };
}

function assertNoQueryToken(call) {
  const parsed = new URL(call.url);
  assert.equal(parsed.searchParams.get('token'), null, `token leaked into the query string: ${call.url}`);
  assert.equal(parsed.search, '', `unexpected query string on ${call.url}`);
}

const okJson = (payload) => async () => ({ ok: true, status: 200, json: async () => payload });

test('AC-S4b: all three CTM call sites send Authorization: Bearer and no token query param', async () => {
  const stub = installFetchStub((url) => {
    if (url.includes('/api/permissions/check')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          decision: 'allow',
          source: 'ctm-auto-approver:auto',
          reason: 'unified decider',
          actionHash: 'a'.repeat(64),
          trace: [{ gate: 'deterministic-policy', outcome: 'allow' }],
          degraded: false,
        }),
      };
    }
    if (url.includes('/api/permissions/memda-register')) return okJson({ rowId: 7 })();
    return okJson({ ok: true })();
  });
  configure({ ctmUrl: CTM_URL, ctmToken: TOKEN });
  try {
    const verdict = await checkPermission({
      tool: 'run_shell',
      command: 'mkdir -p build',
      commandClauses: [['mkdir', '-p', 'build']],
      projectPath: '/repo',
      mode: 'build',
      sessionId: 's-1',
    });
    assert.equal(verdict.decision, 'allow');

    const rowId = await registerEscalation({
      requestId: 'req-1',
      tool: 'run_shell',
      command: 'rm -rf build',
      projectPath: '/repo',
      sessionId: 's-1',
      reason: 'destructive',
    });
    assert.equal(rowId, 7);

    const recorded = await recordPermissionEvent({
      requestId: 'req-1',
      tool: 'run_shell',
      command: 'rm -rf build',
      decision: 'ask',
      reason: 'destructive',
      sessionId: 's-1',
      projectPath: '/repo',
    });
    assert.equal(recorded, true);

    const paths = stub.calls.map((call) => new URL(call.url).pathname);
    for (const expected of ['/api/permissions/check', '/api/permissions/memda-register', '/api/permissions/memda-record']) {
      assert.ok(paths.includes(expected), `no call reached ${expected} (saw ${paths.join(', ')})`);
    }
    for (const call of stub.calls) {
      assertNoQueryToken(call);
      assert.equal(call.authorization, `Bearer ${TOKEN}`, `${call.method} ${call.url} must carry the bearer token`);
      assert.equal(call.method, 'POST');
    }
  } finally {
    stub.restore();
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

test('AC-S4b: with no token configured the calls carry no Authorization header at all (and still no query token)', async () => {
  const stub = installFetchStub((url) => {
    if (url.includes('/api/permissions/check')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ decision: 'allow', source: 'ctm-auto-approver:auto', reason: 'unified decider', actionHash: 'a'.repeat(64), trace: [], degraded: false }),
      };
    }
    return okJson({ ok: true })();
  });
  configure({ ctmUrl: CTM_URL, ctmToken: '' });
  try {
    await checkPermission({ tool: 'run_shell', command: 'mkdir -p build', commandClauses: [['mkdir', '-p', 'build']], projectPath: '/repo', mode: 'build' });
    await recordPermissionEvent({ requestId: 'req-2', tool: 'run_shell', command: 'ls', decision: 'allow' });
    assert.ok(stub.calls.length >= 2, 'expected the check and record calls');
    for (const call of stub.calls) {
      assertNoQueryToken(call);
      assert.equal(call.authorization, null, 'an unconfigured token must never become "Bearer undefined"');
    }
  } finally {
    stub.restore();
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

'use strict';

// regression tests for bin/relay-origin-probe.js — the READ-ONLY relay-origin check. Every test
// injects `fetchImpl` and a `credential` reader, so no test dials a real origin and no test ever holds
// a real pool token. The identity step runs the REAL lib/peer-identity.js `verifyOriginIdentity` against
// the injected fetch (the production proof path), and the attach step runs the REAL signer.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runProbe,
  parseArgs,
  validateOrigin,
  isLoopbackHost,
  computeVerdict,
  formatTable,
  main,
  EXIT_ACCEPTED,
  EXIT_NOT_ACCEPTED,
  EXIT_USAGE,
  ATTACH_NOTE,
} = require('../bin/relay-origin-probe');

const { verifyOriginIdentity } = require('../lib/peer-identity');
const { signOutboundPeerHeaders } = require('../lib/peer-sign');

// A token distinct enough that its presence anywhere on a stream is unambiguous. It is never a real
// `ctmpool1_` secret — the tests never touch the pool store.
// A fresh test-only value per run: the `ctmpool1_` prefix is the format the probe's Bearer header
// assertion checks; the random tail is generated here, never a checked-in credential.
const TOKEN = `ctmpool1_${require('node:crypto').randomBytes(12).toString('hex')}`;

/** A fetch double: routes by pathname; an entry may be `{status, body}`, `{status, text}` or `{throw:true}`. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    calls.push({ url, method: init.method, headers: init.headers, pathname });
    const entry = routes[pathname];
    if (!entry) throw new Error(`no route for ${pathname}`);
    if (entry.throw) throw new Error('connection refused');
    return {
      status: entry.status,
      text: async () => (entry.text === undefined ? JSON.stringify(entry.body || {}) : entry.text),
    };
  };
  impl.calls = calls;
  return impl;
}

function identityDeps(fetchImpl, overrides = {}) {
  return {
    fetchImpl,
    credential: { present: true, token: TOKEN },
    verifyOriginIdentity,
    signOutboundPeerHeaders,
    resolveCoordinatorId: () => '',
    ...overrides,
  };
}

/** Run `fn` with stdout/stderr captured; returns `{ code, out, err }`. */
async function captureStreams(fn) {
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  let out = '';
  let err = '';
  process.stdout.write = (chunk) => { out += String(chunk); return true; };
  process.stderr.write = (chunk) => { err += String(chunk); return true; };
  let code;
  try {
    code = await fn();
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  return { code, out, err };
}

// ── the six named acceptance cases ──────────────────────────────────────────────────────────────────

test('accepted: identity proves the coordinator and the credential is accepted', async () => {
  const fetchImpl = fakeFetch({
    '/api/instance/manifest': { status: 200, body: { instanceId: 'coord-1' } },
    '/api/reach/attach': { status: 401 }, // the non-upgrade refusal: labelled, not decisory
  });
  const report = await runProbe({ origin: 'https://relay.example', coordinatorId: 'coord-1' }, identityDeps(fetchImpl));

  assert.equal(report.verdict, 'ACCEPTED');
  assert.equal(report.exitCode, EXIT_ACCEPTED);
  assert.equal(report.identity.outcome, 'ok');
  assert.equal(report.identity.instanceId, 'coord-1');
  assert.equal(report.credential.present, true);
  assert.equal(report.credential.status, 200);
  assert.equal(report.attach.status, 401);
  assert.equal(report.attach.note, ATTACH_NOTE);
  // The manifest request carried the pool bearer; the attach request carried it too.
  assert.equal(fetchImpl.calls[0].pathname, '/api/instance/manifest');
  assert.match(String(fetchImpl.calls[0].headers.authorization || ''), /^Bearer ctmpool1_/);
  assert.equal(fetchImpl.calls[1].pathname, '/api/reach/attach');
  assert.equal(String(fetchImpl.calls[1].headers.authorization), `Bearer ${TOKEN}`);
});

test('rejected: a 401 on the authenticated manifest read is REJECTED(401)', async () => {
  const fetchImpl = fakeFetch({ '/api/instance/manifest': { status: 401 } });
  const report = await runProbe({ origin: 'https://relay.example', coordinatorId: 'coord-1' }, identityDeps(fetchImpl));
  assert.equal(report.verdict, 'REJECTED(401)');
  assert.equal(report.exitCode, EXIT_NOT_ACCEPTED);
  assert.equal(report.identity.outcome, 'refused');
  assert.equal(report.identity.status, 401);
});

test('identity mismatch: a 2xx manifest naming another instance is IDENTITY_MISMATCH', async () => {
  const fetchImpl = fakeFetch({ '/api/instance/manifest': { status: 200, body: { instanceId: 'someone-else' } } });
  const report = await runProbe({ origin: 'https://relay.example', coordinatorId: 'coord-1' }, identityDeps(fetchImpl));
  assert.equal(report.verdict, 'IDENTITY_MISMATCH');
  assert.equal(report.identity.outcome, 'mismatch');
  assert.equal(report.identity.instanceId, 'someone-else');
});

test('unreachable: a fetch that never completes is UNREACHABLE', async () => {
  const fetchImpl = fakeFetch({ '/api/instance/manifest': { throw: true } });
  const report = await runProbe({ origin: 'https://relay.example', coordinatorId: 'coord-1' }, identityDeps(fetchImpl));
  assert.equal(report.verdict, 'UNREACHABLE');
  assert.equal(report.identity.outcome, 'unreachable');
});

test('never prints the credential: the token is absent from both the table and the JSON', async () => {
  const fetchImpl = fakeFetch({
    '/api/instance/manifest': { status: 200, body: { instanceId: 'coord-1' } },
    '/api/reach/attach': { status: 401 },
  });
  const deps = identityDeps(fetchImpl);

  const table = await captureStreams(() => main(['--origin', 'https://relay.example', '--coordinator-id', 'coord-1'], deps));
  assert.equal(table.code, EXIT_ACCEPTED);
  assert.ok(table.out.includes('verdict: ACCEPTED'), table.out);
  assert.ok(table.out.includes('credential  present=present'), table.out);
  assert.ok(!table.out.includes(TOKEN), 'the token must never reach stdout');
  assert.ok(!table.err.includes(TOKEN), 'the token must never reach stderr');

  const json = await captureStreams(() => main(['--origin', 'https://relay.example', '--coordinator-id', 'coord-1', '--json'], deps));
  assert.equal(json.code, EXIT_ACCEPTED);
  assert.ok(!json.out.includes(TOKEN), 'the token must never reach the JSON stdout');
  const parsed = JSON.parse(json.out.trim());
  assert.equal(parsed.verdict, 'ACCEPTED');
  assert.equal(parsed.credential.present, true);
});

test('refuses a plain-http origin (and a remote one even with --allow-http-loopback)', async () => {
  assert.equal(validateOrigin('http://relay.example').ok, false);
  assert.equal(validateOrigin('http://relay.example', { allowHttpLoopback: true }).ok, false);
  assert.equal(validateOrigin('https://relay.example').ok, true);

  // main() refuses before any dial: the fetch is never called.
  const fetchImpl = fakeFetch({});
  const refused = await captureStreams(() => main(['--origin', 'http://relay.example'], identityDeps(fetchImpl)));
  assert.equal(refused.code, EXIT_USAGE);
  assert.equal(fetchImpl.calls.length, 0);
  assert.match(refused.err, /refusing a plain-http origin/);
});

// ── extra shapes ────────────────────────────────────────────────────────────────────────────────────

test('allow-http-loopback: a loopback http origin is accepted; a non-loopback host is not', async () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('10.0.0.5'), false);
  assert.deepEqual(validateOrigin('http://127.0.0.1:3456', { allowHttpLoopback: true }), { ok: true, origin: 'http://127.0.0.1:3456' });

  const fetchImpl = fakeFetch({
    '/api/instance/manifest': { status: 200, body: { instanceId: 'coord-1' } },
    '/api/reach/attach': { status: 404 },
  });
  const ok = await captureStreams(() => main(['--origin', 'http://127.0.0.1:3999', '--coordinator-id', 'coord-1', '--allow-http-loopback'], identityDeps(fetchImpl)));
  assert.equal(ok.code, EXIT_ACCEPTED);
});

test('credential absent: present=false, no Authorization header, and the origin 401s', async () => {
  const fetchImpl = fakeFetch({ '/api/instance/manifest': { status: 401 } });
  const report = await runProbe(
    { origin: 'https://relay.example', coordinatorId: 'coord-1' },
    identityDeps(fetchImpl, { credential: { present: false, token: '' } }),
  );
  assert.equal(report.credential.present, false);
  assert.equal(report.verdict, 'REJECTED(401)');
  assert.equal(fetchImpl.calls[0].headers.authorization, undefined);
  assert.equal(report.attach.present, false);
  assert.match(report.attach.note, /no pool credential/);
});

test('no coordinator id and none resolved: the manifest is read without a comparison', async () => {
  const fetchImpl = fakeFetch({ '/api/instance/manifest': { status: 200, body: { instanceId: 'whatever' } } });
  const report = await runProbe({ origin: 'https://relay.example' }, identityDeps(fetchImpl));
  assert.equal(report.coordinatorId, '');
  assert.equal(report.identity.outcome, 'ok');
  assert.equal(report.identity.compared, false);
  assert.equal(report.identity.instanceId, 'whatever');
  assert.equal(report.verdict, 'ACCEPTED');
});

test('a resolved coordinator id is used when --coordinator-id is omitted', async () => {
  const fetchImpl = fakeFetch({ '/api/instance/manifest': { status: 200, body: { instanceId: 'resolved-7' } } });
  const report = await runProbe(
    { origin: 'https://relay.example' },
    identityDeps(fetchImpl, { resolveCoordinatorId: () => 'resolved-7' }),
  );
  assert.equal(report.coordinatorId, 'resolved-7');
  assert.equal(report.verdict, 'ACCEPTED');
});

test('the attach probe failing does not turn a proven identity into UNREACHABLE', async () => {
  const fetchImpl = fakeFetch({
    '/api/instance/manifest': { status: 200, body: { instanceId: 'coord-1' } },
    '/api/reach/attach': { throw: true },
  });
  const report = await runProbe({ origin: 'https://relay.example', coordinatorId: 'coord-1' }, identityDeps(fetchImpl));
  assert.equal(report.verdict, 'ACCEPTED');
  assert.equal(report.attach.status, null);
  assert.equal(report.attach.note, 'no completed exchange');
});

test('a 2xx manifest whose body is not JSON is UNREACHABLE (probe_failed), never a pass', async () => {
  const fetchImpl = fakeFetch({ '/api/instance/manifest': { status: 200, text: 'not json' } });
  const report = await runProbe({ origin: 'https://relay.example', coordinatorId: 'coord-1' }, identityDeps(fetchImpl));
  assert.equal(report.verdict, 'UNREACHABLE');
  assert.equal(report.identity.code, 'probe_failed');
});

test('computeVerdict maps each identity outcome', () => {
  assert.equal(computeVerdict({ outcome: 'ok' }).verdict, 'ACCEPTED');
  assert.equal(computeVerdict({ outcome: 'mismatch' }).verdict, 'IDENTITY_MISMATCH');
  assert.equal(computeVerdict({ outcome: 'unreachable' }).verdict, 'UNREACHABLE');
  assert.equal(computeVerdict({ outcome: 'refused', status: 403 }).verdict, 'REJECTED(403)');
});

test('parseArgs reads both --flag value and --flag=value forms and defaults the timeout', () => {
  assert.deepEqual(
    parseArgs(['--origin', 'https://x.example', '--coordinator-id', 'c1', '--json', '--timeout-ms', '2500']),
    { origin: 'https://x.example', coordinatorId: 'c1', json: true, timeoutMs: 2500, allowHttpLoopback: false, help: false, error: '' },
  );
  assert.equal(parseArgs(['--origin=https://y.example']).origin, 'https://y.example');
  assert.equal(parseArgs([]).timeoutMs, 5000);
  assert.equal(parseArgs(['--timeout-ms', 'nope']).timeoutMs, 5000);
});

test('the table always ends on the verdict line', () => {
  const table = formatTable({
    tool: 'relay-origin-probe',
    origin: 'https://relay.example',
    coordinatorId: 'coord-1',
    identity: { outcome: 'ok', status: 200, ms: 3, instanceId: 'coord-1' },
    credential: { present: true, status: 200 },
    attach: { present: true, status: 401, ms: 4, note: ATTACH_NOTE },
    verdict: 'ACCEPTED',
  });
  const lines = table.split('\n');
  assert.match(lines[lines.length - 1], /^  verdict: ACCEPTED$/);
});

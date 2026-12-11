'use strict';

// mint -> 200; expired -> 401 expired; revoked -> 401 revoked; wrong alias ->
// 401 alias; missing -> 401 missing; and the captured stdout/stderr of the
// real proxy process across the whole suite contains no ctmw_ token string
// and no fixture key string.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const proxy = require('../oauth-proxy');
const workerTokens = require('../lib/model-proxy/tokens');
const modelRoutes = require('../lib/model-proxy/routes');
const nativeTls = require('../lib/native-lead-tls');
const deploymentFacts = require('@memda/shared/coding-model-deployment');

const { pickPortNumber, pickAdjacentPorts } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const proxySupervisor = require('../lib/oauth-proxy-supervisor');
const { testFetch } = require('../../../tools/test-http');

const PROXY_SCRIPT = path.join(__dirname, '..', 'oauth-proxy.js');
const FIXTURE_KEY = 'sk-fixture-secret-do-not-log-1234567890';

function httpJson(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        headers: Object.assign(
          payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
          headers,
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('model-proxy tokens (spawned proxy process)', () => {
  let child;
  let port;
  let baseUrl;
  const adminSecret = 'test-admin-secret-not-a-real-key';
  const stdoutChunks = [];
  const stderrChunks = [];

  before(async () => {
    port = await pickPortNumber();
    baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [PROXY_SCRIPT], {
      cwd: path.join(__dirname, '..'),
      env: Object.assign({}, process.env, { OAUTH_PROXY_PORT: String(port) }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));
    child.stdin.write(adminSecret + '\n');
    // Wait for the server to come up.
    await waitFor(async () => {
      try {
        return (await testFetch(`${baseUrl}/_health`)).ok;
      } catch {
        return false; // expected: not listening yet during cold start
      }
    }, { label: 'proxy healthy (proxy did not become healthy)' });
    // Push a route table + a fixture key over the admin channel, so we can
    // prove the fixture key never leaks into logs.
    await httpJson('POST', `${baseUrl}/_admin/routes`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: {
        routes: [
          {
            id: 'alias-a',
            type: 'openai-compatible',
            base_url: 'http://127.0.0.1:1/v1',
            upstream_apis: ['openai-chat'],
            headers: { authorization: `Bearer ${FIXTURE_KEY}` },
            reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
          },
          {
            id: 'alias-b',
            type: 'openai-compatible',
            base_url: 'http://127.0.0.1:1/v1',
            upstream_apis: ['openai-chat'],
            headers: { authorization: `Bearer ${FIXTURE_KEY}` },
            reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
          },
        ],
      },
    });
  });

  after(async () => {
    if (child && !child.killed) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    const stdout = Buffer.concat(stdoutChunks).toString('utf8');
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    assert.equal(stdout.includes('ctmw_'), false, 'stdout must never contain a worker token');
    assert.equal(stderr.includes('ctmw_'), false, 'stderr must never contain a worker token');
    assert.equal(stdout.includes(FIXTURE_KEY), false, 'stdout must never contain the fixture key');
    assert.equal(stderr.includes(FIXTURE_KEY), false, 'stderr must never contain the fixture key');
    assert.equal(stdout.includes(adminSecret), false, 'stdout must never contain the admin secret');
    assert.equal(stderr.includes(adminSecret), false, 'stderr must never contain the admin secret');
  });

  it('admin channel rejects a wrong or missing secret', async () => {
    const wrong = await httpJson('POST', `${baseUrl}/_admin/routes`, {
      headers: { 'x-ctm-proxy-admin': 'nope' },
      body: { routes: [] },
    });
    assert.equal(wrong.status, 401);
    const missing = await httpJson('POST', `${baseUrl}/_admin/routes`, { body: { routes: [] } });
    assert.equal(missing.status, 401);
  });

  it('mint -> 200, request with a valid token succeeds against the health-reachable dispatcher', async () => {
    const mint = await httpJson('POST', `${baseUrl}/_admin/tokens`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { ctmSessionId: 'sess-1', aliases: ['alias-a'], ttlMs: 5 * 60 * 1000 },
    });
    assert.equal(mint.status, 200);
    assert.match(mint.json.token, /^ctmw_[0-9a-f]{32}$/);

    // count_tokens on a chat-translate route never calls upstream (local
    // estimate) -- exercises the token authorize() path end to end without
    // needing a live upstream.
    const resp = await httpJson('POST', `${baseUrl}/r/alias-a/v1/messages/count_tokens`, {
      headers: { authorization: `Bearer ${mint.json.token}` },
      body: { system: 'x', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(resp.status, 200);
    assert.ok(Number.isFinite(resp.json.input_tokens));
  });

  it('missing token -> 401 missing', async () => {
    const resp = await httpJson('POST', `${baseUrl}/r/alias-a/v1/messages/count_tokens`, {
      body: { system: 'x', messages: [] },
    });
    assert.equal(resp.status, 401);
    assert.match(resp.json.error.message, /missing/);
  });

  it('token for a different alias -> 401 alias', async () => {
    const mint = await httpJson('POST', `${baseUrl}/_admin/tokens`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { ctmSessionId: 'sess-2', aliases: ['alias-a'], ttlMs: 5 * 60 * 1000 },
    });
    const resp = await httpJson('POST', `${baseUrl}/r/alias-b/v1/messages/count_tokens`, {
      headers: { authorization: `Bearer ${mint.json.token}` },
      body: { system: 'x', messages: [] },
    });
    assert.equal(resp.status, 401);
    assert.match(resp.json.error.message, /alias/);
  });

  it('expired token -> 401 expired', async () => {
    const mint = await httpJson('POST', `${baseUrl}/_admin/tokens`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { ctmSessionId: 'sess-3', aliases: ['alias-a'], ttlMs: 1 },
    });
    // The 1ms TTL elapses on the proxy child's own clock; poll until it rejects.
    const resp = await waitFor(async () => {
      const r = await httpJson('POST', `${baseUrl}/r/alias-a/v1/messages/count_tokens`, {
        headers: { authorization: `Bearer ${mint.json.token}` },
        body: { system: 'x', messages: [] },
      });
      return r.status === 401 ? r : false;
    }, { label: 'ttlMs:1 token rejected with 401' });
    assert.equal(resp.status, 401);
    assert.match(resp.json.error.message, /expired/);
  });

  it('revoked token -> 401 revoked', async () => {
    const mint = await httpJson('POST', `${baseUrl}/_admin/tokens`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { ctmSessionId: 'sess-4', aliases: ['alias-a'], ttlMs: 5 * 60 * 1000 },
    });
    const del = await httpJson('DELETE', `${baseUrl}/_admin/tokens`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { token: mint.json.token },
    });
    assert.equal(del.status, 204);
    const resp = await httpJson('POST', `${baseUrl}/r/alias-a/v1/messages/count_tokens`, {
      headers: { authorization: `Bearer ${mint.json.token}` },
      body: { system: 'x', messages: [] },
    });
    assert.equal(resp.status, 401);
    assert.match(resp.json.error.message, /revoked/);
  });

  it('extend keeps a token alive past its original ttl', async () => {
    const mint = await httpJson('POST', `${baseUrl}/_admin/tokens`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { ctmSessionId: 'sess-5', aliases: ['alias-a'], ttlMs: 2000 },
    });
    const extend = await httpJson('POST', `${baseUrl}/_admin/tokens/extend`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { token: mint.json.token, ttlMs: 5 * 60 * 1000 },
    });
    assert.equal(extend.status, 204);
    // Causal barrier: a control token minted AFTER the extend with the same
    // original TTL. Once the proxy rejects it as expired (on the child's own
    // clock), the target's original 2000ms TTL has certainly passed too.
    const control = await httpJson('POST', `${baseUrl}/_admin/tokens`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
      body: { ctmSessionId: 'sess-5-control', aliases: ['alias-a'], ttlMs: 2000 },
    });
    const countTokens = (token) => httpJson('POST', `${baseUrl}/r/alias-a/v1/messages/count_tokens`, {
      headers: { authorization: `Bearer ${token}` },
      body: { system: 'x', messages: [] },
    });
    await waitFor(async () => (await countTokens(control.json.token)).status === 401,
      { label: 'control token (minted after the extend, same original TTL) expired' });
    const resp = await countTokens(mint.json.token);
    assert.equal(resp.status, 200);
  });
});

describe('lead authorization intent and stored delegate target (local proxy)', () => {
  const adminSecret = 'intent-admin-secret';
  const adminHeaders = { 'x-ctm-proxy-admin': adminSecret };
  const nativeToken = `ctml_${'c'.repeat(32)}`;
  const routedToken = `ctml_${'d'.repeat(32)}`;
  const workerSessionId = '11111111-2222-4333-8444-555555555555';
  const emptyReasoning = { low: {}, medium: {}, xhigh: {}, off: {} };

  // Publish a REAL authority into a private (0700) throwaway data directory through the
  // library's own parent-reserved-candidate contract (never a hand-written PEM, never a trust
  // override) — the same pattern the passing native fixtures use
  // (tests-e2e/model-proxy-routing.test.js publishAuthority / tests-integration/model-proxy-tls.test.js
  // publishTestAuthority).
  async function publishLocalAuthority(dataDir) {
    const tlsDir = path.join(dataDir, 'native-lead-tls');
    fs.mkdirSync(tlsDir, { mode: 0o700 });
    const candidate = path.join(tlsDir, 'ab'.repeat(16));
    fs.mkdirSync(candidate, { mode: 0o700 });
    return nativeTls.ensureNativeLeadAuthority({ dataDir, candidate });
  }

  // `options.native` is the opt-in: an `mtls-v1` registration starts a real HTTPS listener at
  // proxyPort + 1 and loads the native authority from THIS proxy's dataDir, so that mode needs both a
  // published authority and a leased ADJACENT port pair. `options.emptyDataDir` is its hermetic
  // counterpart: a private 0700 directory with NO authority, for asserting the refusal. Every caller
  // that passes neither option keeps today's behaviour byte-for-byte (`port: 0` and no dataDir, so the
  // proxy resolves its own default).
  async function bootLocalProxy(t, options = {}) {
    workerTokens.resetTokens();
    modelRoutes.resetRoutes();
    const records = [];
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        records.push({ url: req.url, headers: req.headers, bodyText: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_local', type: 'message', role: 'assistant', model: 'stub',
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 } }));
      });
    });
    await new Promise((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const upstreamPort = upstream.address().port;
    modelRoutes.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${upstreamPort}/v1`);
    // A hermetic data directory for THIS boot, or null to leave the proxy on its own default.
    let fixtureDataDir = null;
    let authority = null;
    let listenPort = 0;
    if (options.native) {
      fixtureDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-proxy-tokens-native-'));
      fs.chmodSync(fixtureDataDir, 0o700);
      // Handed back so a case can issue a REAL client leaf and drive the strict listener itself (the
      // certificate half), never just the admin projection.
      authority = await publishLocalAuthority(fixtureDataDir);
      // The native listener is derived as boundPort + 1, so the pair must be leased together,
      // never `port: 0` plus one.
      ({ port: listenPort } = pickAdjacentPorts());
    } else if (options.emptyDataDir) {
      // "This proxy has no authority" must never be answered by the proxy's DEFAULT data dir: that is
      // host state (the tool's default data dir would hold native-lead-tls/ once this
      // transport ships), which would make this boot silently authority-backed. An empty private
      // directory is the hermetic spelling — the same shape oauth-proxy-supervisor.test.js uses.
      fixtureDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-proxy-tokens-no-authority-'));
      fs.chmodSync(fixtureDataDir, 0o700);
    }
    const proxyServer = await proxy.start({ port: listenPort, adminSecret,
      ...(fixtureDataDir ? { dataDir: fixtureDataDir } : {}),
      resolveOauthToken: async () => ({ token: 'sk-ant-' + 'oat-local-fixture' }) });
    const proxyPort = proxyServer.address().port;
    const postAdmin = (pathName, body) => testFetch(`http://127.0.0.1:${proxyPort}${pathName}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...adminHeaders }, body: JSON.stringify(body),
    });
    const deployment = (routeId, wireModelId, factsRevision) => ({ version: 1, providerId: routeId, routeId,
      wireModelId, identityId: wireModelId, factsRevision, protocol: 'anthropic-messages',
      contextTokens: 65536, inputTokens: null, maxOutputTokens: 4096, limitsSource: 'deployment-override',
      sourceKey: `fixture-${routeId}`, observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: ['low', 'medium'] });
    const primaryDeployment = deployment('primary-route', 'primary-model', 'a'.repeat(64));
    const pickedDeployment = deployment('picked-route', 'picked-model', 'b'.repeat(64));
    const route = (id, facts) => ({ id, type: 'anthropic', base_url: `http://127.0.0.1:${upstreamPort}/v1`,
      upstream_apis: ['anthropic-messages'], headers: { 'x-route-id': id }, ca_cert_pem: null,
      max_output_tokens: null, reasoning_field: null, reasoning_effort_default: null,
      reasoning_params: emptyReasoning,
      ...(facts ? { model_deployments: [facts], metadata_revision: deploymentFacts.modelDeploymentsHash([facts]) } : {}) });
    const routesResponse = await postAdmin('/_admin/routes', { routes: [route('primary-route', primaryDeployment), route('picked-route', pickedDeployment)] });
    assert.equal(routesResponse.status, 204);
    // Idempotent: a caller may close the boot early (so a later boot cannot inherit its registry state)
    // and the `t.after` teardown below still runs to completion.
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await new Promise((resolve) => proxyServer.close(resolve));
      await new Promise((resolve) => upstream.close(resolve));
      modelRoutes.setOauthLegacyBaseUrlForTests(null);
      modelRoutes.resetRoutes();
      workerTokens.resetTokens();
      require('../lib/model-proxy/lead-worker-picks').setPicks([]);
      if (fixtureDataDir) fs.rmSync(fixtureDataDir, { recursive: true, force: true });
    };
    t.after(close);
    return { proxyPort, nativePort: proxyPort + 1, authority, records, primaryDeployment, pickedDeployment, postAdmin, close };
  }

  // The admin
  // registration projection carries the immutable transport carrier, the public certificate fingerprint
  // and the public settings-resource locator into the same registry the legacy /r/ lane already uses.
  // now stands behind that projection: an `mtls-v1` registration starts the strict native HTTPS
  // listener (proxy port + 1) and loads the authority from this proxy's dataDir, so the case runs
  // against a proxy that really has one. These assertions still cover registry METADATA only — never
  // that an mtls-v1 owner is or is not authorized on /r/, and never a cross-carrier HTTP rejection.
  it('carries an immutable native transport carrier, certificate fingerprint and settings reference through the admin projection', async (t) => {
    const fingerprint = '7'.repeat(64);
    const settingsRef = '0a'.repeat(16);
    const nativeRegistration = (token, overrides = {}) => ({ kind: 'lead', token,
      ctmSessionId: 'native-carrier-session', aliases: ['anthropic-oauth'], bindings: [], processGeneration: 31,
      purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'native-carrier-thread', ...overrides });

    // contract, negative half: the mtls-v1 transport is real, so a registration against a proxy
    // whose dataDir holds NO authority is refused with the listener's bounded code and the owner never
    // joins the registry. The empty directory is explicit — the proxy's default data dir is the live
    // primary's, so this case must never resolve it. This boot runs FIRST and is torn down before the
    // native-mode boot below: bootLocalProxy resets the registry singletons, so a later boot would wipe
    // the owners the rest of this case asserts on.
    const withoutAuthority = await bootLocalProxy(t, { emptyDataDir: true });
    const unbackedToken = `ctml_${'0'.repeat(32)}`;
    const unbackedCount = workerTokens.tokenCount();
    const unbacked = await withoutAuthority.postAdmin('/_admin/tokens',
      nativeRegistration(unbackedToken, { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint,
        nativeSettingsRef: settingsRef }));
    const unbackedBody = await unbacked.text();
    assert.equal(unbacked.status, 503, unbackedBody);
    assert.equal(JSON.parse(unbackedBody).error, 'native_lead_listener_authority_unavailable');
    assert.equal(workerTokens.leadTokenBinding(unbackedToken), null,
      'a refused native registration is never stored');
    assert.equal(workerTokens.tokenCount(), unbackedCount, 'and the registry count is unchanged');
    await withoutAuthority.close();

    const { postAdmin } = await bootLocalProxy(t, { native: true });

    const mtlsToken = `ctml_${'1'.repeat(32)}`;
    const registered = await postAdmin('/_admin/tokens',
      nativeRegistration(mtlsToken, { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint,
        nativeSettingsRef: settingsRef }));
    assert.equal(registered.status, 200, await registered.text());
    assert.equal(workerTokens.leadTokenNativeTransport(mtlsToken), 'mtls-v1');
    assert.deepEqual(workerTokens.leadTokenBinding(mtlsToken), { ctmSessionId: 'native-carrier-session',
      aliases: ['anthropic-oauth'], bindings: [], processGeneration: 31, purpose: 'native-claude-passthrough',
      delegateScope: true, harness: 'claude-code', providerThreadId: 'native-carrier-thread',
      nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef });
    // The child's registry is the authority: the acknowledged fingerprint resolves to exactly the token
    // the admin channel just registered, and never to a new authority.
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), mtlsToken);

    // A prior registration names no carrier and keeps its exact legacy shape.
    const legacyToken = `ctml_${'2'.repeat(32)}`;
    const legacy = await postAdmin('/_admin/tokens', nativeRegistration(legacyToken));
    assert.equal(legacy.status, 200, await legacy.text());
    assert.equal(workerTokens.leadTokenNativeTransport(legacyToken), 'legacy-bearer');
    assert.equal('nativeTransport' in workerTokens.leadTokenBinding(legacyToken), false);
    assert.equal('nativeCertFingerprint' in workerTokens.leadTokenBinding(legacyToken), false);
    assert.equal('nativeSettingsRef' in workerTokens.leadTokenBinding(legacyToken), false,
      'a legacy owner names no reserved directory');
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), mtlsToken,
      'the legacy registration leaves the mTLS owner alone');

    // Unknown carrier, a malformed fingerprint, and native fields on the legacy carrier.
    const unknown = await postAdmin('/_admin/tokens',
      nativeRegistration(`ctml_${'3'.repeat(32)}`, { nativeTransport: 'plaintext', nativeCertFingerprint: fingerprint,
        nativeSettingsRef: settingsRef }));
    assert.equal(unknown.status, 400);
    assert.match(JSON.parse(await unknown.text()).error, /unknown nativeTransport/);
    const malformed = await postAdmin('/_admin/tokens',
      nativeRegistration(`ctml_${'5'.repeat(32)}`, { nativeTransport: 'mtls-v1', nativeCertFingerprint: 'not-hex'.repeat(10),
        nativeSettingsRef: settingsRef }));
    assert.equal(malformed.status, 400);
    assert.match(JSON.parse(await malformed.text()).error, /nativeCertFingerprint must be a 64-character lowercase hex/);
    // A missing, malformed or wrong-type public settings reference is refused for the same reason: the
    // registry never stores a locator no directory lookup could ever match.
    for (const [label, bad] of [
      ['missing', undefined],
      ['a digest where the locator belongs', fingerprint],
      ['wrong case', settingsRef.toUpperCase()],
      ['too short', settingsRef.slice(0, 31)],
      ['non-hex', `g${settingsRef.slice(1)}`],
      ['the wrong type', [settingsRef]],
    ]) {
      const refused = await postAdmin('/_admin/tokens',
        nativeRegistration(`ctml_${'7'.repeat(32)}`, { nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint,
          nativeSettingsRef: bad }));
      assert.equal(refused.status, 400, label);
      assert.match(JSON.parse(await refused.text()).error, /nativeSettingsRef must be a 32-character lowercase hex|requires the public settings reference/,
        label);
    }
    const legacySettingsRef = await postAdmin('/_admin/tokens',
      nativeRegistration(`ctml_${'a'.repeat(32)}`, { nativeSettingsRef: settingsRef }));
    assert.equal(legacySettingsRef.status, 400);
    assert.match(JSON.parse(await legacySettingsRef.text()).error, /accepts no settings reference/);
    // Regression: a JSON array holding a well-formed digest
    // is a TYPE error, never a coerced fingerprint. `RegExp.test()` would otherwise accept it and the
    // registry would store the array itself, so the refusal is asserted together with an unchanged
    // registry count and an undisturbed owner.
    const beforeArrayProbe = workerTokens.tokenCount();
    const arrayFingerprint = await postAdmin('/_admin/tokens',
      nativeRegistration(`ctml_${'8'.repeat(32)}`, { nativeTransport: 'mtls-v1', nativeCertFingerprint: [fingerprint],
        nativeSettingsRef: settingsRef }));
    assert.equal(arrayFingerprint.status, 400);
    assert.match(JSON.parse(await arrayFingerprint.text()).error, /nativeCertFingerprint must be a 64-character lowercase hex/);
    assert.equal(workerTokens.tokenCount(), beforeArrayProbe, 'an array-wrapped fingerprint never joins the registry');
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), mtlsToken,
      'and it leaves the owner that really holds that certificate alone');
    const legacyFingerprint = await postAdmin('/_admin/tokens',
      nativeRegistration(`ctml_${'6'.repeat(32)}`, { nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef }));
    assert.equal(legacyFingerprint.status, 400);
    assert.match(JSON.parse(await legacyFingerprint.text()).error, /accepts no certificate fingerprint/);

    // A carrier on a purpose that has no native transport at all.
    const routed = await postAdmin('/_admin/tokens', { kind: 'lead', token: `ctml_${'4'.repeat(32)}`,
      ctmSessionId: workerSessionId, aliases: ['primary-route'],
      bindings: [{ alias: 'primary-route', wireModelId: 'primary-model', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
      processGeneration: 32, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
      nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef });
    assert.equal(routed.status, 400);
    assert.match(JSON.parse(await routed.text()).error, /native Claude passthrough/);
    assert.equal(workerTokens.tokenCount(), 2, 'a refused registration never joins the registry');
  });

  // The `register → revoke → identical register` replay is refused here through the REAL admin handler,
  // and the refusal is verified on the REAL strict listener: an mTLS request carrying the revoked owner's
  // own certificate must still be told `native_owner_unknown` afterwards. Nothing in this case is a
  // hand-built HTTP shape -- every status below comes from `proxy.start()` and its child registry.
  it('a revoked owner refuses its exact replay with 409 and stays denied on the certificate lane', async (t) => {
    const { proxyPort, nativePort, authority, postAdmin } = await bootLocalProxy(t, { native: true });
    // The strict listener is LAZY: it binds inside the FIRST `mtls-v1` registration, so every probe below
    // runs after that registration has been acknowledged. The probe path is deliberately OUTSIDE the
    // native namespace and carries no body: the listener resolves certificate -> owner BEFORE it parses
    // the path, so a resolved owner is told exactly 404 `native_endpoint_invalid` and an unresolved
    // certificate exactly 401 `native_owner_unknown` -- and no request can be forwarded to a provider,
    // because the path never becomes one.
    const OWNER_LOOKUP_PATH = '/fx1-owner-lookup-invalid-path';
    const nativeGet = ({ certPem, keyPem }) => new Promise((resolve, reject) => {
      const req = https.request({
        host: '127.0.0.1', port: nativePort, path: OWNER_LOOKUP_PATH, method: 'GET',
        ca: authority.caPem, cert: certPem, key: keyPem, rejectUnauthorized: true, agent: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = null; /* expected: a non-JSON refusal */ }
          resolve({ status: res.statusCode, json, text });
        });
      });
      req.on('error', reject);
      req.end();
    });
    const assertUnknownOwner = (response, label) => {
      assert.equal(response.status, 401, `${label}: ${response.text}`);
      assert.equal(response.json.error.code, 'native_owner_unknown', label);
    };
    const assertOwnerResolves = (response, label) => {
      assert.equal(response.status, 404, `${label}: ${response.text}`);
      assert.equal(response.json.error.code, 'native_endpoint_invalid', label);
    };

    // A REAL client leaf, issued by this proxy's own authority: its fingerprint is what the owner
    // registers, so the listener's per-request resolution is the thing under test. The stranger leaf is a
    // SECOND trusted certificate from the same authority that no owner ever registers: the negative
    // control for "this certificate names nobody".
    const client = await nativeTls.issueNativeLeadClient({ authority });
    const stranger = await nativeTls.issueNativeLeadClient({ authority });
    const fingerprint = client.fingerprint;
    assert.notEqual(stranger.fingerprint, fingerprint, 'the control leaf is a different certificate');
    const settingsRef = '3c'.repeat(16);
    const mtlsToken = `ctml_${'b'.repeat(32)}`;
    const nativeRegistration = (token, overrides = {}) => ({ kind: 'lead', token,
      ctmSessionId: 'fx1-native-session', aliases: ['anthropic-oauth'], bindings: [], processGeneration: 41,
      purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'fx1-native-thread', nativeTransport: 'mtls-v1',
      nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef, ...overrides });

    const registered = await postAdmin('/_admin/tokens', nativeRegistration(mtlsToken));
    const registeredBody = await registered.text();
    assert.equal(registered.status, 200, registeredBody);
    assert.deepEqual(JSON.parse(registeredBody), { token: mtlsToken },
      'a successful live registration still acknowledges exactly {token}');
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), mtlsToken);
    // A trusted certificate that names NO owner is refused as such (the negative control), while the
    // registered owner's own certificate is authorized before the path is parsed and therefore reaches the
    // listener's exact 404 for a non-native path -- proof the listener really is up and really resolved it.
    assertUnknownOwner(await nativeGet(stranger), 'the unregistered control certificate');
    assertOwnerResolves(await nativeGet(client), 'the registered owner, before the path is parsed');

    // Revoke the token through the real admin channel.
    const revoked = await httpJson('DELETE', `http://127.0.0.1:${proxyPort}/_admin/tokens`,
      { headers: { 'x-ctm-proxy-admin': adminSecret }, body: { token: mtlsToken } });
    assert.equal(revoked.status, 204);
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), null,
      'a revoked owner releases its certificate in the same step');
    assertUnknownOwner(await nativeGet(client), 'the revoked owner\'s certificate');

    // The exact replay that used to answer `200 {token}` while authorizing nothing.
    const countBefore = workerTokens.tokenCount();
    const replayed = await postAdmin('/_admin/tokens', nativeRegistration(mtlsToken));
    const replayedBody = await replayed.text();
    assert.equal(replayed.status, 409, replayedBody);
    assert.deepEqual(JSON.parse(replayedBody), { error: 'lead_token_revoked' });
    assert.equal(workerTokens.tokenCount(), countBefore, 'a refused replay writes no row');
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), null,
      'and it never recreates the revoked owner\'s certificate index row');
    assert.deepEqual(workerTokens.authorize(mtlsToken, 'anthropic-oauth'), { ok: false, reason: 'revoked' },
      'the tombstone is never flipped back to live');
    assertUnknownOwner(await nativeGet(client), 'the refused replay authorizes nothing');

    // A DIFFERENT, legitimate new token may take the certificate the revoked owner released.
    const successorToken = `ctml_${'c'.repeat(32)}`;
    const successor = await postAdmin('/_admin/tokens', nativeRegistration(successorToken));
    assert.equal(successor.status, 200, await successor.text());
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), successorToken);
    assertOwnerResolves(await nativeGet(client), 'the released certificate, now bound to the new owner');
    // while a conflicting LIVE owner still cannot (the rule pinned is unchanged).
    const conflicting = await postAdmin('/_admin/tokens', nativeRegistration(`ctml_${'d'.repeat(32)}`));
    const conflictingBody = await conflicting.text();
    assert.equal(conflicting.status, 400, conflictingBody);
    assert.match(JSON.parse(conflictingBody).error, /already bound to another live owner/);
    assert.equal(workerTokens.leadTokenForNativeCertificate(fingerprint), successorToken,
      'a refused conflicting registration leaves the live owner alone');

    // The synchronous legacy/routed branch maps the same fixed refusal to the same 409 (no ticket, no
    // listener, byte-for-byte the prior shape otherwise).
    const routedToken = `ctml_${'e'.repeat(32)}`;
    const routedRegistration = { kind: 'lead', token: routedToken, ctmSessionId: workerSessionId,
      aliases: ['primary-route'],
      bindings: [{ alias: 'primary-route', wireModelId: 'primary-model', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
      processGeneration: 42, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code' };
    assert.equal((await postAdmin('/_admin/tokens', routedRegistration)).status, 200);
    assert.equal((await httpJson('DELETE', `http://127.0.0.1:${proxyPort}/_admin/tokens`,
      { headers: { 'x-ctm-proxy-admin': adminSecret }, body: { token: routedToken } })).status, 204);
    const routedReplay = await postAdmin('/_admin/tokens', routedRegistration);
    const routedBody = await routedReplay.text();
    assert.equal(routedReplay.status, 409, routedBody);
    assert.deepEqual(JSON.parse(routedBody), { error: 'lead_token_revoked' });
    assert.deepEqual(workerTokens.authorize(routedToken, 'primary-route'), { ok: false, reason: 'revoked' });
  });

  it('native Claude passes its ordinary body unchanged and delegates only through its scoped stored pick', async (t) => {
    const { proxyPort, records, pickedDeployment, postAdmin } = await bootLocalProxy(t);
    const register = await postAdmin('/_admin/tokens', { kind: 'lead', token: nativeToken,
      ctmSessionId: workerSessionId, aliases: ['anthropic-oauth'], bindings: [], processGeneration: 11,
      purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code', providerThreadId: 'claude-thread-11' });
    assert.equal(register.status, 200, await register.text());
    const invalid = await postAdmin('/_admin/tokens', { kind: 'lead', token: `ctml_${'e'.repeat(32)}`,
      ctmSessionId: workerSessionId, aliases: ['anthropic-oauth'], bindings: [], processGeneration: 11,
      purpose: 'unknown-purpose', delegateScope: true, harness: 'claude-code', providerThreadId: 'claude-thread-11' });
    assert.equal(invalid.status, 400);

    const sendNative = (bodyText, alias = 'anthropic-oauth') => testFetch(
      `http://127.0.0.1:${proxyPort}/r/${alias}/v1/messages`, { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${nativeToken}` }, body: bodyText });
    const ordinaryBody = '{"model":"claude-native-model", "max_tokens":5,"messages":[{"role":"user","content":"hello"}]}';
    const ordinary = await sendNative(ordinaryBody);
    assert.equal(ordinary.status, 200);
    assert.equal(records.at(-1).bodyText, ordinaryBody, 'native primary request body/model pass through byte-for-byte');
    const wrongAlias = await sendNative(JSON.stringify({ model: 'claude-native-model', max_tokens: 5,
      messages: [{ role: 'user', content: 'hello' }] }), 'picked-route');
    assert.equal(wrongAlias.status, 401, 'native token cannot authorize a routed alias directly');
    const forged = await sendNative(JSON.stringify({ model: 'claude-native-model', routeId: 'picked-route', max_tokens: 5,
      messages: [{ role: 'user', content: 'hello' }] }));
    assert.equal(forged.status, 400, 'body-supplied route identity cannot alter native auth intent');

    const metadataRevision = pickedDeployment.factsRevision;
    const pushPick = (override = {}) => postAdmin('/_admin/lead-worker-picks', { picks: [{
      ctmSessionId: workerSessionId, processGeneration: 11, harness: 'claude-code', revision: 1,
      alias: 'picked-route', model: 'picked-model', metadataRevision, ...override,
    }] });
    assert.equal((await pushPick()).status, 200);
    records.length = 0;
    const delegated = await sendNative(JSON.stringify({ model: 'memda-worker', max_tokens: 5,
      messages: [{ role: 'user', content: 'subagent' }] }));
    assert.equal(delegated.status, 200, await delegated.text());
    assert.equal(records.length, 1);
    assert.equal(records[0].headers['x-route-id'], 'picked-route');
    assert.equal(JSON.parse(records[0].bodyText).model, 'picked-model');
    assert.equal(records[0].headers.authorization, undefined, 'native OAuth bearer never reaches the routed pick upstream');

    await pushPick({ processGeneration: 12 });
    const stale = await sendNative(JSON.stringify({ model: 'memda-worker', max_tokens: 5,
      messages: [{ role: 'user', content: 'stale' }] }));
    assert.equal(stale.status, 409, 'stale source generation refuses the pick before upstream');
    assert.match(await stale.text(), /subagent_pick_stale/);
    await pushPick({ metadataRevision: 'c'.repeat(64), revision: 2 });
    const staleFacts = await sendNative(JSON.stringify({ model: 'memda-worker', max_tokens: 5,
      messages: [{ role: 'user', content: 'stale facts' }] }));
    assert.equal(staleFacts.status, 400, 'a pick whose facts revision differs from the current route is refused');
  });

  it('routed primary keeps exact tuple authority while scoped delegate requests use only current picked deployment', async (t) => {
    const { proxyPort, records, primaryDeployment, pickedDeployment, postAdmin } = await bootLocalProxy(t);
    const registered = await postAdmin('/_admin/tokens', { kind: 'lead', token: routedToken,
      ctmSessionId: workerSessionId, aliases: ['primary-route'], bindings: [{ alias: 'primary-route',
        wireModelId: 'primary-model', harness: 'claude-code', metadataRevision: primaryDeployment.factsRevision }],
      processGeneration: 21, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
      providerThreadId: 'claude-routed-thread' });
    assert.equal(registered.status, 200, await registered.text());
    const send = (alias, model, token = routedToken) => testFetch(
      `http://127.0.0.1:${proxyPort}/r/${alias}/v1/messages`, { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'hello' }] }) });
    const primary = await send('primary-route', 'primary-model');
    assert.equal(primary.status, 200, 'the exact primary tuple remains authorized');
    assert.equal(records.at(-1).headers['x-route-id'], 'primary-route');
    const directModel = await send('primary-route', 'picked-model');
    assert.equal(directModel.status, 400, 'the delegate target does not become primary model authority');
    const directRoute = await send('picked-route', 'picked-model');
    assert.equal(directRoute.status, 401, 'the lead token cannot directly call the picked alias');

    const push = (overrides = {}) => postAdmin('/_admin/lead-worker-picks', { picks: [{
      ctmSessionId: workerSessionId, processGeneration: 21, harness: 'claude-code', revision: 2,
      alias: 'picked-route', model: 'picked-model', metadataRevision: pickedDeployment.factsRevision, ...overrides,
    }] });
    assert.equal((await push()).status, 200);
    records.length = 0;
    const delegated = await send('primary-route', 'memda-worker');
    assert.equal(delegated.status, 200);
    assert.equal(records.length, 1);
    assert.equal(records[0].headers['x-route-id'], 'picked-route');
    assert.equal(JSON.parse(records[0].bodyText).model, 'picked-model');
    await push({ revision: 3, metadataRevision: 'c'.repeat(64) });
    assert.equal((await send('primary-route', 'memda-worker')).status, 400,
      'a stale target revision cannot authorize the rewritten request');

    const workerToken = workerTokens.mintWorkerToken({ ctmSessionId: 'worker-session', aliases: ['primary-route'], ttlMs: 60000 });
    records.length = 0;
    const worker = await send('primary-route', 'memda-worker', workerToken);
    assert.equal(worker.status, 200, 'worker token keeps its ordinary route behavior');
    assert.equal(records.at(-1).headers['x-route-id'], 'primary-route');
    assert.equal(JSON.parse(records.at(-1).bodyText).model, 'memda-worker', 'worker tokens never consult lead picks');
  });
});

describe('native lead intent supervisor adoption and replay', () => {
  it('replays the exact native owner identity without treating it as a routed tuple', async (t) => {
    workerTokens.resetTokens();
    proxySupervisor._internals._leadTokens.clear();
    proxySupervisor._internals._pendingLeadRevokes.clear();
    proxySupervisor._internals._setRouteFetcherForTest(async () => []);
    const port = await pickPortNumber();
    t.after(() => {
      proxySupervisor._internals._leadTokens.clear();
      proxySupervisor._internals._pendingLeadRevokes.clear();
      workerTokens.resetTokens();
      try { proxySupervisor.stop(); } catch { /* expected: already stopped at teardown */ }
    });
    try { proxySupervisor.stop(); } catch { /* expected: nothing running */ }
    const token = `ctml_${'b'.repeat(32)}`;
    const owner = { ctmSessionId: 'native-owner', aliases: ['anthropic-oauth'], bindings: [],
      processGeneration: 14, purpose: 'native-claude-passthrough', delegateScope: true,
      harness: 'claude-code', providerThreadId: 'native-thread-14' };
    assert.deepEqual(await proxySupervisor.adoptLeadToken({ token, ...owner, port }), { ok: true });
    assert.deepEqual(proxySupervisor._internals._leadTokens.get(token), owner,
      'the supervisor registry retains purpose, scope, generation, harness, and source thread');
    assert.deepEqual(await proxySupervisor.adoptLeadToken({ token, ...owner, delegateScope: false, port }),
      { ok: false, reason: 'conflicting_binding' }, 'replay cannot change purpose scope');
    assert.deepEqual(await proxySupervisor.adoptLeadToken({ token, ...owner, providerThreadId: 'replacement-thread', port }),
      { ok: false, reason: 'conflicting_binding' }, 'replay cannot change native source ownership');

    const forgedNativeBodyStatus = () => testFetch(`http://127.0.0.1:${port}/r/anthropic-oauth/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'claude-native-model', processGeneration: 14, max_tokens: 1,
        messages: [{ role: 'user', content: 'auth-intent probe only' }] }),
    }).then((response) => response.status);
    await waitFor(async () => (await forgedNativeBodyStatus()) === 400,
      { label: 'native token authorizes then rejects forged body identity' });
    const oldPid = (await proxySupervisor.status({ port })).pid;
    process.kill(oldPid, 'SIGKILL');
    await waitFor(async () => {
      const status = await proxySupervisor.status({ port });
      return Boolean(status?.running && status.pid !== oldPid);
    }, { label: 'native intent proxy child replay' });
    await waitFor(() => proxySupervisor.waitForHealth({ port, timeoutMs: 500 }),
      { label: 'native intent replay child health' });
    await waitFor(async () => (await forgedNativeBodyStatus()) === 400,
      { label: 'replayed native token retains its explicit auth purpose' });
  });
});

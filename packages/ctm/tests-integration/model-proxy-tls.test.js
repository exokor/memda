'use strict';

// `route.caPem` must actually be honoured by every upstream
// call, or a private worker host (behind a private CA — the first real worker route) can
// never be reached at all. Proves lib/model-proxy/upstream-http.js is wired into all
// three call sites: chat-upstream.js's callChatUpstream (chat-translate kind, both
// faces) and each face's own _passthrough (anthropic + responses kinds).
//
// (no in-tree writes): the throwaway CA/server cert pair is generated with openssl
// into a fs.mkdtempSync(os.tmpdir()) directory, never under this repo.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const proxy = require('../oauth-proxy');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');
const routesMod = require('../lib/model-proxy/routes');
const tokensMod = require('../lib/model-proxy/tokens');
const { pickAdjacentPorts, pickPortNumber } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');
// fixture teardown (test-quality repair) + the reserved-directory-handle guard: the removal
// rule, the fd scanner and the failure they raise live in that module's doc, extracted so this file stays
// under its file-size freeze.
const { nativeLeadFdsUnder, runFixtureTeardown } = require('./helpers/reserved-handle-guard');

const fixtureRoots = new Set();

after(() => runFixtureTeardown(fixtureRoots));

function generateThrowawayCaAndServerCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-proxy-tls-'));
  fixtureRoots.add(dir);
  const caKey = path.join(dir, 'ca.key');
  const caCrt = path.join(dir, 'ca.crt');
  const serverKey = path.join(dir, 'server.key');
  const serverCsr = path.join(dir, 'server.csr');
  const serverCrt = path.join(dir, 'server.crt');
  const extFile = path.join(dir, 'server.ext');

  execFileSync('openssl', ['genrsa', '-out', caKey, '2048'], { stdio: 'ignore' });
  execFileSync(
    'openssl',
    ['req', '-x509', '-new', '-nodes', '-key', caKey, '-sha256', '-days', '2', '-subj', '/CN=CTM Test CA', '-out', caCrt],
    { stdio: 'ignore' },
  );
  execFileSync('openssl', ['genrsa', '-out', serverKey, '2048'], { stdio: 'ignore' });
  execFileSync(
    'openssl',
    ['req', '-new', '-key', serverKey, '-subj', '/CN=127.0.0.1', '-out', serverCsr],
    { stdio: 'ignore' },
  );
  fs.writeFileSync(extFile, 'subjectAltName=IP:127.0.0.1\n');
  execFileSync(
    'openssl',
    [
      'x509', '-req', '-in', serverCsr, '-CA', caCrt, '-CAkey', caKey, '-CAcreateserial',
      '-out', serverCrt, '-days', '2', '-sha256', '-extfile', extFile,
    ],
    { stdio: 'ignore' },
  );

  return {
    dir,
    caPem: fs.readFileSync(caCrt, 'utf8'),
    serverKeyPem: fs.readFileSync(serverKey, 'utf8'),
    serverCertPem: fs.readFileSync(serverCrt, 'utf8'),
  };
}

function startHttpsStub({ key, cert }, handler) {
  return new Promise((resolve) => {
    const server = https.createServer({ key, cert }, (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => handler(req, res, Buffer.concat(chunks)));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

describe('route.caPem is honoured for a private-CA upstream (the worker host)', () => {
  let certs;
  let stub;
  let stubPort;
  let requestCount = 0;
  let proxyServer;
  let proxyPort;

  before(async () => {
    certs = generateThrowawayCaAndServerCert();
    stub = await startHttpsStub({ key: certs.serverKeyPem, cert: certs.serverCertPem }, (req, res) => {
      requestCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/chat/completions') {
        res.end(JSON.stringify({ id: 'x', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok-via-ca' } }], usage: {} }));
      } else {
        // anthropic/responses passthrough kinds: echo something recognisable.
        res.end(JSON.stringify({ passthrough: true, path: req.url }));
      }
    });
    stubPort = stub.address().port;

    const emptyReasoningParams = { low: {}, medium: {}, xhigh: {}, off: {} };
    routesMod.setRoutes([
      { id: 'box-a-chat', type: 'openai-compatible', base_url: `https://127.0.0.1:${stubPort}/v1`, upstream_apis: ['openai-chat'], headers: {}, ca_cert_pem: certs.caPem, reasoning_params: emptyReasoningParams },
      { id: 'box-a-chat-noca', type: 'openai-compatible', base_url: `https://127.0.0.1:${stubPort}/v1`, upstream_apis: ['openai-chat'], headers: {}, reasoning_params: emptyReasoningParams },
      { id: 'box-a-anthropic', type: 'anthropic', base_url: `https://127.0.0.1:${stubPort}/v1`, upstream_apis: ['anthropic-messages'], headers: {}, ca_cert_pem: certs.caPem, reasoning_params: emptyReasoningParams },
      { id: 'box-a-responses', type: 'openai-compatible', base_url: `https://127.0.0.1:${stubPort}/v1`, upstream_apis: ['openai-responses'], headers: { 'x-portkey-provider': 'box-a' }, ca_cert_pem: certs.caPem, reasoning_params: emptyReasoningParams },
    ]);

    proxyPort = await pickPortNumber();
    proxyServer = await proxy.start({ port: proxyPort });
  });

  after(async () => {
    if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
    if (stub) await new Promise((resolve) => stub.close(resolve));
    routesMod.resetRoutes();
    if (certs) fs.rmSync(certs.dir, { recursive: true, force: true });
  });

  it('chat-translate (callChatUpstream): succeeds through TLS when the route carries the matching CA', async () => {
    requestCount = 0;
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'tls-1', aliases: ['box-a-chat'], ttlMs: 60000 });
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/r/box-a-chat/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.content[0].text, 'ok-via-ca');
    assert.equal(requestCount, 1);
  });

  it('chat-translate (callChatUpstream): rejects with the sanitized face 502 envelope when the route has no CA; stub sees zero requests', async () => {
    requestCount = 0;
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'tls-2', aliases: ['box-a-chat-noca'], ttlMs: 60000 });
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/r/box-a-chat-noca/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resp.status, 502);
    const body = await resp.json();
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'upstream_error');
    assert.equal(body.error.message, 'The provider could not complete the request.');
    assert.doesNotMatch(JSON.stringify(body), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/);
    assert.equal(requestCount, 0, 'the stub must never see a request whose TLS handshake failed');
  });

  it('anthropic-face _passthrough: succeeds through TLS when the route carries the matching CA', async () => {
    requestCount = 0;
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'tls-3', aliases: ['box-a-anthropic'], ttlMs: 60000 });
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/r/box-a-anthropic/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.passthrough, true);
    assert.equal(requestCount, 1);
  });

  it('responses-face _passthrough: succeeds through TLS when the route carries the matching CA', async () => {
    requestCount = 0;
    const token = tokensMod.mintWorkerToken({ ctmSessionId: 'tls-4', aliases: ['box-a-responses'], ttlMs: 60000 });
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/r/box-a-responses/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.passthrough, true);
    assert.equal(requestCount, 1);
  });
});

// Second live finding: delegate-worker.js's own
// readiness probe only ever sees the REDACTED provider feed (no caPem), so it can never
// TLS-verify a private-CA upstream -- the probe has to run INSIDE the proxy instead, over
// the admin channel, using the same lib/model-proxy/upstream-http.js dial path (and the
// route's caPem) that the real routed traffic uses. Proves GET /_admin/routes/<alias>/probe.
describe('GET /_admin/routes/<alias>/probe honours route.caPem (admin reachability probe)', () => {
  let certs;
  let stub;
  let stubPort;
  let proxyServer;
  let proxyPort;
  const adminSecret = crypto.randomBytes(16).toString('hex');

  before(async () => {
    certs = generateThrowawayCaAndServerCert();
    stub = await startHttpsStub({ key: certs.serverKeyPem, cert: certs.serverCertPem }, (req, res) => {
      // Any completed round trip (even an error status) proves reachability -- 401 here
      // stands in for "the real upstream answered, just not happily".
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    stubPort = stub.address().port;

    routesMod.setRoutes([
      { id: 'probe-ok', type: 'openai-compatible', base_url: `https://127.0.0.1:${stubPort}/v1`, upstream_apis: ['openai-chat'], headers: {}, ca_cert_pem: certs.caPem, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} } },
      { id: 'probe-noca', type: 'openai-compatible', base_url: `https://127.0.0.1:${stubPort}/v1`, upstream_apis: ['openai-chat'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} } },
    ]);

    proxyPort = await pickPortNumber();
    proxyServer = await proxy.start({ port: proxyPort, adminSecret });
  });

  after(async () => {
    if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
    if (stub) await new Promise((resolve) => stub.close(resolve));
    routesMod.resetRoutes();
    if (certs) fs.rmSync(certs.dir, { recursive: true, force: true });
  });

  it('reachable:true (with the upstream status) when the route carries the matching CA', async () => {
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/probe-ok/probe?timeoutMs=2000`, {
      headers: { 'X-CTM-Proxy-Admin': adminSecret },
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.reachable, true);
    assert.equal(body.status, 401);
    assert.ok(Number.isFinite(body.ms));
  });

  it('reachable:false with a TLS error code when the route has no CA', async () => {
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/probe-noca/probe?timeoutMs=2000`, {
      headers: { 'X-CTM-Proxy-Admin': adminSecret },
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.reachable, false);
    assert.match(
      String(body.error),
      /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT/,
    );
  });

  it('unknown alias -> 404 {error: route_unknown}', async () => {
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/nope-route/probe`, {
      headers: { 'X-CTM-Proxy-Admin': adminSecret },
    });
    assert.equal(resp.status, 404);
    const body = await resp.json();
    assert.equal(body.error, 'route_unknown');
  });

  it('the built-in anthropic-oauth alias is always reachable, skipped (no upstream of its own)', async () => {
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/anthropic-oauth/probe`, {
      headers: { 'X-CTM-Proxy-Admin': adminSecret },
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.reachable, true);
    assert.equal(body.skipped, true);
  });

  it('missing/wrong admin header -> 401 admin_unauthorized', async () => {
    const resp = await testFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/probe-ok/probe`);
    assert.equal(resp.status, 401);
    const body = await resp.json();
    assert.equal(body.error, 'admin_unauthorized');
  });
});

// ---------------------------------------------------------------------------------------------
// The native mTLS lane crosses the handoff. The REAL
// lane uses a published authority, an issued client leaf and a certificate-bound
//
// A REAL TLS handshake against the ACTUAL authority this module mints: a matching client leaf must
// be authorized, and a missing or foreign client certificate must not be. Plus the host client's
// process-group inspector ownership and its guarded, identity-checked cleanup.
//
// Every fixture writes under os.tmpdir(); nothing here reads the host's own settings, keys or
// keychain, and no service is started on a fixed port.
// ---------------------------------------------------------------------------------------------

const { spawn } = require('node:child_process');
const nativeLeadTls = require('../lib/native-lead-tls');
const nativeLeadSettingsClient = require('../lib/native-lead-settings-client');
const { createLaunchPlanPool } = require('../lib/launch-plan-pool');
const { projectClaudeSettingsArg } = require('../lib/native-lead-settings-argv');
// The sanctioned condition poller: the descendant fixture signals readiness explicitly.
const { waitFor } = require('../../../tools/wait-for');

function nativeTlsWorkdir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-lead-tls-'));
  fixtureRoots.add(root);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  return { root, dataDir };
}

async function publishTestAuthority(dataDir, settingsRef) {
  const candidate = nativeLeadTls.nativeLeadAuthorityCandidateDir({ dataDir, settingsRef });
  await fs.promises.mkdir(path.dirname(candidate), { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(candidate, { mode: 0o700 });
  return nativeLeadTls.ensureNativeLeadAuthority({ dataDir, candidate });
}

// `handlerCalls` counts SERVER-side authorizations: the handler runs only for a request that survived
// the mutual-TLS handshake, so it is the authoritative "was this client actually authorized" signal —
// stronger than matching a client-side error string.
function startMutualTlsServer({ serverCertPem, serverKeyPem, caPem }, handler) {
  return new Promise((resolve) => {
    const server = https.createServer({
      cert: serverCertPem,
      key: serverKeyPem,
      ca: [caPem],
      requestCert: true,
      // Trust is NEVER disabled: an unauthenticated or foreign client is refused by the handshake.
      rejectUnauthorized: true,
    }, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const peer = req.socket.getPeerCertificate();
      res.end(JSON.stringify({ ok: handler(), fingerprint: crypto.createHash('sha256')
        .update(peer.raw).digest('hex') }));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function mutualTlsRequest({ port, caPem, certPem, keyPem }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      path: '/native-lead/v1/messages',
      method: 'POST',
      ca: caPem,
      ...(certPem ? { cert: certPem, key: keyPem } : {}),
      rejectUnauthorized: true,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end('{}');
  });
}

describe('TLS: the minted authority authorizes exactly its own client leaves', () => {
  it('authorizes the issued client leaf, and refuses a missing or foreign client certificate', async () => {
    const mine = nativeTlsWorkdir();
    const other = nativeTlsWorkdir();
    const authority = await publishTestAuthority(mine.dataDir, '1'.repeat(32));
    const foreign = await publishTestAuthority(other.dataDir, '2'.repeat(32));
    const mineClient = await nativeLeadTls.issueNativeLeadClient({ authority });
    const foreignClient = await nativeLeadTls.issueNativeLeadClient({ authority: foreign });

    let handlerCalls = 0;
    const server = await startMutualTlsServer(authority, () => { handlerCalls += 1; return 'authorized'; });
    try {
      const port = server.address().port;
      // The matching leaf is authorized AND the server reports the fingerprint the parent recorded.
      const authorized = await mutualTlsRequest({ port, caPem: authority.caPem,
        certPem: mineClient.certPem, keyPem: mineClient.keyPem });
      assert.equal(authorized.status, 200);
      assert.equal(JSON.parse(authorized.body).fingerprint, mineClient.fingerprint,
        'the peer fingerprint the server observes is the one bound to the owner');
      assert.equal(handlerCalls, 1, 'the authorized request reached the handler exactly once');

      // No client certificate: TLS 1.3 refuses the handshake with alert 116 ("certificate required").
      // The named OpenSSL alert is asserted, NOT a generic socket string — and the handler must never
      // have run, which is the property that actually matters.
      await assert.rejects(() => mutualTlsRequest({ port, caPem: authority.caPem }), (error) => {
        assert.equal(handlerCalls, 1, 'an unauthenticated request must never reach the handler');
        const text = `${(error && error.code) || ''} ${(error && error.message) || ''}`;
        assert.match(text, /alert certificate required|ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED/i);
        return true;
      }, 'no client certificate must not be authorized');

      await assert.rejects(() => mutualTlsRequest({ port, caPem: authority.caPem,
        certPem: foreignClient.certPem, keyPem: foreignClient.keyPem }), (error) => {
        assert.equal(handlerCalls, 1, 'a foreign-CA request must never reach the handler');
        const text = `${(error && error.code) || ''} ${(error && error.message) || ''}`;
        // The server rejects the chain (unknown ca / alert / a TLS-level abort) or the client aborts on
        // the server's alert. The measured failure here is a `ECONNRESET`/"socket hang
        // up" — the foreign chain is refused either by the handshake error or by the peer closing the
        // connection, and both are the same refusal. What is asserted is the SHAPE (a bounded TLS/socket
        // refusal) plus the invariant that has to hold in every one of those cases: zero authorized
        // handler calls.
        assert.match(text, /unknown ca|alert|ERR_SSL|ECONNRESET|socket hang up/i);
        return true;
      }, 'a foreign CA client certificate must not be authorized');
      assert.equal(handlerCalls, 1, 'exactly one request was ever authorized');

      // Each issued leaf is distinct, and the CA certificate itself is not a client identity.
      const second = await nativeLeadTls.issueNativeLeadClient({ authority });
      assert.notEqual(second.fingerprint, mineClient.fingerprint, 'every preparation mints a fresh key/cert');
      assert.equal(nativeLeadTls.certificateFingerprint(authority.serverCertPem) === mineClient.fingerprint, false);
      // The issued leaf must name the CA as its issuer — a leaf minted with an EMPTY issuer is
      // signature-valid but does not chain, which is exactly what the vendor generator silently
      // produces when it is handed a missing issuer.
      const leaf = new crypto.X509Certificate(mineClient.certPem);
      const caCert = new crypto.X509Certificate(authority.caPem);
      assert.equal(typeof leaf.issuer === 'string' && leaf.issuer.length > 0, true, 'the leaf names an issuer');
      assert.equal(leaf.issuer, caCert.subject, 'the issuer is the CA subject, not an empty/foreign name');
      assert.equal(leaf.checkIssued(caCert), true, 'and the chain is really issued by that CA');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('the published bundle is complete and refuses a tampered or expired authority', async () => {
    const { dataDir } = nativeTlsWorkdir();
    const authority = await publishTestAuthority(dataDir, '3'.repeat(32));
    const authorityPath = nativeLeadTls.nativeLeadAuthorityPath({ dataDir });
    assert.equal((fs.statSync(authorityPath).mode & 0o777), 0o600);

    // An expired authority fails closed rather than being regenerated...
    const farFuture = Date.now() + (nativeLeadTls.NATIVE_TLS_VALIDITY_DAYS + 1) * 24 * 60 * 60 * 1000;
    await assert.rejects(() => nativeLeadTls.loadNativeLeadAuthority({ dataDir, now: farFuture }),
      (error) => error.code === 'native_tls_authority_expired');
    // ...and so does a tampered one, with no in-place repair. The bytes on disk are captured EXACTLY
    // (serialized form included), because the file is JSON: a raw multiline PEM substring would not be
    // comparable across the escaping JSON uses.
    const bundle = JSON.parse(fs.readFileSync(authorityPath, 'utf8'));
    const tampered = { ...bundle, serverCertPem: bundle.caPem };
    const tamperedText = JSON.stringify(tampered);
    fs.writeFileSync(authorityPath, tamperedText, { mode: 0o600 });
    await assert.rejects(() => nativeLeadTls.loadNativeLeadAuthority({ dataDir }),
      (error) => error.code === 'native_tls_authority_invalid');
    const afterRefusal = fs.readFileSync(authorityPath, 'utf8');
    assert.equal(afterRefusal, tamperedText, 'a malformed authority is never overwritten or repaired');
    assert.deepEqual(JSON.parse(afterRefusal), tampered,
      'and its parsed semantics are exactly what the caller wrote');
    // A SECOND refusal must be byte-identical too: a failed load never "fixes" the file on the way out.
    await assert.rejects(() => nativeLeadTls.loadNativeLeadAuthority({ dataDir }),
      (error) => error.code === 'native_tls_authority_invalid');
    assert.deepEqual(JSON.parse(fs.readFileSync(authorityPath, 'utf8')), tampered);
    // The in-memory bundle from the successful publish is still internally consistent.
    assert.equal(nativeLeadTls.certificateFingerprint(authority.caPem), authority.authorityFingerprint);
  });

  it('a symlinked private path is refused rather than followed', async () => {
    const { root, dataDir } = nativeTlsWorkdir();
    const authority = await publishTestAuthority(dataDir, '4'.repeat(32));
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    const attemptDir = nativeLeadTls.nativeLeadAttemptDir({
      dataDir,
      owner: { ctmSessionId: 'wp0b-symlink', processGeneration: 1, providerThreadId: 't' },
      settingsRef: '5'.repeat(32),
    });
    fs.mkdirSync(path.dirname(attemptDir), { recursive: true, mode: 0o700 });
    fs.symlinkSync(elsewhere, attemptDir);
    // The generated private descendant must never be a symlink: the private-dir walk refuses it.
    assert.throws(() => nativeLeadTls.ensureNativeLeadPrivateDir(attemptDir, { dataDir }),
      (error) => error.code === 'native_tls_private_path_invalid');
    assert.equal(fs.existsSync(path.join(elsewhere, 'settings.json')), false, 'nothing is written through the link');
    assert.equal(typeof authority.caKeyPem, 'string');
  });
});

describe('host client: owned inspector, guarded cleanup, committed survivors', () => {
  // A stub inspector child: it reads one bounded JSON request and answers one bounded DTO, exactly
  // as the production entry does. The REAL vendor resolver is never executed here.
  function writeFixtureInspector(root, name = 'fixture-inspector.js') {
    // ANCHORED fixture protocol: read ONE bounded newline-framed request line, answer with
    // exactly one line, and then stay alive until the host closes stdin — that open stdin is what keeps
    // this child (and its process group) the ownership anchor.
    const script = [
      "let buffer = '';",
      "let started = false;",
      "process.stdin.on('data', (chunk) => {",
      "  if (started) return;",
      "  buffer += chunk.toString('utf8');",
      "  const newline = buffer.indexOf('\\n');",
      "  if (newline === -1) return;",
      "  started = true;",
      "  const request = JSON.parse(buffer.slice(0, newline) || '{}');",
      "  const keys = Object.keys(process.env).sort();",
      "  process.stdout.write(JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false,",
      "    observed: { keys, cwd: request.cwd, sources: request.settingSources } }) + '\\n');",
      "});",
      "process.stdin.on('end', () => { process.exitCode = 0; });",
      "process.stdin.resume();",
    ].join('\n');
    const inspectorPath = path.join(root, name);
    fs.writeFileSync(inspectorPath, script, { mode: 0o600 });
    return inspectorPath;
  }

  it('prepare writes an uncommitted attempt through the real worker, and release removes only that attempt', async () => {
    const { root, dataDir } = nativeTlsWorkdir();
    const inspectorPath = writeFixtureInspector(root);
    const pool = createLaunchPlanPool({ poolSize: 1 });
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath,
    });
    try {
      const owner = { ctmSessionId: 'wp0b-client', processGeneration: 5, providerThreadId: 'wp0b-client-thread' };
      const endpoint = 'https://127.0.0.1:3471/native-lead/v1';
      const prepared = await client.prepare({ launchArgs: ['--verbose'], endpoint, owner, cwd: root, env: { HOME: root } });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      const lease = prepared.lease;
      assert.equal(lease.kind, 'native-lead-settings');
      assert.equal(lease.isCommitted(), false, 'a prepared lease is uncommitted until commit()');
      assert.equal(lease.endpoint, endpoint);
      assert.match(lease.fingerprint, /^[0-9a-f]{64}$/);

      const attemptDir = lease.receipt.attemptDir;
      assert.equal(attemptDir,
        nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef: lease.settingsRef }));
      for (const name of ['owner.json', 'settings.json', 'ca.pem', 'client-cert.pem', 'client-key.pem']) {
        assert.equal((fs.statSync(path.join(attemptDir, name)).mode & 0o777), 0o600, name);
      }

      // applyToArgs is pure and edits only the agreed span of the argv it is handed.
      const candidateArgs = ['--verbose'];
      const applied = lease.applyToArgs(candidateArgs);
      assert.equal(applied.ok, true);
      assert.deepEqual(applied.args, ['--verbose', '--settings', lease.settingsPath]);
      assert.deepEqual(candidateArgs, ['--verbose'], 'the candidate argv is not mutated');
      assert.equal(applied.inserted, true);
      // The projection the lease compares against was captured at PREPARATION time and cannot be
      // supplied (or widened) by the caller.
      assert.deepEqual(lease.originalSource,
        { present: false, value: null, settingSources: undefined, restricted: false });
      assert.equal(Object.isFrozen(lease.originalSource), true);

      // A prepared lease is NOT a survivor: release() removes its own attempt and leaves the
      // authority (and any sibling attempt) exactly where they are.
      const released = await lease.release();
      assert.deepEqual(released, { ok: true, filesRemoved: true });
      assert.equal(fs.existsSync(attemptDir), false);
      assert.equal(fs.existsSync(nativeLeadTls.nativeLeadAuthorityPath({ dataDir })), true);
      assert.deepEqual(await lease.release(), { ok: true, alreadyReleased: true }, 'release is idempotent');
      assert.equal((await client.drain()).ok, true, 'a clean release leaves no cleanup obligation');
    } finally {
      await client.close();
      await pool.close();
    }
  });

  it('close() drains uncommitted preparations and preserves a committed lease on disk', async () => {
    const { root, dataDir } = nativeTlsWorkdir();
    const inspectorPath = writeFixtureInspector(root);
    const pool = createLaunchPlanPool({ poolSize: 1 });
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath,
    });
    const owner = { ctmSessionId: 'wp0b-committed', processGeneration: 6, providerThreadId: 'wp0b-committed-thread' };
    const prepared = await client.prepare({
      launchArgs: [], endpoint: 'https://127.0.0.1:3472/native-lead/v1', owner, cwd: root, env: { HOME: root },
    });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.lease.commit(), true, 'commit() transfers the files to the live host');
    assert.equal(prepared.lease.isCommitted(), true);
    await client.close();
    await pool.close();
    assert.equal(fs.existsSync(path.join(prepared.lease.receipt.attemptDir, 'settings.json')), true,
      'CTM shutdown retains a committed host\'s files');
  });

  it('an adopted lease is already committed, declines applyToArgs, and keeps its files', async () => {
    const { root, dataDir } = nativeTlsWorkdir();
    const inspectorPath = writeFixtureInspector(root);
    const pool = createLaunchPlanPool({ poolSize: 1 });
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath,
    });
    try {
      const owner = { ctmSessionId: 'wp0b-adopted', processGeneration: 7, providerThreadId: 'wp0b-adopted-thread' };
      const prepared = await client.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3473/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      assert.equal(prepared.ok, true);
      prepared.lease.commit();

      const adopted = await client.adopt({ owner, fingerprint: prepared.lease.fingerprint, settingsRef: prepared.lease.settingsRef });
      assert.equal(adopted.ok, true, JSON.stringify(adopted));
      assert.equal(adopted.lease.kind, 'native-lead-settings-adopted');
      assert.equal(adopted.lease.isCommitted(), true, 'an adopted lease is already committed');
      assert.equal(adopted.lease.endpoint, prepared.lease.endpoint);
      assert.deepEqual(adopted.lease.applyToArgs(['--verbose']),
        { ok: false, code: 'native_settings_adopted_not_launchable' },
        'an adopted lease is not a new launch plan');
      await adopted.lease.release();
      assert.equal(fs.existsSync(prepared.lease.receipt.attemptDir), true,
        'releasing an adopted lease never deletes a surviving host\'s files');

      // A FAILED adoption deletes nothing either.
      const failed = await client.adopt({ owner, fingerprint: '0'.repeat(64), settingsRef: prepared.lease.settingsRef });
      assert.equal(failed.ok, false);
      assert.equal(fs.existsSync(prepared.lease.receipt.attemptDir), true);

      // A SECOND adopted lease must be able to discharge its own files on the explicit
      // normal-exit path — the identity is the WORKER's own verified tuple from the receipt, so this
      // is an exact-file removal rather than a silent no-op.
      const second = await client.adopt({ owner, fingerprint: prepared.lease.fingerprint, settingsRef: prepared.lease.settingsRef });
      assert.equal(second.ok, true);
      assert.deepEqual(await second.lease.release(), { ok: true, filesRetained: true },
        'the default release keeps a live host\'s files');
      assert.equal(fs.existsSync(prepared.lease.receipt.attemptDir), true);
      assert.deepEqual(await second.lease.release({ removeFiles: true }), { ok: true, filesRemoved: true });
      assert.equal(fs.existsSync(prepared.lease.receipt.attemptDir), false,
        'the explicit normal-exit release removes exactly the adopted attempt');
      // ...and it is verifiably idempotent afterwards.
      assert.deepEqual(await second.lease.release({ removeFiles: true }),
        { ok: true, alreadyReleased: true, filesRemoved: true });
    } finally {
      await client.close();
      await pool.close();
    }
  });

  it('the inspector child gets a minimal target-home environment and its own process group', async () => {
    const { root, dataDir } = nativeTlsWorkdir();
    // This fixture is spawned through the client's own spawn seam, so the test can observe the
    // EXACT spawn options (environment, cwd, process group) the production path would use.
    const inspectorPath = writeFixtureInspector(root, 'echo-inspector.js');
    const pool = createLaunchPlanPool({ poolSize: 1 });
    const seen = [];
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool,
      dataDir,
      inspectorPath,
      execPath: process.execPath,
      // Observe the DTO the client accepted from the REAL child, without changing the spawn contract.
      spawnInspector: (execPath, args, options) => {
        seen.push(options);
        return spawn(execPath, args, options);
      },
    });
    try {
      const owner = { ctmSessionId: 'wp0b-inspector-env', processGeneration: 8, providerThreadId: 'wp0b-inspector-env-thread' };
      const prepared = await client.prepare({
        launchArgs: [],
        endpoint: 'https://127.0.0.1:3474/native-lead/v1',
        owner,
        cwd: root,
        env: { HOME: root, CLAUDE_CONFIG_DIR: path.join(root, '.claude'), NODE_OPTIONS: '--require evil' },
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      assert.equal(seen.length, 1);
      assert.equal(seen[0].detached, true, 'the child owns a fresh POSIX process group');
      const childEnvKeys = Object.keys(seen[0].env);
      for (const forbidden of ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD']) {
        assert.equal(childEnvKeys.includes(forbidden), false, forbidden);
      }
      assert.equal(seen[0].cwd, root, 'the inspector runs in the launch cwd');
      await prepared.lease.release();
    } finally {
      await client.close();
      await pool.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Generation-2/3 review corrections — the client's own contracts.
// ---------------------------------------------------------------------------------------------

const { LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS: INSPECTOR_BUDGET_MS } = require('../lib/launch-plan-pool');

function writeInspectorScript(root, name, body) {
  const inspectorPath = path.join(root, name);
  fs.writeFileSync(inspectorPath, body, { mode: 0o600 });
  return inspectorPath;
}

// A child that answers exactly what the test wants, so every DTO-validation branch is reachable
// without the vendor resolver. It speaks the ANCHORED protocol: one bounded request line
// in, one bounded line out, then it stays alive until the host closes stdin.
function writeDtoInspector(root, name, dtoSource) {
  return writeInspectorScript(root, name, [
    "let buffer = '';",
    "let started = false;",
    "process.stdin.on('data', (chunk) => {",
    "  if (started) return;",
    "  buffer += chunk.toString('utf8');",
    "  const newline = buffer.indexOf('\\n');",
    "  if (newline === -1) return;",
    "  started = true;",
    "  JSON.parse(buffer.slice(0, newline) || '{}');",
    `  process.stdout.write(${dtoSource} + '\\n');`,
    '});',
    "process.stdin.on('end', () => { process.exitCode = 0; });",
    'process.stdin.resume();',
  ].join('\n'));
}

function runInspector(overrides = {}) {
  return nativeLeadSettingsClient.runNativeLeadSettingsInspector({
    execPath: process.execPath,
    launchEnv: {},
    settingSources: [],
    ...overrides,
  });
}

describe('private file primitives: full writes and descriptor-checked reads', () => {
  function privateDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-private-'));
    fixtureRoots.add(dir);
    fs.chmodSync(dir, 0o700);
    return dir;
  }

  it('a bounded private write completes in FULL and reads back byte-for-byte', async () => {
    const dir = privateDir();
    const filePath = path.join(dir, 'bundle.json');
    // Well above one page: a partial `writeSync` would leave a TRUNCATED bundle, which is exactly the
    // failure the write loop exists to prevent.
    const payload = Buffer.from(`{"pad":"${'0123456789abcdef'.repeat(1024)}"}\n`, 'utf8');
    assert.equal(payload.length > 16 * 1024, true);
    assert.deepEqual(nativeLeadTls.syncWritePrivateFileExclusive(filePath, payload), { ok: true });
    assert.equal(fs.statSync(filePath).size, payload.length, 'the whole bounded buffer reached the file');
    assert.equal(fs.readFileSync(filePath).equals(payload), true);
    assert.equal((fs.statSync(filePath).mode & 0o777), 0o600);
    assert.equal(nativeLeadTls.syncReadPrivateFileBounded(filePath, payload.length).equals(payload), true);
    // The read bound is enforced on the DESCRIPTOR, not on the pathname.
    assert.throws(() => nativeLeadTls.syncReadPrivateFileBounded(filePath, payload.length - 1),
      (error) => error.code === 'native_tls_private_path_invalid');
    // Exclusive creation is real: a second write never adopts the first file.
    assert.deepEqual(nativeLeadTls.syncWritePrivateFileExclusive(filePath, payload), { ok: false, code: 'EEXIST' });
  });

  it('a SYMLINKED or widened private file is refused rather than followed', async () => {
    const dir = privateDir();
    const realPath = path.join(dir, 'authority.json');
    nativeLeadTls.syncWritePrivateFileExclusive(realPath, Buffer.from('{"version":1}\n'));
    const linkPath = path.join(dir, 'link.json');
    fs.symlinkSync(realPath, linkPath);
    assert.throws(() => nativeLeadTls.syncReadPrivateFileBounded(linkPath, 1024),
      (error) => error.code === 'native_tls_private_path_invalid',
      'a symlinked private file is never followed, even to a regular target');
    fs.chmodSync(realPath, 0o644);
    assert.throws(() => nativeLeadTls.syncReadPrivateFileBounded(realPath, 1024),
      (error) => error.code === 'native_tls_private_path_invalid',
      'a widened mode is refused');
    fs.chmodSync(realPath, 0o600);
    assert.equal(nativeLeadTls.syncReadPrivateFileBounded(realPath, 1024).toString('utf8'), '{"version":1}\n');
  });

  it('the snapshot seam rejects a same-size mutation, a permissions change and an identity change', () => {
    const base = {
      dev: 1, ino: 2, nlink: 1, size: 40, mtimeMs: 1_000, ctimeMs: 2_000, uid: 501, mode: 0o100600,
    };
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base }), true);
    // Same SIZE, different mtime (a same-size rewrite) and different ctime (a metadata change), with the
    // link count UNCHANGED — the two comparisons this seam deliberately keeps.
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base, mtimeMs: base.mtimeMs + 1 }), false);
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base, ctimeMs: base.ctimeMs + 1 }), false);
    // A permissions change, a different owner, a different size, and a replaced object.
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base, mode: 0o100644 }), false);
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base, uid: base.uid + 1 }), false);
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base, size: base.size + 1 }), false);
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base, ino: base.ino + 1 }), false);
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, { ...base, dev: base.dev + 1 }), false);
    assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(base, null), false);
  });

  it('the snapshot seam ACCEPTS a link-count change (the authority publish window), on a real file', () => {
    // Probe: the publisher links its
    // candidate in as the authority (`fs.linkSync(candidateFile, authorityPath)`) and then unlinks its
    // own candidate link, so a reader whose two fstats straddle that window sees nlink 2 -> 1 with the
    // bytes' mtime EQUAL. The ctime move there is the link count, not a tamper, and must not fail a
    // concurrent preparation closed. A real file, so the kernel's own ctime behaviour is what the seam
    // is judged on.
    const dir = privateDir();
    const candidatePath = path.join(dir, 'candidate.json');
    const authorityPath = path.join(dir, 'authority.json');
    assert.deepEqual(nativeLeadTls.syncWritePrivateFileExclusive(candidatePath, Buffer.from('{"version":1}\n')), { ok: true });
    fs.linkSync(candidatePath, authorityPath);
    const fd = fs.openSync(authorityPath, 'r');
    try {
      const opened = fs.fstatSync(fd);
      fs.unlinkSync(candidatePath); // the winner's _removeOwnCandidateLink
      const after = fs.fstatSync(fd);
      assert.equal(opened.nlink, 2);
      assert.equal(after.nlink, 1);
      assert.equal(after.mtimeMs, opened.mtimeMs, 'an unlink does not touch the bytes');
      assert.notEqual(after.ctimeMs, opened.ctimeMs, 'the link count DOES move ctime on this platform');
      assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(opened, after), true, 'the nlink delta explains the ctime delta');
      // And the reader itself is not failed closed by the vanished sibling link.
      assert.equal(nativeLeadTls.syncReadPrivateFileBounded(authorityPath, 1024).toString('utf8'), '{"version":1}\n');
    } finally {
      fs.closeSync(fd);
    }
  });

  it('a same-size rewrite with mtime restored is still refused while nlink is unchanged', () => {
    // The tamper case still refuses: only the ctime comparison is relaxed, so replacing the bytes with a
    // same-length payload and putting the ORIGINAL mtime back still trips the seam — the mtime is
    // normalised to a whole second (utimes cannot round-trip sub-millisecond mtime), so the mtime and
    // size comparisons genuinely match and the ctime delta is the only thing left to refuse on.
    const dir = privateDir();
    const filePath = path.join(dir, 'authority.json');
    const wholeSecond = Math.floor(Date.now() / 1000);
    nativeLeadTls.syncWritePrivateFileExclusive(filePath, Buffer.from('{"version":1}\n'));
    fs.utimesSync(filePath, wholeSecond, wholeSecond);
    const fd = fs.openSync(filePath, 'r');
    try {
      const opened = fs.fstatSync(fd);
      fs.writeFileSync(filePath, Buffer.from('{"version":2}\n')); // same length, different bytes
      fs.utimesSync(filePath, wholeSecond, wholeSecond);
      const after = fs.fstatSync(fd);
      assert.equal(after.size, opened.size, 'the rewrite kept the length');
      assert.equal(after.mtimeMs, opened.mtimeMs, 'the mtime was restored');
      assert.equal(after.nlink, opened.nlink, 'no link was created or removed');
      assert.notEqual(after.ctimeMs, opened.ctimeMs);
      assert.equal(nativeLeadTls.isSamePrivateFileSnapshot(opened, after), false, 'a same-size mutation under an unchanged mtime is still refused');
    } finally {
      fs.closeSync(fd);
    }
  });

  it('load and ensure both refuse a valid authority under a WIDENED or SYMLINKED generated parent', async () => {
    for (const kind of ['widened', 'symlinked']) {
      const { root, dataDir } = nativeTlsWorkdir();
      const authority = await publishTestAuthority(dataDir, '6'.repeat(32));
      const authorityPath = nativeLeadTls.nativeLeadAuthorityPath({ dataDir });
      const before = fs.readFileSync(authorityPath, 'utf8');
      const tlsDir = path.join(dataDir, 'native-lead-tls');
      if (kind === 'widened') {
        fs.chmodSync(tlsDir, 0o777);
      } else {
        const moved = path.join(root, 'moved-native-lead-tls');
        fs.renameSync(tlsDir, moved);
        fs.symlinkSync(moved, tlsDir);
      }
      // The authority FILE itself is perfectly valid and unmodified; only its generated parent is unsafe.
      await assert.rejects(() => nativeLeadTls.loadNativeLeadAuthority({ dataDir }),
        (error) => error.code === 'native_tls_authority_invalid', `${kind}: load`);
      await assert.rejects(() => nativeLeadTls.ensureNativeLeadAuthority({
        dataDir, candidate: path.join(tlsDir, '7'.repeat(32)),
      }), (error) => error.code === 'native_tls_authority_invalid' || error.code === 'native_tls_private_path_invalid',
      `${kind}: ensure`);
      if (kind === 'widened') {
        assert.equal(fs.readFileSync(authorityPath, 'utf8'), before, 'a refused load never rewrites the file');
        fs.chmodSync(tlsDir, 0o700);
        assert.match((await nativeLeadTls.loadNativeLeadAuthority({ dataDir })).authorityFingerprint, /^[0-9a-f]{64}$/);
      }
      assert.equal(typeof authority.authorityFingerprint, 'string');
    }
  });
});

describe('inspector child contract: bounded output, closed DTO, owned teardown', () => {
  it('an oversized MULTIBYTE output is refused by BYTE count, not String#length', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-bytes-'));
    fixtureRoots.add(root);
    // 3000 two-byte characters = 6000 UTF-8 bytes but only 3000 JS characters: a character-based
    // bound would accept this and then retain it.
    const inspectorPath = writeDtoInspector(root, 'multibyte.js', "'\\u00e9'.repeat(3000)");
    await assert.rejects(() => runInspector({ inspectorPath, cwd: root }),
      (error) => error.code === 'native_settings_inspector_output_too_large');
  });

  it('a malformed DTO is refused outright: no coercion, no defaulted helper flag', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-dto-'));
    fixtureRoots.add(root);
    const cases = [
      ['unknown-key.js', 'JSON.stringify({ version: 1, conflicts: [{ key: "NOT_A_KEY", source: "user" }], adminPolicyHelper: false })',
        'an unknown conflict key is not a conflict list this adapter may act on'],
      ['unknown-source.js', 'JSON.stringify({ version: 1, conflicts: [{ key: "NODE_EXTRA_CA_CERTS", source: "somewhere" }], adminPolicyHelper: false })',
        'the source enum is finite'],
      ['missing-flag.js', 'JSON.stringify({ version: 1, conflicts: [] })',
        'a MISSING adminPolicyHelper is not `false`'],
      ['stringy-flag.js', 'JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: "false" })',
        'a non-boolean flag is not coerced'],
      ['wrong-version.js', 'JSON.stringify({ version: 2, conflicts: [], adminPolicyHelper: false })',
        'an unknown schema version is refused'],
      ['non-array.js', 'JSON.stringify({ version: 1, conflicts: "none", adminPolicyHelper: false })',
        'a non-array conflicts field is refused'],
      ['not-json.js', "'not json at all'", 'unparseable output is refused'],
    ];
    for (const [name, source, why] of cases) {
      const inspectorPath = writeDtoInspector(root, name, source);
      await assert.rejects(() => runInspector({ inspectorPath, cwd: root }),
        (error) => error.code === 'inspection_unavailable' && typeof error.message === 'string'
          && !error.message.includes('NOT_A_KEY'), `${name}: ${why}`);
    }
  });

  it('a well-formed DTO is accepted, and an abrupt helper exit is not', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-ok-'));
    fixtureRoots.add(root);
    const ok = writeDtoInspector(root, 'ok.js',
      'JSON.stringify({ version: 1, conflicts: [{ key: "NODE_EXTRA_CA_CERTS", source: "user" }], adminPolicyHelper: true })');
    assert.deepEqual(await runInspector({ inspectorPath: ok, cwd: root }), {
      version: 1,
      conflicts: [{ key: 'NODE_EXTRA_CA_CERTS', source: 'user' }],
      adminPolicyHelper: true,
    });
    // A helper that exits immediately is an UNEXPECTED ANCHOR EXIT: it never answered, and its
    // group is no longer provably ours, so the result is an unproven teardown rather than a clean
    // failure — and no remembered PGID is signalled afterwards.
    const abrupt = writeInspectorScript(root, 'abrupt.js', 'process.exit(3);\n');
    const realKill = process.kill;
    const kills = [];
    process.kill = (pid, signal) => { kills.push(pid); return realKill(pid, signal); };
    try {
      await assert.rejects(() => runInspector({ inspectorPath: abrupt, cwd: root }), (error) => {
        assert.equal(error.code, 'native_settings_inspector_cleanup_unproven');
        assert.equal(error.cleanupUnproven, true);
        return true;
      });
    } finally {
      process.kill = realKill;
    }
    assert.deepEqual(kills.filter((pid) => pid < 0), [],
      'an exited anchor is never signalled through a remembered negative PGID');

    // A CONTROLLED failure — a child that answers one failure line and exits non-zero after the host
    // closes stdin — is a plain bounded failure, not an unproven teardown.
    const controlled = writeInspectorScript(root, 'controlled-failure.js', [
      "let buffer = '';",
      "process.stdin.on('data', (chunk) => {",
      "  buffer += chunk.toString('utf8');",
      "  if (buffer.indexOf('\\n') === -1) return;",
      "  process.stdout.write(JSON.stringify({ version: 1, error: 'inspection_unavailable' }) + '\\n');",
      "  process.stdin.removeAllListeners('data');",
      "});",
      "process.stdin.on('end', () => { process.exitCode = 1; });",
      'process.stdin.resume();',
    ].join('\n'));
    await assert.rejects(() => runInspector({ inspectorPath: controlled, cwd: root }),
      (error) => error.code === 'inspection_unavailable');

    // A MISSING SCRIPT handed to a REAL node is a SUCCESSFUL spawn followed by an unexpected anchor
    // exit: node starts, fails to load the module and dies without ever answering (item 9). That is the
    // unproven-teardown case, NOT the plain spawn failure — the two must not be conflated.
    const missingScript = path.join(root, 'does-not-exist-inspector.js');
    await assert.rejects(() => runInspector({ inspectorPath: missingScript, cwd: root }),
      (error) => error.code === 'native_settings_inspector_cleanup_unproven' && error.cleanupUnproven === true,
      'a missing script is an unexpected anchor exit, not a failed spawn');

    // A real SPAWN FAILURE (ENOENT) needs a NONEXISTENT ABSOLUTE execPath — the only thing that actually
    // makes the spawn itself fail. It has no owned tree at all: it must return a bounded plain failure
    // rather than hanging on an `exit` that never arrives (item 9).
    const missingExec = path.join(root, 'definitely-not-an-executable');
    await assert.rejects(() => runInspector({ execPath: missingExec, inspectorPath: ok, cwd: root }),
      (error) => error.code === 'native_settings_inspector_failed');
  });

  it('item 8 the byte cap is applied BEFORE any copy: a valid first frame with huge trailing bytes settles on the frame', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-cap-'));
    // The fixture writes its ONE valid frame and then a payload far larger than the cap IN THE SAME
    // write. The frame must be returned whole; the trailing bytes must never be retained, parsed or
    // echoed — and the helper must still be able to finish (its writes are drained and discarded), so
    // the join below proves a real exit instead of blocking on a full pipe.
    const inspectorPath = writeInspectorScript(root, 'trailing.js', [
      "const dto = JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false });",
      "process.stdout.write(dto + '\\n' + 'x'.repeat(256 * 1024));",
      "process.stdin.on('end', () => { process.exitCode = 0; });",
      'process.stdin.resume();',
    ].join('\n'));
    try {
      assert.deepEqual(await runInspector({ inspectorPath, cwd: root }),
        { version: 1, conflicts: [], adminPolicyHelper: false });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('item 9 closed stdout/stderr with the anchor STILL ALIVE is never an early return; abort settles on real exit', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-pipes-'));
    const closedPath = path.join(root, 'pipes-closed');
    // The fixture closes ITS OWN stdout/stderr (so both pipes really end), signals that explicitly and
    // then stays ALIVE (a pending interval keeps the process up; its stdin ending does not end it) — the
    // anchor case a pipe-only join would wrongly report as quiescent.
    const inspectorPath = writeInspectorScript(root, 'closes-pipes.js', [
      "const fs = require('node:fs');",
      "process.stdout.destroy();",
      "process.stderr.destroy();",
      `fs.writeFileSync(${JSON.stringify(closedPath)}, 'closed', { mode: 0o600 });`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const controller = new AbortController();
    const pending = runInspector({ inspectorPath, cwd: root, signal: controller.signal });
    const settled = { value: false, error: null };
    pending.then(
      (value) => { settled.value = true; settled.error = value; },
      (error) => { settled.value = true; settled.error = error; },
    );
    try {
      // The explicit fixture signal (the sanctioned poll), never a sleep.
      await waitFor(() => fs.existsSync(closedPath), { label: 'the fixture closed its own pipes' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled.value, false,
        'pipes closing while the anchor is alive is NOT quiescence: the join must still be pending');
      // Only the caller's abort ends it, and only once the real process/pipes are gone.
      controller.abort();
      await assert.rejects(pending, (error) => error.code === 'launch_aborted');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }

    // Aborting BEFORE any stdout data must still settle exactly once the real process and pipes exit.
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-noaudata-'));
    const alivePath = path.join(root2, 'anchored');
    const silent = writeInspectorScript(root2, 'silent-anchor.js', [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(alivePath)}, 'alive', { mode: 0o600 });`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const controller2 = new AbortController();
    const silentPending = runInspector({ inspectorPath: silent, cwd: root2, signal: controller2.signal });
    try {
      await waitFor(() => fs.existsSync(alivePath), { label: 'the silent anchor is alive' });
      controller2.abort();
      await assert.rejects(silentPending, (error) => error.code === 'launch_aborted');
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  });

  it('item 6 an EPERM group kill is an EXPLICIT unknown outcome: typed refusal, no hang, no false exit', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-eperm-'));
    const inspectorPath = writeDtoInspector(root, 'never-answers.js',
      'JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false })');
    const { EventEmitter: NodeEventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    // A FAKE owned child: it never exits and never answers, so the ONLY way out is the explicit UNKNOWN
    // outcome. No real process is spawned and no real OS signal is ever sent — the group-kill seam is
    // mocked, so nothing on the host can be touched.
    class FakeOwnedChild extends NodeEventEmitter {
      constructor() {
        super();
        this.pid = 4321;
        this.exitCode = null;
        this.signalCode = null;
        this.stdin = new PassThrough();
        this.stdout = new PassThrough();
        this.stderr = new PassThrough();
      }
      kill() { return true; }
      unref() {}
    }
    const child = new FakeOwnedChild();
    const controller = new AbortController();
    const realKill = process.kill;
    const kills = [];
    process.kill = (pid) => {
      kills.push(pid);
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    };
    try {
      const pending = runInspector({
        inspectorPath, cwd: root, signal: controller.signal, spawnInspector: () => child,
      });
      controller.abort();
      await assert.rejects(pending, (error) => {
        assert.equal(error.code, 'native_settings_inspector_cleanup_unproven',
          'an unproven owned teardown is an explicit UNKNOWN, never a false success');
        assert.equal(error.cleanupUnproven, true);
        return true;
      });
      assert.deepEqual(kills, [-4321], 'only the owned negative PGID was signalled, and exactly once');
      // The child's own lifecycle is still OBSERVED after the UNKNOWN outcome: a late real exit reaches
      // the client's own listeners rather than being silently dropped.
      child.exitCode = 0;
      child.emit('exit', 0);
      child.emit('close');
    } finally {
      process.kill = realKill;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('item 6 an unproven (EPERM) inspector teardown retains the files, quarantines the slot and posts no work', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-eperm-pool-'));
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    const inspectorPath = writeDtoInspector(root, 'never-answers-pool.js',
      'JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false })');
    const { EventEmitter: NodeEventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    // A fake PLAN worker (EventEmitter seam, exactly as the pool's own unit tests use) so "zero posts" is
    // observable and no real worker thread is started; and a fake inspector child that never answers.
    class FakePlanWorker extends NodeEventEmitter {
      constructor() { super(); this.posted = []; setImmediate(() => this.emit('online')); }
      unref() {}
      postMessage(message) { this.posted.push(message); }
      async terminate() { return 0; }
      kill() { return true; }
    }
    class NeverExitingChild extends NodeEventEmitter {
      constructor() {
        super();
        this.pid = 9876;
        this.exitCode = null;
        this.signalCode = null;
        this.stdin = new PassThrough();
        this.stdout = new PassThrough();
        this.stderr = new PassThrough();
      }
      kill() { return true; }
      unref() {}
    }
    const workers = [];
    class TrackingWorker extends FakePlanWorker {
      constructor() { super(); workers.push(this); }
    }
    let resolveSpawned;
    const spawned = new Promise((resolve) => { resolveSpawned = resolve; });
    const owner = { ctmSessionId: 'wp0b-eperm-inspector', processGeneration: 6, providerThreadId: 'wp0b-eperm-thread' };
    // A DETERMINISTIC ref: the retention assertions below recompute the attempt path from it.
    const settingsRef = '6'.repeat(32);
    const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1 });
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool,
      dataDir,
      inspectorPath,
      execPath: process.execPath,
      randomRef: () => settingsRef,
      spawnInspector: () => { const child = new NeverExitingChild(); resolveSpawned(); return child; },
    });
    const realKill = process.kill;
    const kills = [];
    // The owned negative-PGID group kill fails with EPERM: ownership can no longer be PROVEN. Nothing real
    // is signalled (the seam is mocked), so no OS process on the host is ever touched.
    process.kill = (pid) => {
      kills.push(pid);
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    };
    const controller = new AbortController();
    try {
      const pending = client.prepare({
        launchArgs: [],
        endpoint: 'https://127.0.0.1:3504/native-lead/v1',
        owner,
        cwd: root,
        env: { HOME: root },
        signal: controller.signal,
      });
      // The explicit spawn signal: the abort below lands while the (never-answering) helper is running,
      // which is the cancellation path under test — no sleep, no timer, no turn-count assumption.
      await spawned;
      controller.abort();
      const prepared = await pending;
      assert.equal(prepared.ok, false, JSON.stringify(prepared));
      assert.equal(prepared.code, 'native_settings_cleanup_deferred',
        'an UNPROVEN teardown is unknown, so the guarded cleanup never runs');
      assert.deepEqual(kills, [-9876], 'exactly one owned negative-PGID signal, and no other kill');
      // The POOL sees the same fact: the host proof rejected, so the capacity is withheld and the
      // obligation is retained for the caller.
      const status = pool.getStatus();
      assert.equal(status.quarantined, 1, 'the capacity is quarantined, never reused');
      assert.equal(status.cleanupUnknown, 1, 'the unproven teardown is retained, not swallowed');
      assert.equal(status.pending, 0, 'the request itself is settled');
      assert.equal(workers.every((worker) => worker.posted.length === 0), true,
        'zero worker posts: nothing was ever handed to the plan worker');
      // The files stay exactly where the host callback left them, and the obligation is reported.
      const attemptDir = nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef });
      assert.equal(fs.existsSync(path.join(attemptDir, 'owner.json')), true,
        'the reservation is RETAINED: an unknown proof never licenses deletion');
      const drained = await client.drain();
      assert.equal(drained.ok, false);
      assert.equal(drained.obligations.length >= 1, true, 'the retained obligation is visible');
      // Item 5: the retained ledger also makes close() report the unknown teardown.
      await assert.rejects(() => pool.close(),
        (failure) => failure.code === 'launch_plan_preparation_cleanup_unknown');
    } finally {
      process.kill = realKill;
      await client.close().catch(() => undefined);
      await pool.close().catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('an already-aborted signal never spawns the helper, and a poisoned env never reaches it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-abort-'));
    fixtureRoots.add(root);
    const inspectorPath = writeDtoInspector(root, 'never-runs.js',
      'JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false })');
    // (a) Already aborted at entry: the spawn seam must not be reached at all.
    const controller = new AbortController();
    controller.abort();
    let spawned = 0;
    await assert.rejects(() => runInspector({
      inspectorPath,
      cwd: root,
      signal: controller.signal,
      spawnInspector: (...args) => { spawned += 1; return spawn(...args); },
    }), (error) => error.code === 'launch_aborted');
    assert.equal(spawned, 0, 'an aborted caller must not start a helper');

    // (b) The child environment is minimal and its PATH is DERIVED — a poisoned caller PATH,
    // NODE_OPTIONS, NODE_PATH, a preload variable and a credential must all be absent.
    const seen = [];
    const envInspector = writeDtoInspector(root, 'env.js',
      'JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false })');
    const poisonedPath = '/evil/bin:/tmp/poisoned';
    const activeController = new AbortController();
    assert.deepEqual(await runInspector({
      inspectorPath: envInspector,
      cwd: root,
      launchEnv: {
        HOME: root,
        PATH: poisonedPath,
        NODE_OPTIONS: '--require /evil/hook.js',
        NODE_PATH: '/evil',
        LD_PRELOAD: '/evil.so',
        ANTHROPIC_AUTH_TOKEN: 'secret',
      },
      signal: activeController.signal,
      spawnInspector: (execPath, args, options) => {
        seen.push(options);
        return spawn(execPath, args, options);
      },
    }), { version: 1, conflicts: [], adminPolicyHelper: false });
    assert.equal(seen.length, 1);
    const childEnv = seen[0].env;
    assert.equal(childEnv.PATH.includes(poisonedPath), false, 'the caller PATH is never inherited');
    assert.equal(childEnv.PATH.startsWith(path.dirname(process.execPath)), true,
      'the trusted PATH starts with the absolute directory of the interpreter being run');
    assert.equal(childEnv.PATH.includes('/usr/bin'), true);
    for (const forbidden of ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'ANTHROPIC_AUTH_TOKEN']) {
      assert.equal(Object.prototype.hasOwnProperty.call(childEnv, forbidden), false, forbidden);
    }
    assert.equal(JSON.stringify(seen[0]).includes('secret'), false);
  });

  it('a descendant holding the pipes is torn down through the LIVE anchor, exactly once, by negative PGID', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-inspector-descendant-'));
    const readyPath = path.join(root, 'ready');
    // The fixture IS the anchor: it spawns a descendant that inherits its stdout/stderr, writes an
    // EXPLICIT ready marker, and then keeps ITSELF alive (holding the owned group open) until the host
    // closes stdin. Cancelling therefore signals a group that is provably still ours.
    const inspectorPath = writeInspectorScript(root, 'anchored-descendant.js', [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: ['ignore', 'inherit', 'inherit'] });",
      `fs.writeFileSync(${JSON.stringify(readyPath)}, 'ready', { mode: 0o600 });`,
      "process.stdin.on('end', () => { process.exitCode = 0; });",
      'process.stdin.resume();',
    ].join('\n'));
    const controller = new AbortController();
    let captured = null;
    const pending = runInspector({
      inspectorPath,
      cwd: root,
      signal: controller.signal,
      spawnInspector: (execPath, args, options) => {
        captured = spawn(execPath, args, options);
        return captured;
      },
    });
    const realKill = process.kill;
    const kills = [];
    process.kill = (pid, signal) => { kills.push(pid); return realKill(pid, signal); };
    try {
      // An EXPLICIT ready signal from the fixture (the sanctioned poll), not a sleep.
      await waitFor(() => fs.existsSync(readyPath), { label: 'the anchored fixture signalled ready' });
      controller.abort();
      await assert.rejects(pending, (error) => error.code === 'launch_aborted');
      assert.deepEqual(kills.filter((pid) => pid < 0).length, 1,
        'exactly ONE owned-group signal, sent while the anchor was alive');
      assert.deepEqual(kills.filter((pid) => pid > 0), [],
        'never a bare positive PID (neither the direct child nor an unrelated process)');
      // The anchor is gone because the group signal reached it; the join already proved our handles
      // closed. No unconditional negative-PID kill is issued afterwards: repeating it once the anchor is
      // gone is exactly the unsafe pattern this test replaces.
      assert.equal(typeof captured.pid, 'number');
    } finally {
      process.kill = realKill;
      fs.rmSync(root, { recursive: true, force: true });
    }
    assert.equal(INSPECTOR_BUDGET_MS, 15_000, 'the inspector budget is the pool\'s existing one');
  });
});

describe('host client lifetime: unknown quiescence, guarded cleanup, honest release', () => {
  /**
   * A mock pool that runs the client's HOST phase exactly as the real pool does — admission first, then
   * the callback — and only THEN fails the worker phase with `rejection`.
   *
   * Item 2: the fence a host-phase request is judged on is the pool's own `preparationQuiesced`
   * aggregate — the ACTUAL host callback settlement AND the request's worker phase. This fixture only
   * ever ATTACHES that fence (or deliberately omits it); the client has no declaration of its own, which
   * is what lets the missing and rejected cases below be exercised honestly.
   */
  function hostRunningPool(rejection, { preparationQuiesced } = {}) {
    return {
      prepare(spec, { beforeDispatch } = {}) {
        const ctx = {
          requestId: 1,
          lane: 'interactive',
          spec,
          signal: new AbortController().signal,
        };
        return Promise.resolve(beforeDispatch ? beforeDispatch(ctx) : spec).then(() => {
          if (preparationQuiesced) {
            Object.defineProperty(rejection, 'preparationQuiesced', {
              value: preparationQuiesced,
              enumerable: false,
            });
          }
          throw rejection;
        });
      },
    };
  }

  function clientWorkdir() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-client-life-'));
    fixtureRoots.add(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    const inspectorPath = writeDtoInspector(root, 'ok-inspector.js',
      'JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false })');
    return { root, dataDir, inspectorPath };
  }

  function preparedClient({ randomRef = () => 'a'.repeat(32) } = {}) {
    const { root, dataDir, inspectorPath } = clientWorkdir();
    const pool = createLaunchPlanPool({ poolSize: 1 });
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath, randomRef,
    });
    const owner = { ctmSessionId: 'wp0b-life', processGeneration: 3, providerThreadId: 'wp0b-life-thread' };
    return { root, dataDir, pool, client, owner };
  }

  it('a MISSING preparationQuiesced aggregate is UNKNOWN: files and obligation are RETAINED', async () => {
    // The fixture's REAL pool is captured and closed: `preparedClient()` starts worker threads at
    // construction, so discarding the pool leaks them past the test (the measured post-test stall).
    const { dataDir, root, pool, client, owner } = preparedClient({ randomRef: () => 'b'.repeat(32) });
    const rejection = Object.assign(new Error('native settings operation failed'), {
      code: 'launch_preflight_unavailable',
    });
    // A FULFILLED worker fence and NO aggregate at all: item 2 requires this to be UNKNOWN, never a
    // licence to delete — a missing aggregate is exactly "the pool never told me its host phase ended".
    Object.defineProperty(rejection, 'workerQuiesced', { value: Promise.resolve(), enumerable: false });
    Object.defineProperty(rejection, 'operationCode', { value: 'native_settings_write_failed', enumerable: false });
    const failingClient = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool: hostRunningPool(rejection),
      dataDir,
      inspectorPath: path.join(root, 'ok-inspector.js'),
      execPath: process.execPath,
      randomRef: () => 'c'.repeat(32),
    });
    try {
      const prepared = await failingClient.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3491/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      assert.equal(prepared.ok, false);
      assert.equal(prepared.code, 'native_settings_cleanup_deferred',
        'a missing aggregate is not proof the writer or the host callback stopped, so cleanup is DEFERRED');
      assert.equal(prepared.operationCode, 'native_settings_write_failed');
      const attemptDir = nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef: 'c'.repeat(32) });
      assert.equal(fs.existsSync(path.join(attemptDir, 'owner.json')), true,
        'the captured attempt is RETAINED — deleting on unknown quiescence would race a live writer');
      const drained = await failingClient.drain();
      assert.equal(drained.ok, false);
      assert.equal(drained.obligations.length, 1, 'the obligation stays visible after the drain');
      assert.equal(drained.obligations[0].reasons.includes('preparation-quiescence-unknown'), true,
        'the MISSING aggregate is the unknown half — the fulfilled worker fence never substitutes for it');
    } finally {
      await failingClient.close();
      await client.close();
      await pool.close();
    }
  });

  it('a REJECTED aggregate is UNKNOWN too: nothing is deleted and the obligation is reported', async () => {
    const { dataDir, root, pool, client, owner } = preparedClient({ randomRef: () => 'f'.repeat(32) });
    const cause = new Error('host teardown unproven');
    const aggregate = Promise.reject(cause);
    aggregate.catch(() => {});
    const rejection = Object.assign(new Error('native settings operation failed'), {
      code: 'launch_preflight_unavailable',
    });
    Object.defineProperty(rejection, 'workerQuiesced', { value: Promise.resolve(), enumerable: false });
    Object.defineProperty(rejection, 'operationCode', { value: 'native_settings_write_failed', enumerable: false });
    const rejectedClient = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool: hostRunningPool(rejection, { preparationQuiesced: aggregate }),
      dataDir,
      inspectorPath: path.join(root, 'ok-inspector.js'),
      execPath: process.execPath,
      randomRef: () => '9'.repeat(32),
    });
    try {
      const prepared = await rejectedClient.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3495/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      assert.equal(prepared.ok, false);
      assert.equal(prepared.code, 'native_settings_cleanup_deferred');
      const attemptDir = nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef: '9'.repeat(32) });
      assert.equal(fs.existsSync(path.join(attemptDir, 'owner.json')), true,
        'a rejected aggregate is UNKNOWN, so the files stay exactly where they are');
      assert.equal((await rejectedClient.drain()).ok, false);
    } finally {
      await rejectedClient.close();
      await client.close();
      await pool.close();
    }
  });

  it('a FULFILLED aggregate still cleans up (the negative control for the unknown cases)', async () => {
    const { dataDir, root, pool, client, owner } = preparedClient({ randomRef: () => 'd'.repeat(32) });
    const rejection = Object.assign(new Error('worker reported a bounded failure'), {
      code: 'launch_preflight_unavailable',
    });
    Object.defineProperty(rejection, 'workerQuiesced', { value: Promise.resolve(), enumerable: false });
    Object.defineProperty(rejection, 'operationCode', { value: 'native_tls_settings_conflict', enumerable: false });
    const quiescedClient = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool: hostRunningPool(rejection, { preparationQuiesced: Promise.resolve() }),
      dataDir,
      inspectorPath: path.join(root, 'ok-inspector.js'),
      execPath: process.execPath,
      randomRef: () => 'e'.repeat(32),
    });
    try {
      const prepared = await quiescedClient.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3492/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      assert.deepEqual(prepared, { ok: false, code: 'native_tls_settings_conflict' });
      assert.equal(fs.existsSync(nativeLeadTls.nativeLeadAttemptDir({
        dataDir, owner, settingsRef: 'e'.repeat(32),
      })), false, 'a confirmed exit releases the captured attempt');
      assert.equal((await quiescedClient.drain()).ok, true);
    } finally {
      await quiescedClient.close();
      await client.close();
      await pool.close();
    }
  });

  it('an unsafe entry or a REPLACED directory defers cleanup, and a corrected retry really removes', async () => {
    const { dataDir, root, pool, client: realClient, owner } = preparedClient({ randomRef: () => '1'.repeat(32) });
    try {
      const prepared = await realClient.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3493/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      const lease = prepared.lease;
      const attemptDir = lease.receipt.attemptDir;

      // (a) A descendant with a WIDENED mode is refused rather than unlinked silently.
      fs.chmodSync(path.join(attemptDir, 'client-key.pem'), 0o644);
      const refused = await lease.release();
      assert.deepEqual(refused, { ok: false, code: 'native_settings_cleanup_deferred' });
      assert.equal(lease.isReleased(), false, 'a refused cleanup must NOT latch a released state');
      assert.equal(fs.existsSync(attemptDir), true);
      assert.equal(fs.existsSync(path.join(attemptDir, 'client-key.pem')), true, 'nothing was removed');

      // (b) A CONCURRENT second release is coalesced onto the same attempt (never two cleanups).
      const [retry, concurrent] = await Promise.all([lease.release(), lease.release()]);
      assert.deepEqual(retry, { ok: false, code: 'native_settings_cleanup_deferred' });
      assert.deepEqual(concurrent, { ok: false, code: 'native_settings_cleanup_deferred' });

      // (c) With the mode corrected the SAME lease releases for real — the retry is a real retry.
      fs.chmodSync(path.join(attemptDir, 'client-key.pem'), 0o600);
      assert.deepEqual(await lease.release(), { ok: true, filesRemoved: true });
      assert.equal(lease.isReleased(), true);
      assert.equal(fs.existsSync(attemptDir), false);
      assert.deepEqual(await lease.release(), { ok: true, alreadyReleased: true });
      // The obligation recorded by the refused attempts is gone: cleanup was verified.
      const drained = await realClient.drain();
      assert.equal(drained.ok, true, JSON.stringify(drained.obligations));

      // (d) A REPLACED directory is never deleted through: a stranger's directory with the same path
      // is left exactly as it is.
      const second = await realClient.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3494/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      assert.equal(second.ok, true, JSON.stringify(second));
      const replacedDir = second.lease.receipt.attemptDir;
      fs.renameSync(replacedDir, `${replacedDir}.moved`);
      fs.mkdirSync(replacedDir, { mode: 0o700 });
      fs.writeFileSync(path.join(replacedDir, 'settings.json'), '{}\n', { mode: 0o600 });
      const replaced = await second.lease.release();
      assert.deepEqual(replaced, { ok: false, code: 'native_settings_cleanup_deferred' });
      assert.equal(fs.existsSync(path.join(replacedDir, 'settings.json')), true,
        'a replacement directory is never recursed into or deleted');
      assert.equal(fs.existsSync(`${replacedDir}.moved`), true, 'the original is left where it was moved');

      // Discharge the deferred reservation THIS case created: the replacement is the
      // fixture's own directory, so removing it and releasing the SAME lease again runs the verified cleanup
      // and closes the two reserved-directory handles the client is holding. Without this the reservation
      // keeps them open for the rest of the process, and V8's GC then reports the close as an uncaught
      // `A FileHandle object was closed during garbage collection` -- which failed this FILE in ~2/10 runs
      // while every test in it passed (the two fds below are the ones the file-level guard now asserts).
      fs.rmSync(replacedDir, { recursive: true, force: true });
      assert.deepEqual(await second.lease.release(), { ok: true, filesRemoved: true },
        'the retry discharges the replaced reservation once the replacement is gone');
      if (process.platform === 'linux') {
        assert.deepEqual(nativeLeadFdsUnder([
          nativeLeadTls.nativeLeadTlsDir({ dataDir }), nativeLeadTls.nativeLeadSettingsDir({ dataDir }),
        ]), [], 'the discharge released both reserved-directory handles');
      }
    } finally {
      await realClient.close();
      await pool.close();
    }
  });

  it('an already-removed exact resource counts as released (no false obligation)', async () => {
    const { root, pool, client: realClient, owner } = preparedClient({ randomRef: () => '3'.repeat(32) });
    try {
      const prepared = await realClient.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3495/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      const attemptDir = prepared.lease.receipt.attemptDir;
      fs.rmSync(attemptDir, { recursive: true, force: true });
      assert.deepEqual(await prepared.lease.release(), { ok: true, filesRemoved: true });
      assert.equal((await realClient.drain()).ok, true);
    } finally {
      await realClient.close();
      await pool.close();
    }
  });

  it('applyToArgs requires the CAPTURED projection: a moved option is fine, a changed source declines', async () => {
    const { root, pool, client: realClient, owner } = preparedClient({ randomRef: () => '4'.repeat(32) });
    const launchArgs = ['--model', 'opus', '--settings', '{}'];
    try {
      const prepared = await realClient.prepare({
        launchArgs, endpoint: 'https://127.0.0.1:3496/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      const lease = prepared.lease;
      // The projection the lease captured is the SAME pure projection of the original argv...
      assert.deepEqual(lease.originalSource, projectClaudeSettingsArg(launchArgs));
      // ...it is frozen, and it is not a caller parameter any more.
      assert.equal(Object.isFrozen(lease.originalSource), true);
      assert.equal(lease.applyToArgs.length, 1, 'applyToArgs takes ONLY the final argv — no expectedSource');
      // A late model/effort rewrite may MOVE the option: the same raw value still applies.
      const moved = lease.applyToArgs(['--effort', 'high', '--model', 'sonnet', '--settings', '{}']);
      assert.equal(moved.ok, true);
      assert.deepEqual(moved.args, ['--effort', 'high', '--model', 'sonnet', '--settings', lease.settingsPath]);
      assert.deepEqual(launchArgs, ['--model', 'opus', '--settings', '{}'], 'the caller argv is never mutated');
      // A real SOURCE change declines instead of silently spawning a different configuration.
      assert.deepEqual(lease.applyToArgs(['--settings', '{"a":1}']),
        { ok: false, code: 'native_settings_argv_source_changed' });
      assert.deepEqual(lease.applyToArgs(['--verbose']),
        { ok: false, code: 'native_settings_argv_source_changed' });
      await lease.release();
    } finally {
      await realClient.close();
      await pool.close();
    }
  });
});

describe('client lifecycle fencing: close during preparation and adoption', () => {
  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((settle, fail) => { resolve = settle; reject = fail; });
    promise.catch(() => {});
    return { promise, resolve, reject };
  }

  function fencingWorkdir() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-client-fence-'));
    fixtureRoots.add(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    const inspectorPath = writeDtoInspector(root, 'ok-inspector.js',
      'JSON.stringify({ version: 1, conflicts: [], adminPolicyHelper: false })');
    return { root, dataDir, inspectorPath };
  }

  it('close() during an ADOPTION publishes no lease and joins it; the survivor files are untouched', async () => {
    const { root, dataDir, inspectorPath } = fencingWorkdir();
    const owner = { ctmSessionId: 'wp0b-adopt-close', processGeneration: 3, providerThreadId: 'wp0b-adopt-close-thread' };
    const settingsRef = '9'.repeat(32);
    // A SURVIVOR attempt on disk, created directly: this fence test does not need a prepared launch.
    const attemptDir = nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef });
    fs.mkdirSync(path.dirname(attemptDir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(attemptDir, { mode: 0o700 });
    fs.writeFileSync(path.join(attemptDir, 'settings.json'), '{}\n', { mode: 0o600 });

    // The adopt request parks until the test releases it, exactly like a real worker still verifying.
    const gate = deferred();
    const pool = { prepare: (spec) => (spec.operation === 'adopt-native-lead-settings' ? gate.promise : Promise.resolve()) };
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath, randomRef: () => settingsRef,
    });

    const adopting = client.adopt({ owner, fingerprint: 'f'.repeat(64), settingsRef });
    await new Promise((resolve) => setImmediate(resolve));
    // close() starts cancellation immediately and joins the ORIGINAL adoption outcome.
    const closing = client.close();
    gate.resolve({ receipt: { attemptDir }, fingerprint: 'f'.repeat(64), settingsRef, endpoint: 'x' });
    assert.deepEqual(await adopting, { ok: false, code: 'launch_plan_pool_closed' },
      'an adoption that completes AFTER close must not publish a lease');
    await closing;
    assert.equal(fs.existsSync(path.join(attemptDir, 'settings.json')), true,
      'no failed/stale/closed adoption deletes a survivor');
    assert.deepEqual(client.leases(), [], 'no lease was published');
    assert.equal((await client.drain()).ok, true);
  });

  it('item 5 a worker error while the reservation is HELD never cleans up before the aggregate is proven', async () => {
    const { root, dataDir, inspectorPath } = fencingWorkdir();
    const owner = { ctmSessionId: 'wp0b-held-reservation', processGeneration: 5, providerThreadId: 'wp0b-held-thread' };
    const settingsRef = '7'.repeat(32);
    let callbackPromise = null;
    let releaseAggregate = null;
    const pool = {
      prepare(spec, { beforeDispatch, signal } = {}) {
        // The host callback STARTS and runs to completion on its own...
        callbackPromise = Promise.resolve(beforeDispatch({
          requestId: 1,
          lane: 'interactive',
          spec,
          signal: signal || new AbortController().signal,
        }));
        callbackPromise.catch(() => {});
        // ...while the worker phase fails immediately, and the pool's aggregate gated on that real
        // callback is what the client must wait for before it may remove anything.
        const aggregate = new Promise((resolve) => { releaseAggregate = resolve; });
        const rejection = Object.assign(new Error('worker exploded during preparation'), {
          code: 'launch_preflight_unavailable',
        });
        Object.defineProperty(rejection, 'preparationQuiesced', { value: aggregate, enumerable: false });
        return Promise.reject(rejection);
      },
    };
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath, randomRef: () => settingsRef,
    });
    const prepared = client.prepare({
      launchArgs: [], endpoint: 'https://127.0.0.1:3496/native-lead/v1', owner, cwd: root, env: { HOME: root },
    });
    const settled = { value: false };
    prepared.then(() => { settled.value = true; }, () => { settled.value = true; });
    await callbackPromise;
    await new Promise((resolve) => setImmediate(resolve));
    const attemptDir = nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef });
    assert.equal(fs.existsSync(path.join(attemptDir, 'owner.json')), true,
      'the reservation the host callback created is on disk');
    assert.equal(settled.value, false, 'an UNPROVEN aggregate never settles the preparation');
    assert.equal(fs.existsSync(path.join(attemptDir, 'owner.json')), true,
      'nothing was deleted while the aggregate was still unproven');

    releaseAggregate();
    const outcome = await prepared;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'launch_preflight_unavailable');
    assert.equal(fs.existsSync(attemptDir), false,
      'only a PROVEN aggregate is followed by the guarded cleanup, exactly once');
    assert.equal((await client.drain()).ok, true);
  });

  it('close() during a PREPARATION releases the host phase, publishes no lease, and retains nothing', async () => {
    const { root, dataDir, inspectorPath } = fencingWorkdir();
    const owner = { ctmSessionId: 'wp0b-prep-close', processGeneration: 4, providerThreadId: 'wp0b-prep-close-thread' };
    const settingsRef = '8'.repeat(32);
    const workerPhase = deferred();
    // Item 2: an EXPLICIT readiness signal, resolved inside the fake pool once the host callback has
    // actually RETURNED its worker spec. That callback does real async filesystem work plus a real
    // inspector child, so a fixed one-turn/`setImmediate` assumption is not proof that it ran.
    const hostReady = deferred();
    const attemptDir = nativeLeadTls.nativeLeadAttemptDir({ dataDir, owner, settingsRef });
    const pool = {
      prepare(spec, { beforeDispatch, signal } = {}) {
        return Promise.resolve().then(() => beforeDispatch({
          requestId: 1,
          lane: 'interactive',
          spec,
          signal: signal || new AbortController().signal,
        })).then((resolvedSpec) => {
          assert.equal(typeof resolvedSpec.operation, 'string', 'the host phase returned the worker spec');
          hostReady.resolve();
          // The worker phase never answers: the request is parked when close() arrives.
          return workerPhase.promise;
        });
      },
    };
    const client = nativeLeadSettingsClient.createNativeLeadSettingsClient({
      pool, dataDir, inspectorPath, execPath: process.execPath, randomRef: () => settingsRef,
    });
    try {
      const prep = client.prepare({
        launchArgs: [], endpoint: 'https://127.0.0.1:3498/native-lead/v1', owner, cwd: root, env: { HOME: root },
      });
      const offending = prep.then((value) => value, (error) => error);
      await hostReady.promise;
      assert.equal(fs.existsSync(path.join(attemptDir, 'owner.json')), true,
        'the host phase really ran: its reservation is on disk');

      const closing = client.close();
      // The pool's own close() is what settles the parked request; the fixture supplies that outcome —
      // including the pool's `preparationQuiesced` aggregate (item 2: the ACTUAL host callback settlement
      // — already done here, the callback returned the spec above — AND the request's worker phase).
      const rejection = Object.assign(new Error('launch planning aborted'), { code: 'launch_preflight_unavailable' });
      Object.defineProperty(rejection, 'preparationQuiesced', { value: Promise.resolve(), enumerable: false });
      workerPhase.reject(rejection);
      const outcome = await offending;
      assert.equal(outcome.ok, false, JSON.stringify(outcome));
      assert.equal(outcome.code, 'launch_preflight_unavailable');
      await closing.catch(() => undefined);
      assert.deepEqual(client.leases(), [], 'no lease was published by a cancelled preparation');
      // A PROVEN aggregate releases the host phase's own resources: the reservation is verified gone and
      // nothing is left outstanding. (The unknown-aggregate cases — retained files and a reported
      // obligation — have their own tests above.)
      assert.equal(fs.existsSync(attemptDir), false, 'a proven aggregate releases the captured attempt');
      const drained = await client.drain();
      assert.equal(drained.ok, true, JSON.stringify(drained.obligations));
    } finally {
      // Never strand the parked worker phase: a failing assertion above must not leave the flow hanging.
      workerPhase.reject(Object.assign(new Error('fixture cleanup'), { code: 'launch_preflight_unavailable' }));
      await client.close().catch(() => undefined);
    }
  });
});

// ── / the native mTLS lane crosses the handoff ──────────────────────────
//
// The two LISTENING sockets are the handoff's whole point, and the native one is the quiet half: it is
// created lazily by an `mtls-v1` registration, so a proxy that never saw one has nothing to pass. This
// block runs that lane for real — a published B authority, an issued client leaf, a certificate-bound
// owner — and then asks the proxy to hand over. What is asserted is the split this check rests on
// the connection accepted BEFORE the handoff finishes on its own socket even though the predecessor
// stopped accepting, and the connection opened AFTER the 202 is served on the TLS handle the successor
// inherited — with the predecessor already GONE, so nothing else could have answered.
//
// The post-handoff request takes the pick-routed path, and that is deliberate: the native lane's ONLY
// other destination is the literal Anthropic origin, and a test must never dial it. A `memda-worker`
// model with a stored pick goes through the shared routed pipeline to the ROUTE's base_url, which is the
// local stub — exactly the shape `GET /_admin/routes` + `POST /_admin/lead-worker-picks` describe, both
// of which CTM re-pushes after an adoption ( rows 4 and 5: routes and picks are CTM's, not the
// proxy's).
//
// The authority, the client leaf and the stub upstream all live under os.tmpdir(); nothing here
// reads the host's own settings, keys or keychain, and no service is started on a fixed port.
describe('the native mTLS listening socket is served by the successor', () => {
  const ALIAS = 'native-pick-route';
  const MODEL = 'native-pick-model';
  const FACTS = 'b'.repeat(64);
  const HARNESS = 'claude-code';
  const NATIVE_SETTINGS_REF = '4f'.repeat(16);
  const THREAD_ID = 'native-handoff-thread';
  const SESSION_ID = 'native-handoff-session';
  const PROCESS_GENERATION = 7;
  const PROXY_SCRIPT = path.join(__dirname, '..', 'oauth-proxy.js');
  const NATIVE_PATH = '/native-lead/v1/v1/messages';

  function jsonRequest({ port, method = 'GET', pathName, secret, body }) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: pathName,
        method,
        // A FRESH connection per call: the global agent keeps sockets alive, and a pooled socket to the
        // predecessor would still be answered by it while it drains -- which is exactly the identity this
        // case has to prove is the successor's.
        agent: false,
        headers: {
          ...(secret ? { 'x-ctm-proxy-admin': secret } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = null; /* expected: a non-JSON body */ }
          resolve({ status: res.statusCode, json, text });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  // One mTLS request on the native lane, with the client leaf this authority issued.
  function nativeRequest({ port, caPem, certPem, keyPem, body, onRequest }) {
    return new Promise((resolve, reject) => {
      const req = https.request({
        host: '127.0.0.1', port, path: NATIVE_PATH, method: 'POST',
        ca: caPem, cert: certPem, key: keyPem, rejectUnauthorized: true,
        // Same reason as jsonRequest: the post-handoff connection must be a NEW one, handshaked against
        // whichever process owns the inherited TLS socket now.
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      if (typeof onRequest === 'function') onRequest(req);
      req.on('error', reject);
      req.end(body);
    });
  }

  // The routed pipeline's dial destination: a real local stub. Its FIRST response is held open until the
  // case releases it, so one request is genuinely in flight ACROSS the handoff; every later request is
  // answered immediately.
  function startUpstreamStub(t) {
    const requests = [];
    const held = [];
    let holdNext = 1;
    const answer = (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'message', id: 'msg_wp2_native', role: 'assistant', model: MODEL,
        content: [{ type: 'text', text: 'native-ok' }], stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    };
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        if (holdNext > 0) { holdNext -= 1; held.push(() => answer(res)); return; }
        answer(res);
      });
    });
    return pickPortNumber().then((port) => new Promise((resolve) => {
      server.listen(port, '127.0.0.1', () => resolve({
        port,
        requests,
        release: () => { for (const release of held.splice(0)) release(); },
        close: () => new Promise((done) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(() => done());
        }),
      }));
    })).then((stub) => {
      t.after(() => stub.close());
      return stub;
    });
  }

  function routeRow(stubPort) {
    const deployment = {
      version: 1, providerId: ALIAS, routeId: ALIAS, wireModelId: MODEL, identityId: 'wp2/native',
      factsRevision: FACTS, protocol: 'anthropic-messages', contextTokens: 200000, inputTokens: null,
      maxOutputTokens: 4096, limitsSource: 'vendor', sourceKey: 'native-fixture',
      observedAt: '2026-10-22T00:00:00.000Z', inputModalities: ['text'], toolCalling: null,
      reasoningLevels: [],
    };
    const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
    return {
      id: ALIAS, type: 'anthropic', base_url: `http://127.0.0.1:${stubPort}/v1`, headers: {},
      upstream_apis: ['anthropic-messages'], max_output_tokens: 4096,
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
      model_deployments: [deployment], metadata_revision: modelDeploymentsHash([deployment]),
    };
  }

  function pickRow() {
    return { ctmSessionId: SESSION_ID, processGeneration: PROCESS_GENERATION, harness: HARNESS, revision: 1,
      alias: ALIAS, model: MODEL, metadataRevision: FACTS };
  }

  function nativeRegistration(token, fingerprint) {
    return { kind: 'lead', token, ctmSessionId: SESSION_ID, aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS],
      bindings: [], processGeneration: PROCESS_GENERATION, purpose: 'native-claude-passthrough',
      delegateScope: true, harness: HARNESS, providerThreadId: THREAD_ID,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: NATIVE_SETTINGS_REF };
  }

  function readProxyLog(dataDir) {
    try {
      return fs.readFileSync(instanceRecord.proxyLogPath(dataDir), 'utf8');
    } catch {
      // expected: nothing has been logged in this directory yet
      return '';
    }
  }

  it('the stream open across the handoff finishes, and the successor serves the inherited TLS socket', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-proxy-native-'));
    fixtureRoots.add(dataDir);
    fs.chmodSync(dataDir, 0o700);
    const authority = await publishTestAuthority(dataDir, NATIVE_SETTINGS_REF);
    const client = await nativeLeadTls.issueNativeLeadClient({ authority });
    const stub = await startUpstreamStub(t);
    // The native listener is the HTTP port + 1, so the pair is leased together.
    const { port } = pickAdjacentPorts();
    const nativePort = port + 1;
    const secret = 'c'.repeat(64);
    const token = `ctml_${'a'.repeat(32)}`;

    const child = spawn(process.execPath, [PROXY_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir, CTM_TEST_CHILD_DATA_DIR: dataDir,
        OAUTH_PROXY_PORT: String(port),
        // The successor OUTLIVES the predecessor that spawns it, so the env guard's parent-death watchdog
        // (inherited through NODE_OPTIONS into every descendant) would otherwise reap it 2 s later —
        // exactly the survival this case exists to prove. Its interval is the documented test seam.
        CTM_TEST_PARENT_WATCHDOG_MS: '600000',
      },
    });
    let stdoutTail = '';
    child.stdout.on('data', (chunk) => { stdoutTail = (stdoutTail + chunk.toString('utf8')).slice(-4000); });
    child.stderr.on('data', (chunk) => { stdoutTail = (stdoutTail + chunk.toString('utf8')).slice(-4000); });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* expected: already gone */ } });
    child.stdin.write(secret + '\n');
    await waitFor(() => {
      const record = instanceRecord.readInstanceRecord({ dataDir });
      return !!record && record.pid === child.pid;
    }, { label: 'the proxy published its identity', intervalMs: 25 });

    // CTM's own writes, in the order it makes them: routes, then the mtls-v1 owner (which is what starts
    // the strict listener), then the stored pick.
    assert.equal((await jsonRequest({ port, method: 'POST', pathName: '/_admin/routes', secret,
      body: { routes: [routeRow(stub.port)] } })).status, 204);
    const registered = await jsonRequest({ port, method: 'POST', pathName: '/_admin/tokens', secret,
      body: nativeRegistration(token, client.fingerprint) });
    assert.equal(registered.status, 200, registered.text);
    assert.equal((await jsonRequest({ port, method: 'POST', pathName: '/_admin/lead-worker-picks', secret,
      body: { picks: [pickRow()] } })).status, 200);

    // One mTLS request, held open by the stub, so it is still in flight when the handoff happens.
    const body = JSON.stringify({ model: 'memda-worker', max_tokens: 16, messages: [{ role: 'user', content: 'wp2' }] });
    const pending = nativeRequest({ port: nativePort, caPem: authority.caPem, certPem: client.certPem,
      keyPem: client.keyPem, body })
      .then((res) => res, (err) => ({ error: String((err && err.code) || err) }));
    await waitFor(() => stub.requests.length === 1, {
      label: 'the native stream reached the routed upstream', intervalMs: 25,
    });

    const handed = await jsonRequest({ port, method: 'POST', pathName: '/_admin/handoff', secret, body: {} });
    assert.equal(handed.status, 202, handed.text);
    assert.ok(Number.isSafeInteger(handed.json.successorPid) && handed.json.successorPid !== child.pid,
      JSON.stringify(handed.json));
    t.after(() => { try { process.kill(handed.json.successorPid, 'SIGTERM'); } catch { /* expected: already gone */ } });
    assert.equal(handed.json.generation, 2);

    // The successor answers on the same pair: the plaintext identity AND the native port it inherited.
    const health = await jsonRequest({ port, pathName: '/_health' });
    assert.equal(health.status, 200);
    assert.equal(health.json.pid, handed.json.successorPid, 'the port belongs to the successor');
    assert.equal(health.json.generation, 2);
    assert.equal(instanceRecord.readInstanceRecord({ dataDir }).nativePort, nativePort);
    assert.equal(stub.requests.length, 1, 'nothing was dialed a second time by the handoff itself');

    // The connection accepted BEFORE the handoff keeps its in-flight response: the predecessor stopped
    // ACCEPTING, not serving.
    stub.release();
    const first = await pending;
    assert.equal(first.status, 200, JSON.stringify(first).slice(0, 300));
    assert.equal(JSON.parse(first.text).content[0].text, 'native-ok');
    assert.equal(stub.requests.length, 1, 'the pre-handoff stream was served by the same upstream request');

    // The predecessor leaves as soon as its counter reaches zero; nothing else can answer for it now.
    const oldPid = child.pid;
    await waitFor(() => !instanceRecord.isProcessAlive(oldPid), {
      label: 'the drained predecessor exited', intervalMs: 25,
    });

    // A NEW mTLS connection, on a TLS socket the successor received over IPC: it cannot have re-bound the
    // port (the predecessor held it until it stopped accepting), so this request is proof of the handoff.
    // Routes and picks are re-pushed first — CTM's authority, never the proxy's.
    assert.equal((await jsonRequest({ port, method: 'POST', pathName: '/_admin/routes', secret,
      body: { routes: [routeRow(stub.port)] } })).status, 204);
    assert.equal((await jsonRequest({ port, method: 'POST', pathName: '/_admin/lead-worker-picks', secret,
      body: { picks: [pickRow()] } })).status, 200);
    const second = await nativeRequest({ port: nativePort, caPem: authority.caPem, certPem: client.certPem,
      keyPem: client.keyPem, body });
    assert.equal(second.status, 200, second.text);
    assert.equal(JSON.parse(second.text).content[0].text, 'native-ok');
    assert.equal(stub.requests.length, 2, 'the successor served the new connection itself');
    assert.equal(stub.requests[1].headers.authorization, undefined,
      'the native certificate remains the identity: no bearer is minted for the pick route');

    // No re-bind happened anywhere: a second bind of the inherited pair would have logged EADDRINUSE.
    const log = readProxyLog(dataDir) + stdoutTail;
    assert.equal(log.includes('EADDRINUSE'), false, log.slice(-2000));
  });
});


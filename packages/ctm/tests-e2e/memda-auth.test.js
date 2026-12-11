'use strict';
//
// Behavioral test for the Memda auth boundary. The original implementation had two
// gaps:
//   1. MEMDA_API_TOKEN was read by Memda but never provisioned by CTM, so
//      the bearer mechanism was dead code (only localhost-bind protected
//      anything).
//   2. memda-client.proxyHttp forwarded the user's CTM Authorization/cookie
//      headers verbatim to Memda, leaking tokens across services.
//
// This test stands up a stub Memda HTTP server using the real
// `packages/agent/http/auth` module and walks through the auth truth table, then
// drives the real `memda-client.proxyHttp` against it to verify header
// sanitization + token injection.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');

const { isAuthorizedRequest } = require('@memda/agent/http/auth');
const memdaClient = require('../lib/memda-client');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const { waitFor, waitForHttpOk } = require('../../../tools/wait-for');
const authFixture = require('../tests/helpers/auth-supervisor-preload');

function startStubMemda({ token }) {
  return new Promise((resolve) => {
    // Capture the request the proxy sent so the test can assert sanitization.
    const captured = { lastReq: null };
    const server = http.createServer((req, res) => {
      captured.lastReq = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
      };
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (!isAuthorizedRequest(req, url.pathname, token)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Unauthorized' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: url.pathname }));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, captured, port: server.address().port }));
  });
}

test('isAuthorizedRequest: empty token + non-localhost remote → reject', () => {
  const fakeReq = { socket: { remoteAddress: '10.0.0.5' }, headers: {} };
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/foo', ''), false);
});

test('isAuthorizedRequest: localhost remote → accept regardless of token', () => {
  const fakeReq = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/foo', ''), true);
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/foo', 'secret'), true);
});

test('isAuthorizedRequest: non-localhost + matching bearer → accept', () => {
  const fakeReq = {
    socket: { remoteAddress: '10.0.0.5' },
    headers: { authorization: 'Bearer s3cret' },
  };
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/foo', 's3cret'), true);
});

test('isAuthorizedRequest: non-localhost + wrong bearer → reject', () => {
  const fakeReq = {
    socket: { remoteAddress: '10.0.0.5' },
    headers: { authorization: 'Bearer wrong' },
  };
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/foo', 's3cret'), false);
});

test('isAuthorizedRequest: public ingress routes bypass outer auth', () => {
  const fakeReq = { socket: { remoteAddress: '10.0.0.5' }, headers: {} };
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/webhook', 's3cret'), true);
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/telemetry/ingest', 's3cret'), true);
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/telemetry/summary', 's3cret'), true);
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/telemetry/events', 's3cret'), true);
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/telemetry/feedback', 's3cret'), true);
  assert.equal(isAuthorizedRequest(fakeReq, '/api/memda/telemetry/delete', 's3cret'), false);
});

test('memda-client._sanitizeHeaders strips Authorization and Cookie (both casings)', () => {
  const out = memdaClient._sanitizeHeaders({
    'content-type': 'application/json',
    'authorization': 'Bearer ctm_user_token',
    'Authorization': 'Bearer also_user_token',
    'cookie': 'session=abc',
    'Cookie': 'session=xyz',
    'x-custom': 'keep-me',
  });
  assert.equal(out.authorization, undefined);
  assert.equal(out.Authorization, undefined);
  assert.equal(out.cookie, undefined);
  assert.equal(out.Cookie, undefined);
  assert.equal(out['content-type'], 'application/json');
  assert.equal(out['x-custom'], 'keep-me');
});

test('proxyHttp end-to-end: strips user Authorization, injects Memda bearer', async () => {
  const TOKEN = 'memda_test_token_001';
  const { server, captured, port } = await startStubMemda({ token: TOKEN });
  try {
    // Mock req/res for the proxy. We need a readable req (for req.pipe) and
    // a writable res. Use http.request through a small loopback server so
    // both sides are real HTTP objects.
    await new Promise((resolve, reject) => {
      const proxyServer = http.createServer((clientReq, clientRes) => {
        memdaClient.proxyHttp(clientReq, clientRes, { port, token: TOKEN });
      });
      proxyServer.listen(0, '127.0.0.1', () => {
        const proxyPort = proxyServer.address().port;
        const req = http.request({
          host: '127.0.0.1',
          port: proxyPort,
          path: '/api/memda/sample',
          method: 'GET',
          headers: {
            // Simulate a CTM browser request that has its OWN bearer token.
            // This token MUST NOT reach Memda.
            authorization: 'Bearer ctm-leak-candidate',
            cookie: 'ctm_session=abc; other=xyz',
            'x-trace-id': 'forward-me',
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              assert.equal(res.statusCode, 200, 'request should be authorized');
              assert.ok(captured.lastReq, 'stub Memda should have received the request');
              const fwd = captured.lastReq.headers;
              assert.equal(
                fwd.authorization,
                `Bearer ${TOKEN}`,
                'proxy must inject Memda token, not pass through user token'
              );
              assert.equal(fwd.cookie, undefined, 'cookie must be stripped');
              assert.equal(fwd['x-trace-id'], 'forward-me', 'unrelated headers preserved');
              proxyServer.close(() => resolve());
            } catch (e) {
              proxyServer.close(() => reject(e));
            }
          });
        });
        req.on('error', reject);
        req.end();
      });
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('proxyHttp ignores upstream request errors after response headers were sent', async () => {
  const originalRequest = http.request;
  let upstreamReq = null;
  let upstreamRes = null;

  class FakeClientResponse extends Writable {
    constructor() {
      super();
      this.headersSent = false;
      this.statusCode = null;
      this.body = '';
    }

    writeHead(statusCode) {
      if (this.headersSent) {
        const err = new Error('Cannot write headers after they are sent to the client');
        err.code = 'ERR_HTTP_HEADERS_SENT';
        throw err;
      }
      this.headersSent = true;
      this.statusCode = statusCode;
    }

    _write(chunk, enc, cb) {
      this.body += chunk.toString();
      cb();
    }
  }

  try {
    http.request = (_opts, onResponse) => {
      upstreamReq = new EventEmitter();
      upstreamReq.write = () => {};
      upstreamReq.end = () => {};
      upstreamReq.destroy = (err) => {
        if (err) upstreamReq.emit('error', err);
      };

      upstreamRes = new Readable({ read() {} });
      upstreamRes.statusCode = 200;
      upstreamRes.headers = { 'content-type': 'text/plain' };
      process.nextTick(() => onResponse(upstreamRes));
      return upstreamReq;
    };

    const clientReq = {
      headers: {},
      method: 'GET',
      url: '/api/memda/partial',
      pipe: () => {},
    };
    const clientRes = new FakeClientResponse();

    const proxied = memdaClient.proxyHttp(clientReq, clientRes, { port: 34570, token: 'token' });
    await new Promise((resolve) => process.nextTick(resolve));

    assert.equal(clientRes.headersSent, true, 'upstream headers should already be forwarded');
    assert.doesNotThrow(() => {
      upstreamReq.emit('error', new Error('socket hang up'));
    });

    upstreamRes.push('ok');
    upstreamRes.push(null);
    await proxied;
    assert.equal(clientRes.statusCode, 200);
    assert.equal(clientRes.body, 'ok');
  } finally {
    http.request = originalRequest;
  }
});

test('requestJson default-injects MEMDA_API_TOKEN when env is set', async () => {
  const TOKEN = 'memda_test_token_002';
  const prevEnv = process.env.MEMDA_API_TOKEN;
  process.env.MEMDA_API_TOKEN = TOKEN;
  const { server, captured, port } = await startStubMemda({ token: TOKEN });
  try {
    const res = await memdaClient.requestJson('/api/memda/ping', { port });
    assert.equal(res.status, 200, 'authorized response');
    assert.equal(captured.lastReq.headers.authorization, `Bearer ${TOKEN}`);
  } finally {
    if (prevEnv === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = prevEnv;
    await new Promise((r) => server.close(r));
  }
});

test('requestJson with an EXPLICITLY passed token still attaches that bearer', async () => {
  // Accurate scope note: this stub binds to 127.0.0.1 and the caller passes the
  // token explicitly, so this case proves header attachment only. It is NOT
  // generated-token or CTM-boot coverage — see the controlled-composition tests below,
  // which boot the real CTM and observe the token the supervisor actually hands
  // its child.
  const TOKEN = 'memda_test_token_003';
  const { server, captured, port } = await startStubMemda({ token: TOKEN });
  const prevEnv = process.env.MEMDA_API_TOKEN;
  delete process.env.MEMDA_API_TOKEN;
  try {
    const res = await memdaClient.requestJson('/api/memda/foo', { port, token: TOKEN });
    assert.equal(res.status, 200);
    assert.equal(captured.lastReq.headers.authorization, `Bearer ${TOKEN}`);
  } finally {
    if (prevEnv !== undefined) process.env.MEMDA_API_TOKEN = prevEnv;
    await new Promise((r) => server.close(r));
  }
});

// ---------------------------------------------------------------------------
// The single EFFECTIVE Memda service token, proven end to end over the
// real producer → supervisor child env → proxy → consumer contract.
//
// BOUNDED SOURCE-CONTRACT COMPOSITION — explicitly NOT a full combined Memda
// daemon / platform-service / native-dependency qualification:
//   * the real CTM is booted by the shared server fixture on a leased port,
//     inside ONE test-created private 0700 operation root (its own HOME / data /
//     cache), with CTM_SKIP_DOTENV and an explicit EMPTY MEMDA_API_TOKEN, so
//     this is the genuine "no configured token" path;
//   * CTM_TEST_HERMETIC stays 1 and the ORIGINAL isDisabled callback is passed
//     through untouched (MEMDA_DISABLED=0 deliberately does not opt the daemon
//     in), so bootStart() stays disabled;
//   * a test-local preload admits the operation root + manifest BEFORE any
//     factory or spawn effect, wraps the ACTUAL createMemdaSupervisor factory,
//     and the test invokes the product's EXISTING spawnMemda() once so the real
//     child-env construction runs — the fixed spawnProcess launches only
//     process.execPath + the owned fixture and refuses every other spawn;
//   * the controlled child settles through its OWN fixture-only authenticated
//     route, and the preload's actual ChildProcess close (exit code/signal) is
//     observed BEFORE CTM is stopped or the operation root is removed;
//   * the child is an explicitly-labelled auth source fixture
//     (tests/fixtures/auth-provenance-child.js), not a Memda daemon; the real Memda
//     listener path is covered separately by packages/agent/tests-integration/server.test.js.
// ---------------------------------------------------------------------------

const AUTH_PROBE_PATH = '/api/memda/auth-probe';
const AUTH_SETTLE_PATH = '/api/memda/auth-settle';
const AUTH_REMOTE_ORIGIN = 'https://ctm-auth-probe.example.test';
const AUTH_CTM_TOKEN = 'remote-auth-token';
const AUTH_EXPLICIT_TOKEN = 'auth-explicit-service-token-0123456789abcdef';
// A STALE token the fixture persists into config.json BEFORE boot, so the
// explicit-env composition exercises boot repairing a genuinely different, pre-existing file token.
const AUTH_PERSISTED_TOKEN = 'auth-stale-persisted-service-token-8f3c2a1b';

function sha256(value) {
  return crypto.createHash('sha256').update(String(value === undefined || value === null ? '' : value)).digest('hex');
}

function rawRequest(target, { method = 'GET', headers = {}, body = null } = {}) {
  const url = target instanceof URL ? target : new URL(target);
  const payload = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      method,
      path: `${url.pathname}${url.search}`,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        ...headers,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON body */ }
        resolve({ status: response.statusCode || 0, headers: response.headers, text, json });
      });
    });
    request.once('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function readDiagnosticsJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readGeneratedToken(dataDir) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    return String(config.memdaToken || '');
  } catch { return ''; }
}

function authFixtureManifest({ root, childPort, ctmPort, diagnosticsPath }) {
  return {
    operationRoot: root,
    fixtureModule: authFixture.FIXTURE_MODULE,
    childPort,
    ctmPort,
    probePath: AUTH_PROBE_PATH,
    settlePath: AUTH_SETTLE_PATH,
    remoteOrigin: AUTH_REMOTE_ORIGIN,
    diagnosticsPath,
  };
}

async function stopControlledCompositionServer(boot) {
  if (!boot.server || boot.stopped) return;
  boot.stopped = true;
  await boot.server.stop();
}

// Every fixture-owned record is created exclusively 0600 and kept 0600.
function writeOwnedFixtureFile(file, data) {
  try {
    fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error;
    fs.writeFileSync(file, data, { mode: 0o600 });
  }
  fs.chmodSync(file, 0o600);
}

// A local forwarding fsOps: explicit seams for fault injection, never a global
// filesystem monkeypatch.
function forwardingFsOps(overrides = {}) {
  return {
    openSync: fs.openSync.bind(fs),
    writeFileSync: fs.writeFileSync.bind(fs),
    closeSync: fs.closeSync.bind(fs),
    fstatSync: fs.fstatSync.bind(fs),
    lstatSync: fs.lstatSync.bind(fs),
    renameSync: fs.renameSync.bind(fs),
    unlinkSync: fs.unlinkSync.bind(fs),
    ...overrides,
  };
}

function diagnosticsFailureCodes(error) {
  const codes = [];
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.code === 'string') codes.push(value.code);
    if (Array.isArray(value.errors)) value.errors.forEach(visit);
  };
  visit(error);
  return codes;
}

// A finite, owned composition plan. It exists BEFORE any server is started, so
// the explicit effective token and the spawn-attempt boundary are recorded before
// the first await can fail.
function createControlledCompositionBoot({ label, explicitEnvToken = null }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-auth-${label}-`)));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  const cacheDir = path.join(root, 'cache');
  for (const dir of [dataDir, home, cacheDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    root,
    dataDir,
    home,
    cacheDir,
    manifestPath: path.join(root, authFixture.MANIFEST_LEAF),
    diagnosticsPath: path.join(root, authFixture.DIAGNOSTICS_LEAF),
    server: null,
    childPort: null,
    // The KNOWN effective service token. An explicit env token is authoritative
    // from creation; a generated token is null until the temporary config exists.
    effectiveToken: explicitEnvToken,
    spawnAttempted: false,
    childSettled: false,
    stopped: false,
  };
}

// A fixture root with an admitted manifest, for the diagnostics-owner cases.
function createAdmittedDiagnosticsFixture(label) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-auth-diag-${label}-`)));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  for (const dir of [dataDir, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const manifestPath = path.join(root, authFixture.MANIFEST_LEAF);
  writeOwnedFixtureFile(manifestPath, JSON.stringify(authFixtureManifest({
    root, childPort: 41244, ctmPort: 41245, diagnosticsPath: path.join(root, authFixture.DIAGNOSTICS_LEAF),
  }), null, 2));
  const admitted = authFixture.admitFixtureManifest({
    manifestPath,
    env: { ...process.env, HOME: home, CTM_DATA_DIR: dataDir },
  });
  return { root, dataDir, home, manifestPath, admitted };
}

// The controlled child must be asked to settle through its OWN fixture-only
// authenticated route, and its ACTUAL ChildProcess close observed — CTM exiting,
// the port closing or the pid disappearing are not that proof.
//
// Explicit states, never null-vs-thrown ambiguity: a readable record is returned
// only when close is proven; a missing/unreadable record (or one without a child
// identity) after a possible spawn is UNKNOWN and throws.
async function ensureControlledCompositionSettled(boot) {
  if (boot.childSettled) {
    const recorded = readDiagnosticsJson(boot.diagnosticsPath);
    if (!recorded || recorded.childClosed !== true) {
      throw new Error(`Child-close proof was recorded but the diagnostics record at ${boot.diagnosticsPath} is unreadable`);
    }
    return recorded;
  }
  const diagnostics = readDiagnosticsJson(boot.diagnosticsPath);
  if (!diagnostics) {
    // Clean without diagnostics ONLY when this test KNOWS no CTM spawn could have
    // been attempted.
    if (!boot.spawnAttempted) return null;
    throw new Error(`Controlled child state is UNKNOWN: no readable diagnostics record at ${boot.diagnosticsPath} after a CTM spawn attempt; the operation root is retained`);
  }
  const childPid = Number.isInteger(diagnostics.childPid) && diagnostics.childPid > 0 ? diagnostics.childPid : null;
  if (childPid === null) {
    // A record that carries no child identity is uncertainty, never "no child".
    throw new Error(`Controlled child state is UNKNOWN: the diagnostics record at ${boot.diagnosticsPath} has no child identity; the operation root is retained`);
  }
  if (diagnostics.childClosed === true) {
    boot.childSettled = true;
    return diagnostics;
  }
  const token = boot.effectiveToken || readGeneratedToken(boot.dataDir);
  if (!token) throw new Error('Cannot prove controlled child close: no service token is available; the operation root is retained');
  const response = await rawRequest(new URL(`http://127.0.0.1:${boot.childPort}${AUTH_SETTLE_PATH}`), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  if (response.status !== 200) {
    throw new Error(`Controlled child refused to settle: ${response.status} ${response.text}`);
  }
  const closed = await waitFor(() => {
    const record = readDiagnosticsJson(boot.diagnosticsPath);
    return record && record.childClosed === true ? record : false;
  }, { label: 'controlled child close' });
  boot.childSettled = true;
  return closed;
}

async function bootControlledSupervisorComposition(t, { label, explicitEnvToken = null, persistedToken = null }) {
  const boot = createControlledCompositionBoot({ label, explicitEnvToken });

  // When the caller names a persisted token, seed config.json with
  // it BEFORE the boot, so the explicit-env case proves boot repairs a genuinely different,
  // pre-existing persisted token -- not merely a token CTM happened to generate this run.
  if (persistedToken !== null) {
    writeOwnedFixtureFile(path.join(boot.dataDir, 'config.json'), JSON.stringify({
      token: crypto.randomBytes(32).toString('hex'),
      memdaToken: persistedToken,
    }, null, 2));
  }

  // Cleanup is registered BEFORE the boot is awaited. Settlement is attempted in
  // `try`; the known-owned CTM fixture is stopped in `finally` even when
  // settlement failed; and the owned operation root is removed ONLY after an
  // actual child close (or a strictly proven no-attempt). An unproven state is
  // retained and reported — never resolved by a blind recursive removal, and
  // never while a diagnostics read is failing.
  t.after(async () => {
    const failures = [];
    try {
      await ensureControlledCompositionSettled(boot);
    } catch (error) {
      failures.push(error);
    }
    try {
      await stopControlledCompositionServer(boot);
    } catch (error) {
      failures.push(error);
    }
    const final = readDiagnosticsJson(boot.diagnosticsPath);
    const childPid = final && Number.isInteger(final.childPid) && final.childPid > 0 ? final.childPid : null;
    if (childPid !== null && final.childClosed === true) {
      fs.rmSync(boot.root, { recursive: true, force: true });
    } else if (!boot.spawnAttempted) {
      // Strictly proven: no CTM spawn could have been attempted, so nothing
      // outside this test's own tree was ever created.
      fs.rmSync(boot.root, { recursive: true, force: true });
    } else {
      failures.push(new Error(`Controlled child close was never observed; keeping ${boot.root} for inspection`));
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Controlled composition cleanup failed');
  });

  try {
    boot.childPort = await pickPortNumber();
    boot.server = await startServer({
      dataDir: boot.dataDir,
      env: (port) => {
        // Runs BEFORE the CTM child is spawned: record the attempt boundary and
        // write the manifest the preload admits during module load.
        boot.spawnAttempted = true;
        writeOwnedFixtureFile(boot.manifestPath, JSON.stringify(
          authFixtureManifest({
            root: boot.root, childPort: boot.childPort, ctmPort: port, diagnosticsPath: boot.diagnosticsPath,
          }), null, 2,
        ));
        return {
          HOME: boot.home,
          XDG_CACHE_HOME: boot.cacheDir,
          // Deliberately 0: the hermetic guard, not this flag, is what keeps the
          // daemon from starting autonomously.
          MEMDA_DISABLED: '0',
          CTM_TEST_HERMETIC: '1',
          CTM_SKIP_DOTENV: '1',
          MEMDA_PORT: String(boot.childPort),
          // Explicit EMPTY defeats whatever credential this agent shell inherited,
          // so the generated-token path is the real one under test.
          MEMDA_API_TOKEN: explicitEnvToken === null ? '' : explicitEnvToken,
          CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
          CTM_AUTH_TEST_TOKENS: JSON.stringify({ [AUTH_CTM_TOKEN]: { label: 'remote-auth', scopes: ['read'] } }),
          NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${authFixture.PRELOAD_PATH}`.trim(),
          [authFixture.MANIFEST_ENV]: boot.manifestPath,
        };
      },
    });
  } catch (error) {
    error.message += `\ncomposition boot log:\n${boot.server ? boot.server.getLog().slice(-4000) : '(no server was started)'}`;
    throw error;
  }
  return boot;
}

// The REQUIRED readiness fields (childReady + a real child pid), never mere file
// existence, then a real answer from the controlled child's own listener.
async function waitForFixtureReadiness(boot) {
  await waitFor(() => {
    const record = readDiagnosticsJson(boot.diagnosticsPath);
    return record && record.childReady === true && Number.isInteger(record.childPid) && record.childPid > 0
      ? record
      : false;
  }, { label: 'fixture readiness fields' });
  await waitForHttpOk(`http://127.0.0.1:${boot.childPort}${AUTH_PROBE_PATH}`, { label: 'controlled auth child ready' });
}

async function assertControlledChildClosed(boot, label) {
  const closed = await ensureControlledCompositionSettled(boot);
  assert.ok(closed, `${label}: the controlled child never reported readiness`);
  assert.equal(closed.childClosed, true, `${label}: the actual ChildProcess close was observed`);
  assert.equal(closed.childExitCode, 0, `${label}: ${JSON.stringify(closed)}`);
  assert.equal(closed.childSignal, null, `${label}: ${JSON.stringify(closed)}`);
  assert.equal(closed.childPid > 0, true, `${label}: a real child process was observed`);
  await stopControlledCompositionServer(boot);
  const final = readDiagnosticsJson(boot.diagnosticsPath);
  assert.equal(final.spawnAttempts, 1, `${label}: exactly one controlled child`);
  assert.deepEqual(final.spawnViolations, [], `${label}: no refused/extra/autonomous spawn`);
  assert.equal(final.childClosed, true, `${label}: still closed after CTM stopped`);
  return final;
}

function proxiedProbeRequest(baseUrl) {
  return rawRequest(new URL(`${baseUrl}${AUTH_PROBE_PATH}`), {
    headers: {
      origin: AUTH_REMOTE_ORIGIN,
      'x-forwarded-for': '203.0.113.9',
      'x-ctm-test-remote': '1',
      authorization: `Bearer ${AUTH_CTM_TOKEN}`,
      cookie: 'ctm_session=user-credential',
    },
  });
}

test('generated CTM service token is identical across config, supervisor child env and proxy', async (t) => {
  t.diagnostic('bounded source-contract composition; not a full daemon/native-service qualification');
  const boot = await bootControlledSupervisorComposition(t, { label: 'generated' });
  await waitForFixtureReadiness(boot);

  const generated = String(JSON.parse(fs.readFileSync(path.join(boot.dataDir, 'config.json'), 'utf8')).memdaToken || '');
  assert.match(generated, /^[a-f0-9]{64}$/u, 'the temporary config must carry a generated service token');
  boot.effectiveToken = generated;
  const generatedDigest = sha256(generated);

  const diagnostics = readDiagnosticsJson(boot.diagnosticsPath);
  assert.equal(diagnostics.originalIsDisabled, true, 'CTM_TEST_HERMETIC must keep the launch guard authoritative');
  assert.equal(diagnostics.explicitEnvTokenPresent, false, 'no explicit token may enter the generated-token boot');
  assert.equal(diagnostics.requestedArgvIsMemdaAgent, true, 'the production agent argv was intercepted, never launched');
  assert.equal(diagnostics.requestedCommandIsAbsolute, true);
  assert.equal(diagnostics.constructorTokenDigest, generatedDigest, 'the supervisor constructor received the generated token');
  assert.equal(diagnostics.childEnvTokenDigest, generatedDigest, 'the supervised child env carries the same token');
  assert.equal(boot.server.getLog().includes(generated), false, 'the service token must never be printed');

  const proxied = await proxiedProbeRequest(boot.server.url);
  assert.equal(proxied.status, 200, proxied.text);
  assert.equal(proxied.json.authorized, true, 'the child must accept the proxied service bearer');
  assert.equal(proxied.json.localTrust, false, 'a valid remote Origin must remove anonymous-local privilege');
  assert.equal(proxied.json.hasForwardingMarker, true);
  assert.equal(proxied.json.originPreserved, true, 'CTM must forward the browser Origin unchanged');
  assert.equal(proxied.json.hasUserCookie, false, 'the CTM cookie must be stripped at the service boundary');
  assert.equal(proxied.json.hostIsLoopbackTarget, true, 'the proxy rewrites Host to the Memda target');
  assert.equal(proxied.json.serviceTokenHash, generatedDigest);
  assert.equal(proxied.json.observedBearerHash, generatedDigest, 'the injected bearer is the effective token');
  assert.notEqual(proxied.json.observedBearerHash, sha256(AUTH_CTM_TOKEN), "the user's CTM bearer must never reach the child");

  // The positive above must not be the socket-loopback bypass: a direct
  // same-origin request without the service bearer is refused.
  const childUrl = `http://127.0.0.1:${boot.childPort}${AUTH_PROBE_PATH}`;
  const directMissing = await rawRequest(new URL(childUrl), { headers: { origin: AUTH_REMOTE_ORIGIN } });
  assert.equal(directMissing.status, 401, directMissing.text);
  assert.equal(directMissing.json.localTrust, false);
  const directWrong = await rawRequest(new URL(childUrl), {
    headers: { origin: AUTH_REMOTE_ORIGIN, authorization: 'Bearer not-the-service-token' },
  });
  assert.equal(directWrong.status, 401, directWrong.text);
  const directRight = await rawRequest(new URL(childUrl), {
    headers: { origin: AUTH_REMOTE_ORIGIN, authorization: `Bearer ${generated}` },
  });
  assert.equal(directRight.status, 200, directRight.text);
  assert.equal(directRight.json.localTrust, false);

  await assertControlledChildClosed(boot, 'generated-token composition');
});

test('an explicit MEMDA_API_TOKEN stays authoritative over a different persisted token', async (t) => {
  t.diagnostic('bounded source-contract composition; not a full daemon/native-service qualification');
  const boot = await bootControlledSupervisorComposition(t, {
    label: 'explicit', explicitEnvToken: AUTH_EXPLICIT_TOKEN, persistedToken: AUTH_PERSISTED_TOKEN,
  });
  await waitForFixtureReadiness(boot);

  assert.notEqual(AUTH_PERSISTED_TOKEN, AUTH_EXPLICIT_TOKEN, 'the fixture must persist a DIFFERENT token');
  const persisted = String(JSON.parse(fs.readFileSync(path.join(boot.dataDir, 'config.json'), 'utf8')).memdaToken || '');
  // Boot repairs the file so it names the live bearer -- the explicit
  // env token -- never the stale persisted one. Before this change the file kept the different token here.
  assert.equal(persisted, AUTH_EXPLICIT_TOKEN, 'the file names the effective explicit token after boot');
  assert.equal(boot.effectiveToken, AUTH_EXPLICIT_TOKEN, 'the explicit token is known before any awaited readiness');
  const explicitDigest = sha256(AUTH_EXPLICIT_TOKEN);

  const diagnostics = readDiagnosticsJson(boot.diagnosticsPath);
  assert.equal(diagnostics.originalIsDisabled, true);
  assert.equal(diagnostics.explicitEnvTokenPresent, true);
  assert.equal(diagnostics.constructorTokenDigest, explicitDigest, 'the supervisor must receive the EXPLICIT token');
  assert.equal(diagnostics.childEnvTokenDigest, explicitDigest);
  assert.notEqual(
    diagnostics.childEnvTokenDigest,
    sha256(AUTH_PERSISTED_TOKEN),
    'the child must never receive the stale persisted token',
  );

  const proxied = await proxiedProbeRequest(boot.server.url);
  assert.equal(proxied.status, 200, proxied.text);
  assert.equal(proxied.json.authorized, true);
  assert.equal(proxied.json.serviceTokenHash, explicitDigest);
  assert.equal(proxied.json.observedBearerHash, explicitDigest);
  assert.equal(proxied.json.localTrust, false);
  assert.equal(proxied.json.hasUserCookie, false);
  assert.notEqual(persisted, '', 'the file carries a non-empty service token');

  await assertControlledChildClosed(boot, 'explicit-token composition');
});

test('fixture manifest admission is bounded to the owned operation root', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auth-manifest-')));
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested, { recursive: true, mode: 0o700 });
  // The intentional alias lives in its OWN owned temp namespace (never a
  // pid-global name, never the primary, never os.tmpdir() itself) and is removed
  // by lstat + unlink, so a directory symlink is never handed to rmSync.
  const aliasRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auth-alias-')));
  const aliasLink = path.join(aliasRoot, 'root-alias');
  t.after(() => {
    try {
      const linkStat = fs.lstatSync(aliasLink);
      if (linkStat.isSymbolicLink()) fs.unlinkSync(aliasLink);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    fs.rmSync(aliasRoot, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'home');
  for (const dir of [dataDir, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const manifestPath = path.join(root, authFixture.MANIFEST_LEAF);
  const env = { ...process.env, HOME: home, CTM_DATA_DIR: dataDir };
  const manifestFor = (overrides = {}) => ({
    ...authFixtureManifest({ root, childPort: 41234, ctmPort: 41235, diagnosticsPath: path.join(root, authFixture.DIAGNOSTICS_LEAF) }),
    ...overrides,
  });
  const write = (overrides = {}, target = manifestPath) => {
    writeOwnedFixtureFile(target, JSON.stringify(manifestFor(overrides), null, 2));
    return target;
  };
  const refused = (error) => Boolean(error) && error.code === 'TEST_AUTH_MANIFEST_REFUSED';

  // Positive: the owned operation root is admitted, its exact dev/ino comes back
  // as DATA, and nothing is written.
  const writtenManifest = write();
  const listingBefore = fs.readdirSync(root).sort();
  const admitted = authFixture.admitFixtureManifest({ manifestPath: writtenManifest, env });
  assert.equal(admitted.operationRoot, root);
  assert.equal(admitted.childPort, 41234);
  assert.equal(admitted.diagnosticsPath, path.join(root, authFixture.DIAGNOSTICS_LEAF));
  assert.equal(admitted.fixtureModule, fs.realpathSync(authFixture.FIXTURE_MODULE));
  const rootStat = fs.lstatSync(root, { bigint: true });
  assert.equal(admitted.rootIdentity.dev, rootStat.dev, 'admission returns the exact root dev as data');
  assert.equal(admitted.rootIdentity.ino, rootStat.ino, 'admission returns the exact root ino as data');
  assert.deepEqual(fs.readdirSync(root).sort(), listingBefore, 'admission writes nothing');

  fs.symlinkSync(root, aliasLink, 'dir');
  const negatives = [
    ['primary ctm port', { ctmPort: 3456 }],
    ['primary child port', { childPort: 3457 }],
    ['duplicate ports', { childPort: 41234, ctmPort: 41234 }],
    ['out-of-range port', { childPort: 65536 }],
    ['zero port', { ctmPort: 0 }],
    ['non-integer port', { childPort: 41.5 }],
    ['diagnostics alias in another directory', { diagnosticsPath: path.join(os.tmpdir(), authFixture.DIAGNOSTICS_LEAF) }],
    ['diagnostics alias leaf name', { diagnosticsPath: path.join(root, 'other-diagnostics.json') }],
    ['non-owned fixture module', { fixtureModule: path.join(root, 'not-the-fixture.js') }],
    ['missing fixture module path', { fixtureModule: path.join(nested, 'missing-fixture.js') }],
    ['probe/settle collision', { settlePath: AUTH_PROBE_PATH }],
    ['operation root reached through a symlink alias', { operationRoot: aliasLink }],
    ['manifest outside the operation root', { __manifestAt: path.join(nested, 'manifest.json') }],
  ];
  for (const [label, overrides] of negatives) {
    const { __manifestAt: alternateManifest, ...manifestOverrides } = overrides;
    const target = write(manifestOverrides, alternateManifest || manifestPath);
    const before = fs.readdirSync(root).sort();
    assert.throws(
      () => authFixture.admitFixtureManifest({ manifestPath: target, env }),
      refused,
      `${label}: a bounded typed refusal, never a raw fs/JSON error`,
    );
    assert.deepEqual(fs.readdirSync(root).sort(), before, `${label}: a refusal writes nothing`);
  }

  // A missing manifest, and a manifest path that is not a regular file, are
  // bounded typed refusals rather than raw ENOENT/EISDIR errors.
  assert.throws(
    () => authFixture.admitFixtureManifest({ manifestPath: path.join(nested, 'absent.json'), env }),
    refused,
    'a missing manifest is a bounded typed refusal',
  );
  assert.throws(
    () => authFixture.admitFixtureManifest({ manifestPath: nested, env }),
    refused,
    'a manifest path that is a directory is a bounded typed refusal',
  );

  // Storage/cache inputs must stay inside the owned (or sanctioned) roots.
  for (const key of ['HOME', 'CTM_DATA_DIR']) {
    write();
    assert.throws(
      () => authFixture.admitFixtureManifest({ manifestPath, env: { ...env, [key]: os.tmpdir() } }),
      refused,
      `${key} outside the operation root`,
    );
  }

  // The manifest must itself be a private 0600 regular file (restored after).
  write();
  fs.chmodSync(manifestPath, 0o644);
  try {
    assert.throws(() => authFixture.admitFixtureManifest({ manifestPath, env }), refused, 'world-readable manifest');
  } finally {
    fs.chmodSync(manifestPath, 0o600);
  }

  // A world-readable operation root is refused too (and restored afterwards).
  fs.chmodSync(root, 0o755);
  try {
    assert.throws(() => authFixture.admitFixtureManifest({ manifestPath, env }), refused, 'world-readable operation root');
  } finally {
    fs.chmodSync(root, 0o700);
  }
});

test('the fixture diagnostics owner is bound to the admitted operation root', (t) => {
  const fixture = createAdmittedDiagnosticsFixture('bound');
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const owner = authFixture.createFixtureDiagnosticsOwner(fixture.admitted);
  t.after(() => owner.close());
  const leaf = fixture.admitted.diagnosticsPath;

  owner.publish({ state: 'first', childPid: 7 });
  const leafStat = fs.lstatSync(leaf);
  assert.equal(leafStat.isFile(), true);
  assert.equal(leafStat.mode & 0o777, 0o600, 'the published record is private 0600');
  assert.deepEqual(JSON.parse(fs.readFileSync(leaf, 'utf8')), { state: 'first', childPid: 7 });
  assert.deepEqual(
    fs.readdirSync(fixture.root).sort(),
    [authFixture.DIAGNOSTICS_LEAF, authFixture.MANIFEST_LEAF, 'data', 'home'].sort(),
    'no scratch survives a successful publication',
  );

  owner.publish({ state: 'second' });
  assert.deepEqual(JSON.parse(fs.readFileSync(leaf, 'utf8')), { state: 'second' }, 'a replacement is complete');

  // An observed replacement of the admitted operation root refuses before any
  // write, and the replacement directory stays empty.
  const moved = `${fixture.root}.moved`;
  fs.renameSync(fixture.root, moved);
  fs.mkdirSync(fixture.root, { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
  assert.throws(
    () => owner.publish({ state: 'replaced' }),
    (error) => diagnosticsFailureCodes(error).includes('TEST_AUTH_DIAGNOSTICS_REFUSED'),
    'a replaced operation root refuses publication',
  );
  assert.deepEqual(fs.readdirSync(fixture.root), [], 'nothing is written into the replacement directory');
  owner.close();
});

test('the fixture diagnostics publisher never removes a foreign, replaced or unverifiable scratch', (t) => {
  const fixture = createAdmittedDiagnosticsFixture('scratch');
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const leaf = fixture.admitted.diagnosticsPath;
  const scratchOf = (nonce) => path.join(fixture.root, `.${authFixture.DIAGNOSTICS_LEAF}.${nonce}.tmp`);

  // An occupied (collided) scratch name is never adopted, never unlinked and
  // never retried: the foreign object keeps its bytes.
  const collidedNonce = 'a'.repeat(32);
  const collidedScratch = scratchOf(collidedNonce);
  writeOwnedFixtureFile(collidedScratch, 'FOREIGN-EEXIST');
  const collided = authFixture.createFixtureDiagnosticsOwner(fixture.admitted, {
    randomBytes: () => Buffer.from(collidedNonce, 'hex'),
  });
  t.after(() => collided.close());
  assert.throws(
    () => collided.publish({ state: 'collided' }),
    (error) => diagnosticsFailureCodes(error).includes('TEST_AUTH_DIAGNOSTICS_REFUSED'),
    'an occupied scratch name is a bounded refusal',
  );
  assert.equal(fs.readFileSync(collidedScratch, 'utf8'), 'FOREIGN-EEXIST', 'the collided object is untouched');
  assert.equal(fs.existsSync(leaf), false, 'nothing was published');
  collided.close();

  // A failure after the scratch was replaced by another object retains the
  // replacement with its foreign bytes — the failure path never unlinks it.
  let scratchSeen = null;
  const substituted = authFixture.createFixtureDiagnosticsOwner(fixture.admitted, {
    randomBytes: () => Buffer.from('b'.repeat(32), 'hex'),
    fsOps: forwardingFsOps({
      openSync: (target, ...rest) => {
        if (rest[0] === 'wx') scratchSeen = String(target);
        return fs.openSync(target, ...rest);
      },
      writeFileSync: (fd, bytes) => {
        fs.writeFileSync(fd, bytes);
        fs.unlinkSync(scratchSeen);
        fs.writeFileSync(scratchSeen, 'FOREIGN-SUBSTITUTED');
        throw Object.assign(new Error('simulated short write'), { code: 'ENOSPC' });
      },
    }),
  });
  t.after(() => substituted.close());
  assert.throws(
    () => substituted.publish({ state: 'substituted' }),
    (error) => diagnosticsFailureCodes(error).includes('ENOSPC'),
    'a short write fails the publication',
  );
  assert.equal(fs.readFileSync(scratchSeen, 'utf8'), 'FOREIGN-SUBSTITUTED', 'the replacement object keeps its bytes');
  assert.equal(fs.existsSync(leaf), false, 'the fixed leaf was never created');
  substituted.close();

  // A short write on an OWN, identity-verified scratch removes only that scratch
  // and publishes nothing.
  const shortNonce = 'd'.repeat(32);
  const shortOwner = authFixture.createFixtureDiagnosticsOwner(fixture.admitted, {
    randomBytes: () => Buffer.from(shortNonce, 'hex'),
    fsOps: forwardingFsOps({
      writeFileSync: () => { throw Object.assign(new Error('simulated short write'), { code: 'ENOSPC' }); },
    }),
  });
  t.after(() => shortOwner.close());
  assert.throws(
    () => shortOwner.publish({ state: 'short-write' }),
    (error) => diagnosticsFailureCodes(error).includes('ENOSPC'),
    'a short write fails the publication',
  );
  assert.equal(fs.existsSync(scratchOf(shortNonce)), false, 'the owned scratch is removed');
  assert.equal(fs.existsSync(leaf), false, 'nothing was published');
  shortOwner.close();

  // An unproven descriptor close is never retried and never compensated by a
  // removal: the scratch is retained and the failure is bounded.
  const closeNonce = 'c'.repeat(32);
  const closeScratch = scratchOf(closeNonce);
  let closeCalls = 0;
  const closeFaulted = authFixture.createFixtureDiagnosticsOwner(fixture.admitted, {
    randomBytes: () => Buffer.from(closeNonce, 'hex'),
    fsOps: forwardingFsOps({
      closeSync: (fd) => {
        closeCalls += 1;
        if (closeCalls === 1) throw Object.assign(new Error('simulated ambiguous close'), { code: 'EIO' });
        return fs.closeSync(fd);
      },
    }),
  });
  assert.throws(
    () => closeFaulted.publish({ state: 'close-uncertain' }),
    (error) => diagnosticsFailureCodes(error).includes('EIO') && diagnosticsFailureCodes(error).includes('TEST_AUTH_DIAGNOSTICS_REFUSED'),
    'an unproven close is a bounded failure',
  );
  assert.equal(fs.existsSync(closeScratch), true, 'an unproven close retains its scratch');
  assert.equal(fs.existsSync(leaf), false, 'an unproven close never publishes');
  closeFaulted.close();
  assert.equal(closeCalls, 2, 'each descriptor is closed exactly once, with no numeric retry');
});

test('an unproven controlled child state is never reported as a proven no-child cleanup', async (t) => {
  const boot = createControlledCompositionBoot({ label: 'unproven' });
  t.after(() => fs.rmSync(boot.root, { recursive: true, force: true }));
  assert.equal(boot.effectiveToken, null, 'a generated-token boot has no known token until the config exists');
  assert.equal(boot.spawnAttempted, false, 'no CTM spawn has been attempted yet');

  // No CTM spawn could have been attempted: clean, and no child is claimed.
  assert.equal(await ensureControlledCompositionSettled(boot), null);

  // After a possible CTM spawn, a missing diagnostics record is UNKNOWN.
  boot.spawnAttempted = true;
  await assert.rejects(
    () => ensureControlledCompositionSettled(boot),
    (error) => /UNKNOWN/u.test(error.message),
    'a missing diagnostics record after a spawn attempt is unknown',
  );

  // A record without a child identity is unknown too — never "no child".
  writeOwnedFixtureFile(boot.diagnosticsPath, JSON.stringify({ childReady: false, childPid: null, spawnAttempts: 1 }, null, 2));
  await assert.rejects(
    () => ensureControlledCompositionSettled(boot),
    (error) => /UNKNOWN/u.test(error.message),
    'a record without a child identity is unknown',
  );

  // A record that claims a child but not its close requires the authenticated
  // settle and a real close; with no reachable child that is a bounded failure.
  writeOwnedFixtureFile(boot.diagnosticsPath, JSON.stringify({ childReady: true, childPid: process.pid, spawnAttempts: 1 }, null, 2));
  await assert.rejects(
    () => ensureControlledCompositionSettled({ ...boot, effectiveToken: 'auth-seam-token', childPort: 1 }),
    (error) => Boolean(error) && error.code === 'ECONNREFUSED',
    'a claimed child requires an actual close, not an exit proxy',
  );

  // An explicit env token is the authoritative service token from creation,
  // before any awaited readiness or assertion can fail.
  const explicit = createControlledCompositionBoot({ label: 'explicit-seam', explicitEnvToken: AUTH_EXPLICIT_TOKEN });
  t.after(() => fs.rmSync(explicit.root, { recursive: true, force: true }));
  assert.equal(explicit.effectiveToken, AUTH_EXPLICIT_TOKEN);
});

test('diagnostics cleanup preserves a same-inode scratch under a replaced root', (t) => {
  const fixture = createAdmittedDiagnosticsFixture('cleanup-root');
  const moved = `${fixture.root}.moved`;
  const primary = Object.assign(new Error('controlled write failure'), { code: 'ENOSPC' });
  let scratch = null;
  let replacements = 0;
  let unlinks = 0;
  const owner = authFixture.createFixtureDiagnosticsOwner(fixture.admitted, {
    fsOps: forwardingFsOps({
      openSync: (target, ...args) => {
        if (args[0] === 'wx') scratch = String(target);
        return fs.openSync(target, ...args);
      },
      writeFileSync: (fd, bytes) => {
        fs.writeFileSync(fd, bytes);
        fs.renameSync(fixture.root, moved);
        fs.mkdirSync(fixture.root, { mode: 0o700 });
        fs.linkSync(path.join(moved, path.basename(scratch)), scratch);
        replacements += 1;
        throw primary;
      },
      unlinkSync: (target) => { unlinks += 1; return fs.unlinkSync(target); },
    }),
  });
  t.after(() => {
    owner.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
    fs.rmSync(moved, { recursive: true, force: true });
  });
  assert.throws(() => owner.publish({ state: 'retained' }), (error) =>
    error === primary || (error instanceof AggregateError && error.errors[0] === primary));
  assert.equal(replacements, 1, 'the failure occurred after the root replacement');
  assert.equal(unlinks, 0, 'a matching scratch inode never overrides the original root hold');
  assert.deepEqual(JSON.parse(fs.readFileSync(scratch, 'utf8')), { state: 'retained' });
  assert.equal(fs.existsSync(fixture.admitted.diagnosticsPath), false, 'no diagnostic record was published');
});

test('a diagnostics cleanup unlink failure retains the original write failure', (t) => {
  const fixture = createAdmittedDiagnosticsFixture('cleanup-primary');
  const primary = Object.assign(new Error('controlled primary failure'), { code: 'ENOSPC' });
  const secondary = Object.assign(new Error('controlled cleanup failure'), { code: 'EACCES' });
  let scratch = null;
  let unlinks = 0;
  const owner = authFixture.createFixtureDiagnosticsOwner(fixture.admitted, {
    fsOps: forwardingFsOps({
      openSync: (target, ...args) => {
        if (args[0] === 'wx') scratch = String(target);
        return fs.openSync(target, ...args);
      },
      writeFileSync: (fd, bytes) => { fs.writeFileSync(fd, bytes); throw primary; },
      unlinkSync: () => { unlinks += 1; throw secondary; },
    }),
  });
  t.after(() => {
    owner.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });
  assert.throws(() => owner.publish({ state: 'write-failed' }), (error) =>
    error instanceof AggregateError && error.errors[0] === primary && error.errors.includes(secondary));
  assert.equal(unlinks, 1, 'cleanup was attempted once');
  assert.equal(fs.existsSync(scratch), true, 'the failed cleanup leaves its actual obligation');
  assert.equal(fs.existsSync(fixture.admitted.diagnosticsPath), false, 'nothing was published');
});

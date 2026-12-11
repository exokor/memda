'use strict';

// a bind failure on the native lead listener must REPORT its OS cause, not only the bounded code.
//
// The listener derives its strict-HTTPS port as `httpPort + 1` and, on a failed bind, reports a
// single bounded code (`native_lead_listener_port_unavailable`) that a caller folds into the generic
// `admin_rejected` refusal. That code names neither the errno nor the port, so a live implementation
// could not tell WHICH process was holding the port (a repeatedly-quarantined flake).
//
// Reporting only: the code, the sticky failure and the no-retry rule are unchanged. These cases
// drive the module's own factory with a REAL authority and a deliberately held adjacent port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  createNativeLeadListener,
  NativeLeadListenerError,
  NATIVE_LEAD_LISTENER_CODES,
} = require('../lib/model-proxy/native-lead-listener');
const { handleLeadTokenRegistration } = require('../lib/model-proxy/lead-token-admin');
const tokens = require('../lib/model-proxy/tokens');
const nativeTls = require('../lib/native-lead-tls');
const { pickAdjacentPorts } = require('../tests/helpers/server-fixture');

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// A private (0700) throwaway data dir with a REAL authority published through the library's own
// contract (never a hand-written PEM) — the same pattern tests-integration/model-proxy-tokens.test.js
// uses, so `https.createServer` receives genuine key/cert material.
async function publishAuthority(dataDir) {
  const tlsDir = path.join(dataDir, 'native-lead-tls');
  fs.mkdirSync(tlsDir, { mode: 0o700 });
  const candidate = path.join(tlsDir, 'ab'.repeat(16));
  fs.mkdirSync(candidate, { mode: 0o700 });
  return nativeTls.ensureNativeLeadAuthority({ dataDir, candidate });
}

function makeDataDir() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-bind-errno-'));
  fs.chmodSync(dataDir, 0o700);
  return dataDir;
}

// hold P+1, start the listener for httpPort P, and require the rejection to carry the errno
// (`syscallCode`), the port, and the OS error as `cause` — while `code` stays the exact old code.
test('a held native port rejects with EADDRINUSE and the port, code unchanged', async (t) => {
  const { port, nativePort } = pickAdjacentPorts();
  const holder = net.createServer();
  await listenOn(holder, nativePort);
  t.after(() => closeServer(holder));

  const dataDir = makeDataDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const authority = await publishAuthority(dataDir);

  const listener = createNativeLeadListener({
    httpPort: port,
    dataDir,
    loadAuthority: async () => authority,
    onAuthorizedRequest: () => {},
  });
  t.after(() => listener.close());

  // ONE bind, no retry — the second call joins the first attempt's single-flight promise.
  const first = listener.ensureReady();
  const second = listener.ensureReady();
  assert.equal(first, second, 'single-flight: the second call joins the first attempt (no retry)');

  const err = await first.then(() => null, (e) => e);
  assert.ok(err, 'the bind must reject while the adjacent port is held');
  assert.equal(err.code, NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE, 'the bounded code is the unchanged contract');
  assert.equal(err.syscallCode, 'EADDRINUSE', 'the OS errno is reported');
  assert.equal(err.port, nativePort, 'the port that could not be bound is reported');
  assert.ok(err.cause instanceof Error, 'the OS error is retained as the cause');
  assert.equal(err.cause.code, 'EADDRINUSE');
  assert.equal(
    err.message,
    `native lead listener failed: ${NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE} (EADDRINUSE 127.0.0.1:${nativePort})`,
  );
  // still sticky — no listener was published, and a later call reports the same rejection.
  assert.equal(listener.isReady(), false);
  assert.equal(listener.server(), null);
  const again = await listener.ensureReady().then(() => null, (e) => e);
  assert.equal(again, err, 'the sticky failure is reported verbatim, never re-attempted');
});

// exactly one log line at the rejection, naming the errno and the port.
test('the bind rejection emits exactly one diagnostic line', async (t) => {
  const { port, nativePort } = pickAdjacentPorts();
  const holder = net.createServer();
  await listenOn(holder, nativePort);
  t.after(() => closeServer(holder));

  const dataDir = makeDataDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const authority = await publishAuthority(dataDir);

  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  t.after(() => { console.error = original; });

  const listener = createNativeLeadListener({
    httpPort: port,
    dataDir,
    loadAuthority: async () => authority,
    onAuthorizedRequest: () => {},
  });
  t.after(() => listener.close());

  await listener.ensureReady().then(() => null, (e) => e);
  const bindLines = lines.filter((line) => line.includes('[native-lead-listener] bind failed'));
  assert.equal(bindLines.length, 1, `exactly one bind diagnostic, got: ${JSON.stringify(lines)}`);
  assert.match(bindLines[0], /EADDRINUSE/);
  assert.ok(bindLines[0].includes(`127.0.0.1:${nativePort}`), bindLines[0]);
});

// The admin 503 body keeps `error: err.code` and adds `detail: err.syscallCode` only when the
// listener reported one — a caller can then name the errno instead of only the bounded code.
test('the lead-token admin 503 carries the errno as detail when present', async (t) => {
  t.after(() => tokens.resetTokens());
  // The field allowlist the child builds before calling the handler (oauth-proxy.js strips the wire-only
  // `kind`), so this is the exact object lead-token-admin sees.
  const registration = (token) => ({
    token, ctmSessionId: 'fx33-detail', aliases: ['anthropic-oauth'], bindings: [],
    processGeneration: 1, purpose: 'native-claude-passthrough', delegateScope: false, harness: 'claude-code',
    providerThreadId: 'fx33-detail-thread', nativeTransport: tokens.NATIVE_TRANSPORT_MTLS,
    nativeCertFingerprint: 'ab'.repeat(32), nativeSettingsRef: 'cd'.repeat(16),
  });
  const fakeResponse = () => {
    const res = {
      writableEnded: false, destroyed: false, headersSent: false, statusCode: null, bodyText: null,
      on() { return this; }, removeListener() { return this; },
      writeHead(status) { this.statusCode = status; return this; },
      end(text) { this.writableEnded = true; this.bodyText = text; return this; },
    };
    return res;
  };
  const withDetail = new NativeLeadListenerError(NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE, {
    cause: Object.assign(new Error('bind EADDRINUSE'), { code: 'EADDRINUSE' }),
    port: 12345,
  });
  const resWith = fakeResponse();
  await handleLeadTokenRegistration(resWith, registration(`ctml_${'a'.repeat(32)}`), {
    nativeListener: { ensureReady: async () => { throw withDetail; } },
  });
  assert.equal(resWith.statusCode, 503);
  assert.deepEqual(JSON.parse(resWith.bodyText), {
    error: NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE,
    detail: 'EADDRINUSE',
  });

  const withoutDetail = new NativeLeadListenerError(NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE);
  const resWithout = fakeResponse();
  await handleLeadTokenRegistration(resWithout, registration(`ctml_${'b'.repeat(32)}`), {
    nativeListener: { ensureReady: async () => { throw withoutDetail; } },
  });
  assert.equal(resWithout.statusCode, 503);
  assert.deepEqual(
    JSON.parse(resWithout.bodyText),
    { error: NATIVE_LEAD_LISTENER_CODES.PORT_UNAVAILABLE },
    'no detail key when the listener reported no errno',
  );
});

// The constructor is still callable with the code alone and produces today's error.
test('the constructor keeps the single-argument contract', () => {
  const plain = new NativeLeadListenerError(NATIVE_LEAD_LISTENER_CODES.CLOSED);
  assert.equal(plain.code, NATIVE_LEAD_LISTENER_CODES.CLOSED);
  assert.equal(plain.message, `native lead listener failed: ${NATIVE_LEAD_LISTENER_CODES.CLOSED}`);
  assert.equal(plain.syscallCode, undefined);
  assert.equal(plain.port, undefined);
  assert.equal(plain.cause, undefined);
});

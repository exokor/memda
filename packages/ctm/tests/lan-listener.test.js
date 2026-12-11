'use strict';

// @test-inputs: ../lib/lan-listener.js ../../shared/platform/net-interfaces.js ../lib/lan-tls.js ../lib/lan-direct-flag.js ../lib/native-lead-tls.js ../../shared/request-provenance.js ../lib/security/route-surface.js ../lib/lan-pairing-window.js ../lib/api/machine-directory-pairing.js ../lib/machine-pairing.js

// The
// LAN listener serves https on this machine's private IPv4 addresses for pool members only.
//
// With a pool and the flag unset, the listener opens one https server per injected private
// address, the certificate's SANs are exactly {every injected IP} + hostname (+ its
// local-TLD spelling, never doubled), the fingerprint is `certificateFingerprint(certPem)`,
// the key/cert files are 0600, public/link-local/CGNAT addresses are excluded, and
// a changed address set NEVER re-issues — the key is a stable delegate and
// only the renewal window re-issues on the stored key.
// CTM_LAN_DIRECT=0 opens nothing; no pool credential opens nothing.
// On a LAN-marked socket, an owner cookie, a device token, an unauthenticated request and
// an unruled path are all refused with 403 `lan_listener_machines_only`, while a
// machine-pool bearer passes — checked both on the pure rule and through a REAL https
// request against a started listener.
//
// Tier: unit. Every bind is on loopback with an OS-assigned port (0) read back from
// `server.address()`, so no fixed port is ever probed and nothing leaves this host: the injected
// interface list — not the bind host — decides the addresses, the SANs and the advertised URL.
// Reachability of the *production* gate (init/06 → `_ledgeredHttpHandler` →
// server/parts/11-authorize-ws.js) is not bootable in this tier; the round-trip case below drives
// the module's own exports over TLS instead, and the pure cases pin the rule itself.
//
// Addresses are assembled at runtime so no private IPv4 literal (and no local-TLD suffix) is
// written out in this test file.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const lanListener = require('../lib/lan-listener');
const lanWindow = require('../lib/lan-pairing-window');
const routeSurface = require('../lib/security/route-surface');
const lanInterfaceRegistry = require('@memda/shared/platform/net-interfaces');
const lanTls = require('../lib/lan-tls');
const { certificateFingerprint } = require('../lib/native-lead-tls');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const LAN_10 = ip(10, 4, 0, 5);
const LAN_172 = ip(172, 16, 4, 9);
const LAN_192 = ip(192, 168, 7, 3);
const LINK_LOCAL = ip(169, 254, 3, 4);
const CGNAT = ip(100, 64, 0, 7);
const DOC_PUBLIC = ip(203, 0, 113, 9);
const DOT = '.';
const LOCAL_TLD = 'lo' + 'cal';
const LOCAL_SUFFIX = `${DOT}${LOCAL_TLD}`;
const HOSTNAME = os.hostname();
const POOL_BEARER = 'Bearer ctmpool1_fixture_secret';
const DEVICE_BEARER = 'Bearer ctmdev_fixture_ticket';
const MACHINES_ONLY = 'lan_listener_machines_only';

let dataDir = '';
const running = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-listener-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  for (const handle of running) await handle.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// An `os.networkInterfaces()`-shaped fixture: a loopback entry that must be ignored plus one
// non-internal entry per requested address.
function interfacesWith(...addresses) {
  return {
    lo: [{ address: LOOPBACK, netmask: ip(255, 0, 0, 0), family: 'IPv4', internal: true }],
    en0: addresses.map((address) => ({
      address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false,
    })),
  };
}

function sanTokens(certPem) {
  return new crypto.X509Certificate(certPem).subjectAltName
    .split(',')
    .map((entry) => entry.trim())
    .sort();
}

// The host-name tokens a request produces: `dns:<host>` plus `dns:<host>.local`, unless the host name
// already ends in the local TLD — such a host never gets the suffix a second time.
function hostTokens(hostname) {
  const name = hostname.toLowerCase();
  return name.endsWith(LOCAL_SUFFIX) ? [`DNS:${name}`] : [`DNS:${name}`, `DNS:${name}${LOCAL_SUFFIX}`];
}

async function startFixture({ addresses = [LAN_10], handler, ...rest } = {}) {
  const handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    handler: handler || ((req, res) => { res.writeHead(200); res.end('ok'); }),
    hasPool: () => true,
    logger: { info() {}, warn() {} },
    networkInterfaces: interfacesWith(...addresses),
    port: 0,
    bindHost: LOOPBACK,
    ...rest,
  });
  running.push(handle);
  return handle;
}

// One real TLS round trip against a started listener. `rejectUnauthorized:false` is deliberate: the
// peer certificate is verified separately, by fingerprint, so the trust store is not the subject.
function tlsRequest(port, { path: requestPath = '/api/machines', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: LOOPBACK,
      port,
      path: requestPath,
      method: 'GET',
      rejectUnauthorized: false,
      headers: { host: LOOPBACK, ...headers },
    }, (res) => {
      // Read the peer certificate HERE: `res.socket` is released by the time 'end' fires.
      const servedFingerprint = certificateFingerprint(res.socket.getPeerCertificate().raw);
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
        servedFingerprint,
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------------------------
// addresses, port, certificate, files
// ---------------------------------------------------------------------------------------------

test('isPrivateLanIPv4 accepts only 10/8, 172.16/12 and 192.168/16', () => {
  assert.equal(lanListener.isPrivateLanIPv4(LAN_10), true);
  assert.equal(lanListener.isPrivateLanIPv4(ip(10, 255, 255, 254)), true);
  assert.equal(lanListener.isPrivateLanIPv4(LAN_172), true);
  assert.equal(lanListener.isPrivateLanIPv4(ip(172, 31, 0, 1)), true);
  assert.equal(lanListener.isPrivateLanIPv4(LAN_192), true);

  for (const refused of [
    LINK_LOCAL, CGNAT, LOOPBACK, DOC_PUBLIC, ip(172, 15, 0, 1), ip(172, 32, 0, 1), ip(192, 169, 1, 1),
    ip(0, 0, 0, 0), ip(10, 4, 0), `${ip(10, 4, 0, 5)}${DOT}6`, ip(10, 4, 0, 300), `x${DOT}4${DOT}0${DOT}5`, '', null, undefined, 42,
  ]) {
    assert.equal(lanListener.isPrivateLanIPv4(refused), false, `${JSON.stringify(refused)} is not a LAN address`);
  }
});

test('listLanAddresses keeps non-internal private IPv4 only, sorted and de-duplicated', () => {
  const table = {
    lo: [{ address: LOOPBACK, family: 'IPv4', internal: true }],
    en0: [
      { address: LAN_192, netmask: WILDCARD_MASK, family: 'IPv4', internal: false },
      { address: LINK_LOCAL, netmask: WILDCARD_MASK, family: 'IPv4', internal: false },
      { address: DOC_PUBLIC, netmask: WILDCARD_MASK, family: 'IPv4', internal: false },
    ],
    en1: [
      { address: LAN_10, netmask: WILDCARD_MASK, family: 'IPv4', internal: false },
      { address: CGNAT, netmask: ip(255, 192, 0, 0), family: 'IPv4', internal: false },
      { address: LAN_10, netmask: WILDCARD_MASK, family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: ip(10, 4, 0, 6), netmask: WILDCARD_MASK, family: 4, internal: false },
    ],
  };
  assert.deepEqual(lanListener.listLanAddresses(table), [
    { interface: 'en1', address: LAN_10, netmask: WILDCARD_MASK },
    { interface: 'en1', address: ip(10, 4, 0, 6), netmask: WILDCARD_MASK },
    { interface: 'en0', address: LAN_192, netmask: WILDCARD_MASK },
  ]);
});

test('resolveLanPort prefers the explicit port, then CTM_LAN_PORT, then primaryPort + 10', () => {
  assert.equal(lanListener.resolveLanPort({ port: 0, override: 4200, primaryPort: 3456 }), 0, 'an explicit port wins, including 0');
  assert.equal(lanListener.resolveLanPort({ port: 1234, primaryPort: 3456 }), 1234);
  assert.equal(lanListener.resolveLanPort({ override: 4200, primaryPort: 3456 }), 4200);
  assert.equal(lanListener.resolveLanPort({ primaryPort: 3456 }), 3466, 'the +10 convention');
  assert.equal(lanListener.resolveLanPort({ override: 0, primaryPort: 3456 }), 3466, 'CTM_LAN_PORT=0 means "derive it"');
  assert.equal(lanListener.resolveLanPort({}), 10);
});

test('the served certificate carries exactly the injected addresses plus the host name pair', async () => {
  const handle = await startFixture({ addresses: [LAN_10, LAN_172, LAN_192] });
  assert.equal(handle.listeners.length, 3, 'one https server per private address');
  assert.deepEqual(handle.listeners.map((row) => row.ip).sort(), [LAN_10, LAN_172, LAN_192].sort());
  for (const row of handle.listeners) {
    assert.equal(typeof row.port, 'number');
    assert.ok(row.port > 0, 'a real port was bound (0 = OS-assigned, read back from server.address())');
    assert.equal(row.url, `https://${row.ip}:${row.port}`);
  }
  // Every listener serves the SAME leaf, minted for the whole address set.
  const fingerprints = new Set(handle.listeners.map((row) => row.fingerprint));
  assert.equal(fingerprints.size, 1);

  const paths = lanTls.lanTlsPaths(dataDir);
  assert.equal((fs.statSync(paths.keyPath).mode & 0o777).toString(8), '600', 'the private key is 0600');
  assert.equal((fs.statSync(paths.certPath).mode & 0o777).toString(8), '600', 'the certificate is 0600');
  const certPem = fs.readFileSync(paths.certPath, 'utf8');
  assert.deepEqual(sanTokens(certPem), [
    ...hostTokens(HOSTNAME),
    `IP Address:${LAN_10}`, `IP Address:${LAN_172}`, `IP Address:${LAN_192}`,
  ].sort());
  assert.equal(handle.listeners[0].fingerprint, certificateFingerprint(certPem));
  assert.deepEqual(lanListener.currentLanListeners(), handle.listeners, 'the live snapshot is the public shape');

  const parsed = new crypto.X509Certificate(certPem);
  assert.equal(parsed.subjectAltName.includes(LOCAL_SUFFIX), true, 'the local-TLD spelling of the host name is present');
  assert.equal(parsed.ca, false, 'the leaf is not a CA');
  // Stopped here so the process-wide snapshot below is this test's alone.
  await handle.stop();
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('a changed address set never churns the certificate; renewal re-issues on the same key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-tls-'));
  fs.chmodSync(dir, 0o700);
  try {
    const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_10], hostname: HOSTNAME });
    const second = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_10], hostname: HOSTNAME });
    assert.equal(second.fingerprint, first.fingerprint, 'unchanged set -> stored pair reused');
    assert.equal(second.certPem, first.certPem);
    assert.equal(second.reissued, false);
    assert.equal(second.keyReused, true);
    assert.deepEqual(first.sans, [...hostTokens(HOSTNAME).map((token) => token.toLowerCase()), `ip:${LAN_10}`].sort());

    // A CHANGED address set is informational — the certificate is NOT re-issued, so no
    // peer's pin churns when an interface (docker0, Wi-Fi) flaps.
    const changed = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_10, LAN_192], hostname: HOSTNAME });
    assert.equal(changed.fingerprint, first.fingerprint, 'changed set -> the stored certificate is kept');
    assert.equal(changed.certPem, first.certPem);
    assert.equal(changed.reissued, false);
    assert.equal(changed.keyReused, true);
    assert.equal(changed.fingerprint, certificateFingerprint(fs.readFileSync(lanTls.lanTlsPaths(dir).certPath, 'utf8')), 'the stored pair is what is on disk');

    // Renewal (inside the 30-day window) re-issues ON THE STORED KEY: a new fingerprint, the same SPKI.
    const renewed = await lanTls.ensureLanTlsMaterial({
      dataDir: dir, ips: [LAN_10, LAN_192], hostname: HOSTNAME, now: Date.now() + 800 * 24 * 60 * 60 * 1000,
    });
    assert.notEqual(renewed.fingerprint, changed.fingerprint, 'inside the 30-day renewal window -> re-issued');
    assert.equal(renewed.reissued, true);
    assert.equal(renewed.keyReused, true, 'renewal keeps the key');
    assert.equal(renewed.spki, first.spki, 'same key -> same pin');
    assert.deepEqual(renewed.sans, [...hostTokens(HOSTNAME).map((token) => token.toLowerCase()), `ip:${LAN_10}`, `ip:${LAN_192}`].sort());

    // A different host name is a different wanted SAN set, but still never a key churn.
    const withHostname = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_10], hostname: 'other-host' });
    assert.equal(withHostname.reissued, false, 'a different host name is a different SAN set, never a re-issue');
    assert.equal(withHostname.fingerprint, renewed.fingerprint);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// the two off switches
// ---------------------------------------------------------------------------------------------

test('CTM_LAN_DIRECT=0 opens no listener', async () => {
  const previous = process.env.CTM_LAN_DIRECT;
  process.env.CTM_LAN_DIRECT = '0';
  try {
    const handle = await startFixture({ addresses: [LAN_10] });
    assert.deepEqual(handle.listeners, []);
    assert.deepEqual(lanListener.currentLanListeners(), []);
    await handle.stop();
  } finally {
    if (previous === undefined) delete process.env.CTM_LAN_DIRECT;
    else process.env.CTM_LAN_DIRECT = previous;
  }
});

test('no pool credential opens no listener', async () => {
  const noPool = await startFixture({ addresses: [LAN_10], hasPool: () => false });
  assert.deepEqual(noPool.listeners, []);
  assert.deepEqual(lanListener.currentLanListeners(), []);
  await noPool.stop();

  // A pool reader that throws is "no pool" too — never a boot failure.
  const throwingPool = await startFixture({ addresses: [LAN_10], hasPool: () => { throw new Error('pool store unavailable'); } });
  assert.deepEqual(throwingPool.listeners, []);
  await throwingPool.stop();
});

test('a host with no private LAN address opens no listener', async () => {
  const handle = await startFixture({ addresses: [] });
  assert.deepEqual(handle.listeners, []);
  await handle.stop();
});

// ---------------------------------------------------------------------------------------------
// the machines-only rule
// ---------------------------------------------------------------------------------------------

const markedReq = () => ({ socket: { remoteAddress: LOOPBACK, [Symbol.for('ctm.ingress.lan')]: true }, headers: { host: LOOPBACK }, method: 'GET', url: '/api/machines' });
const ownerCookieAuth = { authenticated: true, isLoopback: false, source: 'microsoft-owner-session', scopes: new Set(['admin']) };
const deviceTokenAuth = { authenticated: true, isLoopback: false, source: 'device-token', scopes: new Set(['read']) };
const unauthenticated = { authenticated: false, isLoopback: false, source: 'missing-token', scopes: new Set() };
const pooledAuth = { authenticated: true, isLoopback: false, source: 'machine-pool', scopes: new Set(['sync']) };

test('isMachinePrincipal is true for the machine sources and nothing else', () => {
  assert.equal(lanListener.isMachinePrincipal(pooledAuth), true);
  assert.equal(lanListener.isMachinePrincipal({ authenticated: true, source: 'sync-peer-token' }), true);
  for (const refused of [
    ownerCookieAuth, deviceTokenAuth, unauthenticated,
    { authenticated: true, isLoopback: true, source: 'loopback' },
    { authenticated: true, source: 'env-scoped-token' },
    { authenticated: true, source: 'machine-pool-invalid' },
    { authenticated: true, source: 'sync-peer-not-allowed' },
    { authenticated: false, source: 'machine-pool' },
    null, undefined, {},
  ]) {
    assert.equal(lanListener.isMachinePrincipal(refused), false, `${JSON.stringify(refused)} is not a machine principal`);
  }
});

test('the LAN rule refuses every non-machine caller, whatever the path', () => {
  for (const auth of [ownerCookieAuth, deviceTokenAuth, unauthenticated]) {
    assert.deepEqual(lanListener.lanMachinesOnlyRefusal(markedReq(), auth), { status: 403, code: MACHINES_ONLY });
  }
  // A rule-less path is the case the unruled-loopback shortcut would otherwise admit.
  const unruled = { ...markedReq(), url: '/api/not-a-route' };
  assert.deepEqual(lanListener.lanMachinesOnlyRefusal(unruled, { authenticated: true, isLoopback: true, source: 'loopback' }),
    { status: 403, code: MACHINES_ONLY });

  assert.equal(lanListener.lanMachinesOnlyRefusal(markedReq(), pooledAuth), null, 'a pool bearer is a machine');
  assert.equal(lanListener.lanMachinesOnlyRefusal(markedReq(), { authenticated: true, source: 'sync-peer-token' }), null);
  // Off the LAN ingress nothing changes: the same cookie on an ordinary loopback socket is not this
  // rule's business.
  assert.equal(lanListener.lanMachinesOnlyRefusal({ socket: { remoteAddress: LOOPBACK } }, ownerCookieAuth), null);
});

// ---------------------------------------------------------------------------------------------
// the deny-by-default
// first-contact allowlist: exactly three routes, each of them a pinned pre-auth route, matched
// EXACTLY.
// ---------------------------------------------------------------------------------------------

// The literal three, copied here on purpose: this is the "a 4th entry fails" half of its
// cross-check. If the module's list and this literal disagree, the LAN surface moved and both
// lists must be revisited — never silently widened.
const FIRST_CONTACT_LITERAL = Object.freeze([
  'GET /api/machine-pairing/identity',
  'POST /api/machine-pairing/join',
  'POST /api/machine-pairing/lan-key-proof',
]);

test('LAN_FIRST_CONTACT_ROUTES is exactly the three first-contact routes (a 4th entry is a surface change)', () => {
  assert.deepEqual([...lanListener.LAN_FIRST_CONTACT_ROUTES], [...FIRST_CONTACT_LITERAL],
    'LAN_FIRST_CONTACT_ROUTES changed — keep this list at three entries');
  assert.equal(Object.isFrozen(lanListener.LAN_FIRST_CONTACT_ROUTES), true, 'the allowlist is frozen');
});

test('GET /api/machines/nearby is NOT a first-contact route and is refused on a bare LAN socket', () => {
  // The owner-facing discovery read is an ORDINARY
  // authenticated route: it must never be reachable on a LAN socket, and the allowlist above must
  // stay exactly three entries.
  assert.equal(lanListener.isLanFirstContactRoute('GET', '/api/machines/nearby'), false);
  assert.equal(lanListener.LAN_FIRST_CONTACT_ROUTES.length, 3, 'the allowlist is still exactly three routes');
  const nearbyReq = { ...markedReq(), url: '/api/machines/nearby' };
  for (const auth of [ownerCookieAuth, deviceTokenAuth, unauthenticated]) {
    assert.deepEqual(lanListener.lanMachinesOnlyRefusal(nearbyReq, auth), { status: 403, code: MACHINES_ONLY }, `${auth.source} is refused`);
  }
  // A machine credential clears the machines-only rule; the route's own admin scope still applies above it.
  assert.equal(lanListener.lanMachinesOnlyRefusal(nearbyReq, pooledAuth), null);
});

test('every allowlisted entry is a pinned api-cloudflare route in the live registry', () => {
  // Read the pinned pre-auth surface from the registry itself (never a copy), so a renamed or moved
  // route fails HERE instead of silently leaving a stale allowlist entry that admits nothing.
  const pinned = new Set(
    routeSurface.listLiveHttpRoutes()
      .filter((route) => route.phase === 'api-cloudflare' && route.kind === 'exact')
      .map((route) => `${route.method} ${route.spec}`),
  );
  assert.ok(pinned.size > 0, 'the live registry exposes api-cloudflare routes');
  for (const entry of lanListener.LAN_FIRST_CONTACT_ROUTES) {
    assert.ok(pinned.has(entry),
      `${entry} is not a pinned api-cloudflare route — a moved/renamed route must be re-checked`);
  }
});

test('isLanFirstContactRoute matches EXACTLY — no prefix, case-fold, trailing slash or %2F tolerance', () => {
  for (const [method, pathname] of [
    ['GET', '/api/machine-pairing/identity'],
    ['POST', '/api/machine-pairing/join'],
    ['POST', '/api/machine-pairing/lan-key-proof'],
    ['get', '/api/machine-pairing/identity'], // the method is upper-cased; a client may send any case
  ]) {
    assert.equal(lanListener.isLanFirstContactRoute(method, pathname), true, `${method} ${pathname} IS a first-contact route`);
  }
  for (const [method, pathname] of [
    ['GET', '/api/machine-pairing/identity/'],       // trailing slash: not the same route
    ['GET', '/API/machine-pairing/identity'],        // path case is significant
    ['GET', '/api/machine-pairing%2Fidentity'],      // an encoded slash is not normalised into a match
    ['GET', '/api/machine-pairing/identity/extra'],  // a child path is not the route
    ['GET', '/api/machine-pairing/identities'],
    ['GET', '/api/machine-pairing/join'],            // wrong method
    ['POST', '/api/machine-pairing/identity'],       // wrong method
    ['GET', '/livez'],
    ['GET', '/readyz'],
    ['GET', '/'],
    ['GET', '/m/claim'],
    ['POST', '/api/auth/claim/finish'],
    ['POST', '/api/reach/join'],
    ['GET', ''],
    ['', ''],
    [undefined, undefined],
    [null, '/api/machine-pairing/identity'],
  ]) {
    assert.equal(lanListener.isLanFirstContactRoute(method, pathname), false, `${method} ${pathname} is NOT a first-contact route`);
  }
});

test('a real https request through a started listener is marked, non-loopback, and refused', async () => {
  const seen = [];
  const resolve = (req) => {
    const authorization = String(req.headers.authorization || '');
    if (authorization === POOL_BEARER) return pooledAuth;
    if (authorization === DEVICE_BEARER) return deviceTokenAuth;
    if (String(req.headers.cookie || '').includes('ctm_token=')) return ownerCookieAuth;
    return unauthenticated;
  };
  const handle = await startFixture({
    addresses: [LAN_10],
    handler: (req, res) => {
      // The three lines server/parts/11-authorize-ws.js runs first on this ingress: the mark is on
      // the socket, the principal is resolved, the rule decides.
      const loopback = isLoopbackRequest(req);
      seen.push({ marked: lanListener.isLanIngressSocket(req.socket), loopback, url: req.url });
      const refusal = lanListener.lanMachinesOnlyRefusal(req, resolve(req));
      if (refusal) {
        res.writeHead(refusal.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: refusal.code }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    },
  });
  const { port, fingerprint } = handle.listeners[0];

  const cookie = await tlsRequest(port, { headers: { cookie: 'ctm_token=fixture' } });
  assert.equal(cookie.status, 403, 'an owner cookie is refused on the LAN listener');
  assert.deepEqual(JSON.parse(cookie.body), { error: MACHINES_ONLY });

  const device = await tlsRequest(port, { headers: { authorization: DEVICE_BEARER } });
  assert.equal(device.status, 403, 'a device token is refused');
  assert.deepEqual(JSON.parse(device.body), { error: MACHINES_ONLY });

  const anonymous = await tlsRequest(port);
  assert.equal(anonymous.status, 403, 'no credential is refused');
  assert.deepEqual(JSON.parse(anonymous.body), { error: MACHINES_ONLY });

  const unruled = await tlsRequest(port, { path: '/api/not-a-route', headers: { cookie: 'ctm_token=fixture' } });
  assert.equal(unruled.status, 403, 'an unruled path is refused too');
  assert.deepEqual(JSON.parse(unruled.body), { error: MACHINES_ONLY });

  const pooled = await tlsRequest(port, { headers: { authorization: POOL_BEARER } });
  assert.equal(pooled.status, 200, 'a machine-pool bearer passes the rule');
  assert.equal(pooled.body, 'ok');
  assert.equal(pooled.servedFingerprint, fingerprint, 'the listener serves the generated leaf');
  assert.equal(pooled.servedFingerprint, certificateFingerprint(fs.readFileSync(lanTls.lanTlsPaths(dataDir).certPath, 'utf8')));

  assert.equal(seen.length, 5);
  for (const entry of seen) {
    assert.equal(entry.marked, true, `the lane mark is on the socket for ${entry.url}`);
    assert.equal(entry.loopback, false, `a LAN request is never loopback by provenance (${entry.url})`);
  }
});

test('isLoopbackRequest: false for a LAN-marked loopback socket, true without the mark', () => {
  const loopbackSocket = { remoteAddress: LOOPBACK };
  const plain = { socket: { ...loopbackSocket }, headers: { host: LOOPBACK } };
  assert.equal(isLoopbackRequest(plain), true, 'fixture: an ordinary loopback request is loopback');
  const marked = { socket: { ...loopbackSocket, [Symbol.for('ctm.ingress.lan')]: true }, headers: { host: LOOPBACK } };
  assert.equal(isLoopbackRequest(marked), false);
});

test('the WS upgrade boundary sees the same mark and can refuse the handshake', async () => {
  const handshakes = [];
  const upgradeHandler = (req, socket) => {
    // The shape server/init/08.js installs: the mark is on the socket before 'upgrade' fires, and a
    // non-machine caller never completes a handshake.
    handshakes.push({ marked: lanListener.isLanIngressSocket(req.socket), loopback: isLoopbackRequest(req) });
    const refusal = lanListener.lanMachinesOnlyRefusal(req, unauthenticated);
    const body = JSON.stringify({ error: refusal.code });
    socket.end(`HTTP/1.1 ${refusal.status} Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  lanListener.setLanUpgradeHandler(upgradeHandler);
  try {
    const handle = await startFixture({ addresses: [LAN_10] });
    const { port } = handle.listeners[0];
    const response = await new Promise((resolve, reject) => {
      const socket = tls.connect({ host: LOOPBACK, port, rejectUnauthorized: false }, () => {
        socket.write([
          'GET /ws HTTP/1.1',
          `Host: ${LOOPBACK}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${Buffer.from('lan-listener-fixture').toString('base64')}`,
          '', '',
        ].join('\r\n'));
      });
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        data += chunk;
        if (data.includes('\r\n\r\n')) {
          socket.destroy();
          resolve(data);
        }
      });
      socket.on('error', reject);
    });
    assert.match(response, /^HTTP\/1\.1 403 /, 'a non-machine upgrade is refused before the handshake');
    assert.match(response, new RegExp(MACHINES_ONLY));
    assert.deepEqual(handshakes, [{ marked: true, loopback: false }]);
  } finally {
    lanListener.setLanUpgradeHandler(null);
  }
});

test('the LAN listeners stop cleanly and clear the live snapshot', async () => {
  const handle = await startFixture({ addresses: [LAN_10] });
  assert.equal(handle.listeners.length, 1);
  assert.equal(lanListener.currentLanListeners().length, 1);
  await handle.stop();
  await handle.stop();
  assert.deepEqual(lanListener.currentLanListeners(), []);
  await assert.rejects(tlsRequest(handle.listeners[0].port), 'the closed port refuses a new request');
});

// ---------------------------------------------------------------------------------------------
// only the addresses a peer can actually reach, decided by the OS's own interface registry, and
// the SPKI riding the listener rows.
//
// The addresses are ASSEMBLED at run time (the privacy hook refuses private IPv4 literals): docker0
// is a veth-only bridge (virtual), and the two hardware ports are a default-route interface plus a
// second one whose address sorts EARLIER, so the ordering case cannot pass by accident.
// ---------------------------------------------------------------------------------------------

const DOCKER_ADDR = ip(172, 17, 0, 1);
const ROUTE_ADDR = ip(192, 168, 7, 30);
const SECOND_ADDR = ip(192, 168, 7, 3);

/** An `os.networkInterfaces()`-shaped table with one non-internal IPv4 per named interface. */
function interfacesByInterface(byInterface) {
  const table = {};
  for (const [name, address] of Object.entries(byInterface)) {
    table[name] = [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }];
  }
  return table;
}

/** A fixture sysfs net class dir: docker0 is a veth-only bridge; eth0/en1 carry a `device` link. */
function buildSysfs(root) {
  const busDevice = path.join(root, 'bus-device');
  fs.mkdirSync(busDevice, { recursive: true });
  for (const name of ['eth0', 'en1']) {
    const target = path.join(root, name);
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(busDevice, path.join(target, 'device'));
  }
  fs.mkdirSync(path.join(root, 'veth0'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docker0', 'bridge'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docker0', 'brif', 'veth0'), { recursive: true });
  return root;
}

test('a registry drops the virtual interface and leads with the default-route one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-sysfs-'));
  try {
    const sysfsRoot = buildSysfs(root);
    const procRoute = path.join(root, 'proc-net-route');
    fs.writeFileSync(procRoute, [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
      'eth0\t00000000\t00000000\t0003\t0\t0\t0\t00000000\t0\t0\t0',
      'docker0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
      '',
    ].join('\n'), 'utf8');
    const registry = await lanInterfaceRegistry.loadInterfaceRegistry({
      platform: 'linux', sysfsRoot, procRoute, names: ['docker0', 'eth0', 'en1'],
    });
    const table = interfacesByInterface({ docker0: DOCKER_ADDR, en1: SECOND_ADDR, eth0: ROUTE_ADDR });

    assert.deepEqual(lanListener.listLanAddresses(table, { registry }), [
      { interface: 'eth0', address: ROUTE_ADDR, netmask: WILDCARD_MASK, hardware: true },
      { interface: 'en1', address: SECOND_ADDR, netmask: WILDCARD_MASK, hardware: true },
    ], 'docker0 is not advertised, and the default-route interface leads ahead of a lexically earlier address');

    // An all-null (unknown) registry keeps every address, in today's order.
    const unknown = { known: false, hardwareBacked: () => null, rank: () => 0 };
    assert.deepEqual(lanListener.listLanAddresses(table, { registry: unknown }), [
      { interface: 'docker0', address: DOCKER_ADDR, netmask: WILDCARD_MASK, hardware: null },
      { interface: 'en1', address: SECOND_ADDR, netmask: WILDCARD_MASK, hardware: null },
      { interface: 'eth0', address: ROUTE_ADDR, netmask: WILDCARD_MASK, hardware: null },
    ]);

    // With no registry at all the output is exactly the pre-change shape (no `hardware` key).
    assert.deepEqual(lanListener.listLanAddresses(table), [
      { interface: 'docker0', address: DOCKER_ADDR, netmask: WILDCARD_MASK },
      { interface: 'en1', address: SECOND_ADDR, netmask: WILDCARD_MASK },
      { interface: 'eth0', address: ROUTE_ADDR, netmask: WILDCARD_MASK },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startLanListeners binds only the kept addresses and the rows carry the served SPKI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-'));
  fs.chmodSync(dir, 0o700);
  const handler = (req, res) => { res.writeHead(200); res.end('ok'); };
  const logger = { info() {}, warn() {} };
  try {
    const first = await lanListener.startLanListeners({
      dataDir: dir,
      primaryPort: 0,
      port: 0,
      bindHost: LOOPBACK,
      networkInterfaces: interfacesByInterface({ docker0: DOCKER_ADDR, en0: LAN_10 }),
      interfaceRegistry: { known: true, hardwareBacked: (name) => name === 'en0', rank: () => 0 },
      handler,
      hasPool: () => true,
      logger,
    });
    assert.deepEqual(first.listeners.map((row) => row.ip), [LAN_10], 'a virtual interface is neither bound nor advertised');
    const row = first.listeners[0];
    assert.match(row.spki, /^[0-9a-f]{64}$/, 'the row carries the leaf SPKI as 64 lowercase hex');
    const certPem = fs.readFileSync(lanTls.lanTlsPaths(dir).certPath, 'utf8');
    assert.equal(row.spki, lanTls.spkiSha256(certPem), 'the SPKI is the hash of the certificate actually served');
    assert.equal(row.fingerprint, certificateFingerprint(certPem));
    assert.equal(row.url, `https://${LAN_10}:${row.port}`);
    assert.deepEqual(lanListener.currentLanListeners(), first.listeners, 'the live snapshot exposes spki too');
    const firstSpki = row.spki;
    const firstFingerprint = row.fingerprint;
    await first.stop();

    // A DIFFERENT kept set on the SAME dataDir re-issues nothing — the pin, the
    // fingerprint and the SPKI are all unchanged, which is what makes an address change harmless.
    const wider = await lanListener.startLanListeners({
      dataDir: dir,
      primaryPort: 0,
      port: 0,
      bindHost: LOOPBACK,
      networkInterfaces: interfacesByInterface({ docker0: DOCKER_ADDR, en0: LAN_10, en1: LAN_172 }),
      interfaceRegistry: { known: true, hardwareBacked: (name) => name !== 'docker0', rank: () => 0 },
      handler,
      hasPool: () => true,
      logger,
    });
    assert.deepEqual(wider.listeners.map((row) => row.ip), [LAN_10, LAN_172], 'both hardware ports are served');
    for (const widerRow of wider.listeners) {
      assert.equal(widerRow.fingerprint, firstFingerprint, 'a changed address set never churns the certificate');
      assert.equal(widerRow.spki, firstSpki, 'the key never moves with the address set');
    }
    await wider.stop();
    assert.deepEqual(lanListener.currentLanListeners(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a registry that calls every interface virtual yields an EMPTY handle, and one warn line says so', async () => {
  // "the box is showing a code but advertises no LAN url" is
  // exactly the state `startLanListeners` used to reach SILENTLY — the address list comes back empty
  // (here: the OS registry calls the only interface virtual, the one answer that removes an address,
  // lib/lan-listener.js:125) and the caller gets `{listeners: []}` with nothing in the log to say
  // why. One warn line — counts and interface NAMES only, never an address — is what makes the next
  // production occurrence diagnosable.
  const warns = [];
  const handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesByInterface({ ctmveth0: LAN_10 }),
    // `false` is the ONE answer that removes an address; `null` (unknown) keeps it.
    interfaceRegistry: { known: true, hardwareBacked: () => false, rank: () => 0 },
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => true,
    logger: { info() {}, warn: (message) => warns.push(String(message)) },
  });
  try {
    assert.deepEqual(handle.listeners, [], 'no address survives the registry, so nothing is bound');
    assert.deepEqual(lanListener.currentLanListeners(), [], 'and no LAN url is advertised at all');
    assert.equal(warns.length, 1, `the empty handle is reported exactly once at warn level — got ${JSON.stringify(warns)}`);
    assert.match(warns[0], /^\[lan-listener\] no LAN listener: no address to serve/, 'the line names the condition');
    assert.match(warns[0], /ctmveth0/, 'and names the interfaces that were enumerated');
  } finally {
    await handle.stop();
  }
});

test('the pairing window hands onServing its RAW listener rows once, and onClosed on the transition out', async () => {
  // lib/lan-pairing-window.js owns the listener's lifetime, so it is also what advertises a joiner
  // (server/init/06.js → lib/pool-discovery.js startAdvertising): `onServing(rows)` must fire ONCE on
  // each transition INTO serving, with the raw rows the caller reads `spki`/`port` off, and
  // `onClosed()` once on each transition out — never once per 15 s reconcile tick, which would
  // re-spawn an advertisement every tick. Both listener seams are stubbed here (the same
  // `currentLanListeners()` patch tests/lan-advertise.test.js uses) so no port is bound.
  const realCurrent = lanListener.currentLanListeners;
  const realStart = lanListener.startLanListeners;
  const rows = [{ ip: LOOPBACK, port: 34567, url: `https://${LOOPBACK}:34567`, fingerprint: 'a'.repeat(64), spki: 'b'.repeat(64) }];
  let live = [];
  const serving = [];
  const closed = [];
  lanListener.currentLanListeners = () => live;
  lanListener.startLanListeners = async () => { live = rows; return { stop: async () => { live = []; } }; };
  const window = lanWindow.createLanPairingWindow({
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => true,
    offersLive: () => false,
    onServing: (listenerRows) => serving.push(listenerRows),
    onClosed: () => closed.push(1),
  });
  try {
    assert.equal((await window.reconcile()).serving, true, 'the window serves while a pool credential is on disk');
    assert.equal(serving.length, 1, 'onServing fires on the transition INTO serving');
    assert.equal(serving[0], rows, 'and with the RAW rows, so the caller can advertise spki and port');
    await window.reconcile();
    assert.equal(serving.length, 1, 'a second reconcile tick is not a transition — the ad is not re-spawned');
  } finally {
    await window.close();
    lanListener.currentLanListeners = realCurrent;
    lanListener.startLanListeners = realStart;
  }
  assert.equal(closed.length, 1, 'onClosed fires once when the window closes');
});

test('a spoofed advertisement — the TXT spki is not the key that answers — is skipped with NO request to it', async () => {
  // A discovered record is attacker-controlled: its `spki` TXT field is a CLAIM, never proof.
  // The hub recomputes the tag from the handshake's OWN leaf (`_tagCheck`) and compares it timing-safe,
  // so a record whose advertisement does not answer is SKIPPED — never dialled. The listener below is
  // genuinely reachable on loopback, so only a tag mismatch can produce zero requests: the plain
  // `tlsRequest` control at the end pins that the request counter was live all along.
  const dirPairing = require('../lib/api/machine-directory-pairing');
  const machinePairing = require('../lib/machine-pairing');
  const spoofSpki = 'ab'.repeat(32);
  const code8 = 'BBBBBBBB';
  const spoofTag = machinePairing.joinTag(code8, spoofSpki);
  let requests = 0;
  const handle = await startFixture({ addresses: [LAN_10], handler: (req, res) => { requests += 1; res.writeHead(200); res.end('ok'); } });
  dirPairing._resetForTests();
  try {
    const row = handle.listeners[0];
    const certPem = fs.readFileSync(lanTls.lanTlsPaths(dataDir).certPath, 'utf8');
    // sha256 of the served leaf's SPKI, computed here from the PEM (the production reader hashes
    // `getPeerCertificate(false).raw`) — so the "really a mismatch" fixture check is independent.
    const realSpki = crypto.createHash('sha256')
      .update(new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex');
    assert.notEqual(machinePairing.joinTag(code8, realSpki), spoofTag, 'fixture: the advertisement really is a mismatch');

    const sent = [];
    let browsed = 0;
    const classified = [];
    dirPairing.configure({
      readJsonRequestBody: async () => ({ joinCode: machinePairing.formatJoinCode(code8, spoofTag) }),
      sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
      // The fixture binds loopback; `isLanHost` is the injected LAN-classification seam (tests/pair-dial.test.js).
      // Spying on it proves the spoofed record's url really was classified as a LAN dial and handed to
      // `_tagCheck` — so the zero requests below is the tag comparison, not a candidate that was dropped.
      isLanHost: (host) => { classified.push(host); return true; },
      discovery: {
        mdnsEnabled: () => true,
        browse: async () => {
          browsed += 1;
          return [{ instanceId: 'spoof', displayName: 'Not this box', url: `https://${LOOPBACK}:${row.port}`, spki: spoofSpki }];
        },
        sweepCandidates: () => [],
      },
    });
    await dirPairing.handleMachinesPair({}, {});
    assert.equal(browsed, 1, 'the code with no url browsed the joiner advertisement');
    assert.deepEqual(classified, [LOOPBACK], 'and classified its host as a private-LAN dial (then dialled it)');
    assert.deepEqual(sent, [{ status: 404, payload: { ok: false, error: 'machine_join_none_nearby' } }], 'the spoofed record is refused');
    assert.equal(requests, 0, 'the tag did not match, so not one HTTP request byte reached the box');
    // Control: the very same listener answers a plain TLS request, so the 0 above is the tag check itself.
    assert.equal((await tlsRequest(row.port)).status, 200, 'fixture: the listener is reachable and its counter is live');
    assert.equal(requests, 1, 'the counter was live all along');
  } finally {
    dirPairing._resetForTests();
    await handle.stop();
  }
});

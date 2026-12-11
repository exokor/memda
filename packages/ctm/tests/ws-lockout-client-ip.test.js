'use strict';

// @test-inputs: ../server/init/08.js ../lib/transport-security.js ../lib/auth-rate-limit.js

// The WebSocket handshake's per-IP lockout keys on the ONE client-IP resolver
// (`S.requestClientIp`, lib/transport-security.js), never on a raw socket field.
//
//   The defect this pins: `server/init/08.js`'s four rate-limiter call sites read
//   `reqSnapshot.socket.remoteAddress`. On a RELAYED handshake the socket the request arrives on is the
//   plugin ingress's own socket (its `remoteAddress` is the terminator's, not the client's), so a
//   relayed attacker was locked — or, worse, NOT locked — under the wrong key.
//
//   The four sites now resolve the key through `S.requestClientIp(reqSnapshot)`, the SAME
//   resolver the HTTP path uses (`server/parts/11-authorize-ws.js:338` `_remoteIpFromReq`). A request
//   whose socket carries the plugin-ingress mark resolves to the terminator-reported `x-forwarded-for`
//   hop; an ordinary LAN request with no ingress policy resolves to its socket address, exactly as
//   before.
//
// Two halves, deliberately both here:
//   * BEHAVIOUR — the resolver + the real rate limiter: two relayed handshakes with different
//     forwarded IPs lock two buckets, and an unkeyed key locks nothing (the unkeyed shape).
//   * WIRING — a source census of server/init/08.js: no `socket.remoteAddress` read remains and every
//     lockout call site passes `S.requestClientIp(...)`. The WS handshake is installed on the boot
//     state (there is no importable handler), so the census is the only honest way to pin the call
//     sites themselves.
//
// Tier: unit. No sockets, no clocks, no boot — the requests are literals and the census is a source scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { requestClientIp } = require('../lib/transport-security');
const { AuthRateLimiter, shouldRecordIpAuthFailure } = require('../lib/auth-rate-limit');

// The mark an ingress terminator's socket carries (lib/plugin-ingress.js writes it).
const INGRESS_PLUGIN = Symbol.for('ctm.ingress.plugin');
const FORWARDED_CLIENT = '198.51.100.7';
const FORWARDED_OTHER = '198.51.100.8';
const LAN_CLIENT = '192.0.2.9';
const TERMINATOR = '192.0.2.5';

/** A RELAYED handshake: the terminator's socket carries the plugin-ingress mark and the client in XFF. */
function relayedReq(forwardedFor) {
  return {
    socket: { remoteAddress: TERMINATOR, [INGRESS_PLUGIN]: { pluginId: 'relay-fixture', listenerId: 'ingress-1' } },
    headers: { 'x-forwarded-for': forwardedFor },
  };
}

/** A LAN handshake: an ordinary, unmarked socket that happens to carry a forwarded header. */
function lanReq(remoteAddress = LAN_CLIENT) {
  return { socket: { remoteAddress }, headers: { 'x-forwarded-for': FORWARDED_CLIENT } };
}

/** The auth a failed WS handshake carries: not loopback, not authenticated, a lockout-counting source. */
const FAILED_AUTH = { isLoopback: false, authenticated: false, source: 'invalid-token' };
const FAILED_DECISION = { ok: false, code: 'invalid_token' };

test('a relayed handshake resolves to its x-forwarded-for hop, never the terminator socket', () => {
  assert.equal(requestClientIp(relayedReq(FORWARDED_CLIENT)), FORWARDED_CLIENT,
    'the ingress policy makes XFF first-hop the client (lib/transport-security.js `forwardedClientIp`)');
  assert.equal(requestClientIp(relayedReq(`${FORWARDED_CLIENT}, ${TERMINATOR}`)), FORWARDED_CLIENT,
    'only the FIRST hop is the client — the terminator appends its own address');
  assert.equal(requestClientIp(relayedReq(FORWARDED_OTHER)), FORWARDED_OTHER,
    'a different relayed client is a different key');
});

test('two relayed handshakes lock two buckets, not one — and an unkeyed value locks none', () => {
  const limiter = new AuthRateLimiter({ failedAuth: { maxFailures: 20, windowMs: 60 * 60 * 1000, cooldownMs: 60 * 60 * 1000 } });
  assert.equal(shouldRecordIpAuthFailure(FAILED_AUTH, FAILED_DECISION), true, 'an unauthenticated invalid token counts');

  // The abuse shape: 50 relayed auth failures from two distinct forwarded IPs.
  for (let i = 0; i < 50; i += 1) {
    const forwarded = i % 2 === 0 ? FORWARDED_CLIENT : FORWARDED_OTHER;
    limiter.recordAuthFailure(requestClientIp(relayedReq(forwarded)));
  }

  assert.equal(limiter.isIpLocked(FORWARDED_CLIENT).ok, false, 'the first relayed client is locked');
  assert.equal(limiter.isIpLocked(FORWARDED_OTHER).ok, false, 'the second relayed client is locked on ITS own bucket');
  assert.equal(limiter.isIpLocked('198.51.100.9').ok, true, 'a third client is untouched — the buckets did not merge');

  // The unkeyed shape: the raw socket field of a relayed request is the terminator's own address, and an
  // unkeyed value (`''`, what an empty/absent field produces) locks NOTHING at all.
  assert.equal(limiter.isIpLocked(TERMINATOR).ok, true, 'the terminator itself is not the client and collects no lockout');
  for (let i = 0; i < 50; i += 1) limiter.recordAuthFailure('');
  assert.equal(limiter.isIpLocked('').ok, true, 'an unkeyed lockout is no lockout');
});

test('a LAN handshake keys on its socket address (the forwarded header is not trusted)', () => {
  assert.equal(requestClientIp(lanReq()), LAN_CLIENT,
    'no ingress policy ⇒ the direct socket peer wins; the forwarded header it carries is ignored');
  assert.equal(requestClientIp(lanReq('192.0.2.77')), '192.0.2.77', 'a different LAN peer is a different key');

  const limiter = new AuthRateLimiter({ failedAuth: { maxFailures: 20, windowMs: 60 * 60 * 1000, cooldownMs: 60 * 60 * 1000 } });
  for (let i = 0; i < 25; i += 1) limiter.recordAuthFailure(requestClientIp(lanReq()));
  assert.equal(limiter.isIpLocked(LAN_CLIENT).ok, false, 'the LAN peer is locked under its own address');
  assert.equal(limiter.isIpLocked(FORWARDED_CLIENT).ok, true, 'the spoofable forwarded header locked nothing');
});

test('wiring: every WS lockout site in server/init/08.js resolves through S.requestClientIp', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '08.js'), 'utf8');
  const callSites = source.match(/S\.authRateLimiter\.(?:isIpLocked|recordAuthSuccess|recordAuthFailure)\([^)]*\)/g) || [];
  assert.equal(callSites.length, 4, `the four call sites, saw ${callSites.length}`);
  for (const site of callSites) {
    assert.match(site, /S\.requestClientIp\(reqSnapshot\)/,
      `every lockout key comes from the ONE resolver, got ${site}`);
  }
  assert.equal(/reqSnapshot\.socket\.remoteAddress/.test(source), false,
    'no raw socket read survives in the handshake path');
  assert.match(source, /socket: \{ remoteAddress: authorizeWs\._remoteIpFromReq\(req\) \}/,
    'the snapshot itself is still built from the real request (server/parts/11-authorize-ws.js:338)');
});

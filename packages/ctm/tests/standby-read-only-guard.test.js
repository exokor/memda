'use strict';

// @test-inputs: ../lib/auth-rules.js ../lib/auth-rules/standby-guard.js ../lib/auth-rules/parts/01-rule.js ../lib/auth-rules/init/02.js ../lib/phone-origin-follow.js ../lib/transport-security.js

// The STANDBY read-only guard. While the relay edge serves the phone name from the pool
// standby, the phone may DRIVE this box's own sessions but must not WRITE anything the coordinator
// owns. One guard, one place: `lib/auth-rules/standby-guard.js`, consulted from
// `lib/auth-rules/parts/01-rule.js#authorize` beside the `loopbackOnly` gate.
//
// A request is "served as standby" when ALL FOUR hold: the flag is ON; self is not
// `coordinatorIds[0]`; the follow state is `standby_held`/`standby_serving`; and the request's trusted
// host equals the follow `hostname`. This file pins every acceptance case.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rules = require('../lib/auth-rules');
const guard = require('../lib/auth-rules/standby-guard');
const follow = require('../lib/phone-origin-follow');
const population = require('../lib/population-configuration');
const pluginHost = require('@memda/shared/plugin-host');
const { INGRESS_PLUGIN } = require('../lib/plugin-ingress');

const FLAG = 'CTM_RELAY_STANDBY_TAKEOVER';
const HOST = 'box-b.relay.example.test';   // the phone name the relay edge serves
const OWN_HOST = 'box-a.relay.example.test'; // the box's own relay name
const COORD = 'hub-1';
const STANDBY = 'hub-2';

// EVERY rule marked `standbyRefused: true` in lib/auth-rules/init/02.js.
const MARKED = [
  ['POST', '/api/auth/device-claims'],              // (a) a new phone pairing/claim
  ['POST', '/api/machines'],                        // (b) machine directory write
  ['POST', '/api/machines/box-9/remove'],           // (b) directory write (regex row)
  ['POST', '/api/machines/box-9/lan-repin'],        // (b) directory write (regex row)
  ['POST', '/api/machines/pair'],                   // (b) a new pairing joins this pool
  ['POST', '/api/machines/ssh-add'],                // (b) directory write
  ['POST', '/api/machine-pairing/offers'],          // (b) minting a pairing offer
  ['POST', '/api/machine-self'],                    // (b) this box's own directory write
  ['POST', '/api/phone-auth/import'],               // (c) the phone-auth replica write over HTTP
  ['POST', '/api/pool/roster'],                     // (b) roster write
  ['POST', '/api/pool/rotate'],                     // (b) pool secret rotation
  ['POST', '/api/pool/rotate-start'],               // (b) owner rotation
  ['POST', '/api/pool/leave'],                      // (b) roster write
  ['POST', '/api/pool/create'],                     // (b) pool lifecycle write
  ['POST', '/api/pool/adopt-legacy'],               // (b) pool adoption
  ['POST', '/api/pool/reset-local'],                // (b) pool lifecycle write
  ['POST', '/api/pool/adopt-invite'],               // (b) pool adoption
];

/** A request that reached the box at `host` (no ingress listener ⇒ the raw Host header). */
const reqAt = (host) => ({ headers: { host }, socket: {} });
/** A plain loopback caller dialling the box's own port — never the phone name. */
const loopbackRequest = () => ({ headers: { host: '127.0.0.1:3456' }, socket: { remoteAddress: '127.0.0.1' } });
/** An admin/device principal on the relay edge (non-loopback). */
const auth = (scopes = ['admin']) => ({ authenticated: true, isLoopback: false, scopes: new Set(scopes) });

/** Install the world (self / assignment / follow / flag) for the duration of `fn`, then restore it. */
function withWorld(fn, opts = {}) {
  const prevSelf = population.selfInstanceId;
  const prevPop = population.currentPopulationConfiguration;
  const prevFlag = process.env[FLAG];
  const prevActive = follow.activePhoneOriginStatus();
  population.selfInstanceId = () => opts.self || STANDBY;
  population.currentPopulationConfiguration = () => ({
    assignment: { revision: 2, coordinatorIds: opts.coordinatorIds || [COORD, STANDBY] },
  });
  follow.setActiveFollow(opts.follow === null ? null : {
    status: () => (opts.follow || { state: 'standby_serving', slug: 'mac', hostname: HOST, servingStandby: true }),
  });
  if (opts.flag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = String(opts.flag);
  try {
    return fn();
  } finally {
    population.selfInstanceId = prevSelf;
    population.currentPopulationConfiguration = prevPop;
    follow.setActiveFollow(prevActive ? { status: () => prevActive } : null);
    if (prevFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = prevFlag;
  }
}

function authorizeAt(method, pathname, options) {
  const rule = rules.getHttpAuthRule(method, pathname);
  return rules.authorize(auth(options && options.scopes), rule, options);
}

/* ------------------------------------------------------------------------------------------------
 * Each marked rule is refused on the standby, with the coordinator named
 * ---------------------------------------------------------------------------------------------- */

test('every marked rule answers 409 standby_serving_read_only on the standby', () => {
  withWorld(() => {
    for (const [method, pathname] of MARKED) {
      // A plain admin principal: without the guard the non-loopbackOnly rows would be `{ok:true}`.
      const decision = authorizeAt(method, pathname, { req: reqAt(HOST) });
      assert.deepEqual(decision, { ok: false, status: 409, code: 'standby_serving_read_only', coordinator: COORD },
        `${method} ${pathname} must be refused read-only on the standby`);
    }
  }, { flag: 1 });
});

test('the refusal fires even on the marked rows that are ALSO loopbackOnly (409 outranks 403)', () => {
  withWorld(() => {
    for (const pathname of ['/api/auth/device-claims', '/api/phone-auth/import']) {
      const decision = authorizeAt('POST', pathname, { req: reqAt(HOST) });
      assert.equal(decision.code, 'standby_serving_read_only', pathname + ': the standby refusal is the honest answer');
      assert.equal(decision.status, 409);
    }
  }, { flag: 1 });
});

/* ------------------------------------------------------------------------------------------------
 * Another host, or the flag off ⇒ today's answer, byte for byte
 * ---------------------------------------------------------------------------------------------- */

test('the box’s own host and a loopback caller get today’s answer, not the standby refusal', () => {
  withWorld(() => {
    // The box's own relay name is not the phone name ⇒ the marked rules behave exactly as before.
    assert.deepEqual(rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/machines'), { req: reqAt(OWN_HOST) }),
      { ok: true }, 'a non-loopbackOnly marked row is a normal admin write off the phone name');
    assert.deepEqual(rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/machines'), { req: loopbackRequest() }),
      { ok: true }, 'and on loopback');
    // A loopbackOnly marked row still answers loopback_only off the phone name.
    assert.deepEqual(rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/auth/device-claims'), { req: reqAt(OWN_HOST) }),
      { ok: false, status: 403, code: 'loopback_only' });
    // No request at all (a caller that forgot to pass one) is never a standby refusal.
    assert.deepEqual(rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/machines'), {}), { ok: true });
  }, { flag: 1 });
});

test('with the flag OFF no rule refuses — the marked rows are ordinary rules again', () => {
  withWorld(() => {
    for (const [method, pathname] of MARKED) {
      const decision = authorizeAt(method, pathname, { req: reqAt(HOST) });
      assert.notEqual(decision.code, 'standby_serving_read_only', `${method} ${pathname} must not refuse with the flag off`);
    }
    assert.deepEqual(rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/machines'), { req: reqAt(HOST) }), { ok: true });
  }, { flag: undefined });
});

/* ------------------------------------------------------------------------------------------------
 * The owner's recovery path and the phone's own needs are NOT marked
 * ---------------------------------------------------------------------------------------------- */

test('the coordinator switch / takeover routes are NOT refused by this guard', () => {
  withWorld(() => {
    // The switch's participant verbs stay reachable through the standby (the owner's recovery path).
    for (const [method, pathname] of [
      ['PUT', '/api/coordinator-switch/claim'],
      ['PUT', '/api/coordinator-switch/fence'],
      ['POST', '/api/coordinator-switch/rehome'],
      ['PUT', '/api/machine-responsibilities/box-9'],
      ['PUT', '/api/machine-responsibilities/box-9/move'],
    ]) {
      const decision = authorizeAt(method, pathname, { req: reqAt(HOST) });
      assert.notEqual(decision.code, 'standby_serving_read_only', `${method} ${pathname} must not be standby-refused`);
    }
    // The orchestrator rows have no rule of their own; they are never a 409 from this guard either.
    const orchestrator = authorizeAt('POST', '/api/coordinator-switch', { req: reqAt(HOST) });
    assert.notEqual(orchestrator.code, 'standby_serving_read_only');
  }, { flag: 1 });
});

test('session drives and the phone’s push subscription stay allowed on the standby', () => {
  withWorld(() => {
    const resume = rules.authorize(auth(['create']), rules.getHttpAuthRule('POST', '/api/sessions/resume'), { req: reqAt(HOST) });
    assert.deepEqual(resume, { ok: true }, 'the phone can still drive this box’s own sessions');
    const push = rules.authorize(auth(['respond']), rules.getHttpAuthRule('POST', '/api/push/subscribe'), { req: reqAt(HOST) });
    assert.deepEqual(push, { ok: true }, 'and keep its push subscription alive');
  }, { flag: 1 });
});

test('pairing approve keeps its OWN refusal (loopbackOnly) — the guard does not restate it', () => {
  withWorld(() => {
    const decision = authorizeAt('POST', '/api/auth/pairing-requests/req-1/approve', { req: reqAt(HOST) });
    assert.deepEqual(decision, { ok: false, status: 403, code: 'loopback_only' });
  }, { flag: 1 });
});

/* ------------------------------------------------------------------------------------------------
 * the guard's own predicate: the four conditions, one at a time
 * ---------------------------------------------------------------------------------------------- */

test('the guard is inert unless ALL FOUR conditions hold', () => {
  const served = (opts, req = reqAt(HOST)) => {
    // Install the world, then ask the guard through authorize()'s own seam (a really-marked rule).
    const rule = rules.getHttpAuthRule('POST', '/api/machines');
    return withWorld(() => rules.authorize(auth(), rule, { req }), opts);
  };

  // The happy path.
  assert.equal(served({ flag: 1 }).code, 'standby_serving_read_only');

  // 1. flag off
  assert.equal(served({ flag: undefined }).ok, true);
  // 2. self IS the coordinator
  assert.equal(served({ flag: 1, self: COORD }).ok, true);
  // 3. state not a serving state
  for (const state of ['standby_off', 'standby_waiting', 'held', 'claimed', 'blocked', 'not_coordinator']) {
    assert.equal(served({ flag: 1, follow: { state, slug: 'mac', hostname: HOST } }).ok, true, 'state ' + state + ' is not serving');
  }
  // 4. a different host, and no hostname at all
  assert.equal(served({ flag: 1 }, reqAt(OWN_HOST)).ok, true);
  assert.equal(served({ flag: 1 }, reqAt('127.0.0.1:3456')).ok, true);
  assert.equal(served({ flag: 1, follow: { state: 'standby_serving', slug: 'mac', hostname: null } }).ok, true);

  // standby_held serves too (pre-hold while the edge is settling).
  assert.equal(served({ flag: 1, follow: { state: 'standby_held', slug: 'mac', hostname: HOST } }).code, 'standby_serving_read_only');

  // The rule must actually be flagged; an unflagged rule is never refused.
  const unflagged = rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/sessions/resume'), { req: reqAt(HOST) });
  assert.equal(unflagged.code, undefined);
});

test('the guard reads the request’s TRUSTED host, not the raw header', () => {
  withWorld(() => {
    // A reverse proxy's forwarded host is trusted for a loopback caller (transport-security).
    const proxied = { headers: { host: '127.0.0.1:3456', 'x-forwarded-host': HOST }, socket: { remoteAddress: '127.0.0.1' } };
    assert.equal(guard.requestHost(proxied), HOST);
    assert.equal(guard.requestHost(reqAt(HOST)), HOST, 'the raw Host header when there is no trusted one');
    // A non-loopback caller with a spoofed forwarded host resolves to nothing at all.
    assert.equal(guard.requestHost({ headers: { host: 'evil.example', 'x-forwarded-host': HOST }, socket: {} }), 'evil.example');
  }, { flag: 1 });
});

/* ------------------------------------------------------------------------------------------------
 * the real relay path: an ingress listener's served alias
 * ---------------------------------------------------------------------------------------------- */

const SILENT = { log() {}, warn() {}, error() {} };

/** A fixture plugin with one ingress listener serving the alias, like the relay client's edge. */
function withIngressFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standby-guard-'));
  t.after(() => {
    pluginHost.resetPluginHost();
    delete globalThis.__standbyGuardFixture;
    pluginHost.loadPlugins({ host: 'ctm', force: true, logger: SILENT });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture-standby-guard', version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: 'fixture-standby-guard', apiVersion: 1, activate(api) {
    api.ingress.registerListener({
      id: 'relay',
      socketPath: (ctx) => require('node:path').join(ctx.dataDir, 'standby-guard', 'ingress.sock'),
      trust: { host: () => globalThis.__standbyGuardFixture.host, hosts: () => globalThis.__standbyGuardFixture.hosts(),
        clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true },
      markerHeader: 'x-ctm-relay-tunnel',
    });
  } };`);
  const status = pluginHost.loadPlugins({ host: 'ctm', env: { MEMDA_PLUGINS: dir }, home: dir, repoRoot: dir, logger: SILENT, force: true });
  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['fixture-standby-guard', 'active']]);
}

test('a request that arrived on the relay ingress at the served alias is served as standby', (t) => {
  withIngressFixture(t);
  globalThis.__standbyGuardFixture = { host: OWN_HOST, hosts: () => [OWN_HOST, HOST] };
  const ingressReq = (host) => ({ headers: { host }, socket: { [INGRESS_PLUGIN]: Object.freeze({ pluginId: 'fixture-standby-guard', listenerId: 'relay' }) } });

  withWorld(() => {
    assert.equal(guard.requestHost(ingressReq(HOST)), HOST, 'the served alias is the trusted host');
    assert.deepEqual(rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/machines'), { req: ingressReq(HOST) }),
      { ok: false, status: 409, code: 'standby_serving_read_only', coordinator: COORD });
    // The box's own relay name on the same listener is NOT the phone name ⇒ no refusal.
    assert.deepEqual(rules.authorize(auth(), rules.getHttpAuthRule('POST', '/api/machines'), { req: ingressReq(OWN_HOST) }),
      { ok: true });
  }, { flag: 1 });
});

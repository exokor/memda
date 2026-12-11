'use strict';

// @test-inputs: ../lib/api/access-methods.js ../lib/api-router.js ../lib/remote-machine-proxy.js ../lib/access-methods-apply.js ../lib/access-methods.js ../lib/access-method-prefs.js ../lib/auth-rules.js

// The ROUTE
// layer over lib/access-methods-apply.js — the four POSTs the client's controller posts to, driven
// through the module's REAL handlers (a fake request stream carrying JSON, a fake response) with a
// temp-DB ledger (a real lib/access-method-prefs) and recorder write homes.
//
//   * preview    never writes a ledger row / a .env value / a machine_self patch (over HTTP)
//   * apply+rollback  via HTTP, the ledger gains two rows and the descriptor is re-read
//   * confirm    clears the deadline (the row leaves pendingReverts)
//   * ?machine=  each POST is a PROXIED_ROUTES member and forwards to the named box
//   * auth       a read-scope token is refused on every POST, an admin/peer token passes,
//                a reach grant is refused structurally (reach_not_allowed)
//   * typed errors  400 invalid_body, 404 unknown_change, 409 stale_preview/outbound_only_machine,
//                    503 adapter_unavailable — every one a JSON body with no stack trace
//
// Tier: INTEGRATION, and HERMETIC. The route handlers run for real against a cloned temp DB; the
// proxy leg is the REAL lib/remote-machine-proxy.js driven with an injected registry + fetch (no port,
// no peer dialled), exactly as tests-integration/access-methods-proxy.test.js does.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const tempDb = require('../tests/helpers/temp-db');
const db = require(path.join(__dirname, '..', 'db.js'));
const api = require('../lib/api/access-methods');
const proxy = require('../lib/remote-machine-proxy');
const { createAccessMethodPrefs } = require('../lib/access-method-prefs');
const { createAccessMethodsApply } = require('../lib/access-methods-apply');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');

const ROUTES = [
  'POST /api/access-methods/preview',
  'POST /api/access-methods/apply',
  'POST /api/access-methods/confirm',
  'POST /api/access-methods/rollback',
];

let dir = null;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-access-methods-routes-'));
  tempDb.cloneDb(dir, { dbModule: db });
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── transport doubles ────────────────────────────────────────────────────────────────────────────

/** A real readable carrying the JSON body, so the module's own `_readJson` runs (no injected reader). */
function jsonReq(body, { method = 'POST', url = '/api/access-methods/apply', headers = {} } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  const req = Readable.from(chunks);
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { localAddress: '192.168.1.20' };
  return req;
}

function fakeRes() {
  const res = {
    status: null, headers: null, body: '', headersSent: false, ended: false,
    writeHead(status, headers) { res.status = status; res.headers = headers || {}; res.headersSent = true; return res; },
    end(chunk) { if (chunk !== undefined) res.body += String(chunk); res.ended = true; },
  };
  return res;
}

/** Drive one POST handler end to end and return `{status, json}`. */
async function call(handler, body, opts) {
  const res = fakeRes();
  await handler(jsonReq(body, opts), res, new URL(`http://box${(opts && opts.url) || '/api/access-methods/apply'}`));
  return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
}

// ── the fixture box + wired route ────────────────────────────────────────────────────────────────

/**
 * A stateful box: a real ledger (temp-DB prefs), a fake descriptor builder, and recorder write homes
 * for every other method. `deps()` feeds the ROUTE's own descriptor read (the stale-preview check).
 */
function makeBox(overrides = {}) {
  const clock = { value: 1_000_000 };
  db.dbFor('access_method_prefs').exec('DELETE FROM access_method_prefs; DELETE FROM access_method_changes;');
  const prefs = createAccessMethodPrefs({ db, now: () => clock.value });

  const state = { outboundOnly: false, lan: true, mdns: true, relay: false, devTunnel: false };
  const writes = { setSelf: [], env: [], relay: [], devTunnel: [], forwards: [] };

  function rows() {
    const r = (id, on, extra = {}) => ({
      id, label: id, kind: 'switch', state: on ? 'on' : 'off', reason: null, blockedBy: null,
      changeable: true, exposes: { audience: 'lan', sentence: 'x' }, apply: 'live',
      pendingRestart: false, source: { kind: 'env', where: 'fixture' }, detail: null, lastChange: null, ...extra,
    });
    const blocked = (id) => r(id, false, { state: 'blocked', blockedBy: 'outbound_only', reason: 'outbound_only_machine', changeable: false });
    // `lan_listener`/`mdns` are driven by the store (the apply library writes them through
    // `prefs.set`), exactly as the real descriptor reads them — so an apply is visible in the next read.
    // No stored row means "no preference" (the fixture's own default), never a forced value.
    const prefOn = (id, fallback) => { const v = prefs.get(id); return v === null ? fallback : v === true; };
    const lanOn = prefOn('lan_listener', state.lan);
    const mdnsOn = prefOn('mdns', state.mdns);
    return [
      r('outbound_only', state.outboundOnly),
      r('pool_links', true, { kind: 'info', changeable: false }),
      r('tailnet_bind', false, { apply: 'restart', detail: { servedClass: 'loopback', boundClass: 'loopback' } }),
      state.outboundOnly ? blocked('lan_listener') : r('lan_listener', lanOn),
      state.outboundOnly ? blocked('mdns') : r('mdns', mdnsOn),
      state.outboundOnly ? blocked('relay') : r('relay', state.relay),
      state.outboundOnly ? blocked('dev_tunnel') : r('dev_tunnel', state.devTunnel),
    ];
  }

  const descriptor = () => ({
    schema: 1, instanceId: 'inst-1', checkedAt: clock.value, outboundOnly: state.outboundOnly,
    methods: rows(), conflicts: [], changes: prefs.listChanges(50),
  });

  const apply = createAccessMethodsApply({
    prefs,
    machineSelf: { async setSelf(patch) { writes.setSelf.push({ ...patch }); state.outboundOnly = Number(patch.outbound_only) === 1; } },
    writeEnvTransportConfig: (values, options) => { writes.env.push({ values, options }); },
    devTunnel: { async start() { writes.devTunnel.push('start'); state.devTunnel = true; return { ok: true }; }, async stop() { writes.devTunnel.push('stop'); state.devTunnel = false; return { ok: true }; } },
    relay: { async enable(enabled) { writes.relay.push(enabled); state.relay = enabled === true; return { ok: true }; } },
    forwards: { async set(label, enabled) { writes.forwards.push({ label, enabled }); return { ok: true }; } },
    buildAccessMethods: async () => descriptor(),
    now: () => clock.value,
    setTimer: () => 1,
    clearTimer: () => {},
    ...overrides,
  });

  // The ROUTE's own read: only `changes` is consulted (the stale-preview check), so the fake carries
  // the real ledger rows and nothing else. No `buildDeps` reader is needed by the apply object.
  api.configure({ buildDeps: () => ({ changes: prefs.listChanges(50) }), accessMethodsApply: apply });
  return { clock, prefs, state, writes, descriptor, apply };
}

// ── Preview never writes ───────────────────────────────────────────────────────────────────

test('preview: projects opens/closes/restartNeeded and writes NOTHING (no ledger row, no .env, no machine_self)', async () => {
  const box = makeBox();
  const { status, json } = await call(api.handleAccessMethodsPreview, { mode: 'away' }, { url: '/api/access-methods/preview' });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.ok(Array.isArray(json.after), 'the after-set rides the response');
  assert.ok(json.closes.includes('lan_listener'), `closes names lan_listener: ${JSON.stringify(json.closes)}`);
  assert.equal(typeof json.restartNeeded, 'boolean');
  assert.equal(json.callerPath, json.path, 'the client field name mirrors the `path`');
  assert.ok(Array.isArray(json.remainingAudiences));
  assert.deepEqual(box.prefs.listChanges(20), [], 'preview must not append a ledger row');
  assert.equal(box.writes.env.length, 0, 'preview must not write .env');
  assert.equal(box.writes.setSelf.length, 0, 'preview must not write machine_self');
});

// ── Apply then rollback over HTTP ──────────────────────────────────────────────────────────

test('apply then rollback over HTTP: the ledger gains two rows and the descriptor is restored', async () => {
  const box = makeBox();
  const applied = await call(api.handleAccessMethodsApply, { method: 'lan_listener', enabled: false }, { url: '/api/access-methods/apply' });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.ok, true);
  assert.equal(applied.json.changeIds.length, 1);
  assert.ok(applied.json.descriptor && Array.isArray(applied.json.descriptor.methods), 'the fresh descriptor rides the answer');
  const row = applied.json.descriptor.methods.find((m) => m.id === 'lan_listener');
  assert.equal(row.state, 'off', 'the applied method is off in the returned descriptor');
  assert.equal(box.prefs.listChanges(20).length, 1, 'apply appends exactly one ledger row');

  const rolled = await call(api.handleAccessMethodsRollback, { changeId: applied.json.changeIds[0] }, { url: '/api/access-methods/rollback' });
  assert.equal(rolled.status, 200);
  assert.equal(rolled.json.ok, true);
  assert.equal(rolled.json.changeIds.length, 1);
  const restored = rolled.json.descriptor.methods.find((m) => m.id === 'lan_listener');
  assert.equal(restored.state, 'on', 'rollback restored the prior state');
  assert.equal(box.prefs.listChanges(20).length, 2, 'rollback appends its own ledger row');
});

test('a rollback row names the change it undoes (the ledger link, on a recorder-backed home)', async () => {
  // `dev_tunnel` is written through an adapter (not the store), so its rollback row is the one
  // lib/access-methods-apply.js records itself — the row that carries `reverts`. (The store's own
  // `set()` carries the same link now; tests-integration/access-methods-apply.test.js asserts it on
  // `lan_listener`.)
  const box = makeBox();
  const applied = await call(api.handleAccessMethodsApply, { method: 'dev_tunnel', enabled: true }, { url: '/api/access-methods/apply' });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.descriptor.methods.find((m) => m.id === 'dev_tunnel').state, 'on');

  const rolled = await call(api.handleAccessMethodsRollback, { changeId: applied.json.changeIds[0] }, { url: '/api/access-methods/rollback' });
  assert.equal(rolled.status, 200);
  assert.equal(rolled.json.descriptor.methods.find((m) => m.id === 'dev_tunnel').state, 'off', 'rollback restored the prior state');
  assert.deepEqual(box.writes.devTunnel, ['start', 'stop'], 'the adapter ran forward then back');
  const rows = box.prefs.listChanges(20);
  assert.equal(rows.length, 2, 'apply and rollback each append one row');
  assert.equal(rows[0].reverts, applied.json.changeIds[0], 'the rollback row names the change it undoes');
});

test('a write home that reports {ok:false} is a typed 502 with its error_code, and writes nothing', async () => {
  const box = makeBox({
    devTunnel: {
      async start() { return { ok: false, error_code: 'devtunnel_cli_missing' }; },
      async stop() { return { ok: true }; },
    },
  });
  const applied = await call(api.handleAccessMethodsApply, { method: 'dev_tunnel', enabled: true }, { url: '/api/access-methods/apply' });
  assert.equal(applied.status, 502, 'the refusal maps through lib/api/access-methods.js to a 502');
  assert.equal(applied.json.ok, false);
  assert.equal(applied.json.code, 'devtunnel_cli_missing');
  assert.equal(applied.json.error, 'devtunnel_cli_missing');
  assert.ok(!JSON.stringify(applied.json).includes('at '), 'no stack trace in the body');
  assert.equal(box.prefs.listChanges(20).length, 0, 'the failed write recorded nothing');
  assert.equal(box.descriptor().methods.find((m) => m.id === 'dev_tunnel').state, 'off', 'the descriptor is unmoved');
});

// ── the body forms ─────────────────────────────────────────────────────────

test('the body forms the library documents all arrive intact: a single change, a bare array, {changes:[…]}', async () => {
  const box = makeBox();
  // (1) the bare-array form — a top-level JSON array must NOT be flattened to `{}` by the route.
  const arr = await call(api.handleAccessMethodsApply, [{ method: 'relay', enabled: true }, { method: 'dev_tunnel', enabled: true }], { url: '/api/access-methods/apply' });
  assert.equal(arr.status, 200);
  assert.equal(arr.json.changeIds.length, 2, 'both array members were applied');
  assert.deepEqual(box.writes.relay, [true]);
  assert.deepEqual(box.writes.devTunnel, ['start']);
  // (2) the {changes:[…]} form the controller posts.
  const wrapped = await call(api.handleAccessMethodsApply, { changes: [{ method: 'relay', enabled: false }] }, { url: '/api/access-methods/apply' });
  assert.equal(wrapped.status, 200);
  assert.equal(wrapped.json.changeIds.length, 1);
  assert.deepEqual(box.writes.relay, [true, false]);
  // (3) the {mode} sugar is the library's, not the route's — `{mode:'away'}` closes the LAN methods.
  const mode = await call(api.handleAccessMethodsPreview, { mode: 'away' }, { url: '/api/access-methods/preview' });
  assert.equal(mode.status, 200);
  assert.ok(mode.json.closes.includes('lan_listener'), `mode sugar closed LAN methods: ${JSON.stringify(mode.json.closes)}`);
  assert.equal(box.prefs.listChanges(20).length, 3, 'only the three applies appended rows');
});

// ── Confirm clears the deadline ────────────────────────────────────────────────────────────

test('confirm: a cut-off change leaves pendingReverts, and a second confirm is a 404', async () => {
  const box = makeBox();
  // A LAN-req change that closes the caller's own path (lan_listener) arms the deadline.
  const applied = await call(api.handleAccessMethodsApply, { method: 'lan_listener', enabled: false }, { url: '/api/access-methods/apply' });
  assert.equal(applied.status, 200);
  assert.equal(typeof applied.json.revertDeadline, 'number', 'a cut-off change carries a revert deadline');
  const changeId = applied.json.changeIds[0];
  assert.equal(box.prefs.pendingReverts().length, 1, 'the change is pending a revert');

  const confirmed = await call(api.handleAccessMethodsConfirm, { changeId }, { url: '/api/access-methods/confirm' });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.json, { ok: true, changeId });
  assert.equal(box.prefs.pendingReverts().length, 0, 'confirm clears the deadline');

  const again = await call(api.handleAccessMethodsConfirm, { changeId }, { url: '/api/access-methods/confirm' });
  assert.equal(again.status, 404);
  assert.equal(again.json.code, 'unknown_change');
});

// ── typed errors, no stack traces ────────────────────────────────────────────────────────────────

test('typed errors: 400 invalid_body, 404 unknown_change, 409 outbound_only_machine, 503 unwired', async () => {
  makeBox();
  const bad = await call(api.handleAccessMethodsApply, undefined, { url: '/api/access-methods/apply' });
  // An empty body resolves `{}` (changeList -> [{}] -> invalid_change -> 409), never a throw.
  assert.equal(bad.status, 409);
  assert.equal(bad.json.code, 'invalid_change');
  assert.ok(!JSON.stringify(bad.json).includes('at '), 'no stack trace in the body');

  const unknown = await call(api.handleAccessMethodsRollback, { changeId: 'nope' }, { url: '/api/access-methods/rollback' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.code, 'unknown_change');

  // A blocked method is 409 outbound_only_machine (the box's descriptor marks it blocked).
  const boxBlocked = makeBox();
  boxBlocked.state.outboundOnly = true;
  const blocked = await call(api.handleAccessMethodsApply, { method: 'lan_listener', enabled: true }, { url: '/api/access-methods/apply' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'outbound_only_machine');

  // confirm/rollback with no changeId is 400 invalid_body.
  const noId = await call(api.handleAccessMethodsConfirm, {}, { url: '/api/access-methods/confirm' });
  assert.equal(noId.status, 400);
  assert.equal(noId.json.code, 'invalid_body');

  // An unwired apply object answers 503 adapter_unavailable on every POST.
  api.configure({ buildDeps: () => ({}) });
  for (const [handler, url] of [
    [api.handleAccessMethodsPreview, '/api/access-methods/preview'],
    [api.handleAccessMethodsApply, '/api/access-methods/apply'],
    [api.handleAccessMethodsConfirm, '/api/access-methods/confirm'],
    [api.handleAccessMethodsRollback, '/api/access-methods/rollback'],
  ]) {
    const r = await call(handler, { method: 'lan_listener', enabled: false }, { url });
    assert.equal(r.status, 503, url);
    assert.equal(r.json.code, 'adapter_unavailable', url);
  }
});

// ── stale_preview ────────────────────────────────────────────────────────────────────────────────

test('stale_preview: apply refuses when a method changed after the previewed revision', async () => {
  const box = makeBox();
  // A change lands at clock 1_000_000; previewing at an EARLIER revision must be refused.
  await call(api.handleAccessMethodsApply, { method: 'mdns', enabled: false }, { url: '/api/access-methods/apply' });
  const stale = await call(api.handleAccessMethodsApply, { method: 'lan_listener', enabled: false, previewRevision: 1 }, { url: '/api/access-methods/apply' });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'stale_preview');
  assert.equal(box.prefs.listChanges(20).length, 1, 'the stale apply wrote nothing');

  // With a revision at/after the newest change, the same call is admitted.
  const fresh = await call(api.handleAccessMethodsApply, { method: 'lan_listener', enabled: false, previewRevision: 2_000_000 }, { url: '/api/access-methods/apply' });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.ok, true);
});

// ── ?machine= proxies ──────────────────────────────────────────────────────────────────

test('every POST is in PROXIED_ROUTES, and machineRouted forwards to the named box', async () => {
  for (const route of ROUTES) {
    assert.ok(proxy.PROXIED_ROUTES.includes(route), `${route} must be in PROXIED_ROUTES`);
    const [method, pathname] = route.split(' ');
    const req = { method, url: `${pathname}?machine=box-1`, headers: {} };
    assert.equal(proxy.isMachineRouted(req, new URL(`http://hub${req.url}`)), true, route);
    const local = { method, url: pathname, headers: {} };
    assert.equal(proxy.isMachineRouted(local, new URL(`http://hub${pathname}`)), false, route);
  }
});

test('a POST body is forwarded verbatim to the peer and the peer answer is returned', async () => {
  const boxRow = { instanceId: 'box-1', displayName: 'Studio Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable' };
  let dialled = null;
  let sentBody = null;
  const fetchImpl = async (url, init) => {
    dialled = String(url);
    sentBody = init && init.body ? String(init.body) : null;
    return { status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ ok: true, changeIds: ['c1'] }) };
  };
  const req = jsonReq({ method: 'lan_listener', enabled: false }, { url: '/api/access-methods/apply?machine=box-1' });
  const res = fakeRes();
  const handled = await proxy.maybeProxyMachineRequest(req, res, new URL('http://hub/api/access-methods/apply?machine=box-1'), {
    route: 'POST /api/access-methods/apply',
    deps: {
      env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: 'hub' },
      localInstanceId: 'hub-instance-1',
      registry: { listMachines: () => ({ machines: [boxRow], hubNetworkSuspect: false }) },
      buildPeerControlHeaders: () => ({ Authorization: 'Bearer peer-token' }),
      fetchImpl,
    },
  });
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, changeIds: ['c1'] });
  assert.ok(dialled.includes('127.0.0.1:9'), `dialled the box row url: ${dialled}`);
  assert.ok(!dialled.includes('machine='), 'the routing field is stripped before the dial');
  assert.ok(sentBody && sentBody.includes('lan_listener'), 'the JSON body reached the peer');
});

// ── auth: read refused, admin/peer pass, reach refused structurally ──────────────────────────────

const readRemote = { authenticated: true, isLoopback: false, scopes: new Set(['read']) };
const adminRemote = { authenticated: true, isLoopback: false, scopes: new Set(['admin']) };
const peer = { authenticated: true, isLoopback: false, scopes: new Set(['peer-control', 'sync']) };
const reachGrant = { authenticated: true, isLoopback: false, source: 'reach-grant', scopes: new Set(['reach:read']) };

test('auth: a read-scope token is refused on every POST; admin and the peer bearer pass', () => {
  for (const route of ROUTES) {
    const [method, pathname] = route.split(' ');
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${route} has a rule row`);
    assert.equal(rule.scope, 'admin', `${route} scope`);
    assert.equal(rule.mutation, true, `${route} mutation`);
    assert.equal(rule.peerControl, true, `${route} peerControl`);
    // The raw rule carries no `reach` key at all (publicRule normalizes the absent tag to null), so the
    // row is a structural refusal for a shared reach link — asserted by the reach_not_allowed below.
    assert.equal(rule.reach, undefined, `${route} carries NO reach tag (a REACH_NEVER row)`);
    assert.equal(authorize(readRemote, rule).code, 'insufficient_scope', `${route}: read refused`);
    assert.equal(authorize(adminRemote, rule).ok, true, `${route}: admin passes`);
    assert.equal(authorize(peer, rule).ok, true, `${route}: peer bearer passes`);
    // A shared reach link is refused STRUCTURALLY — no tag can be inherited.
    assert.equal(authorize(reachGrant, rule).code, 'reach_not_allowed', `${route}: reach grant refused`);
  }
  // ...and the GET keeps its read class, so the pair does not collapse into one weak row.
  const getRule = getHttpAuthRule('GET', '/api/access-methods');
  assert.equal(getRule.scope, 'read');
  assert.equal(getRule.mutation, false);
  assert.equal(getRule.reach, 'read');
});

test('register(): the module registers the five rows with the exact PROXIED_ROUTES spelling', () => {
  api.register();
  const routes = require('../lib/api-router').listRegisteredRoutes().filter((r) => r.group === 'access-methods');
  assert.deepEqual(routes.map((r) => `${r.method} ${r.spec}`), [
    'GET /api/access-methods',
    ...ROUTES,
  ]);
});

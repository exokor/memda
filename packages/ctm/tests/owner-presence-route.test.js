'use strict';

// `GET /api/owner-presence` — the read route's body shape, its empty state, its
// coverage partition, its kill switch, and the auth class the row in lib/auth-rules/init/02.js
// declares (the owner door OR a machine principal).
//
// Everything here is hermetic: a fake clock, a synthetic auth context and an injected registry
// reader. No socket, no port, no DB, no wall clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = require('../lib/api/owner-presence');
const runtime = require('../lib/owner-presence-runtime');
const model = require('../lib/owner-presence');
const ownerRoute = require('../lib/owner-route');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');

// DOORS (the fixture shape tests/owner-presence-runtime.test.js uses): one auth object per door.
const OWNER_LOOPBACK = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback',
  scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: true,
});
const MACHINE_PRINCIPAL = Object.freeze({
  authenticated: true, isLoopback: false, source: 'sync-peer-token',
  scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
});
const UNKNOWN_REMOTE = Object.freeze({
  authenticated: false, isLoopback: false, source: 'anonymous', scopes: new Set(), stepUpFresh: false,
});

const T0 = 1_700_000_000_000; // a fixed, fake epoch
const LOCAL_ID = 'laptop-a';
const REMOTE_ID = 'desk-b';

let clock = T0;
function advance(ms) { clock += ms; }

/** The runtime, on a fake clock, with a two-row registry (one local member, one never heard from). */
function configureRoute(overrides = {}) {
  runtime._resetForTest();
  runtime.configure({
    now: () => clock,
    bootId: 'boot-test-route',
    selfIdentity: () => ({ instanceId: LOCAL_ID, displayName: 'laptop-a' }),
  });
  route._resetForTest();
  // The advisory observability sources, FAKED by default so this hermetic unit
  // test never loads the presence link, the mobile dispatcher or the db graph. The two routing
  // helpers are the REAL pure ones — they hold no timer, no I/O and no `require`.
  route.configure({
    registryRows: () => [{ instanceId: LOCAL_ID, displayName: 'laptop-a' }, { instanceId: REMOTE_ID, displayName: 'desk-b' }],
    statsModel: () => ({ framesIn: 3, framesOut: 2, forwarded: 1, droppedOlder: 0, droppedLoop: 0, droppedHops: 0, malformed: 0 }),
    statsLink: () => ({ localFrames: 2, forwardedFrames: 1, socketSends: 2, linkSends: 1 }),
    statsDeferredPushes: () => ({ pending: 1, sent: 4, failed: 0, skipped: {} }),
    ownerRouteTargets: (input) => ownerRoute.ownerRouteTargets(input),
    pushDecision: (input) => ownerRoute.pushDecision(input),
    ...overrides,
  });
}

function teardown() {
  route._resetForTest();
  runtime._resetForTest();
}

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

/** Drive the real handler and decode its body. */
async function readRoute() {
  const res = responseRecorder();
  await route.handler({ method: 'GET', headers: {} }, res);
  return { res, body: JSON.parse(res.body) };
}

test('the body carries the documented shape, and the ages grow with the clock', async (t) => {
  t.after(teardown);
  clock = T0;
  configureRoute();
  const ws = { clientId: 'sock-1', auth: OWNER_LOOPBACK };
  runtime.noteSocketConnect(ws);
  runtime.noteSocketInput(ws); // the owner just typed: the local surface's input age starts at 0

  const first = (await readRoute()).body;
  assert.equal(first.ok, true);
  assert.equal(first.at, T0);
  assert.deepEqual(first.self, { instanceId: LOCAL_ID, displayName: 'laptop-a' });
  assert.deepEqual(first.observedBy, { instanceId: LOCAL_ID, displayName: 'laptop-a' }, 'observedBy is this machine');

  // The pinned keys, exactly (plus the two ADDITIVE advisory fields): nothing extra, nothing
  // missing.
  assert.deepEqual(Object.keys(first).sort(),
    ['active', 'at', 'coverage', 'machines', 'observedBy', 'ok', 'routing', 'self', 'stats', 'summary', 'surfaces']);
  assert.deepEqual(Object.keys(first.stats).sort(), ['deferredPushes', 'link', 'model']);
  assert.deepEqual(Object.keys(first.routing).sort(), ['first', 'push']);
  assert.deepEqual(Object.keys(first.active).sort(),
    ['confidence', 'heardAgeMs', 'inputAgeMs', 'machine', 'state', 'surface']);
  assert.deepEqual(Object.keys(first.active.machine).sort(), ['displayName', 'instanceId']);
  assert.deepEqual(Object.keys(first.active.surface).sort(), ['door', 'kind', 'surfaceId', 'viewMachine']);
  // A LOCAL surface is viewed on this machine, so the `viewMachine` ref is null here (the ref
  // object's own shape is pinned in the machineRef test below).
  assert.equal(first.active.surface.viewMachine, null);
  assert.deepEqual(Object.keys(first.machines[0]).sort(),
    ['confidence', 'displayName', 'heardAgeMs', 'hops', 'instanceId', 'lastOwnerInputAgeMs']);
  assert.deepEqual(Object.keys(first.coverage).sort(), ['heard', 'neverHeard', 'replaced', 'replacedDetail', 'stale', 'unregistered']);
  assert.equal(first.surfaces.length, 1);
  assert.deepEqual(first.surfaces[0], first.active, 'the winner heads surfaces[]');
  assert.equal(first.active.state, 'active');
  assert.equal(first.active.confidence, 'local');
  assert.equal(first.active.inputAgeMs, 0);
  assert.equal(first.active.heardAgeMs, 0, 'a local surface has heard the frame for 0 ms');
  assert.equal(first.active.surface.door, 'loopback');
  assert.equal(first.active.surface.kind, 'web');

  // The age is derived from the read's own clock, so it grows with it.
  advance(model.ACTIVE_MS - 1);
  const second = (await readRoute()).body;
  assert.equal(second.active.inputAgeMs, model.ACTIVE_MS - 1);
  assert.equal(second.active.state, 'active');
  advance(2);
  const third = (await readRoute()).body;
  assert.equal(third.active.inputAgeMs, model.ACTIVE_MS + 1);
  assert.equal(third.active.state, 'idle', 'past ACTIVE_MS the surface is idle, not active');
  assert.equal(third.active.heardAgeMs, 0, 'a local surface is never stale');
});

test('coverage partitions the registry rows — the local member heard, an unknown member neverHeard', async (t) => {
  t.after(teardown);
  clock = T0;
  configureRoute();
  runtime.noteSocketInput({ clientId: 'sock-1', auth: OWNER_LOOPBACK });
  const { body } = await readRoute();
  assert.deepEqual(body.coverage, { heard: [LOCAL_ID], stale: [], neverHeard: [REMOTE_ID], replaced: [], replacedDetail: [], unregistered: [] });
});

test('with no surface at all the winner is null and the summary says so', async (t) => {
  t.after(teardown);
  clock = T0;
  configureRoute();
  const { res, body } = await readRoute();
  assert.equal(res.status, 200);
  assert.equal(body.active, null);
  assert.deepEqual(body.surfaces, []);
  assert.deepEqual(body.machines.map((m) => m.instanceId), [LOCAL_ID], 'the machine itself is still reported');
  assert.match(body.summary, /No owner surface known/);
  assert.deepEqual(body.coverage, { heard: [LOCAL_ID], stale: [], neverHeard: [REMOTE_ID], replaced: [], replacedDetail: [], unregistered: [] });
});

// ---------------------------------------------------------------------------------------------
// The two ADDITIVE advisory fields — `stats` (counters only)
// and `routing` (this machine's answer, computed with the real pure lib/owner-route.js helpers).
// ---------------------------------------------------------------------------------------------

/** A synthetic presence view with ONE active surface hosted on `machineId`, at `confidence`. */
function fakeView({ machineId = REMOTE_ID, confidence = 'fresh', state = 'active', kind = 'web' } = {}) {
  const row = {
    machine: { instanceId: machineId, displayName: machineId },
    surface: { surfaceId: 'c_1', kind, door: 'owner-session', viewMachine: null },
    state,
    inputAgeMs: 5,
    confidence,
    heardAgeMs: 1000,
  };
  return {
    at: T0,
    self: { instanceId: LOCAL_ID, displayName: 'laptop-a' },
    active: row,
    surfaces: [row],
    machines: [{ instanceId: LOCAL_ID, displayName: 'laptop-a', lastOwnerInputAgeMs: null, confidence: 'local', heardAgeMs: 0, hops: 1 }],
    summary: `Owner ${state} on ${machineId}.`,
  };
}

test('with the flag on, `stats` carries the three counter sources verbatim (counters only)', async (t) => {
  t.after(teardown);
  clock = T0;
  configureRoute();
  const { res, body } = await readRoute();
  assert.equal(res.status, 200);
  assert.deepEqual(body.stats, {
    model: { framesIn: 3, framesOut: 2, forwarded: 1, droppedOlder: 0, droppedLoop: 0, droppedHops: 0, malformed: 0 },
    link: { localFrames: 2, forwardedFrames: 1, socketSends: 2, linkSends: 1 },
    deferredPushes: { pending: 1, sent: 4, failed: 0, skipped: {} },
  });
  // The block is counters — no prompt text, no title, no URL, no IP anywhere in it.
  assert.doesNotMatch(JSON.stringify(body.stats), /http|title|prompt|127\.|::1/i);
});

test('a throwing stats source degrades THAT key to null and the read still answers 200', async (t) => {
  t.after(teardown);
  clock = T0;
  configureRoute({
    statsModel: () => { throw new Error('the presence model is unreadable'); },
    statsDeferredPushes: () => { throw new Error('the dispatcher is unwired'); },
  });
  const { res, body } = await readRoute();
  assert.equal(res.status, 200, 'an advisory source fault is never a 500');
  assert.equal(body.stats.model, null, 'the faulting source is null');
  assert.equal(body.stats.deferredPushes, null);
  assert.deepEqual(body.stats.link, { localFrames: 2, forwardedFrames: 1, socketSends: 2, linkSends: 1 }, 'the healthy source is untouched');
  assert.equal(body.ok, true);
});

test('routing.first names the active surface\'s machine while presence is fresh', async (t) => {
  t.after(teardown);
  clock = T0;
  configureRoute({ view: () => fakeView({ machineId: 'desk-b', confidence: 'fresh' }) });
  const { body } = await readRoute();
  assert.equal(body.routing.first, 'desk-b', 'the active surface\'s host machine leads the order');
  assert.deepEqual(body.routing.push, { sendNow: false, deferMs: 120000, reason: 'owner-active-desktop' }, 'a normal push is deferred while a desktop is active');
});

test('with stale presence routing.first is null and the push decision is today\'s behaviour', async (t) => {
  t.after(teardown);
  clock = T0;
  configureRoute({ view: () => fakeView({ machineId: 'desk-b', confidence: 'stale' }) });
  const { body } = await readRoute();
  assert.equal(body.routing.first, null, 'a stale origin reorders nothing');
  assert.deepEqual(body.routing.push, { sendNow: true, deferMs: 0, reason: 'no-active-desktop-surface' });
});

test('disabled: the flag-off body carries NEITHER stats NOR routing (additive is enabled-only)', async (t) => {
  t.after(teardown);
  configureRoute({ enabled: () => false });
  const { body } = await readRoute();
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'stats'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'routing'), false);
});

test('flag off answers the disabled body verbatim and touches no view', async (t) => {
  t.after(teardown);
  configureRoute({ enabled: () => false, view: () => { throw new Error('the view must not be read when the flag is off'); } });
  const { body } = await readRoute();
  assert.deepEqual(body, {
    ok: true,
    disabled: true,
    active: null,
    surfaces: [],
    machines: [],
    summary: 'Owner presence is off on this machine.',
  });
});

test('coverageFor splits at STALE_MS and keeps the registry order', () => {
  const machines = [
    { instanceId: 'laptop-a', displayName: 'laptop-a', heardAgeMs: 0 },
    { instanceId: 'desk-b', displayName: 'desk-b', heardAgeMs: model.STALE_MS + 1 },
    { instanceId: 'extra-c', displayName: 'extra-c', heardAgeMs: model.STALE_MS },
  ];
  const rows = [{ instanceId: 'desk-b' }, { instanceId: 'laptop-a' }, { instanceId: 'never-d' }, { instanceId: 'extra-c' }];
  assert.deepEqual(route.coverageFor(machines, rows, model.STALE_MS), {
    heard: ['laptop-a', 'extra-c'], // exactly STALE_MS is still fresh, not stale
    stale: ['desk-b'],
    neverHeard: ['never-d'],
    replaced: [],
    replacedDetail: [],
    unregistered: [],
  });
});

test('viewMachine is the ref object, resolved from the view’s own machine rows', () => {
  const machines = [{ instanceId: 'desk-b', displayName: 'desk-b' }];
  assert.deepEqual(route.machineRef('desk-b', machines), { instanceId: 'desk-b', displayName: 'desk-b' });
  assert.deepEqual(route.machineRef('gone-c', machines), { instanceId: 'gone-c', displayName: null });
  assert.equal(route.machineRef(null, machines), null);
  assert.equal(route.projectSurface(null, machines), null);
});

// ---------------------------------------------------------------------------------------------
// Auth — the row is `read` + peerControl, so BOTH the owner door and a machine principal pass,
// and an unauthenticated non-loopback caller is refused before any handler runs.
// ---------------------------------------------------------------------------------------------

test('auth: the row admits the owner door AND a machine principal, and refuses an anonymous remote caller', () => {
  const rule = getHttpAuthRule('GET', '/api/owner-presence');
  assert.ok(rule, 'lib/auth-rules/init/02.js must carry the row — a route with no rule is 403 auth_rule_missing');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.peerControl, true, 'a machine principal (the sync peer bearer) must be admitted');
  assert.notEqual(rule.loopbackOnly, true, 'a machine-principal call arrives non-loopback, so the row cannot be loopbackOnly');
  assert.equal(rule.reach, undefined, 'no reach tag: a reach grant is not a caller of this row');

  assert.deepEqual(authorize(OWNER_LOOPBACK, rule), { ok: true });
  assert.deepEqual(authorize(MACHINE_PRINCIPAL, rule), { ok: true });
  const refused = authorize(UNKNOWN_REMOTE, rule);
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 401);
  assert.equal(refused.code, 'unauthorized');
  // A non-loopback caller holding only the ordinary scopes is refused too (it is not the owner door
  // and not a machine principal).
  const readOnlyRemote = { authenticated: true, isLoopback: false, source: 'device-token', scopes: new Set(['create']), stepUpFresh: false };
  assert.equal(authorize(readOnlyRemote, rule).code, 'insufficient_scope');
});

// lib/api/owner-presence.js registers through lib/api-router.js, and a `tests/` file must not
// `require('../lib/api-router')` — tools/classify-test-tier.js reads that literal require as an
// integration signal (the same note as tests/landing-owner-merge-route.test.js:91). So the router
// module is stubbed in require.cache for ONE registration and the group's declared table is
// captured; both cache entries are restored so no later test sees the stub or a second instance.
function captureDeclaredRoutes() {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const routePath = require.resolve('../lib/api/owner-presence');
  const savedRouter = require.cache[routerPath];
  const savedRoute = require.cache[routePath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const entry of routes) captured.push({ group, ...entry }); } };
  require.cache[routerPath] = stub;
  delete require.cache[routePath];
  try {
    require('../lib/api/owner-presence').register();
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    if (savedRoute) require.cache[routePath] = savedRoute; else delete require.cache[routePath];
  }
  return captured;
}

test('the route module registers exactly one GET /api/owner-presence route in the api phase', () => {
  const declared = captureDeclaredRoutes();
  assert.equal(declared.length, 1, 'exactly one route is declared');
  assert.equal(declared[0].group, 'owner-presence');
  assert.equal(declared[0].phase, 'api');
  assert.equal(declared[0].method, 'GET');
  assert.equal(declared[0].path, '/api/owner-presence');
  assert.equal(typeof declared[0].handler, 'function');
});

// ---------------------------------------------------------------------------------------------
// BOOT REGISTRATION. This is the half lib/api-router.js cannot see: the router only
// DISPATCHES what the boot pass registered, while tools/generate-route-golden.js#buildTable() requires
// every lib/api/*.js ITSELF and calls its register() — so the route-golden union and
// tests-integration/api-router-parity.test.js both stay green for a module that no server/init file
// ever loads, and production silently serves nothing. Pin the boot site structurally (no line
// numbers: the file is shared with other changes), the way tests/auto-main-machine.test.js
// pins its own call sites.
// ---------------------------------------------------------------------------------------------

const BOOT_INIT = path.join(__dirname, '..', 'server', 'init', '13.js');
const BOOTED_MODULES = ['owner-presence', 'prompt-provenance'];

/** The identifier bound to `require(<something>/lib/api/<module>)` at boot, or null. Covers both the
 *  declaration form (`const x = require(…)`) and this file's convention (`S.xApi = require(…)`). */
function bootBinding(source, moduleName) {
  const match = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*['"][^'"]*lib/api/${moduleName}['"]\\s*\\)`).exec(source);
  return match ? match[1] : null;
}

/** The boot site for `lib/api/<module>`, or null: `ident = require(…)` + `ident.register()`, or the
 *  inline `require(…).register()` form. A bare `require` with no `.register()` is NOT a boot site. */
function bootRegistration(source, moduleName) {
  const ident = bootBinding(source, moduleName);
  if (ident) {
    const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\w$])${escaped}\\s*\\.\\s*register\\(\\)`).test(source) ? `${ident}.register()` : null;
  }
  const inline = new RegExp(`require\\(\\s*['"][^'"]*lib/api/${moduleName}['"]\\s*\\)\\s*\\.\\s*register\\(\\)`);
  return inline.test(source) ? 'require(…).register()' : null;
}

test('boot: server/init/13.js requires AND registers both read routes (the router registers nothing)', () => {
  const source = fs.readFileSync(BOOT_INIT, 'utf8');
  for (const name of BOOTED_MODULES) {
    assert.ok(bootRegistration(source, name),
      `server/init/13.js must require lib/api/${name} AND call .register() at boot — no lib/api/*.js module is registered by lib/api-router.js itself`);
  }
  // The pin's own falsification: with every boot line for these two modules deleted, both checks must
  // come back empty. Proves the assertion above fails on a missing line rather than always passing.
  let withoutBootLines = source;
  for (const name of BOOTED_MODULES) {
    const ident = bootBinding(source, name);
    withoutBootLines = withoutBootLines.replace(new RegExp(`^.*lib/api/${name}['"].*$`, 'gm'), '');
    if (ident) {
      const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      withoutBootLines = withoutBootLines.replace(new RegExp(`^.*\\b${escaped}\\b.*$`, 'gm'), '');
    }
  }
  for (const name of BOOTED_MODULES) {
    assert.equal(bootRegistration(withoutBootLines, name), null,
      `the pin must fail when lib/api/${name}'s boot lines are gone`);
  }
});

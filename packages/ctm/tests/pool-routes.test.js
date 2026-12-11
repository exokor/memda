'use strict';

// @test-inputs: ../lib/pool-routes.js ../lib/pool-status.js
//
// The per-pair route resolution, and the ONE file that records a pool-managed forward.
//
// Every source is injected: `rows`, `routes` and `hubs` are plain values, and the routes file is read
// and written in a temp dir this file removes in after(). No registry, no data dir, no bridge, no
// socket. `lib/pool-status.js` is exercised too, because `member.route` is what a consumer
// actually reads — the resolver's own `verified` field is deliberately NOT part of that payload.
//
// No credential-shaped literal appears here: a "secret" would be built at run time, and none is needed.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const routes = require('../lib/pool-routes');
const { buildPoolStatus } = require('../lib/pool-status');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** A registry row as lib/machine-registry.js `_machineView` serves it. */
const row = (over = {}) => ({
  instanceId: 'box-b',
  displayName: 'Box B',
  health: 'reachable',
  url: 'http://box-b.localhost:3600',
  lastSeenAt: 1_700_000_000_000,
  ...over,
});

const HUBS = [{ hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' }];

// ── The four kinds ────────────────────────────────────────────────────────────────────────
test('a pinned reachable registry row is a direct route', () => {
  const route = routes.resolveRoute('box-b', { rows: [row()], routes: routes.emptyRoutes(), hubs: [] });
  assert.deepEqual(route, { kind: 'direct', url: 'http://box-b.localhost:3600', via: null, verified: true });
});

test('the same row, listed in pool-routes.json with the SAME url, is a forward', () => {
  const recorded = {
    v: 1,
    routes: {
      'box-b': {
        kind: 'forward',
        url: 'http://box-b.localhost:3600',
        port: 3600,
        label: 'ctm-pool-forward-box-b',
        sshTarget: 'box-b.test',
        installedAt: '2026-11-10T00:00:00.000Z',
      },
    },
  };
  const route = routes.resolveRoute('box-b', { rows: [row()], routes: recorded, hubs: [] });
  assert.deepEqual(route, { kind: 'forward', url: 'http://box-b.localhost:3600', via: null, verified: true });
});

test('a recorded entry whose url no longer matches the row does NOT relabel a direct row', () => {
  // The row was re-pointed (a reach origin took over) after the forward was recorded: the file is
  // stale, and the live row wins.
  const stale = { v: 1, routes: { 'box-b': { kind: 'forward', url: 'http://box-b.localhost:3699', port: 3699 } } };
  const route = routes.resolveRoute('box-b', { rows: [row({ url: 'http://box-b.localhost:3600' })], routes: stale, hubs: [] });
  assert.equal(route.kind, 'direct');
  // …and a trailing slash is not a difference.
  const same = { v: 1, routes: { 'box-b': { kind: 'forward', url: 'http://box-b.localhost:3600/' } } };
  assert.equal(routes.resolveRoute('box-b', { rows: [row()], routes: same, hubs: [] }).kind, 'forward');
});

test('no row for the member, but a connected hub, is a relay via that hub (verified:false)', () => {
  const route = routes.resolveRoute('box-c', { rows: [row()], routes: routes.emptyRoutes(), hubs: HUBS });
  assert.deepEqual(route, { kind: 'relay', url: null, via: 'hub-1', verified: false });
});

test('neither a row nor a hub is "none" — which lib/pool-status.js reports as no_route', () => {
  const route = routes.resolveRoute('box-c', { rows: [], routes: routes.emptyRoutes(), hubs: [] });
  assert.deepEqual(route, { kind: 'none', url: null, via: null, verified: false });

  const status = buildPoolStatus(world({
    pool: { hasPool: () => true, isMember: () => true, poolId: () => 'wxyz234567ab', rosterVersion: () => ({ revision: 1, updatedAt: 1, by: '' }), previousValidUntil: () => 0 },
    machines: [row({ health: 'unreachable' })],
  }));
  assert.equal(status.members[0].route.kind, 'none');
  assert.ok(status.members[0].problems.includes('no_route'), 'none ⇒ the no_route code');
});

test('an unreachable row is not a route, and a relay carries no url', () => {
  const unreachable = routes.resolveRoute('box-b', { rows: [row({ health: 'unreachable' })], routes: routes.emptyRoutes(), hubs: [] });
  assert.equal(unreachable.kind, 'none');
  assert.equal(unreachable.url, 'http://box-b.localhost:3600', 'keeps the url that did not answer');

  // A relay is the route when there is no direct/forward ROW — the row's own health does not matter.
  const relayed = routes.resolveRoute('box-b', { rows: [row({ health: 'unreachable' })], routes: routes.emptyRoutes(), hubs: HUBS });
  assert.deepEqual(relayed, { kind: 'relay', url: null, via: 'hub-1', verified: false });
});

test('the pin is reported as verified, never guessed, and an unnamed member resolves to none', () => {
  const unpinned = routes.resolveRoute('box-b', { rows: [row({ lastSeenAt: 0 })], routes: routes.emptyRoutes(), hubs: [] });
  assert.equal(unpinned.kind, 'direct', 'health reachable is the probe result the route already keys on');
  assert.equal(unpinned.verified, false, 'no pin ⇒ not verified');

  assert.deepEqual(routes.resolveRoute('', { rows: [row()], hubs: HUBS }), { kind: 'none', url: null, via: null, verified: false });
  assert.deepEqual(routes.resolveRoute('box-b', { rows: [], routes: routes.emptyRoutes(), hubs: [{ hubDisplayName: 'unnamed' }] }),
    { kind: 'none', url: null, via: null, verified: false }, 'a hub with no instanceId names no route');
});

test('resolveRoute takes its rows through rowFor() too, and never throws on a bad row', () => {
  const viaRowFor = routes.resolveRoute('box-b', { rowFor: (id) => (id === 'box-b' ? row() : null), routes: routes.emptyRoutes() });
  assert.equal(viaRowFor.kind, 'direct');
  assert.equal(routes.resolveRoute('box-b', { rows: [null, 7, 'x'] }).kind, 'none');
});

// ── the payload: three keys, whatever the resolver answers ──────────────────────────────────
function world(over = {}) {
  const base = {
    pool: { hasPool: () => false, isMember: () => false, poolId: () => '', rosterVersion: () => ({ revision: 0, updatedAt: 0, by: '' }), previousValidUntil: () => 0 },
    env: {},
    trust: { default: 'ask', machines: {} },
    trustFor: () => 'always',
    machines: [],
    dbMachineIds: [],
    selfInstanceId: 'self-1',
    selfName: 'This Mac',
    linkFor: () => null,
    openedMachineIds: () => [],
    reachLive: () => null,
    routes: routes.emptyRoutes(),
    hubs: [],
  };
  return { ...base, ...over };
}

test('member.route is exactly {kind,url,via} — the resolver\'s `verified` never reaches the payload', () => {
  const status = buildPoolStatus(world({ machines: [row()], dbMachineIds: ['box-b'] }));
  assert.deepEqual(Object.keys(status.members[0].route).sort(), ['kind', 'url', 'via']);
  assert.deepEqual(status.members[0].route, { kind: 'direct', url: 'http://box-b.localhost:3600', via: null });
});

// ── the routes file ─────────────────────────────────────────────────────────────────────────────
test('the routes file is read from the data dir, and a missing/corrupt file is "no forwards"', () => {
  const dir = makeTempDir('pool-routes-read-');
  assert.deepEqual(routes.readRoutes({ dataDir: dir }), { v: 1, routes: {} });
  assert.equal(routes.routesFilePath({ dataDir: dir }), path.join(dir, 'pool-routes.json'));

  fs.writeFileSync(path.join(dir, 'pool-routes.json'), '{ not json');
  assert.deepEqual(routes.readRoutes({ dataDir: dir }), { v: 1, routes: {} }, 'a corrupt file never throws');
  fs.writeFileSync(path.join(dir, 'pool-routes.json'), JSON.stringify({ v: 1, routes: { 'box-b': 'nope', '': { url: 'x' } } }));
  assert.deepEqual(routes.readRoutes({ dataDir: dir }), { v: 1, routes: {} }, 'a non-object entry is dropped');
});

test('recordForward writes 0600, atomically, and removeForward takes it away again', async () => {
  const dir = makeTempDir('pool-routes-write-');
  const entry = { kind: 'forward', url: 'http://box-b.localhost:3600', port: 3600, label: 'ctm-pool-forward-box-b', sshTarget: 'box-b.test', installedAt: '2026-11-10T00:00:00.000Z' };
  const recorded = await routes.recordForward('box-b', entry, { dataDir: dir });

  const file = path.join(dir, 'pool-routes.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'owner-only, like the trust file');
  assert.deepEqual(fs.readdirSync(dir), ['pool-routes.json'], 'temp file + rename leaves no sibling behind');
  assert.deepEqual(recorded, entry);
  assert.deepEqual(routes.forwardEntryOf('box-b', routes.readRoutes({ dataDir: dir })), {
    kind: 'forward',
    url: 'http://box-b.localhost:3600',
    port: 3600,
    label: 'ctm-pool-forward-box-b',
    sshTarget: 'box-b.test',
    installedAt: '2026-11-10T00:00:00.000Z',
  });
  assert.equal(routes.forwardEntryOf('box-c', routes.readRoutes({ dataDir: dir })), null);

  // A second member is added alongside, not instead.
  await routes.recordForward('box-c', { ...entry, url: 'http://box-c.localhost:3601', port: 3601 }, { dataDir: dir });
  assert.deepEqual(Object.keys(routes.readRoutes({ dataDir: dir }).routes).sort(), ['box-b', 'box-c']);

  assert.equal(await routes.removeForward('box-b', { dataDir: dir }), true);
  assert.equal(await routes.removeForward('box-b', { dataDir: dir }), false, 'idempotent');
  assert.deepEqual(Object.keys(routes.readRoutes({ dataDir: dir }).routes), ['box-c']);
});

test('forwardEntryOf normalizes an entry (url without its trailing slash, numeric port) and needs an id', () => {
  const value = { routes: { 'box-b': { url: 'http://box-b.localhost:3600/', port: '3600' } } };
  assert.deepEqual(routes.forwardEntryOf('box-b', value), {
    kind: 'forward', url: 'http://box-b.localhost:3600', port: 3600, label: '', sshTarget: '', installedAt: '',
  });
  assert.equal(routes.forwardEntryOf('', value), null);
  assert.equal(routes.forwardEntryOf('box-z', value), null);
});

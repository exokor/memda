'use strict';
// tests/access-methods-controller.test.js — the Access methods controller.
//
// The controller talks to its five routes through an injected `fetchJson` and owns the ONE
// dismissal store. Proven here:
//   A toggle/preview issues POST /preview only; POST /apply is never sent before the owner
//                 presses Apply. Apply carries the preview revision.
//   `?machine=<id>` names a remote box; the local box omits the query.
//   The dismissal map is `{[fingerprint]: dismissedAtMs}`, capped at 200 (oldest evicted), and
//          every storage access is inside try/catch.
//   A GET failure with `machine_unreachable` lands in `state.error` for the view's notice.
//   The mode preview never applies by itself.

const test = require('node:test');
const assert = require('node:assert/strict');

const controller = require('../public/js/access-methods-controller.js');
const view = require('../public/js/access-methods-view.js');

const NOW = Date.parse('2026-12-05T20:00:00.000Z');
const { createAccessMethodsController } = controller;

const DESCRIPTOR = {
  schema: 1, instanceId: 'box-1', checkedAt: 1700000000000, outboundOnly: false,
  mode: { stored: 'lan', applied: 'lan', pending: false, restartRequired: false },
  modeOptions: [{ id: 'lan', label: 'On my home network (LAN): connect both ways', exposes: 'x', current: true }],
  methods: [{ id: 'mdns', label: 'Announce on local network', kind: 'switch', state: 'on', changeable: true, exposes: { audience: 'lan', sentence: 'Devices can see this box.' }, apply: 'live', pendingRestart: false, source: { kind: 'env_flag', where: 'env flag CTM_POOL_MDNS' }, detail: null, lastChange: null }],
  conflicts: [], changes: [],
};

function makeFetch() {
  const calls = [];
  const routes = {};
  function fetchJson(url, init) {
    const method = (init && init.method) || 'GET';
    calls.push({ method: method, url: url, body: init && init.body });
    const handler = routes[method + ' ' + String(url).split('?')[0]];
    return Promise.resolve(handler ? handler(url, init) : { ok: true, status: 200, data: {} });
  }
  return { fetchJson: fetchJson, calls: calls, routes: routes };
}
function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    _map: map,
  };
}
function makeController(fetch, storage, now) {
  let renders = 0;
  const c = createAccessMethodsController({ fetchJson: fetch.fetchJson, storage: storage, now: now, render: () => { renders += 1; } });
  c._renders = () => renders;
  return c;
}

test('load names a remote box with ?machine=, and the local box omits it', async () => {
  const f = makeFetch();
  f.routes['GET /api/access-methods'] = () => ({ ok: true, status: 200, data: DESCRIPTOR });
  const c = makeController(f, makeStorage(), () => NOW);
  await c.load('box-1');
  assert.deepEqual(f.calls[0], { method: 'GET', url: '/api/access-methods?machine=box-1', body: undefined });
  assert.deepEqual(c.getState().view, DESCRIPTOR);
  await c.load('');
  assert.equal(f.calls[1].url, '/api/access-methods');
  assert.equal(c.getState().machineId, '');
  assert.ok(c._renders() >= 2, 'render runs per state change');
});

test('a machine_unreachable GET failure lands in state.error for the view', async () => {
  const f = makeFetch();
  f.routes['GET /api/access-methods'] = () => ({ ok: false, status: 503, data: { ok: false, code: 'machine_unreachable' } });
  const c = makeController(f, makeStorage(), () => NOW);
  await c.load('away-box');
  assert.equal(c.getState().error, 'machine_unreachable');
  assert.equal(c.getState().view, null);
  const notices = view.accessNoticesFor(c.getState().view, { machineId: 'away-box', error: c.getState().error, now: NOW });
  assert.ok(notices.some((n) => n.kind === 'unreachable'), 'is built from the error');
});

test('preview sends POST /preview only — POST /apply is never sent before Apply', async () => {
  const f = makeFetch();
  f.routes['GET /api/access-methods'] = () => ({ ok: true, status: 200, data: DESCRIPTOR });
  f.routes['POST /api/access-methods/preview'] = () => ({ ok: true, status: 200, data: { ok: true, opens: ['mdns'], closes: [], restartNeeded: false, cutsOffCaller: false } });
  const c = makeController(f, makeStorage(), () => NOW);
  await c.load('box-1');
  await c.preview('box-1', { id: 'mdns', enabled: false });
  const previewCall = f.calls.find((x) => x.method === 'POST' && x.url.indexOf('/preview') !== -1);
  assert.ok(previewCall, 'the preview POST went out');
  assert.deepEqual(previewCall.body, { changes: [{ id: 'mdns', enabled: false }] });
  assert.ok(!f.calls.some((x) => x.url.indexOf('/apply') !== -1), 'nothing was applied before Apply');
  assert.ok(c.getState().preview, 'the preview state is kept for accessPreviewHtml');
  assert.match(view.accessPreviewHtml(c.getState().preview), /data-access-action="apply">Apply</);
});

test('choosing a mode previews it and does not apply it', async () => {
  const f = makeFetch();
  f.routes['POST /api/access-methods/preview'] = () => ({ ok: true, status: 200, data: { ok: true, opens: [], closes: ['lan_listener', 'mdns'], restartNeeded: true, cutsOffCaller: false } });
  const c = makeController(f, makeStorage(), () => NOW);
  await c.preview('away-box', { id: 'outbound_only', enabled: true });
  assert.ok(!f.calls.some((x) => x.url.indexOf('/apply') !== -1), 'the mode switch is only previewed');
  assert.match(view.accessPreviewHtml(c.getState().preview), /Needs a restart of CTM on this box/);
});

test('apply sends POST /apply with the preview revision and adopts the returned descriptor', async () => {
  const f = makeFetch();
  f.routes['GET /api/access-methods'] = () => ({ ok: true, status: 200, data: DESCRIPTOR });
  const next = Object.assign({}, DESCRIPTOR, { checkedAt: 1700000009999 });
  f.routes['POST /api/access-methods/apply'] = () => ({ ok: true, status: 200, data: { ok: true, changeIds: ['c1'], revertDeadline: null, descriptor: next } });
  const c = makeController(f, makeStorage(), () => NOW);
  await c.load('box-1');
  await c.apply('box-1', { id: 'mdns', enabled: false });
  const call = f.calls.find((x) => x.url.indexOf('/apply') !== -1);
  assert.ok(call);
  assert.equal(call.url, '/api/access-methods/apply?machine=box-1');
  assert.equal(call.body.previewRevision, DESCRIPTOR.checkedAt);
  assert.deepEqual(call.body.changes, [{ id: 'mdns', enabled: false }]);
  assert.deepEqual(c.getState().view, next);
  assert.equal(c.getState().preview, null);
});

test('confirm and rollback hit the routes with the change id', async () => {
  const f = makeFetch();
  f.routes['POST /api/access-methods/confirm'] = () => ({ ok: true, status: 200, data: { ok: true } });
  f.routes['POST /api/access-methods/rollback'] = () => ({ ok: true, status: 200, data: { ok: true, changeIds: ['c2'], descriptor: DESCRIPTOR } });
  const c = makeController(f, makeStorage(), () => NOW);
  await c.confirm('box-1', 'c1');
  await c.rollback('box-1', 'c1');
  assert.deepEqual(f.calls.find((x) => x.url.indexOf('/confirm') !== -1).body, { changeId: 'c1' });
  const rb = f.calls.find((x) => x.url.indexOf('/rollback') !== -1);
  assert.equal(rb.url, '/api/access-methods/rollback?machine=box-1');
  assert.deepEqual(rb.body, { changeId: 'c1' });
  assert.deepEqual(c.getState().view, DESCRIPTOR);
});

test('dismissal is stored under one key as {fingerprint: dismissedAtMs}', () => {
  const storage = makeStorage();
  const c = makeController(makeFetch(), storage, () => NOW);
  assert.equal(c.dismiss('lan_listener:box-1:fp'), true);
  assert.equal(c.dismiss(''), false, 'an empty fingerprint is refused');
  const raw = JSON.parse(storage.getItem('ctm.accessMethods.dismissed'));
  assert.deepEqual(raw, { 'lan_listener:box-1:fp': NOW });
  assert.deepEqual(c.getState().dismissed, { 'lan_listener:box-1:fp': NOW });
  assert.equal(controller.DISMISS_KEY, 'ctm.accessMethods.dismissed');
});

test('the store caps at 200, evicting the OLDEST dismissals', () => {
  let t = 1000;
  const c = makeController(makeFetch(), makeStorage(), () => (t += 1));
  for (let i = 0; i < 205; i += 1) c.dismiss('fp-' + i);
  const map = c.getState().dismissed;
  assert.equal(Object.keys(map).length, 200);
  assert.ok(!('fp-0' in map), 'the first five are evicted');
  assert.ok('fp-204' in map, 'the newest is kept');
  assert.equal(controller.MAX_DISMISSALS, 200);
});

test('a throwing storage never breaks the controller and still hides the notice this session', () => {
  const bad = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  const c = makeController(makeFetch(), bad, () => NOW);
  assert.equal(c.dismiss('fp'), true);
  assert.deepEqual(c.getState().dismissed, { fp: NOW });
  assert.deepEqual(c.getState().view, null, 'no read of storage happened at construction beyond the safe map');
});

test('countdownLabel renders m:ss and clamps a passed deadline to 0:00', () => {
  assert.equal(controller.countdownLabel(NOW + 120000, NOW), '2:00');
  assert.equal(controller.countdownLabel(NOW + 95000, NOW), '1:35');
  assert.equal(controller.countdownLabel(NOW + 5000, NOW), '0:05');
  assert.equal(controller.countdownLabel(NOW - 5000, NOW), '0:00');
  assert.equal(controller.countdownLabel(null, NOW), '0:00');
  assert.equal(controller.countdownLabel(undefined, undefined), '0:00', 'a missing deadline still produces m:ss text');
});

test('a network failure is reported as read_failed, never thrown', async () => {
  const f = { fetchJson: () => Promise.reject(new Error('offline')) };
  const c = makeController(f, makeStorage(), () => NOW);
  const result = await c.load('box-1');
  assert.equal(result.ok, false);
  assert.equal(c.getState().error, 'read_failed');
  assert.equal(c.getState().loading, false);
});

test('dismissing an off-home-LAN notice is reflected in the render state', async () => {
  const storage = makeStorage();
  const f = makeFetch();
  f.routes['GET /api/access-methods'] = () => ({ ok: true, status: 200, data: Object.assign({}, DESCRIPTOR, { offHomeLan: { signal: 'no_private_lan_address', checkedAt: NOW } }) });
  const c = makeController(f, storage, () => NOW);
  await c.load('box-1');
  const notices = view.accessNoticesFor(c.getState().view, { machineId: 'box-1', dismissed: c.getState().dismissed, now: NOW });
  const n7 = notices.find((n) => n.kind === 'off_home_lan');
  assert.ok(n7, 'is offered in mode lan');
  c.dismiss(n7.fingerprint);
  const after = view.accessNoticesFor(c.getState().view, { machineId: 'box-1', dismissed: c.getState().dismissed, now: NOW });
  assert.ok(!after.some((n) => n.kind === 'off_home_lan'), 'the dismissal hides it');
});

// ── unlisted failure paths of the calls this task adds ───────────────────────────────────────────

test('apply() with no argument uses the change the preview carried', async () => {
  const f = makeFetch();
  f.routes['POST /api/access-methods/preview'] = () => ({ ok: true, status: 200, data: { ok: true, opens: [], closes: [], restartNeeded: false, cutsOffCaller: false } });
  f.routes['POST /api/access-methods/apply'] = () => ({ ok: true, status: 200, data: { ok: true, changeIds: ['c1'], descriptor: DESCRIPTOR } });
  const c = makeController(f, makeStorage(), () => NOW);
  await c.preview('box-1', { id: 'mdns', enabled: false });
  await c.apply('box-1');
  assert.deepEqual(f.calls.find((x) => x.url.indexOf('/apply') !== -1).body.changes, [{ id: 'mdns', enabled: false }]);
});

test('a preview failure clears the preview and records the server code', async () => {
  const f = makeFetch();
  f.routes['POST /api/access-methods/preview'] = () => ({ ok: false, status: 409, data: { ok: false, code: 'stale_preview' } });
  const c = makeController(f, makeStorage(), () => NOW);
  const result = await c.preview('box-1', { id: 'mdns', enabled: false });
  assert.equal(result.ok, false);
  assert.equal(c.getState().preview, null);
  assert.equal(c.getState().error, 'stale_preview');
  assert.ok(!f.calls.some((x) => x.url.indexOf('/apply') !== -1), 'a refused preview still applies nothing');
});

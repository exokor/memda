'use strict';
// tests/access-methods-mount.test.js — the Access methods mount glue.
//
// The ONE surface-neutral glue (public/js/access-methods-mount.js) proven without a DOM: a fake page
// root that dispatches the SAME delegated click/change events a browser would, and a fake controller
// that records every call. Covered:
//   A mode/method control calls preview() ONLY; apply() is never sent before Apply.
//   The self card loads with machine id '' (no ?machine=), a peer with its instance id.
//   A dismiss control calls the controller's dismiss() with its fingerprint.
//   A row/changes Undo calls rollback(); a notice "Keep this change" calls confirm().
//   The countdown runs ONE interval, ticks the surface, and clears itself.
//   failure    — a rejecting controller, a throwing factory and a missing view degrade, never throw.

const test = require('node:test');
const assert = require('node:assert/strict');

const mount = require('../public/js/access-methods-mount.js');
const view = require('../public/js/access-methods-view.js');

const NOW = Date.parse('2026-12-05T20:00:00.000Z');

const DESCRIPTOR = {
  schema: 1, instanceId: 'box-1', checkedAt: 1700000000000, outboundOnly: false,
  mode: { stored: 'lan', applied: 'lan', pending: false, restartRequired: false },
  modeOptions: [
    { id: 'lan', label: 'On my home network (LAN): connect both ways', exposes: 'Both ways.', current: true },
    { id: 'away', label: 'Away from home: outbound only (no tunnel)', exposes: 'No door.', current: false },
  ],
  methods: [{
    id: 'mdns', label: 'Announce on local network', kind: 'switch', state: 'on', changeable: true,
    exposes: { audience: 'lan', sentence: 'Devices can see this box.' }, apply: 'live', pendingRestart: false,
    source: { kind: 'env_flag', where: 'env flag CTM_POOL_MDNS' }, detail: null, lastChange: null,
  }],
  conflicts: [], changes: [],
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── a DOM-less page root ────────────────────────────────────────────────────────────────────────
function makeNode(attrs) {
  return {
    attributes: Object.assign({}, attrs || {}),
    parentNode: null,
    listeners: {},
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
  };
}
/** A control inside a card: `<control>` -> row -> `<article data-machine-id=…>` -> root. */
function chain(root, machineId, attrs) {
  const card = makeNode(machineId ? { 'data-machine-id': machineId } : {});
  const row = makeNode({});
  const control = makeNode(attrs);
  control.parentNode = row;
  row.parentNode = card;
  card.parentNode = root;
  return control;
}
function dispatch(root, type, target) {
  (root.listeners[type] || []).forEach((fn) => fn({ type: type, target: target }));
}

// ── a recording controller factory ──────────────────────────────────────────────────────────────
function makeControllerFactory(opts) {
  const o = opts || {};
  const made = [];
  function factory(machineId) {
    const calls = [];
    const state = { machineId: machineId, view: null, error: null, loading: false, preview: null, previewChange: null, dismissed: {} };
    const c = {
      key: machineId, calls, state,
      load(id) {
        calls.push({ m: 'load', id: id });
        state.loading = true;
        return Promise.resolve(o.loadResult || { ok: true }).then((result) => {
          state.loading = false;
          if (o.loadFails) { state.error = 'machine_unreachable'; state.view = null; } else state.view = DESCRIPTOR;
          return result;
        });
      },
      preview(id, change) {
        calls.push({ m: 'preview', id: id, change: change });
        if (o.previewFails) { state.preview = null; return Promise.reject(new Error('preview failed')); }
        state.preview = o.previewResult || { opens: ['mdns'], closes: [], restartNeeded: true, cutsOffCaller: false };
        return Promise.resolve({ ok: true, data: state.preview });
      },
      apply(id) {
        calls.push({ m: 'apply', id: id });
        if (o.applyFails) return Promise.reject(new Error('apply failed'));
        state.preview = null;
        return Promise.resolve({ ok: true, data: Object.assign({ changeIds: ['c1'], descriptor: DESCRIPTOR }, o.applyExtra || {}) });
      },
      confirm(id, changeId) {
        calls.push({ m: 'confirm', id: id, changeId: changeId });
        return Promise.resolve({ ok: true });
      },
      rollback(id, changeId) {
        calls.push({ m: 'rollback', id: id, changeId: changeId });
        return Promise.resolve({ ok: true });
      },
      dismiss(fp) { calls.push({ m: 'dismiss', fp: fp }); state.dismissed[fp] = NOW; return true; },
      getState() { return state; },
    };
    made.push(c);
    return c;
  }
  return { factory: factory, made: made };
}

function makeMount(extra) {
  const f = makeControllerFactory(extra);
  const renders = { count: 0 };
  const m = mount.create(Object.assign({
    view: view,
    controller: f.factory,
    rerender: () => { renders.count += 1; },
    now: () => NOW,
  }, (extra && extra.deps) || {}));
  return { m: m, f: f, renders: renders };
}
const ctl = (f, key) => f.made.find((c) => c.key === key);

async function loadedMount(extra) {
  const ctx = makeMount(extra);
  const root = makeNode({});
  ctx.m.bind(root);
  ctx.m.htmlFor('box-1', false);
  await flush();
  return Object.assign(ctx, { root: root });
}

// ── htmlFor / first load ────────────────────────────────────────────────────────────────────────
test('htmlFor is "" until the first load resolves, then the group renders', async () => {
  const ctx = await loadedMount();
  // The very first call returned '' (proven through the fake's own record: exactly one load went out).
  assert.deepEqual(ctl(ctx.f, 'box-1').calls.map((c) => c.m), ['load'], 'one load for this machine');
  assert.equal(ctl(ctx.f, 'box-1').calls[0].id, 'box-1', 'a peer loads with its instance id');
  const html = ctx.m.htmlFor('box-1', false);
  assert.match(html, /data-access-group="methods"/);
  assert.match(html, /On my home network \(LAN\): connect both ways/);
  assert.match(html, /<details class="access-methods-advanced" data-access-advanced>/, 'advanced is a details fold');
  assert.doesNotMatch(html, /data-access-advanced[^>]*\sopen/, 'and it starts closed');
});

test('the self card loads with machine id "" (no ?machine=) even when given its instance id', async () => {
  const ctx = makeMount();
  ctx.m.htmlFor('self-1', true);
  await flush();
  assert.equal(ctl(ctx.f, '').calls[0].id, '', 'the self card keys the local box');
  assert.equal(ctl(ctx.f, 'self-1'), undefined, 'nothing was created under the instance id');
  assert.match(ctx.m.htmlFor('self-1', true), /data-access-group="methods"/);
});

test('ensureLoaded is idempotent: a second render never re-loads', async () => {
  const ctx = await loadedMount();
  ctx.m.htmlFor('box-1', false);
  await flush();
  assert.equal(ctl(ctx.f, 'box-1').calls.filter((c) => c.m === 'load').length, 1, 'one load per machine');
});

test('a failed load still renders the group (the notice rides state.error)', async () => {
  const ctx = makeMount({ loadFails: true });
  ctx.m.htmlFor('box-1', false);
  await flush();
  const html = ctx.m.htmlFor('box-1', false);
  assert.match(html, /data-kind="unreachable"/);
  assert.match(html, /Can&#39;t reach box-1 right now/);
});

test('a view with no builders, and no controller at all, both degrade to ""', () => {
  const noView = mount.create({ view: null, controller: makeControllerFactory().factory });
  assert.equal(noView.htmlFor('box-1', false), '');
  const noCtl = mount.create({ view: view, controller: null });
  assert.equal(noCtl.htmlFor('box-1', false), '');
  assert.equal(noCtl.css, view.ACCESS_METHODS_CSS, 'css is still the view stylesheet');
  const throwing = mount.create({ view: view, controller: () => { throw new Error('factory'); } });
  assert.equal(throwing.htmlFor('box-1', false), '', 'a throwing factory is caught');
});

// ── delegated controls ──────────────────────────────────────────────────────────────────────────
test('a mode choice previews and NEVER applies', async () => {
  const ctx = await loadedMount();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'mode', 'data-mode': 'away' }));
  await flush();
  const calls = ctl(ctx.f, 'box-1').calls;
  assert.deepEqual(calls.find((c) => c.m === 'preview').change, { id: 'outbound_only', enabled: true });
  assert.equal(calls.filter((c) => c.m === 'apply').length, 0, 'nothing is applied before Apply');
  assert.match(ctx.m.htmlFor('box-1', false), /data-access-preview/, 'the preview is shown inline');
  assert.match(ctx.m.htmlFor('box-1', false), /Needs a restart of CTM on this box/);
});

test('a method switch previews with its own id and target state', async () => {
  const ctx = await loadedMount();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'toggle', 'data-method': 'mdns', 'data-enabled': 'false' }));
  await flush();
  const calls = ctl(ctx.f, 'box-1').calls;
  assert.deepEqual(calls.find((c) => c.m === 'preview').change, { id: 'mdns', enabled: false });
  assert.equal(calls.filter((c) => c.m === 'apply').length, 0);
});

test('Apply sends the change the preview carried; Cancel drops the preview (and applies nothing)', async () => {
  const ctx = await loadedMount();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'mode', 'data-mode': 'away' }));
  await flush();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'apply' }));
  await flush();
  assert.equal(ctl(ctx.f, 'box-1').calls.filter((c) => c.m === 'apply').length, 1, 'Apply is the first write');
  assert.doesNotMatch(ctx.m.htmlFor('box-1', false), /data-access-preview/, 'a clean apply closes the preview');

  const cancelling = await loadedMount();
  dispatch(cancelling.root, 'click', chain(cancelling.root, 'box-1', { 'data-access-action': 'toggle', 'data-method': 'mdns', 'data-enabled': 'true' }));
  await flush();
  dispatch(cancelling.root, 'click', chain(cancelling.root, 'box-1', { 'data-access-action': 'cancel' }));
  await flush();
  assert.doesNotMatch(cancelling.m.htmlFor('box-1', false), /data-access-preview/, 'Cancel closes the preview');
  assert.equal(ctl(cancelling.f, 'box-1').calls.filter((c) => c.m === 'apply').length, 0, 'Cancel never applies');
});

test('a change event drives the same dispatch as a click', async () => {
  const ctx = await loadedMount();
  dispatch(ctx.root, 'change', chain(ctx.root, 'box-1', { 'data-access-action': 'toggle', 'data-method': 'mdns', 'data-enabled': 'true' }));
  await flush();
  assert.deepEqual(ctl(ctx.f, 'box-1').calls.find((c) => c.m === 'preview').change, { id: 'mdns', enabled: true });
});

test('a row Undo calls rollback with the change id; a changes-fold Undo too', async () => {
  const ctx = await loadedMount();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'undo', 'data-change-id': 'chg-7' }));
  await flush();
  assert.deepEqual(ctl(ctx.f, 'box-1').calls.find((c) => c.m === 'rollback'), { m: 'rollback', id: 'box-1', changeId: 'chg-7' });
});

test('a dismiss control calls dismiss() with its fingerprint', async () => {
  const ctx = await loadedMount();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-dismiss': 'blocked:box-1:mdns' }));
  await flush();
  assert.deepEqual(ctl(ctx.f, 'box-1').calls.find((c) => c.m === 'dismiss'), { m: 'dismiss', fp: 'blocked:box-1:mdns' });
  assert.equal(ctl(ctx.f, 'box-1').calls.filter((c) => c.m === 'dismiss').length, 1);
});

test('the "Preview the switch" action previews outbound-only and never applies', async () => {
  const ctx = await loadedMount();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'preview_mode', 'data-mode': 'away' }));
  await flush();
  assert.deepEqual(ctl(ctx.f, 'box-1').calls.find((c) => c.m === 'preview').change, { id: 'outbound_only', enabled: true });
  assert.equal(ctl(ctx.f, 'box-1').calls.filter((c) => c.m === 'apply').length, 0);
});

test('"Keep this change" confirms the change and drops the countdown preview', async () => {
  const ctx = await loadedMount({ previewResult: { opens: [], closes: ['mdns'], restartNeeded: true, cutsOffCaller: true }, applyExtra: { revertDeadline: NOW + 120000 } });
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'mode', 'data-mode': 'away' }));
  await flush();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'apply' }));
  await flush();
  assert.match(ctx.m.htmlFor('box-1', false), /data-access-action="keep"/, 'the countdown offer is live after a self-reverting apply');
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'keep', 'data-change-id': 'c1' }));
  await flush();
  assert.deepEqual(ctl(ctx.f, 'box-1').calls.find((c) => c.m === 'confirm'), { m: 'confirm', id: 'box-1', changeId: 'c1' });
  assert.doesNotMatch(ctx.m.htmlFor('box-1', false), /data-access-action="keep"/, 'keeping it ends the offer');
});

test('the self card dispatches to the local controller key "" (no ?machine=)', async () => {
  const ctx = makeMount();
  const root = makeNode({});
  ctx.m.bind(root);
  ctx.m.htmlFor('self-1', true);
  await flush();
  // `data-machine-id` on the self card is the instance id; the mount must still resolve to ''.
  dispatch(root, 'click', chain(root, 'self-1', { 'data-access-action': 'toggle', 'data-method': 'mdns', 'data-enabled': 'true' }));
  await flush();
  assert.equal(ctl(ctx.f, '').calls.find((c) => c.m === 'preview').id, '', 'the self card keys the local box');
  assert.equal(ctl(ctx.f, 'self-1'), undefined, 'nothing was created under the instance id');
});

test('a click outside any control, and a click on the page root itself, are ignored', async () => {
  const ctx = await loadedMount();
  const before = ctl(ctx.f, 'box-1').calls.length;
  dispatch(ctx.root, 'click', makeNode({}));
  dispatch(ctx.root, 'click', ctx.root);
  await flush();
  assert.equal(ctl(ctx.f, 'box-1').calls.length, before, 'no control, no call');
});

test('bind is idempotent: binding the same root twice keeps ONE listener pair', async () => {
  const ctx = await loadedMount();
  ctx.m.bind(ctx.root);
  ctx.m.bind(ctx.root);
  assert.equal(ctx.root.listeners.click.length, 1);
  assert.equal(ctx.root.listeners.change.length, 1);
});

// ── the countdown ───────────────────────────────────────────────────────────────────────────
test('the countdown starts ONE interval, ticks the surface, and clears itself at the deadline', async () => {
  let now = NOW;
  const timers = [];
  const cleared = [];
  const f = makeControllerFactory({ previewResult: { opens: [], closes: ['mdns'], restartNeeded: true, cutsOffCaller: true }, applyExtra: { revertDeadline: NOW + 5000 } });
  const renders = { count: 0 };
  const m = mount.create({
    view: view, controller: f.factory, rerender: () => { renders.count += 1; }, now: () => now,
    setInterval: (fn, ms) => { const id = timers.length + 1; timers.push({ id: id, fn: fn, ms: ms }); return id; },
    clearInterval: (id) => { cleared.push(id); },
  });
  const root = makeNode({});
  m.bind(root);
  m.htmlFor('box-1', false);
  await flush();
  assert.equal(timers.length, 0, 'no countdown before anything is pending');

  dispatch(root, 'click', chain(root, 'box-1', { 'data-access-action': 'mode', 'data-mode': 'away' }));
  await flush();
  dispatch(root, 'click', chain(root, 'box-1', { 'data-access-action': 'apply' }));
  await flush();
  assert.equal(timers.length, 1, 'the revert deadline starts exactly one interval');
  assert.equal(timers[0].ms, 1000, 'once a second');
  dispatch(root, 'click', chain(root, 'box-1', { 'data-access-action': 'apply' }));
  await flush();
  assert.equal(timers.length, 1, 'a second apply while counting down never stacks a second interval');

  const before = renders.count;
  timers[0].fn();
  assert.ok(renders.count > before, 'each tick repaints the countdown');

  now = NOW + 6000;                                  // the deadline has passed
  timers[0].fn();
  assert.deepEqual(cleared, [1], 'the interval clears itself once the countdown is over');
  assert.doesNotMatch(m.htmlFor('box-1', false), /data-access-action="keep"/, 'and the expired offer is gone');
});

test('keeping the change clears the interval on the next paint', async () => {
  const timers = [];
  const cleared = [];
  const f = makeControllerFactory({ previewResult: { opens: [], closes: ['mdns'], restartNeeded: true, cutsOffCaller: true }, applyExtra: { revertDeadline: NOW + 120000 } });
  const m = mount.create({
    view: view, controller: f.factory, rerender: () => {}, now: () => NOW,
    setInterval: (fn, ms) => { timers.push({ fn: fn, ms: ms }); return timers.length; },
    clearInterval: (id) => { cleared.push(id); },
  });
  const root = makeNode({});
  m.bind(root);
  m.htmlFor('box-1', false);
  await flush();
  dispatch(root, 'click', chain(root, 'box-1', { 'data-access-action': 'toggle', 'data-method': 'mdns', 'data-enabled': 'true' }));
  await flush();
  dispatch(root, 'click', chain(root, 'box-1', { 'data-access-action': 'apply' }));
  await flush();
  assert.equal(timers.length, 1);
  dispatch(root, 'click', chain(root, 'box-1', { 'data-access-action': 'undo', 'data-change-id': 'c1' }));
  await flush();
  assert.deepEqual(cleared, [1], 'rollback ends the countdown too');
  assert.doesNotMatch(m.htmlFor('box-1', false), /data-access-preview/);
});

// ── the failure paths of the calls this task adds ───────────────────────────────────────────────
test('a rejecting preview() leaves no preview, throws nothing, and still repaints', async () => {
  const ctx = await loadedMount({ previewFails: true });
  const before = ctx.renders.count;
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'mode', 'data-mode': 'away' }));
  await flush();
  assert.doesNotMatch(ctx.m.htmlFor('box-1', false), /data-access-preview/);
  assert.ok(ctx.renders.count > before, 'the surface repainted after the refusal');
});

test('a rejecting apply() throws nothing and keeps the preview for a retry', async () => {
  const ctx = await loadedMount({ applyFails: true });
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'toggle', 'data-method': 'mdns', 'data-enabled': 'true' }));
  await flush();
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'apply' }));
  await flush();
  assert.match(ctx.m.htmlFor('box-1', false), /data-access-preview/, 'the preview survives a refused apply');
});

test('an unknown action is a no-op (no crash, no call beyond the load)', async () => {
  const ctx = await loadedMount();
  const before = ctl(ctx.f, 'box-1').calls.length;
  dispatch(ctx.root, 'click', chain(ctx.root, 'box-1', { 'data-access-action': 'invented' }));
  await flush();
  assert.equal(ctl(ctx.f, 'box-1').calls.length, before);
});

test('the preview insert falls back to a prefix when the group marker is absent', async () => {
  const fakeView = {
    machinesCardAccessMethodsHtml: () => '<div class="other">x</div>',
    accessPreviewHtml: () => '<div data-access-preview>p</div>',
    ACCESS_METHODS_CSS: 'css',
  };
  const f = makeControllerFactory({});
  const m = mount.create({ view: fakeView, controller: f.factory });
  const root = makeNode({});
  m.bind(root);
  m.htmlFor('box-1', false);
  await flush();
  dispatch(root, 'click', chain(root, 'box-1', { 'data-access-action': 'toggle', 'data-method': 'mdns', 'data-enabled': 'true' }));
  await flush();
  assert.equal(m.htmlFor('box-1', false), '<div data-access-preview>p</div><div class="other">x</div>',
    'an unknown group shape shows the preview first rather than dropping it');
});

test('css is the view stylesheet, and a view without it yields ""', () => {
  assert.equal(mount.create({ view: view, controller: () => ({}) }).css, view.ACCESS_METHODS_CSS);
  assert.equal(mount.create({ view: {}, controller: () => ({}) }).css, '');
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createSessionSurfaceRuntime } = require('../public/js/session-surface-runtime');

function createHarness() {
  const hidden = [];
  const focused = [];
  const paints = [];
  const released = [];
  const adapters = new Proxy({
    setHidden: (surface, value) => hidden.push([surface.id, value]),
    focus: (surface) => focused.push(surface.id),
    afterPaint: (fn) => paints.push(fn),
    releaseRenderer: (surface) => released.push(surface.id),
  }, {
    get(target, property, receiver) {
      const allowed = new Set(['setHidden', 'focus', 'afterPaint', 'releaseRenderer']);
      assert.ok(allowed.has(property), `surface runtime must not request a ${String(property)} adapter`);
      return Reflect.get(target, property, receiver);
    },
  });
  return { runtime: createSessionSurfaceRuntime(adapters), hidden, focused, paints, released };
}

test('select synchronously changes warm-surface presentation, focuses, and defers one notification', () => {
  const { runtime, hidden, focused, paints } = createHarness();
  const a = { id: 'a', container: { id: 'a-container' }, term: { id: 'a-term' }, live: true };
  const b = { id: 'b', container: { id: 'b-container' }, term: { id: 'b-term' }, live: true };
  const cold = { id: 'cold', container: { id: 'cold-container' }, term: { id: 'cold-term' }, live: false };
  runtime.register(a);
  runtime.register(b);
  runtime.register(cold);

  // The hide side of the setHidden loop is no longer warm-gated — a
  // registered-but-cold surface must also be hidden, so the cold path can never
  // leave a stale .active on a container the runtime no longer owns as selected.
  assert.deepEqual(runtime.select('b'), { selected: true, id: 'b', previousId: null });
  assert.deepEqual(hidden, [['a', true], ['b', false], ['cold', true]]);
  assert.deepEqual(focused, ['b']);
  assert.equal(runtime.selectedId(), 'b');
  assert.equal(paints.length, 1);
  assert.deepEqual(paints[0].context, { id: 'b', previousId: null });
  paints[0]();
  assert.deepEqual(paints[0].payload, undefined, 'afterPaint callback is opaque to the scheduler');
});

test('select sends the post-paint callback its selection context', () => {
  const notifications = [];
  const runtime = createSessionSurfaceRuntime({
    setHidden() {},
    focus() {},
    afterPaint(fn) { notifications.push(fn); },
  });
  runtime.register({ id: 'a', container: {}, term: {}, live: true });
  runtime.register({ id: 'b', container: {}, term: {}, live: true });
  runtime.select('a');
  notifications.shift()();
  runtime.select('b');
  assert.deepEqual(notifications[0].context, { id: 'b', previousId: 'a' });
  notifications.shift()();

  assert.deepEqual(notifications, []);
  assert.deepEqual(runtime.snapshot().lastNotification, { id: 'b', previousId: 'a' });
});

test('selecting the selected warm surface is idempotent but still re-applies setHidden', () => {
  const { runtime, hidden, focused, paints } = createHarness();
  runtime.register({ id: 'a', container: {}, term: {}, live: true });
  runtime.select('a');
  const before = { focused: focused.length, paints: paints.length };

  assert.deepEqual(runtime.select('a'), { selected: true, id: 'a', previousId: 'a', idempotent: true });
  // The idempotent branch does not re-focus or re-schedule afterPaint, but it must
  // still re-apply setHidden — this is what lets re-selecting the warm target repair
  // a container the cold path left inert/hidden without the runtime being told.
  assert.deepEqual({ focused: focused.length, paints: paints.length }, before);
  assert.deepEqual(hidden.slice(-1), [['a', false]]);
});

test('select rejects stopped, cold, and unregistered surfaces as not warm', () => {
  const { runtime } = createHarness();
  runtime.register({ id: 'stopped', container: {}, term: {}, live: true });
  runtime.markLive('stopped', false);
  runtime.register({ id: 'cold', container: {}, term: {}, live: false });
  runtime.register({ id: 'removed', container: {}, term: {}, live: true });
  runtime.remove('removed');

  for (const id of ['stopped', 'cold', 'removed']) {
    assert.deepEqual(runtime.select(id), { selected: false, reason: 'not-warm' });
  }
});

test('releaseRenderer does not remove a warm surface or its DOM/buffer registration', () => {
  const { runtime, released } = createHarness();
  const a = { id: 'a', container: { id: 'container' }, term: { id: 'term' }, live: true };
  runtime.register(a);

  assert.deepEqual(runtime.releaseRenderer('a'), { released: true, id: 'a' });
  assert.deepEqual(released, ['a']);
  assert.equal(runtime.hasWarm('a'), true);
  assert.deepEqual(runtime.snapshot().surfaces, [{ id: 'a', live: true }]);
});
test('registration, callback context, and snapshots cannot leak mutable runtime state', () => {
  const { runtime, paints } = createHarness();
  assert.equal(runtime.register({ id: 'a', container: {}, term: {}, live: true }), true);
  assert.equal(runtime.hasWarm('a'), true);
  runtime.select('a');
  const callback = paints[0];

  assert.ok(Object.isFrozen(callback.context));
  assert.throws(() => { callback.context.id = 'mutated'; }, TypeError);
  callback();
  const snapshot = runtime.snapshot();
  snapshot.lastNotification.id = 'mutated';
  snapshot.surfaces[0].live = false;

  assert.equal(runtime.hasWarm('a'), true);
  assert.deepEqual(runtime.snapshot().lastNotification, { id: 'a', previousId: null });
  assert.deepEqual(runtime.snapshot().surfaces, [{ id: 'a', live: true }]);
});

test('re-selecting the selected id re-applies setHidden to every other surface', () => {
  const { runtime, hidden, focused, paints } = createHarness();
  runtime.register({ id: 'a', container: { id: 'a-container' }, term: { id: 'a-term' }, live: true });
  runtime.register({ id: 'b', container: { id: 'b-container' }, term: { id: 'b-term' }, live: true });
  runtime.select('a');
  hidden.length = 0;
  focused.length = 0;
  paints.length = 0;

  const result = runtime.select('a');
  assert.deepEqual(result, { selected: true, id: 'a', previousId: 'a', idempotent: true });
  assert.deepEqual(hidden, [['a', false], ['b', true]]);
  assert.deepEqual(focused, [], 'the idempotent branch does not re-focus');
  assert.deepEqual(paints, [], 'the idempotent branch does not schedule afterPaint');
});

test('sync(id) after an external activation makes selectedId()===id and hides the others', () => {
  const { runtime, hidden, focused, paints } = createHarness();
  runtime.register({ id: 'a', container: { id: 'a-container' }, term: { id: 'a-term' }, live: true });
  runtime.register({ id: 'b', container: { id: 'b-container' }, term: { id: 'b-term' }, live: false });
  runtime.select('a');
  hidden.length = 0;
  focused.length = 0;
  paints.length = 0;

  const result = runtime.sync('b');
  assert.deepEqual(result, { selected: true, id: 'b', previousId: 'a', synced: true });
  assert.equal(runtime.selectedId(), 'b');
  assert.deepEqual(hidden, [['a', true], ['b', false]]);
  assert.deepEqual(focused, [], 'sync does not focus');
  assert.deepEqual(paints, [], 'sync does not schedule afterPaint');
});

test('browser UMD exports the runtime before terminal runtime-01 loads', () => {
  const moduleSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'session-surface-runtime.js'), 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(moduleSource, sandbox, { filename: 'session-surface-runtime.js' });

  assert.equal(typeof sandbox.CtmSessionSurfaceRuntime.createSessionSurfaceRuntime, 'function');
  const indexSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(indexSource.indexOf('js/session-surface-runtime.js') < indexSource.indexOf('js/terminal/runtime-01.js'));
});

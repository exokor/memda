'use strict';

// The shell's generation guard.
// Deterministic — no timers, no sleeps. Uses tests/helpers/mr-dom-shim.js
// unchanged.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaShell = require('../public/js/memda/shell.js');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('a stale async write from a previous view is dropped', async () => {
  const root = document.createElement('div');

  let resolveSlow;
  const slowDeferred = new Promise((resolve) => { resolveSlow = resolve; });
  let slowUnmounts = 0;
  let slowCtx = null;

  const slowView = {
    id: 'slow',
    title: 'Slow',
    mount(container, ctx) {
      slowCtx = ctx;
      slowDeferred.then(() => {
        if (!ctx.isCurrent()) return;
        container.textContent = 'SLOW';
      });
      return { unmount() { slowUnmounts += 1; } };
    },
  };
  let fastUnmounts = 0;
  const fastView = {
    id: 'fast',
    title: 'Fast',
    mount(container) {
      container.textContent = 'FAST';
      return { unmount() { fastUnmounts += 1; } };
    },
  };

  const shell = MemdaShell.create({
    root,
    api: {},
    surface: 'desktop',
    views: [slowView, fastView],
    initialView: 'slow',
  });

  const body = root.querySelector('.memda-body');
  assert.ok(body, 'shell created a .memda-body host');
  assert.equal(body.textContent, '', 'slow has not written before its await resolves');

  // Navigate away before the slow fetch resolves.
  shell.show('fast');
  assert.equal(body.textContent, 'FAST');

  // Now resolve the stale promise; its write must be dropped.
  resolveSlow();
  await flush();

  assert.equal(body.textContent, 'FAST', 'body still shows the current view');
  assert.ok(!body.textContent.includes('SLOW'), 'stale write never lands');
  assert.equal(slowCtx.signal.aborted, true, 'previous view signal was aborted');
  assert.equal(slowUnmounts, 1, 'previous view unmounted exactly once');
  assert.equal(fastUnmounts, 0, 'current view is still mounted');
});

test('shell.current() reflects the active view and params', () => {
  const root = document.createElement('div');
  const mk = (id) => ({ id, title: id, mount() { return { unmount() {} }; } });
  const shell = MemdaShell.create({
    root,
    api: {},
    views: [mk('chat'), mk('jobs')],
    initialView: 'chat',
  });
  assert.deepEqual(shell.current(), { viewId: 'chat', params: {} });
  shell.show('jobs', { filter: 'open' });
  assert.deepEqual(shell.current(), { viewId: 'jobs', params: { filter: 'open' } });
});

test('ctx exposes api, surface and navigate; navigate re-enters show()', () => {
  const root = document.createElement('div');
  const api = { marker: true };
  let seen = null;
  const a = {
    id: 'a',
    title: 'A',
    mount(container, ctx) {
      seen = ctx;
      return { unmount() {} };
    },
  };
  const b = { id: 'b', title: 'B', mount() { return { unmount() {} }; } };
  const shell = MemdaShell.create({ root, api, surface: 'phone', views: [a, b], initialView: 'a' });

  assert.equal(seen.api, api);
  assert.equal(seen.surface, 'phone');
  assert.equal(seen.signal instanceof AbortSignal, true);
  seen.navigate('b');
  assert.deepEqual(shell.current(), { viewId: 'b', params: {} });
});

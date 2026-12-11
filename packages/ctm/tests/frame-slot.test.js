'use strict';

// The per-owner
// animation-frame slot primitive. A fake rAF holds callbacks (a hidden page never runs them).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '../public/js/core/frame-slot.js'), 'utf8');
const load = new Function(
  'requestAnimationFrame', 'cancelAnimationFrame',
  `${SOURCE}\nreturn { requestOwnerFrame, cancelOwnerFrame };`,
);

function makeEnv() {
  const queue = [];
  const cancelled = [];
  let nextId = 0;
  const raf = (fn) => { nextId += 1; queue.push({ id: nextId, fn }); return nextId; };
  const caf = (id) => {
    cancelled.push(id);
    const i = queue.findIndex((e) => e.id === id);
    if (i >= 0) queue.splice(i, 1);
  };
  const flush = () => {
    const batch = queue.splice(0, queue.length);
    for (const e of batch) e.fn();
  };
  return { api: load(raf, caf), queue, cancelled, flush };
}

test('100 requests on one owner queue one handle; latest wins; slot cleared', () => {
  const { api, queue, flush } = makeEnv();
  const owner = {};
  const ran = [];
  for (let i = 0; i < 100; i += 1) api.requestOwnerFrame(owner, 'slotRaf', () => ran.push(i));
  assert.equal(queue.length, 1);
  flush();
  assert.deepEqual(ran, [99]);
  assert.equal(owner.slotRaf, 0);
  assert.equal(owner.slotRafFn, null);
});

test('frames:2 runs on the second flush only', () => {
  const { api, flush } = makeEnv();
  const owner = {};
  let ran = 0;
  api.requestOwnerFrame(owner, 'slotRaf', () => { ran += 1; }, { frames: 2 });
  flush();
  assert.equal(ran, 0);
  assert.ok(owner.slotRaf, 'slot holds a handle between the two frames');
  flush();
  assert.equal(ran, 1);
  assert.equal(owner.slotRaf, 0);
});

test('cancelOwnerFrame between frames prevents the callback', () => {
  const { api, cancelled, flush } = makeEnv();
  const owner = {};
  let ran = 0;
  api.requestOwnerFrame(owner, 'slotRaf', () => { ran += 1; }, { frames: 2 });
  flush();
  const inner = owner.slotRaf;
  assert.equal(api.cancelOwnerFrame(owner, 'slotRaf'), true);
  assert.deepEqual(cancelled, [inner]);
  flush();
  assert.equal(ran, 0);
  assert.equal(api.cancelOwnerFrame(owner, 'slotRaf'), false);
});

test('a request made inside the callback queues a new handle', () => {
  const { api, queue, flush } = makeEnv();
  const owner = {};
  const ran = [];
  api.requestOwnerFrame(owner, 'slotRaf', () => {
    ran.push('a');
    api.requestOwnerFrame(owner, 'slotRaf', () => ran.push('b'));
  });
  flush();
  assert.deepEqual(ran, ['a']);
  assert.equal(queue.length, 1);
  flush();
  assert.deepEqual(ran, ['a', 'b']);
});

test('invalid owner or callback returns 0 and queues nothing', () => {
  const { api, queue } = makeEnv();
  assert.equal(api.requestOwnerFrame(null, 'x', () => {}), 0);
  assert.equal(api.requestOwnerFrame({}, 'x', 'not a fn'), 0);
  assert.equal(queue.length, 0);
});

test('different owners with the same slotKey do not share a slot', () => {
  const { api, queue } = makeEnv();
  api.requestOwnerFrame({}, 'slotRaf', () => {});
  api.requestOwnerFrame({}, 'slotRaf', () => {});
  assert.equal(queue.length, 2);
});

test('different slotKeys on one owner do not share a slot', () => {
  const { api, queue } = makeEnv();
  const owner = {};
  api.requestOwnerFrame(owner, 'aRaf', () => {});
  api.requestOwnerFrame(owner, 'bRaf', () => {});
  assert.equal(queue.length, 2);
});

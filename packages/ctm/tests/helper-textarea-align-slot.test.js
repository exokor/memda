'use strict';

// One pending helper-textarea align frame per session.
// `_requestHelperTextareaAlign` replaced 14 bare
// `requestAnimationFrame(() => _alignXtermHelperTextareaToViewport(s))` sites. A hidden page
// never runs animation frames, so bare sites pile up callbacks until wake.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const html = readDashboardClientSource(root);
const frameSlotSource = fs.readFileSync(path.join(root, 'public/js/core/frame-slot.js'), 'utf8');
const alignSource = extractFunctionSource(html, '_requestHelperTextareaAlign', { kind: 'function' }).text;

const load = new Function(
  'requestAnimationFrame',
  'cancelAnimationFrame',
  '_alignXtermHelperTextareaToViewport',
  `${frameSlotSource}
${alignSource}
return _requestHelperTextareaAlign;`,
);

function harness() {
  const held = [];
  const alignCalls = [];
  let id = 0;
  const request = load(
    fn => { id += 1; held.push(fn); return id; },
    () => {},
    target => { alignCalls.push(target); },
  );
  return {
    request,
    held,
    alignCalls,
    flush() {
      const pending = held.splice(0, held.length);
      for (const fn of pending) fn();
      return pending.length;
    },
  };
}

test('200 requests on one session queue one frame and align once', () => {
  const h = harness();
  const s = {};
  for (let i = 0; i < 200; i += 1) h.request(s);
  assert.equal(h.held.length, 1);
  h.flush();
  assert.equal(h.alignCalls.length, 1);
  assert.equal(h.alignCalls[0], s);
  h.request(s);
  assert.equal(h.held.length, 1, 'slot is free again after the frame ran');
});

test('two sessions get independent slots', () => {
  const h = harness();
  const a = {};
  const b = {};
  h.request(a); h.request(b); h.request(a); h.request(b);
  assert.equal(h.held.length, 2);
  h.flush();
  assert.deepEqual(h.alignCalls, [a, b]);
});

test('no bare align rAF remains in index.html or terminal runtime modules', () => {
  const needle = 'requestAnimationFrame(() => _alignXtermHelperTextareaToViewport';
  const dir = path.join(root, 'public/js/terminal');
  const files = [path.join(root, 'public/index.html')]
    .concat(fs.readdirSync(dir).filter(f => f.endsWith('.js')).map(f => path.join(dir, f)));
  for (const f of files) {
    const n = fs.readFileSync(f, 'utf8').split(needle).length - 1;
    assert.equal(n, 0, `${path.relative(root, f)} has ${n} bare align frame(s)`);
  }
});

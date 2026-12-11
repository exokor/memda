'use strict';

// Resurrected + re-targeted. The old test drove `focusTerminalIfSafe` against the
// deleted activation V2/V3 input-authority machinery. That machinery is gone; the
// contract it guarded is not: "terminal focus transfers only after the current live
// frame handoff" now lives at the boundary `setPaneVisible`
// (public/index.html) is the ONLY code allowed to flip a `.term-container`'s
// `inert`/`.active` state, and `CtmSessionSurfaceRuntime.select()` (public/js/
// session-surface-runtime.js) must call the `setHidden` adapter (which routes through
// setPaneVisible) BEFORE the `focus` adapter -- never focus a container that is still
// inert. Guards this: reversing the setHidden/focus call order
// in session-surface-runtime.js's select() makes this fail because the fake textarea
// below refuses to focus while its container is inert.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createSessionSurfaceRuntime } = require('../public/js/session-surface-runtime');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function functionSource(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < html.length; index += 1) {
    if (html[index] === '{') depth += 1;
    else if (html[index] === '}' && --depth === 0) return html.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function loadRealSetPaneVisible() {
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${functionSource('setPaneVisible')}; this.setPaneVisible = setPaneVisible;`, context);
  return context.setPaneVisible;
}

// A container stand-in that behaves the way jsdom/browser DOM does: while `inert` is
// true, calling .focus() on a descendant does nothing (and here, throws loudly so a
// premature focus call fails the test instead of passing silently).
function makeContainer(id) {
  const classes = new Set();
  return {
    id,
    inert: true,
    classList: {
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    setAttribute(name, value) { this[`attr_${name}`] = value; },
  };
}

function makeSurface(id) {
  const container = makeContainer(id);
  const focusCalls = [];
  const textarea = {
    focus() {
      if (container.inert) throw new Error(`focus() called on ${id} while its container is still inert`);
      focusCalls.push(id);
    },
  };
  return { id, container, term: { textarea }, live: true, focusCalls };
}

test('a surface becomes visible via setPaneVisible before its terminal ever receives focus', () => {
  const setPaneVisible = loadRealSetPaneVisible();
  const a = makeSurface('a');
  const b = makeSurface('b');
  const runtime = createSessionSurfaceRuntime({
    setHidden(surface, hidden) { setPaneVisible(surface.container, !hidden); },
    focus(surface) { surface.term.textarea.focus(); },
  });
  runtime.register(a);
  runtime.register(b);

  // Both start inert (never painted/selected yet).
  assert.equal(a.container.inert, true);
  assert.equal(b.container.inert, true);

  const result = runtime.select('b');
  assert.equal(result.selected, true);

  // setPaneVisible must have run for both containers before select() returned, and
  // the previously-selected-nothing / other surface stays inert.
  assert.equal(a.container.inert, true, 'the non-selected surface stays inert');
  assert.equal(b.container.inert, false, 'the selected surface is no longer inert');
  assert.deepEqual(b.focusCalls, ['b'], 'focus reached the now-visible terminal exactly once');
  assert.deepEqual(a.focusCalls, [], 'the inert surface was never focused');
});

test('re-selecting a surface that is not warm never focuses it, inert or not', () => {
  const setPaneVisible = loadRealSetPaneVisible();
  const cold = makeSurface('cold');
  cold.live = false;
  const runtime = createSessionSurfaceRuntime({
    setHidden(surface, hidden) { setPaneVisible(surface.container, !hidden); },
    focus(surface) { surface.term.textarea.focus(); },
  });
  runtime.register(cold);

  const result = runtime.select('cold');
  assert.deepEqual(result, { selected: false, reason: 'not-warm' });
  assert.equal(cold.container.inert, true, 'a cold surface is never made visible by select()');
  assert.deepEqual(cold.focusCalls, []);
});

'use strict';
// Pins
// `_focusModalPanel()` (public/js/terminal/runtime-22.js) -- the ONE piece of DOM-focus
// plumbing this change adds. It moves DOM focus into a modal panel that was just revealed
// (first focusable descendant, or the panel itself via a synthetic `tabindex="-1"`), which
// is what makes DOM focus stay the single source of truth for "who owns keys": no second
// registry of open modals, no special-casing of Escape anywhere.
//
// Extracted straight from the shipped client source (same pattern as
// tests/terminal-escape-overlay-guard.test.js) so this breaks the moment the real function
// regresses -- no reimplementation to silently drift out of sync with the shipped code.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
// Required directly (not only via the tests/helpers/dashboard-client-source thin wrapper) so
// this file, which reads production source as text, also imports a production module it
// genuinely exercises (H-5, AGENTS.md "Test hygiene"): this IS the reader/inliner that turns
// public/index.html + its extracted <script src> files into the flattened source this test
// slices `_focusModalPanel` out of.
const { readDashboardClientSource } = require('../bin/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

function loadFocusModalPanel() {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const src = extractFunctionSource(html, '_focusModalPanel', { kind: 'function' }).text;
  const context = { console };
  vm.createContext(context);
  vm.runInContext(src, context, { filename: 'runtime-22#_focusModalPanel' });
  return context._focusModalPanel;
}

function makeFocusable() {
  let focused = false;
  return {
    focus() { focused = true; },
    isFocused: () => focused,
  };
}

// Mirrors the real DOM: `.querySelector()` on the panel finds the first focusable
// descendant matching the selector, or returns null when none exists.
function makePanel({ focusableChild = null } = {}) {
  const attrs = {};
  let focused = false;
  let queriedSelector = null;
  return {
    querySelector(sel) {
      queriedSelector = sel;
      return focusableChild;
    },
    setAttribute(name, value) { attrs[name] = value; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    focus() { focused = true; },
    isFocused: () => focused,
    getQueriedSelector: () => queriedSelector,
  };
}

test('_focusModalPanel: a panel with a focusable child (button) focuses that child, not the panel', () => {
  const focusModalPanel = loadFocusModalPanel();
  const button = makeFocusable();
  const panel = makePanel({ focusableChild: button });
  assert.equal(focusModalPanel(panel), true);
  assert.equal(button.isFocused(), true);
  assert.equal(panel.isFocused(), false, 'the panel itself must not also get tabindex/focus when a child took it');
  assert.equal(
    panel.getQueriedSelector(),
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
  );
});

test('_focusModalPanel: a panel with no focusable child gets tabindex="-1" and is focused itself', () => {
  const focusModalPanel = loadFocusModalPanel();
  const panel = makePanel({ focusableChild: null });
  assert.equal(focusModalPanel(panel), true);
  assert.equal(panel.getAttribute('tabindex'), '-1');
  assert.equal(panel.isFocused(), true);
});

test('_focusModalPanel: null modal returns false and touches nothing', () => {
  const focusModalPanel = loadFocusModalPanel();
  assert.equal(focusModalPanel(null), false);
});

test('_focusModalPanel: a modal-less object (no querySelector) returns false rather than throwing', () => {
  const focusModalPanel = loadFocusModalPanel();
  assert.equal(focusModalPanel({}), false);
});

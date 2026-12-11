'use strict';

// The terminal
// context menu, the clipboard-read rejection toast and the local-echo overlay font.
//
// Three of the four sites live in code a Node test cannot load wholesale: the terminal right-click
// listener and the tab-menu clamp are inside index.html's frozen `createTerminal`, and the
// `{clipboard}` preview read is inside prompts.js's DOMContentLoaded closure. So this file
//   * slices `clampMenuToViewport` out of index.html and RUNS it against stubbed sizes;
//   * loads clean-copy-wire.js in a vm and RUNS its item-list builder;
//   * slices each readText reject callback out of its file and RUNS it with a rejecting promise
//     outcome and a stubbed toast/navigator;
//   * reads the shared mono token out of app.css.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const PROMPTS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'prompts.js'), 'utf8');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public', 'css', 'app.css'), 'utf8');
const CLEAN_COPY_WIRE = path.join(ROOT, 'public', 'js', 'terminal', 'clean-copy-wire.js');

// The established index.html extractor (see tests/client-fs-path.test.js).
function extractIndexFunction(name) {
  const start = INDEX_SOURCE.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} is defined in public/index.html`);
  let depth = 0;
  for (let i = INDEX_SOURCE.indexOf('{', start); i < INDEX_SOURCE.length; i += 1) {
    if (INDEX_SOURCE[i] === '{') depth += 1;
    else if (INDEX_SOURCE[i] === '}' && --depth === 0) return INDEX_SOURCE.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces in ${name}`);
}

// ============================================================================================
// One clamp, run for real against stubbed sizes
// ============================================================================================

function clampFor({ innerWidth, innerHeight, offsetWidth, offsetHeight, x, y }) {
  const menu = { offsetWidth, offsetHeight, style: {} };
  const sandbox = { window: { innerWidth, innerHeight } };
  vm.createContext(sandbox);
  new vm.Script(extractIndexFunction('clampMenuToViewport'), { filename: 'index.html#clampMenuToViewport' })
    .runInContext(sandbox);
  assert.equal(typeof sandbox.clampMenuToViewport, 'function', 'clampMenuToViewport is reachable');
  sandbox.clampMenuToViewport(menu, x, y);
  return { left: parseFloat(menu.style.left), top: parseFloat(menu.style.top), menu };
}

describe('clampMenuToViewport keeps every menu on screen', () => {
  test('a click at the bottom-right corner (innerWidth-5, innerHeight-5) yields a fully on-screen menu', () => {
    const innerWidth = 1000;
    const innerHeight = 800;
    const offsetWidth = 220;
    const offsetHeight = 180;
    const { left, top } = clampFor({
      innerWidth, innerHeight, offsetWidth, offsetHeight, x: innerWidth - 5, y: innerHeight - 5,
    });
    assert.ok(Number.isFinite(left) && Number.isFinite(top), 'both axes are positioned');
    assert.ok(left >= 0 && left + offsetWidth <= innerWidth, `menu right edge stays inside: left=${left}`);
    assert.ok(top >= 0 && top + offsetHeight <= innerHeight, `menu bottom edge stays inside: top=${top}`);
    assert.equal(left, innerWidth - offsetWidth - 4, 'shifted left by exactly the 4px margin');
    assert.equal(top, innerHeight - offsetHeight - 4, 'shifted up by exactly the 4px margin');
  });

  test('a menu taller than the viewport sits at top 4 (never pushed off the top)', () => {
    const innerWidth = 1000;
    const innerHeight = 800;
    const { left, top } = clampFor({
      innerWidth, innerHeight, offsetWidth: 220, offsetHeight: 2000, x: innerWidth - 5, y: innerHeight - 5,
    });
    assert.equal(top, 4, 'a menu taller than the viewport pins to the top and scrolls inside itself');
    assert.equal(left, innerWidth - 220 - 4, 'the horizontal clamp is unaffected');
  });

  test('a menu that already fits is left exactly at the click point', () => {
    const { left, top } = clampFor({
      innerWidth: 1000, innerHeight: 800, offsetWidth: 120, offsetHeight: 60, x: 40, y: 90,
    });
    assert.equal(left, 40);
    assert.equal(top, 90);
  });

  test('both menus go through the one helper, and the tab menu keeps the rule', () => {
    assert.equal((INDEX_SOURCE.match(/function clampMenuToViewport\(/g) || []).length, 1,
      'exactly one clampMenuToViewport is defined');
    const calls = INDEX_SOURCE.match(/clampMenuToViewport\(menu, e\.clientX, e\.clientY\)/g) || [];
    assert.equal(calls.length, 2, 'the terminal menu and the tab menu both call it');
    // The terminal menu must be in the document before it is measured.
    const appendAt = INDEX_SOURCE.indexOf('document.body.appendChild(menu);\n    clampMenuToViewport(menu, e.clientX, e.clientY);');
    assert.ok(appendAt > 0, 'the terminal menu is appended before clampMenuToViewport measures it');
    assert.match(extractIndexFunction('clampMenuToViewport'),
      /if \(y \+ mh > window\.innerHeight\) y = Math\.max\(4, window\.innerHeight - mh - 4\);/,
      'the tab menu\'s rule (never above the top) is preserved in the shared helper');
  });
});

// ============================================================================================
// The item-list builder, run in a vm over the real clean-copy-wire.js
// ============================================================================================

function loadCleanCopyWire(extra = {}) {
  const root = Object.assign({
    console,
    localStorage: { getItem: () => '1', setItem: () => {} },
  }, extra);
  vm.createContext(root);
  new vm.Script(fs.readFileSync(CLEAN_COPY_WIRE, 'utf8'), { filename: 'clean-copy-wire.js' }).runInContext(root);
  return root;
}

describe('Paste leads the menu when there is no selection', () => {
  test('with no selection Paste is the FIRST item, and every other item is unchanged', () => {
    const wire = loadCleanCopyWire();
    const items = wire.terminalContextMenuItems({ hasSelection: () => false }, 'sess-1', { clientX: 0, clientY: 0 });
    assert.equal(items[0].action, 'paste', 'Paste is the first item');
    assert.equal(items[0].label, 'Paste');
    assert.equal(items[0].enabled, true);
    assert.deepEqual(items.map((it) => it.action), [
      'paste', 'copy', 'copy-as-shown', 'copy-as-markdown', 'copy-reply',
      'select-all', 'copy-image-paths', 'copy-image-urls',
    ], 'every item is present exactly once');
    const copyItems = items.filter((it) => it.action.startsWith('copy') && it.action !== 'copy-image-paths' && it.action !== 'copy-image-urls');
    assert.ok(copyItems.every((it) => it.enabled === false), 'with no selection the copy items stay disabled');
  });

  test('with a selection the order is exactly today\'s (clean-copy items first, Paste 6th of 8)', () => {
    const wire = loadCleanCopyWire();
    const items = wire.terminalContextMenuItems({ hasSelection: () => true }, 'sess-2', { clientX: 0, clientY: 0 });
    assert.deepEqual(items.map((it) => it.action), [
      'copy', 'copy-as-shown', 'copy-as-markdown', 'copy-reply',
      'select-all', 'paste', 'copy-image-paths', 'copy-image-urls',
    ]);
    assert.equal(items[5].action, 'paste', 'Paste is still item 6 of 8 when something is selected');
  });

  test('the rendered html carries one .term-ctx-item per entry, in the same order', () => {
    const wire = loadCleanCopyWire();
    const html = wire.terminalContextMenuHtml({ hasSelection: () => false }, 'sess-3', { clientX: 0, clientY: 0 });
    const actions = [...html.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(actions[0], 'paste', 'Paste renders first');
    assert.equal(actions.length, 8, 'the whole menu renders');
  });
});

// ============================================================================================
// A readText rejection warns and toasts the native chord
// ============================================================================================

// Slice the `(err) => { ... }` reject callback whose body starts with `marker`.
function extractRejectCallback(source, marker) {
  const at = source.indexOf(marker);
  assert.ok(at > 0, `the reject handler is present: ${marker}`);
  const paren = source.lastIndexOf('(', at);
  let depth = 0;
  for (let i = source.indexOf('{', at); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(paren, i + 1);
  }
  throw new Error('unbalanced braces in the reject callback');
}

function runRejectHandler(source, marker) {
  const cbSource = extractRejectCallback(source, marker);
  const warns = [];
  const toasts = [];
  const sandbox = {
    console: { warn: (...args) => warns.push(args) },
    toast: (...args) => toasts.push(args),
    CtmClientPlatform: { chordLabel: (spec) => (spec === 'Mod+V' ? 'Ctrl+V' : spec) },
  };
  vm.createContext(sandbox);
  new vm.Script(`globalThis.__reject = ${cbSource};`, { filename: marker.slice(0, 24) }).runInContext(sandbox);
  sandbox.__reject(new Error('read blocked'));
  return { warns, toasts };
}

describe('a blocked clipboard read is never silent', () => {
  test('the terminal menu Paste rejection warns and toasts the Mod+V chord', () => {
    const { warns, toasts } = runRejectHandler(INDEX_SOURCE, "(err) => { console.warn('[terminal] menu paste:");
    assert.equal(warns.length, 1, 'the error is console.warn\'ed');
    assert.equal(toasts.length, 1, 'exactly one toast is shown');
    assert.equal(toasts[0][0], 'Clipboard read was blocked — press Ctrl+V to paste');
    assert.deepEqual(toasts[0][1], { type: 'info', duration: 2200 }, 'same argument shape as the canReadClipboard branch');
  });

  test('the prompts {clipboard} preview rejection warns and toasts the Mod+V chord', () => {
    const { warns, toasts } = runRejectHandler(PROMPTS_SOURCE, "(err) => { console.warn('[prompts] {clipboard}");
    assert.equal(warns.length, 1, 'the error is console.warn\'ed');
    assert.equal(toasts.length, 1, 'exactly one toast is shown');
    assert.equal(toasts[0][0], 'Clipboard read was blocked — press Ctrl+V to paste');
    assert.deepEqual(toasts[0][1], { type: 'info', duration: 2200 });
  });

  test('no silent `.catch(() => {})` remains on either readText chain', () => {
    const assertNotSilent = (source, marker, label) => {
      const at = source.indexOf(marker);
      assert.ok(at > 0, `${label}: the readText chain is present`);
      const rest = source.slice(at);
      const catchAt = rest.indexOf('.catch(');
      assert.ok(catchAt > 0 && catchAt < 600, `${label}: the chain has a nearby .catch`);
      assert.notEqual(rest.slice(catchAt, catchAt + 15), '.catch(() => {})', `${label}: the rejection is no longer swallowed`);
    };
    assertNotSilent(INDEX_SOURCE, 'navigator.clipboard.readText().then(text => {', 'index.html terminal menu');
    assertNotSilent(PROMPTS_SOURCE, 'navigator.clipboard.readText().then(t => {', 'prompts.js {clipboard} preview');
  });
});

// ============================================================================================
// The shared mono token
// ============================================================================================
// The echo removal deleted the local-echo
// overlay and with it the `.ctm-local-echo-overlay` rule this test used to read; the token the
// rule referenced is unchanged, so only the rule-shaped half of it went away.

describe('the shared mono token', () => {
  test('--ctm-mono is defined on :root as the one mono stack', () => {
    assert.match(APP_CSS, /--ctm-mono:\s*'SF Mono', ui-monospace/, '--ctm-mono is still defined on :root');
  });
});

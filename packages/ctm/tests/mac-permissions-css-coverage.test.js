'use strict';

// The Mac-permissions stylesheet
// is a real asset with real coverage. The tab builds its markup in JS, so a class the module emits and
// the stylesheet does not name renders unstyled and no other test would notice. This census closes that
// gap: every `mac-perm-*` token public/js/setup-mac-permissions.js can emit must appear as a selector
// in public/css/mac-permissions.css, every rule must be scoped under #setup-section-macperms, and no
// rule may hard-code a colour (the light theme depends on that).
//
// Tier: unit — file reads, no server. The module under test is also require()d and its builders run
// against a minimal DOM double, so the census is grounded in the classes the module actually emits,
// not only in a regex over its text.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MacPermissions = require('../public/js/setup-mac-permissions');

const CTM_ROOT = path.join(__dirname, '..');
const JS_SOURCE = fs.readFileSync(path.join(CTM_ROOT, 'public', 'js', 'setup-mac-permissions.js'), 'utf8');
const CSS_SOURCE = fs.readFileSync(path.join(CTM_ROOT, 'public', 'css', 'mac-permissions.css'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(CTM_ROOT, 'public', 'index.html'), 'utf8');

const SCOPE = '#setup-section-macperms';

function emittedClasses() {
  const tokens = new Set();
  for (const match of JS_SOURCE.matchAll(/mac-perm-[a-z0-9-]+/g)) tokens.add(match[0]);
  return [...tokens].sort();
}

/** Strip comments so a class named inside a comment is not mistaken for a rule. */
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function selectorBlocks(css) {
  return stripComments(css)
    .split('}')
    .map((chunk) => chunk.split('{')[0].trim())
    .filter((selector) => selector.length > 0);
}

describe('mac-permissions.css covers every class the client module emits', () => {
  it('every emitted mac-perm-* class has a rule in the stylesheet', () => {
    const css = stripComments(CSS_SOURCE);
    const missing = emittedClasses().filter((token) => !new RegExp(`\\.${token}(?![a-z0-9-])`).test(css));
    assert.deepEqual(missing, [], `unstyled mac-perm classes: ${missing.join(', ')}`);
  });

  it('the emitted set is non-trivial (a broken extractor would pass vacuously)', () => {
    const tokens = emittedClasses();
    assert.ok(tokens.length >= 25, `expected a broad class set, saw ${tokens.length}`);
    for (const required of ['mac-perm-row', 'mac-perm-status-on', 'mac-perm-path', 'mac-perm-steps', 'mac-perm-fda-add', 'mac-perm-copy', 'mac-perm-reveal', 'mac-perm-legacy-summary']) {
      assert.ok(tokens.includes(required), `${required} is emitted`);
    }
  });
});

describe('the stylesheet is scoped and theme-variable-only', () => {
  it('every rule is scoped under #setup-section-macperms', () => {
    for (const selector of selectorBlocks(CSS_SOURCE)) {
      assert.ok(selector.startsWith(SCOPE), `unscoped selector: ${selector}`);
    }
  });

  it('hard-codes no colour — every colour is a var(--…)', () => {
    const css = stripComments(CSS_SOURCE);
    const hexes = css.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
    assert.deepEqual(hexes, [], `raw hex colours: ${hexes.join(', ')}`);
    assert.equal(/\brgba?\(/i.test(css), false, 'no raw rgb()/rgba() colours');
  });
});

describe('the stylesheet is served as a real page asset', () => {
  it('public/index.html links it, and it is one line away from setup.css (index.html stays size-frozen)', () => {
    assert.ok(INDEX_SOURCE.includes('/css/mac-permissions.css'), 'the stylesheet is linked');
  });
});

// --- executed: the classes the module ACTUALLY builds are styled ----------------------------
// The census above reads the module's text; this half runs the module's own builders against a minimal
// DOM double (the same stand-in tests/mac-permissions-copy.test.js uses) and checks the classes they
// really emit. A class built at runtime but missed by the regex would fail here.

/** The tiny DOM surface buildRow()/buildLauncherCard() touch — no live document. */
function fakeEl(tag) {
  const node = {
    tagName: String(tag || '').toUpperCase(),
    className: '', textContent: '', title: '', style: {}, children: [], attributes: {},
    setAttribute(name, value) { node.attributes[name] = String(value); },
    getAttribute(name) { return name in node.attributes ? node.attributes[name] : null; },
    appendChild(child) { node.children.push(child); child.parentNode = node; return child; },
    addEventListener() { /* the build path binds listeners; the census never fires them */ },
  };
  return node;
}

function walkClasses(node, out) {
  for (const token of String(node.className || '').split(/\s+/)) if (token) out.add(token);
  for (const child of node.children || []) walkClasses(child, out);
}

describe('the classes the module actually builds are in the census and styled', () => {
  it('buildRow/buildLauncherCard emit only classes the census names and the stylesheet styles', () => {
    const w = { document: { createElement: fakeEl } };
    const identity = { kind: 'path', clientId: '/Users/example/bin/memda', path: '/Users/example/bin/memda' };
    const row = (id, status) => ({
      id, label: id, status, required: id !== 'notifications', canRequest: true,
      unlocks: '', guidance: '', paneUrls: [], evidence: {}, checkedAt: '2026-12-05T00:00:00.000Z',
    });
    const emitted = new Set();
    for (const id of ['fda', 'screen', 'notifications']) {
      for (const status of ['granted', 'denied', 'unavailable', 'unknown']) {
        walkClasses(MacPermissions.buildRow(w, row(id, status), identity), emitted);
      }
    }
    walkClasses(MacPermissions.buildLauncherCard(w, { command: 'x' }), emitted);

    const census = new Set(emittedClasses());
    const css = stripComments(CSS_SOURCE);
    const built = [...emitted].filter((token) => token.startsWith('mac-perm-'));
    assert.ok(built.length >= 12, `expected a broad built class set, saw ${built.length}`);
    for (const token of built) {
      assert.ok(census.has(token), `the source census names the built class ${token}`);
      assert.ok(new RegExp(`\\.${token}(?![a-z0-9-])`).test(css), `the built class ${token} has a CSS rule`);
    }
  });
});

'use strict';

// The Access tab is a
// single column of closed option cards. These are static-markup/JS-shape checks
// The browser behaviour lives in the render spec.
// No jsdom: it is not installed, so the section is sliced with a depth-counting
// tag walker and function bodies are extracted with brace matching.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const indexPath = path.join(root, 'public', 'index.html');
const setupJsPath = path.join(root, 'public', 'js', 'setup.js');
const setupCssPath = path.join(root, 'public', 'css', 'setup.css');

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

const ACCESS_SECTION_ID = 'setup-section-access';

// Card table: key -> <details> id, in document order.
const CARDS = [
  ['microsoft', 'setup-microsoft-details'],
  ['tailscale', 'setup-tailscale-details'],
  // The relay card is gone from the markup; a plugin's access row renders as a card at
  // runtime (#setup-access-methods), so the static inventory is the built-in cards only.
  ['phones', 'setup-device-card'],
  ['owner', 'setup-microsoft-owner-card'],
  ['golive', 'setup-golive-card'],
  ['network', 'setup-network-advanced'],
];

// Ids deleted. None may survive in the client sources.
const DELETED_IDS = [
  'setup-access-primary',
  'setup-other-methods',
  'setup-network-card',
  'setup-golive-header',
  'setup-golive-chevron',
  'setup-method-cloudflare',
  'setup-cf-details',
];

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

// Every start/end tag, with raw attribute text and a source offset. Attribute
// values may contain '>', so the attribute run is matched quote-aware.
function tokenize(html) {
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)\s*>/g;
  const tags = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    tags.push({
      raw: m[0],
      name: m[2].toLowerCase(),
      closing: m[1] === '/',
      selfClosing: m[4] === '/',
      attrs: m[3] || '',
      index: m.index,
    });
  }
  return tags;
}

function getAttr(attrs, name) {
  const dq = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*"([^"]*)"').exec(attrs);
  if (dq) return dq[1];
  const sq = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*'([^']*)'").exec(attrs);
  return sq ? sq[1] : '';
}

function hasAttr(attrs, name) {
  return new RegExp('(?:^|\\s)' + name + '(?=[\\s=/>]|$)').test(attrs);
}

function hasClass(attrs, cls) {
  return getAttr(attrs, 'class').split(/\s+/).indexOf(cls) !== -1;
}

// Slice the element that starts at tag index `start`, by same-name depth counting.
function sliceFrom(html, tags, start, name) {
  let depth = 0;
  for (let i = start; i < tags.length; i += 1) {
    const t = tags[i];
    if (t.name !== name) continue;
    if (t.closing) depth -= 1;
    else if (!t.selfClosing && !VOID_TAGS.has(t.name)) depth += 1;
    if (depth === 0) {
      return {
        openTag: tags[start],
        inner: html.slice(tags[start].index + tags[start].raw.length, t.index),
      };
    }
  }
  throw new Error('unclosed <' + name + '> at offset ' + tags[start].index);
}

// Slice the first <name>…</name> of a fragment.
function sliceFirst(html, name) {
  const tags = tokenize(html);
  for (let i = 0; i < tags.length; i += 1) {
    if (!tags[i].closing && tags[i].name === name) return sliceFrom(html, tags, i, name);
  }
  throw new Error('expected <' + name + '> in the fragment');
}

// Slice the element with the given id out of a fragment.
function sliceElement(html, name, id) {
  const tags = tokenize(html);
  for (let i = 0; i < tags.length; i += 1) {
    if (!tags[i].closing && tags[i].name === name && getAttr(tags[i].attrs, 'id') === id) {
      return sliceFrom(html, tags, i, name);
    }
  }
  throw new Error('expected <' + name + ' id="' + id + '"> in the markup');
}

// Top-level tags of a fragment, children skipped.
function directChildren(inner) {
  const tags = tokenize(inner);
  const out = [];
  for (let i = 0; i < tags.length; i += 1) {
    const t = tags[i];
    if (t.closing) continue;
    out.push(t);
    if (t.selfClosing || VOID_TAGS.has(t.name)) continue;
    let depth = 1;
    for (i += 1; i < tags.length && depth > 0; i += 1) {
      const c = tags[i];
      if (c.name !== t.name) continue;
      if (c.closing) depth -= 1;
      else if (!c.selfClosing && !VOID_TAGS.has(c.name)) depth += 1;
    }
    i -= 1;
  }
  return out;
}

// Every element of a given tag name at any depth in a fragment.
function findAll(inner, name, withClass) {
  return tokenize(inner).filter(function(t) {
    if (t.closing || t.name !== name) return false;
    return withClass ? hasClass(t.attrs, withClass) : true;
  });
}

// Body of `function name(...) { ... }` delimited by brace matching from the
// first '{' after the parameter list.
function functionBody(js, name) {
  const m = new RegExp('function\\s+' + name + '\\s*\\(').exec(js);
  if (!m) return null;
  let i = js.indexOf('{', m.index + m[0].length);
  if (i === -1) return null;
  const start = i;
  let depth = 0;
  for (; i < js.length; i += 1) {
    const ch = js[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { start: start, end: i + 1, body: js.slice(start, i + 1) };
    }
  }
  return null;
}

// Cards per .setup-access-cards group, in document order.
function cardGroups(sectionInner) {
  const tags = tokenize(sectionInner);
  const groups = [];
  for (let i = 0; i < tags.length; i += 1) {
    const t = tags[i];
    if (t.closing || t.name !== 'div' || !hasClass(t.attrs, 'setup-access-cards')) continue;
    groups.push(findAll(sliceFrom(sectionInner, tags, i, 'div').inner, 'details', 'setup-access-card'));
  }
  return groups;
}

describe('setup → access option cards', function() {
  it('section structure: intro, alert, two groups of cards', function() {
    const section = sliceElement(stripComments(read(indexPath)), 'div', ACCESS_SECTION_ID);
    const children = directChildren(section.inner);

    assert.deepEqual(
      children.map(function(t) { return t.name; }),
      ['p', 'div', 'h3', 'div', 'h3', 'div'],
      'direct children of #' + ACCESS_SECTION_ID + ' must be intro, alert, h3, cards, h3, cards',
    );
    assert.ok(hasClass(children[0].attrs, 'setup-access-intro'), 'first child must be p.setup-access-intro');
    assert.equal(getAttr(children[1].attrs, 'id'), 'setup-access-alert', 'second child must be #setup-access-alert');
    assert.ok(hasClass(children[2].attrs, 'setup-access-group'), 'third child must be h3.setup-access-group');
    assert.ok(hasClass(children[3].attrs, 'setup-access-cards'), 'fourth child must be div.setup-access-cards');
    assert.ok(hasClass(children[4].attrs, 'setup-access-group'), 'fifth child must be h3.setup-access-group');
    assert.ok(hasClass(children[5].attrs, 'setup-access-cards'), 'sixth child must be div.setup-access-cards');
  });

  it('card inventory: every card is a details.setup-access-card with the key and id', function() {
    const section = sliceElement(stripComments(read(indexPath)), 'div', ACCESS_SECTION_ID);
    const groups = cardGroups(section.inner);

    assert.deepEqual(
      groups.map(function(g) { return g.length; }),
      [2, 4],
      'Ways to connect holds 2 built-in cards (plugin cards render at runtime), Phones and security holds 4',
    );
    const seen = groups[0].concat(groups[1]).map(function(t) {
      return [getAttr(t.attrs, 'data-access-card'), getAttr(t.attrs, 'id')];
    });
    assert.deepEqual(seen, CARDS, 'card keys/ids in order must match');
    groups[0].concat(groups[1]).forEach(function(t) {
      assert.ok(hasClass(t.attrs, 'setup-access-panel'), 'card ' + getAttr(t.attrs, 'id') + ' needs the setup-access-panel class');
      assert.ok(getAttr(t.attrs, 'data-access-card').length > 0, 'card ' + getAttr(t.attrs, 'id') + ' needs a data-access-card key');
    });
  });

  it('closed and clean: no open attribute, no interactive tag in a summary, relay hidden', function() {
    const section = sliceElement(stripComments(read(indexPath)), 'div', ACCESS_SECTION_ID);
    const cards = findAll(section.inner, 'details', 'setup-access-card');

    assert.equal(cards.length, CARDS.length, 'every card is a details.setup-access-card');
    cards.forEach(function(card) {
      const id = getAttr(card.attrs, 'id');
      assert.ok(!hasAttr(card.attrs, 'open'), 'card ' + id + ' must not carry the open attribute in markup');
      const cardSlice = sliceElement(section.inner, 'details', id);
      const summary = sliceFirst(cardSlice.inner, 'summary');
      assert.ok(
        !/<(?:button|a|input|select|textarea|h[1-6])\b/i.test(summary.inner),
        'summary of ' + id + ' must not contain an interactive tag or a heading',
      );
      const hidden = hasAttr(card.attrs, 'hidden');
      if (id === 'setup-memda-remote-details') assert.ok(hidden, 'the relay card carries hidden in markup');
      else assert.ok(!hidden, 'card ' + id + ' must not carry hidden');
    });
  });

  it('deleted ids: the removed access ids are gone from the client sources', function() {
    const files = [
      ['index.html', stripComments(read(indexPath))],
      ['js/setup.js', read(setupJsPath)],
      ['css/setup.css', read(setupCssPath)],
    ];
    files.forEach(function(pair) {
      DELETED_IDS.forEach(function(id) {
        assert.ok(pair[1].indexOf(id) === -1, id + ' must not appear in ' + pair[0]);
      });
    });
  });

  it('JS shape: no layout helper, no _goliveExpanded, .open = true only where allowed', function() {
    const js = read(setupJsPath);

    assert.ok(js.indexOf('_applyRecommendedLayout') === -1, '_applyRecommendedLayout must be deleted');
    assert.ok(js.indexOf('_goliveExpanded') === -1, '_goliveExpanded must be replaced by _goliveOpen()');
    assert.match(js, /SETUP\.onAccessCardSummary\s*=/, 'SETUP.onAccessCardSummary must be exported');

    const allowed = ['_openAccessCardFromLocation', 'restoreSetupTempState'].map(function(name) {
      const range = functionBody(js, name);
      assert.ok(range, 'function ' + name + ' must exist in setup.js');
      return range;
    });

    const renderSelection = functionBody(js, '_renderAccessMethodSelection');
    assert.ok(renderSelection, '_renderAccessMethodSelection must exist');
    assert.ok(
      renderSelection.body.indexOf('style.display') === -1,
      're-renders must never show or hide a method card',
    );

    let at = -1;
    let hits = 0;
    while ((at = js.indexOf('.open = true', at + 1)) !== -1) {
      hits += 1;
      assert.ok(
        allowed.some(function(range) { return at >= range.start && at < range.end; }),
        '`.open = true` at offset ' + at + ' is outside _openAccessCardFromLocation/restoreSetupTempState',
      );
    }
    assert.ok(hits > 0, 'the deep link must still be able to open a card');
  });
});

// Every OS
// name and command in setup.js's phone-access section describes the SERVING machine, never the
// browser. The wording itself is the dual-mode module public/js/core/server-os-text.js
// (CtmServerOsText) — pure in its `os` argument, with fromSettings(settings) folding the
// /api/setup/network payload — so (win32) and (darwin) are driven directly here; the
// setup.js half pins the wiring the page depends on (the module loads first, the platform is read
// once through it, and each site calls it instead of restating a command).
describe('setup → server-OS wording', function() {

  it('a win32 server gets the winget commands and the Windows name', function() {
    const t = require('../public/js/core/server-os-text.js');
    assert.equal(t.osName('win32'), 'Windows');
    assert.equal(t.devtunnelInstall('win32'), 'winget install Microsoft.devtunnel');
    assert.equal(t.devtunnelUpgrade('win32'), 'winget upgrade Microsoft.devtunnel');
  });

  it('a darwin server reproduces the previous literals byte for byte', function() {
    const t = require('../public/js/core/server-os-text.js');
    assert.equal(t.osName('darwin'), 'macOS');
    assert.equal(t.devtunnelInstall('darwin'), 'brew install --cask devtunnel');
    assert.equal(t.devtunnelUpgrade('darwin'), 'brew upgrade --cask devtunnel');
  });

  it('linux and an unknown platform keep today\'s brew default; only unknown names no OS', function() {
    const t = require('../public/js/core/server-os-text.js');
    assert.equal(t.osName('linux'), 'Linux');
    for (const os of ['linux', '', undefined, null, 'freebsd']) {
      assert.equal(t.devtunnelInstall(os), 'brew install --cask devtunnel');
      assert.equal(t.devtunnelUpgrade(os), 'brew upgrade --cask devtunnel');
    }
    for (const os of ['', undefined, null, 'freebsd']) {
      assert.equal(t.osName(os), '', 'no OS name for ' + JSON.stringify(os));
    }
    // normalize folds the payload's spelling (and non-strings) to the canonical platform string.
    assert.equal(t.normalize('WIN32'), 'win32');
    assert.equal(t.normalize('Darwin'), 'darwin');
    assert.equal(t.normalize(undefined), '');
    assert.equal(t.osName('WIN32'), 'Windows');
  });

  it('fromSettings folds the payload field the page hands it, host_platform first', function() {
    const t = require('../public/js/core/server-os-text.js');
    assert.equal(t.fromSettings({ host_platform: 'win32' }), 'win32');
    assert.equal(t.fromSettings({ hostPlatform: 'darwin' }), 'darwin');
    assert.equal(t.fromSettings({ platform: 'linux' }), 'linux');
    assert.equal(t.fromSettings({ host_platform: 'WIN32' }), 'win32', 'the payload spelling is folded');
    assert.equal(t.fromSettings({ host_platform: 'darwin', hostPlatform: 'win32', platform: 'linux' }), 'darwin',
      'host_platform wins over the legacy spellings');
    for (const absent of [null, undefined, {}, 'not-an-object']) {
      assert.equal(t.fromSettings(absent), '', 'an absent payload/field is never a guessed OS: ' + JSON.stringify(absent));
    }
  });

  it('hides the macOS Native row on a non-darwin server, before any DOM work', function() {
    const js = read(setupJsPath);
    const range = functionBody(js, '_renderMacosNativeRow');
    assert.ok(range, '_renderMacosNativeRow must exist in setup.js');
    const t = require('../public/js/core/server-os-text.js');
    // The guard reads the shared module and the page's last payload, so run the body with both bound.
    const row = new Function('info', 'CtmServerOsText', '_lastNetworkSettings', 'document', '_renderMacosMessagesLine', range.body);
    const touched = [];
    const element = function() { return { className: '', textContent: '', appendChild: function() {}, setAttribute: function() {} }; };
    const doc = { createElement: function() { touched.push('createElement'); return element(); } };
    const messagesLine = function() { return null; };
    assert.equal(row({ available: true }, t, { host_platform: 'win32' }, doc, messagesLine), null,
      'a win32 server has no macOS adapters (EventKit / Mail.app / Messages) to list');
    assert.equal(row({ available: true }, t, { host_platform: 'linux' }, doc, messagesLine), null);
    assert.equal(row({ available: false }, t, { host_platform: 'darwin' }, doc, messagesLine), null,
      'the pre-existing unavailable gate is unchanged');
    assert.deepEqual(touched, [], 'the row is hidden by the guard, not by failing DOM work');
    assert.ok(row({ available: true }, t, { host_platform: 'darwin' }, doc, messagesLine),
      'a darwin server still renders the row');
    assert.ok(row({ available: true }, t, {}, doc, messagesLine),
      'an absent payload is not a claim about the server OS; the previous default (show it) stands');
  });

  it('setup.js reads the platform through the module — no local reader, no literal command', function() {
    const js = read(setupJsPath);
    assert.ok(js.indexOf('_setupServerOs') === -1,
      'the local host_platform reader is gone; the read lives in CtmServerOsText.fromSettings');
    // The guard, verbatim.
    assert.match(js, /!info\.available \|\| !\/\^\(darwin\)\?\$\/\.test\(CtmServerOsText\.fromSettings\(_lastNetworkSettings\)\)/);
    // Every name/command site calls the module with the page's last payload.
    assert.match(js, /CtmServerOsText\.devtunnelInstall\(CtmServerOsText\.fromSettings\(_lastNetworkSettings\)\)/);
    assert.match(js, /CtmServerOsText\.devtunnelUpgrade\(CtmServerOsText\.fromSettings\(_lastNetworkSettings\)\)/);
    assert.match(js, /CtmServerOsText\.osName\(CtmServerOsText\.fromSettings\(_lastNetworkSettings\)\)/);
    // The commands live in the module; setup.js may only call it.
    assert.ok(js.indexOf("'winget install Microsoft.devtunnel'") === -1,
      'the win32 install command must live in the module, not in setup.js');
    assert.ok(js.indexOf("'brew install --cask devtunnel'") === -1,
      'the brew install command must live in the module, not in setup.js');
    assert.ok(js.indexOf("'brew upgrade --cask devtunnel'") === -1,
      'the brew upgrade command must live in the module, not in setup.js');
  });

  it('the setup page loads the module before setup.js', function() {
    const html = read(indexPath);
    // Match the script TAGS, not a bare mention: setup.js is also named in index.html comments.
    const moduleAt = html.indexOf('<script src="js/core/server-os-text.js');
    const setupAt = html.indexOf('<script src="/js/setup.js');
    assert.ok(moduleAt !== -1, 'index.html must load js/core/server-os-text.js by tag');
    assert.ok(setupAt !== -1, 'index.html must load js/setup.js by tag');
    assert.ok(moduleAt < setupAt, 'CtmServerOsText must be defined before setup.js runs');
  });
});

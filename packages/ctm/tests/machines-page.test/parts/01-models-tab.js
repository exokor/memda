'use strict';
// @test-inputs: ../../../public/css/app.css
const S = require('../state');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SIGN_IN_FACT_RE = /<div class="mpc-fact mpc-signin" data-machine-signin-for="([^"]*)"><button([^>]*)>([^<]*)<\/button><div class="mpc-signin-block" data-machine-sign-in-block="([^"]*)" data-machine-agent="([^"]*)">([\s\S]*?)<\/div><\/div>/g;



function modelsTabFunctionSource(name) {
  const marker = `function ${name}(`;
  const start = S.MODELS_TAB_SOURCE.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist in public/js/app/models-tab.js`);
  const bodyStart = S.MODELS_TAB_SOURCE.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < S.MODELS_TAB_SOURCE.length; i += 1) {
    if (S.MODELS_TAB_SOURCE[i] === '{') depth += 1;
    if (S.MODELS_TAB_SOURCE[i] === '}') {
      depth -= 1;
      if (depth === 0) return S.MODELS_TAB_SOURCE.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadModelsTabProgram(context) {
  // Retain the original source-shape guard, then execute the complete captured
  // program. These three explicit card mocks remain this Machines fixture's
  // controlled peers; the real card helpers have their own integration coverage.
  modelsTabFunctionSource('_modelsProviderLoginRenderKey');
  const controlled = Object.fromEntries(['_modelsProviderLoginSubmitCode', '_modelsProviderLoginCopyCode',
    '_modelsProviderLoginActionsHtml'].map(name => [name, context[name]]));
  context.localStorage = { getItem: () => null };
  require('../../../bin/frontend-source').runFrontendProgram(S.MODELS_TAB_CAPTURE, context);
  Object.assign(context, controlled);
}

function matchesAttrSelector(node, selector) {
  const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(String(selector));
  if (!m || !node || typeof node.hasAttribute !== 'function') return false;
  if (!node.hasAttribute(m[1])) return false;
  return m[2] === undefined || String(node.getAttribute(m[1])) === m[2];
}

function findDescendant(node, selector) {
  if (!node || !Array.isArray(node.children)) return null;
  for (const child of node.children) {
    if (matchesAttrSelector(child, selector)) return child;
    const deeper = findDescendant(child, selector);
    if (deeper) return deeper;
  }
  return null;
}

// A fake element faithful in the one way that matters here: assigning innerHTML REPLACES the node's
// children (the code box the user was typing into is gone), so an implementation that forgets to carry
// the draft is caught rather than flattered.
function makeFakeNode(tagName, attrs) {
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    dataset: {},
    attributes: {},
    value: '',
    textContent: '',
    focusCalls: 0,
    selectionStart: null,
    selectionEnd: null,
    children: [],
    parentNode: null,
    writes: 0,
    _html: '',
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    focus() { this.focusCalls += 1; },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    closest(selector) {
      let cursor = this;
      while (cursor) {
        if (matchesAttrSelector(cursor, selector)) return cursor;
        cursor = cursor.parentNode;
      }
      return null;
    },
    querySelector(selector) { return findDescendant(this, selector); },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    listeners: {},
    style: { display: '', setProperty() {} },
  };
  Object.keys(attrs || {}).forEach((name) => { node.attributes[name] = String(attrs[name]); });
  Object.defineProperty(node, 'innerHTML', {
    configurable: true,   // a whole-panel fake re-defines this to parse the cards out of the markup
    get() { return this._html; },
    set(html) {
      this.writes += 1;
      this._html = String(html);
      this.children = [];
      if (/data-sign-in-user-code/.test(this._html)) {
        const code = this.appendChild(makeFakeNode('code', { 'data-sign-in-user-code': '' }));
        code.textContent = (/<code [^>]*data-sign-in-user-code[^>]*>([^<]*)<\/code>/.exec(this._html) || [])[1] || '';
      }
      if (/data-sign-in-copy-code/.test(this._html)) this.appendChild(makeFakeNode('button', { 'data-sign-in-copy-code': '' }));
      if (/data-sign-in-code[\s>/]/.test(this._html)) this.appendChild(makeFakeNode('input', { 'data-sign-in-code': '' }));
      if (/data-sign-in-code-submit/.test(this._html)) this.appendChild(makeFakeNode('button', { 'data-sign-in-code-submit': '' }));
      if (/data-sign-in-error/.test(this._html)) this.appendChild(makeFakeNode('span', { 'data-sign-in-error': '' }));
    },
  });
  return node;
}

function loadSignInDom(options) {
  const opts = options || {};
  const panel = makeFakeNode('div');
  panel.id = 'machines-panel';
  const tree = {};
  (opts.blocks || []).forEach((spec) => {
    const card = makeFakeNode('article', { 'data-machine-id': spec.machineId });
    const block = makeFakeNode('div', {
      'data-machine-sign-in-block': spec.machineId + '-' + spec.agent,
      'data-machine-agent': spec.agent,
    });
    card.appendChild(block);
    panel.appendChild(card);
    block.innerHTML = spec.html || S.FAKE_PASTE_MARKUP;
    block.writes = 0;
    tree[spec.machineId + '-' + spec.agent] = { card, block };
  });
  const doc = {
    activeElement: null,
    getElementById: (id) => (id === 'machines-panel' ? panel : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag) => makeFakeNode(tag),
  };
  const submitCalls = [];
  const copyCalls = [];
  let refreshes = 0;
  const context = {
    console, JSON, Promise, Number, Math, Object, Array, String, Boolean, isFinite: Number.isFinite,
    Date, escape, decodeURIComponent, encodeURIComponent,
    document: doc,
    state: { token: 'test-token', clientId: 'client-1' },
    escHtml: (value) => String(value == null ? '' : value),
    toast: () => {},
    loadNewSessionMachines: () => { refreshes += 1; },
    _modelsProviderLoginSubmitCode: (...args) => { submitCalls.push(args); return Promise.resolve(); },
    _modelsProviderLoginCopyCode: (...args) => { copyCalls.push(args); },
    // The card's block, stubbed to its two contract points — an open flow renders the code box (the
    // 'paste' / 'browser' markup above, whose exact strings the integration test pins), no open flow renders nothing.
    // The real helper's own behaviour is proven in tests-integration/provider-login-broker.test.js;
    // what these tests are about is the GATE and the BINDINGS around its output.
    _modelsProviderLoginActionsHtml: (preset, flow) => {
      if (!flow || ['starting', 'running', 'awaiting_user'].indexOf(String(flow.status || '')) === -1) return '';
      return String(flow.codeEntry || '') === 'browser' ? S.FAKE_BROWSER_MARKUP : S.FAKE_PASTE_MARKUP;
    },
  };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  // The machine-access presenters — loaded after the pool module, as public/index.html does.
  vm.runInContext(S.ACCESS_SOURCE, context, { filename: 'machine-access-shared.js' });
  loadModelsTabProgram(context);
  vm.runInContext(S.PAGE_SOURCE, context, { filename: 'machines-page.js' });
  return { context, panel, tree, doc, submitCalls, copyCalls, prevented: 0, refreshCount: () => refreshes };
}

// Rebuild the panel's sign-in facts from the markup `machinesPageSignInHtml` emitted: one wrapper per
// machine+agent holding the row button and the block, exactly as the browser's parser would.
function parseSignInFacts(html) {
  const facts = [];
  SIGN_IN_FACT_RE.lastIndex = 0;
  let match;
  while ((match = SIGN_IN_FACT_RE.exec(html)) !== null) {
    const [, , rawAttrs, label, blockKey, agent, inner] = match;
    const button = makeFakeNode('button', {
      'data-machine-sign-in': (/data-machine-sign-in="([^"]*)"/.exec(rawAttrs) || [])[1] || '',
      'data-machine-agent': (/data-machine-agent="([^"]*)"/.exec(rawAttrs) || [])[1] || '',
    });
    button.disabled = /\sdisabled(\s|$)/.test(rawAttrs);
    button.textContent = label;
    const block = makeFakeNode('div', {
      'data-machine-sign-in-block': blockKey,
      'data-machine-agent': agent,
    });
    block.innerHTML = inner;   // one write, from the page render itself
    const fact = makeFakeNode('div', { 'data-machine-signin-for': match[1] });
    fact.appendChild(button);
    fact.appendChild(block);
    facts.push(fact);
  }
  return facts;
}

// A panel whose innerHTML setter parses the cards out, so renderMachinesPage()'s write is observable
// the way the browser makes it observable: the old block nodes are gone, new ones exist.
function loadPageRenderDom(options) {
  const opts = options || {};
  const panel = makeFakeNode('div');
  panel.id = 'machines-panel';
  panel.style.display = 'flex';
  Object.defineProperty(panel, 'innerHTML', {
    configurable: true,
    get() { return this._html; },
    set(html) {
      this.writes += 1;
      this._html = String(html);
      this.children = parseSignInFacts(this._html);
    },
  });
  const doc = {
    activeElement: null,
    hidden: false,
    getElementById: (id) => (id === 'machines-panel' ? panel : null),
    querySelector: (selector) => findDescendant(panel, selector),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag) => makeFakeNode(tag),
  };
  let refreshes = 0;
  const context = {
    console, JSON, Promise, Number, Math, Object, Array, String, Boolean, isFinite: Number.isFinite,
    Date, escape, decodeURIComponent, encodeURIComponent,
    document: doc,
    state: { token: 'test-token', clientId: 'client-1' },
    escHtml: (value) => String(value == null ? '' : value),
    toast: () => {},
    loadNewSessionMachines: () => { refreshes += 1; },
    _modelsProviderLoginSubmitCode: () => Promise.resolve(),
    _modelsProviderLoginCopyCode: () => {},
    _modelsProviderLoginActionsHtml: (preset, flow) => {
      if (!flow || ['starting', 'running', 'awaiting_user'].indexOf(String(flow.status || '')) === -1) return '';
      return String(flow.codeEntry || '') === 'browser' ? S.FAKE_BROWSER_MARKUP : S.FAKE_PASTE_MARKUP;
    },
  };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  // The machine-access presenters — loaded after the pool module, as public/index.html does.
  vm.runInContext(S.ACCESS_SOURCE, context, { filename: 'machine-access-shared.js' });
  loadModelsTabProgram(context);
  vm.runInContext(S.PAGE_SOURCE, context, { filename: 'machines-page.js' });
  context._machinesPageState.machines = opts.machines || [];
  context._machinesPageState.loaded = true;
  return {
    context, panel, doc, refreshCount: () => refreshes,
    block: (key) => findDescendant(panel, '[data-machine-sign-in-block="' + key + '"]'),
    button: (id) => findDescendant(panel, '[data-machine-sign-in="' + id + '"]'),
    cached: () => context._machinesPageSignInPayloads,
  };
}

// The chip click-through is its own slice of session-commands.js (appends it after its block).
function loadChipClickThrough() {
  const start = S.COMMANDS_SOURCE.indexOf('// ── Chip click opens the Machines page');
  const chipStart = S.COMMANDS_SOURCE.indexOf('// ── Machine chip');
  const chipEnd = S.COMMANDS_SOURCE.indexOf('function createSessionsOverviewTab()');
  assert.ok(start > 0 && chipStart > 0 && chipEnd > chipStart, 'expected both session-commands.js blocks');

  const dom = S.createDom();
  const navs = [];
  const reveals = [];
  const context = {
    console, JSON, Object, Array, String, Boolean, Number, Math, Promise, isFinite: Number.isFinite,
    document: dom.document,
    window: {},
    state: {},
    escHtml: (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    navTo: (target, opts) => { navs.push({ target, opts }); },
    machinesPageRevealCard: (id, name) => { reveals.push({ id, name }); return true; },
  };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  // The machine-access presenters — loaded after the pool module, as public/index.html does.
  vm.runInContext(S.ACCESS_SOURCE, context, { filename: 'machine-access-shared.js' });
  vm.runInContext(S.COMMANDS_SOURCE.slice(chipStart, chipEnd), context, { filename: 'session-commands.js#machine-chip' });
  vm.runInContext(S.COMMANDS_SOURCE.slice(start), context, { filename: 'session-commands.js#chip-click-through' });
  return { context, dom, navs, reveals };
}

// ── the pane overlay banner ──────
function loadBannerHarness() {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  const containers = new Map();
  const toolbars = new Map();
  const bannerNodes = [];
  for (const sid of ['sess-1', 'sess-2']) {
    const container = S.makeNode('div');
    container.className = 'term-container';
    container.dataset.sessionId = sid;
    // The repaint looks its own banner up as a direct child before adding one; the stub must behave
    // the same, else every paint would stack a second banner instead of updating the first.
    container.querySelector = (selector) => (String(selector) === ':scope > .hub-bridge-banner'
      ? (container.children.find((child) => String(child.className).indexOf('hub-bridge-banner') !== -1) || null)
      : null);
    containers.set(sid, container);

    // The toolbar the banner must NEVER land in (the hoist moves it into the tab strip). It is
    // deliberately answerable by NO document.querySelector, so a mount there could not even be found.
    const toolbar = S.makeNode('div');
    toolbar.className = 'session-toolbar';
    toolbar.dataset.sessionId = sid;
    toolbars.set(sid, toolbar);
  }
  client.dom.document.querySelector = (selector) => {
    const m = /\.term-container\[data-session-id="([^"]*)"\]/.exec(String(selector));
    return m ? (containers.get(m[1]) || null) : null;
  };
  client.dom.document.querySelectorAll = (selector) => (String(selector) === '.hub-bridge-banner' ? bannerNodes.slice() : []);
  // A container that grows a banner node records it, so the repaint's removal sweep sees it (exactly
  // what document.querySelectorAll('.hub-bridge-banner') returns in the browser).
  for (const container of containers.values()) {
    const realAppend = container.appendChild;
    container.appendChild = (child) => {
      if (String(child.className).indexOf('hub-bridge-banner') !== -1) bannerNodes.push(child);
      return realAppend.call(container, child);
    };
    const realRemove = container.removeChild;
    container.removeChild = (child) => {
      const index = bannerNodes.indexOf(child);
      if (index >= 0) bannerNodes.splice(index, 1);
      return realRemove.call(container, child);
    };
  }
  client.dom.document.stateSessions = (ids) => { client.context.state.sessions = new Set(ids); };
  return Object.assign(client, { containers, toolbars, bannerNodes });
}

// ── the CSS contract: the ask is an overlay that wraps, never a toolbar row ──────────────────────
// The host moved out of the toolbar, and
// the sentence is the thing being approved — so these facts are pinned against the real stylesheet.
function cssRulesWithoutComments() {
  const raw = fs.readFileSync(path.join(S.ROOT, 'public', 'css', 'app.css'), 'utf8');
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    const selector = m[1].trim();
    if (!selector || selector.charAt(0) === '@') continue;
    rules.push({ selector, body: m[2].replace(/\s+/g, ' ').trim() });
  }
  return rules;
}

// ── the shared Access builders, ONCE ─────────────────────────────────────────────────────────────
// Phone and desktop stay at parity: the rows, the banner sentence and the four request bodies used
// to be written twice, and had already drifted. They now live in the ONE classic script both pages
// load (public/js/machine-pool-shared.js), so they are pinned ONCE here rather than twice through
// each page. Pure: no DOM, no fetch, no clock — the delegated wiring and
// the fetches stay in the pages and are covered above and in tests/phone-machines.test.js.
function loadSharedBuilders() {
  const context = { console, JSON, Object, Array, String, Boolean, Number, Math, isFinite: Number.isFinite };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  // The machine-access presenters — loaded after the pool module, as public/index.html does.
  vm.runInContext(S.ACCESS_SOURCE, context, { filename: 'machine-access-shared.js' });
  return context;
}
exports.modelsTabFunctionSource = modelsTabFunctionSource;
exports.matchesAttrSelector = matchesAttrSelector;
exports.findDescendant = findDescendant;
exports.makeFakeNode = makeFakeNode;
exports.loadSignInDom = loadSignInDom;
exports.parseSignInFacts = parseSignInFacts;
exports.loadPageRenderDom = loadPageRenderDom;
exports.loadChipClickThrough = loadChipClickThrough;
exports.loadBannerHarness = loadBannerHarness;
exports.cssRulesWithoutComments = cssRulesWithoutComments;
exports.loadSharedBuilders = loadSharedBuilders;

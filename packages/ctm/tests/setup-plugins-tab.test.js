'use strict';

// The Setup ▸
// Plugins tab's pure half — the row merge, the schema→control mapping, the restart
// banner decision and the refusal wording — plus the static pins that tie public/index.html,
// public/js/app/plugins-tab.js and the route namespace together.
//
// jsdom is not installed, so the client modules are loaded in node:vm behind a load-time stub of window/document
// (js/app/plugins-tab.js touches exactly `document.addEventListener` twice and assigns `window.PluginsTab`;
// js/app/plugins-tab-model.js touches nothing but `window.PluginsTabModel`) and driven through
// `window.PluginsTab._internals`. Both scripts load into ONE context, in index.html's order. Everything
// that crosses the vm realm boundary is read back through JSON (`plain()`), because
// assert.deepStrictEqual compares prototypes and a foreign Array.prototype is not this realm's.
//
// The browser half (clicking the tab, the preview card, the settings form, the banner's restart call)
// is the real-browser run on /ctm-dev — not this file.

// @test-inputs: ../public/index.html ../public/js/app/plugins-tab-model.js ../public/js/app/plugins-tab-catalog.js ../public/js/app/plugins-tab.js ../public/css/setup.css ../public/js/index/

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const indexPath = path.join(root, 'public', 'index.html');
const modulePath = path.join(root, 'public', 'js', 'app', 'plugins-tab.js');
const modelPath = path.join(root, 'public', 'js', 'app', 'plugins-tab-model.js');
const catalogPath = path.join(root, 'public', 'js', 'app', 'plugins-tab-catalog.js');

const INDEX_HTML = fs.readFileSync(indexPath, 'utf8');
const SOURCE = fs.readFileSync(modulePath, 'utf8');
const MODEL_SOURCE = fs.readFileSync(modelPath, 'utf8');
const CATALOG_SOURCE = fs.readFileSync(catalogPath, 'utf8');

/** Cross-realm-safe structure compare: the vm has its own Array/Object prototypes. */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// The load-time stub: only what the IIFEs touch before any tab is opened. `createElement` throws, so a
// module that builds DOM while loading fails here instead of in the browser.
function loadPluginsTab(options) {
  const opts = options || {};
  const listeners = {};
  const document = opts.document || {
    addEventListener(type, handler) {
      (listeners[type] = listeners[type] || []).push(handler);
    },
    getElementById() { return null; },
    createElement() { throw new Error('plugins-tab.js must not build DOM while loading'); },
  };
  if (opts.document) {
    // Record what the module registers while still forwarding to the stub's own registry.
    const inner = document.addEventListener.bind(document);
    document.addEventListener = function (type, handler) {
      (listeners[type] = listeners[type] || []).push(handler);
      inner(type, handler);
    };
  }
  const sandbox = { window: { document }, document, setTimeout, console };
  if (opts.fetch) sandbox.fetch = opts.fetch;
  vm.createContext(sandbox);
  // index.html's order, into ONE realm: the pure model first, then the catalog section's DOM, then
  // the DOM half that reads both.
  vm.runInContext(MODEL_SOURCE, sandbox, { filename: 'public/js/app/plugins-tab-model.js' });
  vm.runInContext(CATALOG_SOURCE, sandbox, { filename: 'public/js/app/plugins-tab-catalog.js' });
  vm.runInContext(SOURCE, sandbox, { filename: 'public/js/app/plugins-tab.js' });
  return { sandbox, listeners, api: sandbox.window.PluginsTab, model: sandbox.window.PluginsTabModel, catalog: sandbox.window.PluginsTabCatalog };
}

// ── a minimal DOM for the render-level specs (jsdom is not installed) ─────────────────────────────
//
// Only the surface the client modules touch: createElement/getElementById/addEventListener, and on a
// node className/textContent/value/id/style/type, setAttribute/getAttribute, appendChild and
// addEventListener (the click handlers the specs invoke directly).

function fakeNode(tag) {
  const node = {
    tagName: String(tag || '').toUpperCase(),
    children: [],
    attributes: {},
    listeners: {},
    className: '',
    id: '',
    type: '',
    value: '',
    hidden: false,
    style: {},
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null; },
    addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); },
    removeEventListener() {},
  };
  // Like the real thing, clearing textContent drops the children — the renderer replaces its root
  // with `root.textContent = ''` before appending the new card, and a stale card must not survive it.
  let text = '';
  Object.defineProperty(node, 'textContent', {
    enumerable: true,
    get() { return text; },
    set(value) {
      text = value === undefined || value === null ? '' : String(value);
      if (text === '') node.children.length = 0;
    },
  });
  return node;
}

function domStub() {
  const byId = {};
  const listeners = {};
  const document = {
    createElement(tag) { return fakeNode(tag); },
    getElementById(id) { return byId[id] || null; },
    addEventListener(type, handler) { (listeners[type] = listeners[type] || []).push(handler); },
  };
  return { document, byId, listeners };
}

function findAll(root, predicate) {
  const found = [];
  (function walk(node) {
    if (!node) return;
    if (predicate(node)) found.push(node);
    (node.children || []).forEach(walk);
  })(root);
  return found;
}

function textOf(node) {
  return node && typeof node.textContent === 'string' ? node.textContent : '';
}

function click(node) {
  const handlers = (node && node.listeners && node.listeners.click) || [];
  assert.ok(handlers.length > 0, 'the node must carry a click handler');
  handlers.forEach((handler) => handler({}));
}

/** Let every pending promise in the vm settle (the mutations are async). */
async function flush() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const internals = loadPluginsTab().api._internals;

describe('setup → Plugins tab', function () {
  it('loads as a classic script and publishes exactly one frozen global', function () {
    const { sandbox, listeners, api, model, catalog } = loadPluginsTab();

    assert.equal(typeof api, 'object', 'window.PluginsTab must be published');
    assert.ok(Object.isFrozen(api), 'window.PluginsTab must be frozen');
    assert.ok(Object.isFrozen(api._internals), 'window.PluginsTab._internals must be frozen');
    assert.equal(typeof api.render, 'function', 'the one entry point is render()');
    assert.equal(sandbox.PluginsTab, undefined, 'no bare global: the module publishes on window only');
    assert.deepEqual(
      Object.keys(listeners).sort(),
      ['DOMContentLoaded', 'click'],
      'the module listens on the tab click and the deep-link load',
    );
    assert.deepEqual(
      Object.keys(api._internals).sort(),
      ['bannerVisible', 'catalogAction', 'catalogGroups', 'catalogHomepage', 'catalogInstallBody', 'catalogWarnings', 'compatText', 'controlSpec', 'declaredScripts', 'errorText', 'installAllowed', 'mergeRows', 'previewSettings', 'rowActions', 'scriptIdentity', 'statusLabel'],
      'every pure helper the spec drives is exposed',
    );

    // The pure half: js/app/plugins-tab-model.js publishes exactly these helpers, frozen, on window.
    assert.equal(typeof model, 'object', 'window.PluginsTabModel must be published');
    assert.ok(Object.isFrozen(model), 'window.PluginsTabModel must be frozen');
    assert.equal(sandbox.PluginsTabModel, undefined, 'no bare global: the model publishes on window only');
    assert.deepEqual(
      Object.keys(model).sort(),
      ['bannerVisible', 'catalogAction', 'catalogGroups', 'catalogHomepage', 'catalogInstallBody', 'catalogWarnings', 'compatText', 'controlSpec', 'declaredScripts', 'errorText', 'installAllowed', 'isObject', 'mergeRows', 'previewSettings', 'rowActions', 'scriptIdentity', 'statusClass', 'statusLabel', 'text'],
      'the model publishes exactly the pure helpers',
    );
    // The DOM half re-publishes the SAME function objects — not wrappers, not copies.
    ['bannerVisible', 'catalogAction', 'catalogGroups', 'catalogHomepage', 'catalogInstallBody', 'catalogWarnings', 'compatText', 'controlSpec', 'declaredScripts', 'errorText', 'installAllowed', 'mergeRows', 'previewSettings', 'rowActions', 'scriptIdentity', 'statusLabel'].forEach(function (name) {
      assert.equal(api._internals[name], model[name], '_internals.' + name + ' is the model\'s own function object');
    });

    // js/app/plugins-tab-catalog.js publishes exactly one frozen global of its own — the
    // section builder the tab calls once per render.
    assert.equal(typeof catalog, 'object', 'window.PluginsTabCatalog must be published');
    assert.ok(Object.isFrozen(catalog), 'window.PluginsTabCatalog must be frozen');
    assert.equal(typeof catalog.section, 'function', 'the one entry point is section()');
    assert.equal(sandbox.PluginsTabCatalog, undefined, 'no bare global: the catalog publishes on window only');
    // The namespace is /api/setup/plugins/*. /api/plugins/* is the plugin-OWNED namespace.
    assert.ok(SOURCE.indexOf('/api/setup/plugins') !== -1, 'the tab talks to the routes');
    assert.ok(SOURCE.indexOf('/api/plugins/') === -1, 'never the plugin-owned /api/plugins/* namespace');
  });

  it('one row per plugin, merging the host status with the installed manifest', function () {
    const rows = plain(internals.mergeRows({
      plugins: [
        { id: 'voice', name: '@memda/voice', source: 'npm', path: '/plugins/voice', status: 'active', version: '1.2.0' },
        { id: 'broken', name: 'memda-broken', source: 'npm', path: '/plugins/broken', status: 'failed', error: 'apiVersion 9 is not supported by this host' },
        { id: 'off', name: 'memda-off', source: 'npm', path: '/plugins/off', status: 'disabled' },
      ],
      installed: [
        // The same package the host already loaded: ONE row, not two.
        { spec: 'git+https://example.test/plugins.git#voice-v1.2.0', name: '@memda/voice', version: '1.2.0', integrity: 'sha512-a', apiVersion: 1, status: 'installed' },
        // Installed, not yet loaded: the restart row.
        { spec: 'memda-new@0.3.0', name: 'memda-new', version: '0.3.0', integrity: 'sha512-b', apiVersion: 1, status: 'installed' },
        // A recorded failure the host never loaded.
        { spec: 'memda-bad@1.0.0', name: 'memda-bad', version: null, status: 'failed', error: 'npm pack memda-bad exited with 1' },
      ],
    }));

    assert.equal(rows.length, 5, '@memda/voice is one merged row; the other four stand alone');
    const byName = {};
    rows.forEach(function (row) { byName[row.name] = row; });

    assert.deepEqual(
      [rows[0].name, rows[0].status, internals.statusLabel(rows[0]), rows[0].version, rows[0].error],
      ['@memda/voice', 'active', 'active', '1.2.0', ''],
      'the merged row keeps the host status and version',
    );
    assert.equal(rows[0].installed, true, 'the merged row is also in the manifest');
    assert.equal(rows[0].spec, 'git+https://example.test/plugins.git#voice-v1.2.0', 'the manifest spec is carried');

    assert.equal(byName['memda-broken'].status, 'failed', 'a host failure is a failed row');
    assert.equal(
      byName['memda-broken'].error,
      'apiVersion 9 is not supported by this host',
      "the host's own error text is visible on the row",
    );

    assert.deepEqual(
      [byName['memda-off'].status, internals.statusLabel(byName['memda-off'])],
      ['disabled', 'disabled'],
      'a disabled plugin is its own state',
    );

    // Installed but not yet in the host's list — a restart, not a retry.
    assert.deepEqual(
      [byName['memda-new'].status, internals.statusLabel(byName['memda-new']), byName['memda-new'].loaded, byName['memda-new'].version],
      ['installed', 'installed — restart to activate', false, '0.3.0'],
      'a manifest-only record is the restart row',
    );
    assert.equal(
      internals.statusLabel({ status: 'installed' }),
      'installed — restart to activate',
    );

    // A manifest-only FAILURE carries the manifest's error, not an empty pill.
    assert.deepEqual(
      [byName['memda-bad'].status, byName['memda-bad'].error],
      ['failed', 'npm pack memda-bad exited with 1'],
      'the manifest error is visible too',
    );

    // An empty view is an empty list, never a throw.
    assert.deepEqual(plain(internals.mergeRows(null)), []);
    assert.deepEqual(plain(internals.mergeRows({})), []);
  });

  it('a failed update beside a loaded plugin is noted without hiding the active row', function () {
    const rows = plain(internals.mergeRows({
      plugins: [{ id: 'voice', name: '@memda/voice', status: 'active', version: '1.2.0' }],
      installed: [{ spec: 'git+https://example.test/plugins.git#voice', name: '@memda/voice', version: '1.2.0', status: 'installed', lastUpdateError: 'npm install @memda/voice exited with 1' }],
    }));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'active', 'the previous version is still the loaded one');
    assert.equal(rows[0].note, 'npm install @memda/voice exited with 1', 'the failed update is named');
    assert.equal(rows[0].error, '', 'a note is not the row error');
  });

  it('one control per declared setting, from the schema', function () {
    const boolean = plain(internals.controlSpec('sync', { type: 'boolean', title: 'Sync from demo', description: 'Pull notes on a timer.', required: true }, true));
    assert.deepEqual(
      [boolean.control, boolean.type, boolean.value, boolean.label, boolean.help, boolean.required],
      ['checkbox', 'checkbox', true, 'Sync from demo', 'Pull notes on a timer.', true],
      'boolean → a checked checkbox, title as the label, description as the help',
    );
    assert.equal(plain(internals.controlSpec('sync', { type: 'boolean' }, undefined)).value, false, 'unset boolean is unchecked');

    const choice = plain(internals.controlSpec('mode', { type: 'string', enum: ['fast', 'safe'], title: 'Mode' }, 'safe'));
    assert.deepEqual([choice.control, choice.type, choice.options, choice.value], ['select', 'select', ['fast', 'safe'], 'safe'], 'enum → a select');

    const number = plain(internals.controlSpec('retention', { type: 'number', title: 'Days', minimum: 1, maximum: 90 }, 30));
    assert.deepEqual(
      [number.control, number.type, number.value, number.minimum, number.maximum],
      ['number', 'number', 30, 1, 90],
      'number → type=number honouring minimum/maximum',
    );

    const text = plain(internals.controlSpec('owner', { type: 'string', title: 'Machine', pattern: '^[a-z]+$' }, 'alpha'));
    assert.deepEqual([text.control, text.type, text.value, text.pattern], ['text', 'text', 'alpha', '^[a-z]+$'], 'string → a text input with its pattern');
    assert.equal(plain(internals.controlSpec('owner', { type: 'string' }, undefined)).pattern, '', 'no pattern when none is declared');
  });

  it('a secret is a password control, always empty, with a set/not-set badge', function () {
    const set = plain(internals.controlSpec('omiKey', { type: 'string', secret: true, title: 'Demo developer key', description: 'From the vendor console', required: true }, { set: true }));
    assert.deepEqual(
      [set.control, set.type, set.value, set.set, set.badge, set.label, set.required],
      ['secret', 'password', '', true, 'set', 'Demo developer key', true],
      'a stored secret renders as an EMPTY password input plus the { set } badge',
    );
    const unset = plain(internals.controlSpec('omiKey', { type: 'string', secret: true, title: 'Demo developer key' }, { set: false }));
    assert.deepEqual([unset.value, unset.set, unset.badge], ['', false, 'not set'], 'a missing secret says so');
    assert.deepEqual(
      [plain(internals.controlSpec('omiKey', { type: 'string', secret: true }, undefined)).badge],
      ['not set'],
      'no value at all is still "not set"',
    );

    // The engine never sends a secret value; a caller that hands one over anyway must not get it
    // into the spec — no DOM attribute, no input value, no badge may carry it.
    const smuggled = internals.controlSpec('omiKey', { type: 'string', secret: true, title: 'Demo developer key' }, 'sk-live-do-not-render');
    assert.equal(smuggled.value, '', 'the value is empty whatever was handed in');
    assert.equal(smuggled.set, false, 'a bare string is not a { set } report');
    assert.ok(
      JSON.stringify(plain(smuggled)).indexOf('sk-live-do-not-render') === -1,
      'a secret value string never appears anywhere in the spec',
    );
  });

  it('the restart banner shows for a mutation or for a pending manifest change', function () {
    assert.equal(internals.bannerVisible({ restartRequired: true }), true, 'a mutation answered restartRequired');
    assert.equal(internals.bannerVisible({ pendingRestart: true }), true, 'GET reported pendingRestart');
    assert.equal(internals.bannerVisible({ restartRequired: false, pendingRestart: false }), false, 'nothing pending → no banner');
    assert.equal(internals.bannerVisible({}), false, 'an empty view → no banner');
    assert.equal(internals.bannerVisible(null), false, 'no view yet → no banner');
  });

  it('a refusal reads as the server wrote it, with the mutex sentence and the status fallback', function () {
    assert.equal(
      internals.errorText(400, { code: 'plugin_not_installable', message: 'the plugin declares a local dependency' }),
      'the plugin declares a local dependency',
      'the server message wins',
    );
    assert.equal(
      internals.errorText(409, { code: 'plugin_busy', message: 'another plugin operation is already running' }),
      'Another plugin change is still running.',
      'the mutex has one sentence of its own',
    );
    assert.equal(internals.errorText(400, { code: 'plugin_spec_missing' }), 'plugin_spec_missing', 'no message → the code');
    assert.equal(internals.errorText(500, null), 'Request failed (500)', 'no body → the status line');
    assert.equal(internals.errorText(503, {}), 'Request failed (503)', 'an empty body is still a status line');
  });

  it('install is only offered when compat and problems both pass', function () {
    assert.equal(internals.installAllowed({ compat: { ok: true }, problems: [] }), true, 'compatible and problem-free');
    assert.equal(internals.installAllowed({ compat: { ok: false, code: 'plugin_api_version_missing', message: 'needs apiVersion 1' }, problems: [] }), false, 'compat refused');
    assert.equal(internals.installAllowed({ compat: { ok: true }, problems: [{ code: 'settings_invalid', message: 'bad schema' }] }), false, 'problem');
    assert.equal(internals.installAllowed(null), false, 'nothing previewed yet');
    assert.equal(internals.compatText({ ok: true }), 'Compatible');
    assert.equal(internals.compatText({ ok: false, message: 'needs apiVersion 1' }), 'needs apiVersion 1');
    assert.equal(internals.compatText({ ok: false, code: 'plugin_api_version_missing' }), 'plugin_api_version_missing');

    const declared = plain(internals.previewSettings({
      manifest: { settings: { omiKey: { type: 'string', secret: true, title: 'Demo developer key', required: true }, owner: { type: 'string', title: 'Machine' } } },
    }));
    assert.deepEqual(
      declared.map(function(row) { return [row.spec.key, row.spec.label, row.required]; }),
      [['omiKey', 'Demo developer key', true], ['owner', 'Machine', false]],
      'the preview lists the declared settings with the required ones marked (and no values)',
    );
    assert.deepEqual(plain(internals.previewSettings({ manifest: {} })), [], 'no declarations → no settings block');
  });

  it('index.html: one Plugins tab button, one empty section, one script tag after plugin-access.js', function () {
    const buttons = INDEX_HTML.match(/<button\b[^>]*data-tab="plugins"[^>]*>[^<]*<\/button>/g) || [];
    assert.equal(buttons.length, 1, 'exactly one data-tab="plugins" button');
    assert.match(buttons[0], /class="setup-tab"/, 'it is a setup tab button');
    assert.match(buttons[0], /^<button\b[^>]*>Plugins<\/button>$/, 'labelled Plugins, with no markup inside it');
    // The tab strip is Integrations / Access / Backups / Plugins / Advanced.
    assert.ok(
      INDEX_HTML.indexOf('data-tab="backups"') < INDEX_HTML.indexOf('data-tab="plugins"')
        && INDEX_HTML.indexOf('data-tab="plugins"') < INDEX_HTML.indexOf('data-tab="advanced"'),
      'the Plugins button sits between Backups and Advanced',
    );

    assert.match(INDEX_HTML, /<div class="setup-section" id="setup-section-plugins" style="display:none;">/, 'the section is a hidden setup-section');
    assert.match(INDEX_HTML, /<div id="setup-plugins-root"><\/div>/, 'the section carries the render root');

    // Script order is read from the SCRIPT TAGS, not from a raw text search: the tab's own comment
    // names the file too, and only the tag is what the browser loads (and in what order).
    const scripts = INDEX_HTML.match(/<script\b[^>]*src="[^"]*"[^>]*>/g) || [];
    const at = function(name) {
      return scripts.findIndex(function(tag) { return tag.indexOf(name) !== -1; });
    };
    const tabScripts = scripts.filter(function(tag) { return tag.indexOf('js/app/plugins-tab.js') !== -1; });
    assert.equal(tabScripts.length, 1, 'exactly one plugins-tab.js script tag');
    assert.match(tabScripts[0], /\?v=__CTM_ASSET_EPOCH__/, 'cache-busted like every other app script');
    const modelScripts = scripts.filter(function(tag) { return tag.indexOf('js/app/plugins-tab-model.js') !== -1; });
    assert.equal(modelScripts.length, 1, 'exactly one plugins-tab-model.js script tag');
    assert.match(modelScripts[0], /\?v=__CTM_ASSET_EPOCH__/, 'cache-busted like every other app script');
    // The catalog section's DOM is its own file (the tab IIFE is at its own-lines budget).
    const catalogScripts = scripts.filter(function(tag) { return tag.indexOf('js/app/plugins-tab-catalog.js') !== -1; });
    assert.equal(catalogScripts.length, 1, 'exactly one plugins-tab-catalog.js script tag');
    assert.match(catalogScripts[0], /\?v=__CTM_ASSET_EPOCH__/, 'cache-busted like every other app script');
    assert.ok(at('js/app/plugin-access.js') < at('js/app/plugins-tab-model.js'), 'the model loads after plugin-access.js');
    assert.ok(at('js/app/plugins-tab-model.js') < at('js/app/plugins-tab-catalog.js'), 'the catalog section loads after the model it reads');
    assert.ok(at('js/app/plugins-tab-catalog.js') < at('js/app/plugins-tab.js'), 'and before the DOM half that calls it');
    assert.ok(at('js/app/plugins-tab.js') < at('/js/setup.js'), 'loaded before /js/setup.js');
  });

  it('plugins-tab.js: textContent-only DOM — no markup-writing sink anywhere in the file', function () {
    [['plugins-tab.js', SOURCE], ['plugins-tab-model.js', MODEL_SOURCE], ['plugins-tab-catalog.js', CATALOG_SOURCE]].forEach(function(pair) {
      ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'document.writeln', 'createContextualFragment'].forEach(function(sink) {
        assert.ok(pair[1].indexOf(sink) === -1, pair[0] + ' must never use ' + sink);
      });
    });
    assert.ok(SOURCE.indexOf('document.createElement') !== -1, 'it builds DOM with createElement');
    assert.match(SOURCE, /window\.PluginsTab = Object\.freeze\(/, 'the single global is frozen at the point of publication');
    assert.ok(!/\balert\s*\(/.test(SOURCE), 'a failure is reported in the tab, never with alert()');
    // No hot reload and no sandbox claim — activation is a restart, and the copy says so.
    assert.ok(SOURCE.indexOf('restartAll') !== -1, 'the banner calls the page\'s guarded restartAll()');
    assert.ok(SOURCE.indexOf('/reload') === -1, 'there is no reload route or hot-load endpoint');
  });

  it('a key the engine reports no value for falls back to the schema default', function () {
    // The dev-instance bug: GET /settings returns no stored value, the checkbox rendered UNCHECKED, and
    // a Save then WROTE false over a schema default of true. An absent value must render as the default.
    const on = plain(internals.controlSpec('enabled', { type: 'boolean', title: 'Sync enabled', default: true }, undefined));
    assert.deepEqual([on.control, on.type, on.value], ['checkbox', 'checkbox', true], 'boolean default true renders checked');
    assert.equal(plain(internals.controlSpec('enabled', { type: 'boolean', default: false }, undefined)).value, false, 'default false is unchecked');
    assert.equal(plain(internals.controlSpec('enabled', { type: 'boolean' }, undefined)).value, false, 'no default is still unchecked');
    assert.equal(plain(internals.controlSpec('retention', { type: 'number', title: 'Days', minimum: 1, maximum: 90, default: 30 }, undefined)).value, 30, 'number default');
    assert.equal(plain(internals.controlSpec('mode', { enum: ['fast', 'slow'], default: 'fast' }, undefined)).value, 'fast', 'enum default selects its own option');

    // A default the declaration cannot honour is ignored rather than leaking into the control.
    assert.equal(plain(internals.controlSpec('mode', { enum: ['fast', 'slow'], default: 'nope' }, undefined)).value, '', 'a default outside the enum is ignored');
    assert.equal(plain(internals.controlSpec('retention', { type: 'number', default: '30' }, undefined)).value, '', 'a string default on a number is ignored');
    assert.equal(plain(internals.controlSpec('enabled', { type: 'boolean', default: 'true' }, undefined)).value, false, 'a string default on a boolean is ignored');

    // A value the engine DID report always beats the default — false and '' included.
    assert.equal(plain(internals.controlSpec('enabled', { type: 'boolean', default: true }, false)).value, false, 'stored false beats default true');
    assert.equal(plain(internals.controlSpec('retention', { type: 'number', default: 30 }, 7)).value, 7, 'a stored number wins');
    assert.equal(plain(internals.controlSpec('mode', { enum: ['fast', 'slow'], default: 'fast' }, 'slow')).value, 'slow', 'a stored choice wins');
    assert.equal(plain(internals.controlSpec('owner', { type: 'string', default: 'alpha' }, '')).value, '', 'a stored empty string beats the default');
    assert.equal(plain(internals.controlSpec('owner', { type: 'string', default: 'alpha' }, undefined)).value, 'alpha', 'an absent string falls back to its default');

    // A secret never takes a default — the schema forbids one and a value must never reach the spec.
    const secret = plain(internals.controlSpec('omiKey', { type: 'string', secret: true, title: 'Demo developer key', default: 'sk-live-do-not-render' }, undefined));
    assert.deepEqual([secret.control, secret.value, secret.badge], ['secret', '', 'not set'], 'a secret default is never rendered');
    assert.ok(JSON.stringify(secret).indexOf('sk-live-do-not-render') === -1, 'and never reaches the spec at all');
  });

  it('only a row the installed manifest records offers Update and Remove', function () {
    // The dev-instance bug: an in-tree/config host row (not in view.installed) offered Update, and the
    // route answered 400 `no plugin "example-in-tree" is recorded`.
    const inTree = { name: 'example-in-tree', id: 'example-in-tree', status: 'active', source: 'in-tree', installed: false, loaded: true };
    const fromConfig = { name: 'memda-config', id: 'memda-config', status: 'active', source: 'config', installed: false, loaded: true };
    const installed = { name: '@memda/voice', id: '@memda/voice', status: 'active', source: 'npm', installed: true, loaded: true };

    assert.deepEqual(
      plain(internals.rowActions(inTree)),
      ['toggle', 'settings'],
      'an in-tree host row has no manifest record to update or remove',
    );
    assert.deepEqual(plain(internals.rowActions(fromConfig)), ['toggle', 'settings'], 'nor has a config-only row');
    assert.deepEqual(
      plain(internals.rowActions(installed)),
      ['toggle', 'update', 'settings', 'remove'],
      'a row the manifest records offers all four',
    );
    // A row that came from the manifest is installed by construction, and a merged row is marked so.
    assert.deepEqual(
      plain(internals.rowActions(plain(internals.mergeRows({ installed: [{ spec: 'memda-new@0.3.0', name: 'memda-new', version: '0.3.0', status: 'installed' }] }))[0])),
      ['toggle', 'update', 'settings', 'remove'],
      'a manifest-only row is updatable and removable',
    );
    assert.deepEqual(
      plain(internals.rowActions(plain(internals.mergeRows({ plugins: [{ id: 'voice', name: '@memda/voice', status: 'active' }] }))[0])),
      ['toggle', 'settings'],
      'a host row with no manifest record is not',
    );
    assert.deepEqual(plain(internals.rowActions(null)), [], 'no row at all offers nothing');
  });

  // ── The catalogs (`{entries, sources}`) ─────────────────────────────

  const OWNER_ENTRY = {
    id: 'acme-owner', name: 'acme-owner', title: 'Acme Owner Tools', description: 'The tools we run ourselves.',
    spec: 'acme-owner@1.0.0', homepage: 'https://example.com/acme-owner', apiVersion: 1,
    catalog: 'acme-owner-catalog', source: '/srv/acme/catalog.json', audience: 'owner', origin: 'config',
    installed: false, trusted: true,
  };
  const PUBLIC_ENTRY = {
    id: 'acme-public', name: 'acme-public', spec: 'acme-public@2.0.0', homepage: 'http://example.com/insecure',
    catalog: 'Core catalog', source: '/repo/catalog.json', audience: 'public', origin: 'core',
    installed: false, trusted: false,
  };
  const INSTALLED_ENTRY = {
    id: 'acme-installed', name: 'acme-installed', spec: 'acme-installed@0.1.0',
    catalog: 'acme-owner-catalog', source: '/srv/acme/catalog.json', audience: 'owner', origin: 'config',
    installed: true, trusted: true,
  };

  it('entries group by audience owner → company → public, empty groups dropped', function () {
    const groups = plain(internals.catalogGroups({
      entries: [
        { id: 'p1', name: 'acme-public', spec: 'acme-public@1', audience: 'public' },
        { id: 'o1', name: 'acme-owner', spec: 'acme-owner@1', audience: 'owner' },
        { id: 'o2', name: 'acme-owner-two', spec: 'acme-owner-two@1', audience: 'owner' },
      ],
    }));
    assert.deepEqual(
      groups.map(function (group) { return [group.audience, group.label, group.entries.map(function (e) { return e.name; })]; }),
      [['owner', 'Owner', ['acme-owner', 'acme-owner-two']], ['public', 'Public', ['acme-public']]],
      'owner first, then public — and no empty `company` group at all',
    );
    // Entries arrive in the catalog's own order inside a group, and the group order is fixed — not
    // the order the engine happened to push its sources in.
    assert.deepEqual(
      plain(internals.catalogGroups({
        entries: [
          { id: 'p1', name: 'p1', spec: 'p1@1', audience: 'public' },
          { id: 'c1', name: 'c1', spec: 'c1@1', audience: 'company' },
          { id: 'o1', name: 'o1', spec: 'o1@1', audience: 'owner' },
        ],
      })).map(function (group) { return group.audience; }),
      ['owner', 'company', 'public'],
      'all three audiences, in order',
    );
    // An entry with no spec names nothing installable (the engine's own bar) — and nothing throws.
    assert.deepEqual(plain(internals.catalogGroups({ entries: [{ id: 'x', name: 'x', audience: 'owner' }, null, 'nope'] })), []);
    assert.deepEqual(plain(internals.catalogGroups({ entries: [{ id: 'x', name: 'x', spec: 'x@1', audience: 'unlisted' }] })), []);
    assert.deepEqual(plain(internals.catalogGroups({ entries: [] })), [], 'no entries → no groups');
    assert.deepEqual(plain(internals.catalogGroups(null)), [], 'no catalog at all is an empty list, never a throw');
    assert.deepEqual(plain(internals.catalogGroups({})), []);
  });

  it('an entry is installed, installable in one click, or preview-only', function () {
    assert.equal(internals.catalogAction(INSTALLED_ENTRY), 'installed', 'a recorded entry is inert');
    assert.equal(internals.catalogAction(OWNER_ENTRY), 'install', 'a trusted catalog entry installs in one click');
    assert.equal(internals.catalogAction(PUBLIC_ENTRY), 'preview', 'a public/core entry previews');
    assert.equal(
      internals.catalogAction({ installed: false, trusted: false, origin: 'config', audience: 'public' }),
      'preview',
      'trust is the engine\'s field, not something the row re-derives',
    );
    assert.equal(internals.catalogAction({}), 'preview', 'no flags → the safe flow');
    assert.equal(internals.catalogAction(null), 'preview');
  });

  it('a trusted install body carries the spec and never an acknowledgement', function () {
    const body = plain(internals.catalogInstallBody(OWNER_ENTRY));
    assert.deepEqual(body, { spec: 'acme-owner@1.0.0' }, 'exactly the spec the catalog lists');
    assert.equal(
      Object.prototype.hasOwnProperty.call(body, 'acknowledgeRisk'),
      false,
      'one click is the acknowledgement — the body never carries one',
    );
    assert.deepEqual(plain(internals.catalogInstallBody(null)), { spec: '' }, 'nothing to install is an empty spec, not a throw');
  });

  it('unreadable sources are warn rows; readable ones are silent', function () {
    const warnings = plain(internals.catalogWarnings({
      entries: [],
      sources: [
        { source: '/repo/catalog.json', origin: 'core', name: 'Core catalog', audience: 'public', ok: true, count: 2 },
        {
          source: 'https://example.com/acme.json', origin: 'config', ok: false, level: 'warn',
          code: 'catalog_fetch_failed', message: 'https://example.com/acme.json answered HTTP 500',
        },
        { source: '/srv/acme/typo.json', origin: 'config', ok: false, level: 'warn', code: 'catalog_unreadable', message: 'could not read /srv/acme/typo.json (ENOENT)' },
      ],
    }));
    assert.deepEqual(warnings, [
      { source: 'https://example.com/acme.json', code: 'catalog_fetch_failed', message: 'https://example.com/acme.json answered HTTP 500' },
      { source: '/srv/acme/typo.json', code: 'catalog_unreadable', message: 'could not read /srv/acme/typo.json (ENOENT)' },
    ], 'every ok:false source is one warn row, in source order');
    assert.deepEqual(plain(internals.catalogWarnings({ sources: [{ source: '/ok.json', ok: true, count: 1 }] })), [], 'a readable source warns about nothing');
    assert.deepEqual(plain(internals.catalogWarnings({ sources: [{ source: '/x.json' }, null] })), [], 'a row with no `ok` is not a warning');
    assert.deepEqual(plain(internals.catalogWarnings(null)), []);
    assert.deepEqual(plain(internals.catalogWarnings({})), []);
  });

  it('a homepage is a link only when it is an https:// URL', function () {
    assert.equal(internals.catalogHomepage({ homepage: 'https://example.com/acme' }), 'https://example.com/acme');
    assert.equal(internals.catalogHomepage({ homepage: '  https://example.com/acme  ' }), 'https://example.com/acme', 'trimmed');
    assert.equal(internals.catalogHomepage({ homepage: 'http://example.com/acme' }), '', 'plain http is not a link');
    assert.equal(internals.catalogHomepage({ homepage: 'javascript:alert(1)' }), '', 'a javascript: target is never a link');
    assert.equal(internals.catalogHomepage({ homepage: 'data:text/html,<b>x</b>' }), '', 'nor is a data: URL');
    assert.equal(internals.catalogHomepage({ homepage: '' }), '');
    assert.equal(internals.catalogHomepage({}), '');
    assert.equal(internals.catalogHomepage(null), '');
  });

  it('the section renders groups, warn rows, the empty state and per-entry actions', function () {
    const dom = domStub();
    const { catalog } = loadPluginsTab({ document: dom.document });
    const seen = [];
    const entry = Object.assign({}, OWNER_ENTRY, { installed: false, trusted: false });

    const node = catalog.section({
      catalog: {
        entries: [entry, INSTALLED_ENTRY],
        sources: [{ source: 'https://example.com/acme.json', ok: false, code: 'catalog_timeout', message: 'https://example.com/acme.json did not answer within 10000 ms' }],
      },
      busy: false,
      onPreview: function (e) { seen.push(['preview', e.spec]); },
      onInstall: function (e) { seen.push(['install', e.spec]); },
    });

    assert.equal(textOf(findAll(node, function (n) { return n.tagName === 'H3'; })[0]), 'Available plugins', 'the section is headed');
    assert.deepEqual(
      findAll(node, function (n) { return String(n.className).indexOf('plugins-catalog-warn') !== -1; }).map(textOf),
      ['Catalog https://example.com/acme.json unavailable: https://example.com/acme.json did not answer within 10000 ms'],
      'the warn row names the source and the message',
    );
    assert.deepEqual(
      findAll(node, function (n) { return n.getAttribute && n.getAttribute('data-audience'); }).map(function (n) { return n.getAttribute('data-audience'); }),
      ['owner'],
      'one group, its audience on the node — the public core catalog listed nothing here',
    );
    const title = textOf(findAll(node, function (n) { return String(n.className).indexOf('plugins-name') !== -1; })[0]);
    assert.equal(title, 'Acme Owner Tools', 'the entry shows its title');
    assert.deepEqual(
      findAll(node, function (n) { return String(n.className).indexOf('plugins-row-sub') !== -1; }).map(textOf),
      ['The tools we run ourselves.'],
      'and its description',
    );
    const links = findAll(node, function (n) { return n.tagName === 'A'; });
    assert.deepEqual(links.map(function (a) { return a.href; }), ['https://example.com/acme-owner'], 'the https homepage is a link');
    assert.equal(links[0].target, '_blank');
    assert.equal(links[0].rel, 'noopener noreferrer');

    // Actions: an untrusted entry previews, an installed one is an inert pill with no button.
    assert.deepEqual(findAll(node, function (n) { return n.tagName === 'BUTTON'; }).map(textOf), ['Preview']);
    const pill = findAll(node, function (n) { return String(n.className).indexOf('plugins-pill-installed') !== -1; });
    assert.deepEqual(pill.map(textOf), ['installed'], 'an installed entry is a muted pill, no button');
    assert.equal(
      findAll(node, function (n) { return n.getAttribute && n.getAttribute('data-catalog-entry') === 'acme-installed'; })[0].children[1].children.length,
      1,
      'the installed row\'s actions hold the pill alone',
    );
    click(findAll(node, function (n) { return n.tagName === 'BUTTON'; })[0]);
    assert.deepEqual(seen, [['preview', 'acme-owner@1.0.0']], 'Preview routes to the caller\'s preview flow');

    // A trusted entry installs in one click, labelled with the catalog it came from.
    const trusted = catalog.section({
      catalog: { entries: [OWNER_ENTRY], sources: [] },
      busy: false,
      onPreview: function (e) { seen.push(['preview', e.spec]); },
      onInstall: function (e) { seen.push(['install', e.spec]); },
    });
    const trustedButtons = findAll(trusted, function (n) { return n.tagName === 'BUTTON'; });
    assert.deepEqual(trustedButtons.map(textOf), ['Install']);
    assert.deepEqual(
      findAll(trusted, function (n) { return String(n.className).indexOf('plugins-catalog-note') !== -1; }).map(textOf),
      ['from your acme-owner-catalog catalog'],
    );
    click(trustedButtons[0]);
    assert.deepEqual(seen, [['preview', 'acme-owner@1.0.0'], ['install', 'acme-owner@1.0.0']], 'Install routes to the caller\'s install');

    // Nothing configured: one line of help, not an error.
    const empty = catalog.section({ catalog: { entries: [], sources: [] }, busy: false });
    assert.deepEqual(
      findAll(empty, function (n) { return String(n.className).indexOf('plugins-empty') !== -1; }).map(textOf),
      ['No catalogs configured.', 'Catalogs are added under pluginCatalogs in the plugin config file.'],
    );
    assert.equal(findAll(empty, function (n) { return n.tagName === 'BUTTON'; }).length, 0, 'nothing to press');
    // The read that never asked for a catalog (no `catalog` field at all) is the same empty state.
    assert.equal(textOf(findAll(catalog.section({ busy: false }), function (n) { return String(n.className).indexOf('plugins-empty') !== -1; })[0]), 'No catalogs configured.');
    // A catalog with warnings but no entries shows the warnings and no empty-state line.
    const warnsOnly = catalog.section({ catalog: { entries: [], sources: [{ source: '/x.json', ok: false, code: 'catalog_unreadable', message: 'could not read /x.json (ENOENT)' }] }, busy: false });
    assert.equal(findAll(warnsOnly, function (n) { return String(n.className).indexOf('plugins-empty') !== -1; }).length, 0, 'a warn row is not an empty state');
    assert.equal(findAll(warnsOnly, function (n) { return n.tagName === 'BUTTON'; }).length, 0);
  });

  it('the tab reads ?catalog=1 and a trusted Install posts without acknowledgeRisk', async function () {
    const dom = domStub();
    const rootNode = dom.document.createElement('div');
    const sectionNode = dom.document.createElement('div');
    sectionNode.style.display = '';
    dom.byId['setup-plugins-root'] = rootNode;
    dom.byId['setup-section-plugins'] = sectionNode;

    const calls = [];
    const body = {
      plugins: [], installed: [], diagnostics: [], bootedAt: '2026-11-10T00:00:00.000Z',
      catalog: { entries: [OWNER_ENTRY, PUBLIC_ENTRY, INSTALLED_ENTRY], sources: [] },
    };
    const fetchStub = function (url, init) {
      calls.push({ url: url, body: init && init.body ? JSON.parse(init.body) : null });
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(body); } });
    };

    const { api } = loadPluginsTab({ document: dom.document, fetch: fetchStub });
    api.render(true);
    await flush();

    assert.deepEqual(calls.map(function (call) { return call.url; }), ['/api/setup/plugins?catalog=1'], 'the tab\'s one read opts into the catalog');
    const buttons = findAll(rootNode, function (n) { return n.tagName === 'BUTTON'; });
    assert.deepEqual(
      buttons.filter(function (b) { return String(b.className).indexOf('setup-btn-primary') !== -1; }).map(textOf),
      ['Install'],
      'the only one-click install on the page is the trusted catalog entry',
    );

    click(buttons.filter(function (b) { return textOf(b) === 'Install'; })[0]);
    await flush();

    const installs = calls.filter(function (call) { return call.url === '/api/setup/plugins/install'; });
    assert.equal(installs.length, 1, 'exactly one install was posted');
    assert.deepEqual(installs[0].body, { spec: 'acme-owner@1.0.0' }, 'the trusted spec, verbatim');
    assert.equal(Object.prototype.hasOwnProperty.call(installs[0].body, 'acknowledgeRisk'), false, 'one click, no acknowledgement in the body');

    // The untrusted entry previews instead: the spec lands in the existing install input and the
    // existing /inspect flow runs, which is the ONLY path that collects the risk checkbox.
    const previewButton = findAll(rootNode, function (n) { return n.tagName === 'BUTTON' && textOf(n) === 'Preview'; })[0];
    assert.ok(previewButton, 'the untrusted entry offers Preview');
    click(previewButton);
    await flush();

    const inspects = calls.filter(function (call) { return call.url === '/api/setup/plugins/inspect'; });
    assert.equal(inspects.length, 1, 'Preview runs the existing two-step flow');
    assert.deepEqual(inspects[0].body, { spec: 'acme-public@2.0.0' }, 'with the entry\'s own spec');
    assert.equal(
      calls.filter(function (call) { return call.url === '/api/setup/plugins/install' && call.body && call.body.spec === 'acme-public@2.0.0'; }).length,
      0,
      'an untrusted spec never reaches /install from the catalog — the checkbox flow owns it',
    );
    const input = findAll(rootNode, function (n) { return n.id === 'setup-plugins-spec'; })[0];
    assert.equal(input.value, 'acme-public@2.0.0', 'the install input is filled from the entry');
  });

  // The catalog's own script is textContent-only and holds no request of its own.
  it('plugins-tab-catalog.js fetches nothing and publishes one frozen global', function () {
    assert.ok(CATALOG_SOURCE.indexOf('fetch(') === -1, 'the section is markup only — the tab does the requests');
    assert.match(CATALOG_SOURCE, /window\.PluginsTabCatalog = Object\.freeze\(/, 'the single global is frozen at the point of publication');
    assert.ok(!/\balert\s*\(/.test(CATALOG_SOURCE), 'a failure is reported in the tab, never with alert()');
    assert.ok(CATALOG_SOURCE.indexOf('/api/plugins/') === -1, 'never the plugin-owned /api/plugins/* namespace');
  });
});

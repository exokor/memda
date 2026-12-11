'use strict';

// The desktop page's browser libraries are vendored by bin/vendor-browser-libs.js from exact-pinned
// npm packages. These tests bind every vendored byte to its package-lock.json row, prove each file
// defines the global the page calls, keep the sidecar set equal to the generator's LIBS table, and
// require every vendored script to move the desktop asset epoch. The vendor boot check's unit tests
// (public/js/core/vendor-boot-check.js) live here too.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const generator = require('../bin/vendor-browser-libs.js');
const { createResolver } = require('../bin/lib/package-lock-resolve');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const ROOT = path.join(__dirname, '..');
// Same layout-agnostic lockfile/row/installed resolution the generators use, so this test
// passes in tools (per-project lockfile) and in the memda-oss workspace (one hoisted lock).
const resolver = createResolver(ROOT);
const REPO_ROOT = path.join(ROOT, '../..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const { LIBS } = generator;
const VENDOR_DIR = path.join(ROOT, 'public', 'js', 'vendor');
const BOOT_CHECK = path.join(ROOT, 'public', 'js', 'core', 'vendor-boot-check.js');
// Sidecars in public/js/vendor/ that other generators own (bin/vendor-xterm.js; the phone's DOMPurify;
// the CTM-patched @xterm/addon-webgl bundle, a hand-vendored build with its own manifest).
const OTHER_SIDECARS = new Set(['xterm-6.0.0-ctm.json', 'dompurify-3.4.17.json', 'addon-webgl-0.19.0.json']);

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function desktopShellFiles() {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'init', '12.js'), 'utf8');
  const match = /^S\.DESKTOP_SHELL_FILES = Object\.freeze\(\[[\s\S]*?\]\);$/m.exec(src);
  assert.ok(match, 'server/init/12.js declares S.DESKTOP_SHELL_FILES');
  const sandbox = { S: {} };
  vm.runInNewContext(match[0], sandbox);
  return new Set(sandbox.S.DESKTOP_SHELL_FILES);
}

/** A vm-realm array as a plain array of this realm (deepStrictEqual compares prototypes). */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Evaluate a classic browser script in a fresh vm realm whose global is also window/self. */
function evalBrowserScript(file, extra = {}) {
  const ctx = { console: { log() {}, warn() {}, error() {} }, queueMicrotask, setTimeout, clearTimeout, ...extra };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return ctx;
}

test('every sidecar binds its files to the package-lock.json row and the exact devDependency pin', () => {
  const pkg = readJson(path.join(ROOT, 'package.json'));
  const lock = resolver.read();
  assert.equal(LIBS.length, 5, 'five libraries vendored (DOMPurify reuses the phone copy)');
  for (const lib of LIBS) {
    const realName = lib.realName || lib.pkg;
    const pin = pkg.devDependencies[lib.pkg];
    assert.equal(pin, lib.realName ? `npm:${realName}@${lib.version}` : lib.version, `${lib.pkg} exact pin`);
    const lockRow = resolver.row(lock, lib.pkg);
    assert.ok(lockRow, `${lib.pkg} lockfile row`);
    assert.equal(lockRow.version, lib.version, `${lib.pkg} lockfile version`);
    const sidecar = readJson(path.join(ROOT, lib.sidecar));
    assert.equal(sidecar.package, realName);
    assert.equal(sidecar.version, lib.version);
    assert.equal(sidecar.integrity, lockRow.integrity, `${lib.pkg} sidecar integrity equals the lockfile`);
    assert.deepEqual(Object.keys(sidecar.files).sort(), Object.keys(lib.files).sort(), `${lib.pkg} sidecar lists every target`);
    for (const [target, meta] of Object.entries(sidecar.files)) {
      assert.match(path.basename(target), new RegExp(`-${lib.version.replace(/\./g, '\\.')}\\.`), `${target} keeps <name>-<version>`);
      const data = fs.readFileSync(path.join(ROOT, target));
      assert.equal(data.length, meta.bytes, `${target} bytes`);
      assert.equal(sha256(data), meta.sha256, `${target} sha256 (vendored files are never hand-edited)`);
    }
    assert.ok(Object.keys(lib.files).some((target) => /LICENSE/.test(target)), `${lib.pkg} ships its LICENSE`);
  }
});

test('the sidecar set in public/js/vendor/ equals the generator LIBS table', () => {
  const onDisk = fs.readdirSync(VENDOR_DIR)
    .filter((name) => name.endsWith('.json') && !OTHER_SIDECARS.has(name))
    .sort();
  const fromLibs = LIBS.map((lib) => path.basename(lib.sidecar)).sort();
  assert.deepEqual(onDisk, fromLibs);
});

test('every vendored script (and the desktop DOMPurify) moves the desktop asset epoch', () => {
  const watched = desktopShellFiles();
  const scripts = LIBS.flatMap((lib) => Object.keys(lib.files).filter((target) => target.endsWith('.js')));
  scripts.push('public/js/vendor/dompurify-3.4.17.min.js', 'public/js/core/vendor-boot-check.js');
  for (const rel of scripts) {
    assert.ok(watched.has(`${CTM_DIR}/${rel}`), `DESKTOP_SHELL_FILES lists ${rel}`);
  }
});

test('each vendored script defines the global the page calls', () => {
  const checks = {
    'public/js/vendor/marked-15.0.12.min.js': (g) => typeof g.marked.parse === 'function'
      && g.marked.parse('**x**').includes('<strong>x</strong>'),
    'public/js/vendor/highlight-11.9.0.min.js': (g) => typeof g.hljs.highlight === 'function'
      && g.hljs.highlight('const a = 1;', { language: 'javascript' }).value.includes('hljs-keyword'),
    'public/js/vendor/addon-fit-0.11.0.js': (g) => typeof g.FitAddon.FitAddon === 'function'
      && typeof new g.FitAddon.FitAddon().proposeDimensions === 'function',
    'public/js/vendor/addon-search-0.16.0.js': (g) => typeof g.SearchAddon.SearchAddon === 'function',
    'public/js/vendor/html2canvas-1.4.1.min.js': (g) => typeof g.html2canvas === 'function',
  };
  // html2canvas probes document.createElement('a') and location.href while it loads.
  const realmExtras = {
    'public/js/vendor/html2canvas-1.4.1.min.js': {
      location: { href: 'http://localhost/' },
      document: { createElement: () => ({ style: {}, getContext: () => null }) },
    },
  };
  const vendoredScripts = LIBS.flatMap((lib) => Object.keys(lib.files).filter((target) => target.endsWith('.js'))).sort();
  assert.deepEqual(Object.keys(checks).sort(), vendoredScripts, 'every vendored script has a global check');
  for (const [rel, check] of Object.entries(checks)) {
    const g = evalBrowserScript(path.join(ROOT, rel), realmExtras[rel]);
    assert.equal(check(g), true, `${rel} defines its global`);
  }
});

test('the desktop DOMPurify is the vendored 3.4.17 copy', () => {
  const g = evalBrowserScript(path.join(VENDOR_DIR, 'dompurify-3.4.17.min.js'));
  // No DOM in a vm realm, so DOMPurify reports isSupported=false and omits sanitize(); the browser
  // page's own check is tests/rendering/scenarios/offline-vendor-boot.spec.js.
  assert.equal(g.DOMPurify.version, '3.4.17');
});

function runGenerator(libs) {
  const errors = [];
  const logs = [];
  const savedExitCode = process.exitCode;
  const savedError = console.error;
  const savedLog = console.log;
  let exitCode;
  console.error = (...args) => errors.push(args.join(' '));
  console.log = (...args) => logs.push(args.join(' '));
  try {
    process.exitCode = undefined;
    generator.main(libs);
    exitCode = process.exitCode;
  } finally {
    process.exitCode = savedExitCode;
    console.error = savedError;
    console.log = savedLog;
  }
  return { exitCode, errors, logs };
}

// Uses @xterm/xterm (an exact-pinned devDependency present in every checkout) rather than one
// of the new libs, so the test does not depend on a box having re-run npm ci since this change.
test('a LIBS version the installed package does not match makes the generator exit non-zero naming the package', () => {
  const installed = JSON.parse(fs.readFileSync(path.join(resolver.installed('@xterm/xterm'), 'package.json'), 'utf8')).version;
  const { exitCode, errors, logs } = runGenerator([
    { pkg: '@xterm/xterm', version: '0.0.0-mismatch', files: {}, sidecar: 'public/js/vendor/never-written.json' },
  ]);
  assert.equal(exitCode, 1, 'generator exits non-zero');
  assert.deepEqual(errors, ['[vendor-browser-libs] @xterm/xterm: expected version 0.0.0-mismatch, installed ' + installed]);
  assert.deepEqual(logs, [], 'nothing reported as written');
});

test('a package that is not installed is named, with the npm ci remedy, and nothing is written', () => {
  const { exitCode, errors, logs } = runGenerator([
    { pkg: '@ctm-test/definitely-not-installed', version: '1.0.0', files: {}, sidecar: 'public/js/vendor/never-written.json' },
  ]);
  assert.equal(exitCode, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^\[vendor-browser-libs\] @ctm-test\/definitely-not-installed: not installed \(ENOENT\); run npm ci$/);
  assert.deepEqual(logs, []);
});

// --- vendor boot check (public/js/core/vendor-boot-check.js) -------------------------------------

function fakeDocument() {
  const byId = new Map();
  const docListeners = {};
  const register = (node) => {
    if (node.id) byId.set(node.id, node);
    node.children.forEach(register);
  };
  const createElement = (tag) => ({
    tagName: String(tag).toUpperCase(),
    id: '',
    type: '',
    textContent: '',
    style: {},
    attributes: {},
    children: [],
    listeners: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    appendChild(child) { this.children.push(child); return child; },
    insertBefore(child) { this.children.unshift(child); register(child); return child; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    get firstChild() { return this.children[0] || null; },
  });
  const body = createElement('body');
  return {
    body,
    createElement,
    getElementById: (id) => byId.get(id) || null,
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    fire(type) { (docListeners[type] || []).splice(0).forEach((fn) => fn()); },
    listenerCount: (type) => (docListeners[type] || []).length,
  };
}

function fakeSink() {
  const reports = [];
  return { reports, report(scope, error, details) { reports.push({ scope, message: error.message, details }); return { first: reports.length === 1 }; } };
}

function presentVendorGlobals() {
  const fn = function () {};
  return {
    Terminal: fn,
    FitAddon: { FitAddon: fn },
    SearchAddon: { SearchAddon: fn },
    marked: { parse: fn },
    DOMPurify: { sanitize: fn },
    hljs: { highlight: fn },
    html2canvas: fn,
  };
}

function runBootCheck(extra) {
  return evalBrowserScript(BOOT_CHECK, extra);
}

test('with every vendor global present there is no banner and no report', () => {
  const document = fakeDocument();
  const sink = fakeSink();
  const g = runBootCheck({ document, ClientErrors: sink, ...presentVendorGlobals() });
  assert.deepEqual(plain(g.__ctmVendorCheck.missing), []);
  assert.equal(document.getElementById('ctm-vendor-asset-banner'), null);
  assert.equal(document.body.children.length, 0);
  assert.equal(sink.reports.length, 0);
  assert.equal(document.listenerCount('DOMContentLoaded'), 0);
});

test('checkVendorLibs() called 3x reports once and inserts one banner', () => {
  const document = fakeDocument();
  const sink = fakeSink();
  const globals = presentVendorGlobals();
  delete globals.FitAddon;
  const g = runBootCheck({ document, ClientErrors: sink, __ctmVendorLoadErrors: ['addon-fit'], ...globals });
  g.CTMVendorBootCheck.checkVendorLibs();
  g.CTMVendorBootCheck.checkVendorLibs();
  assert.equal(sink.reports.length, 1);
  assert.equal(sink.reports[0].scope, 'vendor-asset-missing');
  assert.deepEqual(plain(sink.reports[0].details.missing), ['addon-fit']);
  assert.deepEqual(plain(sink.reports[0].details.loadErrors), ['addon-fit']);
  assert.equal(document.body.children.length, 1);
  const banner = document.getElementById('ctm-vendor-asset-banner');
  assert.ok(banner);
  assert.equal(banner.attributes.role, 'alert');
  assert.match(banner.children[0].textContent, /^Part of CTM didn't load \(addon-fit\)\. Sessions, terminals or rendering may be incomplete\.$/);
});

test('the banner Reload button calls location.reload()', () => {
  const document = fakeDocument();
  let reloads = 0;
  runBootCheck({ document, location: { reload() { reloads += 1; } } });
  const banner = document.getElementById('ctm-vendor-asset-banner');
  assert.ok(banner, 'banner shown when every library is missing');
  const button = banner.children.find((child) => child.tagName === 'BUTTON');
  assert.equal(button.textContent, 'Reload');
  assert.equal(reloads, 0);
  button.listeners.click.forEach((fn) => fn());
  assert.equal(reloads, 1);
});

test('the boot check reports from one DOMContentLoaded listener when ClientErrors loads later', () => {
  const document = fakeDocument();
  const globals = presentVendorGlobals();
  delete globals.html2canvas;
  delete globals.marked;
  const g = runBootCheck({ document, ...globals });
  assert.ok(document.getElementById('ctm-vendor-asset-banner'), 'banner shown immediately');
  assert.match(document.getElementById('ctm-vendor-asset-banner').children[0].textContent,
    /\(marked: loaded without its global, html2canvas: loaded without its global\)/);
  assert.equal(document.listenerCount('DOMContentLoaded'), 1);
  const sink = fakeSink();
  g.ClientErrors = sink;
  g.CTMVendorBootCheck.checkVendorLibs();
  assert.equal(sink.reports.length, 0, 'a repeat check never reports on its own');
  document.fire('DOMContentLoaded');
  assert.equal(sink.reports.length, 1);
  assert.deepEqual(plain(sink.reports[0].details.missing), ['marked', 'html2canvas']);
  assert.equal(document.body.children.length, 1);
});

test('the boot check waits for the body when it runs before <body> is parsed', () => {
  const document = fakeDocument();
  const body = document.body;
  document.body = null;
  runBootCheck({ document });
  assert.equal(body.children.length, 0);
  document.body = body;
  document.fire('DOMContentLoaded');
  assert.ok(document.getElementById('ctm-vendor-asset-banner'));
  assert.equal(body.children.length, 1);
});

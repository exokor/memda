'use strict';

// @test-inputs: ../public/m/machines.js ../public/js/machine-pool-hub-bridge.js ../public/js/machine-pool-shared.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js ../public/js/fleet-settings-view.js ../public/js/machine-access-shared.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/m/sw.js ../public/m/index.html

// The phone's credential badge
// for a machine reached through a link reads "Through a link".
//
// A reach row (`transport:'reach'`, lib/api/machines.js) carries no `peerCredential` of its own, so
// the badge's fall-through read "No credential" — a lie about a machine the hub is talking to right
// then. This spec pins the reach case, and the one it must not disturb: the ordinary no-credential
// row still says so.
//
// Loaded through the same realm as tests/phone-machines.test.js: public/js/machine-pool-shared.js
// first, then public/m/machines.js, both as shipped.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PAGE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'machines.js'), 'utf8');

const NOW = 1761000000000;

// Badges built inside the vm realm carry that realm's prototypes, so a structural compare goes
// through JSON — the same rule every other client spec in this project uses.
const plain = (value) => JSON.parse(JSON.stringify(value));

// One realm, the listed scripts run in order. `entries` is [{ source, filename }].
function runPhoneRealm(entries) {
  const context = {
    console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite,
    URL,
  };
  vm.createContext(context);
  for (const entry of entries) vm.runInContext(entry.source, context, { filename: entry.filename });
  assert.ok(context.CtmPhoneMachines && typeof context.CtmPhoneMachines.create === 'function',
    'public/m/machines.js must publish CtmPhoneMachines for public/m/app.js');
  return context.CtmPhoneMachines;
}

function loadPhoneMachines() {
  // public/m/index.html order: the phone card IS the shared view model's card.
  // The pending trio rides machine-access-shared.js and the coordinator surface
  // rides fleet-settings-view.js — the pinned phone shell carries no separate scripts for either.
  const entries = ['machine-pool-hub-bridge.js', 'machine-pool-shared.js', 'machines-view-model.js', 'machines-card-html.js', 'fleet-settings-view.js', 'machine-access-shared.js', 'machine-hub-presenter.js']
    .map((name) => ({ source: fs.readFileSync(path.join(ROOT, 'public', 'js', name), 'utf8'), filename: 'js/' + name }));
  entries.push({ source: PAGE_SOURCE, filename: 'm/machines.js' });
  return runPhoneRealm(entries);
}

function mountPage(api, machines) {
  const surface = api.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: () => Promise.reject(new Error('no transport in this spec')),
    toast: () => {},
  });
  surface.state.machines = (machines || []).map((machine) => ({ ...machine }));
  return surface;
}

test('a reach row’s badge reads "Through a link", never "No credential"', () => {
  const api = loadPhoneMachines();
  const badge = api.credentialBadge({
    instanceId: 'reach-member',
    displayName: 'Example Book',
    transport: 'reach',
    url: 'http://127.0.0.1:41234',
    health: 'reachable',
  }, false);
  assert.equal(badge.text, 'Through a link', `the badge names the transport (got ${JSON.stringify(badge)})`);
  assert.equal(badge.cred, 'reach', 'the cred key is its own class, not "missing"');
  assert.equal(badge.title, 'Reached through a link this machine allowed');
  assert.equal(badge.action, '', 'a linked machine offers no pool action');
  assert.notEqual(badge.text, 'No credential');
});

test('the reach badge reaches the card markup', () => {
  const api = loadPhoneMachines();
  const machine = {
    instanceId: 'reach-member',
    displayName: 'Example Book',
    transport: 'reach',
    url: 'http://127.0.0.1:41234',
    urls: ['http://127.0.0.1:41234'],
    health: 'reachable',
    enabled: true,
  };
  const surface = mountPage(api, [machine]);
  const html = surface.machineCardHtml(machine, []);
  // The phone card is the shared card — the reached row states the link in words.
  assert.match(String(html),
    /<div class="mp-fact" data-access-row="reached" data-el="B25" data-reach-path="none"><dt>Reached<\/dt><dd>Through the coordinator \(coordinator\)<\/dd><\/div>/,
    `the card carries the reached row (got ${String(html).slice(0, 400)})`);
  assert.equal(String(html).includes('No credential'), false, 'never the missing-credential wording');
  assert.equal(String(html).includes('No way to reach it yet'), false, 'nor the shared card\'s missing-credential line');
});

test('the ordinary badges are unchanged (self / pool / env / no credential)', () => {
  const api = loadPhoneMachines();
  const selfBadge = api.credentialBadge({ instanceId: 'me' }, true);
  assert.equal(selfBadge.cred, 'self');
  assert.equal(selfBadge.text, 'This computer');
  // A row that is BOTH self and (impossibly) reach still reads as This computer: self wins.
  assert.equal(api.credentialBadge({ instanceId: 'me', transport: 'reach' }, true).text, 'This computer');

  assert.deepEqual(plain(api.credentialBadge({ peerCredential: 'pool' }, false)), {
    text: 'Pool', cred: 'pool', title: 'Dialled with the shared pool secret', action: '',
  });
  assert.deepEqual(plain(api.credentialBadge({ peerCredential: 'env' }, false)), {
    text: 'Env token', cred: 'env', title: 'Legacy env token — a one-way member', action: 'upgrade-connection',
  });
  assert.deepEqual(plain(api.credentialBadge({}, false)), {
    text: 'No credential', cred: 'missing', title: 'No credential this hub can dial it with', action: '',
  });
  assert.deepEqual(plain(api.credentialBadge(null, false)), {
    text: 'No credential', cred: 'missing', title: 'No credential this hub can dial it with', action: '',
  });
});

// ── Offline More page: the cached shell must hold every script the phone page loads ───────────────
// public/m/sw.js precaches SHELL_ASSETS; public/m/index.html loads its scripts as classic tags. A
// script the page loads but the worker never caches is a missing global on an offline boot. The
// Machines card shows this as an empty or broken card (machinesCardShellHtml lives in
// machines-view-model.js). The harness below runs the REAL worker source in a vm realm. One appended
// observer line exposes its own SHELL_ASSETS / cache key function to this spec; the product exports
// nothing. The harness then drives the worker's own install handler against the physical files under
// public/ and runs the machine-card chain from what that install CACHED, in index.html order.

const PUBLIC = path.join(ROOT, 'public');
const ORIGIN = 'https://phone.example.test';
const ASSET_QUERY = '?v=__CTM_MOBILE_ASSET__';

// The five shared card dependencies, then the page, by canonical path (the order is read from
// index.html, not from this list).
const MACHINE_CARD_CHAIN = [
  '/js/machine-pool-hub-bridge.js', '/js/machine-pool-shared.js', '/js/machines-view-model.js', '/js/machines-card-html.js',
  '/js/fleet-settings-view.js', '/js/machine-access-shared.js', '/js/machine-hub-presenter.js',
  '/m/machines.js',
];

// The nine direct scripts diagnosed missing from the cached shell (machines-card-html.js,
// the card builders split out of machines-view-model.js).
const DIAGNOSED_OMISSIONS = [
  '/js/agent-command.js', '/js/native-subagent-review.js', '/js/review-target.js',
  '/js/memda/location.js', '/js/memda/slack-cards.js', '/js/machines-view-model.js',
  '/js/machines-card-html.js', '/js/fleet-settings-view.js', '/js/restart-banner-policy.js',
];

/** The physical file a same-origin path serves, confined to public/ (a directory serves index.html). */
function physicalPath(pathname) {
  assert.match(pathname, /^\/(?!\/)/, `${pathname} must be an origin-relative path`);
  assert.doesNotMatch(pathname, /(?:^|\/)\.\.?(?:\/|$)|%|\\/, `${pathname} must carry no dot segment, escape or backslash`);
  const file = path.resolve(PUBLIC, '.' + (pathname.endsWith('/') ? pathname + 'index.html' : pathname));
  assert.ok(file.startsWith(PUBLIC + path.sep), `${pathname} must resolve inside public/ (got ${file})`);
  return file;
}

/** public/m/index.html's direct external scripts, in document order, each proven a classic same-origin tag. */
function indexDirectScripts() {
  const html = fs.readFileSync(path.join(PUBLIC, 'm', 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const scripts = [];
  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = match[1];
    if (!/\bsrc\s*=/i.test(attrs)) continue; // inline script: nothing to fetch
    const src = /\bsrc="([^"]+)"/i.exec(attrs);
    assert.ok(src, `a script src must be double-quoted (got <script${attrs}>)`);
    const type = /\btype\s*=\s*"([^"]*)"/i.exec(attrs);
    assert.ok(!type || /^(?:text|application)\/javascript$/i.test(type[1]), `<script${attrs}> must be a classic script`);
    assert.doesNotMatch(attrs, /\b(?:async|defer|nomodule)\b/i, `<script${attrs}> must run in document order`);
    const url = new URL(src[1], ORIGIN + '/m/');
    assert.equal(url.origin, ORIGIN, `${src[1]} must be same-origin`);
    assert.ok(url.search === '' || url.search === ASSET_QUERY, `${src[1]} carries only the asset version query`);
    assert.match(url.pathname, /\.js$/, `${src[1]} is a script path`);
    assert.ok(fs.statSync(physicalPath(url.pathname)).isFile(), `${src[1]} is a real file under public/`);
    scripts.push({ src: src[1], url });
  }
  assert.ok(scripts.length > 0, 'public/m/index.html loads external scripts');
  return scripts;
}

/** A served-file response the worker's own isCacheableShellResponse accepts (or a 404 for a missing file). */
function servedResponse(requestUrl) {
  const url = new URL(requestUrl);
  const file = url.origin === ORIGIN ? physicalPath(url.pathname) : '';
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return { ok: false, status: 404, redirected: false, type: 'basic', url: requestUrl, body: null, clone() { return this; } };
  }
  const body = fs.readFileSync(file);
  const make = () => ({ ok: true, status: 200, redirected: false, type: 'basic', url: requestUrl, body, file, clone: make });
  return make();
}

/** Run the real public/m/sw.js and its install handler; return the observed allowlist and the filled cache. */
async function installShellCache() {
  const swFile = path.join(PUBLIC, 'm', 'sw.js');
  const listeners = {};
  const caches = new Map();
  class Request {
    constructor(url, init) { this.url = String(url); this.method = 'GET'; this.cache = init && init.cache; }
  }
  const context = {
    console, URL, Request,
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: async () => {},
    },
    caches: {
      open: async (name) => {
        if (!caches.has(name)) caches.set(name, new Map());
        const store = caches.get(name);
        return { put: async (key, response) => { store.set(String(key), response); } };
      },
    },
    fetch: async (request) => servedResponse(request.url),
  };
  vm.createContext(context);
  // Harness-only observer: the worker's own top-level bindings, read from inside its own script.
  const observer = '\n;globalThis.__ctmSwObserved = { CACHE_NAME, SHELL_ASSETS: SHELL_ASSETS.slice(), shellCacheKey, isEligibleShellRequest };\n';
  vm.runInContext(fs.readFileSync(swFile, 'utf8') + observer, context, { filename: swFile });
  const observed = context.__ctmSwObserved;
  assert.ok(observed && Array.isArray(observed.SHELL_ASSETS), 'public/m/sw.js declares SHELL_ASSETS');
  assert.equal(typeof listeners.install, 'function', 'public/m/sw.js installs an install handler');
  for (const asset of observed.SHELL_ASSETS) {
    assert.equal(typeof asset, 'string', 'every SHELL_ASSETS entry is a URL string');
    physicalPath(new URL(asset, ORIGIN).pathname);
  }
  let pending = null;
  listeners.install({ waitUntil: (promise) => { pending = promise; } });
  assert.ok(pending, 'install hands its work to event.waitUntil');
  await pending;
  const cache = caches.get(observed.CACHE_NAME);
  assert.ok(cache instanceof Map && cache.size > 0, 'install filled the worker\'s own cache');
  /** The cached response the offline worker answers this page URL with, or null. */
  const cachedFor = (url) => {
    if (!observed.isEligibleShellRequest({ method: 'GET' }, url)) return null;
    return cache.get(String(observed.shellCacheKey(url))) || null;
  };
  return { observed, cache, cachedFor };
}

/** The machine-card chain, in index.html order, run from the install cache: an uncached file never runs. */
function loadCachedPhoneMachines(scripts, cachedFor) {
  const chain = scripts.filter((s) => MACHINE_CARD_CHAIN.includes(s.url.pathname));
  assert.deepEqual(chain.map((s) => s.url.pathname).slice().sort(), MACHINE_CARD_CHAIN.slice().sort(),
    'index.html loads each card dependency and the page exactly once');
  assert.equal(chain[chain.length - 1].url.pathname, '/m/machines.js', 'index.html loads every card dependency before m/machines.js');
  const entries = [];
  for (const script of chain) {
    const cached = cachedFor(script.url);
    if (!cached) continue; // offline, the browser cannot load an uncached script: the realm runs without it
    assert.equal(cached.file, physicalPath(script.url.pathname), `${script.src} is cached from its own file`);
    entries.push({ source: cached.body.toString('utf8'), filename: cached.file });
  }
  return runPhoneRealm(entries);
}

test('offline shell: every direct index.html script, and the nine diagnosed ones, are cached by the real worker', async () => {
  const scripts = indexDirectScripts();
  const { cachedFor } = await installShellCache();
  for (const pathname of DIAGNOSED_OMISSIONS) {
    const script = scripts.find((s) => s.url.pathname === pathname);
    assert.ok(script, `public/m/index.html loads ${pathname}`);
    assert.equal(script.src, pathname + ASSET_QUERY, `${pathname} is loaded at its versioned URL`);
    assert.ok(cachedFor(script.url), `public/m/sw.js must cache ${pathname} (canonical key ${ORIGIN}${pathname})`);
  }
  const uncached = scripts.filter((s) => !cachedFor(s.url)).map((s) => s.src);
  assert.deepEqual(uncached, [], 'every script public/m/index.html loads must be in the cached shell');
});

test('offline shell: the cached machine-card chain renders real This Mac / reach / offline cards', async () => {
  const scripts = indexDirectScripts();
  const { cachedFor } = await installShellCache();
  const api = loadCachedPhoneMachines(scripts, cachedFor);
  const reach = {
    instanceId: 'reach-member', displayName: 'Example Book', transport: 'reach',
    url: 'http://127.0.0.1:41234', urls: ['http://127.0.0.1:41234'], health: 'reachable', enabled: true,
  };
  const offline = {
    instanceId: 'offline-member', displayName: 'Old iMac', peerCredential: 'pool',
    url: 'http://203.0.113.20:43123', urls: ['http://203.0.113.20:43123'], health: 'offline', enabled: true,
  };
  const surface = mountPage(api, [reach, offline]);
  surface.state.selfInstanceId = 'this-mac';
  surface.state.selfSettings = { displayName: 'box-c', favorite: false, hidden: false };
  // A history that was read and is empty (not null): the sparkline's own "Loading…" placeholder
  // belongs to a not-yet-read history, which is not the fixture this spec asserts against.
  const emptyHistory = () => ({ samples: [], latest: null, history: { state: 'empty', checkedAt: NOW, lastSampleAt: 0 } });
  surface.state.self = emptyHistory();
  surface.state.histories = { 'reach-member': emptyHistory(), 'offline-member': emptyHistory() };
  const html = String(surface.listHtml());
  const cards = html.split('<article ').slice(1);
  assert.equal(cards.length, 3, `This Mac plus two member cards (got ${html.slice(0, 400)})`);
  const cardFor = (id) => cards.find((card) => card.includes(`data-machine-id="${id}"`)) || '';

  const self = cardFor('this-mac');
  assert.match(self, /data-machine-id="this-mac" data-health="reachable"/, 'This Mac card is its own reachable card');
  assert.ok(self.includes('value="box-c"'), 'This Mac card names the machine');
  assert.ok(self.includes('>This computer</span>'), 'This computer card carries its self chip');
  assert.ok(self.includes('data-section="access"'), 'This Mac card carries its Access section');

  const reachCard = cardFor('reach-member');
  assert.match(reachCard, /data-machine-id="reach-member" data-health="reachable"/);
  assert.ok(reachCard.includes('value="Example Book"'), 'the reach card names the machine');
  assert.ok(reachCard.includes('data-section="access"'), 'the reach card carries its Access section');
  assert.match(reachCard,
    /<div class="mp-fact" data-access-row="reached" data-el="B25" data-reach-path="none"><dt>Reached<\/dt><dd>Through the coordinator \(coordinator\)<\/dd><\/div>/,
    'the reach card states the link in words');

  const offlineCard = cardFor('offline-member');
  assert.match(offlineCard, /data-machine-id="offline-member" data-health="offline"/, 'the offline member is its own offline card');
  assert.ok(offlineCard.includes('value="Old iMac"'), 'the offline card names the machine');
  assert.ok(offlineCard.includes('data-section="access"'), 'the offline card carries its Access section');

  for (const fallback of ['mp-error', 'machines_unavailable', 'Couldn\'t load', 'No other machines registered yet', 'undefined', '[object Object]']) {
    assert.equal(html.includes(fallback), false, `no caught-error or empty fallback (${fallback}) in the cached card markup`);
  }
  assert.doesNotMatch(html, /\bLoading\b/i, 'no loading placeholder in the cached card markup');
});

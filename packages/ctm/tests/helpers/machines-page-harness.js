'use strict';

// The vm harness for tests/machines-page.test.js, moved here verbatim so that frozen test file
// (lint/file-size-freeze.json: frozen files only shrink) can keep its tests while the Machines-page
// cases land. The
// shipped presenters still run in a vm context against this DOM stub; nothing here copies the client.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const PAGE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app', 'machines-page.js'), 'utf8');
// machines-page.js no longer defines sparklineSvg / the container helpers / machineAgoText
// — the ONE shared copy does (public/js/machine-pool-shared.js), loaded into the same vm first,
// exactly as public/index.html loads it before this file.
const SHARED_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-shared.js'), 'utf8');
// The hub-bridge access surface now lives in its own module, loaded IMMEDIATELY BEFORE the pool
// module by public/index.html and public/m/index.html — the page's order is the order below.
const HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
// The card markup is the view model's now (public/js/machines-view-model.js), and the hub
// presenter it shares with the phone (public/js/machine-hub-presenter.js) — both classic scripts
// public/index.html loads before js/app/machines-page.js. A realm WITHOUT them renders no card at all
// (machinesCardShellHtml would be undefined), so the harness loads them in the page's own order.
// The pending trio is no longer its own script — it is folded into
// public/js/machine-access-shared.js (loaded after the view model, exactly as public/index.html loads
// it), so ACCESS_SOURCE below is what carries it into this realm.
// The ONE owner-label helper is a classic script BOTH shells load FIRST (public/index.html:40,
// public/m/index.html:554) — before the view model, and before everything that names a machine. The
// view model reads it off the realm's global (`CTMMachineLabel`) or its own require, so a realm without
// it silently degrades to the row's own display name and can never exercise the ladder (rung 3: the
// host parsed from a well-formed id). Loaded here in the page's order.
const LABEL_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'machine-owner-label.js'), 'utf8');
const VM_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-view-model.js'), 'utf8');
// The view model's coordinator-switch half is
// its own classic script now, loaded by index.html IMMEDIATELY after the view model — so is the hub
// presenter's switch-words half, loaded IMMEDIATELY after the presenter. A realm that renders the
// switch banner/panel, or the presenter's card actions, needs both.
const SWITCH_VIEW_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-switch-view.js'), 'utf8');
// The card HTML builders are their own classic
// script now, loaded by index.html IMMEDIATELY AFTER the view model — a realm that renders a card
// needs BOTH, in that order.
const CARD_HTML_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-card-html.js'), 'utf8');
const HUB_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-presenter.js'), 'utf8');
const HUB_SWITCH_WORDS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-switch-words.js'), 'utf8');
// Fleet settings (Leave pool, Trust all, Show a code moved here) — index.html loads it right after the view model.
const FLEET_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'fleet-settings-view.js'), 'utf8');
// The machine-access presenters live in their own module, loaded after the pool module in
// public/index.html — so the harness runs it after SHARED_SOURCE, exactly like the page does.
const ACCESS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-access-shared.js'), 'utf8');
const PHONE_ORIGIN_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-phone-origin.js'), 'utf8'); // the phone-origin renderer, split out of machine-access-shared.js
// The Join-a-pool flow (public/js/machine-join-pool.js) is its own classic script, loaded by
// public/index.html IMMEDIATELY AFTER machine-access-shared.js — the page's order is the order below.
const JOIN_POOL_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-join-pool.js'), 'utf8');
// The phone-URL readiness surface (public/js/phone-url-readiness-view.js) is its own
// classic script, loaded by public/index.html right after machine-phone-origin.js + machine-join-pool.js.
const PHONE_URL_READINESS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'phone-url-readiness-view.js'), 'utf8');
const COMMANDS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-commands.js'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
// The two frames ride the shared pre-dispatcher (loaded before the page's own switch), because
// index.html's dispatcher is at its hard line ceiling.
const LIVE_DISPATCH_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'ws', 'live-dispatch.js'), 'utf8');

// The clock every render is pinned to: read ONCE here, never inside the code under test (the page
// takes its clock from the injected timer seam, so a tested path never calls Date.now()).
const NOW = 1750000000000;
const STALE_MS = 3 * 60000;

// ── the DOM stub ─────────────────────────────────────────────────────────────────────────────────
function makeNode(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: '',
    className: '',
    value: '',
    title: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    hidden: false,
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    listeners: {},
    style: { display: '', setProperty() {} },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
  };
  el.classList = {
    add(name) { if (!this.contains(name)) el.className = (String(el.className) + ' ' + name).trim(); },
    remove(name) { el.className = String(el.className).split(/\s+/).filter((t) => t && t !== name).join(' '); },
    contains(name) { return String(el.className).split(/\s+/).includes(name); },
    toggle(name, on) {
      const want = on === undefined ? !this.contains(name) : !!on;
      if (want) this.add(name); else this.remove(name);
    },
  };
  return el;
}

function createDom() {
  const byId = new Map();
  const panel = makeNode('div');
  panel.id = 'machines-panel';
  panel.style.display = 'none';      // exactly how public/index.html ships it
  byId.set('machines-panel', panel);
  const grid = makeNode('div');
  grid.id = 'ns-machine-grid';
  byId.set('ns-machine-grid', grid);

  const document = {
    hidden: false,
    // Lazy: the dialog mounts its own markup through innerHTML and then looks the fields up by id.
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, makeNode('div'));
      return byId.get(id);
    },
    createElement: (tag) => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    listeners: {},
    body: makeNode('body'),
    documentElement: makeNode('html'),
  };
  return { document, byId, panel, grid };
}

// ── fixture data ─────────────────────────────────────────────────────────────────────────────────
const member = (id, extra) => Object.assign({
  instanceId: id,
  displayName: 'Box ' + id,
  url: 'http://192.168.1.' + id.slice(-1) + ':3456',
  urls: ['http://192.168.1.' + id.slice(-1) + ':3456'],
  health: 'reachable',
  lastSeenAt: NOW - 60000,
  favorite: 0,
  hidden: 0,
  os: 'darwin',
  arch: 'arm64',
  hostname: 'host-' + id,
  peerCredential: 'pool',
  stats: null,
  agents: { claude: 'signed_in', codex: 'signed_in', checkedAt: NOW },
}, extra || {});

const sample = (at, extra) => Object.assign({
  at,
  cpuPct: 25,
  load1: 1.5,
  cores: 10,
  memUsedBytes: 4 * 1024 * 1024 * 1024,
  memTotalBytes: 16 * 1024 * 1024 * 1024,
  diskFreeBytes: 200 * 1024 * 1024 * 1024,
  gpu: null,
  tasks: { running: 1, needsYou: 0, idle: 2 },
}, extra || {});

// A base64url pairing string built the way lib/machine-pairing.js encodes it.
function pairingString(payload) {
  return 'ctmpair1:' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── the client under test ────────────────────────────────────────────────────────────────────────
function loadMachinesPage(opts) {
  const options = opts || {};
  const machines = options.machines || [];
  const dom = createDom();
  const calls = [];
  const toasts = [];
  const activated = [];
  const pickerRefreshes = { count: 0 };
  const pending = new Map();
  let nextTimer = 1;

  const json = (payload, status) => Promise.resolve({
    ok: (status || 200) < 400,
    status: status || 200,
    json: () => Promise.resolve(payload),
  });
  const pathOf = (url) => String(url).split('?')[0];

  const fetchImpl = (url, init) => {
    const path = pathOf(url);
    calls.push({ path, url: String(url), method: (init && init.method) || 'GET', body: init && init.body });
    if (options.failFetch) return Promise.reject(new Error('fetch failed'));
    if (path === '/api/machines') {
      if ((init && init.method) === 'POST') return json({ ok: true, machine: { instanceId: 'new-box' } }, 201);
      return json({ machines, hubNetworkSuspect: !!options.hubNetworkSuspect });
    }
    if (path === '/api/machine-self') {
      if ((init && init.method) === 'POST') {
        if (options.selfFails) return json({ error: 'machine_unreachable' }, 503);
        return json({ ok: true, self: { displayName: 'renamed', favorite: 0, hidden: 0 } });
      }
      return json({ ok: true, self: { displayName: 'This Mac', favorite: 0, hidden: 0 } });
    }
    if (path === '/api/host/stats') {
      const since = Number((String(url).match(/since=(\d+)/) || [])[1] || 0);
      const id = (String(url).match(/machine=([^&]+)/) || [])[1] || '';
      const samples = [sample(since + 1000, { cpuPct: 10 }), sample(since + 2000, { cpuPct: 30 }), sample(NOW) ];
      return json({ ok: true, instanceId: id || 'self-1', latest: samples[samples.length - 1], samples });
    }
    if (path === '/api/machines/pair') {
      // The refusal shape the client must map — a code the server named, not free text.
      if (options.pairFails) return json({ ok: false, error: options.pairFails }, options.pairFailsStatus || 409);
      return json({ ok: true, machine: { instanceId: 'joined' }, already: !!options.pairAlready }, 201);
    }
    // The ONE self status read. `options.accessStatus` is what the hub answered; an older hub
    // 404s, which the client must render as "unknown" rather than as a failed page.
    if (path === '/api/access/status') {
      if (options.accessStatusFails) return json({ ok: false, error: 'not_found' }, 404);
      return json(options.accessStatus || { ok: true, schema: 1, instanceId: 'self-1', checkedAt: NOW, revision: 1, methods: [] });
    }
    if (path === '/api/machine-pairing/offers') {
      // `reach` drives the Show-a-code copy. Default = the older server's silence (no field).
      const reach = options.offerReach || null;
      const pairing = reach && reach.state === 'setup_required'
        ? ''
        : pairingString({ v: 1, i: 'self-1', n: 'This Mac', u: ['http://localhost:3456'], c: 'BCDFGHJK' });
      return json(Object.assign({ ok: true, code: 'BCDF-GHJK', pairingString: pairing }, reach ? { reach } : {}), 201);
    }
    if (path === '/api/pool/leave') return json({ ok: true, removed: 2 });
    // "in a pool" comes from GET /api/pool/status, never from the registry row count.
    if (path === '/api/pool/status') return json(Object.assign({ ok: true, hasPool: false, members: [] }, options.poolStatus || {}));
    // The hub-bridge surface. Trust/grant writes echo what they were sent, so a test can
    // assert the exact body the client built from the recorded `calls` entry.
    if (path === '/api/hub-bridge/trust') {
      if ((init && init.method) === 'PUT') {
        if (options.trustPutFails) return json({ error: 'trust_invalid' }, 400);
        return json(Object.assign({ ok: true, v: 1 }, JSON.parse(String((init && init.body) || '{}'))));
      }
      return json(trustBody(options.trust));
    }
    if (path === '/api/hub-bridge/grants') {
      if ((init && init.method) === 'POST') {
        if (options.grantFails) return json({ error: 'hub_grant_denied' }, 403);
        return json({ ok: true, grant: JSON.parse(String((init && init.body) || '{}')) }, 201);
      }
      if ((init && init.method) === 'DELETE') return json({ ok: true, revoked: 1 });
      return json(grantsBody(options.grants));
    }
    if (path.indexOf('/api/hub-bridge/pending/') === 0) {
      if (options.denyFails) return json({ error: 'pending_not_found' }, 404);
      return json({ ok: true, denied: true });
    }
    if (path === '/api/hub-bridge/audit') {
      const id = decodeURIComponent((String(url).match(/machineId=([^&]+)/) || [])[1] || '');
      return json({ ok: true, entries: ((options.audit || {})[id]) || [] });
    }
    return json({ ok: true });
  };

  const timers = {
    set(fn, ms) {
      const id = nextTimer++;
      pending.set(id, { fn, ms });
      return id;
    },
    clear(id) { pending.delete(id); },
    now: () => (typeof options.now === 'function' ? options.now() : NOW),
  };

  const context = {
    console,
    JSON,
    Promise,
    Number,
    Math,
    Object,
    Array,
    String,
    Boolean,
    isFinite: Number.isFinite,
    Date,
    atob: (value) => Buffer.from(String(value), 'base64').toString('binary'),
    escape,
    decodeURIComponent,
    encodeURIComponent,
    location: { hash: '', hostname: 'localhost', pathname: '/', search: '' },
    state: { token: 'test-token', clientId: 'client-1' },
    document: dom.document,
    fetch: fetchImpl,
    escHtml: (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    timeAgo: () => '5m ago',
    toast: (message) => { toasts.push(String(message)); },
    confirm: () => true,
    activateTab: (id) => { activated.push(id); },
    showNewSessionModal: () => { activated.push('new-session-modal'); },
    _selectMachineCard: () => {},
    loadNewSessionMachines: () => { pickerRefreshes.count += 1; },
  };

  vm.createContext(context);
  // Exactly public/index.html's order: owner-label helper (line 40) → hub bridge → pool-shared → view
  // model → switch view → card html → fleet settings → access-shared → join-pool → hub presenter →
  // switch words → page.
  vm.runInContext(LABEL_SOURCE, context, { filename: 'machine-owner-label.js' });
  vm.runInContext(HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  vm.runInContext(VM_SOURCE, context, { filename: 'machines-view-model.js' });
  vm.runInContext(SWITCH_VIEW_SOURCE, context, { filename: 'machines-switch-view.js' });
  vm.runInContext(CARD_HTML_SOURCE, context, { filename: 'machines-card-html.js' });
  vm.runInContext(FLEET_SOURCE, context, { filename: 'fleet-settings-view.js' });
  vm.runInContext(ACCESS_SOURCE, context, { filename: 'machine-access-shared.js' });
  vm.runInContext(PHONE_ORIGIN_SOURCE, context, { filename: 'machine-phone-origin.js' });
  vm.runInContext(JOIN_POOL_SOURCE, context, { filename: 'machine-join-pool.js' });
  vm.runInContext(PHONE_URL_READINESS_SOURCE, context, { filename: 'phone-url-readiness-view.js' });
  vm.runInContext(HUB_SOURCE, context, { filename: 'machine-hub-presenter.js' });
  vm.runInContext(HUB_SWITCH_WORDS_SOURCE, context, { filename: 'machine-hub-switch-words.js' });
  vm.runInContext(PAGE_SOURCE, context, { filename: 'machines-page.js' });
  context.machinesPageSetTimers(timers);

  return {
    context, dom, calls, toasts, activated, pickerRefreshes, timers, pending,
    cardCount: () => (String(dom.panel.innerHTML).match(/class="machine-page-card/g) || []).length,
    callsTo: (path) => calls.filter((call) => call.path === path),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// Access-block fixtures the harness's fetch stub answers with by default (also used by the tests).
const trustBody = (extra) => Object.assign({ v: 1, default: 'ask', machines: {} }, extra || {});
const grantsBody = (extra) => Object.assign({ ok: true, grants: [], pending: [] }, extra || {});

module.exports = {
  trustBody,
  grantsBody,
  ROOT,
  PAGE_SOURCE,
  SHARED_SOURCE,
  HUB_BRIDGE_SOURCE,
  LABEL_SOURCE,
  VM_SOURCE,
  SWITCH_VIEW_SOURCE,
  CARD_HTML_SOURCE,
  HUB_SOURCE,
  HUB_SWITCH_WORDS_SOURCE,
  ACCESS_SOURCE,
  PHONE_ORIGIN_SOURCE,
  JOIN_POOL_SOURCE,
  PHONE_URL_READINESS_SOURCE,
  COMMANDS_SOURCE,
  INDEX_SOURCE,
  LIVE_DISPATCH_SOURCE,
  NOW,
  STALE_MS,
  makeNode,
  createDom,
  member,
  sample,
  pairingString,
  loadMachinesPage,
  flush,
};

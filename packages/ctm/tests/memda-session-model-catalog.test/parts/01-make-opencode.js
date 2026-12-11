'use strict';
// @test-inputs: ../../../public/js/memda-session.js
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const BOX = 'box-1';
const BOX_SENTENCE = "/delegate on Box uses glm-5-3 through a route Box can't reach.";



// Returns up to `limit` rows where ctm and memda disagree, with both outputs.
function wireMismatches(ctm, memda, rows, limit = 10) {
  const out = [];
  const calls = {
    canonicalModelId: (m, id, p) => m.canonicalModelId(id, p),
    canonicalProviderType: (m, id, p) => m.canonicalProviderType(id, p),
    stripSessionModelAlias: (m, id) => m.stripSessionModelAlias(id),
  };
  for (const [id, provider] of rows) {
    for (const [fn, call] of Object.entries(calls)) {
      const a = call(ctm, id, provider);
      const b = call(memda, id, provider);
      if (a !== b) out.push({ fn, id, provider, ctm: a, memda: b });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function desktopPicker() {
  const source = fs.readFileSync(path.resolve(S.__dirname, '../public/js/memda-session.js'), 'utf8');
  const names = ['isLegacyModel', 'normalizeMemdaModels', 'normalizeModelCapabilities', 'modelBlocksSelection', 'modelCodingTagText', 'modelCatalogCountLine'];
  const body = names.map((n) => S.extractFunctionSource(source, n, { kind: 'function' }).text).join('\n');
  const ctx = {
    normalizeProviderTypeToken: (v) => String(v || ''),
    normalizeSessionModelId: (v) => String(v || ''),
    displayNameFromModelId: (v) => String(v || ''),
    stripModelAlias: (v) => String(v || ''),
    providerLabel: (v) => String(v || ''),
    providerSort: () => 0,
  };
  vm.runInNewContext(`${body}\n${names.map((n) => `this.${n} = ${n};`).join(' ')}`, ctx, { filename: 'memda-session.js#picker' });
  return ctx;
}

// ---------- fake DOM ----------
function makeDom() {
  const docListeners = [];
  const doc = { activeElement: null, body: null };
  class Node {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.listeners = [];
      this.style = {};
      this.dataset = {};
      this.className = '';
      this.id = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.scrollTop = 0;
      this.offsetHeight = 120;
      this._text = '';
    }
    get classList() {
      const self = this;
      const list = () => String(self.className).split(/\s+/).filter(Boolean);
      return {
        add(c) { if (!list().includes(c)) self.className = list().concat(c).join(' '); },
        remove(c) { self.className = list().filter((x) => x !== c).join(' '); },
        contains(c) { return list().includes(c); },
      };
    }
    get firstChild() { return this.children[0] || null; }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this.children = []; this._text = String(v); }
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
    // The token-badge painter replaces its own node (host.querySelector('.model-token-badge').remove()).
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn, capture) { this.listeners.push({ type, fn, capture: !!capture }); }
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn)); }
    focus() { doc.activeElement = this; }
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 400, right: 500, top: 20, bottom: 40, width: 100, height: 20 }; }
    get onclick() { const l = this.listeners.find((x) => x.type === 'click'); return l ? l.fn : null; }
    set onclick(fn) { this.listeners = this.listeners.filter((l) => l.type !== 'click'); this.listeners.push({ type: 'click', fn, capture: false }); }
    all() { return this.children.flatMap((c) => [c, ...c.all()]); }
    byClass(cls) { return this.all().filter((n) => n.classList.contains(cls)); }
    byRole(role) { return this.all().filter((n) => n.getAttribute('role') === role); }
  }
  function run(list, ev) {
    for (const l of list.slice()) { if (ev._stop) return; l.fn(ev); }
  }
  // Capture on document, then target, then bubble up through ancestors (document last).
  function dispatch(target, type, props = {}) {
    const ev = Object.assign({ type, target, _stop: false, defaultPrevented: false }, props);
    ev.preventDefault = () => { ev.defaultPrevented = true; };
    ev.stopPropagation = () => { ev._stop = true; };
    run(docListeners.filter((l) => l.type === type && l.capture), ev);
    if (ev._stop) return ev;
    for (let n = target; n && !ev._stop; n = n.parentNode) {
      ev.currentTarget = n;
      run(n.listeners.filter((l) => l.type === type), ev);
    }
    if (!ev._stop) run(docListeners.filter((l) => l.type === type && !l.capture), ev);
    return ev;
  }
  doc.body = new Node('body');
  doc.createElement = (tag) => new Node(tag);
  // populateModelSwitcher writes the lead label as a text node (document.createTextNode), which
  // the chip renderer must keep in .model-chip-lead instead of replacing the span's children.
  doc.createTextNode = (text) => {
    const node = new Node('#text');
    node._text = String(text);
    return node;
  };
  doc.getElementById = () => null;
  doc.querySelectorAll = () => [];
  doc.addEventListener = (type, fn, capture) => docListeners.push({ type, fn, capture: !!capture });
  doc.removeEventListener = (type, fn) => {
    for (let i = docListeners.length - 1; i >= 0; i--) if (docListeners[i].type === type && docListeners[i].fn === fn) docListeners.splice(i, 1);
  };
  return { doc, Node, dispatch, docListeners };
}

function makeTimers() {
  const queue = [];
  let seq = 0;
  return {
    setTimeout(fn, ms) { const id = ++seq; queue.push({ id, fn, ms }); return id; },
    clearTimeout(id) { const i = queue.findIndex((t) => t.id === id); if (i >= 0) queue.splice(i, 1); },
    flush() { while (queue.length) queue.shift().fn(); },
    pending: () => queue.length,
    delays: () => queue.map((t) => t.ms),
  };
}

function makeEnv(extra = {}) {
  const dom = makeDom();
  const timers = makeTimers();
  const noop = new Proxy(function() {}, { get: () => noop, apply: () => noop });
  const document = new Proxy(dom.doc, { get: (t, k) => (k in t ? t[k] : noop), set: (t, k, v) => { t[k] = v; return true; } });
  const winListeners = [];
  const window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: (type, fn) => winListeners.push({ type, fn }),
    removeEventListener: (type, fn) => { const i = winListeners.findIndex((l) => l.type === type && l.fn === fn); if (i >= 0) winListeners.splice(i, 1); },
  };
  const sandbox = Object.assign({
    window, document, console, AbortController,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    setInterval: () => 0, clearInterval() {}, navigator: {}, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    escHtml: String, DOMPurify: { sanitize: String },
  }, extra);
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(S.SEARCH_SOURCE, sandbox, { filename: 'model-search.js' }); vm.runInContext(S.PICKER_SOURCE, sandbox, { filename: 'model-picker.js' });
  return { dom, timers, sandbox, window, winListeners, Picker: window.CtmModelPicker };
}

function key(dom, target, k, props = {}) { return dom.dispatch(target, 'keydown', Object.assign({ key: k }, props)); }

// ---------- generic component ----------
function sampleRows() {
  return {
    footer: '3 models',
    groups: [
      { id: 'g1', label: 'Alpha', rows: [
        { key: 'a', label: 'Alpha one', badges: [{ text: 'Maker', tone: 'maker' }], data: { n: 1 }, current: true },
        { key: 'b', label: 'Alpha two', badges: [], data: { n: 2 }, disabled: { reason: 'not coding capable' } },
      ] },
      { id: 'g2', label: 'Beta', rows: [
        { key: 'c', label: 'Beta three', badges: [], data: { n: 3 } },
        { key: 'd', label: 'Beta four', badges: [], data: { n: 4 } },
      ] },
    ],
  };
}

// Route-truth rows: an actionable route badge, an aria-current row, and a route tone.
function routeRows() {
  return {
    footer: '3 models',
    groups: [
      { id: 'g1', label: 'Alpha', rows: [
        { key: 'a', label: 'Alpha one', badges: [{ text: 'Maker', tone: 'maker' }, { text: '2 routes', tone: 'route', action: 'routes', title: 'Choose a route' }], data: { n: 1 }, current: true, ariaCurrent: true },
        { key: 'b', label: 'Alpha two', badges: [{ text: 'quiet' }], data: { n: 2 } },
      ] },
      { id: 'g2', label: 'Beta', rows: [
        { key: 'c', label: 'Beta three', badges: [], data: { n: 3 } },
        { key: 'd', label: 'Beta four', badges: [{ text: 'x', tone: 'route' }], data: { n: 4 } },
      ] },
    ],
  };
}

function openSample(env, overrides = {}) {
  const anchor = env.dom.doc.createElement('button');
  env.dom.doc.body.appendChild(anchor);
  const applied = [];
  const tab = Object.assign({
    id: 'one',
    label: 'One',
    loadRows: () => Promise.resolve(sampleRows()),
    detail: (row) => { const d = env.dom.doc.createElement('div'); d.textContent = row ? 'detail:' + row.label : 'detail:none'; return d; },
    actions: [{ id: 'session', label: 'Apply', primary: true }, { id: 'session+default', label: 'Apply and make default' }],
    onApply: (row, actionId) => { applied.push([row && row.key, actionId]); return Promise.resolve({ ok: true }); },
  }, overrides.tab || {});
  const closes = [];
  const handle = env.Picker.open(Object.assign({ anchor, title: 'Pick a model', tabs: [tab], initialTab: tab.id, onClose: (r) => closes.push(r) }, overrides.opts || {}));
  return { anchor, applied, closes, handle, tab };
}

// ---------- Route-truth primitives on the shared popover ----------
// Record scrollIntoView calls: the fake DOM Node has a no-op scrollIntoView, so wrap it.
// (activate() also scrolls through setActive, so the row may be scrolled more than once.)
function trackScrolls(env) {
  const calls = [];
  env.dom.Node.prototype.scrollIntoView = function(...args) { calls.push({ el: this, arg: args[0] }); };
  return calls;
}

function openRouteSample(env, extraTab = {}, opts = {}) {
  const badgeCalls = [];
  const selected = [];
  const bannerCalls = [];
  const rows = routeRows();
  const tab = Object.assign({
    id: 'one',
    label: 'One',
    loadRows: () => Promise.resolve(rows),
    detail: (row) => { const d = env.dom.doc.createElement('div'); d.textContent = row ? 'detail:' + row.label : 'detail:none'; return d; },
    actions: [{ id: 'session', label: 'Apply', primary: true }],
    onApply: (row, actionId) => { applied.push([row && row.key, actionId]); return Promise.resolve({ ok: true }); },
    onSelect: (row) => { selected.push(row.key); },
    onBadgeAction: (row, action, ctl) => { badgeCalls.push({ rowKey: row.key, action, ctl }); },
    banner: (ctl) => { bannerCalls.push(ctl); const b = env.dom.doc.createElement('div'); b.textContent = 'banner:pick a route'; return b; },
  }, extraTab);
  const applied = [];
  const anchor = env.dom.doc.createElement('button');
  env.dom.doc.body.appendChild(anchor);
  const handle = env.Picker.open(Object.assign({ anchor, title: 'Pick a model', tabs: [tab], initialTab: tab.id }, opts));
  return { anchor, applied, badgeCalls, selected, bannerCalls, handle, tab, rows };
}

// ---------- Memda picker on the component ----------
function catalogModel(over) {
  return Object.assign({
    source: 'catalog', enabled: 1, selectable: true, coding_capable: true, route_mode: 'policy',
    route_connection_kind: 'direct', availability_state: 'configured',
    capabilities: ['chat', 'tools', 'code'],
  }, over);
}

function memdaCatalog() {
  const models = [
    catalogModel({ id: 'anthropic|claude-sonnet-4-6', catalog_id: 'anthropic|claude-sonnet-4-6', model_id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', provider_type: 'anthropic', provider_name: 'Claude', live_available: true, source: 'live', route_count: 3, route_connection_kind: 'portkey' }),
    catalogModel({ id: 'anthropic|claude-haiku-4-5', catalog_id: 'anthropic|claude-haiku-4-5', model_id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', provider_type: 'anthropic', provider_name: 'Claude' }),
    catalogModel({ id: 'moonshot|kimi-k2.6', catalog_id: 'moonshot|kimi-k2.6', model_id: 'kimi-k2.6', display_name: 'Kimi K2.6', provider_type: 'moonshot', provider_name: 'Kimi', preferred_registry_id: 'moonshot-default:kimi-k2.6', reasoning_control: S.KIMI_CONTROL }),
    catalogModel({ id: 'zai|glm-blocked', catalog_id: 'zai|glm-blocked', model_id: 'glm-blocked', display_name: 'GLM Blocked', provider_type: 'zai', provider_name: 'Z.ai', coding_capable: false, coding_reason: 'blocked_for_coding' }),
  ];
  return { source: 'catalog', generated_at: '2026-10-08T12:00:00.000Z', providers: [], counts: { models: 4, providers: 3, configured_routes: 6, live: 1 }, models };
}

function makeMemdaEnv(sessionMeta = {}) {
  const sent = [];
  const sessions = new Map();
  const socket = { readyState: 1 };
  const catalog = memdaCatalog();
  const extra = {
    state: { sessions, ws: socket },
    send: (msg) => { if (socket.readyState !== 1) return false; sent.push(msg); return true; },
    fetchAllModelPages: () => Promise.resolve({ first: catalog, items: catalog.models }),
    fetch: () => Promise.reject(new Error('unexpected fetch')),
  };
  const env = makeEnv(extra);
  S.loadMemdaSessionDependencies(env.sandbox);
  vm.runInContext(S.MEMDA_SOURCE, env.sandbox, { filename: 'memda-session.js' });
  sessions.set('s1', { id: 's1', meta: Object.assign({ agentType: 'memda' }, sessionMeta) });
  const anchor = env.dom.doc.createElement('button');
  env.dom.doc.body.appendChild(anchor);
  const Memda = env.window.MemdaSession;
  // The server's per-request verdict for the most recent model-change frame.
  const reply = (ok, error) => {
    const frame = sent[sent.length - 1];
    Memda.handleModelChangeResult({ type: 'model-change-result', id: frame.id, client_request_id: frame.client_request_id, ok, error });
  };
  return Object.assign(env, { sent, sessions, socket, anchor, Memda, reply });
}

async function applyKimi(env) {
  env.Memda.openModelPicker('s1', env.anchor);
  await S.settle();
  const pop = S.popoverOf(env);
  pop.byRole('option').find((o) => /Kimi K2\.6/.test(o.textContent)).listeners.find((l) => l.type === 'click').fn();
  pop.byClass('memda-model-apply')[0].listeners.find((l) => l.type === 'click').fn();
  await S.settle();
  return pop;
}

function assertNothingApplied(env) {
  const session = env.sessions.get('s1');
  assert.ok(!session.memdaState.selectedModel, 'no optimistic leftover on ws');
  assert.ok(!session.memdaState._modelManual);
  assert.equal(session.meta.model_id, undefined, 'nor on session meta');
}

// ===================================================================
// The Lead tab renders native rows without waiting for the catalog walk, one shared
// catalog walk serves Lead + Delegate + reopens per page lifetime, invalidateCatalog drops it,
// a failed refresh keeps the previous catalog, and the filter is now per-route.
// ===================================================================

// A chip env whose coding-catalog walk is a stub the test controls: how many walks started,
// when each resolves, and with what. `fetchAllModelPages` is what loadCatalog drives.
// The picker owns TWO per-owner reads — this routed catalog walk and the small native
// options GET. `options` is a queue keyed by native GET number (1-based; the last entry repeats, so
// `[]` keeps the constant CLAUDE_OPTIONS answer the cases below rely on). An entry may be a body
// object, a `{ status, body }` reply envelope, or a function of the request number returning either —
// or a promise of either, so a test can hold one generation's answer open across an invalidation
// without a sleep. `env.nativeOptionsReads()` is the actual transport count.
function catalogWalk(catalog) { return { items: catalog.items, first: { providers: catalog.providers } }; }

function isReplyEnvelope(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (Object.hasOwn(value, 'status') || Object.hasOwn(value, 'body'));
}

// A held reply: the test decides when and how a read settles, so a race is built from explicit
// signals instead of elapsed time. The extra catch keeps a deliberately replaced held read from
// surfacing as an unhandled rejection.
function deferredReply() {
  const gate = { settled: false };
  gate.promise = new Promise((resolve, reject) => {
    gate.resolve = (value) => { gate.settled = true; resolve(value); return gate.promise; };
    gate.reject = (error) => { gate.settled = true; reject(error); return gate.promise; };
  });
  gate.promise.catch(() => {});
  gate.ok = (body, status = 200) => gate.resolve({ status, body });
  return gate;
}

function makeCatalogStubEnv({ walks = [], options = [], prefs = [], sessions = [S.claudeSession()], catalog = S.LEAD_CATALOG, postReply = null } = {}) {
  const replies = options.length ? options : [S.CLAUDE_OPTIONS];
  // Same queue contract for the delegate-prefs read, so a test can sequence the private preference
  // answer separately from the native options answer.
  const prefReplies = prefs.length ? prefs : [S.VENDOR_PREFS];
  const sessionId = (sessions[0] && sessions[0].id) || 's1';
  let optionReads = 0;
  let prefReads = 0;
  const responders = {
      [`GET /api/sessions/${sessionId}/lead-model/options`]: () => {
        const index = optionReads;
        optionReads += 1;
        const queued = replies[index] != null ? replies[index] : replies[replies.length - 1];
        if (typeof queued === 'function') return queued(index + 1);
        // A queued body is copied per response, exactly like the constant answer this replaces, so no
        // shared fixture object can be mutated by a picker that keeps it.
        const reply = isReplyEnvelope(queued) ? queued : { status: 200, body: queued };
        return { status: reply.status == null ? 200 : reply.status, body: Object.assign({}, reply.body) };
      },
      'GET /api/models/delegate-prefs': () => {
        const index = prefReads;
        prefReads += 1;
        const queued = prefReplies[index] != null ? prefReplies[index] : prefReplies[prefReplies.length - 1];
        if (typeof queued === 'function') return queued(index + 1);
        const reply = isReplyEnvelope(queued) ? queued : { status: 200, body: queued };
        return { status: reply.status == null ? 200 : reply.status, body: Object.assign({}, reply.body) };
      },
      [`GET /api/sessions/${sessionId}/lead-model/request`]: () => ({ body: { request: null } }),
  };
  // An OPT-IN Lead POST responder, so a case that must inspect the submitted conditional body
  // can use this harness. Absent, this map is byte-for-byte today's (an unrouted POST stays a 404), so
  // every existing zero-POST case keeps its exact meaning.
  if (typeof postReply === 'function') responders[`POST /api/sessions/${sessionId}/lead-model`] = (f) => postReply(f);
  const env = makeChipEnv({ sessions, catalog, responders });
  let seq = 0;
  const walkHost = {
    fetchAllModelPages: () => {
      seq += 1;
      const walk = walks[seq - 1] || walks[walks.length - 1];
      if (!walk) return new Promise(() => {}); // never resolves
      return typeof walk === 'function' ? walk(seq) : walk;
    },
  };
  env.Session.configureHost(walkHost);
  env.walkHost = walkHost;      // re-configuring the host is a legitimation change the lifetime must honor
  env.catalogWalks = () => seq;
  env.nativeOptionsReads = () => optionReads;
  env.delegatePrefReads = () => prefReads;
  return env;
}

// (the chip is the route this row will PUT): a stored pick that names one of the
// item's routes wins over the preferred route when building the row, so chip, badges, data
// and the detail's Route line all describe the route /delegate will actually use.
function glmRowFrom(prefs, catalog = S.ROUTE_CATALOG) {
  const built = S.sessionPickerApi.buildDelegateRows({
    agent: 'claude', prefs, nativeRows: [], catalog, servableAgents: S.servableAgentsFn, leadLabel: 'Opus 5.5',
  });
  return built.groups.flatMap((g) => g.rows).find((r) => r.label === 'GLM 5.3');
}

// ---------- the chip and the two tabs, end to end over a fake page ----------
function makeChipEnv({ sessions, responders = {}, catalog = S.WORKER_CATALOG, privateAccess = null }) {
  const fetchLog = [];
  const toasts = [];
  const fetchFake = (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const pathOnly = String(url).split('?')[0];
    fetchLog.push({ method, path: pathOnly, url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    let reply = null;
    for (const [pattern, fn] of Object.entries(responders)) {
      const [m, p] = pattern.split(' ');
      if (m === method && (pathOnly === p || (p.endsWith('*') && pathOnly.startsWith(p.slice(0, -1))))) { reply = fn(fetchLog[fetchLog.length - 1]); break; }
    }
    return Promise.resolve(reply || { status: 404, body: { error: 'unrouted ' + method + ' ' + pathOnly } }).then(({ status = 200, body = {} }) => ({
      ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body),
    }));
  };
  const repopulated = [];
  const env = makeEnv({
    fetch: fetchFake,
    state: { token: 'tok', _clientId: 'c1', activeTab: sessions[0].id, sessions: new Map(sessions.map((s) => [s.id, s])) },
    getShortModelName: (id) => ({ 'claude-opus-5': 'Opus 5', 'claude-sonnet-5': 'Sonnet 5', 'gpt-5.6-terra': 'GPT-5.6 Terra', 'gpt-5.6-sol': 'GPT-5.6 Sol', 'gpt-6.1-sol': 'GPT-6.1 Sol', sonnet: 'Sonnet' })[id] || '',
    toast: (message, opts) => toasts.push({ message, ...(opts || {}) }),
    fetchAllModelPages: () => Promise.resolve({ items: catalog.items, first: { providers: catalog.providers } }),
    _delegatedWorkerServableAgents: S.servableAgentsFn,
    _clientAgentTypeForSession: (s) => s.agentType || 'shell',
    populateModelSwitcher: (id) => repopulated.push(id),
  });
  env.window.CTMRootPrivateAccess = privateAccess || S.sharedModelRootAccess;
  env.window.fetch = env.sandbox.fetch;
  // Match the browser script order: the pure model presenter loads before the picker.
  env.window.CTMCodingModelPresentation = S.codingSessionModelPresentation;
  // `catalog` may be overridden by the caller (incident fixtures).
  // The fake DOM lacks querySelector / parentElement / classList.toggle; the module and the chip builder use them.
  const proto = env.dom.Node.prototype;
  const cls = (node) => String(node.className).split(/\s+/).filter(Boolean);
  proto.querySelector = function(sel) { return sel.startsWith('.') ? this.byClass(sel.slice(1))[0] || null : null; };
  Object.defineProperty(proto, 'parentElement', { get() { return this.parentNode; } });
  Object.defineProperty(proto, 'classList', { get() {
    const self = this;
    return {
      add(c) { if (!cls(self).includes(c)) self.className = cls(self).concat(c).join(' '); },
      remove(c) { self.className = cls(self).filter((x) => x !== c).join(' '); },
      contains(c) { return cls(self).includes(c); },
      toggle(c, on) { if (on === undefined ? !cls(self).includes(c) : on) this.add(c); else this.remove(c); },
    };
  } });
  vm.runInContext(S.PRIVATE_MODEL_LIFETIME_SOURCE, env.sandbox, { filename: 'private-model-lifetime.js' });
  env.window.CtmPrivateModelLifetime = env.sandbox.CtmPrivateModelLifetime;
  // The picker's routed/delegate row builders moved to their own classic script, which
  // public/index.html (and public/m/index.html) load immediately BEFORE session-model-picker.js.
  vm.runInContext(S.DELEGATE_ROWS_SOURCE, env.sandbox, { filename: 'session-model-picker-delegate-rows.js' });
  vm.runInContext(S.SESSION_PICKER_SOURCE, env.sandbox, { filename: 'session-model-picker.js' });
  // The REAL exclusion helpers and chip builder, as shipped.
  const realSource = ['_sessionIsNativeMemda', 'sessionUsesMemdaModelPicker', '_sessionSupportsModelPicker']
    .map((name) => S.extractFunctionSource(S.INDEX_HTML_SOURCE, name).text).join('\n')
    + '\n' + S.extractFunctionSource(S.SESSION_COMMANDS_SOURCE, 'createSessionModelControl').text;
  vm.runInContext(realSource, env.sandbox, { filename: 'real-chip-source.js' });
  return { ...env, fetchLog, toasts, repopulated, Session: env.window.CtmSessionModelPicker, createControl: (id) => env.sandbox.createSessionModelControl(id) };
}

function installPageChipPaint(env) {
  // `_requestModelRegistryNames` closes over these two page-level declarations (public/index.html).
  const body = 'var _modelRegistryRequested = new Set();\nvar _modelRegistryGen = 0;\n'
    + S.CHIP_PAINT_SOURCE_GROUPS
    .map(([source, names]) => names.map((name) => S.extractFunctionSource(source, name).text).join('\n'))
    .join('\n')
    + '\nthis.__pageChipPaint = { ' + S.CHIP_PAINT_EXPORTS.map((name) => name + ': ' + name).join(', ') + ' };\n';
  vm.runInContext(body, env.sandbox, { filename: 'index-chip-paint.js' });
  const paint = env.sandbox.__pageChipPaint;
  // The page's global repaint entry point. The fixture's existing spy still records every request, so a
  // test can prove WHO asked for the paint; the paint itself is the shipped renderer. The registry-name
  // read is a network walk the fixture never resolves (the derived label is what this test asserts).
  env.sandbox.fetchModelsByIds = () => new Promise(() => {});
  env.sandbox.populateModelSwitcher = (id, opts) => { env.repopulated.push(id); return paint.populateModelSwitcher(id, opts); };
  env.sandbox._applySessionTokens = paint._applySessionTokens;
  return paint;
}

// The session container/toolbar/control DOM the page builds (createTerminal → .session-toolbar → chip).
function mountSessionChip(env, sessionId) {
  const container = env.dom.doc.createElement('div');
  container.className = 'term-container';
  container.id = 'term-' + sessionId;
  container.dataset.sessionId = sessionId;
  const toolbar = env.dom.doc.createElement('div');
  toolbar.className = 'session-toolbar';
  toolbar.dataset.sessionId = sessionId;
  const control = env.createControl(sessionId);
  toolbar.appendChild(control);
  container.appendChild(toolbar);
  env.dom.doc.body.appendChild(container);
  env.sandbox.state.sessions.get(sessionId).container = container;
  return { container, toolbar, control, chip: control.children[0], lead: S.leadSpanOf(control) };
}

async function createActualModelRootRuntime(ownerSessionId, ownerGeneration) {
  const backing = new Map();
  const window = {
    location: { origin: 'https://model-lifetime-fixture.example' },
    crypto: S.webcrypto,
    localStorage: {
      getItem: key => backing.get(String(key)) ?? null,
      setItem: (key, value) => backing.set(String(key), String(value)),
      removeItem: key => backing.delete(String(key)),
    },
    console,
  };
  const owner = {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  };
  const manifest = { ok: true, cloneDetected: false,
    instanceId: 'model-lifetime-fixture-instance', identity: { instanceId: 'model-lifetime-fixture-instance' } };
  // The private scope reads auth + manifest in ONE atomic request.
  const fetch = async url => String(url) === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest }) }
    : { ok: true, status: 200, json: async () => manifest };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'owner' }),
    getRawFetch: () => fetch,
    isMutationBlocked: () => false,
  };
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, desktopAccess, scopeApi: S.PrivateStateScope,
  });
  const lease = await runtime.prepare();
  assert.ok(lease, 'Root fixture prepares a genuine private lease through WebCrypto and auth/manifest reads');
  return { runtime, lease, access: runtime.createAccessFacade() };
}
// The Lead tab paints its routed group once the shared catalog walk has landed; in the app the
// renderer's own ctl repaints then, so a test re-reads (the accepted walk is served at once).
async function routedRowOf(tab, ctl) {
  let rows = S.routedRowsOf(await tab.loadRows(ctl));
  await S.settle();
  await S.settle();
  if (!rows.length) {
    rows = S.routedRowsOf(await tab.loadRows(ctl));
    await S.settle();
    await S.settle();
  }
  return rows[0];
}

function machinesEnv({ reach = 'unreachable', withMachine = true, machinesRows = undefined, machinesStatus = 200 } = {}) {
  const env = makeChipEnv({
    sessions: [S.claudeSession(withMachine ? { machine: BOX, machineName: 'Box' } : {})],
    catalog: S.DUPLICATE_CATALOG,
    responders: S.leadResponders({
      'GET /api/models/delegate-prefs': () => ({ body: S.VENDOR_PREFS }),
      'GET /api/machines': () => ({
        status: machinesStatus,
        body: { data: { machines: machinesRows === undefined ? [S.machineRowOf(reach)] : machinesRows } },
      }),
    }),
  });
  // The Machines page's ONE copy (public/js/app/machines-page.js), installed as the desktop page global.
  env.window.machinesPageModelsDelegateWarnings = (machine) => {
    const delegate = machine && machine.models && Array.isArray(machine.models.delegate) ? machine.models.delegate : [];
    return delegate.some((e) => e.reach === 'unreachable' || e.reach === 'no_server') ? [BOX_SENTENCE] : [];
  };
  return env;
}

// The phone page over the same fake DOM: the sheet's element ids, a header control host, the module configured
// with a phone host, and the REAL model-sheet.js.
function makePhoneEnv({ posts = [], responders = S.PHONE_RESPONDERS(posts), catalog = S.WORKER_CATALOG, displayAgentOf = null, actionAgent = 'claude' } = {}) {
  const env = makeChipEnv({ sessions: [S.claudeSession()], responders, catalog });
  const doc = env.dom.doc;
  const proto = env.dom.Node.prototype;
  proto.insertBefore = function(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i >= 0) this.children.splice(i, 0, node); else this.children.push(node);
    return node;
  };
  proto.closest = function(sel) {
    for (let n = this; n; n = n.parentNode) if (sel === 'button[data-model-tab]' && n.tagName === 'BUTTON' && n.dataset.modelTab) return n;
    return null;
  };
  // model-sheet.js's ctl.selectKey looks its row element up by [data-session-row="<key>"]:
  // give document.querySelector a real implementation over the built tree. The sheet's
  // nodes are created with ids (els) rather than appended to a live body, so search the
  // roots the page knows: the body plus every built element.
  let queryRoots = () => [doc.body].concat(Object.values(els));
  doc.querySelector = (sel) => {
    const m = /^\[data-session-row="(.*)"\]$/.exec(sel);
    if (!m) return null;
    const wanted = m[1].replace(/\\(["\\])|\\\]/g, (s, c) => c || ']');
    for (const root of queryRoots()) {
      const hit = root.all().find((n) => n.dataset && n.dataset.sessionRow === wanted);
      if (hit) return hit;
    }
    return null;
  };
  const els = {};
  const node = (id, tag = 'div', parent = null) => { const n = doc.createElement(tag); n.id = id; els[id] = n; if (parent) parent.appendChild(n); return n; };
  const wrapper = node('model-picker-sheet');
  const section = doc.createElement('section');
  section.className = 'model-picker-sheet';
  wrapper.appendChild(section);
  for (const id of ['model-picker-title', 'model-picker-current', 'model-picker-tabs', 'model-picker-count', 'model-picker-search', 'model-picker-list', 'model-picker-detail', 'model-picker-error', 'model-picker-actions']) {
    node(id, id === 'model-picker-search' ? 'input' : 'div', section);
  }
  els['model-picker-title'].textContent = 'Session model';
  els['model-picker-search'].setAttribute('placeholder', 'Search models');
  node('detail-model-control');
  doc.getElementById = (id) => els[id] || null;

  const card = { id: 's1', agent: 'claude', model_id: 'claude-opus-5' };
  const state = { active: 's1', open: false, query: '' };
  const closed = [];
  const labelFor = (id) => env.sandbox.getShortModelName(id) || id;
  // The app splits the two eligibilities: the shared picker HOST always describes the card's model
  // agent (phoneModelAgent), while the sheet's action eligibility is the live one (phoneLeadAgent).
  // `action` is that live verdict; a spec exercising the cached-restore display seam flips it to ''.
  const action = { agent: actionAgent };
  const request = (method, p, body) => env.sandbox.fetch(p, { method, body: body === undefined ? undefined : JSON.stringify(body) })
    .then((res) => res.json().then((json) => ({ ok: res.ok, status: res.status, body: json })));
  vm.runInContext(S.PHONE_SHEET_SOURCE, env.sandbox, { filename: 'model-sheet.js' });
  const sheet = env.window.CtmPhoneModelSheet.create({
    $: (id) => doc.getElementById(id),
    picker: env.Session,
    findSession: (id) => (id === card.id ? card : null),
    agentOf: (c) => (c && c.agent === 'claude' ? action.agent : ''),
    displayAgentOf: displayAgentOf || undefined,
    leadLabel: (c) => labelFor(c.model_id) || '(detecting…)',
    getQuery: () => state.query,
    closeSheet: () => { closed.push('close'); state.open = false; sheet.reset(); },
    openSheet: (id, tab) => { state.open = true; sheet.open(id, tab); },
    docViewerOpen: () => false,
    isActive: (id) => id === state.active,
  });
  env.Session.configureHost({
    privateAccess: S.sharedModelRootAccess,
    session: (id) => (id === card.id ? card : null),
    agentOf: (c) => (c && c.agent === 'claude' ? 'claude' : ''),
    currentModelOf: (c) => (c ? String(c.model_id || '') : ''),
    isOnScreen: (id) => id === state.active,
    labelFor,
    toast: (message) => env.toasts.push({ message }),
    repopulate: (id) => sheet.refresh(id),
    request,
    fetchAllModelPages: () => Promise.resolve({ items: catalog.items, first: { providers: catalog.providers } }),
  });
  sheet.wireControl();
  return { ...env, els, sheet, card, state, closed, posts, labelFor, action };
}
function desktopSnapshot(pop) {
  const groupLabel = (g) => pop.all().find((n) => n.id === g.getAttribute('aria-labelledby')).textContent;
  return {
    tabs: pop.byRole('tab').map((t) => t.byClass('ctm-model-picker-role-name')[0].textContent),
    roleHeading: pop.byClass('ctm-model-picker-tabs-heading')[0].textContent,
    roleValues: pop.byRole('tab').map((t) => t.byClass('ctm-model-picker-role-purpose')[0].textContent),
    groups: pop.byRole('group').map((g) => ({
      label: groupLabel(g),
      rows: g.byRole('option').map((o) => ({
        label: o.byClass('memda-model-row-main')[0].textContent,
        sublabel: (o.byClass('memda-model-row-desc')[0] || { textContent: '' }).textContent,
        badges: S.textsOf(o.byClass('memda-model-tag')),
        selected: o.getAttribute('aria-selected'),
      })),
    })),
    footer: pop.byClass('memda-model-source-note')[0].textContent,
    detail: pop.byClass('memda-model-config')[0].textContent,
    banner: pop.byClass('memda-model-banner')[0].textContent,
    routeRadios: pop.byRole('radio').map((r) => r.textContent),
    actions: pop.byClass('memda-model-footer-actions')[0].children.filter((b) => b.getAttribute('data-action-id')).map((b) => ({ id: b.getAttribute('data-action-id'), label: b.textContent, disabled: !!b.disabled, title: b.title || '' })),
  };
}
function phoneSnapshot(env) {
  const { els } = env;
  return {
    tabs: els['model-picker-tabs'].children.map((t) => t.byClass('model-sheet-role-name')[0].textContent),
    roleHeading: els['model-picker-sheet'].children[0].byClass('model-sheet-roles-heading')[0].textContent,
    roleValues: els['model-picker-tabs'].children.map((t) => t.byClass('model-sheet-role-purpose')[0].textContent),
    groups: els['model-picker-list'].byRole('group').map((g) => ({
      label: g.getAttribute('aria-label'),
      rows: g.byRole('option').map((o) => ({
        label: o.byClass('model-picker-option-title')[0].textContent,
        sublabel: (o.byClass('model-picker-option-meta')[0] || { textContent: '' }).textContent,
        badges: S.textsOf(o.byClass('model-sheet-tag')),
        selected: o.getAttribute('aria-selected'),
      })),
    })),
    footer: els['model-picker-count'].textContent,
    detail: els['model-picker-detail'].textContent,
    banner: els['model-picker-list'].byClass('model-sheet-banner')[0] ? els['model-picker-list'].byClass('model-sheet-banner')[0].textContent : '',
    routeRadios: els['model-picker-detail'].byRole('radio').map((r) => r.textContent),
    actions: els['model-picker-actions'].children.filter((b) => b.dataset.actionId).map((b) => ({ id: b.dataset.actionId, label: b.textContent, disabled: !!b.disabled, title: b.title || '' })),
  };
}

function effortEnv({ options = S.CLAUDE_EFFORT_OPTIONS, session = S.claudeSession({ meta: { model_id: 'claude-opus-5', model_effort: 'high' } }), prefs = S.VENDOR_PREFS } = {}) {
  const posts = [];
  const puts = [];
  const sid = session.id;
  const env = makeChipEnv({
    sessions: [session],
    responders: {
      [`GET /api/sessions/${sid}/lead-model/options`]: () => ({ body: options }),
      'GET /api/models/delegate-prefs': () => ({ body: prefs }),
      [`GET /api/sessions/${sid}/lead-model/request`]: () => ({ body: { request: null } }),
      [`POST /api/sessions/${sid}/lead-model`]: (f) => { posts.push(f.body); return { body: { ok: true, request: { id: 'r1', ctm_session_id: sid, agent: session.agentType, model_id: f.body.model_id || '', effort: f.body.effort, effort_only: !f.body.model_id, scope: f.body.scope, state: 'queued' } } }; },
      'PUT /api/models/delegate-prefs': (f) => { puts.push(f.body); return { body: { row: f.body } }; },
    },
  });
  const control = env.createControl(sid);
  env.dom.doc.body.appendChild(control);
  return { ...env, control, posts, puts };
}

// ---------- the provider-owner lifetime, driven through the real module ----------
// The descriptor comes ONLY from the settled shared presenter (`modelAuthority`). `getModelAuthority`
// is the FINAL planned lifetime option; the current lifetime ignores it, and that ignored callback is
// exactly the missing same-agent provider-thread / process-generation check these cases pin — no
// missing module, no test-local owner resolver, no fabricated provider id.
function makeLifetimeFixture({ session = null, hostVersion = 1 } = {}) {
  const sessions = new Map();
  if (session) sessions.set(session.id, session);
  const lease = { lease: 1 };
  const calls = { captures: 0, requests: 0, runs: 0 };
  let leaseLive = true;
  let reply = () => Promise.resolve({ ok: true, status: 200, body: { rows: [] } });
  const access = {
    capture: () => { calls.captures += 1; return lease; },
    isCurrent: (candidate) => leaseLive && candidate === lease,
    verifyCurrent: async (candidate) => leaseLive && candidate === lease,
    registerDisposer: () => true,
  };
  const host = {
    state: { token: 'tok', _clientId: 'c1' },
    session: (id) => sessions.get(id) || null,
    agentOf: (s) => (s && s.agentType) || '',
    repopulate: () => {},
    request: (method, path, body) => { calls.requests += 1; return reply(method, path, body); },
  };
  const life = S.PrivateModelLifetime.createPrivateModelLifetime({
    getHost: () => host,
    getAccess: () => access,
    getHostVersion: () => hostVersion,
    getFetch: () => null,
    getModelAuthority: (subject) => S.codingSessionModelPresentation.modelAuthority(subject),
  });
  return {
    life, host, access, calls,
    setSession: (next) => { sessions.set(next.id, next); return next; },
    dropSession: (id) => sessions.delete(id),
    revokeLease: () => { leaseLive = false; },
    setRequestReply: (fn) => { reply = fn; },
  };
}

// A Lead-Apply host over the real picker: records every POST/PUT body and counts this session's options
// reads, with an optional per-read reply function (returning a held promise works, like the other
// harnesses).
function intentEnv({ session = S.intentSession(), sessionId = 's1', agent = 'claude', options = null, optionsReply = null, postReply = null, prefs = S.VENDOR_PREFS, privateAccess = null } = {}) {
  const posts = [];
  const puts = [];
  let reads = 0;
  const env = makeChipEnv({
    sessions: [session],
    catalog: S.LEAD_CATALOG,
    privateAccess,
    responders: {
      [`GET /api/sessions/${sessionId}/lead-model/options`]: () => {
        reads += 1;
        return optionsReply ? optionsReply(reads) : { body: { ...(options || S.intentOptions()) } };
      },
      'GET /api/models/delegate-prefs': () => ({ body: prefs }),
      [`GET /api/sessions/${sessionId}/lead-model/request`]: () => ({ body: { request: null } }),
      [`POST /api/sessions/${sessionId}/lead-model`]: (f) => {
        posts.push(f.body);
        return postReply ? postReply(f) : { body: { ok: true, request: { id: 'r1', ctm_session_id: sessionId, agent, model_id: f.body.model_id || '', scope: f.body.scope, state: 'queued' } } };
      },
      'PUT /api/models/delegate-prefs': (f) => { puts.push(f.body); return { body: { row: f.body } }; },
    },
  });
  return { ...env, posts, puts, optionReads: () => reads };
}

// The GENUINE private access facade with ONE deliberate hold, at a chosen verification call. The real
// verifier still runs after the hold, so this is a held verification of the actual lease — never a
// forged trusted marker and never an unconditional `true`.
function holdingAccessEnv(index) {
  const real = S.sharedModelRootAccess;
  const state = { hold: null, calls: 0, held: 0 };
  return {
    state,
    access: {
      capture: () => real.capture(),
      isCurrent: (lease) => real.isCurrent(lease),
      registerDisposer: (lease, dispose) => real.registerDisposer(lease, dispose),
      verifyCurrent: (lease) => {
        state.calls += 1;
        if (state.hold && state.calls === index) {
          state.held += 1;
          return state.hold.promise.then(() => real.verifyCurrent(lease));
        }
        return real.verifyCurrent(lease);
      },
    },
  };
}
// The options body exactly as published for an OpenCode tab: `cli_default: null` and no
// owner yet (`expected_owner: null`, `action_state: 'owner_not_ready'`) — which must NOT block
// Apply, because an OpenCode switch is authorised by `process_generation` — plus the mode verdict.
function opencodeOptions({ mode = 'fresh_relaunch', reason = '', line = 'v1', processGeneration = 7, rows = S.OPENCODE_ROWS, over = {} } = {}) {
  return {
    ok: true, agent: 'opencode', source: 'opencode-models', not_switchable_count: 0,
    cli_default: null, lead_route: null,
    expected_owner: null, intent_revision: 0, intent: null, action_state: 'owner_not_ready',
    rows: rows.map((r) => ({ ...r })),
    opencode: {
      line, switch_mode: mode, reason,
      ...(processGeneration === undefined ? {} : { process_generation: processGeneration }),
    },
    ...over,
  };
}
// The desktop page over an OpenCode tab: the real picker, the options GET, the request read and the
// launch POST.
function makeOpencodeEnv({ options = opencodeOptions(), session = S.opencodeSession() } = {}) {
  const posts = [];
  const env = makeChipEnv({
    sessions: [session],
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: options }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'POST /api/sessions/s1/lead-model': (f) => {
        posts.push(f.body);
        return { body: { ok: true, request: { id: 'r1', ctm_session_id: 's1', agent: 'opencode', model_id: f.body.model_id, scope: f.body.scope, state: 'awaiting_turn' } } };
      },
    },
  });
  return { ...env, posts };
}
// The tab object an OpenCode picker is built from — the same call open() makes.
function opencodeLeadTab(env) {
  const built = env.Session.buildTabs('s1', 'opencode');
  return { built, tab: built.tabs.find((t) => t.id === 'lead') };
}
// The phone's own control host, exactly the shape public/m/app.js supplies.
function phoneOpencodeHost(ph, { card }) {
  return {
    privateAccess: S.sharedModelRootAccess,
    session: (id) => (id === card.id ? card : null),
    agentOf: () => 'opencode',
    currentModelOf: (c) => (c ? String(c.model_id || '') : ''),
    isOnScreen: (id) => id === card.id,
    labelFor: ph.labelFor,
    toast: (message) => ph.toasts.push({ message }),
    repopulate: () => {},
    request: (method, p, body) => ph.sandbox.fetch(p, { method, body: body === undefined ? undefined : JSON.stringify(body) })
      .then((res) => res.json().then((json) => ({ ok: res.ok, status: res.status, body: json }))),
    fetchAllModelPages: () => Promise.resolve({ items: [], first: { providers: [] } }),
  };
}
// The desktop page over an OpenCode tab with BOTH tabs live: the options GET, the request read, the
// delegate-prefs GET/PUT/DELETE and the launch POST. `puts` records every delegate-pref PUT body —
// scope_key included — so a test can prove WHICH scopes an apply wrote; `deletes` the reset calls.
function makeOpencodeDelegateEnv({ options = opencodeOptions(), session = S.opencodeSession(), prefs = S.OPENCODE_VENDOR_PREFS, catalog = S.WORKER_CATALOG } = {}) {
  const posts = [];
  const puts = [];
  const deletes = [];
  const env = makeChipEnv({
    sessions: [session],
    catalog,
    responders: {
      'GET /api/sessions/s1/lead-model/options': () => ({ body: options }),
      'GET /api/sessions/s1/lead-model/request': () => ({ body: { request: null } }),
      'GET /api/models/delegate-prefs': () => ({ body: prefs }),
      'PUT /api/models/delegate-prefs': (f) => { puts.push(f.body); return { body: { ok: true, row: f.body } }; },
      'DELETE /api/models/delegate-prefs/*': (f) => { deletes.push(f.path); return { body: { ok: true } }; },
      'POST /api/sessions/s1/lead-model': (f) => {
        posts.push(f.body);
        return { body: { ok: true, request: { id: 'r1', ctm_session_id: 's1', agent: 'opencode', model_id: f.body.model_id, scope: f.body.scope, state: 'awaiting_turn' } } };
      },
    },
  });
  // The page's own label lookup, narrowed to the fixture catalog ids (the shared host falls back to
  // the raw id anyway, so this only makes the expected sentences readable).
  env.Session.configureHost({ labelFor: (value) => S.OPENCODE_LABELS[value] || value });
  return { ...env, posts, puts, deletes };
}
// The Delegate tab an OpenCode picker is built from — the same call open() makes.
function opencodeDelegateTab(env) {
  const built = env.Session.buildTabs('s1', 'opencode');
  return { built, tab: built.tabs.find((t) => t.id === 'delegate') };
}
exports.wireMismatches = wireMismatches;
exports.desktopPicker = desktopPicker;
exports.makeDom = makeDom;
exports.makeTimers = makeTimers;
exports.makeEnv = makeEnv;
exports.key = key;
exports.sampleRows = sampleRows;
exports.routeRows = routeRows;
exports.openSample = openSample;
exports.trackScrolls = trackScrolls;
exports.openRouteSample = openRouteSample;
exports.catalogModel = catalogModel;
exports.memdaCatalog = memdaCatalog;
exports.makeMemdaEnv = makeMemdaEnv;
exports.applyKimi = applyKimi;
exports.assertNothingApplied = assertNothingApplied;
exports.catalogWalk = catalogWalk;
exports.isReplyEnvelope = isReplyEnvelope;
exports.deferredReply = deferredReply;
exports.makeCatalogStubEnv = makeCatalogStubEnv;
exports.glmRowFrom = glmRowFrom;
exports.makeChipEnv = makeChipEnv;
exports.installPageChipPaint = installPageChipPaint;
exports.mountSessionChip = mountSessionChip;
exports.createActualModelRootRuntime = createActualModelRootRuntime;
exports.routedRowOf = routedRowOf;
exports.machinesEnv = machinesEnv;
exports.makePhoneEnv = makePhoneEnv;
exports.desktopSnapshot = desktopSnapshot;
exports.phoneSnapshot = phoneSnapshot;
exports.effortEnv = effortEnv;
exports.makeLifetimeFixture = makeLifetimeFixture;
exports.intentEnv = intentEnv;
exports.holdingAccessEnv = holdingAccessEnv;
exports.opencodeOptions = opencodeOptions;
exports.makeOpencodeEnv = makeOpencodeEnv;
exports.opencodeLeadTab = opencodeLeadTab;
exports.phoneOpencodeHost = phoneOpencodeHost;
exports.makeOpencodeDelegateEnv = makeOpencodeDelegateEnv;
exports.opencodeDelegateTab = opencodeDelegateTab;

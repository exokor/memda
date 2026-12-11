'use strict';
const S = require('../state');
const assert = require('assert');
const vm = require('vm');
const NOW = 1761000000000;
const PHONE_FACT_RE = /<div class="mp-fact mp-signin" data-machine-signin-for="([^"]*)"><button([^>]*)>([^<]*)<\/button><div class="mp-signin-block" data-machine-agent="([^"]*)" data-machine-sign-in-block="([^"]*)">([\s\S]*?)<\/div><\/div>/g;



// ── the realm ────────────────────────────────────────────────────────────────────────────────────
// One context, the page scripts in page order. public/m/machines.js is a classic IIFE that publishes
// itself on `root` (the page's window); in this realm `window` is undefined, so its `root` is the
// sandbox global and `context.CtmPhoneMachines` is what public/m/app.js reads off `window`.
// The phone page now renders from the SHARED card shell, so the view model (and the hub
// presenter it reads a role through) is in the realm too, exactly as public/m/index.html orders them.
function loadPhoneMachines() {
  const context = {
    console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite,
    // The page runs in a browser: `URL` is what signInUrl parses the box's printed link with. The
    // sandbox used to omit it, which silently made every link assertion vacuous.
    URL,
  };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  vm.runInContext(S.HUB_PRESENTER_SOURCE, context, { filename: 'js/machine-hub-presenter.js' });
  vm.runInContext(S.HUB_SWITCH_WORDS_SOURCE, context, { filename: 'js/machine-hub-switch-words.js' });  // right after its parent
  vm.runInContext(S.VM_SOURCE, context, { filename: 'js/machines-view-model.js' });
  vm.runInContext(S.SWITCH_VIEW_SOURCE, context, { filename: 'js/machines-switch-view.js' });  // Right after its parent
  // The card HTML builders, right after the
  // view model — every realm in this file loads that pair in public/m/index.html's own order.
  vm.runInContext(S.CARD_HTML_SOURCE, context, { filename: 'js/machines-card-html.js' });
  vm.runInContext(S.PAGE_SOURCE, context, { filename: 'm/machines.js' });
  assert.ok(context.CtmPhoneMachines && typeof context.CtmPhoneMachines.create === 'function',
    'public/m/machines.js must publish CtmPhoneMachines for public/m/app.js');
  return context.CtmPhoneMachines;
}

// The page itself, driven through its injected dependencies only — no DOM, no clock read of its own.
function mountPage(machines) {
  const api = loadPhoneMachines();
  const surface = api.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: () => Promise.reject(new Error('no transport in this spec')),
    toast: () => {},
  });
  surface.state.machines = (machines || []).map((machine) => ({ ...machine }));
  return { api, surface };
}

// ── the boot seam: app.js mirrors outbox PRESENCE into plain localStorage ────────────────────
// The outbox is leased, so the boot-failure path cannot read it. app.js writes the content-free
// presence marker public/m/pool-failover.js reads back. Both halves are shipped source here: the
// marker helpers are the real module, and `persistRemoteOutbox` is sliced out of public/m/app.js the
// way this repo's other phone specs slice the app.
function sliceSource(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, 'slice markers must exist in public/m/app.js: ' + startMarker);
  return source.slice(start, end);
}

function loadOutboxMarkerHarness(options) {
  const opts = options || {};
  const map = new Map();
  const store = {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
  const win = {};
  if (opts.blockedStorage) Object.defineProperty(win, 'localStorage', { get() { throw new Error('SecurityError: localStorage is blocked'); } });
  else win.localStorage = store;

  const context = { console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite };
  // The boot path has no lease yet: no private storage, no persistence, an empty in-memory queue.
  Object.assign(context, {
    window: win,
    state: { remoteOutbox: [], remoteOutboxStorage: {} },
    capturedPrivateStorage: () => null,
    remoteOutboxPersistence: null,
    pendingDurableOutboxWrites: new Map(),
    remoteOutboxMirrorDeferred: false,
    mobilePrivateLease: null,
    privateLeaseCurrent: () => true,
    scheduleRemoteOutboxIndexedDbPersist: () => {},
    REMOTE_OUTBOX_STORAGE_KEY: 'remoteOutbox.v1',
  });
  vm.createContext(context);
  vm.runInContext(S.PHONE_FAILOVER_SOURCE, context, { filename: 'm/pool-failover.js' });
  assert.ok(context.window.CtmPoolFailover, 'public/m/pool-failover.js publishes itself on window');
  vm.runInContext(S.APP_OUTBOX_SLICE, context, { filename: 'm/app.js' });
  return { context, store, map };
}

// ── the Power fact — PHONE = DESKTOP PARITY ────────────────────────────────────────
// Both cards call the SAME shared
// machinePowerText; the desktop wrapper (public/js/app/machines-page.js `machinesPowerText`) is a
// one-line pass-through. This runs the REAL desktop page source in its own realm and compares its
// Power text for the same row + history against the phone card's fact value.
function desktopPowerText(sample, history, now) {
  const context = { console, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  vm.runInContext(S.DESKTOP_PAGE_SOURCE, context, { filename: 'js/app/machines-page.js' });
  return context.machinesPowerText(sample, context.machinesHistoryRows(history), now);
}

function phoneFactValue(cardHtml, label) {
  const re = new RegExp('<span class="mp-fact-label">' + label + '</span><span class="mp-fact-value">([\\s\\S]*?)</span>');
  const match = re.exec(cardHtml);
  return match ? match[1] : null;
}

// The Power text is the SHARED glance row's first fact (`mp-glance-fact` is the phone's token
// for the view model's glance fact) — the old phone-only `mp-fact` list row is gone with the old card.
// An empty value renders no fact at all, so the row is read for the POWER vocabulary (`machinePowerText`)
// rather than by position: Tasks rides the same row, right after Power.
const PHONE_POWER_RE = /^(AC · |On battery — |no sleep in 24 h)/;
function phonePowerValue(cardHtml) {
  const facts = String(cardHtml).match(/<span class="mp-glance-fact">[\s\S]*?<\/span>/g) || [];
  for (const fact of facts) {
    const text = fact.replace(/^<span class="mp-glance-fact">/, '').replace(/<\/span>$/, '');
    if (PHONE_POWER_RE.test(text)) return text;
  }
  return null;
}

// ── "Remove from <machine>" — the phone half. Same wording,
// same states and the same request as the desktop (tests/machines-page.test.js has the twin), driven
// through injected deps only: a transport recorder, a confirm stub, and the harness's own nodes.
function mountModelsPhone(options) {
  const opts = options || {};
  const api = loadPhoneMachines();
  const calls = [];
  const confirms = [];
  const machines = opts.machines || [];
  const surface = api.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: (path, init) => {
      const clean = String(path).split('?')[0];
      calls.push({ path: clean, method: (init && init.method) || 'GET', body: init && init.body });
      if (clean === '/api/machines') return Promise.resolve({ machines });
      if (clean === '/api/machine-self') return Promise.resolve({ ok: true, self: null });
      if (clean === '/api/host/stats') return Promise.resolve({ ok: true });
      if (opts.reject) return Promise.reject(opts.reject);
      return Promise.resolve(opts.reply || { ok: true, removed: ['corporate-modal'], missing: [] });
    },
    toast: () => {},
    document: { activeElement: null, querySelector: () => null, createElement: (tag) => makePhoneNode(tag) },
    $: () => null,
    confirm: (message) => { confirms.push(String(message)); return opts.confirmValue !== false; },
  });
  surface.state.machines = machines;
  surface.state.loaded = true;
  return { surface, calls, confirms };
}

function mountCopyPhone(options) {
  const opts = options || {};
  const api = loadPhoneMachines();
  const calls = [];
  const confirms = [];
  const machines = opts.machines || [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const surface = api.create({
    // `rawEsc` leaves the module's OWN defaultEsc in place: production's escaper, not a test double.
    esc: opts.rawEsc ? undefined : (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: (path, init) => {
      const clean = String(path).split('?')[0];
      calls.push({ path: clean, method: (init && init.method) || 'GET', body: init && init.body });
      if (clean === '/api/machines') return Promise.resolve({ machines });
      if (clean === '/api/machine-self') return Promise.resolve({ ok: true, self: null });
      if (clean === '/api/host/stats') return Promise.resolve({ ok: true });
      if (clean.endsWith('/models/copyable')) {
        if (opts.copyableFails) return Promise.reject(opts.copyableFails);
        return Promise.resolve(opts.copyable || { ok: true, routes: [S.hubRoute()] });
      }
      if (opts.copyFails) return Promise.reject(opts.copyFails);
      return Promise.resolve(opts.copyReply || { ok: true, routeId: 'local-qwen' });
    },
    toast: () => {},
    document: { activeElement: null, querySelector: () => null, createElement: (tag) => makePhoneNode(tag) },
    $: () => null,
    confirm: (message) => { confirms.push(String(message)); return opts.confirmValue !== false; },
  });
  surface.state.machines = machines;
  surface.state.loaded = true;
  return { surface, calls, confirms };
}

// ── the bounded sign-in re-read, and the card's refusal copy ─────────────
// Defect: the phone read the box ONCE. The box prints its sign-in link about a second AFTER the POST
// answers, so that single read usually saw `codeEntry: ''` and the block sat on "Waiting for the
// sign-in page…" forever — and a second tap answered 409 `provider_login_already_running`, which the
// catch path reported as an error and never re-read. The fix is ONE bounded 2 s re-read behind an
// injectable timer seam (the module's only timer), plus the desktop's mapped refusal copy.
//
// Driven through the injected deps only: fake elements, injected timers, no browser, no network.

function matchesPhoneAttr(node, selector) {
  const sel = String(selector).trim();
  // A comma list is the union of its parts — the shared delegated hooks are written as one
  // (`[data-hub-bridge-trust], [data-hub-bridge-trust-all]`), exactly as closest() sees them.
  if (sel.indexOf(',') !== -1) {
    return sel.split(',').some((part) => matchesPhoneAttr(node, part.trim()));
  }
  if (sel.charAt(0) === '#') return !!node && String(node.id || '') === sel.slice(1);
  const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
  if (!m || !node || typeof node.hasAttribute !== 'function') return false;
  if (!node.hasAttribute(m[1])) return false;
  return m[2] === undefined || String(node.getAttribute(m[1])) === m[2];
}

/** Does some ancestor of `node` match this simple selector? (The left half of an `A B` form.) */
function phoneAncestorMatches(node, selector) {
  let cursor = node.parentNode;
  while (cursor) {
    if (matchesPhoneAttr(cursor, selector)) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

function findPhoneDescendant(node, selector) {
  if (!node || !Array.isArray(node.children)) return null;
  const sel = String(selector).trim();
  // A DESCENDANT selector (`A B`) — the phone's access mount is looked up as
  // `[data-section="access"] [data-el="B23"]`, because the block belongs INSIDE the card's section.
  // Split on the `] [` seam so an attribute VALUE that happens to contain a space stays intact.
  const parts = sel.split(/\]\s+(?=\[)/);
  const want = parts.length === 2 ? `${parts[0]}]` : '';
  const target = parts.length === 2 ? parts[1] : sel;
  for (const child of node.children) {
    if (matchesPhoneAttr(child, target) && (!want || phoneAncestorMatches(child, want))) return child;
    const deeper = findPhoneDescendant(child, sel);
    if (deeper) return deeper;
  }
  return null;
}

function makePhoneNode(tagName, attrs) {
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: '',
    dataset: {},
    attributes: {},
    value: '',
    textContent: '',
    disabled: false,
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
    // The dialog teardown (closeDialog) removes the backdrop it mounted, and the `show-machine`
    // highlight toggles a class on a card: both are plain DOM facts this fake has to have.
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    classList: {
      add(name) {
        const list = String(node.className || '').split(/\s+/).filter(Boolean);
        if (list.indexOf(name) === -1) list.push(name);
        node.className = list.join(' ');
      },
      remove(name) { node.className = String(node.className || '').split(/\s+/).filter((token) => token && token !== name).join(' '); },
      contains(name) { return String(node.className || '').split(/\s+/).indexOf(name) !== -1; },
      toggle(name, on) {
        const want = on === undefined ? !this.contains(name) : !!on;
        if (want) this.add(name); else this.remove(name);
      },
    },
    focus() { this.focusCalls += 1; },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    closest(selector) {
      let cursor = this;
      while (cursor) {
        if (matchesPhoneAttr(cursor, selector)) return cursor;
        cursor = cursor.parentNode;
      }
      return null;
    },
    querySelector(selector) { return findPhoneDescendant(this, selector); },
    querySelectorAll() { return []; },
    // The browser's `isConnected`, derived from the tree this fake builds: a node is connected while
    // its topmost ancestor is the harness's container (mountSignInPhone marks its `root` — see there).
    // Round 3b's focusout listener reads this one microtask after a blur to tell the removal the More
    // page performs from the user really leaving the box.
    get isConnected() {
      let top = this;
      while (top.parentNode) top = top.parentNode;
      return top.__isRoot === true;
    },
    listeners: {},
    addEventListener(type, fn) {
      const key = String(type);
      (this.listeners[key] = this.listeners[key] || []).push(fn);
    },
    // Just enough of the browser's dispatch for the module's ONE delegated listener on the card: the
    // event starts at this node and bubbles to its ancestors, with `target` left at the origin.
    emit(type, event) {
      const ev = Object.assign(
        { type: String(type), preventDefault() {}, stopPropagation() { ev.__stopped = true; } },
        event || {},
      );
      if (!ev.target) ev.target = this;
      for (let cursor = this; cursor; cursor = cursor.parentNode) {
        ((cursor.listeners && cursor.listeners[String(type)]) || []).slice()
          .forEach((fn) => { if (!ev.__stopped) fn(ev); });
        if (ev.__stopped) break;
      }
      return ev;
    },
  };
  Object.keys(attrs || {}).forEach((name) => { node.attributes[name] = String(attrs[name]); });
  Object.defineProperty(node, 'innerHTML', {
    configurable: true,   // the whole-card fake re-defines this to parse the sign-in facts out
    get() { return this._html; },
    set(html) {
      this.writes += 1;
      this._html = String(html);
      this.children = [];
      // Faithful: the write replaces the block's children, so a forgotten draft carry is caught.
      if (/data-sign-in-user-code/.test(this._html)) {
        const code = this.appendChild(makePhoneNode('code', { 'data-sign-in-user-code': '' }));
        code.textContent = (/<code [^>]*data-sign-in-user-code[^>]*>([^<]*)<\/code>/.exec(this._html) || [])[1] || '';
      }
      if (/data-sign-in-code[\s>/]/.test(this._html)) this.appendChild(makePhoneNode('input', { 'data-sign-in-code': '' }));
      if (/data-sign-in-code-submit/.test(this._html)) this.appendChild(makePhoneNode('button', { 'data-sign-in-code-submit': '' }));
      if (/data-sign-in-error/.test(this._html)) this.appendChild(makePhoneNode('span', { 'data-sign-in-error': '' }));
    },
  });
  return node;
}

function mountSignInPhone(options) {
  const opts = options || {};
  const api = loadPhoneMachines();
  const pending = new Map();
  let nextTimer = 1;
  const calls = [];
  const toasts = [];
  let lastPayload = { ok: true, providers: {} };
  const queue = (opts.states || []).slice();

  const block = makePhoneNode('div', { 'data-machine-sign-in-block': 'box-1-claude', 'data-machine-agent': 'claude' });
  const card = makePhoneNode('article', { 'data-machine-id': 'box-1' });
  card.appendChild(block);
  const root = makePhoneNode('div');
  // The More page's #more-content stand-in: the fake `isConnected` is "still under this container".
  root.__isRoot = true;
  root.appendChild(card);
  const doc = {
    activeElement: null,
    querySelector: (selector) => findPhoneDescendant(root, selector),
    // The card render() creates itself: real facts, so a spec can type into the block it paints.
    createElement: (tag) => installPhoneFacts(makePhoneNode(tag)),
  };

  const apiImpl = (path, init) => {
    calls.push({ path: String(path), method: (init && init.method) || 'GET' });
    const pathname = String(path).split('?')[0];
    if (pathname === '/api/providers/login-state') {
      if (!queue.length) return Promise.resolve(lastPayload);
      lastPayload = queue.shift();
      return Promise.resolve(lastPayload);
    }
    if (pathname.indexOf('/api/providers/') === 0 && (init && init.method) === 'POST') {
      if (opts.postResult) return Promise.reject(opts.postResult);
      return Promise.resolve({ ok: true });
    }
    return Promise.resolve({});
  };

  const surface = api.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: apiImpl,
    toast: (message) => { toasts.push(String(message)); },
    document: doc,
    $: () => null,
    confirm: () => true,
    timers: {
      set(fn, ms) { const id = nextTimer; nextTimer += 1; pending.set(id, { fn, ms }); return id; },
      clear(id) { pending.delete(id); },
    },
  });

  // The block as the card paints it, so the two writes have something real to act on.
  block.innerHTML = S.PHONE_PASTE_MARKUP;
  block.writes = 0;

  return {
    api, surface, block, card, root, doc, pending, calls, toasts,
    flush: async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); },
    fireNext: async function fireNext() {
      const next = [...pending.entries()][0];
      assert.ok(next, 'a re-read must be scheduled');
      pending.delete(next[0]);
      next[1].fn();
      await this.flush();
      return next[1].ms;
    },
    callsTo: (pathname) => calls.filter((call) => call.path.split('?')[0] === pathname),
  };
}

// The card node, with an innerHTML setter that rebuilds the sign-in facts the way a browser would.
// Installed on the node render() reuses (and on the one its document.createElement hands back), so
// both of the two cards a More-page rebuild produces carry real, typeable blocks.
function installPhoneFacts(card) {
  Object.defineProperty(card, 'innerHTML', {
    configurable: true,
    get() { return this._html; },
    set(html) {
      this.writes += 1;
      this._html = String(html);
      this.children = [];
      PHONE_FACT_RE.lastIndex = 0;
      let match;
      while ((match = PHONE_FACT_RE.exec(this._html)) !== null) {
        const [, , rawAttrs, label, agent, blockKey, inner] = match;
        const button = makePhoneNode('button', {
          'data-machine-sign-in': (/data-machine-sign-in="([^"]*)"/.exec(rawAttrs) || [])[1] || '',
          'data-machine-agent': agent,
        });
        button.disabled = /\sdisabled(\s|$)/.test(rawAttrs);
        button.textContent = label;
        const block = makePhoneNode('div', {
          'data-machine-agent': agent,
          'data-machine-sign-in-block': blockKey,
        });
        block.innerHTML = inner;
        const fact = makePhoneNode('div', { 'data-machine-signin-for': match[1] });
        fact.appendChild(button);
        fact.appendChild(block);
        this.appendChild(fact);
      }
    },
  });
  return card;
}

function makePhoneCard() {
  return installPhoneFacts(makePhoneNode('section'));
}

function mountPhoneRender(options) {
  const opts = options || {};
  const api = loadPhoneMachines();
  const container = makePhoneNode('div');
  // render() reuses the section node when it is already there (that is the app.js contract), so the
  // harness puts it there — with the innerHTML setter that parses the sign-in facts back out.
  const card = makePhoneCard();
  card.id = 'phone-machines-card';
  card.className = 'more-section-card';
  container.appendChild(card);
  const doc = {
    activeElement: null,
    querySelector: (selector) => findPhoneDescendant(container, selector),
    createElement: (tag) => makePhoneNode(tag),
  };
  const surface = api.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: () => Promise.resolve({ ok: true }),
    toast: () => {},
    document: doc,
    $: () => null,
    confirm: () => true,
  });
  surface.state.machines = opts.machines || [];
  surface.state.loaded = true;
  return {
    surface, container, doc,
    block: (key) => findPhoneDescendant(container, '[data-machine-sign-in-block="' + key + '"]'),
    button: (id) => findPhoneDescendant(container, '[data-machine-sign-in="' + id + '"]'),
  };
}

// ── the fleet line — PHONE = DESKTOP PARITY ────────────────────────────────────
// The rule is the shared presenter
// machineFleetLine; the phone card's markup ("mp-fleet") must be the desktop card's ("mpc-fleet")
// with the class renamed — same text, same tone, same tooltip. The desktop half is
// tests/machines-page.test.js.
function desktopFleetCard(machine) {
  const context = { console, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite };
  vm.createContext(context);
  // The card markup moved into machines-view-model.js (`machinesCardShellHtml`, which the page
  // calls); a realm without the view model (and the hub presenter it reads) throws. Run the classic
  // scripts public/index.html loads before the page, in the same order the desktop realm uses
  // (tests/machines-page.test/init/01.js).
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  vm.runInContext(S.HUB_PRESENTER_SOURCE, context, { filename: 'js/machine-hub-presenter.js' });
  vm.runInContext(S.HUB_SWITCH_WORDS_SOURCE, context, { filename: 'js/machine-hub-switch-words.js' });  // right after its parent
  vm.runInContext(S.VM_SOURCE, context, { filename: 'js/machines-view-model.js' });
  vm.runInContext(S.SWITCH_VIEW_SOURCE, context, { filename: 'js/machines-switch-view.js' });  // right after its parent
  vm.runInContext(S.CARD_HTML_SOURCE, context, { filename: 'js/machines-card-html.js' });
  vm.runInContext(S.DESKTOP_PAGE_SOURCE, context, { filename: 'js/app/machines-page.js' });
  return String(context.machineCardHtml(machine, null));
}

// The comparison is the three fields the two surfaces must agree on — tone, tooltip and text — not
// the byte order of the surrounding attributes. The desktop half is rendered by the view model's
// card shell (machines-view-model.js `machinesCardFleetHtml`), which carries two extra
// attributes (`data-el="B10"`, `data-technical`) the phone markup has no use for, so read the
// attributes by name rather than by position.
function fleetDiv(html, cls) {
  const match = new RegExp('<div class="' + cls + '"([^>]*)>([\\s\\S]*?)</div>').exec(String(html));
  if (!match) return null;
  const attr = (name) => {
    const found = new RegExp('\\s' + name + '="([^"]*)"').exec(match[1]);
    return found ? found[1] : null;
  };
  return { tone: attr('data-fleet-tone'), title: attr('title'), text: match[2] };
}

function loadPhoneAccessHarness(options) {
  const opts = options || {};
  const calls = [];
  const toasts = [];

  const cards = [
    makePhoneNode('article', { 'data-machine-id': 'box-1' }),
    makePhoneNode('article', { 'data-machine-id': 'box-2' }),
    // This Mac: public/m/machines.js renders it as `mp-card mp-self` WITH a real instance id, so the
    // skip has to be by class — a policy for this Mac would be a self-reference.
    Object.assign(makePhoneNode('article', { 'data-machine-id': 'self-1' }), { className: 'mp-card mp-self' }),
  ];
  for (const card of cards) {
    // The shared card shell renders the block's mount INSIDE the card's own
    // `<details data-section="access">` (`<div data-el="B23">`), so each member card gets that same
    // child — the mount is then proved to land in the section, never appended to the card.
    const section = makePhoneNode('details', { 'data-section': 'access' });
    section.appendChild(makePhoneNode('div', { 'data-el': 'B23' }));
    card.appendChild(section);
    // `.mp-access` is looked up by CLASS before a second one is mounted; the stub must behave the same.
    card.querySelector = (selector) => {
      const sel = String(selector);
      if (sel.charAt(0) === '.') {
        return card.children.find((child) => String(child.className).split(/\s+/).includes(sel.slice(1))) || null;
      }
      return findPhoneDescendant(card, sel);
    };
  }
  const content = makePhoneNode('div');
  content.children = cards.slice();
  for (const card of cards) card.parentNode = content;
  content.querySelectorAll = (selector) => (String(selector) === '.mp-card' || String(selector) === '.mp-card[data-machine-id]'
    ? cards.slice() : []);

  // The page-level "Trust all my machines" switch's home is the ONE Fleet settings
  // section — the desktop's own spot. public/m/machines.js renders `<div data-fleet-settings>` and,
  // inside it, the `[data-fleet-trust]` mount node, so the host carries that same child here.
  const trustAllHost = makePhoneNode('div', { id: 'phone-machines-card' });
  const fleetSettings = makePhoneNode('div', { 'data-fleet-settings': '' });
  const trustSlot = makePhoneNode('div', { 'data-fleet-trust': '' });
  fleetSettings.appendChild(trustSlot);
  trustAllHost.appendChild(fleetSettings);
  trustAllHost.querySelector = (selector) => findPhoneDescendant(trustAllHost, selector);
  // The mounted wrapper's innerHTML is parsed by the browser, so the switch IS a descendant of the
  // host — the reuse check must see it, exactly as document.querySelector would.
  trustSlot.querySelector = (selector) => (String(selector) === '.mp-access-trust-all'
    && String(trustSlot._html || '').includes('class="mp-access-trust-all"')
    ? makePhoneNode('label', { 'data-phone-access': 'trust-all' })
    : null);
  // ── the session detail subtree (the banner lives beside #detail-alert, above #detail-messages)
  // Class-aware querySelector: the module looks the banner up by CLASS, which the attribute-only
  // matchesPhoneAttr above cannot answer, so the detail host walks its own tree for `.foo`.
  function classQuery(node, cls) {
    for (const child of node.children || []) {
      if (String(child.className || '').split(/\s+/).includes(cls)) return child;
      const deeper = classQuery(child, cls);
      if (deeper) return deeper;
    }
    return null;
  }
  // A node the module created through document.createElement: the same fake, plus the two tree
  // mutators makePhoneNode does not carry (banner insert/remove).
  function accessNode(tag, attrs) {
    const node = makePhoneNode(tag, attrs);
    node.insertBefore = (child, before) => {
      child.parentNode = node;
      const idx = before ? node.children.indexOf(before) : -1;
      if (idx >= 0) node.children.splice(idx, 0, child); else node.children.push(child);
      return child;
    };
    node.removeChild = (child) => {
      const idx = node.children.indexOf(child);
      if (idx >= 0) node.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    };
    return node;
  }
  const detailHost = accessNode('div', { id: 'detail-view' });
  const detailAlert = accessNode('section', { id: 'detail-alert' });
  const detailMessages = accessNode('section', { id: 'detail-messages' });
  detailHost.appendChild(detailAlert);
  detailHost.appendChild(detailMessages);
  detailHost.querySelector = (selector) => (String(selector).charAt(0) === '.'
    ? classQuery(detailHost, String(selector).slice(1))
    : findPhoneDescendant(detailHost, selector));

  const byId = {
    'more-content': content,
    'phone-machines-card': trustAllHost,
    'detail-view': detailHost,
    'detail-alert': detailAlert,
    'detail-messages': detailMessages,
  };

  // ONE delegated change + ONE delegated click for the whole phone surface (app.js binds them on
  // document, capture phase), so the harness records them like the browser would.
  const docListeners = { change: [], click: [] };
  const document = {
    createElement: (tag) => accessNode(tag),
    addEventListener(type, fn) { (docListeners[String(type)] = docListeners[String(type)] || []).push(fn); },
  };
  const apiImpl = (path, init) => {
    calls.push({ path: String(path), method: (init && init.method) || 'GET', body: init && init.body });
    const pathname = String(path).split('?')[0];
    if (opts.failWrites && (init && init.method) && init.method !== 'GET') return Promise.reject(new Error('offline'));
    if (pathname === '/api/hub-bridge/trust') return Promise.resolve(opts.trust || S.PHONE_TRUST);
    if (pathname === '/api/hub-bridge/grants') return Promise.resolve(opts.grants || S.PHONE_GRANTS);
    if (pathname === '/api/hub-bridge/audit') {
      return Promise.resolve({ ok: true, entries: S.phoneAudit(decodeURIComponent((String(path).match(/machineId=([^&]+)/) || [])[1] || '')) });
    }
    return Promise.resolve({ ok: true });
  };

  const context = {
    console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, isFinite: Number.isFinite,
    document,
    state: {
      machines: opts.machines || [{ instanceId: 'box-1' }, { instanceId: 'box-2' }],
      activeSession: opts.activeSession || null,
    },
    // app.js's own escaper, verbatim (public/m/app.js esc): escaping is part of what is under test.
    esc: (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch])),
    toast: (message) => { toasts.push(String(message)); },
    api: apiImpl,
    $: (id) => byId[id] || null,
    phoneMachines: () => ({ render: () => content }),
    phoneMachinesNow: () => NOW,
    confirm: () => true,
  };
  // The page runs in a browser, where `window` IS the global object; app.js's phone-access slice reads
  // its browser globals off `window` (`window.CtmNoticeDismiss` / `window.CTMSessionChrome` in
  // phoneAccessPaintBanner, added by the dismiss-store flowback). In the vm realm the sandbox global
  // and `window` are two names for the same object, exactly as the other phone harnesses wire it
  // (tests/phone-session-unreachable.test.js `sandbox.window = sandbox`).
  context.window = context;
  vm.createContext(context);
  // The shared presenters first, in page order (public/m/index.html loads machine-pool-shared.js and
  // machines-view-model.js before /m/app.js). The slice calls its bare names, as the shipped page does.
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  vm.runInContext(S.VM_SOURCE, context, { filename: 'js/machines-view-model.js' });
  vm.runInContext(S.SWITCH_VIEW_SOURCE, context, { filename: 'js/machines-switch-view.js' });  // right after its parent
  vm.runInContext(S.CARD_HTML_SOURCE, context, { filename: 'js/machines-card-html.js' });
  vm.runInContext(S.APP_ACCESS_SLICE, context, { filename: 'm/app.js#phone-access' });
  return {
    context, cards, content, trustAllHost, fleetSettings, trustSlot, calls, toasts,
    document, docListeners, detailHost, detailAlert, detailMessages,
    callsTo: (pathname) => calls.filter((call) => call.path.split('?')[0] === pathname),
  };
}
exports.loadPhoneMachines = loadPhoneMachines;
exports.mountPage = mountPage;
exports.sliceSource = sliceSource;
exports.loadOutboxMarkerHarness = loadOutboxMarkerHarness;
exports.desktopPowerText = desktopPowerText;
exports.phoneFactValue = phoneFactValue;
exports.phonePowerValue = phonePowerValue;
exports.mountModelsPhone = mountModelsPhone;
exports.mountCopyPhone = mountCopyPhone;
// ── the phone fleet-bar realm ───────────────────────────────
// public/m/index.html loads the view model (the bar's own builder), the hub presenter and the
// Fleet settings view before the phone page, so the page's `typeof machinesFleetBarHtml`
// guard AND its `fleetSettingsOpenSettings`/`fleetSettingsPairAgain` fleet-bar actions resolve here
// exactly as in the browser. A realm of its own: the other phone specs reason about a page WITHOUT
// the bar.
function loadPhoneFleet() {
  const context = {
    console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite, URL,
  };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  vm.runInContext(S.HUB_PRESENTER_SOURCE, context, { filename: 'js/machine-hub-presenter.js' });
  vm.runInContext(S.HUB_SWITCH_WORDS_SOURCE, context, { filename: 'js/machine-hub-switch-words.js' });  // right after its parent
  vm.runInContext(S.VM_SOURCE, context, { filename: 'js/machines-view-model.js' });
  vm.runInContext(S.SWITCH_VIEW_SOURCE, context, { filename: 'js/machines-switch-view.js' });  // right after its parent
  vm.runInContext(S.CARD_HTML_SOURCE, context, { filename: 'js/machines-card-html.js' });
  vm.runInContext(S.FLEET_SETTINGS_SOURCE, context, { filename: 'js/fleet-settings-view.js' });
  vm.runInContext(S.PAGE_SOURCE, context, { filename: 'm/machines.js' });
  assert.ok(typeof context.machinesFleetBarHtml === 'function', 'the view model must be in the realm');
  assert.ok(context.MACHINE_HUB_PRESENTER, 'the hub presenter must be in the realm');
  assert.ok(typeof context.fleetSettingsOpenSettings === 'function', 'the Fleet settings view must be in the realm');
  return context;
}

// The phone page, driven through its injected dependencies only — the transport records every call
// (and JSON-parses a write body the way public/m/app.js's own transport does), the timers are a
// driven seam, and the host document builds a real backdrop the dialog mount appends to.
function mountPhoneFleet(options) {
  const opts = options || {};
  const realm = loadPhoneFleet();
  const container = makePhoneNode('div');
  const card = makePhoneCard();
  card.id = 'phone-machines-card';
  container.appendChild(card);
  const body = makePhoneNode('div');
  const calls = [];
  const toasts = [];
  const pending = new Map();
  let nextTimer = 1;
  // The Fleet settings section's own two nodes. The harness's DOM does not parse
  // innerHTML, so the `<details data-fleet-settings>` root and the Main-machine `<select>` are handed to
  // it directly — the same shape tests/machines-page.test.js uses for the desktop, which makes open /
  // scrollIntoView / focus observable instead of asserted through a string.
  const fleetRoot = makePhoneNode('details', { 'data-fleet-settings': '' });
  fleetRoot.open = false;
  fleetRoot.scrolled = false;
  fleetRoot.scrollIntoView = () => { fleetRoot.scrolled = true; };
  const fleetMain = makePhoneNode('select', { id: 'mpc-fleet-main' });
  fleetMain.focused = false;
  fleetMain.focus = () => { fleetMain.focused = true; };
  const byId = { 'mpc-fleet-main': fleetMain };
  const doc = {
    activeElement: null,
    body,
    documentElement: body,
    createElement: (tag) => makePhoneNode(tag),
    getElementById: (id) => byId[String(id)] || null,
    querySelector: (selector) => (String(selector) === '[data-fleet-settings]'
      ? fleetRoot : findPhoneDescendant(container, selector)),
    querySelectorAll: () => [],
  };
  // public/js/fleet-settings-view.js resolves the section through `globalThis.document` (the page hands
  // its own document to the module, but the module reads the realm's), so the realm gets it too.
  realm.document = doc;
  const surface = realm.CtmPhoneMachines.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: (path, init) => {
      const pathname = String(path).split('?')[0];
      calls.push({
        path: pathname,
        url: String(path),
        method: (init && init.method) || 'GET',
        body: init && init.body ? JSON.stringify(init.body) : undefined,
      });
      if (opts.fail) return Promise.reject(opts.fail);
      const answer = (opts.answers || {})[pathname];
      return Promise.resolve(answer === undefined ? { ok: true } : answer);
    },
    toast: (text) => { toasts.push(String(text)); },
    document: doc,
    $: () => null,
    confirm: () => true,
    timers: {
      set(fn, ms) { const id = nextTimer++; pending.set(id, { fn, ms }); return id; },
      clear(id) { pending.delete(id); },
    },
  });
  Object.assign(surface.state, opts.state || {});
  surface.state.loaded = true;
  surface.render(container);
  return {
    realm, surface, container, card, doc, body, calls, toasts, pending, fleetRoot, fleetMain,
    callsTo: (pathname) => calls.filter((call) => call.path === pathname),
    click: (node) => card.emit('click', { target: node }),
  };
}

// The clicked button the phone's ONE delegated listener reads.
function fleetButton(action, machineId) {
  const node = makePhoneNode('button');
  node.attributes['data-fleet-action'] = action;
  if (machineId) node.attributes['data-machine-id'] = machineId;
  node.textContent = 'label';
  return node;
}

exports.matchesPhoneAttr = matchesPhoneAttr;
exports.findPhoneDescendant = findPhoneDescendant;
exports.makePhoneNode = makePhoneNode;
exports.mountSignInPhone = mountSignInPhone;
exports.installPhoneFacts = installPhoneFacts;
exports.makePhoneCard = makePhoneCard;
exports.mountPhoneRender = mountPhoneRender;
exports.desktopFleetCard = desktopFleetCard;
exports.fleetDiv = fleetDiv;
exports.loadPhoneAccessHarness = loadPhoneAccessHarness;
exports.loadPhoneFleet = loadPhoneFleet;
exports.mountPhoneFleet = mountPhoneFleet;
exports.fleetButton = fleetButton;

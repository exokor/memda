'use strict';

// Presentation arbiter unit tests. For every combination of connection x lifecycle,
// decidePresentation() yields exactly one cover decision (never two, never DOM-dependent),
// and no sequence of updatePresentationState patches yields more than one applied cover.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const Presentation = require('../public/js/presentation-arbiter');
const NoticeDismiss = require('../public/js/core/notice-dismiss');
const NoticeRail = require('../public/js/core/notice-rail');

const CONNECTIONS = ['live', 'connecting', 'stuck', 'restart'];
const LIFECYCLES = ['active', 'loading', 'resume-blocked', 'degraded', 'parking', 'parked', 'waking'];

test('decidePresentation is pure: same input -> same output, no mutation', () => {
  const input = { connection: 'connecting', lifecycle: 'loading', banners: new Set(['a']), modal: null };
  const snapshot = JSON.stringify({ ...input, banners: Array.from(input.banners) });
  const d1 = Presentation.decidePresentation(input);
  const d2 = Presentation.decidePresentation(input);
  assert.deepEqual(d1, d2);
  assert.equal(JSON.stringify({ ...input, banners: Array.from(input.banners) }), snapshot, 'reducer must not mutate its input');
});

test('exactly one cover decision for every combination of connection x lifecycle', () => {
  let combos = 0;
  for (const connection of CONNECTIONS) {
    for (const lifecycle of LIFECYCLES) {
      combos += 1;
      const decision = Presentation.decidePresentation({ connection, lifecycle, banners: [], modal: null });
          // "exactly one cover decision" = cover is either null or a single well-formed object,
          // never an array, never two competing surfaces merged together.
          assert.ok(decision.cover === null || (typeof decision.cover === 'object' && typeof decision.cover.kind === 'string'),
            `bad cover shape for ${connection}/${lifecycle}`);
          assert.ok(Array.isArray(decision.rail), 'rail must always be an array');
          assert.equal(decision.modal, null, 'modal input was null');
    }
  }
  assert.equal(combos, CONNECTIONS.length * LIFECYCLES.length);
});

test('modal always wins regardless of other fields', () => {
  for (const connection of CONNECTIONS) {
    for (const lifecycle of LIFECYCLES) {
      const decision = Presentation.decidePresentation({ connection, lifecycle, modal: 'confirm-delete' });
      assert.deepEqual(decision.cover, { kind: 'modal', reason: 'modal-open' });
      assert.deepEqual(decision.modal, { id: 'confirm-delete' });
    }
  }
});

test('priority: restart beats stuck/connecting beats lifecycle; unknown activation state has no authority', () => {
  assert.equal(Presentation.decidePresentation({ connection: 'restart', lifecycle: 'resume-blocked' }).cover.kind, 'restart');
  assert.equal(Presentation.decidePresentation({ connection: 'stuck', lifecycle: 'resume-blocked' }).cover.kind, 'connection');
  assert.equal(Presentation.decidePresentation({ connection: 'connecting', lifecycle: 'loading' }).cover.kind, 'connection');
  assert.deepEqual(Presentation.decidePresentation({ connection: 'live', lifecycle: 'resume-blocked' }).cover, { kind: 'lifecycle', reason: 'resume-blocked' });
  assert.equal(Presentation.decidePresentation({ connection: 'live', lifecycle: 'active', activation: 'covered' }).cover, null);
});

test('lifecycle sub-priority: resume-blocked > loading > parking > parked > waking', () => {
  assert.equal(Presentation.decidePresentation({ lifecycle: 'resume-blocked' }).cover.reason, 'resume-blocked');
  assert.equal(Presentation.decidePresentation({ lifecycle: 'loading' }).cover.reason, 'loading');
  assert.equal(Presentation.decidePresentation({ lifecycle: 'parking' }).cover.reason, 'parking');
  assert.equal(Presentation.decidePresentation({ lifecycle: 'parked' }).cover.reason, 'parked');
  assert.equal(Presentation.decidePresentation({ lifecycle: 'waking' }).cover.reason, 'waking');
});

test('live/active with no modal has no cover', () => {
  const decision = Presentation.decidePresentation({ connection: 'live', lifecycle: 'active', modal: null });
  assert.equal(decision.cover, null);
});

test('unknown historical field has no presentation authority', () => {
  assert.equal(Presentation.decidePresentation({ retiredRecoveryField: true }).cover, null);
  assert.equal(Presentation.decidePresentation({ retiredRecoveryField: true, modal: 'x' }).cover.kind, 'modal');
});

test('banners never occlude and are independent of cover/modal', () => {
  const decision = Presentation.decidePresentation({
    connection: 'restart',
    banners: [{ id: 'net-degraded', severity: 'warn', text: 'slow network' }],
  });
  assert.equal(decision.cover.kind, 'restart');
  assert.equal(decision.rail.length, 1);
  assert.equal(decision.rail[0].id, 'net-degraded');
});

test('banner rail dedupes by id, later entry wins (replaces owner-stamp arbitration)', () => {
  const decision = Presentation.decidePresentation({
    banners: [
      { id: 'app-reload', severity: 'info', text: 'first writer' },
      { id: 'app-reload', severity: 'warn', text: 'second writer wins' },
    ],
  });
  assert.equal(decision.rail.length, 1);
  assert.equal(decision.rail[0].text, 'second writer wins');
  assert.equal(decision.rail[0].severity, 'warn');
});

test('normalizeState rejects unknown enum values by falling back to a safe default', () => {
  const decision = Presentation.decidePresentation({ connection: 'bogus', lifecycle: 'nope', activation: 'nah' });
  assert.equal(decision.cover, null); // falls back to live/active
});

// --- Store / shell -----------------------------------------------------------------------

test('createPresentationStore: updatePresentationState recomputes and applies via injected dom', () => {
  const applied = [];
  const store = Presentation.createPresentationStore({
    dom: {
      getCoverContainer: () => ({ id: 'cover-el' }),
      renderCover: (cover, el) => applied.push(['render', cover.kind, el.id]),
      removeCover: (el) => applied.push(['remove', el.id]),
      getRailContainer: () => ({ id: 'rail-el' }),
      renderRail: (rail) => applied.push(['rail', rail.length]),
    },
  });
  // initial state = live/active -> no cover -> removeCover called on construction
  assert.ok(applied.some((a) => a[0] === 'remove'), 'expected an initial removeCover call');
  store.updatePresentationState({ connection: 'restart' });
  assert.ok(applied.some((a) => a[0] === 'render' && a[1] === 'restart'), 'expected renderCover(restart) after patch');
  store.updatePresentationState({ connection: 'live' });
  const decision = store.getDecision();
  assert.equal(decision.cover, null);
});

test('no sequence of patches ever yields two simultaneously-applied covers', () => {
  const store = Presentation.createPresentationStore({});
  const sequence = [
    { connection: 'connecting' },
    { lifecycle: 'loading' },
    { modal: 'm1' },
    { connection: 'live' },
    { lifecycle: 'active' },
    { modal: null },
    { connection: 'restart' },
    { lifecycle: 'resume-blocked' },
  ];
  for (const patch of sequence) {
    const decision = store.updatePresentationState(patch);
    // cover is either null or a single object — structurally impossible to represent two.
    assert.ok(decision.cover === null || !Array.isArray(decision.cover));
  }
});

test('applyPresentation is a no-op-safe adapter when no dom hooks are supplied', () => {
  const decision = Presentation.decidePresentation({ connection: 'restart' });
  assert.doesNotThrow(() => Presentation.applyPresentation(decision, {}));
  assert.doesNotThrow(() => Presentation.applyPresentation(decision, undefined));
});

test('projection renderer registry applies by kind and reports failures without throwing', () => {
  const errors = [];
  const store = Presentation.createPresentationStore({
    onRenderError: (error, context) => errors.push({ error, context }),
  });
  const calls = [];
  const unregister = store.registerProjectionRenderer('resume-chip', (...args) => calls.push(args));
  assert.equal(store.renderProjection('resume-chip', ['s1', { phase: 'resuming' }]).applied, true);
  assert.deepEqual(calls, [['s1', { phase: 'resuming' }]]);
  store.registerProjectionRenderer('broken', () => { throw new Error('boom'); });
  assert.equal(store.renderProjection('broken', []).reason, 'renderer-error');
  assert.equal(errors[0].context.kind, 'broken');
  unregister();
  assert.equal(store.renderProjection('resume-chip', []).reason, 'renderer-unregistered');
});

// --- per-session keying ---------------------------------------------------------
// Session lifecycle covers are PER-SESSION (each s.container owns its own overlay) while the
// connection/restart family is GLOBAL. The store keys lifecycle by session id and
// getDecision() answers for the ACTIVE session; global connection/restart still outrank everything.

test('switching the active session changes the decision without any lifecycle patch', () => {
  const store = Presentation.createPresentationStore({});
  store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  store.updateSessionPresentation('s2', { lifecycle: 'active' });
  store.setActiveSession('s1');
  assert.deepEqual(store.getDecision().cover, { kind: 'lifecycle', reason: 'loading' });
  const decision = store.setActiveSession('s2');
  assert.equal(decision.cover, null, 'setActiveSession alone must re-derive the active decision');
  assert.equal(store.getDecision().cover, null);
  store.setActiveSession('s1');
  assert.deepEqual(store.getDecision().cover, { kind: 'lifecycle', reason: 'loading' });
});

test('a background session\'s lifecycle state never leaks into the active decision', () => {
  const store = Presentation.createPresentationStore({});
  store.setActiveSession('fg');
  store.updateSessionPresentation('fg', { lifecycle: 'active' });
  for (const lifecycle of LIFECYCLES) {
    store.updateSessionPresentation('bg', { lifecycle });
    assert.equal(store.getDecision().cover, null, `background lifecycle=${lifecycle} leaked into the active decision`);
  }
  // and the background session's OWN decision still reflects its own state
  store.updateSessionPresentation('bg', { lifecycle: 'parked' });
  assert.deepEqual(store.getSessionDecision('bg').cover, { kind: 'lifecycle', reason: 'parked' });
  // an active session with no entry yet falls back to the store-level (legacy) fields, not to a sibling
  store.setActiveSession('never-patched');
  assert.equal(store.getDecision().cover, null);
});

test('removeSession forgets state (re-adding starts from defaults)', () => {
  const store = Presentation.createPresentationStore({});
  store.setActiveSession('s1');
  store.updateSessionPresentation('s1', { lifecycle: 'resume-blocked' });
  assert.equal(store.getDecision().cover.kind, 'lifecycle');
  store.removeSession('s1');
  assert.equal(store.getSessionState('s1'), null, 'removed session has no entry');
  assert.equal(store.getDecision().cover, null, 'active decision no longer carries the removed session\'s cover');
  assert.equal(store.getSessionDecision('s1').cover, null);
  assert.ok(!('s1' in store.getState().sessions));
  store.updateSessionPresentation('s1', {});
  assert.equal(store.getSessionState('s1').lifecycle, 'active', 're-added session starts from defaults, not stale state');
});

test('exhaustiveness over per-session lifecycle — independent of the background', () => {
  let combos = 0;
  for (const connection of CONNECTIONS) {
    for (const fgLifecycle of LIFECYCLES) {
          for (const bgLifecycle of LIFECYCLES) {
            combos += 1;
            const store = Presentation.createPresentationStore({});
            store.updatePresentationState({ connection });
            store.updateSessionPresentation('bg', { lifecycle: bgLifecycle });
            store.updateSessionPresentation('fg', { lifecycle: fgLifecycle });
            store.setActiveSession('fg');
            const decision = store.getDecision();
            assert.ok(decision.cover === null || (typeof decision.cover === 'object' && typeof decision.cover.kind === 'string'),
              `bad cover shape for ${connection}/${fgLifecycle}/bg=${bgLifecycle}`);
            // the keyed decision must equal the pure reducer over the ACTIVE session's fields alone
            assert.deepEqual(decision, Presentation.decidePresentation({ connection, lifecycle: fgLifecycle, banners: [], modal: null }),
              `keyed decision diverged from the pure reducer for ${connection}/${fgLifecycle}/bg=${bgLifecycle}`);
          }
    }
  }
  assert.equal(combos, CONNECTIONS.length * LIFECYCLES.length * LIFECYCLES.length);
});

test('connection > restart > lifecycle holds per session, for the active AND for a background session\'s own decision', () => {
  const store = Presentation.createPresentationStore({});
  store.updateSessionPresentation('fg', { lifecycle: 'loading' });
  store.updateSessionPresentation('bg', { lifecycle: 'parked' });
  store.setActiveSession('fg');
  store.updatePresentationState({ connection: 'restart' });
  assert.equal(store.getDecision().cover.kind, 'restart');
  assert.equal(store.getSessionDecision('bg').cover.kind, 'restart', 'a global restart outranks a background session\'s own lifecycle too');
  store.updatePresentationState({ connection: 'stuck' });
  assert.equal(store.getDecision().cover.kind, 'connection');
  assert.equal(store.getSessionDecision('bg').cover.kind, 'connection');
  store.updatePresentationState({ connection: 'connecting' });
  assert.equal(store.getDecision().cover.kind, 'connection');
  store.updatePresentationState({ connection: 'live' });
  assert.deepEqual(store.getDecision().cover, { kind: 'lifecycle', reason: 'loading' });
  assert.deepEqual(store.getSessionDecision('bg').cover, { kind: 'lifecycle', reason: 'parked' });
});

test('lifecycle enum covers the server\'s parking state (session-parking cover) with sub-priority resume-blocked > loading > parking > parked > waking', () => {
  assert.deepEqual(Presentation.decidePresentation({ lifecycle: 'parking' }).cover, { kind: 'lifecycle', reason: 'parking' });
  const store = Presentation.createPresentationStore({});
  store.setActiveSession('s');
  store.updateSessionPresentation('s', { lifecycle: 'parking' });
  assert.equal(store.getSessionState('s').lifecycle, 'parking');
});

test('renderSession hook is the ONE per-session renderer — called for the patched session, and for every session on a global change', () => {
  const calls = [];
  const store = Presentation.createPresentationStore({
    renderSession: (sessionId, decision, sessionState) => calls.push([sessionId, decision.cover ? decision.cover.kind + ':' + decision.cover.reason : null, sessionState.lifecycle]),
  });
  store.updateSessionPresentation('a', { lifecycle: 'loading' });
  assert.deepEqual(calls, [['a', 'lifecycle:loading', 'loading']]);
  calls.length = 0;
  store.updateSessionPresentation('b', { lifecycle: 'parked' });
  assert.deepEqual(calls, [['b', 'lifecycle:parked', 'parked']]);
  calls.length = 0;
  // a global connection cover re-renders EVERY session (each yields to the global cover)
  store.updatePresentationState({ connection: 'connecting' });
  assert.deepEqual(calls.sort(), [['a', 'connection:connecting', 'loading'], ['b', 'connection:connecting', 'parked']]);
  calls.length = 0;
  store.updatePresentationState({ connection: 'live' });
  assert.deepEqual(calls.sort(), [['a', 'lifecycle:loading', 'loading'], ['b', 'lifecycle:parked', 'parked']]);
  calls.length = 0;
  // an empty patch is an explicit "re-render me" (used when a session's surface changes view)
  store.updateSessionPresentation('a', {});
  assert.deepEqual(calls, [['a', 'lifecycle:loading', 'loading']]);
  calls.length = 0;
  store.removeSession('a');
  store.updatePresentationState({ connection: 'stuck' });
  assert.deepEqual(calls, [['b', 'connection:connection-stuck', 'parked']], 'a removed session is never rendered again');
});

test('session patches carry an opaque detail object and reject unknown enum values without clobbering', () => {
  const store = Presentation.createPresentationStore({});
  store.updateSessionPresentation('s', { lifecycle: 'parked', detail: { title: 'Session parked', blocked: true } });
  assert.deepEqual(store.getSessionState('s').detail, { title: 'Session parked', blocked: true });
  store.updateSessionPresentation('s', { lifecycle: 'bogus' });
  assert.equal(store.getSessionState('s').lifecycle, 'parked', 'unknown value must not clobber the current one');
  assert.deepEqual(store.getSessionState('s').detail, { title: 'Session parked', blocked: true }, 'a patch without detail keeps it');
  store.updateSessionPresentation('s', { lifecycle: 'active', detail: null });
  assert.equal(store.getSessionState('s').detail, null);
});

test('onChange listeners receive the active decision plus a change descriptor', () => {
  const seen = [];
  const store = Presentation.createPresentationStore({});
  store.onChange((decision, change) => seen.push([decision.cover && decision.cover.kind, change]));
  store.updateSessionPresentation('x', { lifecycle: 'loading' });
  store.setActiveSession('x');
  store.updatePresentationState({ connection: 'restart' });
  store.removeSession('x');
  assert.deepEqual(seen, [
    [null, { scope: 'session', sessionId: 'x' }],
    ['lifecycle', { scope: 'active', sessionId: 'x' }],
    ['restart', { scope: 'global', sessionId: null }],
    ['restart', { scope: 'session', sessionId: 'x' }],
  ]);
});

test('the original connection API is unchanged — a store with no sessions behaves exactly as before', () => {
  const store = Presentation.createPresentationStore({});
  assert.equal(store.getDecision().cover, null);
  store.updatePresentationState({ connection: 'connecting' });
  assert.deepEqual(store.getDecision().cover, { kind: 'connection', reason: 'connecting' });
  store.updatePresentationState({ lifecycle: 'loading' }); // legacy global field still honoured when no active session entry
  store.updatePresentationState({ connection: 'live' });
  assert.deepEqual(store.getDecision().cover, { kind: 'lifecycle', reason: 'loading' });
  const st = store.getState();
  assert.equal(st.activeSessionId, null);
  assert.deepEqual(st.sessions, {});
});

test('module exposes CommonJS export shape used by both server-side require and browser UMD', () => {
  assert.equal(typeof Presentation.decidePresentation, 'function');
  assert.equal(typeof Presentation.applyPresentation, 'function');
  assert.equal(typeof Presentation.createPresentationStore, 'function');
  assert.equal(typeof Presentation.defaultState, 'function');
});

test('the connection overlay is torn down when a lifecycle cover wins (index.html getCoverContainer maps only connection/restart/null)', () => {
  // Reproduces the regression: #reconnect-overlay stayed `.active`
  // with the socket open+subscribed because applyPresentation resolved a container only for the
  // family it paints. A reconnecting session sets lifecycle 'loading', so when connection clears
  // to live the winning cover kind is 'lifecycle' -> getCoverContainer('lifecycle') === null ->
  // the connection overlay was never removed. The renderer for lifecycle covers is renderSession,
  // NOT this global adapter, so the adapter's own surface must go down whenever it does not win.
  const overlay = { id: 'reconnect-overlay' };
  const calls = [];
  const store = Presentation.createPresentationStore({
    dom: {
      // Exactly index.html:4872 — a container ONLY for the connection/restart family (and the
      // family-less null probe), null for every per-session lifecycle/activation/safeMode kind.
      getCoverContainer: (kind) =>
        (kind === 'connection' || kind === 'restart' || kind == null) ? overlay : null,
      renderCover: (cover, el) => calls.push(['render', cover.kind, el.id]),
      removeCover: (el) => calls.push(['remove', el.id]),
    },
    renderSession: () => {},
  });
  store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  store.setActiveSession('s1');
  store.updatePresentationState({ connection: 'connecting' });
  assert.ok(calls.some((c) => c[0] === 'render' && c[1] === 'connection'),
    'a connecting cover paints into #reconnect-overlay');
  calls.length = 0;
  // Connection recovers while the active session is still restoring: lifecycle now wins.
  store.updatePresentationState({ connection: 'live' });
  assert.equal(store.getDecision().cover.kind, 'lifecycle', 'lifecycle is the winning cover kind');
  assert.ok(calls.some((c) => c[0] === 'remove' && c[1] === 'reconnect-overlay'),
    'the connection overlay MUST be torn down even though the winning kind has no global container');
  assert.ok(!calls.some((c) => c[0] === 'render'),
    'no global cover is rendered when a per-session lifecycle cover wins');
});

test('a throwing renderSession is reported, never propagated (dismiss runs 2 lines before the live-applied ack)', () => {
  const errors = [];
  const store = Presentation.createPresentationStore({
    renderSession: () => { throw new Error('boom'); },
    onRenderError: (err, ctx) => errors.push([ctx.surface, err.message]),
  });
  store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  assert.doesNotThrow(() => store.setActiveSession('s1'),
    'a render throw must not propagate to the activation caller');
  assert.ok(errors.some((e) => e[0] === 'session' && e[1] === 'boom'), 'the throw is reported');
});

// ── The dismiss store and the rail's actions ──
// The shared dismiss store, and the presentation rail's × + pending/failure action state. Folded here
// because tests/ sits at its file-count ceiling.

/** A Map-backed Storage double — the dismiss tests' working store. */
function makeStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    _raw: () => [...map.entries()],
  };
}

/**
 * A minimal DOM: getElementById registry, createElement, append/insertBefore/firstChild/remove,
 * a textContent SETTER that clears children (so notice-rail's `container.textContent = ''` rebuilds),
 * and class/data querySelector(All). Enough for notice-rail + notice-dismiss.
 */
function makeDom() {
  const registry = new Map();
  function matches(el, selector) {
    if (selector.startsWith('.')) return String(el.className).split(/\s+/).includes(selector.slice(1));
    if (selector.startsWith('#')) return el.id === selector.slice(1);
    const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attr) return attr[2] === undefined ? el.getAttribute(attr[1]) != null : el.getAttribute(attr[1]) === attr[2];
    return el.tagName === selector.toUpperCase();
  }
  function findAll(root, selector) {
    const out = [];
    const walk = (node) => { for (const child of node.children) { if (matches(child, selector)) out.push(child); walk(child); } };
    walk(root);
    return out;
  }
  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '', children: [], parentNode: null, type: '', disabled: false,
      style: {},
      _attrs: {}, _listeners: {}, _text: '', _id: '',
      get id() { return this._id; },
      set id(value) { this._id = String(value); registry.set(this._id, this); },
      get firstChild() { return this.children[0] || null; },
      get textContent() { return this._text; },
      set textContent(value) { this._text = String(value); this.children.length = 0; },
      setAttribute(name, value) { this._attrs[name] = String(value); if (name === 'id') this.id = value; },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      append(...nodes) { for (const node of nodes) this.appendChild(node); },
      insertBefore(node, ref) {
        const at = ref ? this.children.indexOf(ref) : -1;
        if (at < 0) this.children.push(node); else this.children.splice(at, 0, node);
        node.parentNode = this;
        return node;
      },
      remove() {
        const parent = this.parentNode;
        if (parent) { const at = parent.children.indexOf(this); if (at >= 0) parent.children.splice(at, 1); }
        this.parentNode = null;
        if (this._id) registry.delete(this._id);
      },
      addEventListener(type, handler) { (this._listeners[type] = this._listeners[type] || []).push(handler); },
      dispatch(type, event = {}) { for (const handler of [...(this._listeners[type] || [])]) handler(event); },
      querySelector(selector) { return findAll(this, selector)[0] || null; },
      querySelectorAll(selector) { return findAll(this, selector); },
    };
    return el;
  }
  const document = {
    head: makeEl('head'),
    body: makeEl('body'),
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => registry.get(id) || null,
  };
  return { document, makeEl };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Install the two modules on globalThis (the browser shape) + a fresh DOM, and reset module state. */
function installRail(storage) {
  const dom = makeDom();
  globalThis.document = dom.document;
  globalThis.CtmNoticeDismiss = NoticeDismiss;
  NoticeDismiss._resetForTests(storage);
  NoticeRail._resetForTests();
  return dom;
}

/** The store wired to the REAL rail module, exactly as public/index.html wires it. */
function makeRailStore() {
  return Presentation.createPresentationStore({
    dom: {
      getRailContainer: () => NoticeRail.getContainer(),
      renderRail: (rail, container) => NoticeRail.render(rail, container),
    },
  });
}

function railRows() {
  const rail = globalThis.document.getElementById('ctm-presentation-rail');
  return rail ? rail.querySelectorAll('.ctm-presentation-rail-line') : [];
}

function railRow(id) {
  return globalThis.document.getElementById('ctm-presentation-rail')?.querySelector(`[data-rail-id="${id}"]`) || null;
}

test('dismiss(id, k) then isDismissed(id, k) is true; a different key is false', () => {
  const storage = makeStorage();
  NoticeDismiss._resetForTests(storage);
  NoticeDismiss.dismiss('w1', 'Warning one');
  assert.equal(NoticeDismiss.isDismissed('w1', 'Warning one'), true);
  assert.equal(NoticeDismiss.isDismissed('w1', 'Warning two'), false, 'a changed content key shows it again');
  // Persisted shape is { id → { key, at } } under the store's own storage key.
  const stored = JSON.parse(storage.getItem(NoticeDismiss.STORAGE_KEY));
  assert.equal(stored.w1.key, 'Warning one');
  assert.equal(typeof stored.w1.at, 'number');
});

test('clear(id) makes the id not dismissed again', () => {
  const storage = makeStorage();
  NoticeDismiss._resetForTests(storage);
  NoticeDismiss.dismiss('w1', 'Warning one');
  NoticeDismiss.clear('w1');
  assert.equal(NoticeDismiss.isDismissed('w1', 'Warning one'), false);
  assert.equal(storage.getItem(NoticeDismiss.STORAGE_KEY), '{}', 'clear persists the removal');
});

test('the 201st id evicts the oldest (max 200 ids)', () => {
  const storage = makeStorage();
  NoticeDismiss._resetForTests(storage);
  for (let i = 0; i < 200; i += 1) NoticeDismiss.dismiss(`id${i}`, `text ${i}`);
  assert.equal(NoticeDismiss.isDismissed('id0', 'text 0'), true, 'still within the cap');
  NoticeDismiss.dismiss('id200', 'text 200');
  assert.equal(NoticeDismiss.isDismissed('id0', 'text 0'), false, 'the oldest id was evicted');
  assert.equal(NoticeDismiss.isDismissed('id200', 'text 200'), true);
  const stored = JSON.parse(storage.getItem(NoticeDismiss.STORAGE_KEY));
  assert.equal(Object.keys(stored).length, 200, 'never more than MAX_IDS persisted');
  assert.equal(Object.keys(stored).length <= NoticeDismiss.MAX_IDS, true);
});

test('a storage that throws degrades to in-memory — never throws, dismissal holds this page', () => {
  const hostile = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  NoticeDismiss._resetForTests(hostile);
  assert.doesNotThrow(() => NoticeDismiss.dismiss('w1', 'hello'));
  assert.equal(NoticeDismiss.isDismissed('w1', 'hello'), true, 'the in-memory map still holds it');
  assert.doesNotThrow(() => NoticeDismiss.clear('w1'));
  assert.equal(NoticeDismiss.isDismissed('w1', 'hello'), false);
});

test('a storage event from another tab fires subscribers', () => {
  const fakeWindow = { _listeners: [], addEventListener(type, handler) { this._listeners.push({ type, handler }); } };
  globalThis.window = fakeWindow;
  try {
    NoticeDismiss._resetForTests(makeStorage());
    const seen = [];
    NoticeDismiss.subscribe((id) => seen.push(id));
    assert.equal(fakeWindow._listeners.length, 1, 'the module bound exactly one storage listener');
    fakeWindow._listeners[0].handler({ key: NoticeDismiss.STORAGE_KEY });
    assert.equal(seen.length, 1, 'a storage event fires the subscriber');
  } finally {
    delete globalThis.window;
  }
});

test('meta: 500 dismiss/clear cycles over 250 ids with a storage that throws midway never exceeds 200 ids and never throws', () => {
  let writes = 0;
  const flaky = {
    getItem() { return null; },
    setItem() { writes += 1; if (writes > 120) throw new Error('quota exceeded midway'); },
    removeItem() {},
  };
  NoticeDismiss._resetForTests(flaky);
  assert.doesNotThrow(() => {
    for (let i = 0; i < 500; i += 1) {
      const id = `n${i % 250}`;
      if (i % 3 === 0) NoticeDismiss.clear(id);
      else NoticeDismiss.dismiss(id, `content ${i}`);
    }
  });
  assert.ok(writes > 120, 'the hostile storage really did start throwing mid-run');
  // The in-memory map is the truth once storage dies; count what is still dismissed by probing ids.
  let dismissed = 0;
  for (let i = 0; i < 250; i += 1) if (NoticeDismiss.isDismissed(`n${i}`, 'content 0')) dismissed += 1;
  assert.ok(dismissed <= 200, `never more than 200 ids (saw ${dismissed})`);
});

test('a banner renders exactly one ×; clicking it hides the banner and a reload with the same text stays hidden', () => {
  const storage = makeStorage();
  installRail(storage);
  const store = makeRailStore();
  store.updatePresentationState({ upsertBanner: { id: 'b1', severity: 'warning', text: 'Warning one' } });
  assert.equal(railRows().length, 1);
  const row = railRow('b1');
  assert.ok(row, 'the banner is painted');
  const closes = row.querySelectorAll('[data-notice-dismiss]');
  assert.equal(closes.length, 1, 'exactly one × per dismissible banner');
  assert.equal(closes[0].getAttribute('data-notice-dismiss'), 'b1');
  assert.equal(closes[0].getAttribute('aria-label'), 'Dismiss: Warning one');
  closes[0].dispatch('click');
  assert.equal(railRow('b1'), null, 'the × hides the banner immediately');

  // A "reload": the arbiter rebuilds a fresh store over the SAME persisted storage; same text → hidden.
  const reloaded = makeRailStore();
  reloaded.updatePresentationState({ upsertBanner: { id: 'b1', severity: 'warning', text: 'Warning one' } });
  assert.equal(railRow('b1'), null, 'the dismissal persisted across the reload');
});

test('same id, new text → the banner shows again', () => {
  const storage = makeStorage();
  installRail(storage);
  const store = makeRailStore();
  store.updatePresentationState({ upsertBanner: { id: 'b1', severity: 'warning', text: 'Warning one' } });
  railRow('b1').querySelector('[data-notice-dismiss]').dispatch('click');
  assert.equal(railRow('b1'), null);
  store.updatePresentationState({ upsertBanner: { id: 'b1', severity: 'warning', text: 'Warning two' } });
  assert.ok(railRow('b1'), 'a new content key shows the banner again');
});

test('removeBanner clears the dismissal, so the same text re-upserted shows again', () => {
  const storage = makeStorage();
  installRail(storage);
  const store = makeRailStore();
  store.updatePresentationState({ upsertBanner: { id: 'b1', severity: 'warning', text: 'Same text' } });
  railRow('b1').querySelector('[data-notice-dismiss]').dispatch('click');
  assert.equal(NoticeDismiss.isDismissed('b1', 'Same text'), true);
  store.updatePresentationState({ removeBanner: 'b1' });
  assert.equal(NoticeDismiss.isDismissed('b1', 'Same text'), false, 'removeBanner → clear(id)');
  store.updatePresentationState({ upsertBanner: { id: 'b1', severity: 'warning', text: 'Same text' } });
  assert.ok(railRow('b1'), 'the identical next occurrence shows');
});

test('a pending action disables its button with the pendingLabel; a rejection writes Failed: <msg> on the line', async () => {
  installRail(makeStorage());
  let rejectAction;
  const pending = new Promise((_resolve, reject) => { rejectAction = reject; });
  const store = makeRailStore();
  store.updatePresentationState({
    upsertBanner: {
      id: 'b1', severity: 'warning', text: 'Hotkey is down',
      actions: [{ label: 'Check again', pendingLabel: 'Checking…', onClick: () => pending }],
    },
  });
  const button = () => railRow('b1').querySelector('.ctm-presentation-rail-action');
  assert.equal(button().textContent, 'Check again');
  assert.equal(button().disabled, false);
  button().dispatch('click');
  assert.equal(button().disabled, true, 'the button is disabled while the promise is pending');
  assert.equal(button().textContent, 'Checking…');
  rejectAction(new Error('HTTP 503'));
  await flush();
  assert.equal(railRow('b1').querySelector('.ctm-presentation-rail-text').textContent, 'Failed: HTTP 503');
});

test('the pending state survives a recompute-driven DOM rebuild, and a resolved promise re-enables the button', async () => {
  installRail(makeStorage());
  let resolveAction;
  const pending = new Promise((resolve) => { resolveAction = resolve; });
  const store = makeRailStore();
  store.updatePresentationState({
    upsertBanner: { id: 'b1', severity: 'warning', text: 'Hotkey is down', actions: [{ label: 'Check again', onClick: () => pending }] },
  });
  railRow('b1').querySelector('.ctm-presentation-rail-action').dispatch('click');
  assert.equal(railRow('b1').querySelector('.ctm-presentation-rail-action').disabled, true);
  // An unrelated recompute rebuilds every node; the pending flag must survive the new DOM.
  store.updatePresentationState({ connection: 'live' });
  const rebuilt = railRow('b1').querySelector('.ctm-presentation-rail-action');
  assert.equal(rebuilt.disabled, true, 'pending survives the arbiter rebuilding the rail');
  assert.equal(rebuilt.textContent, 'Checking…', 'the default pendingLabel is "Checking…"');
  resolveAction('ok');
  await flush();
  const settled = railRow('b1').querySelector('.ctm-presentation-rail-action');
  assert.equal(settled.disabled, false, 'a settled promise re-enables the button');
  assert.equal(settled.textContent, 'Check again');
});

test('dismissible:false banners get no ×', () => {
  installRail(makeStorage());
  const store = makeRailStore();
  store.updatePresentationState({ upsertBanner: { id: 'blocking', severity: 'error', text: 'Restart protocol mismatch', dismissible: false } });
  assert.ok(railRow('blocking'), 'the banner still renders');
  assert.equal(railRows()[0].querySelectorAll('[data-notice-dismiss]').length, 0, 'no × on a non-dismissible banner');
});

test('the rail paints the same classes/role/position as the inline renderer it replaces', () => {
  installRail(makeStorage());
  const store = makeRailStore();
  store.updatePresentationState({ upsertBanner: { id: 'b1', severity: 'error', text: 'Boom' } });
  const rail = globalThis.document.getElementById('ctm-presentation-rail');
  assert.equal(rail.className, 'ctm-presentation-rail');
  assert.equal(rail.getAttribute('role'), 'status');
  assert.equal(globalThis.document.body.children[0], rail, 'the rail is inserted as the body first child');
  const row = railRow('b1');
  assert.equal(row.className, 'ctm-presentation-rail-line');
  assert.equal(row.getAttribute('data-severity'), 'error');
  assert.equal(row.querySelector('.ctm-presentation-rail-text').textContent, 'Boom');
});

// The banner rail is body's first in-flow child, so a wrapped rail pushes #topbar down — a
// fixed phone drawer/toast/banner anchored at the bare header then covers the rail's extra lines. The
// arbiter publishes the rail's measured height as `--ctm-rail-h` (0px when empty) so app.css can add it.
test('the arbiter publishes the measured rail height as --ctm-rail-h so fixed elements can offset below it', () => {
  const dom = installRail(makeStorage());
  const props = {};
  dom.document.documentElement = { style: { setProperty(name, value) { props[name] = value; } } };
  const container = NoticeRail.getContainer();
  let height = 0;
  container.getBoundingClientRect = () => ({ height });
  const hooks = { getRailContainer: () => container, renderRail: (rail, el) => NoticeRail.render(rail, el) };

  // An empty rail is 0px, so a fixed drawer sits at the bare header (no frame of over-offset).
  Presentation.applyPresentation({ rail: [], cover: null, modal: null }, hooks);
  assert.equal(props['--ctm-rail-h'], '0px', 'an empty rail publishes 0px');

  height = 58.4;
  Presentation.applyPresentation({ rail: [{ id: 'rail-height-line', severity: 'info', text: 'read me' }], cover: null, modal: null }, hooks);
  assert.equal(props['--ctm-rail-h'], '58px', 'a non-empty rail publishes its rounded measured height');
});

test('publishing the rail height tolerates a document with no documentElement (a bare harness) and never throws', () => {
  installRail(makeStorage()); // makeDom() carries no documentElement and no defaultView
  const hooks = { getRailContainer: () => ({ id: 'rail-el' }), renderRail: () => {} };
  assert.doesNotThrow(() => Presentation.applyPresentation({ rail: [{ id: 'bare-harness-line', severity: 'info', text: 'x' }], cover: null, modal: null }, hooks));
});

// ===================================================================================================
// The DESKTOP sites and their census pin. The store itself and the rail are covered above.
// ===================================================================================================

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readLogicalSource } = require('./helpers/source-slice');

const REPO_ROOT = path.resolve(__dirname, '..');
const MONOREPO_ROOT = path.resolve(REPO_ROOT, '..', '..');
// A split entry (tools/split-section.js, `@split-classic-entry`) keeps only its header + inline
// manifest on disk; the authored code lives in the parts the manifest names. Reassemble those so the
// marker pins below see the code, not the 2-line entry. Every other file is a plain read.
const sourceOf = (rel) => {
  const raw = fs.readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
  return raw.startsWith('// @split-classic-entry')
    ? readLogicalSource(path.resolve(REPO_ROOT, rel), { root: MONOREPO_ROOT })
    : raw;
};

const DesktopNoticeDismiss = require('../public/js/core/desktop-notice-dismiss');

// Enforcement — the census pin. For every listed desktop site {file, markers}: each marker must appear
// in the producer file, so removing the × (or its store call) from a LISTED site fails this test. A
// brand-new warning added without the store does not fail it (a known limitation of a census pin). The
// Memda repair row is the one "other persistence" site: the Memda repair banner already persists server-side
// (MD.dismissRepair → POST /api/memda/repair/dismiss), so its marker is that endpoint, not the store.
const CENSUS_PIN = [
  { site: 'hotkey rail', file: 'public/js/presentation-arbiter.js', markers: ['CtmNoticeDismiss', 'dismissKey'] },
  { site: 'desktop-owner-auth-required', file: 'public/index.html', markers: ["CtmDesktopNoticeDismiss.show('desktop-owner-auth-required'"] },
  { site: 'lifecycle pressure', file: 'public/index.html', markers: ['lifecyclePressureDismissKey', "'lifecycle-pressure-banner'"] },
  { site: 'tunnel rotated', file: 'public/index.html', markers: ["'tunnel-rotated-banner', _tunnelRotatedKey"] },
  { site: 'usage-limit chip', file: 'public/js/app/usage-limit-chip.js', markers: ["'usage-limit-chip'", 'closeButton', 'isDismissed'] },
  { site: 'identity mismatch', file: 'public/index.html', markers: ["'identity-mismatch-banner', key"] },
  { site: 'FDA Later', file: 'public/index.html', markers: ["'fda-capability-banner', fdaKey"] },
  { site: 'vendor asset banner', file: 'public/js/core/vendor-boot-check.js', markers: ['CtmNoticeDismiss', 'closeButton', 'isDismissed'] },
  { site: 'Memda repair', file: 'public/js/memda/init/01.js', markers: ['/api/memda/repair/dismiss'] },
  { site: 'prefs load error', file: 'public/index.html', markers: ["CtmDesktopNoticeDismiss.show('prefs-load-error'"] },
  { site: 'grant-card error', file: 'public/js/core/grant-card.js', markers: ["'grant-error:'", 'data-grant-error-dismiss'] },
  { site: 'session lifecycle banner', file: 'public/index.html', markers: ["'lifecycle:' + _resumeClientSessionId"] },
];

test('census pin: every listed desktop site routes its × through the shared store', () => {
  const cache = new Map();
  for (const row of CENSUS_PIN) {
    if (!cache.has(row.file)) cache.set(row.file, sourceOf(row.file));
    for (const marker of row.markers) {
      assert.ok(cache.get(row.file).includes(marker),
        `${row.site}: ${row.file} must still reference ${JSON.stringify(marker)}`);
    }
  }
  assert.equal(CENSUS_PIN.length, 12, '12 listed desktop sites');
});

test('public/index.html tags the store before the scripts that read it', () => {
  const html = sourceOf('public/index.html');
  const store = html.indexOf('js/core/notice-dismiss.js');
  assert.ok(store >= 0, 'the store is tagged');
  assert.ok(store < html.indexOf('js/core/desktop-notice-dismiss.js'), 'store loads before desktop-notice-dismiss');
  assert.ok(store < html.indexOf('js/core/vendor-boot-check.js'), 'store loads before vendor-boot-check, which runs at load');
});

// The PHONE surfaces and the legacy per-site controls whose dismissal previously did not survive a
// reload. Each consults the page's ONE store before showing and records into it on dismiss, keyed by its own condition, so
// a changed condition re-shows. The phone page loads the same store (public/m/index.html).
const PHONE_LEGACY_PIN = [
  { site: 'phone app-reload banner', file: 'public/m/app.js', markers: ["isDismissed?.('app-reload'", "'app-reload', key", 'mountNoticeDismiss'] },
  { site: 'phone host-dead banner', file: 'public/m/app.js', markers: ["isDismissed?.('host-dead'", "'host-dead', key", 'mountNoticeDismiss'] },
  { site: 'phone approval banner', file: 'public/m/app.js', markers: ["isDismissed?.('mp-approval-banner'", "id: 'mp-approval-banner'"] },
  { site: 'phone arrival banner', file: 'public/m/pool-failover.js', markers: ["isDismissed('pool-from'", 'noticeDismissHtml'] },
  { site: 'phone screen strip', file: 'public/m/prompt-card-triggers.js', markers: ['isDismissed?.(id, key)', 'mountNoticeDismiss'] },
  { site: 'phone notice grid with ×', file: 'public/m/session-chrome.css', markers: ['phone-notice:has(> .ctm-notice-dismiss):not(.phone-notice--stacked)'] },
  { site: 'session escalation banner', file: 'public/js/app/approvals-ui/parts/01.js', markers: ["isDismissed?.('session-escalation-banner', dedupKey)", "dismiss?.('session-escalation-banner'"] },
  { site: 'compact suggestion banner', file: 'public/js/memda-session.js', markers: ["isDismissed?.('compact-suggestion-banner', String(id))", "dismiss?.('compact-suggestion-banner', String(id))"] },
  { site: 'provider-issue banner', file: 'public/js/memda/parts/01-functions.js', markers: ["isDismissed('provider-issue-banner', _pv)"] },
  { site: 'provider-issue dismissal record', file: 'public/js/memda/init/01.js', markers: ["dismiss('provider-issue-banner'"] },
];

test('every phone/legacy warning routes its dismissal through the shared store', () => {
  const cache = new Map();
  for (const row of PHONE_LEGACY_PIN) {
    if (!cache.has(row.file)) cache.set(row.file, sourceOf(row.file));
    for (const marker of row.markers) {
      assert.ok(cache.get(row.file).includes(marker),
        `${row.site}: ${row.file} must still reference ${JSON.stringify(marker)}`);
    }
  }
  const mobileIndex = sourceOf('public/m/index.html');
  assert.ok(mobileIndex.indexOf('js/core/notice-dismiss.js') >= 0, 'the phone page loads the shared store');
  assert.ok(mobileIndex.indexOf('js/core/notice-dismiss.js') < mobileIndex.indexOf('/m/app.js'), 'the store loads before app.js');
});

test('desktop-notice-dismiss: show() mounts one ×, a dismissal hides the host, a changed key re-shows', () => {
  installRail(makeStorage());
  const host = globalThis.document.createElement('div');
  host.id = 'desk-warn';
  globalThis.document.body.appendChild(host);
  host.textContent = 'Warning text';

  assert.equal(DesktopNoticeDismiss.show('desk-warn', { host }), true, 'a fresh banner is visible');
  assert.equal(host.querySelectorAll('[data-notice-dismiss]').length, 1, 'exactly one ×');
  assert.equal(host.querySelector('[data-notice-dismiss]').getAttribute('aria-label'), 'Dismiss: Warning text');

  host.querySelector('[data-notice-dismiss]').dispatch('click');
  assert.equal(NoticeDismiss.isDismissed('desk-warn', 'Warning text'), true, 'the × writes the shared store');
  assert.equal(host.style.display, 'none', 'the host is hidden on dismiss');
  assert.equal(DesktopNoticeDismiss.show('desk-warn', { host }), false, 'dismissed for the current text');

  // Different content → visible again, with a fresh × (the stale one is not stacked).
  host.textContent = 'A different warning';
  assert.equal(DesktopNoticeDismiss.show('desk-warn', { host }), true);
  assert.equal(host.querySelectorAll('[data-notice-dismiss]').length, 1);
  assert.equal(host.querySelector('[data-notice-dismiss]').getAttribute('aria-label'), 'Dismiss: A different warning');
});

test('desktop-notice-dismiss: clear(id) makes the identical next occurrence show', () => {
  installRail(makeStorage());
  const host = globalThis.document.createElement('div');
  DesktopNoticeDismiss.show('desk-x', { host, key: 'Same' });
  NoticeDismiss.dismiss('desk-x', 'Same');
  assert.equal(DesktopNoticeDismiss.show('desk-x', { host, key: 'Same' }), false);
  DesktopNoticeDismiss.clear('desk-x');
  assert.equal(DesktopNoticeDismiss.show('desk-x', { host, key: 'Same' }), true);
});

test('desktop-notice-dismiss: no store loaded → the banner is never swallowed (always visible, no ×)', () => {
  const dom = makeDom();
  const prevDoc = globalThis.document;
  const prevStore = globalThis.CtmNoticeDismiss;
  globalThis.document = dom.document;
  delete globalThis.CtmNoticeDismiss;
  try {
    const host = globalThis.document.createElement('div');
    assert.equal(DesktopNoticeDismiss.show('wh', { host }), true, 'always show with no store');
    assert.equal(host.querySelectorAll('[data-notice-dismiss]').length, 0, 'no store → no ×');
  } finally {
    globalThis.document = prevDoc;
    globalThis.CtmNoticeDismiss = prevStore;
  }
});

test('desktop-notice-dismiss: resolveHost falls back to getElementById(id) when no host is passed', () => {
  installRail(makeStorage());
  const host = globalThis.document.createElement('div');
  host.id = 'by-id-banner';
  globalThis.document.body.appendChild(host);
  assert.equal(DesktopNoticeDismiss.show('by-id-banner'), true, 'host resolved by id');
  assert.equal(host.querySelectorAll('[data-notice-dismiss]').length, 1);
});

test('the vendor banner mounts a × via the store; a dismissed missing-set stays hidden across a reload', () => {
  installRail(makeStorage());
  const src = sourceOf('public/js/core/vendor-boot-check.js');
  const run = () => vm.runInNewContext(src, { document: globalThis.document, CtmNoticeDismiss: NoticeDismiss }, { filename: 'vendor-boot-check.js' });
  run();
  const banner = globalThis.document.getElementById('ctm-vendor-asset-banner');
  assert.ok(banner, 'the banner is painted when libs are missing');
  const closes = banner.querySelectorAll('[data-notice-dismiss]');
  assert.equal(closes.length, 1, 'exactly one ×');
  assert.equal(closes[0].getAttribute('data-notice-dismiss'), 'ctm-vendor-asset-banner');

  closes[0].dispatch('click');
  const key = 'xterm,addon-fit,addon-search,marked,dompurify,highlight.js,html2canvas';
  assert.equal(NoticeDismiss.isDismissed('ctm-vendor-asset-banner', key), true, 'the × keyed the missing-lib list');
  assert.equal(banner.style.display, 'none');

  // A "reload": a fresh DOM over the SAME storage, same missing set → nothing painted.
  globalThis.document = makeDom().document;
  run();
  assert.equal(globalThis.document.getElementById('ctm-vendor-asset-banner'), null, 'the same missing set stays hidden');
});

test('the usage-limit chip mounts a × via the store; a dismissed signature hides it, a changed one re-shows', () => {
  installRail(makeStorage());
  const host = globalThis.document.createElement('div');
  const nodes = {
    'usage-limit-chip': host,
    'usage-limit-chip-msg': globalThis.document.createElement('span'),
    'usage-limit-chip-resume': globalThis.document.createElement('button'),
  };
  const context = {
    window: { CtmNoticeDismiss: NoticeDismiss }, state: { token: 't' }, console,
    document: { getElementById: (id) => nodes[id] || null },
  };
  const src = sourceOf('public/js/app/usage-limit-chip.js');
  vm.runInNewContext(`${src}\nthis.CTMUsageLimit = window.CTMUsageLimit;`, context, { filename: 'usage-limit-chip.js' });
  const chip = context.CTMUsageLimit;
  chip.state.episodes = [chip.normalizeEpisode({ key: 'k1', providerLabel: 'Claude Code', limitKind: 'weekly', sessions: [] }, '', 'this box')];
  chip.state.signature = 'sig-1';
  chip.render();
  assert.equal(host.style.display, 'flex');
  const close = host.querySelector('[data-notice-dismiss]');
  assert.ok(close, 'the × is mounted');
  assert.equal(close.getAttribute('data-notice-dismiss'), 'usage-limit-chip');

  close.dispatch('click');
  assert.equal(NoticeDismiss.isDismissed('usage-limit-chip', 'sig-1'), true, 'keyed on the episode signature');
  assert.equal(host.style.display, 'none');

  chip.render();
  assert.equal(host.style.display, 'none', 'the same signature stays hidden');
  chip.state.signature = 'sig-2';
  chip.render();
  assert.equal(host.style.display, 'flex', 'a changed signature re-shows the chip');
});

test('the desktop grant-card failure line carries the Dismiss control and paintError persists via the store', () => {
  // `_errorBannerHtml` is module-private; assert its two shapes from source (it is the desktop
  // grant-card site, and the hunk is deliberately small).
  const src = sourceOf('public/js/core/grant-card.js');
  const start = src.indexOf('function _errorBannerHtml');
  assert.ok(start >= 0, 'the error-banner renderer is present');
  const fn = src.slice(start, src.indexOf('\n}\n', start));
  const noOpts = fn.slice(fn.indexOf('if (!o) return'), fn.indexOf('const tone'));
  assert.match(noOpts, /data-grant-error-dismiss/, 'the desktop (no-opts) branch emits a Dismiss control');
  assert.match(noOpts, /class="grant-card-error"/, 'the desktop class is unchanged');
  assert.match(src, /store\.isDismissed\(errorId, text\)/, 'paintError reads the shared store');
  assert.match(src, /s\.dismiss\(errorDismissId, errorDismissKey\)/, 'the Dismiss click writes the shared store');
  assert.match(src, /'grant-error:' \+ _text\(sessionId\)/, "the id is grant-error:<sessionId>");
});


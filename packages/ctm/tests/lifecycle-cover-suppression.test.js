'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// Steps 2+4: the priority is
// connection > session lifecycle -- a live global cover (#reconnect-overlay: connecting / stuck /
// restart) must suppress every session's OWN lifecycle cover ('.snapshot-loading-overlay' /
// '.session-lifecycle-overlay'). Step 2 enforced this with a css class toggled by a separate
// sync function; step 4 routes the whole lifecycle family through the per-session store, so the
// ONE per-session renderer (_applySessionLifecycleCover, registered as the store's renderSession
// hook) enforces priority itself: it mounts/removes the element from the session's lifecycle
// state and yields it (display:none, element kept) whenever the session's decision is not its
// own lifecycle cover. Level-triggered over ALL sessions, never just the active one.
//
// Same extraction idiom as tests/reconnect-overlay-stuck.test.js: vm-slice the real source
// (public/js/presentation-arbiter.js's real `CtmPresentation` export, not a stub) via
// `new Function`, injecting only what the slice reaches for.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const CtmPresentation = require('../public/js/presentation-arbiter.js');
const CtmLifecycleCoverRender = require('../public/js/lifecycle-cover-render.js');
const { extractFunctionSource } = require('./helpers/source-slice');

function loadModule() {
  const root = path.join(__dirname, '..');
  const rawIndex = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const lifecycleStart = rawIndex.indexOf('const LIFECYCLE_COVER_CLASS =');
  const lifecycleEnd = rawIndex.indexOf('function _applySessionLifecycleCover', lifecycleStart);
  const storeStart = rawIndex.indexOf('const _presentationStore =');
  const storeEnd = rawIndex.indexOf('const _presentationRendererInstall', storeStart);
  assert.ok(lifecycleStart >= 0 && lifecycleEnd > lifecycleStart && storeStart >= 0 && storeEnd > storeStart,
    'presentation-store declarations must remain discoverable');
  const src = [
    'let _lastConnectionRenderDetail = null;',
    extractFunctionSource(rawIndex, '_applyConnectionCover', { kind: 'function' }).text,
    rawIndex.slice(lifecycleStart, lifecycleEnd),
    extractFunctionSource(rawIndex, '_applySessionLifecycleCover', { kind: 'function' }).text,
    extractFunctionSource(rawIndex, '_lifecycleBannerFamily', { kind: 'function' }).text,
    extractFunctionSource(rawIndex, '_setSessionLifecycleBanner', { kind: 'function' }).text,
    extractFunctionSource(html, '_paintSessionLifecycleCard', { kind: 'function' }).text,
    // The cover's pointerdown routes through the reader focus guard (no reader here -> false).
    extractFunctionSource(html, '_historyReaderClaimsFocus', { kind: 'function' }).text,
    // The release path and the result handler it is wired into. Sliced from
    // the same composed client source, so this asserts the real index.html wiring, not a copy.
    extractFunctionSource(html, '_releaseLifecycleWakeRequest', { kind: 'function' }).text,
    extractFunctionSource(html, '_applySessionLifecycleState', { kind: 'function' }).text,
    extractFunctionSource(html, '_resumeClientSessionId', { kind: 'function' }).text,
    extractFunctionSource(html, '_projectSessionLifecycle', { kind: 'function' }).text,
    extractFunctionSource(html, '_projectSessionParked', { kind: 'function' }).text,
    extractFunctionSource(html, 'onSessionLifecycleResult', { kind: 'function' }).text,
    rawIndex.slice(storeStart, storeEnd),
  ].join('\n');
  assert.match(src, /renderSession: _applySessionLifecycleCover/, 'the renderer must be registered as the store\'s renderSession hook');

  const factory = new Function(
    'state', 'window', 'document', 'CtmPresentation', 'CtmLifecycleCoverRender', '_terminalLifecycleOverlaySuppressed', 'send', '_resumeBlockedRailText', 'setSessionView', 'toast',
    `${src}
    return {
      store: _presentationStore,
      render: _applySessionLifecycleCover,
      banner: _setSessionLifecycleBanner,
      paintCard: _paintSessionLifecycleCard,
      release: _releaseLifecycleWakeRequest,
      onResult: onSessionLifecycleResult,
    };`,
  );

  return (deps) => factory(
    deps.state,
    { CtmPresentationProjectionRegistry: { install: () => ({ missing: [] }) } },
    deps.document,
    CtmPresentation,
    CtmLifecycleCoverRender,
    deps.suppressed || (() => false),
    deps.send || (() => {}),
    deps.railText || (() => 'Card title'),
    deps.setSessionView || (() => {}),
    deps.toast || (() => {}),
  );
}

// Minimal element fake: exactly the surface the renderer touches (direct-child querySelector,
// attributes, dataset, style.display, replaceChildren, remove, listeners).
function makeEl(tag) {
  const el = {
    tagName: tag, className: '', textContent: '', children: [], parentNode: null,
    style: {}, dataset: {}, attrs: {}, listeners: {},
    setAttribute(k, v) { el.attrs[k] = String(v); },
    addEventListener(type, fn) { el.listeners[type] = fn; },
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    append(...cs) { cs.forEach((c) => el.appendChild(c)); },
    replaceChildren() { el.children.forEach((c) => { c.parentNode = null; }); el.children = []; },
    remove() {
      if (!el.parentNode) return;
      el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
      el.parentNode = null;
    },
    querySelector(sel) {
      const cls = sel.replace(/^:scope > /, '').replace(/^\./, '');
      return el.children.find((c) => String(c.className || '').split(/\s+/).includes(cls)) || null;
    },
  };
  return el;
}

function makeSession(id) {
  return { _id: id, id, container: makeEl('div'), term: { focus() { this.focused = true; } } };
}

function makeDom() {
  const overlay = makeEl('div');
  overlay.classList = { toggle() {} };
  const msg = { textContent: '' };
  return {
    createElement: makeEl,
    getElementById: (id) => (id === 'reconnect-overlay' ? overlay : id === 'reconnect-msg' ? msg : null),
  };
}

function loading(s) { return s.container.querySelector(':scope > .snapshot-loading-overlay'); }
function park(s) { return s.container.querySelector(':scope > .session-lifecycle-overlay'); }

function harness(ids, deps) {
  const sessions = new Map(ids.map((id) => [id, makeSession(id)]));
  const state = { activeTab: ids[0] || '', sessions };
  const mod = loadModule()({ state, document: makeDom(), ...(deps || {}) });
  return { state, sessions, ...mod, s: (id) => sessions.get(id) };
}

test('lifecycle loading mounts the session\'s loading cover from state; active removes it', () => {
  const h = harness(['s1']);
  h.store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  const el = loading(h.s('s1'));
  assert.ok(el, 'loading must mount .snapshot-loading-overlay under the session container');
  assert.equal(el.attrs.role, 'status');
  assert.equal(el.attrs['aria-busy'], 'true');
  assert.equal(el.children[0].className, 'snapshot-loading-text');
  assert.equal(el.children[0].textContent, 'Restoring session…');
  assert.equal(el.style.display, '');
  h.store.updateSessionPresentation('s1', { lifecycle: 'active' });
  assert.equal(loading(h.s('s1')), null, 'active must remove the loading cover');
});

test('a resuming loading cover carries the "Resuming session…" copy; resume-blocked reuses the same shell without aria-busy', () => {
  const h = harness(['s1']);
  h.store.updateSessionPresentation('s1', { lifecycle: 'loading', detail: { resuming: true } });
  assert.equal(loading(h.s('s1')).children[0].textContent, 'Resuming session…');
  const shell = loading(h.s('s1'));
  h.store.updateSessionPresentation('s1', { lifecycle: 'resume-blocked' });
  assert.equal(loading(h.s('s1')), shell, 'loading -> resume-blocked keeps the element (the card painter owns its content)');
  h.store.updateSessionPresentation('s1', { lifecycle: 'active' });
  h.store.updateSessionPresentation('s1', { lifecycle: 'resume-blocked' });
  assert.equal(loading(h.s('s1')).attrs['aria-busy'], undefined, 'a fresh resume-blocked shell is not busy');
});

test('a connection cover yields the active session\'s loading cover (element kept, display:none); live restores it', () => {
  const h = harness(['s1']);
  h.store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  const el = loading(h.s('s1'));
  h.store.updatePresentationState({ connection: 'connecting' });
  assert.equal(loading(h.s('s1')), el, 'yielding must not destroy the element (content/timers/readers survive)');
  assert.equal(el.style.display, 'none', 'a connecting cover must hide the session\'s own lifecycle cover');
  h.store.updatePresentationState({ connection: 'live' });
  assert.equal(el.style.display, '', 'the moment connection clears, the lifecycle cover must show again');
});

test('stuck and restart yield too (same priority tier as connecting)', () => {
  const h = harness(['s1']);
  h.store.updateSessionPresentation('s1', { lifecycle: 'parked' });
  h.store.updatePresentationState({ connection: 'stuck' });
  assert.equal(park(h.s('s1')).style.display, 'none');
  h.store.updatePresentationState({ connection: 'restart' });
  assert.equal(park(h.s('s1')).style.display, 'none');
  h.store.updatePresentationState({ connection: 'live' });
  assert.equal(park(h.s('s1')).style.display, '');
});

test('level-triggered over ALL sessions: a session yielded while active, then backgrounded, un-yields when the cover clears', () => {
  // Regression: an active-tab-only sync leaked the suppression -- session A suppressed during an
  // outage, user switches to B, cover clears while B is active, A keeps display:none forever.
  const h = harness(['a', 'b']);
  h.store.updateSessionPresentation('a', { lifecycle: 'loading' });
  h.store.updateSessionPresentation('b', { lifecycle: 'loading' });
  h.store.setActiveSession('a');
  h.store.updatePresentationState({ connection: 'connecting' });
  assert.equal(loading(h.s('a')).style.display, 'none');
  assert.equal(loading(h.s('b')).style.display, 'none', 'the cover is global, so every session\'s lifecycle cover yields to it');

  h.state.activeTab = 'b';
  h.store.setActiveSession('b'); // user backgrounds A mid-outage
  h.store.updatePresentationState({ connection: 'live' });
  assert.equal(loading(h.s('a')).style.display, '', 'the backgrounded session must un-yield too -- no per-session memory may leak');
  assert.equal(loading(h.s('b')).style.display, '');
});

test('parked paints the card (title/detail/resume/hint); parking has no resume button; waking is a bare scrim', () => {
  const sent = [];
  const h = harness(['s1'], { send: (m) => sent.push(m) });
  h.store.updateSessionPresentation('s1', { lifecycle: 'parked', detail: { title: 'Session parked', detail: 'Paused after 30 minutes of inactivity.', blocked: false } });
  const el = park(h.s('s1'));
  assert.ok(el, 'parked must mount .session-lifecycle-overlay');
  assert.equal(el.dataset.lifecycleState, 'parked');
  assert.equal(el.dataset.blocked, 'false');
  assert.equal(el.attrs.role, 'region');
  const card = el.children[0];
  assert.equal(card.className, 'session-lifecycle-overlay-card');
  assert.deepEqual(card.children.map((c) => c.className), [
    'session-lifecycle-overlay-icon', 'session-lifecycle-overlay-title', 'session-lifecycle-overlay-detail',
    'session-lifecycle-resume', 'session-lifecycle-overlay-hint',
  ]);
  assert.equal(card.children[1].textContent, 'Session parked');
  assert.equal(card.children[2].textContent, 'Paused after 30 minutes of inactivity.');
  const resume = card.children[3];
  assert.equal(resume.textContent, 'Resume session');
  assert.equal(resume.disabled, false);
  resume.listeners.click();
  assert.equal(resume.textContent, 'Resume requested...');
  assert.equal(resume.disabled, true);
  assert.deepEqual(sent, [{ type: 'wake', id: 's1', clientKind: 'desktop' }]);
  assert.ok(h.s('s1')._lifecycleWakeRequestedAt > 0);

  h.store.updateSessionPresentation('s1', { lifecycle: 'parked', detail: { blocked: true } });
  assert.equal(el.dataset.blocked, 'true');
  assert.equal(el.children[0].children[3].textContent, 'Resume requested...', 'a repaint keeps the requested state (derived from the session, not the DOM)');

  h.store.updateSessionPresentation('s1', { lifecycle: 'parking', detail: { title: 'Parking session...' } });
  assert.equal(el.dataset.lifecycleState, 'parking');
  assert.equal(el.children[0].children[0].textContent, '...');
  assert.equal(el.children[0].children.length, 3, 'parking has no resume button/hint');

  h.store.updateSessionPresentation('s1', { lifecycle: 'waking' });
  assert.equal(el.dataset.lifecycleState, 'waking');
  assert.equal(el.attrs.role, 'status');
  assert.equal(el.children.length, 0, 'waking is a bare scrim: the cached terminal stays readable beneath');
});

test('one lifecycle per session: switching family removes the other element (never two session covers)', () => {
  const h = harness(['s1']);
  h.store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  h.store.updateSessionPresentation('s1', { lifecycle: 'parked' });
  assert.equal(loading(h.s('s1')), null);
  assert.ok(park(h.s('s1')));
  h.store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  assert.ok(loading(h.s('s1')));
  assert.equal(park(h.s('s1')), null);
  assert.equal(h.s('s1').container.children.length, 1);
});

test('surface rule: with the Conversation/Web surface active NO lifecycle cover of either family exists; resume-blocked is the rail line; returning re-mounts the cover', () => {
  const classOf = { loading: 'snapshot-loading-overlay', 'resume-blocked': 'snapshot-loading-overlay', degraded: 'snapshot-loading-overlay', parking: 'session-lifecycle-overlay', parked: 'session-lifecycle-overlay', waking: 'session-lifecycle-overlay' };
  for (const lifecycle of ['loading', 'resume-blocked', 'degraded', 'parking', 'parked', 'waking']) {
    let view = 'conversation';
    const calls = [];
    const h = harness(['s1'], { suppressed: () => view !== 'terminal', railText: () => 'Card title', setSessionView: (...a) => calls.push(a) });
    h.store.updateSessionPresentation('s1', { lifecycle });
    const c = h.s('s1').container;
    assert.equal(loading(h.s('s1')), null, `${lifecycle}: no loading-family cover off the terminal`);
    assert.equal(park(h.s('s1')), null, `${lifecycle}: no park-family cover off the terminal`);
    const rail = c.querySelector(':scope > .session-lifecycle-banner');
    if (lifecycle === 'resume-blocked') {
      assert.ok(rail, 'the rail line stands in for the card');
      assert.equal(rail.dataset.lifecycleState, 'resume-blocked');
      assert.equal(rail.textContent, 'Card title');
      assert.equal(rail.children.length, 1);
      assert.equal(rail.children[0].textContent, 'Resume options');
      rail.children[0].onclick();
      assert.deepEqual(calls, [['s1', 'terminal', { remember: false }]]);
    } else {
      assert.equal(rail, null, `${lifecycle}: no rail line`);
    }
    view = 'terminal';
    h.store.updateSessionPresentation('s1', {});
    const cls = classOf[lifecycle];
    assert.ok(c.querySelector(':scope > .' + cls), `${lifecycle}: returning to the terminal re-mounts the cover`);
    assert.equal(c.querySelector(':scope > .session-lifecycle-banner'), null, `${lifecycle}: the rail line is removed`);
    view = 'web';
    h.store.updateSessionPresentation('s1', {});
    assert.equal(c.querySelector(':scope > .' + cls), null, `${lifecycle}: web surface withholds it again`);
  }
});

test('the rail-line banner is removed only by its own family or by *', () => {
  const h = harness(['s1'], { suppressed: () => true });
  h.store.updateSessionPresentation('s1', { lifecycle: 'resume-blocked' });
  const c = h.s('s1').container;
  const rail = () => c.querySelector(':scope > .session-lifecycle-banner');
  assert.ok(rail());
  for (const family of ['deferred', 'parked', 'live', 'parking', 'waking']) {
    h.banner(h.s('s1'), '', family);
    assert.ok(rail(), `a '${family}' empty call must leave the resume-blocked rail line`);
  }
  h.banner(h.s('s1'), '', 'resume-blocked');
  assert.equal(rail(), null, 'its own family removes it');
  h.store.updateSessionPresentation('s1', {});
  assert.ok(rail());
  h.banner(h.s('s1'), '', '*');
  assert.equal(rail(), null, "'*' removes any banner");
});

test('a global cover flap does not churn a parked card (repaint only on state/detail change)', () => {
  const h = harness(['s1']);
  const detail = { title: 'Session parked' };
  h.store.updateSessionPresentation('s1', { lifecycle: 'parked', detail });
  const card = park(h.s('s1')).children[0];
  h.store.updatePresentationState({ connection: 'connecting' });
  h.store.updatePresentationState({ connection: 'live' });
  assert.equal(park(h.s('s1')).children[0], card, 'same card element across a flap');
  h.store.updateSessionPresentation('s1', { lifecycle: 'parked', detail: { title: 'Session parked' } });
  assert.notEqual(park(h.s('s1')).children[0], card, 'a new detail object repaints');
});

test('clicking the card backdrop focuses the terminal', () => {
  const h = harness(['s1']);
  h.store.updateSessionPresentation('s1', { lifecycle: 'parked' });
  const el = park(h.s('s1'));
  el.listeners.pointerdown({ target: el });
  assert.equal(h.s('s1').term.focused, true);
});

// The desktop "Resume session" button. Before: the click handler latched + disabled the button
// BEFORE calling send(), ignoring send()'s false on a closed socket, and the card memo only
// compared lifecycle+detail, so neither a dead-socket click nor a server ok:false could ever put
// the button back. Three rules, one test each.
function parkedCard(h) {
  h.store.updateSessionPresentation('s1', { lifecycle: 'parked' });
  const overlay = park(h.s('s1'));
  const card = overlay.children[0];
  return { overlay, card, resume: card.children[3], hint: card.children[4] };
}

test('a click whose send never left the browser does not latch the card', () => {
  const sent = [];
  const h = harness(['s1'], { send: (m) => { sent.push(m); return false; } });
  const { overlay, resume, hint } = parkedCard(h);
  resume.listeners.click();
  assert.deepEqual(sent, [{ type: 'wake', id: 's1', clientKind: 'desktop' }],
    'send() must still be attempted first (its return value is the fact)');
  assert.equal(Number(h.s('s1')._lifecycleWakeRequestedAt || 0), 0, 'a send that returned false must not latch');
  assert.equal(resume.disabled, false, 'the button stays clickable');
  assert.equal(resume.textContent, 'Resume session', 'the label never claims a request that did not leave');
  assert.equal(hint.textContent, 'Not connected — reconnecting…');
  assert.equal(overlay.dataset.wakeRequested, 'false', 'the painted memo agrees with the session');
});

test('a failed wake result releases the latch and re-enables the re-projected card', () => {
  const toasts = [];
  const h = harness(['s1'], { send: () => true, toast: (message, opts) => toasts.push([message, opts]) });
  const { overlay, resume } = parkedCard(h);
  resume.listeners.click();
  assert.ok(Number(h.s('s1')._lifecycleWakeRequestedAt) > 0, 'a send that returned true latches');
  assert.equal(resume.disabled, true);
  assert.equal(resume.textContent, 'Resume requested...');
  h.onResult({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed' });
  assert.equal(Number(h.s('s1')._lifecycleWakeRequestedAt || 0), 0, 'the server verdict releases the latch');
  assert.equal(park(h.s('s1')), overlay, 'the parked card is re-projected, not torn down');
  const repainted = park(h.s('s1')).children[0].children[3];
  assert.notEqual(repainted, resume, 'the re-projection replaces the latched button');
  assert.equal(repainted.disabled, false, 'the re-painted button is clickable again');
  assert.equal(repainted.textContent, 'Resume session');
  assert.equal(overlay.dataset.wakeRequested, 'false');
  assert.equal(toasts.length, 1, 'the failure toast is kept');
  assert.match(String(toasts[0][0]), /Session lifecycle action failed/);
  // A different action's failure must not touch the latch, and neither must an ok:true result.
  h.s('s1')._lifecycleWakeRequestedAt = Date.now();
  h.onResult({ type: 'session-lifecycle-result', action: 'pin', id: 's1', ok: false, code: 'session_not_found' });
  h.onResult({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: true, status: 'started' });
  assert.ok(Number(h.s('s1')._lifecycleWakeRequestedAt) > 0, 'only a failed wake releases the latch');
  assert.doesNotThrow(() => h.release(undefined), 'the release guard tolerates a missing session');
});

test('the card memo includes the wake latch (a latch change repaints, nothing else does)', () => {
  const h = harness(['s1'], { send: () => true });
  const { overlay, card, resume } = parkedCard(h);
  const entry = { lifecycle: 'parked', detail: overlay._lifecycleDetail };
  h.paintCard(overlay, h.s('s1'), entry);
  assert.equal(overlay.children[0], card, 'same lifecycle/detail/latch -> early return, no DOM replacement');
  h.s('s1')._lifecycleWakeRequestedAt = Date.now();
  h.paintCard(overlay, h.s('s1'), entry);
  assert.notEqual(overlay.children[0], card, 'a changed latch must repaint even when lifecycle/detail are identical');
  assert.equal(overlay.children[0].children[3].textContent, 'Resume requested...');
  assert.equal(overlay.children[0].children[3].disabled, true);
  assert.notEqual(resume, overlay.children[0].children[3], 'the button is a fresh element');
  const repainted = overlay.children[0];
  h.paintCard(overlay, h.s('s1'), entry);
  assert.equal(overlay.children[0], repainted, 'a third call with nothing changed returns early');
});

test('defensive: an unknown session, a session without a container, or no sessions map never throws', () => {
  const h = harness(['s1']);
  h.s('s1').container = null;
  assert.doesNotThrow(() => h.store.updateSessionPresentation('s1', { lifecycle: 'loading' }));
  assert.doesNotThrow(() => h.store.updateSessionPresentation('ghost', { lifecycle: 'loading' }));
  assert.doesNotThrow(() => h.store.updatePresentationState({ connection: 'stuck' }));
  h.state.sessions = null;
  assert.doesNotThrow(() => h.store.updatePresentationState({ connection: 'live' }));
  assert.doesNotThrow(() => h.store.removeSession('s1'));
});

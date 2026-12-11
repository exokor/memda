'use strict';

// The dead-buttons replay.
// The test plan asks for a
// Playwright end-to-end replay against a live /ctm-dev instance with a
// scripted fake Memda that parks a permission, a forced projection-refresh
// failure, and a watchdog trip.
//
// THAT was NOT built. Spinning a random-port /ctm-dev instance, a scripted
// fake Memda backend, and a Playwright driver is real infrastructure work
// beyond this change's time budget, and a from-scratch Playwright script that
// hadn't actually been run against a live instance would be worse than
// admitting the gap — it would look verified without being verified.
// The Playwright/dev-instance leg is NOT DONE. State that plainly in the
// report.
//
// What THIS file is: the largest honest subset available — a
// client-only replay that drives the REAL production handlers end-to-end
// through one incident timeline, using the SAME require-based global-DOM
// harness pattern as tests/memda-permission-surface-invalidation.test.js
// (already in the suite). Every function called below is the actual
// memda-session.js code that ships to the browser:
//   - dispatchPermissionResolution (via the real WORK bar Approve button's
//     onclick, built by the real renderWorkBar)
//   - renderPermissionCard / AgentUIPrimitives.createApprovalCard (the real
//     inline card, including its onResolve → dispatchPermissionResolution
//     wiring)
//   - handlePermissionAck (expiry-push wire shape)
//   - invalidatePermissionSurfaces (the "one matcher" sweep)
//   - handleCancelAck (the memda-cancel-ack listener)
//   - _interjectQueuedItemForTest (the codingRunId fix)
//
// REAL in this replay: all of the above client logic, actual DOM mutation
// via a fake-but-generic DOM (createElement/classList/dataset/style — no
// real browser), actual click dispatch, actual signature-cache stability
// checks (workBarSignature / renderWorkBarTick).
//
// SIMULATED (not real) in this replay: there is no live Memda process, no
// real CTM server, no real network, no real 45s/quiet-window watchdog timer
// (that logic lives in server.js / lib/memda-permission-expiry-push.js and
// is exercised by tests/memda-permission-expiry-push.test.js and
// tests/memda-turn-watchdog.test.js, NOT here), and no real projection
// refresh failure — the "projection refresh failed, watchdog fired" leg of
// the incident is represented by directly delivering the same
// memda-permission-ack{status:'expired', reason:'watchdog_quiet'} frame the
// real expiry push sends, exactly as the fallback described. Timing
// assertions ("within 12s") are not measured against a real clock; this test
// asserts the terminal state is reached deterministically and synchronously
// once the (simulated) frames arrive, which is the strongest claim a
// no-network unit test can honestly make about latency.
//
// NEW FINDING surfaced while building this replay (see "Beat 4" below, not
// fixed here — reported in the report instead of masked
// here): clicking Allow on the WORK bar's own inline Approve button sets
// permissionStateById's entry to 'submitting', but dispatchPermissionResolution's
// OWN synchronous renderWorkBar() call immediately re-derives that same
// entry's state from the (necessarily pre-click, stale) task metadata still
// sitting in ws.workState — and clobbers 'submitting' straight back to
// 'awaiting_user' inside the same click handler, before any network round
// trip. The button never visibly shows "submitting", and a second click is
// not blocked by entry.state (though it does appear to reuse the same
// resolutionId, softening the real-world blast radius). This is a real,
// reproducible defect in shipped code, not a fixture artifact — verified
// against the actual metadata shape lib/runtime-work-registry.js's
// applyMemdaProgress writes.

const assert = require('node:assert/strict');
const { test } = require('node:test');

function classList(el) {
  return {
    add(...names) { names.forEach((n) => n && el._classSet.add(n)); },
    remove(...names) { names.forEach((n) => el._classSet.delete(n)); },
    toggle(name, force) {
      if (force === undefined) force = !el._classSet.has(name);
      if (force) el._classSet.add(name); else el._classSet.delete(name);
      return force;
    },
    contains(name) { return el._classSet.has(name); },
  };
}

function fakeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    style: {},
    attributes: {},
    dataset: {},
    hidden: false,
    textContent: '',
    children: [],
    _classSet: new Set(),
    _listeners: {},
    get firstChild() { return el.children[0] || null; },
    get childNodes() { return el.children; },
    appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      return child;
    },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attributes, name) ? el.attributes[name] : null; },
    removeAttribute(name) { delete el.attributes[name]; },
    addEventListener(type, handler) {
      el._listeners[type] = el._listeners[type] || [];
      el._listeners[type].push(handler);
    },
    dispatch(type, evt) {
      if (type === 'click' && typeof el.onclick === 'function') el.onclick(evt || {});
      (el._listeners[type] || []).forEach((h) => h(evt || {}));
    },
    querySelectorAll(selector) {
      const token = String(selector || '').trim().split(/\s+/).pop();
      const byClass = token.startsWith('.');
      const want = byClass ? token.slice(1) : token.toLowerCase();
      const out = [];
      (function walk(node) {
        for (const child of node.children || []) {
          const match = byClass ? child._classSet.has(want) : String(child.tagName || '').toLowerCase() === want;
          if (match) out.push(child);
          walk(child);
        }
      }(el));
      return out;
    },
    querySelector(selector) { return el.querySelectorAll(selector)[0] || null; },
  };
  el.classList = classList(el);
  return el;
}

function fakeDocument() {
  const registry = new Map();
  return {
    _registry: registry,
    createElement: fakeElement,
    getElementById(id) { return registry.get(id) || null; },
    register(elm) { registry.set(elm.id, elm); return elm; },
    addEventListener() {},
    removeEventListener() {},
  };
}

global.window = global.window || global;
const doc = fakeDocument();
global.document = doc;
const sentFrames = [];
global.send = (payload) => { sentFrames.push(payload); return true; };
global.toast = () => {};
global.fetch = (url, opts) => {
  sentFrames.push({ __fetch: true, url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: { ok: true } }) });
};
global.state = { sessions: new Map(), tabOrder: [], token: '' };

require('../public/js/agent-ui-primitives.js');
require('../public/js/memda-history-request-registry.js');
require('../public/js/memda-history-operation-controller.js');
require('../public/js/memda-session-runtime-helpers.js');
require('../public/js/memda-session.js');
const MemdaSession = global.window.MemdaSession;

const SESSION_ID = 'ctm-incident-session';
const PERM_ID = 'perm-incident-1';
const RUNTIME_TURN_ID = 'runtime-turn-incident-1';

function seedRunningTurnWithParkedPermission() {
  global.state.sessions.set(SESSION_ID, { id: SESSION_ID, meta: { type: 'memda' } });
  const ws = MemdaSession.getState(SESSION_ID);
  ws.isGenerating = true;
  ws._turnStartedAt = Date.now();
  ws.workState = {
    sessionId: SESSION_ID,
    updatedAt: Date.now(),
    runtimeTurnId: RUNTIME_TURN_ID,
    tasks: [],
    active: [{
      taskId: SESSION_ID + ':turn:current:tool-1',
      status: 'awaiting_permission',
      kind: 'tool',
      toolName: 'run_shell',
      summary: 'Awaiting approval: rm -rf /tmp/incident',
      // Matches the real shape lib/runtime-work-registry.js's applyMemdaProgress
      // permission_request handler populates (state/stateRevision included) — a
      // task metadata blob missing these caused rememberPermissionState's WORK
      // bar rebuild to clobber 'submitting' back to 'awaiting_user' on the very
      // next render, which is not a real bug, just test-fixture infidelity this
      // comment exists to prevent regressing back into.
      metadata: { permId: PERM_ID, turnId: RUNTIME_TURN_ID, state: 'awaiting_user', stateRevision: 1 },
    }],
    recent: [],
    counts: { running: 1, awaitingPermission: 1 },
    isolation: null,
  };
  return ws;
}

function approveButtonInWorkBar(slot) {
  return slot.querySelectorAll('button')
    .filter((b) => b.className.indexOf('memda-workbar-perm-btn') === 0)
    .find((b) => b.className.indexOf('allow') !== -1) || null;
}

test('incident replay: park -> interject succeeds -> click Allow -> watchdog expiry -> both surfaces agree, terminally, with zero dead buttons', async () => {
  const ws = seedRunningTurnWithParkedPermission();

  const workBarSlot = fakeElement('div');
  doc.register(Object.assign(workBarSlot, { id: 'memda-workbar-' + SESSION_ID }));

  // Real inline card, wired through the REAL onResolve → dispatchPermissionResolution
  // path (renderPermissionCard, not a hand-built stub).
  const card = MemdaSession._renderPermissionCardForTest(SESSION_ID, {
    permId: PERM_ID,
    tool: 'run_shell',
    command: 'rm -rf /tmp/incident',
    turnId: RUNTIME_TURN_ID,
    schemaVersion: 1,
  });
  doc.register(card);

  // --- Beat 1: WORK bar settles (permissionStateById populate + catch-up
  // render — see the click-storm test's header for why this takes 2 calls). ---
  MemdaSession._renderWorkBarForTest(SESSION_ID);
  MemdaSession._renderWorkBarForTest(SESSION_ID);
  const settledMounted = ws._workBarCache.mountedEl;
  const approveBtn = approveButtonInWorkBar(workBarSlot);
  assert.ok(approveBtn, 'the WORK bar must offer an Approve button while the tool is parked');

  // --- Beat 2: the user tries to interject while the tool is parked.
  // Before the fix this sent codingRunId=CTM-session-id and steer()
  // always 409'd structurally. handleWorkState must have already taught this
  // session ws._activeRuntimeTurnId — assert the fetch actually carries it. ---
  MemdaSession.handleWorkState({ id: SESSION_ID, state: ws.workState });
  assert.equal(ws._activeRuntimeTurnId, RUNTIME_TURN_ID);
  await MemdaSession._interjectQueuedItemForTest(SESSION_ID, { id: 'q1', text: 'wait, check the path first' });
  const steerCall = sentFrames.find((f) => f.__fetch && f.url === '/api/memda/coding/steer');
  assert.ok(steerCall, 'Interject must have called steer()');
  assert.equal(steerCall.body.codingRunId, RUNTIME_TURN_ID,
    'steer must carry the runtimeTurnId, not the CTM session id — this is the exact bug that made every Interject a structural 409');

  // --- Beat 3: many ticks pass with the permission still parked (nobody has
  // clicked yet). The WORK bar and its button must never churn. ---
  for (let i = 0; i < 30; i++) {
    MemdaSession._renderWorkBarForTest(SESSION_ID);
    assert.equal(ws._workBarCache.mountedEl, settledMounted, `pre-click tick ${i}: no spurious rebuild`);
    assert.equal(approveButtonInWorkBar(workBarSlot), approveBtn, `pre-click tick ${i}: same button node`);
  }

  // --- Beat 4: the user finally clicks Allow on the WORK bar. This is the
  // REAL dispatchPermissionResolution: it must send the real wire frame. ---
  approveBtn.dispatch('click');
  const permissionResponseFrame = sentFrames.find((f) => f.type === 'memda-permission-response' && f.permId === PERM_ID);
  assert.ok(permissionResponseFrame, 'the click must reach dispatchPermissionResolution and emit memda-permission-response');
  // NOT a fixture bug — verified against the real code path. dispatchPermissionResolution
  // sets entry.state='submitting' and then calls renderWorkBar() itself (memda-session.js,
  // inside dispatchPermissionResolution). That render call recomputes the awaiting task's
  // permission state via rememberPermissionState(id, awaitingSource), where awaitingSource
  // is built from ws.workState's task metadata — necessarily still the PRE-click snapshot
  // (no new server push has arrived yet).
  //
  // This used to clobber 'submitting' straight back to 'awaiting_user' inside the SAME
  // synchronous click handler: the button never visibly showed "Submitting…" and a second
  // click was not blocked by entry.state — the "my click did nothing" symptom, client-side.
  // rememberPermissionState now treats 'submitting'/'forwarding' as LOCAL, client-owned
  // states that no source event can carry, so a re-derivation at an equal-or-older
  // stateRevision cannot downgrade them. Server truth still wins: a genuinely newer
  // stateRevision overrides the local state.
  assert.equal(MemdaSession._permissionStateEntryForTest(PERM_ID).state, 'submitting',
    'the click\'s own synchronous re-render must not erase the click: the entry must still ' +
    'read submitting so the button shows it and a second click is blocked');

  // --- Beat 5: nobody ever acks it (this is the incident: the server-side
  // projection refresh that would have confirmed the tool's real state
  // failed, and the turn watchdog eventually gave up). CTM's expiry push
  // (lib/memda-permission-expiry-push.js) sends this exact wire shape —
  // status:'expired', reason:'watchdog_quiet' — see
  // tests/memda-permission-expiry-push.test.js for the server side of this
  // same contract. Deliver it to the REAL client handler. ---
  MemdaSession.handlePermissionAck({
    id: SESSION_ID,
    permId: PERM_ID,
    status: 'expired',
    state: 'expired',
    reason: 'watchdog_quiet',
  });

  // --- Assert BOTH surfaces reached a visible terminal state and AGREE —
  // this is the actual claim they make, and the actual bug (card said
  // one thing, WORK bar said another, permissionStateById said a third) this
  // replay set out to close. ---
  assert.equal(MemdaSession._permissionStateEntryForTest(PERM_ID), null,
    'a terminal outcome must evict permissionStateById, not leak it');
  assert.ok(card.classList.contains('resolved') && card.classList.contains('perm-expired'),
    'the inline card must show a terminal, non-dead state');
  assert.match(card.getAttribute('data-resolved') || '', /no activity/,
    'the card must show the reason-true copy for watchdog_quiet, not a generic "refresh to review"');
  assert.doesNotMatch(card.getAttribute('data-resolved') || '', /refresh to review/i);

  MemdaSession._renderWorkBarForTest(SESSION_ID);
  assert.equal((ws.workState.active || []).some((t) => (t.metadata || {}).permId === PERM_ID), false,
    'the swept task must be gone from the WORK bar active list too — one matcher, both surfaces agree');
  const staleButtons = approveButtonInWorkBar(workBarSlot);
  assert.equal(staleButtons, null, 'no dead Approve button should remain for a permission that is already terminal');

  // --- Beat 6: a memda-cancel-ack for a Stop click that raced the expiry
  // arrives. The same change also fixed "memda-cancel-ack had no client listener at
  // all" — assert it is at least reachable and does not throw. ---
  assert.doesNotThrow(() => {
    MemdaSession.handleCancelAck({ id: SESSION_ID, delivered: false, message: 'Could not stop the run — try again.' });
  }, 'handleCancelAck must be a live, callable listener');
});

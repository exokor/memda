'use strict';

// Every terminal permission outcome — an interactive ack,
// expiry push (lib/memda-permission-expiry-push.js, forwarded through
// server.js's existing memda-permission-ack wire shape) — must sweep the SAME
// surfaces: the inline card, the WORK bar's awaiting-approval task, and
// permissionStateById (which used to leak forever). This exercises
// `invalidatePermissionSurfaces` / `evictOrphanedPermissionStateForSession` /
// `permissionTerminalCopy` directly against the exported test seams, with a
// minimal fake DOM (no browser needed).

const test = require('node:test');
const assert = require('node:assert/strict');

function fakeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    className: '',
    children: [],
    get childNodes() { return el.children; },
    attributes: {},
    dataset: {},
    _classSet: new Set(),
    classList: {
      add(...names) { for (const n of names) if (n) el._classSet.add(n); },
      remove(...names) { for (const n of names) el._classSet.delete(n); },
      contains(name) { return el._classSet.has(name); },
    },
    disabled: false,
    appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attributes, name) ? el.attributes[name] : null; },
    removeAttribute(name) { delete el.attributes[name]; },
    addEventListener() {},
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
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  };
  return el;
}

function fakeDocument() {
  const registry = new Map();
  return {
    _registry: registry,
    createElement(tag) { return fakeElement(tag); },
    getElementById(id) { return registry.get(id) || null; },
    register(el) { registry.set(el.id, el); return el; },
    addEventListener() {},
    removeEventListener() {},
  };
}

global.window = global.window || global;
const doc = fakeDocument();
global.document = doc;
global.state = { sessions: new Map(), tabOrder: [] };
global.send = () => true;
global.toast = () => {};

require('../public/js/memda-history-request-registry.js');
require('../public/js/memda-history-operation-controller.js');
require('../public/js/memda-session-runtime-helpers.js');
require('../public/js/memda-session.js');
const MemdaSession = global.window.MemdaSession;
const invalidatePermissionSurfaces = MemdaSession._invalidatePermissionSurfacesForTest;
const evictOrphanedPermissionStateForSession = MemdaSession._evictOrphanedPermissionStateForSessionForTest;
const permissionTerminalCopy = MemdaSession._permissionTerminalCopyForTest;
const rememberPermissionState = MemdaSession._rememberPermissionStateForTest;
const permissionStateEntry = MemdaSession._permissionStateEntryForTest;
const permissionManagedInWorkBar = MemdaSession._permissionManagedInWorkBarForTest;
const renderPermissionCard = MemdaSession._renderPermissionCardForTest;
const renderPermissionCardForHistory = MemdaSession._renderPermissionCardForHistoryForTest;

function makeCard(permId) {
  const card = fakeElement('section');
  card.id = 'memda-perm-' + permId;
  card.dataset.status = 'resolving';
  let ackCleared = false;
  card.noteAckReceived = () => { ackCleared = true; };
  card._ackCleared = () => ackCleared;
  const actions = fakeElement('div');
  actions.classList.add('memda-perm-actions');
  const allow = fakeElement('button');
  allow.disabled = true;
  actions.appendChild(allow);
  card.appendChild(actions);
  doc.register(card);
  return card;
}

test('exported test seams exist', () => {
  assert.equal(typeof invalidatePermissionSurfaces, 'function');
  assert.equal(typeof evictOrphanedPermissionStateForSession, 'function');
  assert.equal(typeof permissionTerminalCopy, 'function');
  assert.equal(typeof permissionManagedInWorkBar, 'function');
});

test('an approval already actionable in WORK is omitted from transcript, not rendered as a duplicate blob', () => {
  const session = { meta: {} };
  global.state.sessions.set('sess-workbar-owner', session);
  const ws = MemdaSession.getState('sess-workbar-owner');
  ws.workState = {
    active: [{
      id: 'runtime-approval-task',
      status: 'awaiting_permission',
      metadata: { permId: 'perm-owned-by-workbar' },
    }],
    recent: [],
    counts: { awaitingPermission: 1 },
  };
  assert.equal(permissionManagedInWorkBar('sess-workbar-owner', 'perm-owned-by-workbar'), true);
  assert.equal(permissionManagedInWorkBar('sess-workbar-owner', 'some-other-permission'), false);
  const audit = renderPermissionCardForHistory('sess-workbar-owner', {
    status: 'pending',
    permId: 'perm-owned-by-workbar',
    tool: 'run_shell',
    command: 'gws docs documents get',
  });
  assert.equal(audit, null);
});

test('a stale historical pending approval is a compact audit row with no dead controls', () => {
  const session = { meta: {} };
  global.state.sessions.set('sess-stale-history', session);
  const ws = MemdaSession.getState('sess-stale-history');
  ws.isGenerating = false;
  ws.workState = { active: [], recent: [], counts: {} };
  const audit = renderPermissionCardForHistory('sess-stale-history', {
    status: 'pending',
    permId: 'perm-stale-history',
    tool: 'run_shell',
    command: 'gws docs documents get',
  });
  assert.equal(audit.className, 'memda-perm-audit');
  assert.match(audit.textContent, /expired/i);
  assert.equal(audit.querySelectorAll('button').length, 0);
});

test('resolved history preserves approved versus denied authority copy', () => {
  const approved = renderPermissionCardForHistory('sess-resolved-history', {
    status: 'resolved', permId: 'perm-approved', decision: 'approved',
  });
  const denied = renderPermissionCardForHistory('sess-resolved-history', {
    status: 'resolved', permId: 'perm-denied', decision: 'denied',
  });
  assert.equal(approved.textContent, 'Approval completed.');
  assert.equal(denied.textContent, 'Approval denied.');
});

test('reason-true copy for every expiry reason — never the generic "refresh to review"', () => {
  assert.match(permissionTerminalCopy('expired', 'run_closed'), /Run closed/);
  assert.match(permissionTerminalCopy('expired', 'turn_cancelled'), /stopped this run/);
  assert.match(permissionTerminalCopy('expired', 'watchdog_quiet'), /no activity/);
  assert.match(permissionTerminalCopy('expired', 'orphan_reconciled'), /no longer matches/);
  for (const reason of ['run_closed', 'turn_cancelled', 'watchdog_quiet', 'orphan_reconciled']) {
    assert.doesNotMatch(permissionTerminalCopy('expired', reason), /refresh to review/i);
  }
  assert.doesNotMatch(permissionTerminalCopy('expired', 'not_a_real_reason'), /refresh to review/i);
});

test('invalidatePermissionSurfaces disarms the card timer before mutating it', () => {
  const card = makeCard('perm-1');
  invalidatePermissionSurfaces('sess-1', 'perm-1', 'expired', 'run_closed');
  assert.equal(card._ackCleared(), true, 'noteAckReceived must be called before the terminal mutation');
  assert.ok(card._classSet.has('resolved'));
  assert.ok(card._classSet.has('perm-expired'));
  assert.equal(card.attributes['data-resolved'], 'Run closed — Continue run to retry.');
});

test('invalidatePermissionSurfaces evicts the entry from permissionStateById on a terminal status', () => {
  const card = makeCard('perm-2');
  var entry = rememberPermissionState('sess-1', { permId: 'perm-2', schemaVersion: 2, state: 'submitting' });
  assert.equal(entry.requestId, 'perm-2');
  assert.ok(permissionStateEntry('perm-2'), 'entry must exist before the terminal outcome');
  invalidatePermissionSurfaces('sess-1', 'perm-2', 'resolved', '', { decision: 'allow' });
  assert.ok(card._classSet.has('resolved'));
  assert.ok(card._classSet.has('perm-approved'));
  assert.equal(permissionStateEntry('perm-2'), null, 'a terminal outcome must evict the entry, not leak it');
});

test('invalidatePermissionSurfaces removes the matching task from ws.workState.active (WORK bar sweep)', () => {
  const session = { meta: {} };
  global.state.sessions.set('sess-2', session);
  const ws = MemdaSession.getState('sess-2');
  ws.workState = {
    active: [
      { id: 'task-1', kind: 'tool', status: 'awaiting_permission', metadata: { permId: 'perm-3' } },
      { id: 'task-2', kind: 'tool', status: 'running', metadata: {} },
    ],
    recent: [],
    counts: { awaitingPermission: 1, running: 1 },
  };
  const card = makeCard('perm-3');
  invalidatePermissionSurfaces('sess-2', 'perm-3', 'expired', 'watchdog_quiet');
  assert.equal(ws.workState.active.length, 1, 'the resolved task must be swept from the active list');
  assert.equal(ws.workState.active[0].id, 'task-2');
  assert.ok(card._classSet.has('perm-expired'));
});

test('a non-terminal status (forwarding) does not evict permissionStateById or touch the card as resolved', () => {
  const card = makeCard('perm-4');
  invalidatePermissionSurfaces('sess-1', 'perm-4', 'forwarding', '');
  assert.equal(card._classSet.has('resolved'), false);
});

test('eviction drops state whose card is gone from the DOM — silently, without repainting any surface', () => {
  // No makeCard(): the entry exists but its card was never mounted (or the
  // render pass replaced it), so the entry can no longer drive any UI.
  rememberPermissionState('sess-3', { permId: 'perm-cardless', schemaVersion: 2, state: 'awaiting_user' });
  assert.ok(permissionStateEntry('perm-cardless'));
  evictOrphanedPermissionStateForSession('sess-3', 'perm-new');
  assert.equal(permissionStateEntry('perm-cardless'), null, 'garbage state must not leak');
});

// THE regression guard for this behavior. Memda runs tool calls concurrently
// (stream-processor.js `state.inFlight` / `await Promise.all(state.inFlight)`)
// and PermissionService.pending holds several parks for one session at once, so
// a second permission_request does NOT mean the first one died. Expiring it on
// that guess would render a still-answerable permission dead and remove the only
// button that could resolve it — the exact failure this change exists to
// fix, arrived at from the opposite direction. Terminal state comes from the
// server (an ack, or expiry push), never from a client-side inference.
test('a concurrent, still-live ask is NEVER expired just because a newer ask arrived', () => {
  const liveCard = makeCard('perm-concurrent');
  rememberPermissionState('sess-7', { permId: 'perm-concurrent', schemaVersion: 2, state: 'awaiting_user' });
  evictOrphanedPermissionStateForSession('sess-7', 'perm-newer');
  assert.equal(liveCard._classSet.has('resolved'), false, 'a live concurrent card must not be marked resolved');
  assert.equal(liveCard._classSet.has('perm-expired'), false, 'a live concurrent card must not be marked expired');
  assert.ok(permissionStateEntry('perm-concurrent'), 'a live concurrent entry must survive the sweep');
});

test('eviction never touches the entry being kept', () => {
  const keepCard = makeCard('perm-keep');
  rememberPermissionState('sess-4', { permId: 'perm-keep', schemaVersion: 2, state: 'awaiting_user' });
  evictOrphanedPermissionStateForSession('sess-4', 'perm-keep');
  assert.equal(keepCard._classSet.has('resolved'), false);
  assert.ok(permissionStateEntry('perm-keep'), 'the kept entry must survive the sweep');
});

test('eviction never touches another session\'s entry', () => {
  const otherCard = makeCard('perm-other-session');
  rememberPermissionState('sess-5', { permId: 'perm-other-session', schemaVersion: 2, state: 'awaiting_user' });
  evictOrphanedPermissionStateForSession('sess-6', 'perm-new-in-sess-6');
  assert.equal(otherCard._classSet.has('resolved'), false, 'a different session\'s entry must not be swept');
  assert.ok(permissionStateEntry('perm-other-session'));
});

// Regression guard: a click's own repaint must not erase the click.
//
// 'submitting'/'forwarding' are LOCAL states — no source event carries them.
// permissionViewModel re-derives `state` from unchanged task metadata on every
// WORK-bar render, and dispatchPermissionResolution re-renders synchronously
// immediately after setting 'submitting'. Before the guard in
// rememberPermissionState, that repaint reset the entry to 'awaiting_user': the
// button never showed "Submitting…", and the re-entry guard stopped blocking a
// second click. This is the "my click did nothing" symptom, client-side.
test('a re-render from unchanged source metadata does not clobber the local submitting state', () => {
  const source = { permId: 'perm-submit', schemaVersion: 2, state: 'awaiting_user', stateRevision: 3 };
  const entry = rememberPermissionState('sess-8', source);
  entry.state = 'submitting';
  entry.selectedAction = 'allow_once';
  entry.resolutionId = 'res-abc';

  // Same source, same revision — exactly what a liveness-tick re-render replays.
  const after = rememberPermissionState('sess-8', source);
  assert.equal(after.state, 'submitting', 'the click\'s own repaint must not reset the state');
  assert.equal(after.selectedAction, 'allow_once');
  assert.equal(after.resolutionId, 'res-abc');
});

test('a newer server stateRevision still overrides the local submitting state', () => {
  const entry = rememberPermissionState('sess-9', {
    permId: 'perm-submit-2', schemaVersion: 2, state: 'awaiting_user', stateRevision: 1,
  });
  entry.state = 'submitting';

  const after = rememberPermissionState('sess-9', {
    permId: 'perm-submit-2', schemaVersion: 2, state: 'awaiting_user', stateRevision: 5,
  });
  assert.notEqual(after.state, 'submitting', 'server truth (a newer revision) must win over the local state');
});

test('sparse duplicate terminal receipts restore compact outcome audits without approval controls', () => {
  const { createPermissionOutcomeOverlay } = require('../public/js/memda-session-runtime-helpers');
  for (const [status, copy] of [
    ['resolved', 'Approval completed.'], ['denied', 'Approval denied.'],
    ['expired', 'Approval expired'], ['stale', 'Approval expired'],
  ]) {
    const host = fakeElement('div');
    const source = { permId: `terminal-${status}`, schemaVersion: 2, approvalOptions: [] };
    const entries = new Map();
    const ws = { messages: [] };
    const overlay = createPermissionOutcomeOverlay({
      permissionStateById: entries, renderCard: renderPermissionCardForHistory,
      currentResponseHost: () => host,
      markResolved: (card) => card.classList.add('resolved'),
      markExpired: (card) => card.classList.add('resolved'),
      terminalCopy: permissionTerminalCopy,
    });
    overlay.remember(ws, { source }, source.permId, status, 'run_closed', { decision: status === 'denied' ? 'deny' : 'allow' });
    overlay.remember(ws, { source }, source.permId, status, 'run_closed', { decision: status === 'denied' ? 'deny' : 'allow' });
    overlay.restore('terminal-overlay-session', ws, host);
    assert.equal(host.children.length, 1, status);
    assert.equal(host.children[0].className, 'memda-perm-audit', status);
    assert.ok(host.children[0].textContent.startsWith(copy), status);
    assert.equal(host.children[0].querySelectorAll('button').length, 0, status);
    assert.equal(source.status, undefined, 'overlay projection never mutates source identity');
    assert.equal(ws._terminalPermissionOutcomes.length, 1, 'duplicate outcome remains one audit');
  }
});

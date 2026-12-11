'use strict';

// @test-inputs: ../lib/session-cleanup.js

// "refusals name themselves".
//
//   `cleanupProtections(session, view, verdict)` reports the enumerated name for each condition
//          on its own, `isProtected` is exactly `cleanupProtections(...).length > 0`, and the booleans
//          every existing cleanup test asserts are unchanged
//   A `POST /api/sessions/cleanup/close` row skipped because it is protected carries its
//          `protections` (non-empty); a row skipped for another reason carries no such field
//
// Tier: unit. Pure module + the service over a fake world — no server, no port, no fs.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { cleanupProtections, isProtected, createSessionCleanup } = require('../lib/session-cleanup');

// The ONE vocabulary, in evaluation order. A name outside this list is a bug.
const PROTECTION_NAMES = [
  'worker', 'closing', 'memda-generating', 'no-view', 'pinned', 'active-tab', 'approval', 'input',
  'background-shell', 'turn-open', 'restoring', 'queue', 'draft', 'live-status', 'verdict',
];

/** A session/view/verdict world that is protected by NOTHING — every case below flips one field. */
const safeSession = (extra = {}) => Object.assign({ id: 's1', type: 'claude', agentRole: 'lead', _exited: true }, extra);
const safeView = (extra = {}) => Object.assign({ liveStatus: 'idle', queueDepth: 0, composerDraft: 'unread' }, extra);
const safeVerdict = (extra = {}) => Object.assign({ status: 'idle' }, extra);

const protectionsOf = (session, view, verdict) => cleanupProtections(session, view, verdict).join(',');

test('an unblocked session has NO protections, and a spawned worker\'s name is the first in the list', () => {
  assert.deepEqual(cleanupProtections(safeSession(), safeView(), safeVerdict()), []);
  assert.deepEqual(cleanupProtections(safeSession({ agentRole: 'worker' }), safeView(), safeVerdict()), ['worker']);
  // the snake_case alias is the same condition
  assert.deepEqual(cleanupProtections(safeSession({ agent_role: 'worker' }), safeView(), safeVerdict()), ['worker']);
});

test('each condition ALONE reports exactly its own name', () => {
  const cases = [
    ['worker', safeSession({ agentRole: 'worker' }), safeView(), safeVerdict()],
    ['closing', safeSession({ _closing: true }), safeView(), safeVerdict()],
    ['closing', safeSession({ _userCloseAccepted: true }), safeView(), safeVerdict()],
    ['closing', safeSession({ _resumeLoading: true }), safeView(), safeVerdict()],
    ['closing', safeSession({ _wakeQueued: true }), safeView(), safeVerdict()],
    ['memda-generating', safeSession({ type: 'memda', abortController: {} }), safeView(), safeVerdict()],
    ['no-view', safeSession(), null, safeVerdict()],
    ['no-view', safeSession(), 'idle', safeVerdict()],
    ['pinned', safeSession(), safeView({ pinned: true }), safeVerdict()],
    ['active-tab', safeSession(), safeView({ isActiveTab: true }), safeVerdict()],
    ['approval', safeSession(), safeView({ hasPendingApproval: true }), safeVerdict()],
    ['input', safeSession(), safeView({ hasPendingInput: true }), safeVerdict()],
    ['background-shell', safeSession(), safeView({ hasBackgroundShell: true }), safeVerdict()],
    ['turn-open', safeSession(), safeView({ providerTurnOpen: true }), safeVerdict()],
    ['restoring', safeSession(), safeView({ isRestoring: true }), safeVerdict()],
    ['queue', safeSession(), safeView({ queueDepth: 1 }), safeVerdict()],
    ['draft', safeSession(), safeView({ composerDraft: 'text' }), safeVerdict()],
    ['live-status', safeSession({ _exited: false }), safeView({ liveStatus: '' }), safeVerdict()],
    ['live-status', safeSession(), safeView({ liveStatus: 'working' }), safeVerdict()],
    ['live-status', safeSession(), safeView({ liveStatus: 7 }), safeVerdict()],
    ['verdict', safeSession(), safeView(), safeVerdict({ status: 'unknown' })],
    ['verdict', safeSession(), safeView(), safeVerdict({ turnOpen: true })],
    ['verdict', safeSession(), safeView(), safeVerdict({ turn: { open: true } })],
  ];
  for (const [name, session, view, verdict] of cases) {
    assert.equal(protectionsOf(session, view, verdict), name, `${name} alone`);
    assert.equal(PROTECTION_NAMES.includes(name), true, `${name} is in the vocabulary`);
  }
});

test('an empty live status is a KNOWN state for a raw exit — and then only the verdict can block', () => {
  assert.deepEqual(cleanupProtections(safeSession(), safeView({ liveStatus: '' }), safeVerdict()), []);
  // a parked placeholder with no pty IS trusted ledgerless state, so an 'unknown' verdict passes
  const parked = safeSession({ _restoreDeferred: true, _exited: false });
  assert.deepEqual(cleanupProtections(parked, safeView({ liveStatus: 'parked' }), safeVerdict({ status: 'unknown' })), []);
  // ... a memda session's chat exemption is deliberately NOT handed to verdictBlocks (it re-checks with
  // allowChat:false), so an unreadable verdict on a memda session still blocks — unchanged.
  assert.deepEqual(cleanupProtections(safeSession({ type: 'memda', _exited: false }), safeView(), safeVerdict({ status: 'unknown' })), ['verdict']);
});

test('several conditions at once report every name that applies, in evaluation order', () => {
  const session = safeSession({ agentRole: 'worker', _closing: true });
  const view = safeView({ pinned: true, queueDepth: 3, composerDraft: 'text' });
  assert.deepEqual(cleanupProtections(session, view, safeVerdict({ status: 'busy' })),
    ['worker', 'closing', 'pinned', 'queue', 'draft', 'verdict']);
  // `no-view` short-circuits: nothing after it may read a view field
  assert.deepEqual(cleanupProtections(session, undefined, safeVerdict()), ['worker', 'closing', 'no-view']);
});

test('isProtected is exactly cleanupProtections(...).length > 0, on both sides of every case', () => {
  const cases = [
    [safeSession(), safeView(), safeVerdict()],
    [safeSession({ agentRole: 'worker' }), safeView(), safeVerdict()],
    [safeSession(), null, safeVerdict()],
    [safeSession(), safeView({ pinned: true }), safeVerdict()],
    [safeSession(), safeView({ liveStatus: 'parked', queueDepth: 0 }), safeVerdict({ status: 'idle' })],
    [safeSession({ _exited: false }), safeView({ liveStatus: '' }), safeVerdict()],
    [safeSession(), safeView(), safeVerdict({ status: 'busy' })],
    [safeSession(), safeView(), null],
    [safeSession({ type: 'memda', abortController: {} }), safeView(), safeVerdict()],
  ];
  for (const [session, view, verdict] of cases) {
    const names = cleanupProtections(session, view, verdict);
    assert.equal(isProtected(session, view, verdict), names.length > 0, `isProtected === (names.length > 0) for ${names.join(',') || '(none)'}`);
  }
});

// --- The close response names what skipped each row -------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1800000000000;
const OLD = NOW - 30 * DAY;

function session(id, overrides = {}) {
  const { view, verdict, ...rest } = overrides;
  return {
    id, label: id, cwd: '/tmp/' + id,
    createdAt: OLD, lastMeaningfulActivityAt: OLD,
    ...rest,
    view: { liveStatus: 'idle', queueDepth: 0, ...(view || {}) },
    verdict: { status: 'idle', lastAgentOutputAt: OLD, ...(verdict || {}) },
  };
}

function world(sessions, overrides = {}) {
  const map = new Map(sessions.map((s) => [s.id, s]));
  const calls = [];
  return {
    map,
    calls,
    service: createSessionCleanup({
      listSessions: () => [...map.values()],
      getSession: (id) => map.get(id),
      viewFor: (s) => ({ ...s.view }),
      verdictFor: (s) => s.verdict,
      closeSession: async (ws, { id }) => { calls.push(id); map.get(id)._closing = true; },
      now: () => NOW,
      recoveryAdmission: () => null,
      ...overrides,
    }),
  };
}

test('a protected row\'s skip carries its protections; a row skipped for another reason carries none', async () => {
  const { service, calls } = world([
    session('pinned-one', { view: { pinned: true } }),
    session('fresh-one', { lastMeaningfulActivityAt: NOW - 60_000, verdict: { lastAgentOutputAt: NOW - 60_000 } }),
  ]);
  const result = await service.close({
    days: 14,
    selections: [{ id: 'pinned-one', atMs: OLD }, { id: 'fresh-one', atMs: NOW - 60_000 }],
  });
  assert.deepEqual(result.closed, []);
  const byId = new Map(result.skipped.map((row) => [row.id, row]));
  assert.deepEqual(byId.get('pinned-one'), { id: 'pinned-one', reason: 'protected', protections: ['pinned'] });
  assert.deepEqual(byId.get('fresh-one'), { id: 'fresh-one', reason: 'stale' }, 'a non-protected skip keeps its exact old shape');
  assert.deepEqual(calls, []);
});

test('a row whose re-classification THROWS is still protected, and names the view it never got', async () => {
  const { service, calls } = world([session('boom')], {
    viewFor: () => { throw new Error('view read failed'); },
  });
  const result = await service.close({ days: 14, selections: [{ id: 'boom', atMs: OLD }] });
  assert.deepEqual(result.skipped, [{ id: 'boom', reason: 'protected', protections: ['no-view'] }]);
  assert.deepEqual(calls, [], 'a row that could not be classified is never closed');
});

test('an UNPROTECTED row still closes, and its row carries no protections field at all', async () => {
  const { service, calls } = world([session('idle-one')]);
  const result = await service.close({ days: 14, selections: [{ id: 'idle-one', atMs: OLD }] });
  assert.deepEqual(result.closed, ['idle-one']);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(calls, ['idle-one']);
});

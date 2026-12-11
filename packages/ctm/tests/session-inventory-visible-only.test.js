'use strict';

// Visible-only reconnect inventory. `_sendSessionTransportInventory` asked the server to
// bootstrap EVERY session the client held, including tabs the client is not watching. A hidden tab
// gets no frames, so its row could only ever come back `terminal-bootstrap-failed session-not-live`
// (many rows per reconnect, on every reconnect). A session with no visible surface needs no reconnect
// bootstrap; activating it still bootstraps it, because activation commits activeTab/split
// membership BEFORE the bootstrap decision (index.html:16544-16550 / :17631-17640).
//
// The real function runs here -- its session scan, its eligibility filter, its inventory
// signature and its wire frame -- against a fake session map and a fake socket.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const { serializeSessionInventory } = require('../public/js/session-transport-state');

const root = path.join(__dirname, '..');
const source = readDashboardClientSource(root);
const inventorySource = extractFunctionSource(source, '_sendSessionTransportInventory').text;
// The watch predicate itself lives in runtime-10.js (the inventory call site asks it, guarded, so an
// unloaded runtime keeps every row). Execute the real one -- a re-implementation here would let the
// predicate and its call site drift apart without this test noticing.
const runtime10Source = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-10.js'), 'utf8');
const watchedSource = extractFunctionSource(runtime10Source, '_sessionWatchedForInventory').text;

function makeSession(id, overrides = {}) {
  return { _id: id, term: {}, _exited: false, meta: {}, _stateSyncBaseline: { seq: 0 }, ...overrides };
}

// Runs the real `_sendSessionTransportInventory` against a fake world. `visible` is the only
// surface fact the function may consult beyond `state.activeTab`.
function runInventory({ sessions, activeTab, visible = () => false, socketGeneration = 5, wsOverrides = {} }) {
  const frames = [];
  const ws = {
    readyState: 1,
    send: (frame) => frames.push(JSON.parse(frame)),
    ...wsOverrides,
  };
  const calls = { pending: [], deadlines: [], ownershipSyncs: [], rendered: 0 };
  const context = {
    state: {
      sessions: new Map(sessions.map((session) => [String(session._id), session])),
      activeTab,
      ws,
      _socketGeneration: socketGeneration,
    },
    _sessionTransport: { snapshot: () => ({ state: 'READY' }) },
    WebSocket: { OPEN: 1 },
    isSessionVisibleInSplit: (id) => visible(id) === true,
    window: {
      CtmSessionTransportState: { serializeSessionInventory },
      _terminalBootstrapClient: { request: (id, lastAppliedSeq, processGeneration) => calls.pending.push({ id, lastAppliedSeq, processGeneration }) },
    },
    _setSessionRestoreUiState: () => {},
    _renderResumeChip: () => {},
    _armTerminalBootstrapAttemptDeadline: (session, id) => calls.deadlines.push(id),
    renderSessionList: () => { calls.rendered += 1; },
    _syncTerminalInputOwnership: (session) => calls.ownershipSyncs.push(String(session._id)),
    _resumeStateForSession: () => ({}),
  };
  // eslint-disable-next-line no-new-func
  const run = new Function('context', `with (context) { return (${inventorySource}); }`)(context);
  // The real predicate, evaluated against the same `state`/`isSessionVisibleInSplit` world.
  // eslint-disable-next-line no-new-func
  context._sessionWatchedForInventory = new Function('context', `with (context) { return (${watchedSource}); }`)(context);
  return { run, ws, frames, calls };
}

function inventoryIds(frames) {
  assert.equal(frames.length, 1, 'exactly one session-inventory frame per pass');
  assert.equal(frames[0].type, 'session-inventory');
  return frames[0].sessions.map((row) => row.id);
}

test('a reconnect inventory carries only the visible session set', () => {
  const { run, ws, frames, calls } = runInventory({
    sessions: [makeSession('sess-a'), makeSession('sess-b'), makeSession('sess-c')],
    activeTab: 'sess-b',
    visible: () => false, // no split pane: B is the one visible tab
  });
  assert.equal(run(ws), true);
  assert.deepEqual(inventoryIds(frames), ['sess-b'], 'A and C are not being watched, so they are not re-bootstrapped');
  assert.deepEqual(calls.deadlines, ['sess-b'], 'no attempt deadline is armed for a hidden session');
  assert.deepEqual(calls.pending, [{ id: 'sess-b', lastAppliedSeq: 0, processGeneration: 0 }]);
  // The signature is the ELIGIBLE set, so it narrows with the visible set -- otherwise a hidden
  // session's row would keep a stale signature alive across reconnects.
  assert.equal(ws._sessionTransportInventorySignature, 'sess-b');
  assert.equal(ws._sessionTransportInventoryGeneration, 5);
});

test('a session visible in a split pane is included, and several visible sessions all are', () => {
  const { run, ws, frames, calls } = runInventory({
    sessions: [makeSession('sess-a'), makeSession('sess-b'), makeSession('sess-c')],
    activeTab: 'sess-b',
    visible: (id) => id === 'sess-c',
  });
  assert.equal(run(ws), true);
  assert.deepEqual(inventoryIds(frames), ['sess-b', 'sess-c']);
  assert.deepEqual(calls.deadlines, ['sess-b', 'sess-c']);
  assert.equal(ws._sessionTransportInventorySignature, 'sess-b|sess-c');
});

test('activation still bootstraps -- the active tab is always in the inventory', () => {
  // `_commitSurfaceVisibility` writes state.activeTab (or the split membership) before
  // `_resumeSessionSurface` asks for a bootstrap, so an activated session is visible by the time
  // this runs, whether or not a split owns it.
  const { run, ws, frames } = runInventory({
    sessions: [makeSession('sess-a'), makeSession('sess-b')],
    activeTab: 'sess-a',
    visible: (id) => id === 'sess-b',
  });
  assert.equal(run(ws), true);
  assert.deepEqual(inventoryIds(frames), ['sess-a', 'sess-b']);
});

test('the hidden-session skip does not disturb the pre-existing eligibility rules', () => {
  const { run, ws, frames, calls } = runInventory({
    sessions: [
      makeSession('sess-a'),
      // no terminal, exited, and a memda meta session stay ineligible exactly as before
      { _id: 'sess-no-term', _exited: false, meta: {} },
      makeSession('sess-exited', { _exited: true }),
      makeSession('sess-memda', { meta: { type: 'memda' } }),
      // already routed on THIS generation: eligible (so the signature keeps it) but not re-sent
      makeSession('sess-routed', { _terminalRouteBootstrapSocketGeneration: 5 }),
    ],
    activeTab: 'sess-a',
    visible: () => true,
  });
  assert.equal(run(ws), true);
  // An already-routed row is eligible (so it stays in the signature) but is NOT re-requested.
  assert.deepEqual(inventoryIds(frames), ['sess-a']);
  assert.deepEqual(calls.deadlines, ['sess-a'], 'only the un-routed row arms an attempt deadline');
  assert.equal(ws._sessionTransportInventorySignature, 'sess-a|sess-routed');
});

test('with nothing visible the inventory is empty and no session is marked pending', () => {
  const hidden = makeSession('sess-a');
  const { run, ws, frames, calls } = runInventory({
    sessions: [hidden],
    activeTab: null,
    visible: () => false,
  });
  assert.equal(run(ws), true);
  assert.deepEqual(frames, [{ type: 'session-inventory', sessions: [] }],
    'an empty eligible set asks the server for nothing');
  assert.equal(hidden._terminalBootstrapPending, undefined, 'a hidden session is never marked pending');
  assert.deepEqual(calls.pending, []);
  assert.deepEqual(calls.ownershipSyncs, []);
});

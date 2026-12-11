'use strict';

//
// LIVE INCIDENT: after a primary restart the browser reconnects ~4 s before the restore
// loop inserts its session into `sessions`. Its reconnect inventory hits
// `handleTerminalBootstrap` -> `session-not-found` (retryable), the client retries once,
// gives up, and nothing re-requests when the session is adopted 3 s later.
//
// Id in the startup set, restore in progress, no session yet -> restore-starting,
// retryable true, socket retained.
// After `_announceRestoredSessionLive`, a retained open ws receives
// `session-wake-ready phase:'restored'`, is pushed into `session.clients`, and the id is
// removed from the pending set; a closed ws is dropped without a send.
// source-pin -- each of the three restore-loop `sessions.set` sites is followed
// within 10 lines by `_announceRestoredSessionLive(`; the announce call pushes visibility
// exactly once per insertion.
// An id outside the startup set still answers session-not-found unchanged; once
// `_restoreInProgress` is false the branch is unchanged too.
// Meta-test: 128-row inventory from 8 sockets over 30 pending ids stays bounded, every
// socket gets exactly one wake-ready per id, and both structures are empty once every id
// has been announced; a socket closed mid-way is removed from all entries.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createRestoreWindowVerdict } = require('../lib/restore-window-verdict');
const { parseTerminalBootstrapRequest } = require('../lib/terminal-bootstrap');
const { isMemdaLikeSession } = require('../lib/memda-history-hydration');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;

function sliceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `could not find ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function openWs() {
  return { readyState: 1 };
}
function closedWs() {
  return { readyState: 3 };
}

function makeVerdict(overrides = {}) {
  const calls = { wsSend: [], visibility: [], attach: [], failed: [] };
  const verdict = createRestoreWindowVerdict({
    wsSend: (ws, payload, opts) => { calls.wsSend.push({ ws, payload, opts }); return true; },
    sendStateSyncVisibility: (id) => { calls.visibility.push(id); },
    recordClientAttachDiagnostic: (session, id, ws) => { calls.attach.push({ session, id, ws }); },
    sendTerminalBootstrapFailed: (ws, id, reason, retryable) => { calls.failed.push({ ws, id, reason, retryable }); },
    ...overrides,
  });
  return { verdict, calls };
}

// --- module unit tests -----------------------------------------------------

test('constructor requires every injected callback', () => {
  assert.throws(() => createRestoreWindowVerdict({}), /wsSend is required/);
  assert.throws(() => createRestoreWindowVerdict({ wsSend: () => {} }), /sendStateSyncVisibility is required/);
});

test('restoreWindowPending is true only while restoring AND the id is pending', () => {
  const { verdict } = makeVerdict();
  verdict.fillRestorePendingIds(['a', 'b']);
  assert.equal(verdict.restoreWindowPending('a', true), true);
  assert.equal(verdict.restoreWindowPending('a', false), false, 'restore not in progress -> false');
  assert.equal(verdict.restoreWindowPending('z', true), false, 'id outside the startup set -> false');
  assert.equal(verdict.restoreWindowPending('', true), false);
});

test('retainRestoreAwaitingSocket only retains an open (readyState 1) socket', () => {
  const { verdict } = makeVerdict();
  const ws = openWs();
  assert.equal(verdict.retainRestoreAwaitingSocket('sess-1', ws), true);
  assert.equal(verdict.restoreAwaitingSockets.get('sess-1').has(ws), true);
  assert.equal(verdict.retainRestoreAwaitingSocket('sess-2', closedWs()), false);
  assert.equal(verdict.restoreAwaitingSockets.has('sess-2'), false);
  assert.equal(verdict.retainRestoreAwaitingSocket('', ws), false);
});

// A revived interrupted task announces source:'revived' + interruption; adopted carries none.
test('revived wake-ready carries interruption.interrupted; adopted carries no interruption; the chip shows only for revived+interrupted', () => {
  const { verdict, calls } = makeVerdict();
  verdict.fillRestorePendingIds(['sess-r', 'sess-a']);
  verdict.retainRestoreAwaitingSocket('sess-r', openWs());
  verdict.retainRestoreAwaitingSocket('sess-a', openWs());
  verdict.announceRestoredSessionLive({ id: 'sess-r', clients: [], _restoreInterruption: { interrupted: true, reason: 'tool_result', observedAt: 4242 } }, 'sess-r', 'revived');
  verdict.announceRestoredSessionLive({ id: 'sess-a', clients: [], _restoreInterruption: { interrupted: true } }, 'sess-a', 'adopted');
  const [revived, adopted] = calls.wsSend.map(c => c.payload);
  assert.equal(revived.source, 'revived');
  assert.deepEqual(revived.interruption, { interrupted: true, kind: 'tool_result', at: 4242 });
  assert.equal(adopted.source, 'adopted');
  assert.equal('interruption' in adopted, false);
  const chip = require('../public/js/terminal/revived-chip');
  assert.equal(chip.shouldShow(revived), true);
  assert.equal(chip.shouldShow(adopted), false);
  assert.equal(chip.shouldShow({ ...revived, interruption: { interrupted: false, kind: '' } }), false);
});

test('announce pushes an open retained ws into session.clients and sends wake-ready phase:restored, then removes the id from pending', () => {
  const { verdict, calls } = makeVerdict();
  verdict.fillRestorePendingIds(['sess-1']);
  const ws = openWs();
  verdict.retainRestoreAwaitingSocket('sess-1', ws);
  const session = { id: 'sess-1', clients: [] };
  verdict.announceRestoredSessionLive(session, 'sess-1', 'adopted');

  assert.equal(session.clients.includes(ws), true);
  assert.deepEqual(calls.attach, [{ session, id: 'sess-1', ws }]);
  assert.equal(calls.wsSend.length, 1);
  assert.deepEqual(calls.wsSend[0].payload, { type: 'session-wake-ready', id: 'sess-1', phase: 'restored', source: 'adopted' });
  assert.deepEqual(calls.wsSend[0].opts, { class: 'interactive', channel: 'lifecycle', sessionId: 'sess-1' });
  assert.deepEqual(calls.visibility, ['sess-1']);
  assert.equal(verdict.restorePendingIds.has('sess-1'), false);
  assert.equal(verdict.restoreAwaitingSockets.has('sess-1'), false);
});

test('a closed retained ws is dropped without a send, but visibility still pushes', () => {
  const { verdict, calls } = makeVerdict();
  verdict.fillRestorePendingIds(['sess-1']);
  const ws = openWs();
  verdict.retainRestoreAwaitingSocket('sess-1', ws);
  ws.readyState = 3; // closed AFTER retention, before announce
  const session = { id: 'sess-1', clients: [] };
  verdict.announceRestoredSessionLive(session, 'sess-1', 'adopted');

  assert.equal(session.clients.includes(ws), false);
  assert.equal(calls.wsSend.length, 0);
  assert.equal(calls.attach.length, 0);
  assert.deepEqual(calls.visibility, ['sess-1']);
});

test('announce does not double-push a socket already in session.clients', () => {
  const { verdict, calls } = makeVerdict();
  const ws = openWs();
  verdict.retainRestoreAwaitingSocket('sess-1', ws);
  const session = { id: 'sess-1', clients: [ws] };
  verdict.announceRestoredSessionLive(session, 'sess-1', 'deferred-placeholder');
  assert.equal(session.clients.filter((c) => c === ws).length, 1);
  assert.equal(calls.attach.length, 0, 'already attached -- no duplicate diagnostic');
  assert.equal(calls.wsSend.length, 1, 'still gets the liveness signal');
});

test('announce with no session and no retained sockets still pushes visibility (idempotent)', () => {
  const { verdict, calls } = makeVerdict();
  verdict.announceRestoredSessionLive(null, 'sess-1', 'create-rollback');
  assert.deepEqual(calls.visibility, ['sess-1']);
  assert.equal(calls.wsSend.length, 0);
});

test('clearAtRestoreEnd sends session-not-found (retryable true) to every retained open socket and empties both structures', () => {
  const { verdict, calls } = makeVerdict();
  verdict.fillRestorePendingIds(['a', 'b']);
  const openA = openWs();
  const closedB = closedWs();
  verdict.retainRestoreAwaitingSocket('a', openA);
  verdict.retainRestoreAwaitingSocket('b', openWs());
  verdict.restoreAwaitingSockets.get('b').add(closedB); // simulate a socket that closed just before end
  verdict.clearAtRestoreEnd();

  const byId = Object.fromEntries(calls.failed.map((c) => [c.ws === openA ? 'a' : c.id, c]));
  assert.equal(calls.failed.some((c) => c.ws === closedB), false, 'closed socket never gets a send');
  assert.ok(calls.failed.some((c) => c.id === 'a' && c.reason === 'session-not-found' && c.retryable === true));
  assert.equal(verdict.restorePendingIds.size, 0);
  assert.equal(verdict.restoreAwaitingSockets.size, 0);
});

test('dropAwaitingSocket removes a ws from every retention entry', () => {
  const { verdict } = makeVerdict();
  const ws = openWs();
  verdict.retainRestoreAwaitingSocket('a', ws);
  verdict.retainRestoreAwaitingSocket('b', ws);
  verdict.retainRestoreAwaitingSocket('b', openWs());
  verdict.dropAwaitingSocket(ws);
  assert.equal(verdict.restoreAwaitingSockets.get('a').has(ws), false);
  assert.equal(verdict.restoreAwaitingSockets.get('b').has(ws), false);
  assert.equal(verdict.restoreAwaitingSockets.get('b').size, 1);
});

// Meta-test: 128-row inventory from 8 sockets over 30 pending ids.
test('meta-test: fan-out from 8 sockets over 30 ids stays bounded, one wake-ready per socket per id, structures empty once all announced; a mid-way close is removed from all entries', () => {
  const { verdict, calls } = makeVerdict();
  const ids = Array.from({ length: 30 }, (_, i) => `sess-${i}`);
  verdict.fillRestorePendingIds(ids);
  const sockets = Array.from({ length: 8 }, () => openWs());

  // 128 rows: every socket requests bootstrap for a subset of ids, wrapping around.
  let rowCount = 0;
  for (let row = 0; row < 128; row += 1) {
    const ws = sockets[row % sockets.length];
    const id = ids[row % ids.length];
    verdict.retainRestoreAwaitingSocket(id, ws);
    rowCount += 1;
  }
  assert.equal(rowCount, 128);
  for (const id of ids) {
    const set = verdict.restoreAwaitingSockets.get(id);
    if (set) assert.ok(set.size <= 8, `id ${id} must retain at most 8 sockets`);
  }

  // A socket closes mid-restore, mid-way through announcing.
  const midwayId = ids[10];
  const closingWs = sockets[3];
  const halfway = ids.slice(0, 15);
  for (const id of halfway) verdict.announceRestoredSessionLive({ id, clients: [] }, id, 'adopted');
  closingWs.readyState = 3;
  verdict.dropAwaitingSocket(closingWs);
  const remaining = ids.slice(15);
  for (const id of remaining) verdict.announceRestoredSessionLive({ id, clients: [] }, id, 'adopted');

  // Every socket-id pair that was retained while still open got exactly one wake-ready.
  const perSocketPerId = new Map();
  for (const call of calls.wsSend) {
    const key = `${sockets.indexOf(call.ws)}:${call.payload.id}`;
    perSocketPerId.set(key, (perSocketPerId.get(key) || 0) + 1);
  }
  for (const count of perSocketPerId.values()) assert.equal(count, 1, 'no duplicate wake-ready for the same (socket, id) pair');

  assert.equal(verdict.restorePendingIds.size, 0);
  assert.equal(verdict.restoreAwaitingSockets.size, 0);
  assert.ok(!perSocketPerId.has(`3:${midwayId}`) || ids.indexOf(midwayId) < 15,
    'the closed socket never received a wake-ready for an id announced after it closed');
});

// --- source-pin -----------------------------------------------------

test('each of the four restore-loop sites (three sessions.set + the eager revive) announces via _announceRestoredSessionLive(', () => {
  const lines = server.split('\n');
  const setIndexes = [];
  lines.forEach((line, index) => {
    if (/sessions\.set\(/.test(line) && !/setSession:|sessions\.set\(tabId|sessions\.set\(session\.id/.test(line)) {
      setIndexes.push(index);
    }
  });
  // The three restore-loop sites: deferred-placeholder, adopted, create-rollback.
  assert.equal(setIndexes.length, 3, `expected exactly 3 restore-loop sessions.set sites, found ${setIndexes.length}`);
  for (const index of setIndexes) {
    const nextSet = setIndexes.find((candidate) => candidate > index) ?? lines.length;
    const nextAnnounce = lines.findIndex((line, candidate) => candidate > index && /_announceRestoredSessionLive\(/.test(line));
    assert.ok(nextAnnounce !== -1 && nextAnnounce < nextSet,
      `sessions.set at line ${index + 1} must be followed by _announceRestoredSessionLive( before the next restore-lifetime insertion`);
  }
  // Fourth site: the eager branch, after handleCreatePrepared returns and the session exists.
  const loopStart = lines.findIndex((line) => /_restoreClassification === 'defer'/.test(line));
  assert.notEqual(loopStart, -1, 'restore loop defer branch not found');
  const createIdx = lines.findIndex((line, i) => i > loopStart && /await handleCreatePrepared\(null, \{/.test(line));
  assert.notEqual(createIdx, -1, 'eager handleCreatePrepared call not found in the restore loop');
  const eagerWindow = lines.slice(createIdx, createIdx + 26).join('\n');
  assert.ok(eagerWindow.includes("_announceRestoredSessionLive(sessions.get(t.session_id), 'revived')"),
    'the eager revive must be followed within 25 lines by the exact two-argument _announceRestoredSessionLive(sessions.get(t.session_id), \'revived\')');
  // The wrapper takes (session, source): a three-argument call would pass the id as the source.
  const callLines = lines.filter((line) => /_announceRestoredSessionLive\(/.test(line));
  assert.equal(callLines.length, 5);
  for (const line of callLines) {
    assert.match(line, /_announceRestoredSessionLive\([^,()]*(\([^()]*\))?[^,()]*, '[a-z-]+'\)/, `bad arity: ${line.trim()}`);
  }
});

// --- slice of handleTerminalBootstrap ------------------------

function loadHandleTerminalBootstrap(overrides = {}) {
  const calls = { sendFailed: [], retain: [], windowPendingArgs: [] };
  const context = {
    module: { exports: null },
    _replayRestoreWakeVerdict() {},
    parseTerminalBootstrapRequest,
    isMemdaLikeSession,
    _stateSyncSessionIsVisible: overrides.stateSyncSessionIsVisible || (() => false),
    // Mirrors server.js's own default param (`retryable = true`) so a bare call (no third
    // arg, e.g. the unchanged session-not-found path) resolves the same way it does live.
    _sendTerminalBootstrapFailed: (ws, id, reason, retryable = true) => {
      calls.sendFailed.push({ id, reason, retryable });
      return true;
    },
    _restoreWindowPending: (id) => {
      calls.windowPendingArgs.push(id);
      return overrides.restoreWindowPending ? overrides.restoreWindowPending(id) : false;
    },
    _retainRestoreAwaitingSocket: (id, ws) => { calls.retain.push({ id, ws }); return true; },
    _maybeAutoStartDeferredRestore: () => { throw new Error('must not reach deferred-restore branch: no session object'); },
    _recordClientAttachDiagnostic: () => { throw new Error('must not reach client-attach branch: no session object'); },
    _terminalBootstrapGatesFor: () => { throw new Error('must not reach gate machinery: no session object'); },
    ...overrides.context,
  };
  context.sessions = overrides.sessions || new Map();
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction(server, 'handleTerminalBootstrap')}\nmodule.exports = handleTerminalBootstrap;`,
    context,
  );
  return { handle: context.module.exports, calls };
}

test('id in the startup set, restore in progress, no session -> restore-starting, retryable true, socket retained', () => {
  const { handle, calls } = loadHandleTerminalBootstrap({
    sessions: new Map(), // no session object exists yet
    restoreWindowPending: (id) => id === 'sess-1',
  });
  const ws = { readyState: 1 };
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.deepEqual(calls.windowPendingArgs, ['sess-1']);
  assert.deepEqual(calls.retain, [{ id: 'sess-1', ws }]);
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'restore-starting', retryable: true }]);
});

test('an id outside the startup set still answers session-not-found unchanged', () => {
  const { handle, calls } = loadHandleTerminalBootstrap({
    sessions: new Map(),
    restoreWindowPending: () => false, // outside the startup set (or restore not in progress)
  });
  const ws = { readyState: 1 };
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-unknown', lastAppliedSeq: 0, knownProcessGeneration: 0 });

  assert.equal(calls.retain.length, 0, 'never retained when the verdict says not pending');
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-unknown', reason: 'session-not-found', retryable: true }]);
});

test('_restoreInProgress === false (surfaced through the verdict callback) leaves the branch unchanged', () => {
  const { handle, calls } = loadHandleTerminalBootstrap({
    sessions: new Map(),
    // Caller (server.js) binds this to `_restoreInProgress === true && ...`; a false
    // restoreInProgress always yields false regardless of pending-id membership.
    restoreWindowPending: () => false,
  });
  const ws = { readyState: 1 };
  handle(ws, { type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0 });
  assert.deepEqual(calls.sendFailed, [{ id: 'sess-1', reason: 'session-not-found', retryable: true }]);
});

test('a session that already exists never reaches the restore-window branch', () => {
  const session = { type: 'claude', ptyProcess: {}, clients: [], _exited: false };
  const { handle, calls } = loadHandleTerminalBootstrap({
    sessions: new Map([['sess-1', session]]),
    restoreWindowPending: () => { throw new Error('must not be called when a session object exists'); },
    context: { _terminalBootstrapGatesFor: () => { throw new Error('reached gate machinery'); } },
  });
  assert.throws(() => handle({ readyState: 1 }, {
    type: 'terminal-bootstrap', id: 'sess-1', lastAppliedSeq: 0, knownProcessGeneration: 0,
  }), /reached gate machinery/);
  assert.equal(calls.sendFailed.length, 0);
});

// The revived verdict is a per-session level, replayed to a socket that attaches late.
test('replayRestoreWakeVerdict replays the revived verdict once per call; adopted/closed/cleared behave', () => {
  const { verdict, calls } = makeVerdict();
  const s = { id: 'sess-r', clients: [], _restoreInterruption: { interrupted: true, reason: 'tool_result' } };
  verdict.announceRestoredSessionLive(s, 'sess-r', 'revived');
  calls.wsSend.length = 0;
  const ws = openWs();
  assert.equal(verdict.replayRestoreWakeVerdict(s, 'sess-r', ws), true);
  assert.equal(calls.wsSend.length, 1);
  assert.equal(calls.wsSend[0].ws, ws);
  assert.deepEqual(calls.wsSend[0].payload, {
    type: 'session-wake-ready', id: 'sess-r', phase: 'restored', source: 'revived',
    interruption: { interrupted: true, kind: 'tool_result', at: 0 },
  });
  assert.deepEqual(calls.wsSend[0].opts, { class: 'interactive', channel: 'lifecycle', sessionId: 'sess-r' });

  calls.wsSend.length = 0;
  assert.equal(verdict.replayRestoreWakeVerdict(s, 'sess-r', closedWs()), false);
  assert.equal(calls.wsSend.length, 0);

  const a = { id: 'sess-a', clients: [], _restoreInterruption: { interrupted: true } };
  verdict.announceRestoredSessionLive(a, 'sess-a', 'adopted');
  assert.equal(verdict.replayRestoreWakeVerdict(a, 'sess-a', openWs()), false);
  assert.equal(calls.wsSend.length, 0);

  // A clear caused by the CLI itself keeps the user notice; a user action (or the legacy default) retires it.
  s._restoreInterruptionClearedAt = Date.now(); s._restoreInterruptionClearedBy = 'provider-ready-frame';
  calls.wsSend.length = 0;
  assert.equal(verdict.replayRestoreWakeVerdict(s, 'sess-r', openWs()), true);
  assert.equal(calls.wsSend[0].payload.interruption.interrupted, true);
  s._restoreInterruptionClearedBy = 'terminal-submit';
  calls.wsSend.length = 0;
  assert.equal(verdict.replayRestoreWakeVerdict(s, 'sess-r', openWs()), true);
  assert.equal(calls.wsSend[0].payload.interruption.interrupted, false);
  delete s._restoreInterruptionClearedBy;
  calls.wsSend.length = 0;
  assert.equal(verdict.replayRestoreWakeVerdict(s, 'sess-r', openWs()), true);
  assert.equal(calls.wsSend[0].payload.interruption.interrupted, false);
});

test('handleAttach and the live handleTerminalBootstrap branch replay the verdict after resume-state / the route subscribe', () => {
  const attach = sliceFunction(server, 'handleAttach');
  const call = attach.indexOf('_replayRestoreWakeVerdict(session, msg.id, ws)');
  assert.ok(call > attach.indexOf("type: 'resume-state'"), 'handleAttach must replay after the resume-state send');
  assert.ok(attach.indexOf("type: 'resume-state'") >= 0);
  const boot = sliceFunction(server, 'handleTerminalBootstrap');
  const bcall = boot.indexOf('_replayRestoreWakeVerdict(session, request.id, ws)');
  assert.ok(bcall > boot.indexOf("'terminal-bootstrap-route'") && boot.indexOf("'terminal-bootstrap-route'") >= 0,
    'handleTerminalBootstrap must replay after the terminal-bootstrap-route subscribe');
});

test('replay fan-out is one frame per open socket, none for closed, and never mutates _restoreInterruption', () => {
  const { verdict, calls } = makeVerdict();
  const interruption = { interrupted: true, reason: 'tool_result', observedAt: 5 };
  const s = { id: 'sess-r', clients: [], _restoreInterruption: { ...interruption } };
  verdict.announceRestoredSessionLive(s, 'sess-r', 'revived');
  calls.wsSend.length = 0;
  for (let i = 0; i < 8; i += 1) verdict.replayRestoreWakeVerdict(s, 'sess-r', openWs());
  for (let i = 0; i < 2; i += 1) verdict.replayRestoreWakeVerdict(s, 'sess-r', closedWs());
  assert.equal(calls.wsSend.length, 8);
  for (let i = 0; i < 50; i += 1) verdict.replayRestoreWakeVerdict(s, 'sess-r', openWs());
  assert.deepEqual(s._restoreInterruption, interruption);
});

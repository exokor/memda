'use strict';

// A peer's ONLY link to this process is the CONTROL link THIS process dialed, so the
// restart must do both halves on it that it already does on the browser sockets: announce
// `server-restarting` inside the `notify-clients` measure, then close it 1012/'CTM restart'
// inside `ws-close:start`. Before this change the outbound link received neither, which is exactly how a
// planned restart read as a dead hub.
//
// Moved here (unchanged) from tests/restart-guard.test.js, which is at its 1500-line file cap.
// server/parts/52-restart-guard.js is loaded with `server/state.js` replaced by a stub through
// `require.cache` -- the same sliced harness the wiring block in that file uses. The part
// reads every field off `S` at CALL time, so a plain object is enough.
const { test, after } = require('node:test');
const assert = require('node:assert');

const { summarizeRestartGuard } = require('../lib/restart-guard');

const STATE_PATH = require.resolve('../server/state.js');
after(() => {
  // Leave the module graph the way this file found it.
  delete require.cache[STATE_PATH];
  delete require.cache[require.resolve('../server/parts/52-restart-guard.js')];
});

class HostedPtyAdapter {}
const S = {
  sessions: new Map(),
  _worktreeCreateJobs: new Map(),
  activeCreateIntent: () => null,
  summarizeRestartGuard,
  _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
  sessionHostManager: null,
  hostSurvivalEvidence: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: null }),
  HostedPtyAdapter,
  idleNotifyState: new Map(),
  autoApprovalBuffers: new Map(),
  LEDGER_WAITING_INPUT_GRACE_MS: 30_000,
  RESTORE_INTERRUPTION_STALE_MS: 30 * 60_000,
  _restoreInProgress: false,
  _statusLedgerVerdict: (session, now) => ({
    status: session._verdictStatus || 'running',
    turn: Number.isFinite(session._openTurnAgeMs) ? { open: true, startedAt: now - session._openTurnAgeMs } : null,
  }),
  _ledgerLiveStatus: (_session, verdict) => ({ status: (verdict && verdict.status) || 'idle', reason: '' }),
  _restartLedger: {
    guardApiRestart: () => false,
    requesterFromRequest: (req, extra) => ({ source: 'test', clientId: extra.clientId, sessionId: extra.sessionId }),
    ledgerRestartAttempt: (input) => { S._lastRestartAttempt = input; return { restartId: 'restart-test-ac5' }; },
  },
  _bootBuildSha: 'test-build-sha',
  _restartProfile: { reset() {}, measure: (label, fn) => fn(), measureAsync: async (label, fn) => fn(), current: () => null, summary: () => '' },
  wss: { clients: new Set() },
  closeWebSocketClients: async () => ({}),
  stopAcceptingHttpRequests: async () => ([]),
  runtimeGoalContinuationDispatcher: { close() {} },
  serverConfig: {},
  quiesceRecentlyIdleAnalysisScheduler: () => ({ timedOut: false }),
  sdNotify: { stopping() {} },
  _createTeardownExpiry: () => () => {},
  // The accepted path schedules its teardown 300 ms later; the deadline helper is where the teardown
  // STOPS, so no step runs, nothing exits and no port is touched.
  _withTeardownDeadline: () => new Promise(() => {}),
};
require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
const part = require('../server/parts/52-restart-guard.js');
assert.ok(part._restartGuardSnapshot, 'the part must expose _restartGuardSnapshot');

const makeRes = () => ({
  statusCode: null,
  headers: null,
  body: '',
  writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
  end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
});

test('the restart announces to and closes the outbound control links, exactly like the browsers', async () => {
  const wsOutbound = require('../server/parts/01-ws-outbound');
  const link = require('../lib/remote-machine-link');
  const { makeDeps, FakeBoxSocket, readyLink, BOX } = require('./helpers/remote-machine-link-fixtures');
  const originalSend = wsOutbound._wsSend;
  const originalCloseClients = S.closeWebSocketClients;
  const originalClients = S.wss.clients;
  const { deps } = makeDeps();
  const events = [];
  try {
    link.configure(deps);
    const { socket } = readyLink({ deps });
    socket.readyState = 1; // a real ws client is OPEN here; the fixture predates the field
    const closedWith = [];
    const realClose = socket.close.bind(socket);
    socket.close = (code, reason) => { closedWith.push([code, reason]); realClose(); };

    S.wss.clients = new Set([{ id: 'browser-a' }]);
    S.closeWebSocketClients = async () => ({ closed: 1, terminated: 0, total: 1 });
    wsOutbound._wsSend = (target, payload) => events.push({ kind: 'notice', id: target.id, payload });

    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, res);
    assert.strictEqual(res.statusCode, 200);

    assert.ok(socket.sentTypes().includes('server-restarting'),
      `the control link hears the same notice the browsers do (sent ${JSON.stringify(socket.sentTypes())})`);
    assert.deepStrictEqual(closedWith, [[1012, 'CTM restart']],
      'the control link closes with the service-restart code and the restart reason');
    const row = link.listLinks().find((l) => l.machineInstanceId === BOX);
    assert.ok(row && row.closed === true, 'the closed link is marked so it can never re-dial');
    // The no-reconnect property is that marker, not the close itself: `_dial` and
    // `_scheduleReconnect` both return early on `link.closed`, so even a late socket 'close'
    // starts no dial. (The fixture dials synchronously, so a stray dial would be visible here.)
    const dials = FakeBoxSocket.instances.length;
    socket.emit('close', 1012, 'CTM restart');
    assert.strictEqual(FakeBoxSocket.instances.length, dials, 'a link closed for shutdown never re-dials');
  } finally {
    wsOutbound._wsSend = originalSend;
    S.closeWebSocketClients = originalCloseClients;
    S.wss.clients = originalClients;
    link._resetForTests();
    FakeBoxSocket.reset();
  }
});

// The other door: SIGTERM is a SHUTDOWN, not a restart — the same links close 1012,
// but with reason 'CTM shutdown' and no `server-restarting` frame at all (a peer must not enter
// the planned-restart hold for a process that is simply going away). The call SITE is pinned by
// the source assertion in tests/restart-teardown-profile.test.js; this pins the behaviour of the
// function it calls, because the two reasons are what the box keys its decision on.
test('a shutdown close is 1012/"CTM shutdown" and sends no frame', async () => {
  const link = require('../lib/remote-machine-link');
  const { makeDeps, FakeBoxSocket, readyLink } = require('./helpers/remote-machine-link-fixtures');
  const { deps } = makeDeps();
  try {
    link.configure(deps);
    const { socket } = readyLink({ deps });
    socket.readyState = 1;
    const closedWith = [];
    const realClose = socket.close.bind(socket);
    socket.close = (code, reason) => { closedWith.push([code, reason]); realClose(); };
    const sentBefore = socket.sentTypes().length;

    await link.closeOutboundLinksForShutdown({ code: 1012, reason: 'CTM shutdown' });

    assert.deepStrictEqual(closedWith, [[1012, 'CTM shutdown']]);
    assert.strictEqual(socket.sentTypes().length, sentBefore, 'a shutdown close announces nothing');
  } finally {
    link._resetForTests();
    FakeBoxSocket.reset();
  }
});

'use strict';

// Why. A CTM could crash-loop after a restart. Boot restore replays every
// startup task with NO session row yet, and until this change `_restartGuardSnapshot` saw that window
// as IDLE: `/api/instance/update-gate` answered 200/clear and a non-force `/api/restart/ctm`
// accepted a restart that would abort the boot it was already inside. Restore is invisible work of
// exactly the same shape as a create lease, so it rides the SAME verbatim-append channel
// (lib/restart-guard.js:118) as `{ id: 'boot-restore', kind: 'restore_in_progress' }`.
//
//   Restore + no sessions -> update-gate 409, ok:false, gate:'blocked',
//          reason:'restore_in_progress', restore_in_progress:true, active_sessions:1.
//   non-force /api/restart/ctm -> 409 with the restore error text; ?force=true -> accepted.
//   Restore complete (false) -> responses identical to today.
//   Restore + a create blocker -> the restore blocker is NOT counted as a create; the
//          precedence keeps the existing mixed fallback reason and restore_in_progress stays true.
//
// TIER: unit. `server.js` is far too heavy to boot here (real ports, real workers), so the part is
// loaded with `server/state.js` replaced by a stub through `require.cache`. The part reads every
// field off `S` at request time (never destructures it at module load), so a plain object stub is
// enough: `_restartGuardSnapshot`, `apiInstanceUpdateGate` and the non-force branch of
// `apiRestartCtm` are exercised for real, against the REAL `lib/restart-guard.js`. The force branch
// is driven too, with the teardown it schedules behind it stubbed so nothing exits or touches a
// port. Every field the sync path reads is present below; a missing one fails loudly rather than
// silently passing.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { summarizeRestartGuard } = require('../lib/restart-guard');

const CTM_ROOT = path.join(__dirname, '..');
const STATE_PATH = path.join(CTM_ROOT, 'server', 'state.js');

const RESTORE_ERROR = 'Blocked: CTM is still restoring sessions after boot. Use ?force=true to override, or retry when restore completes.';
const CREATE_ERROR = 'Blocked: a session is being created on this machine (create-intent lease or worktree job). Use ?force=true to override, or retry in a minute.';

// One stub `S` for the whole file, mutated per test -- the real one is a singleton, and the parts
// pulled in transitively capture whichever object was mounted when they first loaded.
function makeStubS() {
  return {
    // read by _restartGuardSnapshot
    sessions: new Map(),
    _worktreeCreateJobs: new Map(),
    activeCreateIntent: () => null,
    summarizeRestartGuard,
    _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
    sessionHostManager: null,
    // The part asks for the survival EVIDENCE, not a boolean. No session is hosted in
    // this file (it pins restore/create blockers), so this is never consulted -- present so a future
    // session-bearing case fails loudly rather than throwing.
    hostSurvivalEvidence: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: null }),
    _restoreInProgress: false,
    // read by the non-force 409 branch of apiRestartCtm
    _restartLedger: {
      guardApiRestart: () => false,
      // The HTTP wrapper builds the ledger requester itself now (restartCtmInProcess never sees
      // `req`), so the stub answers the same shape lib/restart-ledger.js#requesterFromRequest does.
      requesterFromRequest: () => ({ source: 'test' }),
      ledgerRestartAttempt: () => ({ restartId: 'restart-test-1' }),
    },
    _bootBuildSha: 'test-build-sha',
    // read by the accepted (force) path's SYNCHRONOUS prologue. The teardown itself is behind
    // `_withTeardownDeadline`, which never settles here, so none of the async steps run.
    _restartProfile: { reset() {}, measure: (label, fn) => fn(), measureAsync: async (label, fn) => fn(), current: () => null, summary: () => '' },
    wss: { clients: new Set() },
    closeWebSocketClients: async () => ({}),
    stopAcceptingHttpRequests: async () => ([]),
    runtimeGoalContinuationDispatcher: { close() {} },
    serverConfig: {},
    quiesceRecentlyIdleAnalysisScheduler: () => ({ timedOut: false }),
    sdNotify: { stopping() {} },
    // The accepted path schedules its teardown 300 ms later with `setTimeout(...)`. Both arguments
    // are evaluated eagerly, and the deadline helper is where the teardown STOPS: it never settles,
    // so no step runs, nothing exits and no port is touched.
    _createTeardownExpiry: () => () => {},
    _withTeardownDeadline: () => new Promise(() => {}),
  };
}

const S = makeStubS();
require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
const part = require('../server/parts/52-restart-guard.js');
assert.ok(part._restartGuardSnapshot, 'the part must expose _restartGuardSnapshot');

function makeRes() {
  return {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
  };
}
const jsonOf = (res) => JSON.parse(res.body || '{}');
const restoreSnapshots = () => { S._restoreInProgress = true; };
const restoreDone = () => { S._restoreInProgress = false; };

test.afterEach(() => {
  S._restoreInProgress = false;
  S.sessions.clear();
  S._worktreeCreateJobs.clear();
  S.activeCreateIntent = () => null;
});
test.after(() => {
  // Leave the module graph the way this file found it.
  delete require.cache[STATE_PATH];
  delete require.cache[require.resolve('../server/parts/52-restart-guard.js')];
});

test('the restore blocker is appended verbatim, first, and is not a session', () => {
  restoreSnapshots();
  const guard = part._restartGuardSnapshot(Date.now());
  assert.equal(guard.blockingCount, 1);
  assert.equal(guard.totalCount, 0, 'restore is not a session and must not inflate total_sessions');
  assert.equal(guard.restorableCount, 0);
  // The entry keeps its verbatim shape and gains `why` (= its kind) plus the
  // human `why_text` the 409 body, the desktop confirm and the mobile notice render.
  assert.deepEqual(guard.blockers, [{
    id: 'boot-restore', kind: 'restore_in_progress', why: 'restore_in_progress',
    why_text: 'CTM is still restoring sessions after boot',
  }]);

  restoreDone();
  const clear = part._restartGuardSnapshot(Date.now());
  assert.equal(clear.blockingCount, 0, 'restore complete leaves the snapshot exactly as it was before');
  assert.deepEqual(clear.blockers, []);
});

test('update-gate 409s with reason restore_in_progress while restore is the only blocker', async () => {
  restoreSnapshots();
  const res = makeRes();
  await part.apiInstanceUpdateGate({}, res);
  assert.equal(res.statusCode, 409);
  const body = jsonOf(res);
  assert.equal(body.ok, false);
  assert.equal(body.gate, 'blocked');
  assert.equal(body.reason, 'restore_in_progress');
  assert.equal(body.restore_in_progress, true);
  assert.equal(body.active_sessions, 1);
  assert.equal(body.pending_creates, 0, 'the restore blocker must not be counted as a create');
  assert.deepEqual(body.blocking_sessions, [{
    id: 'boot-restore', kind: 'restore_in_progress', why: 'restore_in_progress',
    why_text: 'CTM is still restoring sessions after boot',
  }]);
});

test('non-force restart 409s with the restore error; ?force=true is accepted unchanged', async () => {
  restoreSnapshots();
  const blocked = makeRes();
  await part.apiRestartCtm({ url: '/api/restart/ctm' }, blocked);
  assert.equal(blocked.statusCode, 409);
  const blockedBody = jsonOf(blocked);
  assert.equal(blockedBody.ok, false);
  assert.equal(blockedBody.error, RESTORE_ERROR);
  assert.equal(blockedBody.pending_creates, 0);
  assert.equal(blockedBody.restart_id, 'restart-test-1');

  // ?force=true still takes the accepted branch: the restore blocker is bypassed, not special-cased.
  const forced = makeRes();
  await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, forced);
  assert.equal(forced.statusCode, 200);
  const forcedBody = jsonOf(forced);
  assert.equal(forcedBody.ok, true);
  assert.equal(forcedBody.message, 'CTM server restarting...');
});

test('with restore complete the update gate is today\'s shape plus one additive field', async () => {
  restoreDone();
  const clear = makeRes();
  await part.apiInstanceUpdateGate({}, clear);
  assert.equal(clear.statusCode, 200);
  const clearBody = jsonOf(clear);
  assert.equal(clearBody.restore_in_progress, false, 'the one additive field, false when restore is done');
  delete clearBody.restore_in_progress; // everything else must be exactly today's body
  delete clearBody.restart_gate; // the other additive field
  assert.deepEqual(clearBody, {
    ok: true,
    gate: 'clear',
    reason: 'no_blocking_sessions',
    active_sessions: 0,
    pending_creates: 0,
    blocking_sessions: [],
    restorable_sessions: 0,
    total_sessions: 0,
    required_for: ['ctm-update apply', 'hosted release switch', 'ctm restart'],
  });

  // A create-only gate keeps its own reason and text -- the restore blocker is absent, not renamed.
  S.activeCreateIntent = () => ({ holder: 'fleet-apply' });
  const createGate = makeRes();
  await part.apiInstanceUpdateGate({}, createGate);
  assert.equal(createGate.statusCode, 409);
  const gateBody = jsonOf(createGate);
  assert.equal(gateBody.reason, 'create_in_progress');
  assert.equal(gateBody.restore_in_progress, false);
  assert.equal(gateBody.pending_creates, 1);

  const createRestart = makeRes();
  await part.apiRestartCtm({ url: '/api/restart/ctm' }, createRestart);
  assert.equal(createRestart.statusCode, 409);
  assert.equal(jsonOf(createRestart).error, CREATE_ERROR);
});

test('restore mixed with a create keeps the fallback and still reports restore_in_progress', async () => {
  restoreSnapshots();
  S.activeCreateIntent = () => ({ holder: 'fleet-apply' });
  const res = makeRes();
  await part.apiInstanceUpdateGate({}, res);
  assert.equal(res.statusCode, 409);
  const body = jsonOf(res);
  // precedence: onlyRestore -> 'restore_in_progress', onlyCreates -> 'create_in_progress', else
  // the existing fallback. With two blockers neither is "only", so the fallback reason stands -- and
  // crucially it is NOT 'create_in_progress' (the restore blocker is not a create).
  assert.equal(body.reason, 'active_sessions_would_be_interrupted');
  assert.notEqual(body.reason, 'create_in_progress');
  assert.equal(body.restore_in_progress, true);
  assert.equal(body.active_sessions, 2);
  assert.equal(body.pending_creates, 1);
  assert.deepEqual(body.blocking_sessions.map((b) => b.id), ['boot-restore', 'create-intent']);

  const restart = makeRes();
  await part.apiRestartCtm({ url: '/api/restart/ctm' }, restart);
  assert.equal(restart.statusCode, 409);
  const restartBody = jsonOf(restart);
  assert.notEqual(restartBody.error, RESTORE_ERROR);
  assert.notEqual(restartBody.error, CREATE_ERROR);
  // The mixed-gate 409 names both blockers and WHY each would really be interrupted.
  assert.match(restartBody.error, /^Blocked: 2 sessions would really be interrupted/);
  assert.ok(restartBody.error.includes('boot-restore — CTM is still restoring sessions after boot'), restartBody.error);
  assert.ok(restartBody.error.includes('create-intent — a session is being created'), restartBody.error);
});

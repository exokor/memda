'use strict';

// The owner predicate's unit table. The predicate decides whether a restart request is the owner's from facts the
// server owns -- never from a request label. These tests are UNIT tier: no server, no sockets; the
// ws server and the client lookup are plain objects/functions injected through `deps`, and the REAL
// `classifyDoor` (lib/prompt-origin-runtime.js) is used wherever the door class matters, so the test
// cannot agree with a stubbed door that production would not.

const test = require('node:test');
const assert = require('node:assert/strict');

const { ownerRestartPrincipal, findLiveSocket } = require('../lib/restart-owner');
const { classifyDoor } = require('../lib/prompt-origin-runtime');

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
const OPEN = 1;
const CLOSED = 3;

/** The three auth shapes the door class must distinguish. */
const LOOPBACK_OWNER = { source: 'loopback', authenticated: true, isLoopback: true };
const DEVICE_OWNER = { source: 'device-token', authenticated: true, isLoopback: false };
const SYNC_PEER = { source: 'sync-peer-token' };
const LANE_BEARER = { source: 'lane-token', authenticated: true, isLoopback: true, principal: { kind: 'lane' } };

function liveSocket(clientId, auth, readyState = OPEN) {
  return { clientId, readyState, auth };
}
function wssOf(...sockets) {
  return { clients: new Set(sockets) };
}
/** A request that always fails branch (a), so a test isolates branch (b). */
function reqFor(url, headers = {}) {
  const req = { url, method: 'POST', headers };
  return req;
}
const noOwnerAuth = () => ({ ok: false });

// ── loopback authenticated live socket -> owner_ui (REAL classifyDoor) ────────────────────
test('a loopback authenticated live socket is owner_ui', () => {
  const req = reqFor('/api/restart/ctm?clientId=abc-123');
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('abc-123', LOOPBACK_OWNER)) };
  // The real classifyDoor classes a loopback authenticated socket as the owner door.
  assert.deepEqual(classifyDoor('ws', LOOPBACK_OWNER), { actor: 'owner', source: 'owner_ui' });
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: true, via: 'owner_ui' });
});

// ── unknown clientId / closed socket -> client_not_live ───────────────────────────────────
test('an unknown clientId is client_not_live', () => {
  const req = reqFor('/api/restart/ctm?clientId=does-not-exist');
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('other-id', LOOPBACK_OWNER)) };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'client_not_live' });
});

test('a matching socket that is not OPEN is client_not_live', () => {
  const req = reqFor('/api/restart/ctm?clientId=abc-123');
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('abc-123', LOOPBACK_OWNER, CLOSED)) };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'client_not_live' });
});

test('a missing/empty ws server is client_not_live, never a throw', () => {
  const req = reqFor('/api/restart/ctm?clientId=abc-123');
  assert.deepEqual(ownerRestartPrincipal(req, { ownerAuthOf: noOwnerAuth, wss: null }),
    { owner: false, reason: 'client_not_live' });
  assert.deepEqual(ownerRestartPrincipal(req, { ownerAuthOf: noOwnerAuth, wss: {} }),
    { owner: false, reason: 'client_not_live' });
});

// ── non-owner sockets -> client_not_owner (REAL classifyDoor) ─────────────────────────────
test('a sync-peer-token socket is client_not_owner', () => {
  const req = reqFor('/api/restart/ctm?clientId=peer-1');
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('peer-1', SYNC_PEER)) };
  assert.notEqual(classifyDoor('ws', SYNC_PEER).actor, 'owner');
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'client_not_owner' });
});

test('a loopback-source lane bearer socket is client_not_owner', () => {
  const req = reqFor('/api/restart/ctm?clientId=lane-1');
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('lane-1', LANE_BEARER)) };
  // The loopback SOURCE alone is not the owner door: only source==='loopback' + authenticated +
  // isLoopback is, and this auth's source is 'lane-token'.
  assert.notEqual(classifyDoor('ws', LANE_BEARER).actor, 'owner');
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'client_not_owner' });
});

test('an unauthenticated loopback socket is client_not_owner', () => {
  const req = reqFor('/api/restart/ctm?clientId=loop-2');
  const auth = { source: 'loopback', authenticated: false, isLoopback: true };
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('loop-2', auth)) };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'client_not_owner' });
});

// ── ownerAuthOf.ok carries the owner's proof (no clientId) ────────────────────────────────
test('ownerAuthOf ok:true with no clientId is the owner via its own client label', () => {
  const req = reqFor('/api/restart/ctm');
  assert.deepEqual(ownerRestartPrincipal(req, { ownerAuthOf: () => ({ ok: true, client: 'device' }) }),
    { owner: true, via: 'device' });
});

test('ownerAuthOf client labels pass through unchanged (owner-session, hub:<id>)', () => {
  const req = reqFor('/api/restart/ctm');
  for (const client of ['owner-session', 'hub:remote-1', 'desktop-forward', 'desktop-local']) {
    assert.deepEqual(ownerRestartPrincipal(req, { ownerAuthOf: () => ({ ok: true, client }) }),
      { owner: true, via: client });
  }
});

// ── request labels are never proof ────────────────────────────────────────────────────────
test('X-CTM-Requester / sessionId / ctmAuth labels alone are no_owner_proof', () => {
  const req = {
    url: '/api/restart/ctm?sessionId=sess-1',
    method: 'POST',
    headers: { 'x-ctm-requester': 'me pid=1 tty=/dev/ttys001 session=sess-1' },
    ctmAuth: { source: 'ui' },
  };
  // Even a live owner socket does not help: the request never names its clientId.
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('abc-123', LOOPBACK_OWNER)) };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'no_owner_proof' });
});

// ── a throwing dep fails closed ───────────────────────────────────────────────────────────
test('a throwing ownerAuthOf is owner:false (fail closed)', () => {
  const req = reqFor('/api/restart/ctm?clientId=abc-123');
  const deps = { ownerAuthOf: () => { throw new Error('boom'); }, wss: wssOf(liveSocket('abc-123', LOOPBACK_OWNER)) };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'no_owner_proof' });
});

test('a throwing liveSocketByClientId is owner:false (fail closed)', () => {
  const req = reqFor('/api/restart/ctm?clientId=abc-123');
  const deps = { ownerAuthOf: noOwnerAuth, liveSocketByClientId: () => { throw new Error('boom'); } };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'no_owner_proof' });
});

test('a throwing classifyDoor is owner:false (fail closed)', () => {
  const req = reqFor('/api/restart/ctm?clientId=abc-123');
  const deps = {
    ownerAuthOf: noOwnerAuth,
    liveSocketByClientId: () => liveSocket('abc-123', LOOPBACK_OWNER),
    classifyDoor: () => { throw new Error('boom'); },
  };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: false, reason: 'no_owner_proof' });
});

// ── malformed clientId is treated as absent ──────────────────────────────────────────────────────
test('clientId: malformed values are absent, so no_owner_proof even with an owner socket present', () => {
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('abc-123', LOOPBACK_OWNER)) };
  for (const bad of ['a'.repeat(65), 'abc!def', 'abc def', '', '   ']) {
    const url = `/api/restart/ctm?clientId=${encodeURIComponent(bad)}`;
    assert.deepEqual(ownerRestartPrincipal(reqFor(url), deps), { owner: false, reason: 'no_owner_proof' },
      `clientId=${JSON.stringify(bad)} must be absent`);
  }
});

test('clientId: boundary lengths 1 and 64 are accepted, and surrounding spaces are trimmed', () => {
  const one = 'a';
  const sixtyFour = 'b'.repeat(64);
  assert.deepEqual(ownerRestartPrincipal(reqFor('/api/restart/ctm?clientId=a'),
    { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket(one, LOOPBACK_OWNER)) }),
  { owner: true, via: 'owner_ui' });
  assert.deepEqual(ownerRestartPrincipal(reqFor(`/api/restart/ctm?clientId=${sixtyFour}`),
    { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket(sixtyFour, LOOPBACK_OWNER)) }),
  { owner: true, via: 'owner_ui' });
  assert.deepEqual(ownerRestartPrincipal(reqFor('/api/restart/ctm?clientId=%20abc-123%20'),
    { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('abc-123', LOOPBACK_OWNER)) }),
  { owner: true, via: 'owner_ui' });
});

// ── an unlisted shape: the phone door ────────────────────────────────────────────────────────────
test('unlisted: a non-loopback device-token socket is via owner_phone', () => {
  const req = reqFor('/api/restart/ctm?clientId=phone-1');
  const deps = { ownerAuthOf: noOwnerAuth, wss: wssOf(liveSocket('phone-1', DEVICE_OWNER)) };
  assert.deepEqual(classifyDoor('ws', DEVICE_OWNER), { actor: 'owner', source: 'owner_phone' });
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: true, via: 'owner_phone' });
});

// ── an unlisted shape: the injected liveSocketByClientId path ────────────────────────────────────
test('unlisted: liveSocketByClientId is consulted and its socket is door-classed', () => {
  const seen = [];
  const deps = {
    ownerAuthOf: noOwnerAuth,
    liveSocketByClientId: (id) => { seen.push(id); return id === 'abc-123' ? liveSocket(id, LOOPBACK_OWNER) : null; },
  };
  assert.deepEqual(ownerRestartPrincipal(reqFor('/api/restart/ctm?clientId=abc-123'), deps),
    { owner: true, via: 'owner_ui' });
  assert.deepEqual(seen, ['abc-123']);
});

// ── an unlisted shape: branch (a) wins before any clientId work ──────────────────────────────────
test('unlisted: branch (a) short-circuits -- a liveSocketByClientId that would throw is never called', () => {
  const req = reqFor('/api/restart/ctm?clientId=abc-123');
  const deps = {
    ownerAuthOf: () => ({ ok: true, client: 'owner-session' }),
    liveSocketByClientId: () => { throw new Error('must not be reached'); },
  };
  assert.deepEqual(ownerRestartPrincipal(req, deps), { owner: true, via: 'owner-session' });
});

// ── findLiveSocket: the OPEN-only, first-match scan ──────────────────────────────────────────────
test('findLiveSocket: returns the OPEN socket with the exact id, null otherwise', () => {
  const open = liveSocket('id-2', LOOPBACK_OWNER, OPEN);
  const closed = liveSocket('id-1', LOOPBACK_OWNER, CLOSED);
  const wss = wssOf(closed, open, liveSocket('id-3', LOOPBACK_OWNER, CLOSED));
  assert.equal(findLiveSocket(wss, 'id-2'), open);
  assert.equal(findLiveSocket(wss, 'id-1'), null); // present but closed
  assert.equal(findLiveSocket(wss, 'nope'), null);
  assert.equal(findLiveSocket(null, 'id-2'), null);
  assert.equal(findLiveSocket(undefined, 'id-2'), null);
  assert.equal(findLiveSocket(wss, ''), null);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// The owner DOOR. An owner restart is NEVER refused: it takes the force branch, abandons a running
// backup and overrides every covering hold, recording each on the `requested` ledger row
// (`ownerOverride`, `requester.owner`) and in the 200 body (`owner`, `interrupts`). When the request is
// NOT the owner's, every path/body/status/ledger row is unchanged from HEAD, and a non-owner
// backup/inhibitor refusal now marks its row `guardVerdict.blocked` + `blockedBy` so its receipt reads
// `inhibited` instead of a perpetual `in_progress`.
//
// The harness is the sliced one the restart-guard tests use: `server/state.js` is replaced through
// `require.cache` and the part is loaded against a plain object (booting server.js here would need real
// ports and workers). The session guard is STUBBED (`summarizeRestartGuard`) because what is under test
// is the DOOR's override decision, not the guard's classification (pinned in tests/restart-guard.test.js).
// ══════════════════════════════════════════════════════════════════════════════════════════════════
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const procInfo = require('@memda/shared/platform/proc-info');
const libGuard = require('../lib/restart-guard');
const gateLib = require('../lib/restart-gate');
const ledger = require('../lib/restart-ledger');
const worktrees = require('../lib/api/worktrees');

const STATE_PATH = require.resolve('../server/state.js');
const PART_PATH = require.resolve('../server/parts/52-restart-guard.js');
// This process's own pid + its real start token: the ONE way a registry entry reads `live`.
const SELF_TOKEN = procInfo.readProcessStartTimeSync(process.pid);

let ownerRoot = null;
let registryDir = null;
let ledgerPath = null;
const savedEnv = {};

test.before(() => {
  ownerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-owner-doors-'));
  registryDir = path.join(ownerRoot, 'registry');
  fs.mkdirSync(registryDir, { recursive: true });
  ledgerPath = path.join(ownerRoot, 'restart-ledger.jsonl');
  savedEnv.inhibitorDir = process.env.CTM_RESTART_INHIBITOR_DIR;
  savedEnv.ledgerPath = process.env.CTM_RESTART_LEDGER_PATH;
  process.env.CTM_RESTART_INHIBITOR_DIR = registryDir;
  process.env.CTM_RESTART_LEDGER_PATH = ledgerPath;
});

test.after(() => {
  if (savedEnv.inhibitorDir === undefined) delete process.env.CTM_RESTART_INHIBITOR_DIR;
  else process.env.CTM_RESTART_INHIBITOR_DIR = savedEnv.inhibitorDir;
  if (savedEnv.ledgerPath === undefined) delete process.env.CTM_RESTART_LEDGER_PATH;
  else process.env.CTM_RESTART_LEDGER_PATH = savedEnv.ledgerPath;
  if (ownerRoot) fs.rmSync(ownerRoot, { recursive: true, force: true });
});

let idSeq = 0;
function nextId() {
  idSeq += 1;
  return `inh_${String(idSeq).padStart(16, '0')}`;
}

/** A LIVE registry entry: THIS process's own pid + real start token, so no fixture can drift. */
function entryFor({ id = nextId(), scopes = ['restart'], reason = 'declared work', sessionId = null } = {}) {
  const at = new Date().toISOString();
  return {
    v: 1,
    id,
    scopes,
    reason,
    holder: { pid: process.pid, start_token: SELF_TOKEN, host: 'test-host', cmd: 'test-holder' },
    session_id: sessionId,
    created_at: at,
    renewed_at: at,
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };
}

function writeEntry(entry) {
  fs.writeFileSync(path.join(registryDir, `${entry.id}.json`), `${JSON.stringify(entry)}\n`);
  return entry;
}

function clearRegistry() {
  for (const name of fs.readdirSync(registryDir)) fs.rmSync(path.join(registryDir, name), { force: true });
}

function readLedgerRows() {
  try {
    return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    /* expected: no ledger append has happened yet -- an absent file is "no rows". */
    return [];
  }
}

test.beforeEach(() => {
  clearRegistry();
  fs.rmSync(ledgerPath, { force: true });
});

/** A live owner socket (the REAL classifyDoor classes LOOPBACK_OWNER as `owner_ui`). */
function ownerSocket(clientId = 'owner-1') {
  return { clientId, readyState: OPEN, auth: LOOPBACK_OWNER };
}

function makeState(overrides = {}) {
  const S = {
    sessions: new Map(),
    _worktreeCreateJobs: new Map(),
    activeCreateIntent: () => null,
    summarizeRestartGuard: libGuard.summarizeRestartGuard,
    _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
    sessionHostManager: null,
    hostSurvivalEvidence: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: null }),
    HostedPtyAdapter: class HostedPtyAdapter {},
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
      ledgerRestartAttempt: (input) => { S.lastAttempt = input; return { restartId: 'restart-test-owner' }; },
      appendRestartLedgerEntry: (entry) => { S.appendedEntries.push(entry); return true; },
    },
    lastAttempt: null,
    appendedEntries: [],
    _bootBuildSha: 'test-build-sha',
    _isShuttingDown: false,
    runOnlineDbBackup: null,
    _restartProfile: {
      reset() {}, measure(label, fn) { return fn(); }, measureAsync: async (label, fn) => fn(),
      current: () => null, summary: () => '',
    },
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
    errorSink: { report() {} },
    // A git seam: HEAD == boot sha (buildChange false) and no validation ref. No git process is spawned.
    _validatedBootRunGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'test-build-sha';
      const missing = new Error('unknown revision or path not in the working tree');
      missing.code = 1;
      throw missing;
    },
  };
  Object.assign(S, overrides);
  require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
  // The part may already be cached by an earlier makeState: drop it so THIS stub is the one it resolves.
  delete require.cache[PART_PATH];
  const part = require('../server/parts/52-restart-guard.js');
  return { part, S };
}

function makeRes() {
  return {
    statusCode: null,
    body: '',
    writeHead(code) { this.statusCode = code; return this; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); return this; },
  };
}
const jsonOf = (res) => JSON.parse(res.body || '{}');

/** A stub guard verdict naming ONE session blocker with reason `approval_wait` (the shape of the first owner-press test). */
function approvalGuard() {
  return () => ({
    blockingCount: 1,
    blockers: [{
      id: 'sess-approval', label: 'Approval wait', why: 'approval_wait',
      why_text: libGuard.restartBlockerWhyText('approval_wait'),
    }],
    restorableCount: 0, totalCount: 1,
    preflight: { willAdopt: [], willHandoff: [], willRevive: [] },
  });
}

const BACKUP_STARTED_AT = () => Date.now() - 60_000;
/** A non-expired in-flight backup, as `runOnlineDbBackup.inFlightInfo()` reports it. */
const backupInfoAt = (startedAt) => ({
  startedAt, label: 'daily', budgetMs: 15 * 60 * 1000, deadlineAt: startedAt + 15 * 60 * 1000,
});

const OWNER_URL = '/api/restart/ctm?clientId=owner-1';

test.describe('an owner press is never refused, and every override is recorded', () => {
  test('owner + approval session + live hold + running backup -> 200 naming all three', async () => {
    const hold = writeEntry(entryFor({ reason: 'memory sweep' }));
    const startedAt = BACKUP_STARTED_AT();
    const { part, S } = makeState({
      wss: { clients: new Set([ownerSocket('owner-1')]) },
      summarizeRestartGuard: approvalGuard(),
      runOnlineDbBackup: {
        inFlightInfo: () => backupInfoAt(startedAt),
      },
    });
    const res = makeRes();
    await part.apiRestartCtm({ url: OWNER_URL, method: 'POST', headers: {} }, res);

    assert.equal(res.statusCode, 200, res.body);
    const body = jsonOf(res);
    assert.equal(body.ok, true);
    assert.equal(body.owner, true, 'the 200 says this was the owner');
    // Always all three keys; each names what this press overrode.
    assert.deepEqual(Object.keys(body.interrupts).sort(), ['backup', 'inhibitors', 'sessions']);
    assert.deepEqual(body.interrupts.sessions, [{
      id: 'sess-approval', label: 'Approval wait', why: 'approval_wait',
      why_text: 'waiting for your approval or choice',
    }]);
    assert.deepEqual(body.interrupts.inhibitors, [{ id: hold.id, reason: 'memory sweep' }]);
    assert.deepEqual(body.interrupts.backup, { label: 'daily', started_at: new Date(startedAt).toISOString() });
    assert.equal(S._isShuttingDown, true, 'the restart teardown is scheduled');

    // The licence rides the `requested` row -- ownerOverride + requester.owner, and nothing was refused.
    assert.deepEqual(S.lastAttempt.ownerOverride, {
      via: 'owner_ui', sessions: ['sess-approval'], inhibitors: [hold.id], backup: true,
    });
    assert.deepEqual(S.lastAttempt.requester.owner, { via: 'owner_ui' });
    assert.equal(S.lastAttempt.blockedBy, null, 'an owner attempt refuses nothing');
    assert.equal(S.lastAttempt.force, true, 'the owner takes the force branch');
  });

  test('a quiet box still carries all three interrupts keys (empty arrays / null)', async () => {
    const { part } = makeState({ wss: { clients: new Set([ownerSocket('owner-1')]) } });
    const res = makeRes();
    await part.apiRestartCtm({ url: OWNER_URL, method: 'POST', headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonOf(res).interrupts, { sessions: [], inhibitors: [], backup: null });
  });

  test('the owner licence also rides a Memda restart, and a non-owner Memda restart still refuses', async () => {
    // (1) non-owner: the same live hold refuses 409, exactly as HEAD.
    const nonOwnerHold = writeEntry(entryFor({ scopes: ['memda'], reason: 'memda stage' }));
    configureMemda({});
    const refused = makeRes();
    await worktrees.apiRestartMemda(memdaReq('plain-client'), refused);
    assert.equal(refused.statusCode, 409);
    assert.equal(jsonOf(refused).error, 'restart_inhibited');
    assert.deepEqual(jsonOf(refused).inhibitors.map((row) => row.id), [nonOwnerHold.id]);

    // (2) the owner's identical Memda restart is accepted and the override recorded.
    clearRegistry();
    fs.rmSync(ledgerPath, { force: true });
    const hold = writeEntry(entryFor({ scopes: ['memda'], reason: 'memda stage' }));
    const calls = configureMemda({ owner: true });
    const res = makeRes();
    await worktrees.apiRestartMemda(memdaReq('owner-1'), res);
    assert.equal(calls.length, 1, 'the owner restart reaches the supervisor');
    assert.equal(res.statusCode, null, 'apiRestart owns the response');
    const rows = readLedgerRows();
    assert.deepEqual(rows.map((row) => row.reason), ['memda_restart', 'memda_restart_inhibitor_overridden']);
    assert.deepEqual(rows[1].request.inhibitorsOverridden, [hold.id]);
    assert.deepEqual(rows[1].ownerOverride, { via: 'owner_ui', sessions: [], inhibitors: [hold.id], backup: false });
  });

  test('with NO owner socket the same request is refused, in the door\'s order (backup, hold, sessions)', async () => {
    const hold = writeEntry(entryFor({ reason: 'memory sweep' }));
    const startedAt = BACKUP_STARTED_AT();
    const backupRunner = { inFlightInfo: () => backupInfoAt(startedAt) };
    const sessionGuard = approvalGuard();

    // (1) backup first: all three present, no owner -> the backup block, byte-for-byte its own body.
    const first = makeState({ summarizeRestartGuard: sessionGuard, runOnlineDbBackup: backupRunner });
    const backupRes = makeRes();
    await first.part.apiRestartCtm({ url: '/api/restart/ctm', method: 'POST', headers: {} }, backupRes);
    assert.equal(backupRes.statusCode, 409);
    const backupBody = jsonOf(backupRes);
    assert.deepEqual(Object.keys(backupBody).sort(), ['backup', 'error', 'message', 'ok', 'restart_id', 'retry_after_s']);
    assert.equal(backupBody.error, 'backup_in_progress');
    assert.equal(backupBody.backup.label, 'daily');
    assert.equal(backupBody.backup.started_at, new Date(startedAt).toISOString());
    assert.ok(backupBody.retry_after_s >= 60 && backupBody.retry_after_s <= 3600);

    // (2) hold second: no backup, hold + session -> the hold refusal body.
    const second = makeState({ summarizeRestartGuard: sessionGuard });
    const holdRes = makeRes();
    await second.part.apiRestartCtm({ url: '/api/restart/ctm', method: 'POST', headers: {} }, holdRes);
    assert.equal(holdRes.statusCode, 409);
    const holdBody = jsonOf(holdRes);
    assert.deepEqual(Object.keys(holdBody).sort(), ['build_change', 'error', 'inhibitors', 'message', 'ok', 'restart_id']);
    assert.equal(holdBody.error, 'restart_inhibited');
    assert.equal(holdBody.build_change, false);
    assert.deepEqual(holdBody.inhibitors.map((row) => row.id), [hold.id]);
    assert.ok(!('owner' in holdBody) && !('interrupts' in holdBody), 'a refusal carries no owner vocabulary');

    // (3) sessions third: nothing else -> the session-guard refusal, unchanged but for the new table.
    clearRegistry();
    const third = makeState({ summarizeRestartGuard: sessionGuard });
    const sessRes = makeRes();
    await third.part.apiRestartCtm({ url: '/api/restart/ctm', method: 'POST', headers: {} }, sessRes);
    assert.equal(sessRes.statusCode, 409);
    const sessBody = jsonOf(sessRes);
    assert.deepEqual(Object.keys(sessBody).sort(), [
      'active_sessions', 'blocking_sessions', 'error', 'ok', 'pending_creates',
      'preflight', 'restart_id', 'restorable_sessions', 'total_sessions',
    ]);
    assert.equal(sessBody.active_sessions, 1);
    assert.equal(sessBody.pending_creates, 0);
    assert.match(sessBody.error, /^Blocked: 1 session would really be interrupted/);
    assert.equal(sessBody.restart_id, 'restart-test-owner');
  });

  test('meta-test: for every blocker kind the owner gets 200 (named) and a non-owner gets 409', async () => {
    // The kinds and their order come from the gate's own table, so a new kind cannot be added without
    // this test asking what the owner door does with it.
    assert.deepEqual(gateLib.BLOCKER_ORDER, ['backup_in_progress', 'restart_inhibited', 'active_sessions']);
    const startedAt = Date.now() - 60_000;
    const setup = {
      backup_in_progress: (hold) => ({
        runOnlineDbBackup: {
          inFlightInfo: () => backupInfoAt(startedAt),
        },
        named: (interrupts) => interrupts.backup && interrupts.backup.label === 'daily',
      }),
      restart_inhibited: (hold) => ({
        named: (interrupts) => interrupts.inhibitors.length === 1 && interrupts.inhibitors[0].id === hold.id,
      }),
      active_sessions: () => ({
        summarizeRestartGuard: approvalGuard(),
        named: (interrupts) => interrupts.sessions.length === 1 && interrupts.sessions[0].id === 'sess-approval',
      }),
    };
    for (const code of gateLib.BLOCKER_ORDER) {
      clearRegistry();
      // A covering hold exists ONLY where the kind under test IS the hold: a live hold would shadow
      // the backup/session kinds, because the door checks the hold before the session guard.
      const hold = code === 'restart_inhibited' ? writeEntry(entryFor({ reason: `held by ${code}` })) : null;
      const kind = setup[code](hold);

      const owner = makeState({
        wss: { clients: new Set([ownerSocket('owner-1')]) },
        ...(kind.runOnlineDbBackup ? { runOnlineDbBackup: kind.runOnlineDbBackup } : {}),
        ...(kind.summarizeRestartGuard ? { summarizeRestartGuard: kind.summarizeRestartGuard } : {}),
      });
      const ownerRes = makeRes();
      await owner.part.apiRestartCtm({ url: OWNER_URL, method: 'POST', headers: {} }, ownerRes);
      assert.equal(ownerRes.statusCode, 200, `${code}: the owner is never refused (${ownerRes.body})`);
      assert.equal(jsonOf(ownerRes).owner, true);
      assert.ok(kind.named(jsonOf(ownerRes).interrupts), `${code}: the override is named in interrupts`);

      const nonOwner = makeState({
        ...(kind.runOnlineDbBackup ? { runOnlineDbBackup: kind.runOnlineDbBackup } : {}),
        ...(kind.summarizeRestartGuard ? { summarizeRestartGuard: kind.summarizeRestartGuard } : {}),
      });
      const nonOwnerRes = makeRes();
      await nonOwner.part.apiRestartCtm({ url: '/api/restart/ctm', method: 'POST', headers: {} }, nonOwnerRes);
      assert.equal(nonOwnerRes.statusCode, 409, `${code}: a non-owner is still refused`);
      // The refusal NAMES the door's own kind: the code for the first two, the session-guard message
      // for the third (which carries no `error: code` of its own).
      if (code === 'active_sessions') assert.match(jsonOf(nonOwnerRes).error, /^Blocked:/);
      else assert.equal(jsonOf(nonOwnerRes).error, code);
      assert.ok(!('owner' in jsonOf(nonOwnerRes)), `${code}: no owner vocabulary on a refusal`);
    }
  });

  test('forged owner: a made-up clientId + owner-claiming header/query is never the owner', async () => {
    const hold = writeEntry(entryFor({ reason: 'hold' }));
    const { part, S } = makeState(); // empty wss: the made-up clientId names no live socket
    const res = makeRes();
    await part.apiRestartCtm({
      url: '/api/restart/ctm?clientId=made-up-id&owner=true&force=true',
      method: 'POST',
      headers: { 'x-ctm-restart-requester': 'owner pid=1 tty=none' },
    }, res);
    assert.equal(res.statusCode, 409, 'a label is not a credential');
    assert.equal(jsonOf(res).error, 'restart_inhibited');
    assert.deepEqual(jsonOf(res).inhibitors.map((row) => row.id), [hold.id]);
    assert.equal(S.lastAttempt.ownerOverride, null);
    assert.equal(S.lastAttempt.requester.owner, undefined);
  });

  test('forged owner: a live non-owner socket named by clientId is refused (real classifyDoor)', async () => {
    writeEntry(entryFor({ reason: 'hold' }));
    const peer = { clientId: 'peer-1', readyState: OPEN, auth: SYNC_PEER };
    const { part, S } = makeState({ wss: { clients: new Set([peer]) } });
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?clientId=peer-1', method: 'POST', headers: {} }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(jsonOf(res).error, 'restart_inhibited');
    assert.equal(S.lastAttempt.ownerOverride, null);
  });
});

// ── a refused non-owner attempt is `inhibited` with the refusing guard named ─────
test.describe('a refusal is ledgered blocked with its reason, so its receipt reads `inhibited`', () => {
  function tempLedgerFile(tag) {
    // Rooted at os.tmpdir() on purpose: that is the one mkdtemp form the unit tier accepts
    // (tools/classify-test-tier.js), and the hermetic runner redirects tmpdir per child anyway.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-restart-owner-refusal-${tag}-`));
    return { filePath: path.join(dir, 'restart-ledger.jsonl'), dir };
  }
  function attempt(filePath, input) {
    const prior = process.env.CTM_RESTART_LEDGER_PATH;
    process.env.CTM_RESTART_LEDGER_PATH = filePath;
    try {
      ledger.ledgerRestartAttempt({
        method: 'api', requester: { source: 'test' }, request: null,
        guard: { blockingCount: 0, blockers: [], preflight: null }, force: false, build: 'test-build',
        ...input,
      });
    } finally {
      if (prior === undefined) delete process.env.CTM_RESTART_LEDGER_PATH; else process.env.CTM_RESTART_LEDGER_PATH = prior;
    }
  }

  for (const blockedBy of ['backup', 'inhibitor']) {
    test(`a refused ${blockedBy} attempt is blocked:true/blockedBy:${blockedBy} and receipts as inhibited`, () => {
      const { filePath, dir } = tempLedgerFile(blockedBy);
      try {
        attempt(filePath, { blockedBy });
        const [row] = ledger.readRestartLedgerEntries({ filePath });
        assert.equal(row.guardVerdict.blocked, true, 'a refusal must never stay in_progress');
        assert.equal(row.guardVerdict.blockedBy, blockedBy);
        const [receipt] = ledger.buildRestartReceipts(ledger.readRestartLedgerEntries({ filePath }));
        assert.equal(receipt.verdict, 'inhibited');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('a session-guard refusal keeps its shape plus blockedBy:sessions', () => {
    const { filePath, dir } = tempLedgerFile('sessions');
    try {
      attempt(filePath, { blockedBy: 'sessions', guard: { blockingCount: 1, blockers: [{ id: 's1' }], preflight: null }, force: false });
      const [row] = ledger.readRestartLedgerEntries({ filePath });
      assert.equal(row.guardVerdict.blocked, true);
      assert.equal(row.guardVerdict.blockedBy, 'sessions');
      assert.deepEqual(row.guardVerdict.blockers, [{ id: 's1' }]);
      const [receipt] = ledger.buildRestartReceipts(ledger.readRestartLedgerEntries({ filePath }));
      assert.equal(receipt.verdict, 'inhibited');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an accepted non-owner attempt is byte-for-byte HEAD (no blockedBy, no ownerOverride)', () => {
    const { filePath, dir } = tempLedgerFile('accepted');
    try {
      attempt(filePath, {});
      const [row] = ledger.readRestartLedgerEntries({ filePath });
      assert.equal(row.guardVerdict.blocked, false);
      assert.equal('blockedBy' in row.guardVerdict, false, 'a non-refusal keeps the exact old shape');
      assert.equal('ownerOverride' in row, false);
      assert.equal('owner' in row.requester, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an owner attempt records ownerOverride on the row (and never blockedBy)', () => {
    const { filePath, dir } = tempLedgerFile('owner');
    try {
      attempt(filePath, {
        ownerOverride: { via: 'owner_ui', sessions: ['s1'], inhibitors: ['inh_1'], backup: true },
      });
      const [row] = ledger.readRestartLedgerEntries({ filePath });
      assert.equal(row.guardVerdict.blocked, false);
      assert.equal('blockedBy' in row.guardVerdict, false);
      assert.deepEqual(row.ownerOverride, { via: 'owner_ui', sessions: ['s1'], inhibitors: ['inh_1'], backup: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── the Memda door's own fixtures ─────────────────────────────────────────────────────────
function memdaReq(clientId) {
  return { method: 'POST', url: `/api/restart/memda?clientId=${clientId}`, headers: {}, socket: { remoteAddress: '127.0.0.1' } };
}

/**
 * Configure the Memda door's deps. The pair protocol is BEHIND (so only the inhibitor check can
 * refuse); the supervisor is a spy. The owner seam is ALWAYS wired explicitly (never left to the
 * module's own boot binding) so the test is independent of whatever `S` a prior test happened to bind:
 * `owner:true` proves the owner, `owner:false` is the fail-closed non-owner answer.
 */
function configureMemda({ owner = false } = {}) {
  const calls = [];
  worktrees.configure({
    build: 'test-build-sha',
    bootPairProtocol: 1,
    readPairProtocol: () => ({ ok: true, version: 1 }),
    memdaSupervisor: {
      apiRestart: (...args) => { calls.push(args); },
      getStatusSnapshot: async () => ({ mcpMonitor: { code: { buildHash: 'h', diskBuildHash: 'h', stale: false } } }),
    },
    restartOwnerPrincipal: owner
      ? () => ({ owner: true, via: 'owner_ui' })
      : () => ({ owner: false, reason: 'no_owner_proof' }),
  });
  return calls;
}

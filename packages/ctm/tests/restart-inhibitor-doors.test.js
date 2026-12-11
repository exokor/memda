'use strict';

// EVERY restart door consults the restart-inhibitor registry, and the ONE waiver is
// `override_inhibitors` naming every covering id.
//
// WHY. lib/restart-inhibitors.js is the registry -- a JSON file per declared hold, LIVE iff
// the holder's pid is alive with the same kernel start token and now < expires_at. This file pins the
// admission points that consult it, so a hold can never be silently stepped over:
//   * restartCtmInProcess / apiRestartCtm refuse 409 `restart_inhibited` with the refusal body,
//     record the attempt, and let `?override_inhibitors=<every id>` through; `?force=true` does NOT
//     waive the block (the standard restart command passes it routinely). The self-restart
//     watchdog is a RECOVERY door: it proceeds and ledgers `inhibitor_overridden_by_recovery`
//     instead of converting a wedged box's stall into an outage.
//   * apiRestartMemda runs the same check for scope `memda`, keeping its synchronous
//     no-hold fast path (tests/api-restart-memda-pair-protocol.test.js reads the response straight
//     after the call).
//   * createRestartGate reports blocker code `restart_inhibited` between `backup_in_progress`
//     and `active_sessions`, so /api/instance/update-gate keeps the idle-restart wait polling.
//   * meta-test -- the gate's blocker rows and the door's 409 rows are the same rows, so the two
//     readers can never name different holders.
//
// Tier: unit. No sockets, no child processes, no real CTM/Memda: the CTM door is loaded through the
// same `require.cache` `server/state.js` stub the existing restart-guard tests use, the Memda door's
// supervisor is a spy, and the registry lives in a temp dir (`CTM_RESTART_INHIBITOR_DIR`) set in
// `before()` and restored in `after()` -- `fs.mkdtempSync(path.join(os.tmpdir(), ...))`.
// A LIVE entry is always THIS process's own pid + real kernel start token, so no fixtures and no
// sleeps are needed; every other state (holder gone, reused pid, expired, malformed) is a literal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const libGuard = require('../lib/restart-guard');
const gateLib = require('../lib/restart-gate');
const procInfo = require('@memda/shared/platform/proc-info');
const worktrees = require('../lib/api/worktrees');

const STATE_PATH = require.resolve('../server/state.js');
const PART_PATH = require.resolve('../server/parts/52-restart-guard.js');
const SCRIPT_PATH = require.resolve('../bin/restart-ctm.sh');

// ── the temp registry ─────────────────────────────────────────────────────────────────────
let tempRoot = null;
let registryDir = null;
let ledgerPath = null;
const savedEnv = {};

test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-inhibitor-doors-'));
  registryDir = path.join(tempRoot, 'registry');
  fs.mkdirSync(registryDir, { recursive: true });
  ledgerPath = path.join(tempRoot, 'restart-ledger.jsonl');
  savedEnv.inhibitorDir = process.env.CTM_RESTART_INHIBITOR_DIR;
  savedEnv.ledgerPath = process.env.CTM_RESTART_LEDGER_PATH;
  process.env.CTM_RESTART_INHIBITOR_DIR = registryDir;
  process.env.CTM_RESTART_LEDGER_PATH = ledgerPath;
});

test.after(() => {
  restoreEnv('CTM_RESTART_INHIBITOR_DIR', savedEnv.inhibitorDir);
  restoreEnv('CTM_RESTART_LEDGER_PATH', savedEnv.ledgerPath);
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// This process's own pid + its real start token: the ONE way an entry reads `live`.
const SELF_TOKEN = procInfo.readProcessStartTimeSync(process.pid);
// A pid that is not running here: its start token reads null -> `stale: holder_exit`.
const DEAD_PID = 999999;

let idSeq = 0;
function nextId() {
  idSeq += 1;
  return `inh_${String(idSeq).padStart(16, '0')}`;
}

function entryFor({
  id = nextId(), scopes = ['restart'], reason = 'declared work', sessionId = null,
  pid = process.pid, startToken = SELF_TOKEN, expiresInMs = 60 * 60 * 1000,
} = {}) {
  const at = new Date().toISOString();
  return {
    v: 1,
    id,
    scopes,
    reason,
    holder: { pid, start_token: startToken, host: 'test-host', cmd: 'test-holder' },
    session_id: sessionId,
    created_at: at,
    renewed_at: at,
    expires_at: new Date(Date.now() + expiresInMs).toISOString(),
  };
}

function writeEntry(entry) {
  fs.writeFileSync(path.join(registryDir, `${entry.id}.json`), `${JSON.stringify(entry)}\n`);
  return entry;
}

function writeRaw(name, raw) {
  fs.writeFileSync(path.join(registryDir, name), raw);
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

// ── the CTM door, through the sliced `server/state.js` stub the existing restart-guard tests use ──
// The part reads every field off `S` at CALL time, so a plain object is enough. The accepted path's
// teardown STOPS at `_withTeardownDeadline`, so no step runs, nothing exits and no port is touched.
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
      ledgerRestartAttempt: (input) => { S.lastAttempt = input; return { restartId: 'restart-test-1' }; },
      appendRestartLedgerEntry: (entry) => { S.appendedEntries.push(entry); return true; },
    },
    lastAttempt: null,
    appendedEntries: [],
    _bootBuildSha: 'test-build-sha',
    _isShuttingDown: false,
    _restartProfile: {
      reset() {}, measure: (label, fn) => fn(), measureAsync: async (label, fn) => fn(),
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
    // The git seam: a HEAD that equals `_bootBuildSha` (so buildChange is false) and no
    // `refs/landing/validated/main` (the fresh-install case). No git process is ever spawned.
    gitHead: 'test-build-sha',
    _validatedBootRunGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return S.gitHead;
      const missing = new Error('unknown revision or path not in the working tree');
      missing.code = 1;
      throw missing;
    },
  };
  Object.assign(S, overrides);
  require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
  // Drop the part so THIS stub is the state it resolves `./state` to (each block keeps its own
  // already-captured instance, exactly like tests/restart-guard.test.js).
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

test.beforeEach(() => {
  clearRegistry();
  fs.rmSync(ledgerPath, { force: true });
});

// ── the gate's blocker ─────────────────────────────────────────────────────────────────────
test.describe('restart_gate reports restart_inhibited between backup and sessions', () => {
  const guard = () => ({ blockingCount: 2 });
  const backup = () => ({
    started_at: new Date(Date.now() - 60_000).toISOString(),
    deadline_at: new Date(Date.now() + 60_000).toISOString(),
    retry_after_s: 60,
  });

  test('the order is backup, hold, sessions', () => {
    assert.deepEqual(gateLib.BLOCKER_ORDER, ['backup_in_progress', 'restart_inhibited', 'active_sessions']);
    assert.equal(gateLib.inhibitorsBlocker([]), null);
    assert.equal(gateLib.inhibitorsBlocker(undefined), null);
    const blocker = gateLib.inhibitorsBlocker([{ id: 'inh_x' }]);
    assert.equal(blocker.code, 'restart_inhibited');
    assert.equal(blocker.waiver, 'override_inhibitors', 'force=true is deliberately NOT the waiver');
    assert.deepEqual(blocker.inhibitors, [{ id: 'inh_x' }]);
  });

  test('a live hold lands between the backup and the sessions, and makes the gate not-allowed', async () => {
    const row = libGuard.inhibitorRefusalRow(entryFor({ reason: 'memory sweep' }));
    const gate = gateLib.createRestartGate({
      guardSnapshot: guard, backupInfo: backup, lastReceipt: () => null,
      memdaSkew: () => false, inhibitors: async () => [row],
    });
    const value = await gate.read();
    assert.deepEqual(value.ctm.blockers.map((b) => b.code), [
      'backup_in_progress', 'restart_inhibited', 'active_sessions',
    ]);
    assert.equal(value.ctm.allowed, false);
    const held = value.ctm.blockers.find((b) => b.code === 'restart_inhibited');
    assert.deepEqual(held.inhibitors, [row], 'the gate publishes the SAME rows the door answers with');
    assert.equal(held.waiver, 'override_inhibitors');
    assert.equal(value.memda.allowed, true);
  });

  test('a hold alone blocks, and an unreadable registry reads as "no holds" (the gate is advisory)', async () => {
    const only = gateLib.createRestartGate({
      guardSnapshot: () => ({ blockingCount: 0 }), backupInfo: () => null, lastReceipt: () => null,
      memdaSkew: () => false, inhibitors: async () => [{ id: 'inh_x' }],
    });
    const blocked = await only.read();
    assert.deepEqual(blocked.ctm.blockers.map((b) => b.code), ['restart_inhibited']);
    assert.equal(blocked.ctm.allowed, false);

    // An unreadable registry must never 500 a poll -- the DOOR re-checks, so the
    // advisory gate degrades to the facts it could read.
    const broken = gateLib.createRestartGate({
      guardSnapshot: () => ({ blockingCount: 0 }), backupInfo: () => null, lastReceipt: () => null,
      memdaSkew: () => false, inhibitors: () => { throw new Error('registry unreadable'); },
    });
    const clear = await broken.read();
    assert.deepEqual(clear.ctm.blockers, []);
    assert.equal(clear.ctm.allowed, true);
  });
});

// ── the CTM door ───────────────────────────────────────────────────────────────────────────
test.describe('restartCtmInProcess / apiRestartCtm refuse a declared hold', () => {
  test('a live restart hold refuses 409 restart_inhibited, ledgered, no teardown', async () => {
    const hold = writeEntry(entryFor({ reason: 'memory sweep' }));
    const { part, S } = makeState();
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);

    assert.equal(res.statusCode, 409);
    const body = jsonOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'restart_inhibited');
    assert.equal(body.restart_id, 'restart-test-1');
    assert.equal(body.build_change, false, 'head == boot sha in this harness');
    assert.deepEqual(body.inhibitors.map((row) => row.id), [hold.id]);
    assert.equal(body.inhibitors[0].reason, 'memory sweep');
    assert.equal(body.inhibitors[0].holder.pid, process.pid);
    assert.equal(body.inhibitors[0].holder.token, undefined, 'the holder token is never published');
    assert.match(body.message, /^Restart held by 1 declared job: memory sweep \(pid \d+, until .+Z\)\./);
    assert.match(body.message, new RegExp(`override_inhibitors=${hold.id}`));
    assert.equal(S._isShuttingDown, false, 'a refused restart must not begin teardown');
    assert.ok(S.lastAttempt, 'the refused attempt is still written to the restart ledger');
    assert.equal(S.lastAttempt.request, undefined, 'no override was recorded on a plain refusal');
  });

  test('?force=true does NOT waive a hold', async () => {
    writeEntry(entryFor());
    const { part, S } = makeState();
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, res);
    assert.equal(res.statusCode, 409, 'the standard restart command passes force=true, so it cannot waive');
    assert.equal(jsonOf(res).error, 'restart_inhibited');
    assert.equal(S._isShuttingDown, false);
  });

  test('override_inhibitors naming every covering id waives the hold and records it', async () => {
    const a = writeEntry(entryFor({ reason: 'a' }));
    const b = writeEntry(entryFor({ reason: 'b' }));
    const { part, S } = makeState();
    const res = makeRes();
    await part.apiRestartCtm({ url: `/api/restart/ctm?override_inhibitors=${a.id},${b.id}` }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(jsonOf(res).ok, true);
    assert.equal(S._isShuttingDown, true, 'the restart teardown is scheduled');
    assert.deepEqual(S.lastAttempt.request.inhibitorsOverridden, [a.id, b.id]);
  });

  test('an override naming only ONE of two covering ids is not a waiver', async () => {
    const a = writeEntry(entryFor());
    const b = writeEntry(entryFor());
    const { part, S } = makeState();
    const res = makeRes();
    await part.apiRestartCtm({ url: `/api/restart/ctm?override_inhibitors=${a.id}` }, res);

    assert.equal(res.statusCode, 409);
    const body = jsonOf(res);
    assert.equal(body.error, 'restart_inhibited');
    assert.deepEqual(body.inhibitors.map((row) => row.id).sort(), [a.id, b.id].sort());
    assert.equal(S._isShuttingDown, false);
  });

  test('the self-restart watchdog PROCEEDS and ledgers the override', () => {
    const hold = writeEntry(entryFor({ reason: 'agent worktree build' }));
    const { part, S } = makeState();
    const out = part.restartCtmInProcess({
      reason: 'self-restart:fd_exhausted',
      method: 'self-watchdog',
      requester: { source: 'self-watchdog', pid: process.pid },
      force: true,
    });

    assert.equal(out.accepted, true, 'a wedged box is never refused: refusing would convert a stall into an outage');
    assert.equal(S._isShuttingDown, true);
    const recovery = S.appendedEntries.filter((row) => row.reason === 'inhibitor_overridden_by_recovery');
    assert.equal(recovery.length, 1, 'the override is its own ledger row');
    assert.deepEqual(recovery[0].request.inhibitorsOverridden, [hold.id]);
    assert.equal(recovery[0].force, true);
    assert.equal(recovery[0].restartId, 'restart-test-1');
    assert.deepEqual(S.lastAttempt.request.inhibitorsOverridden, [hold.id], 'and rides the attempt row too');
  });

  test('stale, reused-pid, expired and malformed entries never hold on their own', async () => {
    writeEntry(entryFor({ pid: DEAD_PID, startToken: 'ticks:0' }));              // holder_exit
    writeEntry(entryFor({ pid: process.pid, startToken: 'ticks:someone-else' })); // pid_reused
    writeEntry(entryFor({ expiresInMs: -60_000 }));                              // expired
    writeRaw('broken.json', '{ not json at all');
    const { part } = makeState();
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);
    assert.equal(res.statusCode, 200, 'nothing LIVE holds -> the restart proceeds as before');
  });

  test('a build hold covers only a boot onto a DIFFERENT build', () => {
    const hold = writeEntry(entryFor({ scopes: ['build'], reason: 'build lock' }));
    const { part } = makeState();

    // Same build (prefix compare both ways): the hold does not cover a same-build restart.
    const same = part.restartCtmInProcess({ reason: 'test', method: 'api', headSha: 'test-build-sha' });
    assert.equal(same.accepted, true);

    // A different on-disk HEAD: covering.
    const other = part.restartCtmInProcess({ reason: 'test', method: 'api', headSha: 'deadbeefdeadbeef' });
    assert.equal(other.accepted, false);
    assert.equal(other.status, 409);
    assert.equal(other.body.error, 'restart_inhibited');
    assert.equal(other.body.build_change, true);
    assert.deepEqual(other.body.inhibitors.map((row) => row.id), [hold.id]);

    // A `memda`-scoped hold never covers a CTM restart, and neither does a `restart` hold on a
    // head-less (crash/watchdog) caller -- there buildChange is true, which PROTECTS the reader.
    clearRegistry();
    writeEntry(entryFor({ scopes: ['memda'], reason: 'memda only' }));
    const memdaOnly = part.restartCtmInProcess({ reason: 'test', method: 'api', headSha: 'deadbeefdeadbeef' });
    assert.equal(memdaOnly.accepted, true);
  });

  test('a session-tied CTM hold yields to PROVEN survival, and holds while unproven', async () => {
    const hold = writeEntry(entryFor({ sessionId: 'sess-1', reason: 'session work' }));
    // The hosted-session discriminator lives in 47-refresh-session.js and resolves `./state` ONCE, at
    // module load -- so the current stub class is not the one a freshly-required part sees. Give this
    // test its own discriminator (`!!session.ptyProcess`) and put the real module back afterwards.
    const REFRESH_PATH = require.resolve('../server/parts/47-refresh-session.js');
    const savedRefresh = require.cache[REFRESH_PATH];
    require.cache[REFRESH_PATH] = {
      id: REFRESH_PATH, filename: REFRESH_PATH, loaded: true,
      exports: {
        ...(savedRefresh ? savedRefresh.exports : {}),
        _sessionIsHosted: (session) => !!(session && session.ptyProcess),
      },
    };
    try {
      // The session-tied hold is released by the SAME kernel evidence the session blocker reads
      // (`S.hostSurvivalEvidence`) -- so the door and the session guard can never disagree.
      const hosting = (proven) => {
        const state = makeState({
          hostSurvivalEvidence: () => ({
            proven, why: proven ? 'separate_cgroup' : 'same_cgroup', basis: 'cgroup', hostPid: 4321,
          }),
        });
        state.S.sessions.set('sess-1', {
          id: 'sess-1', label: 'Live agent turn', _verdictStatus: 'stalled',
          ptyProcess: Object.assign(new state.S.HostedPtyAdapter(), { hostPid: 4321 }),
        });
        return state;
      };

      // PROVEN: the held work outlives this restart, so it is not something a restart would interrupt.
      const proven = hosting(true);
      const ok = makeRes();
      await proven.part.apiRestartCtm({ url: '/api/restart/ctm' }, ok);
      assert.equal(ok.statusCode, 200, 'a hold whose host is PROVEN to survive does not cover the restart');
      assert.equal(proven.S._isShuttingDown, true);

      // UNPROVEN: the same hold covers, and the hold still outranks the session block it rides beside.
      const unproven = hosting(false);
      const blocked = makeRes();
      await unproven.part.apiRestartCtm({ url: '/api/restart/ctm' }, blocked);
      assert.equal(blocked.statusCode, 409);
      assert.equal(jsonOf(blocked).error, 'restart_inhibited');
      assert.deepEqual(jsonOf(blocked).inhibitors.map((row) => row.id), [hold.id]);
    } finally {
      if (savedRefresh) require.cache[REFRESH_PATH] = savedRefresh;
      else delete require.cache[REFRESH_PATH];
    }
  });

  test('an invalid registry row is logged once per attempt and named in invalid_entries', async () => {
    writeEntry(entryFor({ reason: 'memory sweep' }));
    writeRaw('broken.json', '{"v":1,"id":"not-an-inhibitor-id"}');
    const { part } = makeState();
    const errors = [];
    const saved = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const first = makeRes();
      await part.apiRestartCtm({ url: '/api/restart/ctm' }, first);
      const second = makeRes();
      await part.apiRestartCtm({ url: '/api/restart/ctm' }, second);

      assert.equal(first.statusCode, 409);
      const body = jsonOf(first);
      assert.equal(body.invalid_entries.length, 1);
      assert.match(body.invalid_entries[0].file, /broken\.json$/);
      assert.match(body.invalid_entries[0].error, /invalid id/);
      const lines = errors.filter((line) => line.includes('inhibitor registry entry invalid'));
      assert.equal(lines.length, 2, 'once per attempt, not once per process');
      assert.match(lines[0], /broken\.json/);
    } finally {
      console.error = saved;
    }
  });

  test('order: the backup block still outranks the hold, and the hold outranks the sessions', async () => {
    writeEntry(entryFor());
    const startedAt = Date.now() - 60_000;
    const inFlight = () => ({
      startedAt, label: 'daily', budgetMs: 15 * 60 * 1000, deadlineAt: startedAt + 15 * 60 * 1000,
    });
    const backupFirst = makeState({ runOnlineDbBackup: { inFlightInfo: inFlight } });
    const blockedByBackup = makeRes();
    await backupFirst.part.apiRestartCtm({ url: '/api/restart/ctm' }, blockedByBackup);
    assert.equal(jsonOf(blockedByBackup).error, 'backup_in_progress', 'the backup block is untouched and first');

    const sessions = makeState();
    sessions.S.sessions.set('plain', {
      id: 'plain', label: 'Non-hosted turn', standupStatus: 'running', _openTurnAgeMs: 30 * 60_000,
    });
    const blockedByHold = makeRes();
    await sessions.part.apiRestartCtm({ url: '/api/restart/ctm' }, blockedByHold);
    assert.equal(jsonOf(blockedByHold).error, 'restart_inhibited', 'the hold precedes the session refusal');
  });
});

// ── wiring: /api/instance/update-gate ───────────────────────────────────────────────────────────
test.describe('/api/instance/update-gate keeps the idle-restart wait waiting', () => {
  test('a live hold blocks the gate with the reason, the holders and the override parameter', async () => {
    const hold = writeEntry(entryFor({ reason: 'memda stage' }));
    const { part } = makeState();
    const res = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, res);

    assert.equal(res.statusCode, 409);
    const body = jsonOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.gate, 'blocked');
    assert.equal(body.reason, 'restart_inhibited');
    assert.equal(body.override_parameter, 'override_inhibitors');
    assert.deepEqual(body.inhibitors.map((row) => row.id), [hold.id]);
    assert.equal(body.active_sessions, 0, 'no session is claimed to be interrupted');
    assert.equal(body.restart_gate.ctm.allowed, false);
    assert.deepEqual(body.restart_gate.ctm.blockers.map((b) => b.code), ['restart_inhibited']);
  });

  test('a clear registry is the unchanged 200 gate, with no inhibitor fields', async () => {
    const { part } = makeState();
    const res = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, res);

    assert.equal(res.statusCode, 200);
    const body = jsonOf(res);
    assert.equal(body.reason, 'no_blocking_sessions');
    assert.equal(body.inhibitors, undefined, 'the field is additive: absent unless a hold is live');
    assert.equal(body.override_parameter, undefined);
  });
});

// ── meta-test ───────────────────────────────────────────────────────────────────────────────
test.describe('the gate and the door name the same holders', () => {
  test('a hold the gate reports is exactly the hold the door refuses', async () => {
    const held = writeEntry(entryFor({ reason: 'long build' }));
    writeEntry(entryFor({ scopes: ['build'], reason: 'build lock' })); // same build -> not covering
    writeRaw('broken.json', 'not json');
    const { part } = makeState();

    const gateValue = await part.readRestartGate();
    const blocker = gateValue.ctm.blockers.find((b) => b.code === 'restart_inhibited');
    assert.ok(blocker, 'the gate reports the hold every planned door polls');
    assert.equal(gateValue.ctm.allowed, false);
    assert.deepEqual(blocker.inhibitors.map((row) => row.id), [held.id]);

    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);
    assert.equal(res.statusCode, 409);
    const body = jsonOf(res);
    assert.deepEqual(body.inhibitors, blocker.inhibitors, 'same rows, same order, same fields');

    // The override the gate names is the override the door honours.
    const overridden = makeRes();
    await part.apiRestartCtm({ url: `/api/restart/ctm?override_inhibitors=${held.id}` }, overridden);
    assert.equal(overridden.statusCode, 200);
  });

  test('a hold declared AFTER the gate read still refuses the POST', async () => {
    const { part } = makeState();
    const read = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, read);
    assert.equal(jsonOf(read).ok, true, 'the gate read saw no hold');

    // The race the rule is about: the hold appears BETWEEN the read and the POST. The door must
    // consult the registry at POST time rather than act on a verdict it read a moment earlier.
    const late = writeEntry(entryFor({ reason: 'declared between read and post' }));
    const post = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, post);
    assert.equal(post.statusCode, 409, 'a stale clear verdict never admits a held restart');
    assert.deepEqual(jsonOf(post).inhibitors.map((row) => row.id), [late.id]);

    // The mirror image: a hold RELEASED between the read and the POST no longer blocks it. A door that
    // cached the earlier verdict would refuse this restart forever.
    const released = makeState();
    writeEntry(entryFor({ reason: 'about to be released' }));
    const heldRead = makeRes();
    await released.part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, heldRead);
    assert.equal(jsonOf(heldRead).ok, false, 'the gate read saw the hold');
    clearRegistry();
    const nowClear = makeRes();
    await released.part.apiRestartCtm({ url: '/api/restart/ctm' }, nowClear);
    assert.equal(nowClear.statusCode, 200, 'the door re-reads: a released hold does not keep blocking');
  });
});

// ── the gate's verdict, seen by the wait that polls it ───────────────────────────────────
// lib/fleet-idle-restart.js is what `fleet-apply`/`fleet-sync` actually run: it polls
// `GET /api/instance/update-gate` until nothing blocks, then POSTs the NON-force restart. The hold's
// only job here is to keep `ok:false` visible so the wait keeps waiting — and to be gone the moment it
// is released. Driven through the module's own seams (`fetchImpl`/`sleepImpl`/`now`): no socket, no
// wall clock, no real CTM.
test.describe('the idle-restart wait waits out a restart_inhibited gate', () => {
  const idle = require('../lib/fleet-idle-restart');
  const TARGET = 'c'.repeat(40);

  /** The exact body apiInstanceUpdateGate serves while a hold is live (blocked, no session claimed). */
  function heldGateBody(id) {
    return {
      ok: false, gate: 'blocked', reason: 'restart_inhibited',
      inhibitors: [{
        id, scopes: ['restart'], reason: 'memda stage',
        holder: { pid: 1, host: 'h', cmd: 'c' }, created_at: '', expires_at: '',
      }],
      override_parameter: 'override_inhibitors',
      restore_in_progress: false, active_sessions: 0, open_turn_only: false, pending_creates: 0,
      blocking_sessions: [], restorable_sessions: 0, total_sessions: 0,
      required_for: ['ctm-update apply', 'hosted release switch', 'ctm restart'],
    };
  }
  const CLEAR_GATE = { status: 200, body: { ok: true, gate: 'clear', reason: 'no_blocking_sessions', active_sessions: 0 } };

  /** A fake CTM surface: the gate answers BLOCKED for the first `releaseAfter` reads, then clear. */
  function fakeCtm({ releaseAfter }) {
    const state = { clock: 0, gateReads: 0, posts: [], probes: 0 };
    const reply = (status, body) => ({ status, json: async () => body });
    const fetchImpl = async (url, options) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/instance/update-gate') {
        state.gateReads += 1;
        return state.gateReads > releaseAfter
          ? reply(CLEAR_GATE.status, CLEAR_GATE.body)
          : reply(409, heldGateBody('inh_ffffffffffffffff'));
      }
      if (parsed.pathname === '/api/restart/ctm') {
        state.posts.push({
          t: state.clock,
          force: parsed.searchParams.get('force'),
          requester: String(((options && options.headers) || {})['X-CTM-Restart-Requester'] || ''),
        });
        return reply(200, { ok: true });
      }
      if (parsed.pathname === '/readyz') {
        state.probes += 1;
        return reply(200, { build: { sha: TARGET } });
      }
      throw new Error(`unexpected request ${parsed.pathname}`);
    };
    return { state, fetchImpl, now: () => state.clock, sleepImpl: async (ms) => { state.clock += ms; } };
  }

  test('a held gate is never posted through, and the restart happens within one poll of the release', async () => {
    const ctm = fakeCtm({ releaseAfter: 2 });
    const result = await idle.waitForIdleAndRestart({
      baseUrl: 'http://127.0.0.1:1', sha: TARGET, fetchImpl: ctm.fetchImpl, sleepImpl: ctm.sleepImpl,
      now: ctm.now, idlePollMs: 15000, idleMaxMs: 3600_000, skipIfAlreadyRunning: false, log: () => {},
    });

    assert.equal(result.status, 'confirmed');
    assert.equal(ctm.state.posts.length, 1, 'exactly one restart, and only after the hold cleared');
    assert.equal(ctm.state.posts[0].t, 30000, 'two idle polls (2 x 15 s) were waited out first');
    assert.equal(ctm.state.posts[0].force, null, 'the wait never forces: a hold is waited out, not overridden');
    assert.match(ctm.state.posts[0].requester, /^fleet-idle-restart /);
  });

  test('a hold that never clears ends as busy_timeout with nothing posted', async () => {
    const ctm = fakeCtm({ releaseAfter: Infinity });
    const result = await idle.waitForIdleAndRestart({
      baseUrl: 'http://127.0.0.1:1', sha: TARGET, fetchImpl: ctm.fetchImpl, sleepImpl: ctm.sleepImpl,
      now: ctm.now, idlePollMs: 15000, idleMaxMs: 45000, skipIfAlreadyRunning: false, log: () => {},
    });

    assert.equal(result.status, 'busy_timeout');
    assert.equal(ctm.state.posts.length, 0, 'a live hold means nothing was posted');
    assert.ok(ctm.state.gateReads >= 3, 'it kept polling rather than giving up on the first blocked read');
  });
});

// ── The NON-BLOCKING relay-last-link warning ───────────────────────────────────────────
// A restart that would cut this box's ONLY live link to the coordinator (a relay the edge is
// refusing new connections on) is NOT refused: the door answers a 409 `restart_needs_ack` confirm,
// and the SAME request with `?ack_warnings=<code>` proceeds. The uplink is read off `S.poolUplink`
// (the handle `startPoolUplinkAtBoot` keeps), so a fake status pins the three facts.
test.describe('apiRestartCtm warns (does not block) when a restart would cut the last relay link', () => {
  const TITLE = 'Restarting may leave this computer offline';
  const DETAIL = 'The relay is refusing new connections and this computer reaches the coordinator only through the relay. After a restart it may not reconnect until the relay accepts connections again.';
  const REFUSAL = { state: 'refusing_new_connections', since: 1_700_000_000_000, kinds: ['relay'] };

  /** A member uplink whose ONE live socket attached on a relay origin, while the edge refuses new connections. */
  const relayOnlyUplink = () => ({
    status: () => ({
      armed: true, state: 'linked', hasCoordinator: true, relayEdge: REFUSAL,
      urls: ['https://edge-member.r.example.test'], candidateKinds: ['relay'],
      dialer: [{ state: 'connected', url: 'wss://edge-member.r.example.test/api/reach/attach' }],
    }),
  });
  /** The same, but the live socket came up on LAN: a restart can reconnect, so no warning. */
  const lanLinkedUplink = () => ({
    status: () => ({
      armed: true, state: 'linked', hasCoordinator: true, relayEdge: REFUSAL,
      urls: ['http://box-a.localhost:3556'], candidateKinds: ['lan'],
      dialer: [{ state: 'connected', url: 'wss://box-a.localhost:3556/api/reach/attach' }],
    }),
  });

  test('WITHOUT an ack the door answers 409 needsAck (the warning), never a block and never a restart', async () => {
    const { part, S } = makeState({ poolUplink: relayOnlyUplink() });
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);

    assert.equal(res.statusCode, 409);
    const body = jsonOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'restart_needs_ack');
    assert.equal(body.needsAck, true);
    assert.equal(body.restart_id, 'restart-test-1');
    assert.deepEqual(body.warnings, [{ code: 'relay_last_link', title: TITLE, detail: DETAIL }]);
    assert.equal(/^Blocked:/.test(String(body.error)), false, 'this is a confirm, not the session block');
    assert.equal(S._isShuttingDown, false, 'nothing was torn down before the ack');
    assert.equal(S.lastAttempt.blockedBy, 'warning_ack', 'the attempt is ledgered as a warning-ack deferral');
    assert.equal(S.lastAttempt.guard.warnings[0].code, 'relay_last_link', 'the warning rides the ledger row');
  });

  test('?ack_warnings=<code> proceeds (the warning is dismissed, not blocked)', async () => {
    const { part, S } = makeState({ poolUplink: relayOnlyUplink() });
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?ack_warnings=relay_last_link' }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(jsonOf(res).ok, true);
    assert.equal(S._isShuttingDown, true, 'the acknowledged restart runs its teardown');
    assert.equal(S.lastAttempt.blockedBy, null, 'an acked warning is not a block');
  });

  test('a DIFFERENT ack code does not waive it — the warn comes back', async () => {
    const { part } = makeState({ poolUplink: relayOnlyUplink() });
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?ack_warnings=some_other_warning' }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(jsonOf(res).error, 'restart_needs_ack');
  });

  test('a live LAN/direct link, or no uplink at all, never warns', async () => {
    const lan = makeState({ poolUplink: lanLinkedUplink() });
    const lanRes = makeRes();
    await lan.part.apiRestartCtm({ url: '/api/restart/ctm' }, lanRes);
    assert.equal(lanRes.statusCode, 200, 'a restartable link does not warn');
    assert.equal(lan.S._isShuttingDown, true);

    const bare = makeState();
    const bareRes = makeRes();
    await bare.part.apiRestartCtm({ url: '/api/restart/ctm' }, bareRes);
    assert.equal(bareRes.statusCode, 200, 'no uplink is "no warning"');
    assert.equal(bareRes.statusCode === 200 && jsonOf(bareRes).ok, true);
  });

  test('the session block still outranks the warning — a real blocker is unchanged, never a warning-ack', async () => {
    const { part, S } = makeState({
      poolUplink: relayOnlyUplink(),
      sessions: new Map([['s1', { id: 's1', label: 'Live agent turn', standupStatus: 'running' }]]),
    });
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);

    assert.equal(res.statusCode, 409);
    const body = jsonOf(res);
    assert.match(String(body.error), /^Blocked:/, 'the session guard keeps precedence over the warning');
    assert.equal(body.needsAck, undefined, 'a real block is not the warning-ack confirm');
    assert.equal(body.active_sessions, 1);
    assert.equal(S.lastAttempt.blockedBy, 'sessions');
    // …and ?force=true still bypasses the session block and then proceeds (the warning is not force-waived).
    const forced = makeState({
      poolUplink: relayOnlyUplink(),
      sessions: new Map([['s1', { id: 's1', label: 'Live agent turn', standupStatus: 'running' }]]),
    });
    const forcedRes = makeRes();
    await forced.part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, forcedRes);
    assert.equal(forcedRes.statusCode, 409, 'force cuts sessions but does NOT acknowledge the warning');
    assert.equal(jsonOf(forcedRes).error, 'restart_needs_ack');
  });

  test('the self-restart watchdog is a RECOVERY door and never waits on the warning', () => {
    const { part, S } = makeState({ poolUplink: relayOnlyUplink() });
    const out = part.restartCtmInProcess({
      reason: 'self-restart:fd_exhausted', method: 'self-watchdog',
      requester: { source: 'self-watchdog', pid: process.pid },
    });
    assert.equal(out.accepted, true, 'a wedged box is never made to wait for an ack');
    assert.equal(S._isShuttingDown, true);
  });

  // An OWNER press is the caller the warning exists for: the owner's own desktop/phone Restart button is
  // authenticated as owner (`ownerRestartPrincipal` -> `{ via }`), so it must READ the warning, not
  // silently skip it. A request is the owner's when it carries a verified owner session (`req.ctmAuth`).
  /** A request shaped as a proven OWNER press (branch (a): the desktop owner session). */
  const ownerReq = (url) => ({
    url,
    headers: {},
    ctmAuth: {
      authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
      principal: { kind: 'owner' }, ownerSessionId: 'owner-session-1', ownerGeneration: 0,
    },
  });

  test('an OWNER press still reads the warning: no ack → 409 needsAck, never silently committed', async () => {
    const { part, S } = makeState({ poolUplink: relayOnlyUplink() });
    const res = makeRes();
    await part.apiRestartCtm(ownerReq('/api/restart/ctm'), res);

    assert.equal(res.statusCode, 409);
    const body = jsonOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'restart_needs_ack', 'an owner press is not exempt from the warning');
    assert.equal(body.needsAck, true);
    assert.deepEqual(body.warnings, [{ code: 'relay_last_link', title: TITLE, detail: DETAIL }]);
    assert.equal(S._isShuttingDown, false, 'nothing was torn down before the owner acknowledged');
    assert.equal(S.lastAttempt.blockedBy, 'warning_ack', 'the owner deferral is ledgered as a warning-ack deferral');
    assert.equal(S.lastAttempt.ownerOverride, null, 'a deferred press overrode nothing and committed nothing');
  });

  test('an OWNER press with ?ack_warnings=<code> proceeds', async () => {
    const { part, S } = makeState({ poolUplink: relayOnlyUplink() });
    const res = makeRes();
    await part.apiRestartCtm(ownerReq('/api/restart/ctm?ack_warnings=relay_last_link'), res);

    assert.equal(res.statusCode, 200);
    assert.equal(jsonOf(res).ok, true);
    assert.equal(S._isShuttingDown, true, 'the acknowledged owner restart runs its teardown');
    assert.equal(S.lastAttempt.blockedBy, null, 'an acked warning is not a block');
  });

  test('an OWNER press overrides a session blocker first, then still confirms the warning', async () => {
    const blocked = makeState({
      poolUplink: relayOnlyUplink(),
      sessions: new Map([['s1', { id: 's1', label: 'Live agent turn', standupStatus: 'running' }]]),
    });
    const blockedRes = makeRes();
    await blocked.part.apiRestartCtm(ownerReq('/api/restart/ctm'), blockedRes);

    assert.equal(blockedRes.statusCode, 409);
    const body = jsonOf(blockedRes);
    assert.equal(body.error, 'restart_needs_ack', 'the owner bypasses the session block but still owes the warning ack');
    assert.equal(/^Blocked:/.test(String(body.error)), false, 'an owner press is never session-blocked');
    assert.equal(body.needsAck, true);
    assert.equal(blocked.S.lastAttempt.blockedBy, 'warning_ack');
    assert.equal(blocked.S.lastAttempt.ownerOverride, null, 'the deferred owner press records no override');

    // …and with the ack the SAME owner press overrides the session (force) and commits.
    const committed = makeState({
      poolUplink: relayOnlyUplink(),
      sessions: new Map([['s1', { id: 's1', label: 'Live agent turn', standupStatus: 'running' }]]),
    });
    const committedRes = makeRes();
    await committed.part.apiRestartCtm(ownerReq('/api/restart/ctm?ack_warnings=relay_last_link'), committedRes);
    assert.equal(committedRes.statusCode, 200, 'the owner override + the ack commits');
    assert.equal(committed.S._isShuttingDown, true);
    assert.equal(committed.S.lastAttempt.ownerOverride.via, 'owner-session');
    assert.deepEqual(committed.S.lastAttempt.ownerOverride.sessions, ['s1'], 'the committed row records the overridden session');
  });
});

// ── the Memda door ────────────────────────────────────────────────────────────────────────
test.describe('apiRestartMemda runs the same check for scope memda', () => {
  function fakeReqRes(url) {
    const req = { method: 'POST', url, headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const res = {
      statusCode: null,
      body: '',
      writeHead(code) { this.statusCode = code; return this; },
      end(body) { this.body = body || ''; return this; },
    };
    return { req, res };
  }

  const SAME_BUILD = { mcpMonitor: { code: { buildHash: 'h', diskBuildHash: 'h', stale: false } } };

  // Configure the route's own deps: the pair protocol is BEHIND (so only the inhibitor check can
  // refuse) and the supervisor is a spy. `calls` counts the actual restarts.
  function configureMemda({ status = SAME_BUILD, survived } = {}) {
    const calls = [];
    worktrees.configure({
      build: 'test-build-sha',
      bootPairProtocol: 1,
      readPairProtocol: () => ({ ok: true, version: 1 }),
      memdaSupervisor: {
        apiRestart: (...args) => { calls.push(args); },
        getStatusSnapshot: async () => {
          if (status === 'unreadable') throw new Error('supervisor status unreadable');
          return status;
        },
      },
      inhibitorSurvivalProven: (sessionId) => (typeof survived === 'function' ? survived(sessionId) === true : false),
    });
    return calls;
  }

  test('a live memda hold refuses 409 restart_inhibited and never restarts Memda', async () => {
    const hold = writeEntry(entryFor({ scopes: ['memda'], reason: 'memda stage' }));
    const calls = configureMemda();
    const { req, res } = fakeReqRes('/api/restart/memda?clientId=test-memda');
    await worktrees.apiRestartMemda(req, res);

    assert.equal(res.statusCode, 409);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'restart_inhibited');
    assert.equal(body.restart_id, null, 'this door writes no attempt receipt');
    assert.equal(body.build_change, false, 'the daemon reports the same build');
    assert.deepEqual(body.inhibitors.map((row) => row.id), [hold.id]);
    assert.match(body.message, new RegExp(`override_inhibitors=${hold.id}`));
    assert.equal(calls.length, 0, 'memdaSupervisor.apiRestart must not be called on a refusal');
    assert.deepEqual(
      readLedgerRows().map((row) => row.reason),
      ['memda_restart', 'memda_restart_refused_inhibited'],
      'the accepted-path row is followed by the refusal, so the ledger never claims a restart that did not happen',
    );
  });

  test('override_inhibitors waives the Memda hold and is ledgered with the requester', async () => {
    const hold = writeEntry(entryFor({ scopes: ['memda'] }));
    const calls = configureMemda();
    const { req, res } = fakeReqRes(`/api/restart/memda?clientId=test-memda&override_inhibitors=${hold.id}`);
    await worktrees.apiRestartMemda(req, res);

    assert.equal(calls.length, 1, 'the supervisor restart is reached');
    assert.equal(res.statusCode, null, 'the handler wrote no response of its own -- apiRestart owns it');
    const rows = readLedgerRows();
    assert.deepEqual(rows.map((row) => row.reason), ['memda_restart', 'memda_restart_inhibitor_overridden']);
    assert.deepEqual(rows[1].request.inhibitorsOverridden, [hold.id]);
  });

  test('a clear registry reaches the supervisor in the SAME tick (the sync fast path is kept)', () => {
    const calls = configureMemda();
    const { req, res } = fakeReqRes('/api/restart/memda?clientId=test-memda');
    // Deliberately NOT awaited: with no live entry there must be no `await` before the supervisor is
    // asked, or tests/api-restart-memda-pair-protocol.test.js's same-tick read would break.
    worktrees.apiRestartMemda(req, res);
    assert.equal(calls.length, 1);
    assert.equal(res.statusCode, null);
  });

  test('a restart-scoped hold never covers a Memda restart', async () => {
    writeEntry(entryFor({ scopes: ['restart'] }));
    const calls = configureMemda();
    const { req, res } = fakeReqRes('/api/restart/memda?clientId=test-memda');
    await worktrees.apiRestartMemda(req, res);
    assert.equal(calls.length, 1);
  });

  test('a session-tied memda hold yields to PROVEN survival, and holds while unproven', async () => {
    writeEntry(entryFor({ scopes: ['memda'], sessionId: 'sess-1', reason: 'agent build' }));

    const proven = configureMemda({ survived: (id) => id === 'sess-1' });
    const first = fakeReqRes('/api/restart/memda?clientId=test-memda');
    await worktrees.apiRestartMemda(first.req, first.res);
    assert.equal(proven.length, 1, 'proven survival releases the hold');
    assert.equal(first.res.statusCode, null);

    const unproven = configureMemda({ survived: () => false });
    const second = fakeReqRes('/api/restart/memda?clientId=test-memda');
    await worktrees.apiRestartMemda(second.req, second.res);
    assert.equal(unproven.length, 0);
    assert.equal(second.res.statusCode, 409);
    assert.equal(JSON.parse(second.res.body).error, 'restart_inhibited');
  });

  test('a build hold covers only when the daemon is on a DIFFERENT tree', async () => {
    writeEntry(entryFor({ scopes: ['build'], reason: 'build lock' }));

    const same = configureMemda();
    const first = fakeReqRes('/api/restart/memda?clientId=test-memda');
    await worktrees.apiRestartMemda(first.req, first.res);
    assert.equal(same.length, 1, 'same build hash -> not covering');

    const differs = configureMemda({ status: { mcpMonitor: { code: { buildHash: 'h', diskBuildHash: 'j', stale: true } } } });
    const second = fakeReqRes('/api/restart/memda?clientId=test-memda');
    await worktrees.apiRestartMemda(second.req, second.res);
    assert.equal(differs.length, 0);
    assert.equal(JSON.parse(second.res.body).build_change, true);

    // An unreadable daemon status is buildChange=true: the protective default, never a skip.
    const unreadable = configureMemda({ status: 'unreadable' });
    const third = fakeReqRes('/api/restart/memda?clientId=test-memda');
    await worktrees.apiRestartMemda(third.req, third.res);
    assert.equal(unreadable.length, 0);
    assert.equal(JSON.parse(third.res.body).error, 'restart_inhibited');
  });
});

// ── shared-classifier parity ─────────────────────────────────────────────────────────────────────
// The doors' own sync reader is gone: both doors now call lib/restart-inhibitors.js#coveringSync, the
// sync twin of #covering, so there is exactly ONE classifier. Its parity test (listSync vs list,
// coveringSync vs covering) lives beside the module it pins, in tests/restart-inhibitors.test.js.

// ── bin/restart-ctm.sh ────────────────────────────────────────────────────────────────────
// The script's own 409 branch is not executable here (it POSTs to a CTM port and the repo's shell
// harness for it lives in tests-integration/, which runs a COPY of the script). What this pins is the
// WIRING: the requester is forwarded, and a 409 `restart_inhibited` prints the door's
// own `message` verbatim and exits before the generic guard output. The end-to-end behaviour was
// verified out of band by driving the real script at a throwaway local server.
test.describe('bin/restart-ctm.sh forwards the requester and prints the refusal verbatim', () => {
  const src = fs.readFileSync(SCRIPT_PATH, 'utf8');

  test('$CTM_RESTART_REQUESTER is used verbatim, and the derived default is unchanged', () => {
    assert.match(src, /if \[\[ -n "\$\{CTM_RESTART_REQUESTER:-\}" \]\]/);
    assert.match(src, /RESTART_REQUESTER_HEADER="\$CTM_RESTART_REQUESTER"/);
    assert.match(src, /RESTART_REQUESTER_HEADER="\$\{USER:-unknown\} pid=\$\$ tty=\$\{_RESTART_REQUESTER_TTY\} session=\$\{CTM_SESSION_ID:-\}"/);
    assert.match(src, /-H "X-CTM-Restart-Requester: \$\{RESTART_REQUESTER_HEADER\}"/);
  });

  test('a 409 restart_inhibited prints the body\'s message and exits before the generic guard output', () => {
    const inhibitorBranch = src.indexOf('"error":"restart_inhibited"');
    const genericBranch = src.indexOf('CTM restart blocked by the guard:');
    assert.ok(inhibitorBranch > 0, 'the script must special-case restart_inhibited');
    assert.ok(genericBranch > 0);
    assert.ok(inhibitorBranch < genericBranch, 'the inhibitor branch runs FIRST');
    assert.match(src, /_print_inhibitor_refusal "\$RESULT"/);
    // The message is the door's own sentence, read out of the JSON body (jq, then node, then raw).
    assert.match(src, /jq -r '\.message \/\/ empty'/);
    assert.match(src, /JSON\.parse\(raw\)\.message/);
  });

  test('a needsAck 409 prints the warnings, asks y/N (or --yes), and re-sends with ack_warnings', () => {
    // The `--yes` flag (non-interactive ack) exists and is parsed.
    assert.match(src, /--yes\) ASSUME_YES=true/);
    // The warning branch keys on the confirm shape, not on a `Blocked:` block, and runs BEFORE the
    // inhibitor branch so a warning 409 is never mistaken for a real refusal.
    const warningBranch = src.indexOf('"needsAck":true');
    const inhibitorBranch = src.indexOf('"error":"restart_inhibited"');
    assert.ok(warningBranch > 0, 'the script must special-case the needs-ack confirm');
    assert.ok(inhibitorBranch > warningBranch, 'the warning confirm is handled before the inhibitor refusal');
    // It prints the server's own warning(s), asks for a y/N unless `--yes`/non-tty, and re-POSTs the
    // SAME url with `ack_warnings=<codes>` — never a force.
    assert.match(src, /_print_restart_warnings "\$RESULT"/);
    assert.match(src, /read -r -p "Restart anyway\? \[y\/N\] "/);
    assert.match(src, /_restart_ack_codes "\$RESULT"/);
    assert.match(src, /ack_warnings=\$\{_RESTART_ACK_CODES\}/);
    assert.match(src, /_print_restart_warnings\(\) \{/, 'the printer reads warnings[] out of the body');
    assert.match(src, /_restart_ack_codes\(\) \{/, 'the ack-code reader reads warnings[].code');
  });
});

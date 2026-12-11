'use strict';

// POST /api/restart/memda
// reads the SAME session gate the CTM door reads, for a NON-owner caller. Today the door restarts
// Memda with no session guard at all (measured: a 200 and a new Memda pid while a working
// session was present), and its ledger rows hard-coded `guardVerdict:{blocked:false}`.
//
// WHAT THIS PINS
//   * a non-owner request with a blocked gate is refused 409 active_sessions_would_be_interrupted and
//     the supervisor is NEVER called (nothing is killed);
//   * `?force=true` runs, and the row carries the real verdict (`blocked:true`) AND `force:true`;
//   * an OWNER request (shared lib/restart-owner.js predicate) always runs, whole, but its row records
//     the real verdict -- so an interrupted session is visible;
//   * `?intent=<id>` is a NON-owner request (the guard still applies); the id is validated against the
//     intent store and used for attribution only;
//   * no row this handler writes says `blocked:false` while the snapshot said blocked.
//
// Tier: unit. No sockets, no child processes, no real CTM/Memda: the supervisor is a spy, the owner
// predicate's deps are injected, the guard snapshot is a fake verdict, and the ledger + intent store
// live in a temp dir (CTM_RESTART_LEDGER_PATH / CTM_RESTART_INHIBITOR_DIR) set in `before()`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const worktrees = require('../lib/api/worktrees');
const { summarizeMemdaRestartGuard, OPEN_TURN_HOLD_MS } = require('../lib/restart-guard');
const { writeIntent, intentPath } = require('../lib/restart-intent');

// The open-turn hold flag is read at CALL time; a test pins it per call and restores the environment
// afterwards (never set at module top level), the same shape restart-guard.test.js uses.
function withHoldFlag(value, fn) {
  const name = 'CTM_RESTART_OPEN_TURN_HOLD';
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

// ── the temp ledger + intent store ───────────────────────────────────────────────────────────────
let tempRoot = null;
let ledgerPath = null;
let registryDir = null;
const savedEnv = {};
const savedConsole = { log: null, error: null, warn: null };

test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-memda-door-guard-'));
  registryDir = path.join(tempRoot, 'registry');
  fs.mkdirSync(registryDir, { recursive: true });
  ledgerPath = path.join(tempRoot, 'restart-ledger.jsonl');
  savedEnv.ledgerPath = process.env.CTM_RESTART_LEDGER_PATH;
  savedEnv.inhibitorDir = process.env.CTM_RESTART_INHIBITOR_DIR;
  process.env.CTM_RESTART_LEDGER_PATH = ledgerPath;
  process.env.CTM_RESTART_INHIBITOR_DIR = registryDir;
  // The ledger appender logs one line per row; keep the runner output clean.
  savedConsole.log = console.log;
  savedConsole.error = console.error;
  savedConsole.warn = console.warn;
  console.log = () => {};
  console.error = () => {};
  console.warn = () => {};
});

test.after(() => {
  console.log = savedConsole.log;
  console.error = savedConsole.error;
  console.warn = savedConsole.warn;
  restoreEnv('CTM_RESTART_LEDGER_PATH', savedEnv.ledgerPath);
  restoreEnv('CTM_RESTART_INHIBITOR_DIR', savedEnv.inhibitorDir);
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
const OPEN = 1;
/** A loopback authenticated socket -- the REAL classifyDoor classes it `actor:'owner'` (restart-owner.test.js). */
const LOOPBACK_OWNER_AUTH = { source: 'loopback', authenticated: true, isLoopback: true };

const BLOCKED_VERDICT = {
  blockingCount: 1,
  blockers: [{ id: 'sess-1', label: 'agent session 1', why: 'open_turn', why_text: 'open turn' }],
  restorableCount: 0,
  totalCount: 1,
};
const IDLE_VERDICT = { blockingCount: 0, blockers: [], restorableCount: 0, totalCount: 0 };

function fakeReqRes(url, headers = {}) {
  const req = { method: 'POST', url, headers, socket: { remoteAddress: '127.0.0.1' } };
  const res = {
    statusCode: null,
    body: '',
    writeHead(code) { this.statusCode = code; return this; },
    end(body) { this.body = body || ''; return this; },
  };
  return { req, res };
}

function readLedgerRows() {
  try {
    return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    /* expected: no ledger append has happened yet -- an absent file is "no rows". */
    return [];
  }
}

function clearLedger() {
  fs.rmSync(ledgerPath, { force: true });
}

/**
 * Configure the route's deps. The supervisor is a spy; the guard snapshot is a literal verdict (or a
 * throwing function to exercise the fail-open seam); the owner predicate's deps are what the test
 * chooses. `readPairProtocol` is kept BEHIND the boot pair protocol so only those paths can refuse.
 */
function configureRoute({
  verdict = IDLE_VERDICT, restartGuardSnapshot, ownerAuthOf = () => ({ ok: false }), wss, liveSocketByClientId,
} = {}) {
  const calls = [];
  worktrees.configure({
    build: 'test-build-sha',
    bootPairProtocol: 1,
    readPairProtocol: () => ({ ok: true, version: 1 }),
    memdaSupervisor: { apiRestart: (...args) => { calls.push(args); } },
    restartGuardSnapshot: restartGuardSnapshot !== undefined
      ? restartGuardSnapshot
      : () => verdict,
    ownerAuthOf,
    wss,
    liveSocketByClientId,
  });
  return calls;
}

/** Write a live-enough intent and return its id (state `restarting` -- no helper-liveness read). */
function writeTestIntent(id) {
  writeIntent({
    v: 1, id, scope: 'all', state: 'restarting', requester: { source: 'owner' },
    created_at: new Date().toISOString(), deadline_at: new Date(Date.now() + 60_000).toISOString(),
    updated_at: new Date().toISOString(), helper: null, last_blockers: [], verdict: null,
  });
  return id;
}

// ── Cases ──────────────────────────────────────────────────────────────────────────────────

test('non-owner + blocked -> 409 active_sessions_would_be_interrupted, supervisor NOT called', async () => {
  clearLedger();
  const calls = configureRoute({ verdict: BLOCKED_VERDICT });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-1');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(res.statusCode, 409, 'a blocked non-owner request is refused');
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'active_sessions_would_be_interrupted');
  assert.deepEqual(body.blockers.map((b) => b.id), ['sess-1'], 'the blockers name the sessions');
  assert.deepEqual(body.blocking_sessions.map((b) => b.id), ['sess-1'], 'the CTM door field name too');
  assert.equal(calls.length, 0, 'memdaSupervisor.apiRestart must not be called on a refusal');

  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart', 'memda_restart_refused_sessions']);
  assert.equal(rows[1].requester.clientId, 'nonowner-1');
  assert.equal(rows[1].force, false);
  assert.equal(rows[1].guardVerdict.blocked, true);
  // No row anywhere says blocked:false while the snapshot said blocked.
  for (const row of rows) assert.equal(row.guardVerdict.blocked, true, `row ${row.reason} must carry the real verdict`);
});

test('non-owner + idle -> supervisor called exactly once', async () => {
  clearLedger();
  const calls = configureRoute({ verdict: IDLE_VERDICT });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-2');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'an idle gate reaches the supervisor');
  assert.equal(res.statusCode, null, 'the handler wrote no response of its own -- apiRestart owns it');
  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart']);
  assert.equal(rows[0].guardVerdict.blocked, false);
});

test('non-owner + blocked + force=true -> runs, and the row shows blocked:true AND force:true', async () => {
  clearLedger();
  const calls = configureRoute({ verdict: BLOCKED_VERDICT });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-3&force=true');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'force waives the session block');
  assert.equal(res.statusCode, null);
  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart']);
  assert.equal(rows[0].force, true, 'the row records the force');
  assert.equal(rows[0].guardVerdict.blocked, true, '...and the real verdict it waived');
});

test('owner (ownerAuthOf ok) + blocked -> runs, and the row shows the real blocked:true', async () => {
  clearLedger();
  const calls = configureRoute({ verdict: BLOCKED_VERDICT, ownerAuthOf: () => ({ ok: true, client: 'desktop-local' }) });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=owner-1');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'an owner restart always runs, whole');
  assert.equal(res.statusCode, null);
  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart']);
  assert.equal(rows[0].guardVerdict.blocked, true, 'the owner row records the real verdict (warning is visible)');
  assert.equal(rows[0].force, false);
});

test('owner via a live owner socket clientId -> runs', async () => {
  clearLedger();
  const wss = { clients: new Set([{ clientId: 'owner-sock', readyState: OPEN, auth: LOOPBACK_OWNER_AUTH }]) };
  const calls = configureRoute({ verdict: BLOCKED_VERDICT, wss });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=owner-sock');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'a live owner-classed socket is the owner');
  assert.equal(res.statusCode, null);
  assert.equal(readLedgerRows()[0].guardVerdict.blocked, true);
});

test('a made-up clientId naming no live socket is a NON-owner -> 409 when blocked', async () => {
  clearLedger();
  const wss = { clients: new Set([{ clientId: 'owner-sock', readyState: OPEN, auth: LOOPBACK_OWNER_AUTH }]) };
  const calls = configureRoute({ verdict: BLOCKED_VERDICT, wss });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=made-up-id');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 0, 'a label the server never minted is never proof');
  assert.equal(res.statusCode, 409);
  assert.equal(JSON.parse(res.body).code, 'active_sessions_would_be_interrupted');
});

test('?intent=<id>, blocked -> 409; the id is recorded for attribution', async () => {
  clearLedger();
  const id = writeTestIntent('rint_0123456789abcdef');
  assert.equal(intentPath(), path.join(path.dirname(registryDir), `restart-intent-${path.basename(registryDir)}.json`));
  const calls = configureRoute({ verdict: BLOCKED_VERDICT });
  const { req, res } = fakeReqRes(`/api/restart/memda?clientId=helper-1&intent=${id}`);
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 0, 'an intent does NOT waive the session guard');
  assert.equal(res.statusCode, 409);
  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart', 'memda_restart_refused_sessions']);
  for (const row of rows) assert.equal(row.request.intentId, id, 'the row names the intent');
});

test('?intent=<id>, idle -> runs, and the ledger row names the intent', async () => {
  clearLedger();
  const id = writeTestIntent('rint_fedcba9876543210');
  const calls = configureRoute({ verdict: IDLE_VERDICT });
  const { req, res } = fakeReqRes(`/api/restart/memda?clientId=helper-2&intent=${id}`);
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1);
  assert.equal(res.statusCode, null);
  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart']);
  assert.equal(rows[0].request.intentId, id);
});

// ── extra shapes (the pinned cases above are not exhaustive) ─────────────────────────────────────

test('a made-up ?intent id that names no live intent is dropped, not recorded', async () => {
  clearLedger();
  const calls = configureRoute({ verdict: IDLE_VERDICT });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=helper-3&intent=rint_0000000000000000');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'attribution validation never blocks the restart');
  const rows = readLedgerRows();
  assert.equal(rows[0].request, undefined, 'a value the store does not own is not written to the ledger');
});

test('a throwing snapshot FAILS OPEN (the door must not refuse on a seam it could not read)', async () => {
  clearLedger();
  const calls = configureRoute({
    restartGuardSnapshot: () => { throw new Error('snapshot exploded'); },
  });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-4');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'an unreadable verdict never blocks');
  assert.equal(res.statusCode, null);
  assert.equal(readLedgerRows()[0].guardVerdict.blocked, false);
});

test('an absent snapshot dep keeps the pre-guard contract (nothing refused) and still writes a real row', async () => {
  clearLedger();
  const calls = configureRoute({ restartGuardSnapshot: undefined });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-5');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'a caller that wired no snapshot is not refused');
  assert.equal(res.statusCode, null);
  assert.equal(readLedgerRows()[0].guardVerdict.blocked, false);
});

// ── A claimed owner label is never proof ──────────────────────────────────────────────────

test('X-CTM-Restart-Requester: owner, no owner auth, blocked -> 409 and the supervisor is NOT called', async () => {
  clearLedger();
  // The header CLAIMS the owner (`owner`), but there is no owner auth and no live owner socket, so
  // lib/restart-owner.js classes the caller an agent. The blocked session gate must still refuse it.
  const calls = configureRoute({ verdict: BLOCKED_VERDICT });
  const { req, res } = fakeReqRes('/api/restart/memda', { 'x-ctm-restart-requester': 'owner' });
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 0, 'a claimed owner label is not proof; nothing is killed');
  assert.equal(res.statusCode, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'active_sessions_would_be_interrupted');
  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart', 'memda_restart_refused_sessions']);
  assert.equal(rows[0].requester.raw, 'owner', 'the claimed label is recorded for attribution');
  for (const row of rows) assert.equal(row.guardVerdict.blocked, true);
});

test('an unattributed request is refused by the existing requester guard, before the supervisor', async () => {
  clearLedger();
  const calls = configureRoute({ verdict: BLOCKED_VERDICT });
  const { req, res } = fakeReqRes('/api/restart/memda');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 0);
  assert.equal(res.statusCode, 409);
  assert.equal(JSON.parse(res.body).error, 'restart_requester_required');
  // The row is written by lib/restart-ledger.js#guardApiRestart (out of scope here); it is the
  // unattributed-refusal row, never the session row this door computes.
  assert.deepEqual(readLedgerRows().map((r) => r.reason), ['restart_requester_required']);
});

// ── the Memda door's OWN verdict ─────────────────────────────────────────────────────────────────
// A Memda-only restart stops and respawns NO CTM session process, so the CTM door's reasons (a waiting
// prompt, a revive, a create, a boot restore, a CTM host whose survival is unproven) do not apply to
// it. The door asks its snapshot for the Memda purpose (`purpose:'memda'`), which production dispatches
// to lib/restart-guard.js#summarizeMemdaRestartGuard -- only a RUNNING turn (which may be mid a Memda
// tool call) is refused.

test('the door asks the snapshot for the Memda-only verdict (purpose:memda)', async () => {
  clearLedger();
  const seen = [];
  const calls = configureRoute({
    restartGuardSnapshot: (opts) => { seen.push(opts); return IDLE_VERDICT; },
  });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-purpose');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'the door reached the supervisor');
  assert.equal(seen.length, 1, 'the door read the snapshot exactly once');
  assert.equal(seen[0].purpose, 'memda', 'the door must ask for the Memda-only verdict, never the CTM one');
});

test('waiting prompts (proven host AND unproven host) do NOT block the Memda door', async () => {
  clearLedger();
  // Wire the REAL Memda summarizer, exactly as server/parts/52-restart-guard.js dispatches it. If the
  // door wrongly read the CTM verdict instead, BLOCKED_VERDICT would refuse this request.
  const sessions = [
    { id: 'wait-proven', label: 'Approval (host survives)', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' },
    { id: 'wait-unproven', label: 'Approval (host unknown)', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' },
  ];
  const calls = configureRoute({
    restartGuardSnapshot: (opts) => (opts && opts.purpose === 'memda'
      ? summarizeMemdaRestartGuard(sessions, { statusForSession: (s) => s.standupStatus })
      : BLOCKED_VERDICT),
  });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-waits');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(res.statusCode, null, 'two waiting prompts are not a reason to refuse a Memda restart');
  assert.equal(calls.length, 1, 'the Memda restart runs');
  assert.equal(readLedgerRows()[0].guardVerdict.blocked, false);
});

test('a RUNNING turn still blocks the Memda door, with the Memda why_text and the CTM 409 shape', async () => {
  clearLedger();
  const sessions = [{ id: 'running-1', label: 'Live turn', standupStatus: 'running' }];
  const calls = configureRoute({
    restartGuardSnapshot: (opts) => summarizeMemdaRestartGuard(sessions,
      opts && opts.purpose === 'memda' ? { statusForSession: (s) => s.standupStatus } : {}),
  });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-running');
  await worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 0, 'a running turn refuses a non-owner Memda restart; nothing is killed');
  assert.equal(res.statusCode, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'active_sessions_would_be_interrupted');
  assert.deepEqual(body.blockers.map((b) => b.id), ['running-1']);
  assert.equal(body.blockers[0].why, 'memda_running_turn');
  assert.equal(body.blockers[0].why_text, 'running a turn that may be using Memda right now');
  assert.deepEqual(body.blocking_sessions.map((b) => b.id), ['running-1'], 'the CTM-door field name is kept');
  const rows = readLedgerRows();
  assert.deepEqual(rows.map((r) => r.reason), ['memda_restart', 'memda_restart_refused_sessions']);
  assert.equal(rows[1].guardVerdict.blocked, true);
});

test('configureRestartDoor (the boot wiring in server/init/14.js) arms the guard after configure()', async () => {
  clearLedger();
  const calls = configureRoute({ restartGuardSnapshot: null });
  worktrees.configureRestartDoor({ restartGuardSnapshot: () => BLOCKED_VERDICT, wss: undefined });
  const { req, res } = fakeReqRes('/api/restart/memda?clientId=nonowner-wired');
  await worktrees.apiRestartMemda(req, res);
  assert.equal(res.statusCode, 409, 'the seam set by configureRestartDoor refuses a blocked non-owner');
  assert.equal(calls.length, 0, 'nothing restarted');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '14.js'), 'utf8');
  assert.match(src, /S\.worktreesApi\.configureRestartDoor\(\{\s*restartGuardSnapshot: \(opts\) => restartGuard\._restartGuardSnapshot\(Date\.now\(\), opts\), wss: S\.wss \}\)/,
    'production wires the CTM door snapshot and S.wss through configureRestartDoor');
});

// ── the Memda summarizer itself (the door's own verdict, lib/restart-guard.js) ────────────────────
// POST /api/restart/memda restarts Memda alone -- it stops and respawns no CTM session process, so the
// CTM door's reasons (an approval/choice prompt, a revive, a pending create, a boot restore, a CTM host
// whose survival is unproven) do NOT apply to it. The one thing it can really interrupt is a session
// whose turn is RUNNING right now (that turn may be mid a Memda tool call), or a young OPEN turn. A
// waiting prompt on a PROVEN -- or even an UNPROVEN -- host is carried: the pty host is untouched by a
// Memda restart, so the prompt stays on its screen and input still reaches it. A `waiting_input` session
// is exempt even from the young-open-turn hold -- its turn is parked on the prompt, not mid a call.
test.describe('summarizeMemdaRestartGuard (the Memda door verdict)', () => {
  test('does NOT block on a waiting prompt, whether its host survival is proven or unproven', () => {
    const sessions = [
      { id: 'proven', label: 'Approval on a proven host', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' },
      { id: 'unproven', label: 'Approval on an unproven host', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' },
    ];
    const result = summarizeMemdaRestartGuard(sessions, { statusForSession: (s) => s.standupStatus });
    assert.strictEqual(result.blockingCount, 0, 'a Memda restart never holds a waiting prompt');
    assert.deepStrictEqual(result.restorable.map((s) => s.id), ['proven', 'unproven']);
  });

  test('blocks a session whose turn is RUNNING, naming why_text for the Memda door', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const result = summarizeMemdaRestartGuard(
      [{ id, label: 'Live agent turn', standupStatus: 'running' }],
      { statusForSession: (s) => s.standupStatus },
    );
    assert.strictEqual(result.blockingCount, 1);
    assert.strictEqual(result.blockers[0].why, 'memda_running_turn');
    assert.strictEqual(result.blockers[0].why_text, 'running a turn that may be using Memda right now');
    assert.strictEqual(result.blockers[0].survival, undefined, 'the Memda verdict has no survival axis');
  });

  test('blocks a session with a young OPEN turn, and carries one past the hold', () => {
    const sessions = [
      { id: 'young', label: 'Just started', standupStatus: 'stalled' },
      { id: 'old', label: 'Long turn', standupStatus: 'stalled' },
    ];
    const result = withHoldFlag(undefined, () => summarizeMemdaRestartGuard(sessions, {
      statusForSession: (s) => s.standupStatus,
      openTurnAgeMs: (s) => (s.id === 'young' ? 30_000 : OPEN_TURN_HOLD_MS + 1),
    }));
    assert.deepStrictEqual(result.blockers.map((b) => b.id), ['young']);
    assert.strictEqual(result.blockers[0].why, 'open_turn');
    assert.strictEqual(result.blockers[0].why_text, 'would be interrupted');
    assert.deepStrictEqual(result.restorable.map((s) => s.id), ['old']);
  });

  test('a waiting_input session is EXEMPT from the young-open-turn hold: its turn is parked on a prompt, not mid a Memda call', () => {
    // `_standupLiveStatusForSession` returns the exact string 'waiting_input' for a session parked on a
    // prompt, and `normalizeStatus` keeps it verbatim, so the exemption keys on that status word.
    const sessions = [
      { id: 'waiting', label: 'Approval prompt', standupStatus: 'waiting_input' },
      // the SAME young age on a RUNNING turn is still held -- that turn may be mid a Memda tool call.
      { id: 'running', label: 'Live turn', standupStatus: 'running' },
    ];
    const result = withHoldFlag(undefined, () => summarizeMemdaRestartGuard(sessions, {
      statusForSession: (s) => s.standupStatus,
      openTurnAgeMs: () => 30_000, // younger than OPEN_TURN_HOLD_MS for BOTH sessions
    }));
    assert.deepStrictEqual(result.blockers.map((b) => b.id), ['running'], 'the waiting prompt is carried; the running young turn is held');
    assert.strictEqual(result.blockers[0].why, 'memda_running_turn');
    assert.deepStrictEqual(result.restorable.map((s) => s.id), ['waiting']);
    assert.strictEqual(result.restorable[0].status, 'waiting_input');
  });

  test('is total: empty/absent input yields zero counts and never throws', () => {
    for (const input of [[], undefined, null]) {
      const result = summarizeMemdaRestartGuard(input);
      assert.strictEqual(result.totalCount, 0);
      assert.strictEqual(result.blockingCount, 0);
      assert.deepStrictEqual(result.blockers, []);
    }
  });
});

'use strict';

// `_markServerSessionTurnClosed` is called while a request is being served, and its fire-and-forget
// fan-out — `_scheduleBranchRecheck`, `queueEngine.wake`, `void _autoDriveBlockedSubmissions` and
// `_scheduleSmartRoutingSummaryRefresh` — used to inherit the request's AsyncLocalStorage zone. None
// of it feeds the response, yet two of those calls run main-DB reads:
//   B  remoteRelayStore.listUndeliveredRetryableSubmissions  (_autoDriveBlockedSubmissions)
//   C  _tableExists → SELECT ? FROM sqlite_master …          (smart-routing summary probe)
//   D  _getSmartRoutingSummaryFingerprint → conversation_text_items_…
// On the primary (CTM_MAIN_DB_REQUEST_MODE=throw) each threw CTM_MAIN_DB_REQUEST_FORBIDDEN and a
// catch swallowed it, so the auto-drive / summary refresh silently did nothing. The change wraps the four
// calls in exactly one `_mainDbCensus.runOutsideRequestZone(...)`, each keeping its own try/catch.
//
// This file has three proofs.
//
//  1. The real server, in throw mode (tests/helpers/request-zone-server.js), serves the
//    localhost-only Claude Stop hook — a genuine request-reachable caller of
//    `_markServerSessionTurnClosed`. The test asserts the turn really closed, that the request
//    answered 200, and that the request-zone violation ring holds no B/C/D statement (and no entry
//    at all) for that route.
//
//    MEASURED LIMIT: this route CANNOT be shown red on the unmodified server.js.
//    `lib/api/ingress.js:19-31` `collectJsonBody` reads the body with raw `req.on('data')` /
//    `req.on('end')` callbacks, so the hook handler — and therefore the whole turn-close fan-out —
//    executes in the socket's async context, outside the AsyncLocalStorage store
//    `runInRequestZone` installs. Probe (this repo's node): inside the request handler
//    `als.getStore()` is the zone; inside a `req.on('end')` callback it is `undefined`. So the
//    Stop hook closes a real turn with zero ring entries both before and after. Proof 1 is
//    therefore a conformance pin on that route, not the red-before-green witness.
//
//  2 (behavioural). The real `lib/main-db-census`, in this process: a guarded main-DB op
//    deferred with `setImmediate` — the exact shape of `_autoDriveBlockedSubmissions`
//    (`server.js:13594` yields one tick before its reads) — is refused while the caller is inside
//    `runInRequestZone`, and permitted once the fan-out exits the zone with
//    `runOutsideRequestZone`. This is the mechanism the fix relies on, executed, not asserted in prose.
//
//  3 (structural). `_markServerSessionTurnClosed`'s real source (tests/helpers/source-slice.js):
//    the four fan-out calls sit inside exactly one `runOutsideRequestZone(() => { … })`, each with
//    its own `try { … } catch`, and nothing before the wrapper moved. This is the red-before-green
//    witness: it fails on the unmodified server.js and passes once lands.
//
// The turn-close path needs a session whose lifecycle `_sessionSupportsActiveTurnLifecycle`
// supports: it early-returns for the helper's `node -e` session (agentType 'shell'). So this file
// creates a claude-typed session from a hermetic throwaway fixture binary (a shell script named
// `claude` that just keeps the event loop alive) — under os.tmpdir(), i.e. a trusted fixture root
// for lib/hermetic-agent-launch-guard.js, so no live agent CLI is ever launched.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRequestZoneServer } = require('../tests/helpers/request-zone-server');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { testFetch } = require('../../../tools/test-http');
const { waitFor } = require('../../../tools/wait-for');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
// Proof 2 arms the real census module in THIS process. Point its persisted ring at a scratch file
// (and assert it took) so a violation can never be written to the primary's
// <data-dir>/db-census-violations.json.
const SCRATCH_RING = path.join(os.tmpdir(), `ctm-rz-fx3-ring-${process.pid}.json`);
const PRIOR_ENV = {};

const zone = createRequestZoneServer();
let agentBinDir = null;
let agentBin = null;
let census = null;

before(async () => {
  // Env set here, restored in after() — and set BEFORE the first require of the census
  // module so its load-time REQUEST_MODE / ring-path reads see them.
  for (const key of ['CTM_MAIN_DB_REQUEST_MODE', 'CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE', 'CTM_MAIN_DB_TRIPWIRE']) {
    PRIOR_ENV[key] = process.env[key];
  }
  process.env.CTM_MAIN_DB_REQUEST_MODE = 'throw';
  process.env.CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE = SCRATCH_RING;
  process.env.CTM_MAIN_DB_TRIPWIRE = '1';
  census = require('../lib/main-db-census');

  agentBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rz-fx3-agent-'));
  agentBin = path.join(agentBinDir, 'claude');
  // A fixture named `claude`: the server classifies it as a claude session (liveStatus), while the
  // process it starts is just this node keeping the loop alive — no real agent CLI is launched.
  fs.writeFileSync(agentBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 200)'\n`);
  fs.chmodSync(agentBin, 0o755);
  await zone.init();
});

after(async () => {
  await zone.dispose();
  if (agentBinDir) fs.rmSync(agentBinDir, { recursive: true, force: true });
  try { fs.rmSync(SCRATCH_RING, { force: true }); } catch { /* scratch only */ }
  for (const [key, value] of Object.entries(PRIOR_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// The three statements observed on the live primary, normalized to the shape the ring stores
// (lib/main-db-census.js `_normalizeSql` collapses literals to `?`).
const FAN_OUT_SQL = Object.freeze({
  B: /FROM ctm_remote_submissions/iu,
  C: /FROM sqlite_master\s+WHERE\s+type\s*=\s*\?\s+AND\s+name\s*=\s*\?/iu,
  D: /FROM conversation_text_items_/iu,
});

function fanOutStatements(events) {
  return events.filter((event) => {
    const sql = String(event.sql || '');
    return FAN_OUT_SQL.B.test(sql) || FAN_OUT_SQL.C.test(sql) || FAN_OUT_SQL.D.test(sql);
  });
}

async function requestGuardRecent() {
  const response = await testFetch(`${zone.baseUrl}/api/services/status`);
  assert.equal(response.status, 200, 'services status');
  const body = await response.json();
  assert.ok(body.dbRequestGuard, 'services status carries the request guard');
  return (body.dbRequestGuard && body.dbRequestGuard.recent) || [];
}

// Opens (or reuses) the helper's WebSocket and creates a claude-typed session on it. The helper's
// own createSession() is the ws bootstrap — its `node -e` session is incidental and never used here.
async function createAgentSession() {
  await zone.createSession();
  const ws = zone.ws;
  const id = `request-zone-fx3-${Date.now().toString(36)}`;
  ws.send(JSON.stringify({ type: 'create', id, label: 'turn close', cmd: agentBin, args: [] }));
  await zone.waitForMessage((message) => message.type === 'created' && message.id === id);
  return id;
}

function sessionRowFromBroadcasts(sessionId) {
  const sessionsMsg = (zone.ws?._messages || []).filter((message) => message.type === 'sessions').pop();
  const list = sessionsMsg && (sessionsMsg.sessions || sessionsMsg.items);
  return Array.isArray(list) ? (list.find((item) => item.id === sessionId) || null) : null;
}

// The Stop hook is answered synchronously but the turn-close fan-out (and the sidebar broadcast it
// triggers) settle on later loop turns, so give the assertion a bounded window.
async function waitForTurnClosed(sessionId) {
  try {
    return await waitFor(() => {
      const row = sessionRowFromBroadcasts(sessionId);
      return row && row.activeTurnOpen === false ? row : false;
    }, { label: `session ${sessionId} turn closed`, intervalMs: 50 });
  } catch {
    return sessionRowFromBroadcasts(sessionId); // HANDLE: the caller asserts on the last row with the server log attached
  }
}

async function stopHook(sessionId) {
  const response = await testFetch(`${zone.baseUrl}/hook/claude/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ctm_id: sessionId, hook_event_name: 'Stop', stop_hook_active: false }),
  });
  const text = await response.text();
  return { status: response.status, text };
}

// The fan-out is event-loop scheduled, so the ring is read only once the auto-drive has provably
// finished: it records a `queue-autosend` session diagnostic on completion (server.js
// _autoDriveBlockedSubmissions), after its own main-DB reads.
async function settledRing(sessionId) {
  await waitFor(async () => {
    const response = await testFetch(`${zone.baseUrl}/api/diagnostics/session-diagnostics?session=${encodeURIComponent(sessionId)}&event=queue-autosend&hours=1&limit=5`);
    if (response.status !== 200) return false;
    const body = await response.json();
    return Array.isArray(body.rows) && body.rows.length > 0;
  }, { label: `queue-autosend diagnostic for ${sessionId}`, intervalMs: 50 });
  return requestGuardRecent();
}

test('the Stop hook closes a real turn with no request-zone violation for the fan-out', async () => {
  const sessionId = await createAgentSession();

  const stop = await stopHook(sessionId);
  assert.equal(stop.status, 200, `Stop hook must answer 200: ${stop.text}\n${zone.log.slice(-3000)}`);

  // The route really is a turn-close caller — otherwise a clean ring would prove nothing.
  const closed = await waitForTurnClosed(sessionId);
  assert.ok(closed, `the session must appear in the broadcast list:\n${zone.log.slice(-3000)}`);
  assert.equal(closed.activeTurnOpen, false,
    `the Stop hook must close the turn:\n${JSON.stringify(closed)}\n${zone.log.slice(-2000)}`);

  const ring = await settledRing(sessionId);
  const mine = ring.filter((event) => String(event.pathname || '') === '/hook/claude/stop');
  const offenders = fanOutStatements(mine);

  assert.deepEqual(offenders, [],
    'the turn-close fan-out must run outside the request zone — none of B/C/D may appear in'
    + `the ring for /hook/claude/stop:\n${JSON.stringify(offenders, null, 2)}\n--- all ring entries ---\n${JSON.stringify(ring.slice(0, 20), null, 2)}`);

  // Nothing else from this request may be a violation either: the whole turn-close stays clean.
  assert.deepEqual(mine, [],
    `no main-DB op from /hook/claude/stop may be in the request zone:\n${JSON.stringify(mine, null, 2)}\n${zone.log.slice(-2000)}`);
});

test('a second turn-close on the same route stays clean (the wrapper is not one-shot)', async () => {
  const sessionId = await createAgentSession();
  for (let round = 0; round < 2; round += 1) {
    const stop = await stopHook(sessionId);
    assert.equal(stop.status, 200, `Stop hook round ${round}: ${stop.text}`);
  }
  const ring = await settledRing(sessionId);
  assert.deepEqual(fanOutStatements(ring.filter((event) => String(event.pathname || '') === '/hook/claude/stop')), [],
    `fan-out violations after two turn-close rounds:\n${JSON.stringify(ring.slice(0, 20), null, 2)}`);
});

test('a deferred fan-out read keeps the caller\'s zone unless runOutsideRequestZone exits it', async () => {
  const guard = census.getRequestGuard();
  assert.equal(guard.mode, 'throw',
    `this proof needs the guard in throw mode; it is '${guard.mode}' (env CTM_MAIN_DB_REQUEST_MODE)`);
  // Safety: the census module must be writing to the scratch ring, never the primary's live data dir.
  assert.equal(guard.persistenceFile, SCRATCH_RING,
    'the census module was already loaded with a different ring path — refusing to emit violations');

  // The real guarded handle, exactly the way db.js wraps the main connection.
  const raw = { exec() { return undefined; }, prepare() { throw new Error('not exercised'); }, pragma() { return undefined; } };
  const wrapped = census.maybeInstrument(raw);
  assert.notEqual(wrapped, raw, 'the census wrapper must be armed for this proof');

  const ZONE = { method: 'POST', pathname: '/api/sessions/delegate' };
  const FAN_OUT_SQL = 'SELECT s.*, t.text AS text_full FROM ctm_remote_submissions s LEFT JOIN ctm_remote_submissions t ON 1=1';

  const deferred = (fn) => new Promise((resolve) => setImmediate(() => {
    let error = null;
    try { fn(); } catch (err) { error = err; }
    resolve(error);
  }));

  // (a) The hazard: _autoDriveBlockedSubmissions yields one tick with setImmediate before its
  // reads, and a setImmediate created inside the request zone runs IN the request zone.
  const inZone = await new Promise((resolve) => {
    census.runInRequestZone(ZONE, () => {
      deferred(() => wrapped.exec(FAN_OUT_SQL)).then(resolve);
    });
  });
  assert.ok(inZone, 'a deferred main-DB read inside the request zone must be refused');
  assert.equal(inZone.code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN',
    `expected CTM_MAIN_DB_REQUEST_FORBIDDEN, got ${inZone && inZone.code}: ${inZone && inZone.message}`);

  // (b) The exit: the same caller, the same deferred read, wrapped in runOutsideRequestZone.
  const outOfZone = await new Promise((resolve) => {
    census.runInRequestZone(ZONE, () => {
      census.runOutsideRequestZone(() => {
        deferred(() => wrapped.exec(FAN_OUT_SQL)).then(resolve);
      });
    });
  });
  assert.equal(outOfZone, null,
    `runOutsideRequestZone must release the deferred fan-out: ${outOfZone && outOfZone.message}`);
});

test('_markServerSessionTurnClosed hands the four fan-out steps to runTurnClosedFanout with the zone exit', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const fn = extractFunctionSource(source, '_markServerSessionTurnClosed', {
    kind: 'function', sourcePath: SERVER_PATH,
  }).text;
  assert.equal((fn.match(/runTurnClosedFanout\(/g) || []).length, 1, `exactly one fan-out call:\n${fn}`);
  assert.match(fn, /runOutsideRequestZone: _mainDbCensus\.runOutsideRequestZone/,
    `the fan-out must be given the census zone exit:\n${fn}`);
  assert.match(fn, /never inside the request zone/, 'the call site must cite the rule it implements');
  // None of the four steps may still be called directly inside the request's zone.
  for (const direct of ['_scheduleBranchRecheck(session.id)', 'queueEngine.wake(session.id', 'void _autoDriveBlockedSubmissions(', '_scheduleSmartRoutingSummaryRefresh(session.id']) {
    assert.equal(fn.includes(direct), false, `${direct} must not be called directly:\n${fn}`);
  }
  assert.match(fn, /runTurnClosedFanout\([\s\S]*?\}\);\n {2}return ms;\n\}/, 'nothing that feeds the caller moved');
});

test('runTurnClosedFanout runs every step outside the zone, and one failing step never stops the rest', async () => {
  const { runTurnClosedFanout } = require('../lib/turn-closed-fanout');
  const raw = { exec() { return undefined; }, prepare() { throw new Error('not exercised'); }, pragma() { return undefined; } };
  const wrapped = census.maybeInstrument(raw);
  const errors = [];
  const ran = [];
  const diagnostics = [];
  const deferredRead = (name) => new Promise((resolve) => setImmediate(() => {
    try { wrapped.exec(`SELECT 1 /* ${name} */`); } catch (err) { errors.push([name, err.code]); }
    ran.push(name);
    resolve();
  }));
  const pending = [];
  await new Promise((resolve) => {
    census.runInRequestZone({ method: 'POST', pathname: '/api/sessions/delegate' }, () => {
      runTurnClosedFanout({ id: 'sess-fanout' }, '', {
        runOutsideRequestZone: census.runOutsideRequestZone,
        recordSessionDiagnostic: (id, name, detail) => diagnostics.push([id, name, detail.error]),
        scheduleBranchRecheck: () => { pending.push(deferredRead('branch')); },
        wakeQueue: () => { throw new Error('wake boom'); },
        autoDriveBlockedSubmissions: async () => { pending.push(deferredRead('autodrive')); },
        scheduleSmartRoutingSummaryRefresh: (session, why) => { assert.equal(why, 'turn-closed'); pending.push(deferredRead('routing')); },
      });
      resolve();
    });
  });
  await Promise.all(pending);
  assert.deepEqual(errors, [], 'no deferred step read may be refused by the request-zone guard');
  assert.deepEqual(ran.sort(), ['autodrive', 'branch', 'routing'], 'every step ran, including after the failing one');
  assert.deepEqual(diagnostics, [['sess-fanout', 'turn-closed-queue-wake-error', 'wake boom']]);
});

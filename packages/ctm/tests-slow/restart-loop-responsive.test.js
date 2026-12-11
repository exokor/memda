/**
 * Responsiveness proof — the event loop stays responsive DURING mass restore/auto-resume.
 *
 * The fix moved the fs scan, scrollback build, and metadata reads off the main
 * thread, then yields inside each session's residual synchronous resume burst and
 * resumes the visible tab first.
 *
 * Before that fix, restoring + auto-resuming many sessions blocked the single Node
 * event loop for seconds at a time (PTY spawn + env/MCP wiring + scrollback +
 * snapshot + broadcast, all synchronous, per session, back-to-back). This test
 * is the regression guard: it seeds 40 bash sessions with real persisted
 * scrollback, hard-restarts the server against the SAME data dir, and DURING the
 * restore/auto-resume window polls the lightweight /api/health endpoint every
 * ~100ms, recording the MAX response latency. A frozen loop would show latencies
 * in the seconds; we assert the max stays under a responsiveness bound.
 *
 * Also asserts the explicit legacy-all auto-resume path keeps making progress
 * after the first session, with no client click. Eventual all-session completion
 * is covered by restart-auto-resume.test.js with a small bounded fixture; requiring
 * all 40 slow PTY starts here would turn the responsiveness proof into a many-minute
 * scheduler-throughput test and conflict with the production slow-batch cushion.
 *
 * Spawns server.js directly with a PERSISTENT CTM_DATA_DIR across two server
 * lifetimes (NOT dev.sh). NEVER touches primary (random port, isolated dir).
 */
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const { resolveTableDbPath } = require('../lib/domain-db-paths');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

// Real OS-assigned ephemeral port (never Math.random() -- it collides under
// concurrent test-file execution). This fixture restarts the server on the SAME
// port across two lifetimes over one PERSISTENT data dir, so it leases its own
// port once up front (in before(), the first async hook to run) via the shared
// helper's pickPortNumber() rather than probing-and-closing locally. (This file
// spawns server.js directly with custom env/args rather than going through
// server-fixture.js's own startServer() -- but startServer() DOES support
// pinning a caller-leased port across two lifetimes via its `port: reusePort`
// option; a prior version of this comment claimed otherwise. That gap is
// closed, not present.)
function pickEphemeralPort() {
  return pickPortNumber();
}

let PORT;
let MEMDA_PORT;
let DATA_DIR;
let HOME_DIR;
let WS_URL;
const ROOT = path.resolve(__dirname, '..');

// Native PTY creation has one irreducible synchronous section. At the 40-session
// stress cadence below, several health probes intentionally overlap those
// sections. Keep the common-case gate tight, allow a bounded tail for that
// overlap, and retain the hard-freeze guard for the pre-fix regression.
const P90_LATENCY_BOUND_MS = Number(process.env.CTM_RESTART_LOOP_P90_BOUND_MS || 100);
const P95_LATENCY_BOUND_MS = Number(process.env.CTM_RESTART_LOOP_P95_BOUND_MS || 300);
const MAX_LATENCY_BOUND_MS = 1500;
const SESSION_COUNT = Number(process.env.CTM_RESTART_LOOP_SESSION_COUNT || 40);
const MIN_RESTORE_SESSION_COUNT = Math.max(6, Number(process.env.CTM_RESTART_LOOP_MIN_SESSION_COUNT || 30));

function killPort(port) {
  try {
    const pids = execFileSync('lsof', ['-tiTCP:' + port, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim();
    if (pids) for (const pid of pids.split('\n')) { try { process.kill(Number(pid), 'SIGKILL'); } catch {} }
  } catch {}
}

// --- Spawned-process reaping ---------------------------------------------------
// The server is spawned `detached` so it becomes a process-group LEADER; killing
// the NEGATIVE pid then tears down the whole tree (server + session-host workers +
// PTY children) in one shot. A global cleanup hook reaps every spawned instance on
// test-process exit / interrupt, so a Ctrl-C'd or force-exited run can't leave a
// lingering server behind to orphan + spin at 100% CPU.
const _spawnedProcs = new Set();
function _killTree(proc) {
  if (!proc) return;
  try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch {} }
  _spawnedProcs.delete(proc);
}
let _cleanupInstalled = false;
function _installGlobalCleanup() {
  if (_cleanupInstalled) return;
  _cleanupInstalled = true;
  const cleanup = () => { for (const p of [..._spawnedProcs]) _killTree(p); };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { cleanup(); process.exit(1); });
  }
}

function startServer(extraEnv = {}) {
  // Spawn the SAME node the test runner is on, not whatever `node` resolves to
  // on PATH (which can be a different major than the pinned ABI — CTM's
  // node-pin-guard rejects mismatched majors and exits).
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env,
      CTM_PORT: String(PORT),
      MEMDA_PORT: String(MEMDA_PORT),
      CTM_DATA_DIR: DATA_DIR,
      MEMDA_DATA_DIR: DATA_DIR,
      // NODE_OPTIONS rides tests/env-guard.js into this spawned server; that guard
      // unconditionally REPLACES CTM_DATA_DIR/MEMDA_DATA_DIR with a fresh mkdtemp'd dir
      // of its own unless CTM_TEST_CHILD_DATA_DIR opts out -- this test's whole point is a
      // PERSISTENT CTM_DATA_DIR across two server lifetimes, so it must survive verbatim.
      CTM_TEST_CHILD_DATA_DIR: DATA_DIR,
      HOME: HOME_DIR,
      CODEX_HOME: path.join(HOME_DIR, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(HOME_DIR, '.claude'),
      CTM_HOST: '127.0.0.1',
      CTM_TLS_CERT: '',
      CTM_TLS_KEY: '',
      CTM_INSTANCE_TAG: `loop-responsive-${PORT}`,
      CTM_SKIP_DOTENV: '1',
      MEMDA_DISABLED: '1',
      // This fixture measures event-loop responsiveness while all restored sessions are live.
      // CTM_MAX_LIVE_SESSIONS is inert: the live-session count limit is removed (no config key
      // reads the flag any more -- boot logs one line saying it is ignored), so no count can
      // re-park a restored session here. Pinned to '0' to prove even the explicit-disable value
      // cannot change that.
      CTM_MAX_LIVE_SESSIONS: '0',
      // Keep this proof independent from the developer machine's current swap/pageout
      // state. Under real host pressure the lifecycle controller may correctly re-park
      // sessions immediately after they resume, which makes a successful auto-resume
      // look deferred again to the assertion below. Pressure parking has dedicated
      // policy/E2E coverage; this fixture owns only restore scheduling responsiveness.
      CTM_PRESSURE_PARK: '0',
      // Backstop: if THIS test process dies without reaping, the spawned server
      // self-exits once it notices it's been orphaned (PPID -> 1).
      CTM_EXIT_IF_ORPHANED: '1',
      // Exercise the production restore cadence. The old 150ms test-only override selected the
      // deliberately compressed/legacy mode (20x faster than the 3000ms production default), so it
      // measured a synthetic PTY-spawn flood rather than the restart behavior users run.
      ...extraEnv,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  _spawnedProcs.add(proc);
  _installGlobalCleanup();
  let log = '';
  proc.stdout.on('data', (d) => { log += d.toString(); });
  proc.stderr.on('data', (d) => { log += d.toString(); });
  proc.getLog = () => log;
  return proc;
}

async function waitForServer(timeoutMs = 60000) {
  return sharedWaitFor(async () => {
    try {
      const d = await (await testFetch(`http://localhost:${PORT}/api/services/status`)).json();
      return d.ctm?.running ? d : false;
    } catch {
      return false; /* expected: keep polling until the deadline */
    }
  }, { timeoutMs, intervalMs: 400, label: `server on port ${PORT}` });
}

async function stopServer(proc) {
  if (!proc) return;
  _killTree(proc); // SIGKILL the whole process group (server + workers + PTYs)
  // Best-effort: wait for the OS to reap the killed process (and free the port)
  // before killPort()'s own belt-and-suspenders lsof sweep below. The child's own
  // 'exit'/'error' is the terminal event — no deadline of its own (a deadline
  // is only a hang guard, and a hang guard here would outlive every caller).
  await waitForChildExit(proc);
  killPort(PORT);
  killPort(MEMDA_PORT);
}

function waitForChildExit(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.once('error', resolve);
  });
}

function wsConnect() {
  return connectTerminalWebSocket(WS_URL, 6000);
}

async function wsCreate(ws, label, cmd, args) {
  let created = null;
  const handler = (raw) => {
    try {
      const m = JSON.parse(raw.toString());
      if (m.type === 'created' && m.label === label) created = m;
    } catch {}
  };
  ws.on('message', handler);
  ws.send(JSON.stringify({ type: 'create', label, cmd, args, cwd: '/tmp' }));
  try {
    return await sharedWaitFor(() => created, { intervalMs: 25, label: `create timeout ${label}` });
  } finally {
    ws.off('message', handler);
  }
}

function wsListSessions(ws) {
  return new Promise((resolve) => {
    const handler = (raw) => {
      try {
        const m = JSON.parse(raw.toString());
        if (m.type === 'sessions') { ws.off('message', handler); resolve(m.sessions || []); }
      } catch {}
    };
    ws.on('message', handler);
    ws.send(JSON.stringify({ type: 'list' }));
  });
}

async function pollDeferredFlags(ws, ids, timeoutMs) {
  let last = {};
  try {
    await sharedWaitFor(async () => {
      const sessions = await wsListSessions(ws);
      last = {};
      for (const id of ids) {
        const s = sessions.find((x) => x.id === id);
        last[id] = s ? !!(s.restoreDeferred || s.restore_deferred) : 'missing';
      }
      return ids.every((id) => last[id] === false) ? true : false;
    }, { timeoutMs, intervalMs: 400, label: 'all sessions to stop being deferred' });
    return { allResumed: true, last };
  } catch {
    return { allResumed: false, last };
  }
}

function readRestorableStartupRows() {
  // startup_tasks is CORE — once a domain flips it physically lives in core.db, so opening
  // the base file always throws `no such table` here, and the catch below turns that into a
  // silent [] (which then reads as "0 durable seed sessions" rather than a routing fault).
  // Resolve the table's own file, same as tests/request-zone-conformance.test.js.
  const basePath = path.join(DATA_DIR, 'task-manager.db');
  if (!fs.existsSync(basePath)) return [];
  const dbPath = resolveTableDbPath('startup_tasks', basePath);
  if (!fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return db.prepare(
      "SELECT ctm_session_id AS id, label, COALESCE(status, 'running') AS status " +
      "FROM startup_tasks WHERE COALESCE(status, 'running') != 'exited'"
    ).all();
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

async function waitForRestorableSeededSessions(ws, ids, timeoutMs = 6000) {
  let last = { active: [], liveIds: [], startupRows: [] };
  try {
    await sharedWaitFor(async () => {
      const sessions = await wsListSessions(ws);
      const liveIds = sessions.map((s) => s.id);
      const live = new Set(liveIds);
      const startupRows = readRestorableStartupRows();
      const startup = new Set(startupRows.map((r) => r.id));
      const active = ids.filter((id) => live.has(id) && startup.has(id));
      last = { active, liveIds, startupRows };
      return active.length >= Math.min(MIN_RESTORE_SESSION_COUNT, SESSION_COUNT);
    }, { timeoutMs, intervalMs: 300, label: 'durable restorable seed sessions' });
  } catch { /* expected: caller asserts on last.active.length against MIN_RESTORE_SESSION_COUNT */ }
  return last;
}

// Probe /api/health every ~intervalMs for durationMs, return latency stats.
// One in-flight request at a time, so a long latency is a real loop stall (not
// queueing on the client side).
async function probeHealthLatency(durationMs, intervalMs = 100) {
  const start = Date.now();
  const latencies = [];
  const errors = [];
  while (Date.now() - start < durationMs) {
    const t0 = Date.now();
    try {
      const r = await testFetch(`http://localhost:${PORT}/api/health`);
      const dt = Date.now() - t0;
      latencies.push(dt);
      if (!r.ok) errors.push(`status ${r.status}`);
      else await r.json().catch(() => {});
    } catch (e) {
      const dt = Date.now() - t0;
      latencies.push(dt);
      errors.push(e.message);
    }
    const elapsed = Date.now() - t0;
    // /* timing-keep: load-generator probe cadence; the loop samples the health-latency SLO, it is not synchronization */
    if (elapsed < intervalMs) await new Promise((r) => setTimeout(r, intervalMs - elapsed));
  }
  latencies.sort((a, b) => a - b);
  const max = latencies.length ? latencies[latencies.length - 1] : 0;
  const p90Index = latencies.length ? Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.90) - 1) : 0;
  const p95Index = latencies.length ? Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1) : 0;
  const p90 = latencies.length ? latencies[p90Index] : 0;
  const p95 = latencies.length ? latencies[p95Index] : 0;
  const avg = latencies.length ? Math.round(latencies.reduce((s, n) => s + n, 0) / latencies.length) : 0;
  return { max, p90, p95, avg, count: latencies.length, errors };
}

describe('Restart event-loop responsiveness (responsiveness proof)', () => {
  let createdIds = [];
  let releaseDevInstanceLock = null;

  before(async () => {
    PORT = await pickEphemeralPort();
    if (PORT === 3456 || PORT === 3457) throw new Error('SAFETY: production port collision');
    MEMDA_PORT = PORT + 1;
    DATA_DIR = `/tmp/ctm-loop-responsive-${PORT}`;
    HOME_DIR = path.join(DATA_DIR, 'home');
    WS_URL = `ws://localhost:${PORT}`;
    releaseDevInstanceLock = await acquireDevInstanceLock({ file: __filename });
    killPort(PORT); killPort(MEMDA_PORT);
    // Same race as the after hook below (a previous run's processes may still be exiting).
    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.mkdirSync(HOME_DIR, { recursive: true });
  });

  after(async () => {
    killPort(PORT); killPort(MEMDA_PORT);
    // maxRetries/retryDelay, not just force: killPort only SIGNALS the server -- it and its
    // session-host children can still be flushing files (sockets, logs, journals) into DATA_DIR
    // while this recursive walk runs, which surfaces as ENOTEMPTY and can fail the whole suite in
    // an `after` hook even though every assertion in the test body passed. These options make
    // rmSync retry the race instead of failing it; they change no assertion.
    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (releaseDevInstanceLock) releaseDevInstanceLock();
  });

  // The p90/p95/max bounds below stay as a measured SLO in this
  // non-gating tier — "bench:", not a gate.
  it(`bench: loop stays responsive while ~${SESSION_COUNT} sessions restore + auto-resume`, async () => {
    // --- Lifetime 1: create SESSION_COUNT bash sessions, each emitting real
    // scrollback (200 lines) so they persist scrollback_log before kill. ---
    let proc = startServer();
    try {
      await waitForServer();
    } catch (e) { console.error(proc.getLog().slice(-1500)); await stopServer(proc); throw e; }
    let ws = await wsConnect();
    createdIds = [];
    for (let n = 0; n < SESSION_COUNT; n++) {
      const label = `loop-${n}`;
      const m = await wsCreate(ws, label, 'bash', [
        '-c',
        `for i in $(seq 1 200); do echo "line $i scrollback marker ${label}"; done; sleep 99999`,
      ]);
      createdIds.push(m.id);
    }
    // Let the 200-line bursts flush to the headless/snapshot pipeline. Some
    // heavily-loaded local runs cannot keep all 10 real PTY hosts alive long
    // enough to reach the forced restart; use only sessions that are both live
    // and durably restorable so this proof measures restart restore behavior,
    // not fixture seeding noise. waitForRestorableSeededSessions already polls
    // for this condition on its own bounded budget below, so there is nothing
    // for a fixed up-front sleep to buy that the poll doesn't already cover.
    const seeded = await waitForRestorableSeededSessions(ws, createdIds, Math.max(6000, SESSION_COUNT * 600) + 4000);
    assert.ok(
      seeded.active.length >= MIN_RESTORE_SESSION_COUNT,
      `expected at least ${MIN_RESTORE_SESSION_COUNT} durable live seed sessions before restart, got ${seeded.active.length}. ` +
      `live=${JSON.stringify(seeded.liveIds)} startup=${JSON.stringify(seeded.startupRows)}\n--- server log tail ---\n${proc.getLog().slice(-2000)}`
    );
    if (seeded.active.length < createdIds.length) {
      console.log(`[restart proof] using ${seeded.active.length}/${createdIds.length} durable live seed sessions for restart proof`);
    }
    createdIds = seeded.active;
    ws.close();
    await stopServer(proc);

    // --- Lifetime 2: restart same data dir. Restore + background auto-resume
    // begins. Probe /api/health throughout the restore window. ---
    // Same rationale as CTM_PRESSURE_PARK=0 above --
    // this fixture measures restore-loop responsiveness during a mass auto-resume, not
    // the new footprint/pressure gates, so CTM_WARM_DRAIN_BUDGET=0 (budget) plus
    // CTM_PRESSURE_FAKE=normal (pressure, armed by CTM_DEV_INSTANCE=1) keep "all N
    // resume" independent of the test host's real free/inactive memory and pressure.
    proc = startServer({
      CTM_AUTO_RESUME_DEFERRED: 'all',
      CTM_WARM_DRAIN_BUDGET: '0',
      CTM_DEV_INSTANCE: '1',
      CTM_PRESSURE_FAKE: 'normal',
    });
    // Start probing as early as possible — fire it concurrently with waiting
    // for the server to come up so we capture the restore/auto-resume window.
    const probePromise = (async () => {
      // Wait until the HTTP server answers at all, then probe for the window.
      await waitForServer();
      return probeHealthLatency(15000, 100);
    })();

    let stats;
    try {
      stats = await probePromise;
    } catch (e) {
      console.error(proc.getLog().slice(-1500));
      await stopServer(proc);
      throw e;
    }

    // Confirm auto-resume continues beyond the first session. The production cadence
    // deliberately stretches slow PTY batches; this mass test owns responsiveness and
    // forward progress, while restart-auto-resume.test.js owns eventual completion.
    ws = await wsConnect();
    const { last } = await pollDeferredFlags(ws, createdIds, 60000);
    ws.close();
    const log = proc.getLog();
    await stopServer(proc);
    const restoredIds = createdIds.filter((id) => last[id] !== 'missing');
    const missingAfterRestart = createdIds.filter((id) => last[id] === 'missing');
    const resumedIds = restoredIds.filter((id) => last[id] === false);

    console.log(
      `\n[restart proof] /api/health latency during ${createdIds.length}-session restore: ` +
      `max=${stats.max}ms p90=${stats.p90}ms p95=${stats.p95}ms avg=${stats.avg}ms over ${stats.count} probes` +
      (stats.errors.length ? ` (errors: ${stats.errors.slice(0, 3).join(', ')})` : '')
    );

    assert.ok(stats.count >= 20, `expected many health probes during the restore window, got ${stats.count}`);
    assert.equal(stats.errors.length, 0, `health endpoint should not error during restore: ${stats.errors.slice(0, 5).join(', ')}`);
    // Primary gate: at least 90% of probes remain interactive even while the
    // restore scheduler is continuously launching native PTYs.
    assert.ok(
      stats.p90 <= P90_LATENCY_BOUND_MS,
      `event loop must remain commonly responsive during mass restore: p90 /api/health latency ${stats.p90}ms ` +
      `(p95=${stats.p95}ms, max=${stats.max}ms, avg=${stats.avg}ms) exceeded p90 bound ${P90_LATENCY_BOUND_MS}ms.\n` +
      `--- server log tail ---\n${log.slice(-2400)}`
    );
    // Tail gate: permit probes that overlap one PTY spawn, but reject sustained
    // synchronous restore work that pushes the tail beyond one spawn section.
    assert.ok(
      stats.p95 <= P95_LATENCY_BOUND_MS,
      `event loop must stay responsive during mass restore: p95 /api/health latency ${stats.p95}ms ` +
      `(max=${stats.max}ms, avg=${stats.avg}ms) exceeded p95 bound ${P95_LATENCY_BOUND_MS}ms. ` +
      `A loop frozen by synchronous restore bursts is the regression this guards against.\n` +
      `--- server log tail ---\n${log.slice(-2400)}`
    );
    // Sanity gate: catch a true multi-second freeze (the pre-fix behavior).
    assert.ok(
      stats.max < MAX_LATENCY_BOUND_MS,
      `event loop hard-freeze guard: max /api/health latency ${stats.max}ms ` +
      `(p95=${stats.p95}ms, avg=${stats.avg}ms) exceeded sanity bound ${MAX_LATENCY_BOUND_MS}ms. ` +
      `A loop frozen by a synchronous restore burst is the regression this guards against.\n` +
      `--- server log tail ---\n${log.slice(-1200)}`
    );

    assert.ok(
      restoredIds.length >= MIN_RESTORE_SESSION_COUNT,
      `expected at least ${MIN_RESTORE_SESSION_COUNT} durable seed sessions after restart, got ${restoredIds.length}. ` +
      `Missing after restart: ${JSON.stringify(missingAfterRestart)}. ` +
      `Final flags: ${JSON.stringify(last)}\n--- server log tail ---\n${log.slice(-1200)}`
    );
    assert.ok(
      resumedIds.length >= Math.min(2, restoredIds.length),
      `mass auto-resume should make progress beyond its first restored session without a click; resumed ${resumedIds.length}/${restoredIds.length}. ` +
      `Missing after restart: ${JSON.stringify(missingAfterRestart)}. ` +
      `Final flags: ${JSON.stringify(last)}\n--- server log tail ---\n${log.slice(-1200)}`
    );
    // "drain all" is now "drain all within budget" -- the log line format
    // changed from `Auto-resuming N deferred session(s)` to the budget-aware
    // `Auto-resuming N of M deferred (budget ... MB, skipped ...)`.
    // This fixture hard-kills the process GROUP
    // between lifetimes, which does not reach a detached session host --
    // every session's host now survives and gets ADOPTED on the next boot instead
    // of staying a deferred placeholder awaiting auto-resume. Either server log
    // signal proves the same real invariant this assertion cares about (sessions
    // came back to life without a click).
    assert.match(
      log,
      /Auto-resuming \d+ of \d+ deferred \(budget|outcome=adopted/,
      'server log should record the budget-aware background auto-resume or a host adoption',
    );
  });
});

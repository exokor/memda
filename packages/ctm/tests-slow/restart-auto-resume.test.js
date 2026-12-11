/**
 * Restart auto-resume E2E — verifies that CTM_AUTO_RESUME_DEFERRED=all keeps
 * the legacy behavior where deferred sessions resume + load BY THEMSELVES (no
 * click), and that CTM_AUTO_RESUME_DEFERRED=0 preserves lazy behavior.
 *
 * Spawns server.js directly with a PERSISTENT CTM_DATA_DIR across two server
 * lifetimes (bypasses dev.sh's temp-dir cleanup). Sessions persist to
 * startup_tasks on create, so a restart restores them; with legacy all mode,
 * the server re-spawns each deferred agent in the background (staggered).
 *
 * NEVER touches primary (random port, isolated data dir).
 */
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const { acquireDevInstanceLock } = require('../tests/dev-instance-lock');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

// Real OS-assigned ephemeral port (never Math.random() -- it collides under
// concurrent test-file execution). This fixture restarts the server on the SAME
// port across multiple lifetimes over one PERSISTENT data dir, so it leases its
// own port once up front (in before()) via the shared helper's
// pickPortNumber() rather than a local probe-then-close. startServer() DOES
// support pinning a caller-leased port across two lifetimes via
// `port: reusePort` -- this file spawns server.js directly for its custom
// env/args, not because pinning is unsupported.
function pickEphemeralPort() {
  return pickPortNumber();
}

let PORT;
let MEMDA_PORT;
let DATA_DIR;
let HOME_DIR;
let WS_URL;
const ROOT = path.resolve(__dirname, '..');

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
  // Use process.execPath (same node as the test runner) so the spawned server
  // shares the pinned ABI and passes node-pin-guard.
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
      // PERSISTENT CTM_DATA_DIR across two server restarts, so it must survive verbatim.
      CTM_TEST_CHILD_DATA_DIR: DATA_DIR,
      HOME: HOME_DIR,
      CODEX_HOME: path.join(HOME_DIR, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(HOME_DIR, '.claude'),
      CTM_HOST: '127.0.0.1',
      CTM_TLS_CERT: '',
      CTM_TLS_KEY: '',
      CTM_INSTANCE_TAG: `restart-resume-${PORT}`,
      CTM_SKIP_DOTENV: '1',
      MEMDA_DISABLED: '1',
      // This fixture reads startup_tasks directly from task-manager.db. Keep its storage model
      // explicit so a developer's inherited domain-split rollout cannot redirect that table to
      // core.db and turn the persistence assertion into an environment-dependent false failure.
      CTM_DB_DOMAIN_SPLIT: '0',
      // Backstop: if THIS test process dies without reaping, the spawned server
      // self-exits once it notices it's been orphaned (PPID -> 1).
      CTM_EXIT_IF_ORPHANED: '1',
      // Speed the staggered auto-resume for the test.
      CTM_RESTORE_BACKGROUND_SPAWN_GAP_MS: '300',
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
  try {
    // Best-effort: wait for the OS to reap the killed process (and free the port)
    // before killPort()'s own belt-and-suspenders lsof sweep below. No test-side
    // deadline: the wait ends on the child's own terminal state, bounded by
    // the tier hang guard, never by a shortened literal. A SIGKILLed child reports
    // `exitCode === null` and `signalCode === 'SIGKILL'` (and `proc.killed` stays
    // false, because _killTree signals the process GROUP via the negative pid), so
    // the terminal state is "exited OR signalled".
    await sharedWaitFor(() => proc.exitCode !== null || proc.signalCode !== null, {
      intervalMs: 50,
      label: 'killed server process to reap',
    });
  } catch { /* expected: hang-guard expiry only; killPort() below is the belt-and-suspenders sweep */ }
  killPort(PORT);
  killPort(MEMDA_PORT);
}

// Neither a hard group-kill nor a graceful SIGTERM shutdown reaches a
// hosted session -- the detached host lingers and the NEXT boot adopts it ("outcome=adopted"),
// whatever CTM_AUTO_RESUME_DEFERRED says. Only a per-session close kills a host, so a case
// that must hand the next lifetime a clean slate closes its sessions before stopping.

function seedDeferredStartupTasks(ids) {
  const db = new Database(path.join(DATA_DIR, 'task-manager.db'));
  try {
    const insert = db.prepare(`
      INSERT OR REPLACE INTO startup_tasks
        (ctm_session_id, label, cmd, args, cwd, created_at, type)
      VALUES (?, ?, 'bash', ?, ?, datetime('now'), 'pty')
    `);
    for (const id of ids) {
      insert.run(
        id,
        `deferred-${id.slice(0, 8)}`,
        JSON.stringify(['-c', 'echo RESTORED; sleep 99999']),
        HOME_DIR,
      );
    }
  } finally {
    db.close();
  }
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

// List sessions via a bare WS 'list' (does NOT attach/activate — so any resume
// observed is the SERVER's auto-resume, not a client click).
async function wsListSessions(ws) {
  let sessions = null;
  const handler = (raw) => {
    try {
      const m = JSON.parse(raw.toString());
      if (m.type === 'sessions') sessions = m.sessions || [];
    } catch {}
  };
  ws.on('message', handler);
  ws.send(JSON.stringify({ type: 'list' }));
  try {
    await sharedWaitFor(() => sessions !== null, { intervalMs: 25, label: 'list timeout' });
    return sessions;
  } finally {
    ws.off('message', handler);
  }
}

async function wsKill(ws, id) {
  let exited = null;
  const handler = (raw) => {
    try {
      const m = JSON.parse(raw.toString());
      if (m.type === 'exit' && m.id === id) exited = m;
    } catch {}
  };
  ws.on('message', handler);
  ws.send(JSON.stringify({ type: 'kill', id }));
  try {
    return await sharedWaitFor(() => exited, { intervalMs: 25, label: `kill timeout ${id}` });
  } finally {
    ws.off('message', handler);
  }
}

async function waitForStartupTasks(ids, timeoutMs = 15000) {
  const dbPath = path.join(DATA_DIR, 'task-manager.db');
  let lastCount = 0;
  let lastError = null;
  try {
    await sharedWaitFor(() => {
      if (!fs.existsSync(dbPath)) return false;
      let db;
      try {
        db = new Database(dbPath, { readonly: true, fileMustExist: true });
        const placeholders = ids.map(() => '?').join(',');
        lastCount = db.prepare(
          `SELECT COUNT(*) AS count FROM startup_tasks WHERE ctm_session_id IN (${placeholders})`
        ).get(...ids).count;
        return lastCount === ids.length;
      } catch (error) { lastError = error; return false; }
      finally { try { db?.close(); } catch {} }
    }, { timeoutMs, intervalMs: 100, label: 'startup task persistence' });
  } catch {
    throw new Error(`startup task persistence timeout: expected=${ids.length} actual=${lastCount}`
      + (lastError ? ` last_error=${lastError.message}` : ''));
  }
}

async function waitForSessionMissing(ws, predicate, timeoutMs = 9000) {
  let last = [];
  try {
    await sharedWaitFor(async () => {
      last = await wsListSessions(ws);
      return !last.some(predicate);
    }, { timeoutMs, intervalMs: 300, label: 'session to go missing' });
    return { missing: true, last };
  } catch {
    return { missing: false, last };
  }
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
      return ids.every((id) => last[id] === false);
    }, { timeoutMs, intervalMs: 500, label: 'all sessions to stop being deferred' });
    return { allResumed: true, last };
  } catch {
    return { allResumed: false, last };
  }
}

describe('Restart auto-resume', () => {
  let createdIds = [];
  let releaseDevInstanceLock = null;

  before(async () => {
    PORT = await pickEphemeralPort();
    if (PORT === 3456 || PORT === 3457) throw new Error('SAFETY: production port collision');
    MEMDA_PORT = PORT + 1;
    DATA_DIR = `/tmp/ctm-restart-resume-${PORT}`;
    HOME_DIR = path.join(DATA_DIR, 'home');
    WS_URL = `ws://localhost:${PORT}`;
    releaseDevInstanceLock = await acquireDevInstanceLock({ file: __filename });
    killPort(PORT); killPort(MEMDA_PORT);
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(path.join(HOME_DIR, '.claude', 'projects'), { recursive: true });
    fs.mkdirSync(path.join(HOME_DIR, '.codex', 'sessions'), { recursive: true });
  });

  after(async () => {
    killPort(PORT); killPort(MEMDA_PORT);
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    if (releaseDevInstanceLock) releaseDevInstanceLock();
  });

  it('legacy all mode auto-resumes every deferred session after restart (no click)', async () => {
    // --- Lifetime 1: create 2 sessions, then hard-stop ---
    let proc = startServer();
    try {
      await waitForServer();
    } catch (e) { console.error(proc.getLog().slice(-1500)); await stopServer(proc); throw e; }
    let ws = await wsConnect();
    const a = await wsCreate(ws, 'restart-A', 'bash', ['-c', 'echo MARKER_A; sleep 99999']);
    const b = await wsCreate(ws, 'restart-B', 'bash', ['-c', 'echo MARKER_B; sleep 99999']);
    createdIds = [a.id, b.id];
    await waitForStartupTasks(createdIds);
    ws.close();
    await stopServer(proc);

    // --- Lifetime 2: restart same data dir; sessions restore as deferred,
    // then auto-resume in the background WITHOUT any attach/click. ---
    // The drain is now bounded by a footprint
    // budget AND by host memory pressure -- CTM_WARM_DRAIN_BUDGET=0 disables the budget
    // term, and CTM_PRESSURE_FAKE=normal (armed by CTM_DEV_INSTANCE=1) pins pressure to
    // 'normal' so this fixture's "drain all" intent stays independent of the test host's
    // real memory state (a host can sit at kernel pressure=warn while the fixture runs),
    // the same way CTM_PRESSURE_PARK=0 already keeps other fixtures
    // independent of the host's pressure level.
    proc = startServer({
      CTM_AUTO_RESUME_DEFERRED: 'all',
      CTM_WARM_DRAIN_BUDGET: '0',
      CTM_DEV_INSTANCE: '1',
      CTM_PRESSURE_FAKE: 'normal',
    });
    try {
      await waitForServer();
    } catch (e) { console.error(proc.getLog().slice(-1500)); await stopServer(proc); throw e; }
    ws = await wsConnect();
    // Do NOT attach any session. Poll the list for restoreDeferred flipping false.
    const { allResumed, last } = await pollDeferredFlags(ws, createdIds, 45000);
    // Close both sessions so their hosts do not linger into the negative control below, which
    // would adopt them regardless of its CTM_AUTO_RESUME_DEFERRED=0 (adoption and deferred
    // auto-resume are two different mechanisms). That case reseeds its own startup rows.
    // This client never attached, so it receives no per-session `exit` frame (wsKill's signal):
    // close each one and wait for it to leave the live list instead.
    if (allResumed) {
      for (const id of createdIds) ws.send(JSON.stringify({ type: 'kill', id }));
      const closed = await waitForSessionMissing(ws, (s) => createdIds.includes(s.id));
      assert.ok(closed.missing, `resumed sessions should close before the next lifetime: ${JSON.stringify(closed.last.map((s) => s.id))}`);
    }
    ws.close();
    const log = proc.getLog();
    await stopServer(proc);

    assert.ok(
      allResumed,
      `both sessions should auto-resume (restoreDeferred=false) without a click. Final flags: ${JSON.stringify(last)}\n--- server log tail ---\n${log.slice(-1200)}`
    );
    // "drain all" is now "drain all within budget" -- the log line
    // format changed from `Auto-resuming N deferred session(s)` to the budget-aware
    // `Auto-resuming N of M deferred (budget ... MB, skipped ...)`.
    // A session whose host happened to survive gets ADOPTED instead of
    // auto-resumed -- both satisfy this test's real invariant ("no click needed"),
    // so either server log signal is acceptable.
    assert.match(
      log,
      /Auto-resuming \d+ of \d+ deferred \(budget|outcome=adopted/,
      'server log should record the budget-aware background auto-resume or a host adoption',
    );
  });

  it('CTM_AUTO_RESUME_DEFERRED=0 keeps sessions deferred until click (negative control)', async () => {
    // User-intent shutdown correctly retires its live startup rows. Seed durable
    // placeholders explicitly so this case isolates boot-time lazy restore from
    // shutdown retention and lingering-host adoption.
    seedDeferredStartupTasks(createdIds);
    const proc = startServer({ CTM_AUTO_RESUME_DEFERRED: '0' });
    try {
      await waitForServer();
    } catch (e) { console.error(proc.getLog().slice(-1500)); await stopServer(proc); throw e; }
    const ws = await wsConnect();
    // With auto-resume OFF, sessions must STAY deferred (no background resume).
    const { allResumed, last } = await pollDeferredFlags(ws, createdIds, 30000);
    ws.close();
    const log = proc.getLog();
    await stopServer(proc);

    assert.ok(!allResumed, `with auto-resume disabled, sessions should remain deferred. Flags: ${JSON.stringify(last)}`);
    assert.ok(createdIds.some((id) => last[id] === true), `at least one session should still be deferred. Flags: ${JSON.stringify(last)}`);
    assert.doesNotMatch(log, /Auto-resuming \d+ deferred session/, 'auto-resume must not run when disabled');
  });

  it('explicitly closed PTY sessions do not restore after restart', async () => {
    const label = `restart-closed-${PORT}`;
    let proc = startServer({ CTM_AUTO_RESUME_DEFERRED: '0' });
    try {
      await waitForServer();
    } catch (e) { console.error(proc.getLog().slice(-1500)); await stopServer(proc); throw e; }
    let ws = await wsConnect();
    const created = await wsCreate(ws, label, 'bash', ['-c', 'echo CLOSE_ME; sleep 99999']);
    await wsKill(ws, created.id);
    const goneBeforeRestart = await waitForSessionMissing(
      ws,
      (s) => s.id === created.id || s.label === label
    );
    ws.close();
    const firstLog = proc.getLog();
    await stopServer(proc);

    assert.ok(
      goneBeforeRestart.missing,
      `closed session should leave the live session list before restart\n--- server log tail ---\n${firstLog.slice(-1200)}`
    );

    proc = startServer({ CTM_AUTO_RESUME_DEFERRED: '0' });
    try {
      await waitForServer();
    } catch (e) { console.error(proc.getLog().slice(-1500)); await stopServer(proc); throw e; }
    ws = await wsConnect();
    const restored = await wsListSessions(ws);
    ws.close();
    const secondLog = proc.getLog();
    await stopServer(proc);

    assert.ok(
      !restored.some((s) => s.id === created.id || s.label === label),
      `closed session must not reappear after restart; restored labels=${restored.map((s) => s.label).join(', ')}\n--- server log tail ---\n${secondLog.slice(-1200)}`
    );
  });
});

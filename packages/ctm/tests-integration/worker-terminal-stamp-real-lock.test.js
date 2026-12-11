'use strict';
// @test-inputs: ../lib/session-create/delegate-worker.js ../lib/session-create/worker-stop.js ../db.js ../db/ ../lib/session-create/delegate-worker/

// The REAL-lock proof for the durable terminal stamp: the retry and the read repair + the stop
// verb's `already_terminal` answer were proven against a FAKE db first; this file proves them
// against the REAL db module and the REAL kernel write lock, with the lock held by a SEPARATE
// CHILD PROCESS -- the production shape where the primary's core writer holds the lock across long
// transactions.
//
//   · a finished worker's terminal stamp LANDS after a foreign hold (warn at the 6th attempt
//     while the row is still unstamped, then the stamp, the sentinel and the "landed after N
//     attempts" log once the holder releases).
//   · the lead's stop verb answers `already_terminal` + `repaired: 'retired'` DURING the hold,
//     never `status: 'stopping'` on a process that no longer exists.
//   · the lead's status read tells the truth during the hold -- exitCode 0 / report_ready next
//     to retention.terminal_at '' -- and the stamp lands after the holder releases.
//
// Hermetic: the db is a per-file clone (tests/helpers/temp-db.js), the data dir is a per-file
// tmpdir, and the only processes are this file's own lock holders (killed in `after`). No server,
// no port, no ~/.memda, no live db.
//
// Real timers, and no assertion below names a wall-clock duration: the waits are ORDER/EVENTUAL
// checks against a polling helper bounded by this file's own hang guard (300 s tier budget), so a
// loaded host shifts when a wait is satisfied, never the verdict.
//
// The helpers below are COPIED from tests-integration/sqlite-write-lock-churn.test.js (v2HolderSource
// / startChild / waitForLine / killChild) rather than imported -- that file is a test, not a fixture.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const tempDb = require('../tests/helpers/temp-db');
const db = require('../db');
const delegateWorker = require('../lib/session-create/delegate-worker');
const workerStop = require('../lib/session-create/worker-stop');
const { domainForTable } = require('../lib/db-domains');
const { waitFor } = require('../../../tools/wait-for.js');

const WRITE_LOCK_MODULE_PATH = path.resolve(__dirname, '../../shared/sqlite-write-lock.js');
const DATABASE_MODULE_PATH = require.resolve('better-sqlite3');

// A hang guard, never a verdict: every wait below is bounded by this (well under the 300 s
// integration-tier file budget) instead of by a duration assertion.
const WAIT_TIMEOUT_MS = 60_000;
const WAIT_STEP_MS = 25;
// The foreign holder's nominal hold is long (30 s); each test RELEASES it deliberately (SIGKILL,
// which drops the kernel lock at once) only after it has observed the during-hold facts, so the
// order "busy warn / stop answer / status read, THEN release, THEN the stamp lands" never depends
// on how fast this host advances five retry timers (load-independent by construction).
const HOLD_MS = 30000;

// --- child-process fixture: a real v2 lock holder from ANOTHER process -----------

function childScript(body) {
  return `'use strict';\n${body}`;
}

// The churn test's v2 holder, verbatim: it acquires the kernel write lock through
// packages/shared/sqlite-write-lock.js, says so on stdout, stays parked for `holdMs` (Atomics.wait, so the
// process really is parked), then says it released. The lock path's `.mutex` sibling is opened by
// THIS child only -- never by the test process.
function v2HolderSource(lockPath, opts = {}) {
  const {
    label = 'child-holder', role = 'ctm-child', argv0 = 'child-holder.js',
    purpose = 'child-holder', holdMs = 30000,
  } = opts;
  return childScript(`
    const { createSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
    const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, {
      Database, label: ${JSON.stringify(label)}, role: ${JSON.stringify(role)},
      argv0: ${JSON.stringify(argv0)}, purpose: ${JSON.stringify(purpose)},
    });
    lock(() => {
      process.stdout.write('HELD\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${JSON.stringify(holdMs)});
      process.stdout.write('RELEASED\\n');
    }, ${JSON.stringify(label)});
  `);
}

function startChild(source) {
  return spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
}

function waitForLine(child, marker) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`child never printed ${marker}: ${buffer}${stderr}`)), WAIT_TIMEOUT_MS); // the file hang guard, never a verdict
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.includes(marker)) {
        clearTimeout(timer);
        resolve(buffer);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (!buffer.includes(marker)) reject(new Error(`child exited (code ${code}) before ${marker}: ${buffer}${stderr}`));
    });
  });
}

function isRunning(child) {
  return child.exitCode === null && child.signalCode === null;
}

function waitForExit(child) {
  return new Promise((resolve) => {
    if (!isRunning(child)) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

function killChild(child) {
  if (!isRunning(child)) return;
  try { child.kill('SIGKILL'); } catch {
    /* expected: the child may have exited between the liveness check and the signal; the caller
       awaits waitForExit, so a lost signal can never turn into a hang. */
  }
}

// --- fixtures ------------------------------------------------------------------

let dbDir;
let dataDir;
let lockPath;
const children = new Set();
// The `before` probe's verbatim outcome, reported (never worked around) by the probe test below.
let probe;

// The write-lock path of the handle the worker_sessions writes actually go through -- asked of the
// real db module, never assumed: with the domain split on (the default), worker_sessions lives in
// core.db, so the lock path is `<dbDir>/core.db.write-lock`, NOT `<dbDir>/task-manager.db.write-lock`.
function writeLockPathFor(table) {
  const handle = typeof db.getDomainDb === 'function' ? db.getDomainDb(domainForTable(table)) : null;
  const resolved = (handle && handle.__sqliteWriteLockPath) || (db.getDb() && db.getDb().__sqliteWriteLockPath);
  assert.ok(typeof resolved === 'string' && resolved !== '', `no write-lock path on the ${table} handle`);
  return resolved;
}

// A PROXYLESS launch recipe (no requestPolicy), so the exit path stamps synchronously instead of
// deferring behind the proxy's journaled stop record.
const PROXYLESS_LAUNCH_JSON = JSON.stringify({
  briefPath: '/tmp/brief.md', cwd: '/tmp/project', agent: 'claude', model: 'claude-sonnet-4-5',
  route: 'anthropic-oauth', allowedTools: ['Read'], maxTurns: 8, mcpServerNames: [],
  inheritUserSettings: false, cleanupPeriodDays: 14,
});

function insertWorkerRow(id, { parent = '' } = {}) {
  db.insertWorkerSession({
    ctm_session_id: id,
    parent_ctm_session_id: parent,
    agent: 'claude',
    route_alias: 'anthropic-oauth',
    model: 'claude-sonnet-4-5',
    report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    created_at: new Date().toISOString(),
    launch_json: PROXYLESS_LAUNCH_JSON,
  });
}

// The report file is what makes the derived status `report_ready` (getWorkerStatus's first branch).
function writeReport(id) {
  fs.writeFileSync(path.join(dataDir, 'worker-reports', `${id}.md`), '# worker report\n');
}

function makeDeps({ sessions, destroyCalls = [] }) {
  return {
    getDataDir: () => dataDir,
    getSession: (id) => sessions.get(id) || null,
    dbModule: db,
    findProjectConfig: () => null, // -> AUTO_CLEAR_AFTER_MS, no .ctm.json override
    destroySession: async (id) => { destroyCalls.push(id); sessions.delete(id); return true; },
    retireStartupTask: async () => ({ retired: true }),
    broadcastSessionList: () => {},
  };
}

// The PTY-exit shape: an exited worker whose process is gone. `_exited` is the
// flag worker-stop.js's repair reads next to `_exitCode`; `ptyProcess: null` is what makes the stop
// verb refuse to signal anything.
function exitedWorkerSession(id) {
  return { id, agentRole: 'worker', _exitCode: 0, _exited: true, ptyProcess: null };
}

// console capture, an idiom used elsewhere (worker-retention.test.js captureTerminalStampLogs).
function captureConsole(t) {
  const warns = [];
  const logs = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args.join(' ')); });
  t.mock.method(console, 'log', (...args) => { logs.push(args.join(' ')); });
  return { warns, logs };
}

function startHolder(label, holdMs = HOLD_MS) {
  const child = startChild(v2HolderSource(lockPath, { label, holdMs }));
  children.add(child);
  return child;
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-terminal-stamp-data-'));
  fs.mkdirSync(path.join(dataDir, 'worker-reports'), { recursive: true });
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-terminal-stamp-db-'));
  tempDb.cloneDb(dbDir, { name: 'task-manager.db', dbModule: db });
  lockPath = writeLockPathFor('worker_sessions');

  // The probe: a write on the main thread must fail FAST busy while a foreign process
  // holds the lock -- if it does not, the rest of this file would be proving nothing, so it stops
  // here with the lock path and the module's own status in the message.
  const probeId = crypto.randomUUID();
  insertWorkerRow(probeId);
  const holder = startHolder('probe-holder');
  let code = null;
  let message = '';
  try {
    await waitForLine(holder, 'HELD');
    try {
      db.updateWorkerSession(probeId, { hide_at: new Date().toISOString() });
    } catch (error) {
      code = (error && error.code) || null;
      message = String((error && error.message) || error);
    }
  } finally {
    killChild(holder);
    await waitForExit(holder);
  }
  const statusFn = typeof db.getWriteLockStatus === 'function' ? JSON.stringify(db.getWriteLockStatus()) : 'getWriteLockStatus: absent';
  probe = { id: probeId, code, message, lockPath, statusFn };
  assert.equal(
    code, 'SQLITE_WRITE_LOCK_BUSY',
    `the probe write did not fail fast busy (lockPath=${lockPath}; ${statusFn}; error=${code} ${message}). `
    + 'Without that throw this file cannot prove the retry/repair against a REAL foreign hold.',
  );
});

after(async () => {
  for (const child of children) {
    killChild(child);
  }
  await Promise.all([...children].map((child) => waitForExit(child))).catch(() => {
    /* expected: best-effort reaping of this file's own holders -- the assertions are already
       decided, and the process-liveness check is a separate observation, not a verdict of this file. */
  });
  delegateWorker._resetRetentionTimersForTest();
  try { db.closeDb && db.closeDb(); } catch {
    /* expected: best-effort close of the cloned db; the tmp dirs are removed regardless. */
  }
  for (const dir of [dbDir, dataDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {
      /* expected: best-effort scratch cleanup under os.tmpdir(); a leaked temp dir is never a
         test verdict. */
    }
  }
});

// --- the probe outcome, reported verbatim ---------------------------------------

test('probe: a main-thread write fails fast busy against a foreign process holding the real lock', () => {
  process.stdout.write(`probe: lockPath=${probe.lockPath} thrownCode=${probe.code} message=${probe.message} ${probe.statusFn}\n`);
  assert.equal(probe.code, 'SQLITE_WRITE_LOCK_BUSY');
});

// --- the stamp lands after a foreign hold ---------------------------------------

test('a finished worker\'s terminal stamp lands after a foreign write-lock hold, warned once at the 6th attempt', async (t) => {
  const { warns, logs } = captureConsole(t);
  const id = crypto.randomUUID();
  insertWorkerRow(id);
  writeReport(id);
  const session = exitedWorkerSession(id);
  const sessions = new Map([[id, session]]);
  delegateWorker.configure(makeDeps({ sessions }));

  const holder = startHolder('ac3a-holder');
  await waitForLine(holder, 'HELD');

  delegateWorker.retireWorkerOnExit(session);
  assert.equal(db.getWorkerSession(id).terminal_at, '', 'immediately after the exit call the stamp has not landed (the foreign holder owns the lock)');

  // The 6th consecutive busy attempt warns WHILE the row is still unstamped -- captured at the
  // instant the warn is first observed, so the assertion is about order, not about elapsed time.
  let terminalAtWhenWarned = null;
  await waitFor(() => {
    if (!warns.some((line) => line.includes('still busy after 6 attempts'))) return false;
    if (terminalAtWhenWarned === null) terminalAtWhenWarned = db.getWorkerSession(id).terminal_at;
    return true;
  }, { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: WAIT_STEP_MS, label: 'the 6th-attempt busy warn' });
  assert.equal(terminalAtWhenWarned, '', 'the row is still unstamped when the 6th-attempt warn fires');

  killChild(holder); await waitForExit(holder); // release: SIGKILL drops the kernel lock at once

  await waitFor(() => {
    const row = db.getWorkerSession(id);
    return row.terminal_status === 'report_ready' && !!row.terminal_at;
  }, { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: WAIT_STEP_MS, label: 'the terminal stamp lands after the holder releases' });

  await delegateWorker._terminalJournalSettled();
  const row = db.getWorkerSession(id);
  assert.equal(row.terminal_status, 'report_ready');
  assert.ok(row.terminal_at, 'the row carries a terminal_at stamp');

  const landed = logs.filter((line) => line.includes(`landed for ${id} after`));
  assert.equal(landed.length, 1, `exactly one landing log, got ${JSON.stringify(landed)}`);
  const attempts = Number(/landed for .* after (\d+) attempts in /.exec(landed[0])?.[1]);
  assert.ok(attempts >= 7, `the landing log names the real attempt count (>= 7, i.e. the chain rode past the 6th-attempt warn): ${landed[0]}`);

  const sentinel = path.join(dataDir, 'worker-reports', `${id}.terminal.json`);
  assert.equal(fs.existsSync(sentinel), true, 'the terminal sentinel exists after the journal settles');

  assert.deepEqual(
    warns.filter((line) => line.includes('terminal stamp failed')), [],
    'a transient write-lock error is never reported as a failed stamp',
  );
});

// --- the stop verb during the hold ----------------------------------------------

test('the lead\'s stop verb answers already_terminal/repaired during the hold, never \'stopping\' on a dead process', async (t) => {
  captureConsole(t);
  const parent = crypto.randomUUID();
  const id = crypto.randomUUID();
  insertWorkerRow(id, { parent });
  writeReport(id);
  const session = exitedWorkerSession(id);
  // The parent lead is a LIVE session (the ownership check's resolveParent needs one) that is not
  // itself a worker (no worker_sessions row for it).
  const sessions = new Map([[parent, { id: parent, cwd: '/tmp/project' }], [id, session]]);
  const deps = makeDeps({ sessions });
  delegateWorker.configure(deps);

  const holder = startHolder('ac3b-holder');
  await waitForLine(holder, 'HELD');

  const opts = { mode: 'now', parentAgentSessionId: parent };
  let response = await delegateWorker.stopWorkerSession(id, opts);
  let via = 'delegateWorker.stopWorkerSession(id, opts)';
  // The fallback: if this harness cannot resolve the lead through
  // resolveParentCtmSessionId, call the lower-level verb with the helpers delegate-worker.js itself
  // passes (same deps), and say so in the report.
  if (response && response.code === 'caller_unresolved') {
    response = await workerStop.stopWorkerSession(id, opts, deps, {
      resolveParent: () => ({ parent_ctm_session_id: parent, parent_resolution: 'live' }),
      repairExitedWorkerRow: delegateWorker.repairExitedWorkerRow,
    });
    via = 'worker-stop.stopWorkerSession(id, opts, deps, { resolveParent: () => ({ parent_ctm_session_id: PARENT, parent_resolution: \'live\' }), repairExitedWorkerRow })';
  }
  process.stdout.write(`stop response (via ${via}): ${JSON.stringify(response)}\n`);

  assert.equal(response.accepted, false, `the verb must not accept a stop on a dead process: ${JSON.stringify(response)}`);
  assert.equal(response.code, 'already_terminal', `the verb must answer already_terminal: ${JSON.stringify(response)}`);
  assert.equal(response.repaired, 'retired', `the verb must answer from the repair even before the row is stamped: ${JSON.stringify(response)}`);

  killChild(holder); await waitForExit(holder); // release: SIGKILL drops the kernel lock at once
  await waitFor(() => !!db.getWorkerSession(id).terminal_at, {
    timeoutMs: WAIT_TIMEOUT_MS, intervalMs: WAIT_STEP_MS, label: 'the repaired row is stamped after the holder releases',
  });
  await delegateWorker._terminalJournalSettled();
  const row = db.getWorkerSession(id);
  assert.equal(row.terminal_status, 'report_ready');
  assert.ok(row.terminal_at, 'the repair\'s stamp landed once the lock was free');
});

// --- the status read during the hold --------------------------------------------

test('the status read tells the truth during the hold and the stamp lands after the release', async (t) => {
  captureConsole(t);
  const id = crypto.randomUUID();
  insertWorkerRow(id);
  writeReport(id);
  const session = exitedWorkerSession(id);
  const sessions = new Map([[id, session]]);
  delegateWorker.configure(makeDeps({ sessions }));

  const holder = startHolder('ac3c-holder');
  await waitForLine(holder, 'HELD');

  // lib/api/sessions.js's workerStatusReadPayload (GET /api/sessions/:id/worker-status) calls the
  // repair FIRST and then the reader; this is that exact pair, against the real db and the
  // real lock. (The HTTP wrapper cannot run here -- this file starts no server.)
  const repaired = delegateWorker.repairExitedWorkerRow(id);
  assert.equal(repaired, 'retired', 'the status read repairs the dead-but-unstamped row');
  const during = delegateWorker.getWorkerStatus(id);
  assert.equal(during.exitCode, 0, 'the process really exited cleanly');
  assert.equal(during.status, 'report_ready', 'the report is already on disk');
  assert.equal(during.retention.terminal_at, '', 'the contradiction the lead saw: report_ready with terminal_at unset while the write lock is held');

  killChild(holder); await waitForExit(holder); // release: SIGKILL drops the kernel lock at once
  await waitFor(() => delegateWorker.getWorkerStatus(id).retention.terminal_at !== '', {
    timeoutMs: WAIT_TIMEOUT_MS, intervalMs: WAIT_STEP_MS, label: 'the terminal_at lands after the holder releases',
  });
  await delegateWorker._terminalJournalSettled();
  const after = delegateWorker.getWorkerStatus(id);
  assert.ok(after.retention.terminal_at, 'retention.terminal_at is non-empty once the lock is free');
  assert.equal(after.terminal_present, true, 'the terminal sentinel is present for the stamped generation');
});

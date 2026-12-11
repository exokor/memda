'use strict';
// Global setup/teardown for Playwright rendering tests.
// Spawns an isolated dev CTM server on a random port, waits for health,
// and writes the port to a temp file so test workers can find it.
//
// IMPORTANT: The server is spawned with `detached: true` so it gets its own
// process group. Teardown kills the entire group (`-pid`) to avoid orphaning
// PTY child processes (the `node -e` test sessions). Signal handlers ensure
// cleanup runs even when Playwright is interrupted (Ctrl+C, SIGTERM, crash).

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const { resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../../../tools/lib-repo-layout');
const ROOT = resolveRepoRootByBinDir(__dirname);
const { _normalizeFixtureColorEnv } = require('./fixture-color-env');
const { resolveRenderClaudeFixture } = require('./render-claude-fixture');
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { processStart } = require('../../../../../tools/test-broker-context');
const { reapStuckSpawnHelpers } = require('../../helpers/reap-stuck-spawn-helpers');
const { orphanParentPids } = require('@memda/shared/orphan-parents');
const RUN_ID_ENV = 'CTM_RENDER_RUN_ID';
// A clean rendering-test data directory runs the complete production migration chain before
// health can answer. Cold CI filesystems can legitimately exceed the old 15s assumption.
const SERVER_START_TIMEOUT_MS = Math.max(
  15_000,
  Number.parseInt(process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS || '60000', 10) || 60_000,
);

// Named so freshServerBudgetMs() sums the SAME numbers the operation actually waits on.
const PROCESS_GROUP_GRACE_MS = 1500; // SIGTERM grace and SIGKILL grace (each) in _cleanupRecordedProcess / reapers
const PORT_FREE_WAIT_MS = 2000; // per port, in _stopPairAndWaitPorts
// The deadline a state probe carries is a HANG GUARD, never
// the verdict -- the verdict is the kernel state it reads (no listener on the port), and the probe
// returns the moment it observes that state. The old 5 s port probe turned a loaded host's
// slow-but-successful teardown into "still in use". The port probes below use this harness's own
// 60 s startup budget instead, which sits inside the freshServerBudgetMs() envelope the render lane's
// beforeAll is given, so a genuinely stuck probe still fails by name rather than by the runner's own
// timeout. PROCESS_GROUP_GRACE_MS is not such a guard: it is the SIGTERM -> SIGKILL escalation step.
// The fake Memda is spawned by this same harness, on this same host, milliseconds before the CTM
// child it pairs with -- so it gets the CTM child's startup budget, not a tighter one. A 10 s budget
// here measured the host, not the child: on night 1 (host at 99% swap) 7 pairs were lost to
// "Fake Memda did not start within 10000ms" while the identical spawn took ~150 ms a minute later.
// A timeout is also retried once on a fresh pair (_startReservedPair) and, in a worker, reports the
// fake's OWN stderr file (_fakeMemdaStdioFile) instead of the shared run log.
const FAKE_MEMDA_HEALTH_TIMEOUT_MS = SERVER_START_TIMEOUT_MS;

/**
 * The harness's own worst-case wall time for one freshServerForFile: stop the old pair (two
 * recorded processes x SIGTERM+SIGKILL grace, two port-free waits), reap the old data dir's
 * session hosts (one grace), then boot (fake Memda health + CTM health) as many times as ONE
 * start path can spend.
 *
 * Why a hook deadline must be derived from this: a Playwright hook timeout (the per-test 60 s)
 * kills a slow-but-successful boot with a message that names no cause and skips the file's
 * tests. The operation already bounds itself, and its own failure ("did not start within X ms",
 * with lastHttp/lastFetchError from _waitForHealthy) names the cause -- so the hook must outlive
 * the operation's deadline, never undercut it.
 *
 * Moved both terms (FAKE_MEMDA_HEALTH_TIMEOUT_MS is now SERVER_START_TIMEOUT_MS), so `boot`
 * doubled: with the 60 s default the budget went 151 500 ms -> 251 500 ms.
 *
 * 2 x boot covered one fake timeout plus a boot, but
 * a single call can spend THREE boots -- a start timeout, then a port collision on the retry pair,
 * then the successful boot (_startReservedPair retries a ran-out-of-budget fake once, and that retry
 * can itself lose its pair to a collision first). So the boot term is summed three times: stop
 * (10 000) + reap (1 500) + 3 x 120 000 = 371 500 ms at the default 60 s start budget.
 */
function freshServerBudgetMs() {
  const stop = 2 * 2 * PROCESS_GROUP_GRACE_MS + 2 * PORT_FREE_WAIT_MS;
  const reap = PROCESS_GROUP_GRACE_MS;
  const boot = FAKE_MEMDA_HEALTH_TIMEOUT_MS + SERVER_START_TIMEOUT_MS;
  return stop + reap + 3 * boot;
}

/**
 * The same quantity for a restartServer (either port policy): it runs the SAME stop + reap + boot
 * sequence as freshServerForFile, so a caller that must outlive it (the terminal helper extends the
 * running test's timeout before the restart stops anything) asks for this name rather than
 * re-deriving the arithmetic. One formula, two call sites.
 */
function restartServerBudgetMs() {
  return freshServerBudgetMs();
}

let serverProcess = null;
let fakeMemdaProcess = null;
// The spare pair's local child handles (this process only; the port file's `spare` record is the
// cross-process authority). `inFlight` = the prepareSparePair promise running in THIS process.
const _spareProcs = { server: null, fakeMemda: null, inFlight: null };
let _cleanupDone = false;
let _ownsLifecycleCleanup = false;
/** @type {fs.WriteStream | null} */
let _serverLogStream = null;

// Rendering scenarios and their fake-provider fixtures intentionally remain in
// this checkout. A control trial may instead launch an immutable published
// template; this resolver changes only that process's cwd and entrypoint.
function resolveServerRoot(value = process.env.CTM_RENDER_SERVER_ROOT) {
  const root = path.resolve(String(value || ROOT));
  const directEntry = path.join(root, 'server.js');
  const entry = fs.existsSync(directEntry) ? directEntry
    : path.join(root, projectDirs(root).ctm || projectDirs(ROOT).ctm, 'server.js');
  return { root, entry };
}

function _sanitizeRunId(value) {
  return String(value || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
}

// The run id is the identity of everything this
// run touches (port file, log, dataDir). Returns the env value if the caller
// (the gate, or a manual invocation) already pinned one; otherwise generates a
// fresh id ONCE per process and writes it back into process.env so every
// helper called later in the SAME process (global setup, a Playwright worker
// that inherited this env, teardown) agrees on the same id. Never returns a
// generic 'default' fallback -- a suffix is never empty, so no caller can ever
// read or write the old UNSUFFIXED port file / log / dataDir path.
function resolveRunId() {
  if (!process.env[RUN_ID_ENV]) {
    process.env[RUN_ID_ENV] = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return _sanitizeRunId(process.env[RUN_ID_ENV]);
}

function _getPortFile() {
  if (process.env.CTM_RENDER_PORT_FILE) return process.env.CTM_RENDER_PORT_FILE;
  return path.join(os.tmpdir(), `ctm-render-test-port-${resolveRunId()}`);
}

function _getLogFile() {
  if (process.env.CTM_RENDER_LOG_FILE) return process.env.CTM_RENDER_LOG_FILE;
  return path.join(os.tmpdir(), `ctm-render-test-server-${resolveRunId()}.log`);
}

// dataDir is keyed by run id, not by port -- so two runs never
// share a dataDir even in the unlikely event they land on the same port.
function _getDataDir() {
  return path.join(os.tmpdir(), `ctm-render-test-${resolveRunId()}`);
}

// Playwright sets TEST_WORKER_INDEX in every test worker and never in globalSetup.
// A worker is disposable: Playwright recycles it between spec files whenever the
// next file needs different worker fixtures (e.g. a spec's own `test.use({
// launchOptions })`), or after a failure. Any child the worker spawned with
// `stdio: 'pipe'` then loses its reader — and server.js's transient-error breaker
// treats "EPIPE on every log write" as the hot-loop signature it is and EXITS the
// process (server.js `_recordTransientAndMaybeDie`, >25 EPIPE in 5 s). Observed as:
// every spec file after one that calls restartServer() in beforeAll dies with
// ERR_CONNECTION_REFUSED / createSession timeout, while each file passes alone.
// So a child spawned from a worker gets the log FILE as its stdio — its output
// outlives the worker, unstamped but complete — and only globalSetup (whose
// process lives for the whole run) keeps the stamped pipe path.
function _inPlaywrightWorker() {
  return process.env.TEST_WORKER_INDEX !== undefined;
}

function _ensureServerLogStream() {
  if (_serverLogStream) return;
  const logFile = _getLogFile();
  try {
    // Append — so restart / multiple runs don't truncate the crash context.
    _serverLogStream = fs.createWriteStream(logFile, { flags: 'a' });
    _serverLogStream.write(`\n========== [render-test] Log opened at ${new Date().toISOString()} ==========\n`);
  } catch (err) {
    console.warn(`[render-test] Could not open log file ${logFile}: ${err.message}`);
  }
}

/**
 * stdio for a harness child. In globalSetup: pipes (stamped, buffered for error
 * reports). In a Playwright worker: a log file, so the child never depends on the
 * worker's lifetime (see `_inPlaywrightWorker`). `stdioFile` names that file when the
 * caller wants the child's output kept apart from the shared run log (the fake
 * Memda's own stderr, so a start timeout reports the fake alone).
 */
function _childStdio(stdioFile = null) {
  if (!_inPlaywrightWorker()) return ['ignore', 'pipe', 'pipe'];
  _ensureServerLogStream();
  const target = stdioFile || _getLogFile();
  const fd = fs.openSync(target, 'a');
  return ['ignore', fd, fd];
}

/**
 * The fake Memda's OWN stderr file, beside the run's other artifacts. Only used in worker
 * mode (globalSetup already captures the fake's stderr through a pipe); the run dir is removed
 * with the run. Keyed by port, so the tail read on a timeout carries no other pair's output.
 */
function _fakeMemdaStdioFile(memdaPort) {
  const dir = process.env.CTM_RENDER_OUTPUT_DIR || _getDataDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* expected: the run dir already exists (or a file-stdio child is about to fail loudly) */ }
  return path.join(dir, `fake-memda-${resolveRunId()}-${Number(memdaPort)}.log`);
}

/** Last `bytes` of `file` (default: the shared run log) — the error-report fallback when stdio is not piped. */
function _logTail(bytes = 8192, file = null) {
  try {
    const logFile = file || _getLogFile();
    const size = fs.statSync(logFile).size;
    const fd = fs.openSync(logFile, 'r');
    try {
      const len = Math.min(bytes, size);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Hook server stdio → LOG_FILE + optionally console. Persists across restarts.
 * Also keeps a recent-stderr buffer in memory so crash rejections carry the
 * last 8KB of output back to the caller. A child spawned with file stdio
 * (`_childStdio()` in a worker) has no pipes to hook; its output is already in
 * its own file (`proc._stdioFile`) or the shared log file, and
 * `recentStderr(proc)` falls back to that file's tail.
 */
function _attachServerLogging(proc) {
  _ensureServerLogStream();
  // Rolling 8KB buffer for error reports
  proc._recentStderr = '';
  const stamp = () => `[${new Date().toISOString().slice(11, 23)}]`;
  if (proc.stdout) {
    proc.stdout.on('data', (d) => {
      const text = d.toString();
      if (_serverLogStream) _serverLogStream.write(`${stamp()} [out] ${text}`);
    });
  }
  if (proc.stderr) {
    proc.stderr.on('data', (d) => {
      const text = d.toString();
      proc._recentStderr = (proc._recentStderr + text).slice(-8192);
      if (_serverLogStream) _serverLogStream.write(`${stamp()} [err] ${text}`);
    });
  }
  if (!proc.stdout && !proc.stderr && _serverLogStream) {
    _serverLogStream.write(`${stamp()} [lifecycle] child pid=${proc.pid} spawned from a Playwright worker: stdio → this file directly (unstamped)\n`);
  }
  proc.on('exit', (code, signal) => {
    if (_serverLogStream) {
      _serverLogStream.write(`${stamp()} [lifecycle] server exited code=${code} signal=${signal}\n`);
    }
  });
}

function recentStderr(proc) {
  if (proc && proc._recentStderr) return proc._recentStderr;
  // A child spawned with its own file stdio (the fake Memda in a worker) reports THAT file --
  // the shared run log interleaves the CTM child's output with the fake's, which is what made night 1's
  // "Fake Memda did not start within 10000ms" unreadable.
  return _logTail(8192, (proc && proc._stdioFile) || null);
}

function _waitForHealthy({ proc, record, port, timeoutMs, label }) {
  return new Promise((resolve, reject) => {
    const pid = Number(record?.pid);
    const birth = record?.start;
    if (!Number.isInteger(pid) || pid <= 0 || typeof birth !== 'string' || !birth) {
      reject(new Error(`${label} process identity is unavailable`));
      return;
    }
    const startedAt = Date.now();
    let lastHttp = 'unknown';
    let lastFetchError = 'none';
    let birthMatch = 'unknown';
    let listenerMatch = 'unknown';
    let settled = false;
    let pollTimer = null;
    const controller = new AbortController();
    const finish = (error) => {
      if (settled) return;
      settled = true;
      controller.abort();
      clearTimeout(deadline);
      if (pollTimer) clearTimeout(pollTimer);
      proc.removeListener('exit', onExit);
      proc.removeListener('error', onError);
      if (error) reject(error); else resolve();
    };
    const onExit = (code) => finish(new Error(`${label} exited early with code ${code}. stderr:\n${recentStderr(proc)}`));
    const onError = (error) => finish(error);
    const deadline = setTimeout(() => finish(new Error(`${label} did not start within ${timeoutMs}ms. lastHttp=${lastHttp} lastFetchError=${lastFetchError} birthMatch=${birthMatch} listenerMatch=${listenerMatch} elapsedMs=${Math.max(0, Date.now() - startedAt)}. stderr:\n${recentStderr(proc)}`)), timeoutMs);
    const poll = () => {
      if (settled) return;
      fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal }).then((response) => {
        if (settled) return;
        lastHttp = Number.isInteger(response.status) ? response.status : (response.ok ? 200 : 0);
        lastFetchError = 'none';
        birthMatch = 'unknown';
        listenerMatch = 'unknown';
        if (!response.ok) {
          pollTimer = setTimeout(poll, 100);
          return;
        }
        try {
          birthMatch = module.exports._processStart(pid) === birth;
          if (birthMatch) listenerMatch = _listenerPids(port).includes(String(pid));
        } catch {
          listenerMatch = 'unknown';
        }
        const matches = birthMatch === true && listenerMatch === true;
        if (matches) finish();
        else if (!settled) pollTimer = setTimeout(poll, 100);
      }, (error) => {
        if (settled) return;
        lastHttp = 'unknown';
        lastFetchError = String(error?.cause?.code || error?.code || error?.name || 'unknown')
          .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'unknown';
        birthMatch = 'unknown';
        listenerMatch = 'unknown';
        pollTimer = setTimeout(poll, 100);
      }).catch(() => {
        if (!settled) pollTimer = setTimeout(poll, 100);
      });
    };
    proc.once('exit', onExit);
    proc.once('error', onError);
    if (proc.exitCode !== null && proc.exitCode !== undefined) return onExit(proc.exitCode);
    if (proc.signalCode !== null && proc.signalCode !== undefined) return onExit(proc.signalCode);
    pollTimer = setTimeout(poll, 100);
  });
}

function _listenerPids(port) {
  const args = ['-nP', '-iTCP:' + Number(port), '-sTCP:LISTEN', '-t'];
  for (const executable of ['/usr/sbin/lsof', '/usr/bin/lsof']) {
    try {
      return execFileSync(executable, args, { encoding: 'utf8' })
        .trim()
        .split('\n')
        .map((pid) => pid.trim())
        .filter(Boolean);
    } catch (error) {
      if (error?.code !== 'ENOENT') return [];
    }
  }
  return [];
}

function _canBindPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(Number(port), '127.0.0.1', () => {
      server.close((error) => resolve(!error));
    });
  });
}

function _processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

function _killProcessGroup(pid, signal) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1 || n === process.pid) return;
  try { process.kill(-n, signal || 'SIGTERM'); } catch {}
}

function _recordProcess(proc) {
  const pid = Number(proc?.pid);
  if (proc && typeof proc.once === 'function' && proc._renderCloseObserved === undefined) {
    proc._renderCloseObserved = false;
    // One owned promise for the handle's real `close`, installed in the SAME synchronous tick as the
    // diagnostic listener (so the promise can never be observed beside a close that already landed).
    // A repeated _recordProcess on the same handle reuses it instead of stacking another observer;
    // only the native 'close' event resolves it -- an 'error' never does.
    proc._renderClosePromise = new Promise((resolve) => {
      proc.once('close', (code, signal) => {
        proc._renderCloseObserved = true;
        proc._renderCloseAt = Date.now();
        // Resolve the lifetime proof FIRST and independently of the diagnostic log write, so a broken or
        // slow log stream can never withhold a real close (and a synchronous write throw cannot escape).
        resolve({ code, signal });
        try {
          if (_serverLogStream) _serverLogStream.write(`[lifecycle] child pid=${pid} close code=${code} signal=${signal}\n`);
        } catch (error) {
          // Diagnostic only: record the write failure; the close proof above is already delivered.
          proc._renderCloseLogError = error;
        }
      });
    });
    proc.on('error', error => { proc._renderCloseError = error; });
  }
  const start = module.exports._processStart(pid);
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid ? { pid, start: typeof start === 'string' && start ? start : null, pgid: pid } : null;
}

// Discovery is scoped to the question, never to the host. A whole-table `ps -ax` read is what wedges a
// run: a `ps -axo pid=,pgid=,uid=,stat=` can block for many minutes in an uninterruptible kernel read
// (a `perl alarm 60` could not kill it), while in the same window a narrow `pgrep` answered in
// milliseconds and a per-pid `ps -o ... -p <pid>` answered instantly for every pid. So: `pgrep` names
// the candidate pids for ONE process group / ONE parent, and each candidate's own uid/stat/command is
// read with a `ps` scoped to that pid.
//
// Returns the pids, or null when the census itself failed. An empty array means "proved none matched"
// (pgrep exits 1 with no output) and is NEVER the same thing as a failure: an empty membership list is
// exactly what classifies a process group as absent, so a failed census must stay 'unknown'.
function _pgrepPids(args) {
  let out;
  try {
    out = execFileSync('pgrep', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  } catch (error) {
    // HANDLE: exit 1 with no stdout is pgrep's "nothing matched". Any other failure (ENOENT, a signal,
    // a non-1 exit) is a failed census and must not be laundered into an empty result.
    if (Number(error?.status) === 1 && !String(error?.stdout || '').trim()) return [];
    return null;
  }
  return String(out).split('\n').map((line) => line.trim()).filter(Boolean)
    .map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

// One `ps` per enumerated candidate: the process count is proportional to the question instead of to the
// host. A pid that exited between enumeration and this read simply has no row (it is no longer a member
// or parent), so a failed read is skipped rather than fatal. `-Eo` prints each process's environment
// after its command -- the session-host ownership proof. Linux procps has no `-E` ("unsupported SysV
// option", which this catch used to swallow as "exited", so ownership never matched): the same row is
// the plain `-o` row plus /proc/<pid>/environ, space-joined exactly as BSD ps prints it.
function _psRowsFor(pids, fields, { environment = false } = {}) {
  const rows = [];
  const linuxEnviron = environment && process.platform === 'linux';
  for (const pid of pids) {
    try {
      const out = execFileSync('ps', [environment && !linuxEnviron ? '-Eo' : '-o', fields, '-p', String(pid)], {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      });
      const suffix = linuxEnviron ? ` ${fs.readFileSync(`/proc/${pid}/environ`).toString('utf8').split('\0').join(' ')}` : '';
      for (const line of String(out).split('\n')) {
        const trimmed = line.trim();
        if (trimmed) rows.push(`${trimmed}${suffix}`.trim());
      }
    } catch {
      /* expected: the pid exited between enumeration and this read, so it has no row */
    }
  }
  return rows;
}

function _processGroupMembershipSnapshot(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) return [];
  const pids = _pgrepPids(['-g', String(pgid)]);
  if (pids === null) return null;
  const members = [];
  for (const pid of pids) {
    if (members.length >= 32) break;
    const row = _psRowsFor([pid], 'pid=,pgid=,uid=,stat=')[0];
    const match = row ? row.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)$/) : null;
    if (match && Number(match[2]) === pgid) {
      members.push({ pid: Number(match[1]), pgid: Number(match[2]), uid: Number(match[3]), stat: match[4] });
    }
  }
  return members;
}

/**
 * Diagnostic-only companion to _processGroupMembershipSnapshot: when cleanup refuses with
 * 'group_survived_kill' the report must NAME what is left in the group, or the cause cannot be
 * determined (gate observation: the recorded leader's `close` had already been logged, yet the group
 * still read 'alive' at the end of the window). Read-only; never signal, never a cleanup decision.
 * Returns up to 16 `{ pid, ppid, pgid, stat, etime, command }` rows for the group (command truncated
 * to 160 chars) whose pgid matches; `[]` for an invalid/own pgid (same guard as the snapshot helper);
 * and `null` when `ps` itself fails -- an unreadable process table is "no evidence", never "no
 * survivors".
 */
function _processGroupSurvivorDetail(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) return [];
  try {
    const output = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,command='], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    return output.split('\n').reduce((survivors, line) => {
      if (survivors.length >= 16) return survivors;
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/);
      if (match && Number(match[3]) === pgid) {
        survivors.push({
          pid: Number(match[1]),
          ppid: Number(match[2]),
          pgid: Number(match[3]),
          stat: match[4],
          etime: match[5],
          command: (match[6] || '').slice(0, 160),
        });
      }
      return survivors;
    }, []);
  } catch {
    /* expected: diagnostic only; ps failure leaves survivors unnamed */
    return null;
  }
}

// Linux: kill(-pgid, 0) SUCCEEDS for a group whose only remaining members are zombies -> 'exiting' (never 'absent'); probeZombies gates the ps to the window-end sample (see _waitForGroupAbsent).
function _processGroupState(pgid, probeZombies = true) {
  const n = Number(pgid);
  if (!Number.isInteger(n) || n <= 1 || n === process.pid) return 'unknown';
  try { process.kill(-n, 0); const z = probeZombies && module.exports._classifyZombieGroup(module.exports._processGroupMembershipSnapshot(n), process.getuid()); if (z) console.warn(`[render-test] process-group exiting (signal 0, all members Z): pgid ${n}`); return z ? 'exiting' : 'alive'; } catch (error) {
    if (error?.code === 'ESRCH') return 'absent';
    // The snapshot's own duration rides every detail line, so a single sample that spans the whole
    // reap window (shard 0008: one warning, 1500 ms) can be told apart from a slow `ps` next time.
    const snapshotStartedAt = Date.now();
    const members = module.exports._processGroupMembershipSnapshot(n);
    const snapshotMs = Date.now() - snapshotStartedAt;
    const detail = JSON.stringify({ pgid: n, code: error?.code || null, errno: error?.errno ?? null, members, snapshotMs });
    // macOS returns EPERM for a group whose members are all zombie/exiting: it is terminating, not unknown.
    if (error?.code === 'EPERM' && Array.isArray(members) && members.length > 0
      && members.every(m => m.uid === process.getuid() && /[ZE]/.test(m.stat))) {
      console.warn(`[render-test] process-group exiting (EPERM, all members Z/E): ${detail}`);
      return 'absent';
    }
    // Measured macOS semantics (probed): after a
    // SIGKILL of a group whose leader already exited, kill(-pgid, 0) answers EPERM while
    // `ps -axo pid=,pgid=,uid=,stat=` lists NO member of the group for ~43 ms, then the kernel answers
    // ESRCH. Nothing in that group is signalable, so it is terminating -- not "unknown" (which made
    // night-1 shard 0008 red with 49/49 passing) and not "alive". Only an EMPTY ARRAY proves it: a
    // FAILED snapshot is null and stays unknown, because `ps` told us nothing at all.
    if (error?.code === 'EPERM' && Array.isArray(members) && members.length === 0) {
      console.warn(`[render-test] process-group exiting (EPERM, no members): ${detail}`);
      return 'absent';
    }
    console.warn(`[render-test] process-group state unknown: ${detail}`);
    return 'unknown';
  }
}

function _reportUnresolvedCleanup(record, reason, extra) {
  // `extra` is diagnostic detail only (see _survivorsFor): no caller changes its cleanup verdict on it,
  // and without it the logged JSON stays byte-identical to the pre-existing `JSON.stringify(record)`.
  const payload = extra === undefined ? (record || null) : { ...record, ...extra };
  console.error(`[render-test] unresolved owned-process cleanup (${reason}): ${JSON.stringify(payload)}`);
}

// Diagnostic-only: a 'group_survived_kill' refusal must name the surviving group members, or the
// reported condition cannot be diagnosed. Every other reason stays exactly as before -- no extra detail
// at all (`undefined`, so _reportUnresolvedCleanup logs the bare record). Resolved through
// module.exports so the harness tests can stub the survivor scan.
function _survivorsFor(reason, record) {
  return reason === 'group_survived_kill'
    ? { survivors: module.exports._processGroupSurvivorDetail(Number(record.pgid)) }
    : undefined;
}

function _signalRecordedProcess(record, signal) {
  const pid = Number(record?.pid);
  const start = record?.start;
  if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && Number(record?.pgid) === pid && typeof start === 'string' && start
    && module.exports._processStart(pid) === start) {
    module.exports._killProcessGroup(pid, signal);
    return true;
  }
  if (record?.pgid && module.exports._processGroupState(record.pgid) !== 'absent') {
    module.exports._reportUnresolvedCleanup(record, 'leader_identity_unverified');
  }
  return false;
}

/* timing-keep: SIGTERM -> SIGKILL escalation step; on expiry the caller escalates, it is never a verdict */
function _waitForGroupAbsent(pgid, timeoutMs = PROCESS_GROUP_GRACE_MS, ownedProc = null) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  return new Promise((resolve) => {
    const check = () => {
      const state = module.exports._processGroupState(pgid, Date.now() >= deadline);
      // Success is "group provably absent AND the exact owned child's real close observed" -- never a
      // wall-clock substitute. A close landing after this window is still a real close (the caller
      // revalidates it against the group state); a group that IS gone without one is reported as the
      // distinct 'exiting' classification rather than laundered into absence.
      const closed = !ownedProc || ownedProc._renderCloseObserved === true;
      if (state === 'absent' && closed) return resolve(state);
      // 'exiting': the kernel reports the group gone/terminating (ESRCH, or a signal-0/EPERM success with
      // every member Z) but the owned child's `close` has not been observed yet -- the process is mid-exit,
      // not unaccounted for. It is not 'absent' (no proof), and not 'unknown' (the group state IS known).
      if (Date.now() >= deadline) return resolve(state === 'absent' ? 'exiting' : state);
      setTimeout(check, Math.min(100, deadline - Date.now()));
    };
    check();
  });
}

async function _cleanupRecordedProcess(record, { graceMs = PROCESS_GROUP_GRACE_MS } = {}) {
  if (!record) return true;
  const ownedProc = [serverProcess, fakeMemdaProcess].find(proc => proc?.pid === record.pid
    && proc._record?.pid === record.pid && proc._record?.pgid === record.pgid && proc._record?.start === record.start) || null;
  const unresolved = (state, fallback) => (state === 'unknown' || state === 'exiting' ? 'group_presence_unknown' : fallback);
  // Signal authority is lost but the teardown may still be provable: a real owned leader can have exited
  // (unreaped, its stdio close still pending) while its group is already gone or mid-exit. Neither branch
  // below signals; both prove what they can from read-only observation -- if the group reads 'exiting', the
  // exact owned child's real close is still a valid lifetime proof, so await it and revalidate, exactly as
  // the post-KILL path does. 'unknown'/'alive', a missing native handle/promise, and a pre-close error all
  // remain unproven and are reported under the caller's own reason.
  const awaitUnprovenGroupAbsence = async (reason) => {
    let state = await _waitForGroupAbsent(record.pgid, graceMs, ownedProc);
    if (state === 'exiting') state = await _awaitRealOwnedClose(record, ownedProc);
    if (state !== 'absent') module.exports._reportUnresolvedCleanup(record, unresolved(state, reason));
    return state === 'absent';
  };
  if (!module.exports._signalRecordedProcess(record, 'SIGTERM')) {
    // No terminating signal is authorized (the recorded leader's birth no longer verifies), so this branch
    // never signals and never gains signal authority.
    return awaitUnprovenGroupAbsence('leader_identity_unverified');
  }
  let state = await _waitForGroupAbsent(record.pgid, graceMs, ownedProc);
  if (state === 'absent') return true;
  if (state === 'unknown') {
    module.exports._reportUnresolvedCleanup(record, 'group_presence_unknown');
    return false;
  }
  if (state === 'exiting') {
    // Mid-exit at the end of the SIGTERM window (a loaded host can hold a dying server in the kernel's
    // exiting state, or leave it a zombie until the harness loop reaps it, for longer than one window).
    // That is the same budget a live group gets: SIGKILL if the recorded birth still verifies (an exiting
    // leader may already be reaped; the birth check then fails closed and nothing is signalled), then one
    // more window. Success still needs the group absent AND the owned child's `close` observed.
    module.exports._signalRecordedProcess(record, 'SIGKILL'); // host-kill: the RECORDED render server / fake Memda process GROUP is torn down here (birth-verified in _signalRecordedProcess), never a forked session-host worker
  } else if (!module.exports._signalRecordedProcess(record, 'SIGKILL')) { // host-kill: same recorded-group teardown, group-still-'alive' branch -- still a group signal on the server/fake-Memda record, not a session-host fork
    // The group read 'alive' at the end of the SIGTERM window, but by the SIGKILL check its recorded leader
    // had exited, so no signal is authorized -- and none is sent (never a bare group signal). A leader that
    // exited is not a group that is still there: it may already have released the group by the time this
    // check ran (observed: the exit landed inside the signal round-trip, leaving a provably
    // absent group reported as unresolved). Losing signal authority is not losing the teardown, so prove
    // the absence read-only -- exactly what the SIGTERM-not-authorized branch above does.
    return awaitUnprovenGroupAbsence('leader_identity_changed_before_kill');
  }
  state = await _waitForGroupAbsent(record.pgid, graceMs, ownedProc);
  if (state === 'absent') return true;
  if (state === 'exiting') {
    // Both signal windows are spent and the group itself is provably gone (ESRCH, or EPERM with every
    // member Z/E); the ONLY outstanding evidence is the exact owned child's native `close`. Awaiting
    // that real event is the remaining proof of lifetime: the enclosing test file / harness budget owns
    // the hang bound, so no new grace constant or success-time budget is introduced here. A missing
    // native handle or promise, an error recorded before close, or a group still alive/unknown after the
    // close all stay unproven -- never inferred from elapsed time, and never attributed to a reused leader.
    const settled = await _awaitRealOwnedClose(record, ownedProc);
    if (settled === 'absent') return true;
    const settledReason = unresolved(settled, 'group_survived_kill');
    module.exports._reportUnresolvedCleanup(record, settledReason, _survivorsFor(settledReason, record));
    return false;
  }
  const survivedReason = unresolved(state, 'group_survived_kill');
  module.exports._reportUnresolvedCleanup(record, survivedReason, _survivorsFor(survivedReason, record));
  return false;
}

/**
 * Drop OUR ends of a dead owned child's stdio (the exit-hang fix, render lane).
 *
 * A ChildProcess emits `close` only once every stdio stream has reached EOF, and on the read side EOF
 * arrives only when EVERY holder of the peer (write) end is gone. A grandchild that inherited the
 * child's fd 1/2 and escaped the process group (any `detached: true` descendant -- a host/handoff/
 * spawn-helper child) keeps that peer open for its whole lifetime, so a child that is long dead can
 * never reach `close`. Measured natively on this host (node v25.2.1): with a detached
 * grandchild holding fd 1/2, the ChildProcess emitted `exit` in 13 ms and still had NOT emitted `close`
 * 6 s later, leaving both stdio handles active+referenced -- the exit-hang shape the launcher records
 * (every TAP record `ok`, no `1..N` plan ever printed; its SIGUSR2 report for a killed run names exactly
 * those active+referenced pipe handles plus a child `process` handle). Releasing the streams there makes
 * `close` fire at once and drops the handles.
 *
 * Only ever called from the 'exiting' path, i.e. after the group is PROVEN absent (ESRCH, or EPERM
 * with every member Z/E): the process is already gone, so dropping our read ends cannot hide a live
 * child -- it only stops the harness from waiting forever on EOF from a surviving inheritor. A handle
 * the VM models as a bare EventEmitter has no `destroy`, so this is a no-op there.
 */
function _releaseOwnedStdio(proc) {
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
    if (stream && typeof stream.destroy === 'function' && !stream.destroyed) {
      try { stream.destroy(); } catch { /* expected: an already-closed stdio stream */ }
    }
  }
}

/**
 * Post-window final proof: await the exact owned child's real `close`, then re-read the group state.
 * Resolves with the group state observed AFTER the close. Refuses (with the existing 'exiting'
 * classification, so the caller reports it and preserves the ownership record) whenever the handle is
 * not the exact recorded child, the close promise is missing, or a native error was recorded before
 * close -- an error is never proof of close.
 */
function _awaitRealOwnedClose(record, ownedProc) {
  if (!ownedProc || Number(ownedProc.pid) !== Number(record?.pid)) return Promise.resolve('exiting');
  if (ownedProc._renderCloseError) return Promise.resolve('exiting');
  const closePromise = ownedProc._renderClosePromise;
  if (!closePromise || typeof closePromise.then !== 'function') return Promise.resolve('exiting');
  // The process is provably gone (the caller reached 'exiting'), so a `close` still outstanding is one
  // this process can only be withholding from itself: release our own ends instead of waiting unbounded.
  _releaseOwnedStdio(ownedProc);
  return Promise.resolve(closePromise).then(() => module.exports._processGroupState(record.pgid));
}


function _renderEnv(port, memdaPort, dataDir) {
  const fakeHome = path.join(dataDir, 'home');
  const fakeBin = path.join(fakeHome, 'bin');
  const instanceId = `render-test-${port}`;
  fs.mkdirSync(path.join(fakeHome, '.claude', 'projects'), { recursive: true });
  // A configured fixture must not enter first-run setup and seed source-tree config.
  const fixtureEnv = path.join(dataDir, '.env');
  if (!fs.existsSync(fixtureEnv)) {
    fs.writeFileSync(fixtureEnv, '# Isolated rendering fixture\n', { flag: 'wx' });
  }
  // The provider config roots are pinned EXPLICITLY under the
  // isolated home. This function spreads `process.env` first, so an operator's ambient
  // CLAUDE_CONFIG_DIR / CODEX_HOME would otherwise reach both the CTM server and every fixture child
  // and let a scenario read or write real provider history. CTM_CODEX_SESSIONS_DIR is pinned too
  // because lib/codex-paths.js PREFERS it over CODEX_HOME -- pinning CODEX_HOME alone would leave the
  // effective rollout root ambient. Pinning is what makes a provider-writing fixture hermetic; it
  // never points a child at a path outside this run's data directory.
  const fakeCodexHome = path.join(fakeHome, '.codex');
  fs.mkdirSync(fakeCodexHome, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.memda'), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeClaude = resolveRenderClaudeFixture(ROOT);
  if (fs.existsSync(fakeClaude)) {
    const publishedClaude = path.join(fakeBin, 'claude');
    fs.copyFileSync(fakeClaude, publishedClaude);
    fs.chmodSync(publishedClaude, 0o755);
    // The server classifies a session's provider from its
    // command name, so a Codex-classified alt-screen session needs a `codex` PATH binary. The fake's
    // CTM_FAKE_CLAUDE_ALT_TRANSCRIPT mode (mouse-claiming alternate screen) is provider-agnostic, so the
    // same fixture is published under both names.
    const publishedCodex = path.join(fakeBin, 'codex');
    fs.copyFileSync(fakeClaude, publishedCodex);
    fs.chmodSync(publishedCodex, 0o755);
  }
  // The render server
  // hands this env to every fixture child, so its PATH is REBUILT from the sandbox
  // allow-list (shim dir first, then fakeBin) instead of prepending fakeBin to the
  // inherited PATH. The inherited tail -- whose entry 1 can be a managed plugin `gh`
  // wrapper -- is never carried over, so a missing fake `claude`/`codex` fixture can no
  // longer fall through to a real installed CLI. CTM_TEST_AGENT_LAUNCH_DISABLED is what
  // makes that fall-through refusal loud.
  const renderEnv = {
    ...process.env,
    HOME: fakeHome,
    CLAUDE_CONFIG_DIR: path.join(fakeHome, '.claude'),
    CODEX_HOME: fakeCodexHome,
    CTM_CODEX_SESSIONS_DIR: path.join(fakeCodexHome, 'sessions'),
    CTM_CODEX_ARCHIVED_SESSIONS_DIR: path.join(fakeCodexHome, 'archived_sessions'),
    CTM_TEST_AGENT_LAUNCH_DISABLED: '1',
    // Only read when the sandbox guard is disabled (CTM_SANDBOX_CLI_GUARD=0, the negative
    // control): with the guard on, buildSandboxCliEnv replaces PATH with
    // sandboxPath({prepend:[fakeBin]}) = shim dir, fakeBin, allow-list dirs, system tail.
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
    CTM_PORT: String(port),
    MEMDA_PORT: String(memdaPort),
    MEMDA_MCP_GATEWAY_PORT: String(memdaPort),
    MEMDA_MCP_GATEWAY_TOKEN: '',
    DEV_CTM_PORT: String(port),
    DEV_MEMDA_PORT: String(memdaPort),
    CTM_TEST_DIAGNOSTICS: '1',
    // Opt in to the dev-port-only writer-wedge route (server.js /api/diagnostics/test/db-owner-wedge)
    // that image-upload-priority-wedge.spec.js drives; it 404s without this.
    CTM_TEST_DB_OWNER_WEDGE: '1',
    CTM_DATA_DIR: dataDir,
    MEMDA_DATA_DIR: dataDir,
    CTM_HOST: '127.0.0.1',
    CTM_TLS_CERT: '',
    CTM_TLS_KEY: '',
    // Pin both process discovery and durable ownership to the same isolated identity.
    // Inheriting a parent CTM_INSTANCE_ID makes fixtures look like remote-owned mirrors:
    // the terminal still renders, but the owner guard correctly refuses every input byte.
    CTM_INSTANCE_ID: instanceId,
    CTM_INSTANCE_TAG: instanceId,
    CTM_SESSION_HOST_PROCESS: '1',
    CTM_SESSION_HOST_POOL: '1',
    CTM_SKIP_DOTENV: '1',
    // Rendering scenarios deliberately hold fake providers before their first frame so they can
    // assert the covered/queued-input state. Keep the production watchdog out of that controlled
    // wait; its 25-second policy has dedicated timer tests, while browser startup on loaded CI
    // hosts can itself consume that budget.
    CTM_RESUME_FIRSTBYTE_MS: process.env.CTM_RENDER_RESUME_FIRSTBYTE_MS || '600000',
    CTM_RESUME_TERMINAL_CLEAR_MS: process.env.CTM_RENDER_RESUME_TERMINAL_CLEAR_MS || '600000',
    // The production quiet-turn verdict is deliberately ten minutes. Browser coverage needs
    // the same policy at its supported minimum so the end-to-end stalled/recovery flow can
    // complete inside a bounded test without weakening production behavior.
    CTM_TURN_OUTPUT_QUIET_BACKSTOP_MS:
      process.env.CTM_RENDER_TURN_OUTPUT_QUIET_BACKSTOP_MS || '60000',
    MEMDA_DISABLED: '',
    MEMDA_SUPERVISOR_DISABLED: '1',
    MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '',
    CTM_DISABLE_SCHEDULER: '1',
    // B19: no update check against the public npm registry -- a newer published create-memda
    // otherwise opens #update-wizard over every spec's click targets.
    CTM_DISABLE_UPDATE_CHECKS: '1',
    // Browser fixtures frequently use a Node symlink whose filename contains "codex" so the
    // product exercises Codex status/rendering branches. Never inherit primary-only launch or
    // tunnel policy into that isolated process: Codex CLI flags make the Node fixture exit, and
    // tunnel recovery performs unrelated external network work during a loopback-only test.
    CTM_CODEX_SANDBOX: process.env.CTM_RENDER_CODEX_SANDBOX || '0',
    CTM_DISABLE_MS_TUNNEL_RECOVERY: '1',
    // Rendering acceptance runs the complete v5 protocol while production
    // rollout remains independently staged behind env flags. Individual
    // scenarios can still force a legacy arm with an explicit `0`.
    CTM_TYPING_E2E_TELEMETRY: process.env.CTM_RENDER_TYPING_E2E_TELEMETRY ?? '1',
    CTM_STREAM_STATUS_PATCH_V2: process.env.CTM_RENDER_STREAM_STATUS_PATCH_V2 ?? '1',
    CTM_STATE_SYNC_CLIENT_LEDGER_V2: process.env.CTM_RENDER_STATE_SYNC_CLIENT_LEDGER_V2 ?? '1',
    CTM_STATE_SYNC_INTERACTIVE_SUPERSEDE: process.env.CTM_RENDER_STATE_SYNC_INTERACTIVE_SUPERSEDE ?? '1',
    CTM_BROWSER_QOS_V2: process.env.CTM_RENDER_BROWSER_QOS_V2 ?? '1',
    CTM_VISIBLE_REVISION_WATCHDOG: process.env.CTM_RENDER_VISIBLE_REVISION_WATCHDOG ?? '1',
    CTM_STATE_SYNC_BASELINE_V2: process.env.CTM_STATE_SYNC_BASELINE_V2 ?? '1',
    CTM_ACK_STALL_TARGET_V2: process.env.CTM_ACK_STALL_TARGET_V2 ?? '1',
    CTM_STATE_SYNC_RECEIPTS: process.env.CTM_STATE_SYNC_RECEIPTS ?? '1',
    CTM_SEED_APPEND_V2: process.env.CTM_SEED_APPEND_V2 ?? '1',
    CTM_SEED_SINGLE_FLIGHT: process.env.CTM_SEED_SINGLE_FLIGHT ?? '1',
    CTM_RECONCILE_DAMPING: process.env.CTM_RECONCILE_DAMPING ?? '1',
    CTM_SNAPSHOT_PTY_GRID: process.env.CTM_SNAPSHOT_PTY_GRID ?? '1',
    CTM_FLOW_SEED_EXEMPT: process.env.CTM_FLOW_SEED_EXEMPT ?? '1',
    // Browser scenarios own their synthetic PTY lifecycle and assert exact
    // attach/restore ordering. Host swap pressure must not park those fixtures
    // mid-assertion; pressure parking has dedicated policy/runtime tests.
    CTM_PRESSURE_PARK: '0',
  };
  return _normalizeFixtureColorEnv(buildSandboxCliEnv({
    baseEnv: renderEnv,
    prepend: [fakeBin],
    stateDir: fakeHome,
  }));
}

async function _startFakeMemdaServer(memdaPort, dataDir, { onSpawn } = {}) {
  if (!await module.exports._waitForPortFree(memdaPort)) {
    // A reserved port that is still unbindable is a reserve->bind race and always a retryable
    // collision. Measured: an established outbound socket whose local port is P does
    // NOT block listen(P) -- Node sets SO_REUSEADDR -- so what can hold a RELEASED ephemeral port is
    // another process's listen(0); re-reserving the pair is the only correct response either way.
    const pids = module.exports._listenerPids(memdaPort);
    const err = new Error(`Fake Memda port ${memdaPort} is still in use (${pids.length ? `listener pid ${pids.join(',')}` : 'no listener: ephemeral socket'})`);
    err.code = 'EADDRINUSE';
    err.renderPortCollision = true;
    throw err;
  }
  // process.execPath = the pinned node the test runner is on; PATH `node` may
  // be a different major than the pinned ABI and would be rejected by the guard.
  // In a worker the fake keeps its output in its OWN file, so a start timeout's message is the
  // fake's stderr alone (globalSetup already holds the fake's stderr through a pipe).
  const ownStdioFile = _inPlaywrightWorker() ? _fakeMemdaStdioFile(memdaPort) : null;
  fakeMemdaProcess = spawn(process.execPath, ['packages/ctm/tests/rendering/helpers/fake-memda-server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      MEMDA_PORT: String(memdaPort),
      MEMDA_DATA_DIR: dataDir,
    },
    stdio: _childStdio(ownStdioFile),
    detached: true,
  });
  if (ownStdioFile) fakeMemdaProcess._stdioFile = ownStdioFile;
  fakeMemdaProcess._record = _recordProcess(fakeMemdaProcess);
  onSpawn?.(fakeMemdaProcess._record);
  if (!fakeMemdaProcess._record?.start) {
    module.exports._reportUnresolvedCleanup(fakeMemdaProcess._record, 'spawn_birth_unavailable');
    throw new Error('Fake Memda process identity is unavailable');
  }
  _attachServerLogging(fakeMemdaProcess);
  try {
    await _waitForHealthy({ proc: fakeMemdaProcess, record: fakeMemdaProcess._record, port: memdaPort, timeoutMs: FAKE_MEMDA_HEALTH_TIMEOUT_MS, label: 'Fake Memda' });
  } catch (error) {
    // A fake that never ANSWERS is not a fake that collided -- it spent the whole startup budget
    // and may simply have been descheduled. Tag the deadline failure (and only it) so
    // _startReservedPair can take ONE fresh reservation and retry; the child itself is already cleaned
    // up by the caller (globalSetup's cleanupFailedAttempt / _spawnRenderPair's catch).
    if (/did not start within/.test(String(error?.message || ''))) {
      error.renderStartTimeout = true;
      error.fakeMemdaPid = fakeMemdaProcess.pid;
      error.healthTimeoutMs = FAKE_MEMDA_HEALTH_TIMEOUT_MS;
    }
    throw error;
  }
}

/**
 * Synchronous emergency cleanup — for use in signal handlers / process.on('exit').
 */
function _emergencyCleanup() {
  if (_cleanupDone) return;
  // Only the process that OWNS the server (i.e., the one that ran
  // globalSetup and spawned serverProcess) is responsible for tearing
  // down. Playwright spawns separate worker processes for tests; each
  // worker requires this module and registers its own signal handlers,
  // so without this guard a worker exit (e.g. between specs) would
  // unlink the run's port file and break every subsequent test.
  if (!_ownsLifecycleCleanup) return;
  if (process.env.CTM_TEST_DEBUG_CLEANUP) {
    console.error('[render-test] _emergencyCleanup triggered by:', new Error().stack.split('\n').slice(1, 4).join('\n'));
  }
  let info;
  let hasReadableInfo = false;
  try {
    info = JSON.parse(fs.readFileSync(_getPortFile(), 'utf8'));
    _validateServerInfo(info);
    hasReadableInfo = true;
  } catch {}
  const server = hasReadableInfo ? info.server : serverProcess?._record;
  const fake = hasReadableInfo ? info.fakeMemda : fakeMemdaProcess?._record;
  _signalRecordedProcess(server, 'SIGTERM');
  _signalRecordedProcess(fake, 'SIGTERM');
  if (hasReadableInfo && info.spare) {
    _signalRecordedProcess(info.spare.server, 'SIGTERM');
    _signalRecordedProcess(info.spare.fakeMemda, 'SIGTERM');
  }
  // Exit handlers cannot await proof of group absence.  Preserve the ownership
  // record for a later diagnostic/teardown rather than claiming cleanup here.
}

// Register cleanup on all exit paths so interrupted runs don't leak processes
process.on('exit', _emergencyCleanup);
process.on('SIGINT', () => { _emergencyCleanup(); process.exit(130); });
process.on('SIGTERM', () => { _emergencyCleanup(); process.exit(143); });
// IMPORTANT: do NOT clean up on uncaughtException. Playwright throws its own
// ENOENT on trace artifacts (e.g. test-results/.playwright-artifacts-*/*.zip)
// and those should not kill the dev server. Let Playwright's own handler deal
// with its internals; the 'exit' handler still runs for genuine process exit.
process.on('uncaughtException', (err) => {
  const msg = err && err.message ? err.message : String(err);
  console.error('[render-test] Uncaught exception (non-fatal):', msg);
});

const FAKE_MEMDA_HELPER_MARKER = 'tests/rendering/helpers/fake-memda-server.js';

/**
 * Name-keyed reap of pre-existing orphaned fake-memda-server.js helpers —
 * random ports cannot safely establish process ownership, and the helper itself had
 * no parent-death watch before this fix, so interrupted Playwright worker runs leaked
 * `detached: true` helpers reparented to launchd, ppid 1.
 *
 * Only ever touches a process whose ppid is an orphan parent (pid 1, or on Linux the user's
 * subreaper -- packages/shared/orphan-parents.js; definitively orphaned — a live run's
 * helper always has a live parent) AND whose uid matches ours AND whose command line
 * matches the helper script. Never uses pkill/shell globs — the candidate pids come from
 * a narrow `pgrep -P <orphan parent> -U <uid> -f <helper>` per orphan parent, each candidate is then read with its own
 * `ps` row, and those rows are what the match is made and tested against. No whole-table
 * `ps -ax` read: one stuck process elsewhere on the host blocks that form for as long as
 * its kernel read is stuck (measured on this harness's boot path).
 */
async function reapOrphanedFakeMemdaHelpers({ graceMs = PROCESS_GROUP_GRACE_MS, processTable = null, orphanParents = orphanParentPids() } = {}) {
  const reaped = [];
  let out;
  if (processTable !== null) {
    if (typeof processTable !== 'string') return reaped;
    out = processTable;
  } else {
    // Candidates come from pgrep's ppid/uid/command filter (never a whole-table scan); the per-pid rows
    // below are the authority, so the ownership rules are exactly the ones the parser enforces.
    // One narrow pgrep per orphan parent: pid 1, plus on Linux the `systemd --user` subreaper an orphan
    // is actually reparented to (packages/shared/orphan-parents.js).
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const candidates = [];
    for (const parent of orphanParents) {
      const args = ['-P', String(parent), '-f', FAKE_MEMDA_HELPER_MARKER];
      if (uid !== null) args.push('-U', String(uid));
      const found = _pgrepPids(args);
      if (found === null) return reaped;
      candidates.push(...found);
    }
    out = _psRowsFor(candidates, 'pid=,ppid=,uid=,command=').join('\n');
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const uid = Number(m[3]);
    const command = m[4];
    if (pid === process.pid) continue;
    if (!orphanParents.has(ppid)) continue; // never touch a process with a live parent
    if (myUid !== null && uid !== myUid) continue;
    if (!command.includes(FAKE_MEMDA_HELPER_MARKER)) continue;
    try {
      process.kill(pid, 'SIGTERM');
      reaped.push(pid);
    } catch {
      /* expected: process may have exited between the ps snapshot and this kill */
    }
  }
  if (reaped.length) {
    await new Promise((resolve) => setTimeout(resolve, graceMs));
    for (const pid of reaped) {
      if (_processAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already exited */ } // host-kill: orphaned fake-Memda HELPER reaped by FAKE_MEMDA_HELPER_MARKER (orphan parents only) -- not a session host, so there is nothing to hand to sigkillSessionHost()
      }
    }
  }
  return reaped;
}

const SESSION_HOST_MARKERS = ['workers/session-host-pool-process.js', 'workers/session-host-process.js'];

/**
 * Reap the session-host pool workers (and standalone session hosts) a render server left
 * behind. They are spawned detached and, when their server dies, deliberately LINGER with
 * their PTYs alive (restart/resume survival) — so a fresh server per spec file orphans the
 * previous file's workers for the linger window. Ownership is proven by the data dir: every
 * worker inherits `CTM_DATA_DIR` from the server env, and macOS `ps -E` prints each own
 * process's environment after its command. A row matches only when its CTM_DATA_DIR value is
 * exactly `dataDir` or under `dataDir/`. The caller must already have stopped the server.
 *
 * The candidate hosts are named by `pgrep -U <uid> -f <session-host script>` and each one's environment
 * is read with its OWN `ps -Eo ... -p <pid>` row, so the census is proportional to the hosts left behind
 * rather than to every process on the machine (a whole-table `ps -axEo` is the form a stuck process
 * blocks; see _pgrepPids).
 */
async function reapSessionHostsForDataDir(dataDir, { graceMs = PROCESS_GROUP_GRACE_MS, processTable = null } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('reapSessionHostsForDataDir requires a non-empty dataDir');
  const reaped = [];
  let out;
  if (processTable !== null) {
    if (typeof processTable !== 'string') return reaped;
    out = processTable;
  } else {
    // pgrep narrows to the candidate hosts by command-line marker + uid; each candidate's environment is
    // then read one pid at a time (never a whole-table `ps -axEo`, whose 64 MiB of args/env is both the
    // expensive read and the one that blocks on a stuck process). The ownership rules below are unchanged:
    // a row matches only when it carries the marker AND its CTM_DATA_DIR is exactly dataDir or under it.
    const args = [];
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null) args.push('-U', String(uid));
    const candidates = new Set();
    for (const marker of SESSION_HOST_MARKERS) {
      const pids = _pgrepPids([...args, '-f', marker]);
      if (pids === null) return reaped;
      for (const pid of pids) candidates.add(pid);
    }
    out = _psRowsFor([...candidates], 'pid=,ppid=,uid=,command=', { environment: true }).join('\n');
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const uid = Number(m[3]);
    const command = m[4];
    if (pid === process.pid) continue;
    if (myUid !== null && uid !== myUid) continue;
    if (!SESSION_HOST_MARKERS.some((marker) => command.includes(marker))) continue;
    let owned = false;
    for (const t of command.matchAll(/(^|\s)CTM_DATA_DIR=(\S+)/g)) {
      if (t[2] === dataDir || t[2].startsWith(dataDir + '/')) { owned = true; break; }
    }
    if (!owned) continue;
    try {
      process.kill(pid, 'SIGTERM');
      reaped.push(pid);
    } catch {
      /* expected: process may have exited between the ps snapshot and this kill */
    }
  }
  if (reaped.length) {
    await new Promise((resolve) => setTimeout(resolve, graceMs));
    for (const pid of reaped) {
      if (_processAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already exited */ } // host-kill: session hosts identified from the process table by CTM_DATA_DIR ownership, so no ChildProcess handle exists to pass to sigkillSessionHost(); the pre-exec spawn-helper sweep runs right after every call (reapStuckSpawnHelpers, globalTeardown/stopServer)
      }
    }
    console.log(`[render-test] Reaped ${reaped.length} session host(s) for ${dataDir}`);
  }
  return reaped;
}

async function globalSetup() {
  resolveRunId();
  const portFile = _getPortFile();
  const logFile = _getLogFile();
  process.env.CTM_RENDER_PORT_FILE = portFile;
  process.env.CTM_RENDER_LOG_FILE = logFile;

  // Reap any pre-existing orphaned fake-memda-server.js helpers before starting a
  // fresh one. This is a defense-in-depth sweep alongside the helper's own
  // parent-death watch (fake-memda-server.js) — belt-and-suspenders.
  await reapOrphanedFakeMemdaHelpers();

  // NO "kill whatever's listed in the leftover
  // port file" sweep here any more. The port file is at a run-id-scoped path
  // (this run's id is fresh every process, unless the caller pinned one), so a
  // stale entry from a genuinely different run is simply never seen here —
  // and a deliberately reused run id must still prove PID-and-birth ownership
  // before it can signal any child.

  // Reserve both ports by holding real bound
  // sockets (port 0 for the first, then the immediately-following port for
  // the second) instead of a probe-then-discard scan over a fixed
  // [4100, 4999] range -- no window where a chosen port can be stolen by a
  // concurrent run while the reservation remains open. Releasing a socket for
  // its child bind is not atomic: a positively observed pre-spawn collision may
  // reselect a pair; an untyped post-spawn failure is reported safely.
  //
  // Kept as a PAIR (port, port+1), not two fully independent port-0 binds:
  // decoupling them would touch how the CTM dev instance discovers Memda's
  // port (MEMDA_PORT is already independently configurable — see
  // lib/server-config.js — but `restartServer`/`stopFakeMemdaServer`/
  // `ensureFakeMemdaServer` all still derive the Memda port as
  // `info.port + 1` in several places) — a wider change than this file's scope.
  const dataDir = _getDataDir();
  _cleanupDone = false; // Reset for this run
  await _startReservedPair({
    prepare: async (reserved) => {
      reserved.fakeMemda = null;
      reserved.server = null;
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
      fs.mkdirSync(dataDir, { recursive: true });
      const selected = resolveServerRoot();
      reserved._selected = selected;
      reserved._env = { ..._renderEnv(reserved.port, reserved.memdaPort, dataDir), CTM_RENDER_SERVER_ROOT: selected.root };
    },
    cleanupFailedAttempt: async (reserved) => {
      const fake = reserved.fakeMemda;
      const server = reserved.server;
      const fakeClean = await _cleanupRecordedProcess(fake);
      const serverClean = await _cleanupRecordedProcess(server);
      return fakeClean && serverClean;
    },
    startFake: async (reserved) => {
      const port = reserved.port; const memdaPort = reserved.memdaPort;
      const selected = reserved._selected;
      try {
        await _startFakeMemdaServer(memdaPort, dataDir, { onSpawn: fakeMemda => { reserved.fakeMemda = fakeMemda; _ownsLifecycleCleanup = true; fs.writeFileSync(portFile, JSON.stringify({ port, memdaPort, dataDir, serverRoot: selected.root, server: null, fakeMemda, fileKey: null, fileSeq: 0 })); } });
      } catch (error) {
        // The probe in _startFakeMemdaServer can pass and the child's own listen still lose the
        // reserve->bind race; that `listen EADDRINUSE ...:<memdaPort>` crash is a collision too.
        throw _tagPortCollision(error, [port, memdaPort]);
      }
    },
    startCtm: async (reserved) => {
      const { port, memdaPort } = reserved; const selected = reserved._selected;
      serverProcess = spawn(process.execPath, [selected.entry], { cwd: selected.root, env: reserved._env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      serverProcess._record = _recordProcess(serverProcess);
      if (!serverProcess._record) throw new Error('CTM server process identity is unavailable');
      reserved.server = serverProcess._record;
      fs.writeFileSync(portFile, JSON.stringify({ port, memdaPort, dataDir, serverRoot: selected.root, server: serverProcess._record, fakeMemda: fakeMemdaProcess && fakeMemdaProcess._record, fileKey: null, fileSeq: 0 }));
      _ownsLifecycleCleanup = true; _attachServerLogging(serverProcess);
      try {
        await _waitForHealthy({
          proc: serverProcess,
          record: serverProcess._record,
          port,
          timeoutMs: SERVER_START_TIMEOUT_MS,
          label: 'Server',
        });
      } catch (error) {
        throw _tagPortCollision(error, [port, memdaPort]);
      }
      console.log(`[render-test] Dev server started on port ${port} (pgid ${serverProcess.pid}) — log: ${logFile}`);
    },
  });
}

async function globalTeardown() {
  let info, dataDir;
  try {
    info = JSON.parse(fs.readFileSync(_getPortFile(), 'utf8'));
    _validateServerInfo(info);
    // The RUN dir, not info.dataDir: per-file dirs (f-<n>) live inside it and go with it.
    dataDir = _getDataDir();
  } catch (error) {
    const localServer = serverProcess?._record;
    const localFake = fakeMemdaProcess?._record;
    if (localServer || localFake) {
      const localServerClean = await _cleanupRecordedProcess(localServer);
      const localFakeClean = await _cleanupRecordedProcess(localFake);
      const localClean = localServerClean && localFakeClean;
      if (!localClean) throw new Error('Unable to verify render-harness local process-group cleanup; preserving ownership record');
    }
    throw new Error(`Render-harness ownership record is unreadable: ${error.message}`);
  }

  // A spare being booted by this process: let it settle first so it cannot publish into a record
  // this teardown is about to delete. Its own failure path cleans what it started.
  if (_spareProcs.inFlight) await _spareProcs.inFlight;
  try { info = getServerInfo(); } catch { /* expected: keep the record read above if it vanished */ }
  const serverClean = await _cleanupRecordedProcess(info?.server);
  const fakeClean = await _cleanupRecordedProcess(info?.fakeMemda);
  const spareServerClean = await _cleanupRecordedProcess(info?.spare?.server);
  const spareFakeClean = await _cleanupRecordedProcess(info?.spare?.fakeMemda);
  if (!serverClean || !fakeClean || !spareServerClean || !spareFakeClean) {
    throw new Error('Unable to verify render-harness process-group cleanup; preserving ownership record');
  }

  await reapSessionHostsForDataDir(dataDir);
  reapStuckSpawnHelpers({ log: (m) => console.log('[render-test] ' + m) });

  _cleanupDone = true;
  _ownsLifecycleCleanup = false;

  // Close log stream
  if (_serverLogStream) {
    try {
      _serverLogStream.write(`[render-test] Log file closed at ${new Date().toISOString()}\n`);
      _serverLogStream.end();
    } catch {}
    _serverLogStream = null;
  }

  // Clean up data dir and port file
  if (dataDir) {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
  try { fs.unlinkSync(_getPortFile()); } catch {}
}

function getServerInfo() {
  const portFile = _getPortFile();
  if (process.env.CTM_TEST_DEBUG_CLEANUP && !fs.existsSync(portFile)) {
    console.error('[render-test] getServerInfo: PORT_FILE missing, path=' + portFile + ' _cleanupDone=' + _cleanupDone);
  }
  const info = JSON.parse(fs.readFileSync(portFile, 'utf8'));
  _validateServerInfo(info);
  return info;
}

// The run data dir itself, or one of its per-file children `<runDir>/f-<n>` (freshServerForFile).
function _isValidDataDir(dataDir) {
  const runDir = _getDataDir();
  if (dataDir === runDir) return true;
  return typeof dataDir === 'string' && path.dirname(dataDir) === runDir && /^f-\d+$/.test(path.basename(dataDir));
}

function _validateServerInfo(info) {
  const isSafePort = (port) => Number.isInteger(port) && port > 0 && port !== 3456 && port !== 3457;
  const isIdentityRecord = (record) => {
    if (!record || Array.isArray(record) || typeof record !== 'object') return false;
    const pid = record.pid;
    return Number.isInteger(pid) && pid > 1 && pid !== process.pid && record.pgid === pid
      && Object.hasOwn(record, 'start')
      && (record.start === null || (typeof record.start === 'string' && record.start));
  };
  if (!info || Array.isArray(info) || typeof info !== 'object'
    || !Object.hasOwn(info, 'server') || !Object.hasOwn(info, 'fakeMemda')
    || !isSafePort(info.port) || !isSafePort(info.memdaPort)
    || !_isValidDataDir(info.dataDir)
    || (Object.hasOwn(info, 'fileKey') && info.fileKey !== null && !(typeof info.fileKey === 'string' && info.fileKey))
    || (info.fileSeq !== undefined && !(Number.isInteger(info.fileSeq) && info.fileSeq >= 0))
    || (info.server !== null && !isIdentityRecord(info.server))
    || (info.fakeMemda !== null && !isIdentityRecord(info.fakeMemda))
    || (info.spare !== undefined && info.spare !== null && !(typeof info.spare === 'object' && !Array.isArray(info.spare)
      && isSafePort(info.spare.port) && isSafePort(info.spare.memdaPort)
      && _isValidDataDir(info.spare.dataDir) && info.spare.dataDir !== _getDataDir()
      && Number.isInteger(info.spare.fileSeq) && info.spare.fileSeq >= 0
      && (info.spare.server == null || isIdentityRecord(info.spare.server))
      && (info.spare.fakeMemda == null || isIdentityRecord(info.spare.fakeMemda))))) {
    throw new Error('ownership record has invalid structure or data directory');
  }
  return info;
}

function _writeServerInfoPatch(patch) {
  const current = getServerInfo();
  fs.writeFileSync(_getPortFile(), JSON.stringify({ ...current, ...patch }));
}

// The spare slot of the port file (see prepareSparePair). Merges into the current spare record.
function _patchSpareRecord(patch) {
  const current = getServerInfo();
  _writeServerInfoPatch({ spare: { ...(current.spare || {}), ...patch } });
}

function _memdaPortFromInfo(info) {
  return Number(info.memdaPort || (Number(info.port || 0) + 1));
}

async function stopFakeMemdaServer() {
  const info = getServerInfo();
  const memdaPort = _memdaPortFromInfo(info);
  if (!await _cleanupRecordedProcess(info.fakeMemda)) throw new Error('Unable to verify Fake Memda process-group cleanup');
  if (!await _waitForPortFree(memdaPort)) throw new Error(`Fake Memda port ${memdaPort} is still in use after stop`);
  fakeMemdaProcess = null;
  _writeServerInfoPatch({ fakeMemda: null });
}

/**
 * Respawn the fake Memda on the recorded `memdaPort` (the live CTM's frozen `MEMDA_PORT`).
 *
 * A busy port has THREE states, not two. Besides "our verified live fake" and "a foreign listener",
 * the port can still be held by the fake we recorded ourselves while it exits: its LISTEN socket is
 * still up but its birth stamp no longer resolves (`ps` unreadable under load, or the pid already
 * reaped), or nothing LISTENs at all yet the socket is not released (the dying group's own
 * connections / the kernel's TIME_WAIT). Both are OUR OWN port, so they run the owned-process cleanup
 * and then WAIT for the port instead of failing. `_isPortFree` is a disjunction (no listener AND
 * bindable), so "not free" is not evidence of a listener: only a listener that is genuinely not this
 * record's pid is a foreign steal, and that still throws.
 */
async function ensureFakeMemdaServer() {
  const info = getServerInfo();
  const memdaPort = _memdaPortFromInfo(info);
  if (!await _isPortFree(memdaPort)) {
    const record = info.fakeMemda;
    const recordPid = Number(record?.pid);
    const recordPidIsValid = Number.isInteger(recordPid) && recordPid > 0;
    // One lsof look-up: it is the expensive part of this decision, and both branches below need it.
    const listenerPids = _listenerPids(memdaPort);
    const verified = recordPidIsValid
      && typeof record.start === 'string' && record.start
      && module.exports._processStart(record.pid) === record.start
      && listenerPids.includes(String(record.pid));
    if (verified) return;
    if (listenerPids.length && !(recordPidIsValid && listenerPids.includes(String(recordPid)))) {
      throw new Error(`Fake Memda port ${memdaPort} is occupied by an unverified listener`);
    }
    // Ours: no listener at all, or the listener carries our own recorded pid. Never signal a process
    // whose birth does not verify (_cleanupRecordedProcess refuses that on its own), and never claim
    // success without proof: a port that is still held after both windows fails loudly below.
    if (!await _cleanupRecordedProcess(info.fakeMemda)) {
      throw new Error('Unable to verify prior Fake Memda process-group cleanup');
    }
    if (!await _waitForPortFree(memdaPort)) {
      throw new Error(`Fake Memda port ${memdaPort} is still in use after stop`);
    }
  }
  if (!await _cleanupRecordedProcess(info.fakeMemda)) {
    throw new Error('Unable to verify prior Fake Memda process-group cleanup');
  }
  let spawnedRecord = null;
  try {
    await _startFakeMemdaServer(memdaPort, info.dataDir, {
      onSpawn: (fakeMemda) => { spawnedRecord = fakeMemda; _writeServerInfoPatch({ fakeMemda, memdaPort }); },
    });
  } catch (error) {
    if (!await _cleanupRecordedProcess(spawnedRecord)) throw new Error('Unable to verify partial Fake Memda cleanup');
    throw error;
  }
}

async function _isPortFree(port) {
  return _listenerPids(port).length === 0 && await _canBindPort(port);
}

// Bind a real socket on port 0 (OS picks a free
// ephemeral port), read the actual bound port back, and return it still
// LISTENING -- the caller decides when it's safe to close and hand the port
// to a real server. Never guesses a port and probes it; the OS-assigned port
// is guaranteed free at bind time and stays reserved by us until we close it.
function _reservePort(preferredPort = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    // A reservation must never hold a client connection. A page that reconnects to a held
    // restart port would otherwise be accepted and parked, and server.close(cb) waits for every
    // accepted connection, so releasing the port for the child's spawn would hang. Reset instead.
    server.on('connection', (socket) => socket.destroy());
    server.listen(preferredPort, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

// Reserves a (port, port+1) pair by holding both sockets open -- port 0 for
// the first (OS-assigned, no TOCTOU), then an explicit bind attempt on
// port+1; if that second bind fails (something else already owns port+1),
// releases the first and retries with a fresh port 0 bind. Both sockets stay
// open in the returned `closeAll()` until the caller is ready to hand the
// ports to real servers -- see the "held probe sockets" note in globalSetup.
//
// The numbered pair comes from this run's broker lease
// (`pickAdjacentPorts`, block 42000-42959) whenever the process has one, because a port that must
// be re-bound LATER -- the fake Memda's same-port respawn -- cannot be re-taken from the OS
// ephemeral range, where any other process's listen(0) may hold it. `listen(0)` (port 0 for the
// first, `first.port + 1` for the second) stays only as the no-lease fallback.
async function _reserveFreePortPair({ attempts = 50, leasePair } = {}) {
  // Declared in the body rather than as a default-parameter expression on purpose: this function is
  // also extracted and evaluated in an isolated vm context by render-dev-server-identity.test.js case
  // (e), which supplies the module's own globals only, so an outer-scope reference would throw there.
  async function defaultLeasePair() {
    if (!process.env.CTM_TEST_SLOT_RESERVATION) return null;
    try {
      const { port, nativePort } = require('../../helpers/server-fixture').pickAdjacentPorts();
      return [port, nativePort];
    } catch (error) {
      // report: a present-but-unusable reservation must not fail a whole render run. Null here means
      // this attempt takes the listen(0) fallback above -- exactly the previous behaviour -- while the
      // next attempt asks the broker for another pair.
      console.warn(`[render-test] CTM_TEST_SLOT_RESERVATION is present but unusable (${error?.message}); reserving a listen(0) pair instead`);
      return null;
    }
  }
  for (let i = 0; i < attempts; i++) {
    const leased = leasePair ? await leasePair() : await defaultLeasePair();
    let first;
    try {
      first = await _reservePort(leased ? leased[0] : 0);
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
      continue;
    }
    // `first.port + 1` is 65536 when the kernel hands out the top of the range, and
    // _reservePort(65536) throws RangeError ERR_SOCKET_BAD_PORT -- not EADDRINUSE, so this loop
    // rethrew it instead of retrying (ledger). Release and take the next attempt.
    if (first.port === 65535) {
      await first.close();
      continue;
    }
    let second;
    try {
      second = await _reservePort(leased ? leased[1] : first.port + 1);
    } catch (error) {
      await first.close();
      if (error?.code !== 'EADDRINUSE') throw error;
      continue;
    }
    return {
      port: first.port,
      memdaPort: second.port,
      closeCtm: async () => first.close(),
      closeMemda: async () => second.close(),
      closeAll: async () => {
        await first.close();
        await second.close();
      },
    };
  }
  throw new Error('Could not reserve a free CTM render-test port pair');
}

async function _startReservedPair({ reservePair = _reserveFreePortPair, prepare, startFake, startCtm, cleanupFailedAttempt, attempts = 50 } = {}) {
  // At most ONE attempt may be lost to a fake Memda that spent its whole startup budget without
  // answering. A timeout is not evidence of a collision, so it does not get the collision loop's
  // unbounded retry -- exactly two attempts, then the error names both children's pids.
  const fakeStartTimeouts = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    const reserved = await reservePair();
    try {
      await prepare?.(reserved);
      await reserved.closeMemda();
      await startFake(reserved);
      await reserved.closeCtm();
      return await startCtm(reserved);
    } catch (error) {
      const cleaned = await cleanupFailedAttempt?.(reserved, error);
      if (cleaned === false) throw new Error('Unable to verify partial render-harness cleanup');
      if (error?.code === 'EADDRINUSE' && error?.renderPortCollision === true) continue;
      if (error?.renderStartTimeout === true) {
        fakeStartTimeouts.push({ pid: error.fakeMemdaPid, ms: error.healthTimeoutMs });
        if (fakeStartTimeouts.length === 1) {
          console.log(`[render-test] fake Memda pid ${error.fakeMemdaPid} produced no health in ${error.healthTimeoutMs}ms; retrying once on a new pair`);
          continue;
        }
        const first = fakeStartTimeouts[0];
        error.message = `${error.message}\n[render-test] fake Memda produced no health twice: attempt 1 pid ${first.pid} (${first.ms}ms), attempt 2 pid ${error.fakeMemdaPid} (${error.healthTimeoutMs}ms)`;
        throw error;
      }
      throw error;
    } finally {
      await reserved.closeAll();
    }
  }
  throw new Error('Could not start a free CTM render-test port pair');
}

/**
 * Wait until no process is listening on a port.
 */
async function _waitForPortFree(port, timeoutMs = SERVER_START_TIMEOUT_MS) {
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 5000);
  while (true) {
    if (await _isPortFree(port)) return true;
    if (Date.now() >= deadline) return false;
    /* timing-keep: port probe, the caller falls back (freshServerForFile abandons the pair) */
    await new Promise(resolve => setTimeout(resolve, Math.min(200, deadline - Date.now())));
  }
}

/**
 * Tag an error as a retryable port collision when its text (which carries the child's recent
 * stderr) shows an EADDRINUSE naming one of this pair's ports -- the fake Memda's own
 * `listen EADDRINUSE ...:<memdaPort>` crash or CTM's `[FATAL] primary listener ...:<port>:
 * EADDRINUSE after 5 attempts`. A child that dies of EADDRINUSE is "exited early" with no `code`,
 * so without this tag the retry loop would treat a foreign listener as a hard failure.
 */
function _tagPortCollision(error, ports, extraText = '') {
  if (!error || typeof error !== 'object' || error.renderPortCollision === true) return error;
  const text = `${error.message || ''}\n${extraText || ''}`;
  const hit = text.split('\n').some((line) => /EADDRINUSE/.test(line)
    && ports.some((p) => new RegExp(`:${Number(p)}(?!\\d)`).test(line)));
  if (hit) { error.code = 'EADDRINUSE'; error.renderPortCollision = true; }
  return error;
}

/**
 * Spawn the fake Memda and the CTM server on a port pair, wait for health, and write the
 * full port file. The ONE spawn path shared by restartServer (same data dir, env ⊕ overrides)
 * and freshServerForFile (new per-file data dir, base env only). On any failure the partial
 * pair is cleaned up and the error rethrown.
 *
 * `record` = fields of the final port file besides the process records
 * (dataDir, fileKey, fileSeq); `startPatch` = the same fields, patched into the port file
 * while the pair is still starting so an interrupted run's teardown can find the new groups.
 */
async function _spawnRenderPair({ port, memdaPort, dataDir, selected, envOverrides = {}, previousServer = null, label, record, reserved = null, spare = false }) {
  // spare === true (prepareSparePair): boot the pair into the port file's `spare` slot only. The live
  // record (port, memdaPort, server, fakeMemda, dataDir, fileKey, fileSeq), the module-level
  // serverProcess and the lifecycle-ownership flags belong to the file that is running now.
  const isSpare = spare === true;
  const publish = (patch) => (isSpare ? _patchSpareRecord(patch) : _writeServerInfoPatch(patch));
  const env = {
    ..._renderEnv(port, memdaPort, dataDir),
    CTM_RENDER_SERVER_ROOT: selected.root,
    ...envOverrides,
  };
  // Per-spec coverage RECORDING (never used for selection). Only when the lane gave this run an
  // output dir; the dir is keyed by the fileSeq this pair is booted for (a spare boots for its future seq).
  if (process.env.CTM_RENDER_OUTPUT_DIR) {
    env.NODE_V8_COVERAGE = path.join(process.env.CTM_RENDER_OUTPUT_DIR, 'coverage', 'server', `f-${record.fileSeq}`);
  }
  let newFake = null;
  let newServer = null;
  try {
    // Held reservation (freshServerForFile): release each socket immediately before its own spawn,
    // exactly as globalSetup does -- Memda's first, CTM's after the fake is healthy.
    await reserved?.closeMemda();
    // _startFakeMemdaServer publishes its child in the module-level fakeMemdaProcess; a spare must
    // not displace the live pair's handle.
    const liveFakeHandle = fakeMemdaProcess;
    try {
    await _startFakeMemdaServer(memdaPort, dataDir, {
      onSpawn: (fakeMemda) => {
        newFake = fakeMemda;
        if (isSpare) _patchSpareRecord({ port, memdaPort, dataDir, fileSeq: record.fileSeq, server: null, fakeMemda, bootMs: null, healthyAt: null });
        else _writeServerInfoPatch({ server: null, fakeMemda, port, memdaPort, ...record });
      },
    });
    } finally {
      if (isSpare) { _spareProcs.fakeMemda = fakeMemdaProcess; fakeMemdaProcess = liveFakeHandle; }
    }
    if (!isSpare) _cleanupDone = false;
    await reserved?.closeCtm();
    const child = spawn(process.execPath, [selected.entry], {
      cwd: selected.root,
      env,
      // File stdio, not worker pipes: the worker that runs this beforeAll may be
      // recycled before the next spec file, and a server left holding a dead pipe
      // reader exits on its own EPIPE breaker (see `_inPlaywrightWorker`).
      stdio: _childStdio(),
      detached: true,
    });
    if (isSpare) _spareProcs.server = child;
    else serverProcess = child;
    child._record = _recordProcess(child);
    newServer = child._record;
    publish({ server: newServer, fakeMemda: newFake });
    if (!newServer?.start) throw new Error('CTM server process identity is unavailable');
    // This runs inside the Playwright worker. If a later test fails, Playwright may discard
    // that worker before the suite finishes; its process exit must not unlink the shared port
    // file or kill the replacement server. The global teardown process still owns final cleanup
    // via the port file.
    if (!isSpare) _ownsLifecycleCleanup = false;

    _attachServerLogging(child);

    await _waitForHealthy({
      proc: child,
      record: child._record,
      port,
      timeoutMs: SERVER_START_TIMEOUT_MS,
      label,
    });
    if (previousServer && module.exports._processStart(previousServer.pid) === previousServer.start) {
      throw new Error('Previous render server remains alive after restart');
    }

    if (isSpare) return { newServer, newFake };
    // restartServer / freshServerForFile replace only the LIVE pair: a spare booting or waiting for
    // the next file survives the whole-record rewrite.
    let spareFields = {};
    try {
      const current = getServerInfo();
      if (current.spare !== undefined) spareFields.spare = current.spare;
      if (current.spareError !== undefined) spareFields.spareError = current.spareError;
    } catch { /* expected: no readable record to carry a spare over from */ }
    fs.writeFileSync(_getPortFile(), JSON.stringify({
      port,
      memdaPort,
      serverRoot: selected.root,
      server: newServer,
      fakeMemda: newFake,
      ...spareFields,
      ...record,
    }));
    return { newServer, newFake };
  } catch (error) {
    // A still-held reservation must not outlive a failed spawn (closing twice is harmless).
    try { await reserved?.closeAll?.(); } catch { /* expected: best-effort release of a reservation socket */ }
    const serverClean = await _cleanupRecordedProcess(newServer);
    const fakeClean = await _cleanupRecordedProcess(newFake);
    if (!serverClean || !fakeClean) throw new Error('Unable to verify partial render-harness restart cleanup', { cause: error });
    _tagPortCollision(error, [port, memdaPort], `${recentStderr(isSpare ? _spareProcs.server : serverProcess)}\n${recentStderr(newFake)}`);
    throw error;
  }
}

// `rebinds` (restartServer: true) = the caller rebinds these SAME ports, so a surviving foreign
// listener is a failure. freshServerForFile passes false: it abandons this pair for a new one (returns null).
// With rebinds the pair is HELD from kill to spawn. Ports freed by the kill are re-reserved
// at once and returned as a reservation (shape of _reserveFreePortPair) that _spawnRenderPair releases
// right before each child's own spawn. Merely probing them left a window of seconds in which another
// render harness on the shared host, asking the OS for an ephemeral port, was handed our freed port.
async function _stopPairAndWaitPorts({ server, fakeMemda, port, memdaPort, abrupt = false, what, rebinds = true }) {
  // Kill verified current groups before reuse. The abrupt mode models an
  // unannounced crash/replacement: no `server-restarting` frame reaches the page,
  // so reconnect tests can prove generation recovery without a document reload.
  if (abrupt === true) _signalRecordedProcess(server, 'SIGKILL'); // host-kill: abrupt-crash simulation of the render server PAIR (no server-restarting frame) via the recorded group -- not a session-host fork
  const serverClean = await _cleanupRecordedProcess(server);
  const fakeClean = await _cleanupRecordedProcess(fakeMemda);
  if (!serverClean || !fakeClean) {
    const state = (record) => {
      if (!record) return null;
      let birthMatches = false;
      let groupState = 'unknown';
      try { birthMatches = module.exports._processStart(record.pid) === record.start; } catch { /* diagnostic only */ }
      try { groupState = module.exports._processGroupState(record.pgid); } catch { /* diagnostic only */ }
      return { pid: record.pid, birthMatches, groupState };
    };
    console.error(`[render-test] ${what} cleanup refused: ${JSON.stringify({
      serverClean, fakeClean, server: state(server), fakeMemda: state(fakeMemda),
    })}`);
    throw new Error(`Unable to verify render-harness ${what} cleanup`);
  }
  // The groups are proven absent above; this only confirms the old listeners are gone. An ephemeral
  // port the kernel already handed to someone's outbound connection is not ours to wait for (the
  // caller abandons it or, for restartServer, rebinds it) -- only a surviving LISTENER is a failure.
  if (rebinds === false) {
    for (const p of [port, memdaPort]) {
      if (await _waitForPortFree(p, PORT_FREE_WAIT_MS)) continue;
      const listeners = module.exports._listenerPids(p);
      if (listeners.length > 0) {
        console.error(`[render-test] port ${p} is now held by foreign pid ${listeners.join(',')} after ${what} cleanup; the pair is abandoned, continuing`);
        continue;
      }
      console.error(`[render-test] port ${p} not bindable after ${what} cleanup but has no listener (taken by an unrelated socket); continuing`);
    }
    return null;
  }
  const held = [];
  const closeHeld = async () => { for (const h of held) await h?.close(); };
  try {
    for (const p of [port, memdaPort]) {
      const reservation = await _reservePortWhenFree(p, PORT_FREE_WAIT_MS);
      if (reservation) { held.push(reservation); continue; }
      const listeners = module.exports._listenerPids(p);
      if (listeners.length > 0) throw new Error(`Render-harness ports remain occupied after ${what} cleanup (port ${p}, listener pid ${listeners.join(',')})`);
      console.error(`[render-test] port ${p} not bindable after ${what} cleanup but has no listener (taken by an unrelated socket); continuing`);
      held.push(null);
    }
  } catch (error) {
    await closeHeld();
    throw error;
  }
  const [heldCtm, heldMemda] = held;
  return {
    port,
    memdaPort,
    closeCtm: async () => heldCtm?.close(),
    closeMemda: async () => heldMemda?.close(),
    closeAll: closeHeld,
  };
}

// Re-reserve a just-freed port: bind at once (the old groups are already proven gone), then retry
// on a 200 ms cadence within the budget until no listener shows and a real bind succeeds; returns
// the HELD socket, or null when the budget runs out.
async function _reservePortWhenFree(port, timeoutMs = SERVER_START_TIMEOUT_MS) {
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 5000);
  while (true) {
    if (module.exports._listenerPids(port).length === 0) {
      try {
        return await _reservePort(port);
      } catch (error) {
        if (error?.code !== 'EADDRINUSE') throw error;
      }
    }
    if (Date.now() >= deadline) return null;
    /* timing-keep: port probe, the caller falls back (a null reservation abandons the pair) */
    await new Promise(resolve => setTimeout(resolve, Math.min(200, deadline - Date.now())));
  }
}

// A TEST-HELPER-ONLY seam between "the old pair is
// proven stopped" and "any new child exists".
//
// `options.beforeSpawn(dataDir)` is the only place a restart can touch the CLOSED temporary
// database: at that instant the old CTM/fake-Memda groups are proven absent (so no live writer
// is being raced) and no new fake Memda or CTM child has been spawned for this attempt. It
// receives ONLY the already-validated isolated data directory -- never the port file, never an
// environment dump -- so a seed callback cannot be handed ambient state to leak into fixtures.
//
// Guarantees, in order:
//   1. An `undefined` value means "no callback" (default behavior, byte-for-byte as before).
//      Any OTHER non-function value is refused BEFORE getServerInfo/stop/signal/reserve/spawn.
//   2. 'same' policy: it runs after `_stopPairAndWaitPorts` returned the re-held pair and before
//      `_spawnRenderPair`; the pair is genuinely held at that moment.
//      'fresh' policy: it runs at `_startReservedPair`'s `prepare` seam, i.e. under that attempt's
//      real held reservation and before the wrapper's close/spawn. Immediately after the old stop
//      the fresh policy holds nothing, so no caller may claim "held" from the stop alone.
//   3. It runs ONCE per restart, never once per tagged port-collision retry: a successful seed must
//      not be repeated by a later attempt, and a seed throw is not a collision/retry authorization.
//   4. A throw releases the held leases and propagates with ZERO new spawn. It is never tagged as
//      a retryable render-port collision.
//   5. Default behavior when absent is unchanged: same/fresh port policy, the exact identity/birth/
//      group verification, and host survival. No random ports, no listener kills, no dataDir reset.
function _validateBeforeSpawn(value) {
  if (value === undefined) return null;
  if (typeof value !== 'function') {
    const seen = value === null ? 'null' : typeof value;
    throw new Error(`restartServer: beforeSpawn must be a function (got ${seen})`);
  }
  return value;
}

/**
 * Normalize a `beforeSpawn` failure into a NEW, UNTAGGED error carrying the original as `cause`.
 *
 * Why this exists: a caller's seed can legitimately throw a value shaped like a spawn
 * collision (some SQLite/driver/config error carrying `code: 'EADDRINUSE'`, or any error a caller
 * re-tagged with `renderPortCollision`). The fresh-policy loop retries exactly those, so forwarding
 * the callback's own throw would turn "the preparation failed" into "try another port pair and skip
 * the failed preparation" -- i.e. a NEW child after a failed closed-DB seed. The wrapper drops the
 * retry markers and keeps a bounded, useful message plus the original error as `cause`. Child bind
 * collisions are untouched: they never pass through here.
 */
function _beforeSpawnFailure(error) {
  const detail = String((error && error.message) || error || 'unknown').replace(/\s+/g, ' ').trim().slice(0, 200);
  return new Error(`restartServer: beforeSpawn failed: ${detail || 'unknown'}`, { cause: error });
}

/**
 * Restart the dev server (kill + respawn on same port, SAME data dir).
 * The port pair is HELD (re-reserved) from the moment the old pair dies until each child's
 * own spawn, so a sibling harness's OS-assigned ephemeral port cannot land on it mid-restart.
 * Used by reconnect tests to simulate server restart.
 * NOTE: Runs in the test WORKER process (not globalSetup's process), so it
 * uses the current PID-and-birth record persisted by global setup.
 * options.fileKey stamps the port file's fileKey (default: keep the current one), so an env
 * override lives until the spec file ends and freshServerForFile drops it for the next file.
 *
 * options.portPolicy ('same' | 'fresh', default 'same') is the RESTART PORT POLICY: a caller whose
 * contract is "reconnect to the same server on the same port" (every reconnect/restore scenario)
 * keeps the historical behavior, while a caller that only checks preserved data/file identity and
 * overridden env -- and closes its socket before the restart -- may ask for a 'fresh' held pair so a
 * foreign process holding the old ephemeral port cannot fail its restart. Both policies preserve
 * dataDir, fileKey, fileSeq, the selected server root and the requested envOverrides: the pair is the
 * only thing that differs. An unknown policy is rejected before any cleanup or spawn.
 */
async function restartServer(options = {}) {
  const portPolicy = options.portPolicy ?? 'same';
  if (portPolicy !== 'same' && portPolicy !== 'fresh') {
    throw new Error(`restartServer: unknown portPolicy ${JSON.stringify(options.portPolicy)} (expected 'same' or 'fresh')`);
  }
  // Refusal happens here -- before getServerInfo, before any stop/signal/reservation/spawn -- so an
  // invalid callback can never interrupt a running pair or consume a port lease.
  const beforeSpawn = _validateBeforeSpawn(options.beforeSpawn);
  const info = getServerInfo();
  const { port, dataDir } = info;
  const memdaPort = _memdaPortFromInfo(info);
  // 'same' rebinds the old pair (a surviving foreign listener is a failure, exactly as before, and the
  // freed ports are HELD from the kill to each child's own spawn). 'fresh' abandons the old pair after
  // the same group-verified stop and boots a NEW held pair instead.
  const reserved = await _stopPairAndWaitPorts({ server: info.server, fakeMemda: info.fakeMemda, port, memdaPort, abrupt: options.abrupt, what: 'restart', rebinds: portPolicy === 'same' });

  // Respawn with an HTTP Memda test double. CTM still crosses the same proxy/API
  // boundary it uses in production. Everything except the port pair is identical across policies.
  const selected = resolveServerRoot(options.serverRoot || info.serverRoot);
  const common = {
    dataDir, selected,
    envOverrides: options.env || {},
    previousServer: info.server,
    label: 'Server restart',
    record: { dataDir, fileKey: options.fileKey ?? info.fileKey ?? null, fileSeq: info.fileSeq || 0 },
  };
  let finalPort = port;
  if (portPolicy === 'same') {
    // The pair returned above is HELD (rebinds: true). A failed seed closes both leases and
    // propagates (wrapped, see _beforeSpawnFailure): nothing has been spawned yet, so there is
    // nothing else to undo, and this policy has no collision loop to be confused by the throw.
    if (beforeSpawn) {
      try {
        await beforeSpawn(dataDir);
      } catch (error) {
        await reserved?.closeAll?.();
        throw _beforeSpawnFailure(error);
      }
    }
    await module.exports._spawnRenderPair({ port, memdaPort, reserved, ...common });
  } else {
    // 'fresh': the SAME collision-aware startup loop as globalSetup/freshServerForFile, but without a
    // per-attempt data-directory prepare -- the data dir, file identity and requested env are already
    // correct for this restart and MUST survive every attempt. `_spawnRenderPair` performs the real
    // per-attempt owned cleanup/refusal and only a tagged renderPortCollision retries; a startFake
    // no-op and pass-through closeMemda/closeCtm are the wrapper shape _bootFreshPair documents (the
    // real reservation is handed to _spawnRenderPair as `_real`, and only closeAll runs from the loop).
    // `beforeSpawnRan` is per RESTART, not per attempt: a tagged port collision retries with a new
    // held pair and must NOT re-run a seed that already succeeded against this data directory.
    let beforeSpawnRan = false;
    const freshPort = await module.exports._startReservedPair({
      reservePair: async () => {
        const real = await module.exports._reserveFreePortPair();
        return { ...real, _real: real, closeMemda: async () => {}, closeCtm: async () => {} };
      },
      prepare: async () => {
        if (!beforeSpawn || beforeSpawnRan) return;
        beforeSpawnRan = true;
        // This seam runs while the loop's own reservation is still held (the loop only closes it
        // after `prepare` returns), i.e. under the attempt's real held pair. The callback sees only
        // dataDir, and a throw here is caught by the loop, which closes the wrapper's (real) leases
        // in its `finally` and -- because the error carries no renderPortCollision tag -- propagates
        // instead of retrying.
        try {
          await beforeSpawn(dataDir);
        } catch (error) {
          // MUST be wrapped: see _beforeSpawnFailure. An unwrapped tagged throw would make the
          // collision loop retry with a new pair and spawn a child whose preparation never ran.
          throw _beforeSpawnFailure(error);
        }
      },
      startFake: async () => {},
      startCtm: async (pair) => {
        // The loop passes the WRAPPER (its own closeMemda/closeCtm); the REAL reservation is `_real`,
        // and _spawnRenderPair releases each socket immediately before its own child spawns.
        await module.exports._spawnRenderPair({
          port: pair.port, memdaPort: pair.memdaPort, reserved: pair._real, ...common,
        });
        return pair.port;
      },
      cleanupFailedAttempt: async () => true,
    });
    finalPort = freshPort;
  }
  console.log(`[render-test] Dev server restarted on port ${finalPort} (pgid ${serverProcess.pid})`);
}

const SPARE_HEALTH_PROBE_MS = 2000;

function _spareEnabled() {
  return process.env.CTM_RENDER_SPARE_PAIR !== '0';
}

// Boot a CTM + fake Memda pair on a fresh OS-assigned port pair and a fresh per-file data dir.
// The ONE cold-boot path of freshServerForFile and prepareSparePair (`spare: true` publishes into the
// port file's `spare` slot instead of the live record). A collision on the new pair retries on another.
async function _bootFreshPair({ selected, fileDir, fileKey, fileSeq, previousServer, label, spare }) {
  // A NEW OS-assigned pair every file: the previous numbers go back to the kernel's ephemeral pool and
  // are immediately handed to other processes' outbound sockets, so rebinding them races that churn.
  // A collision on the new pair (foreign process grabbed it between reserve and bind) retries on yet
  // another pair, exactly as globalSetup does. `_spawnRenderPair` already starts the fake Memda and
  // releases each held socket just before its own spawn, so the loop's startFake is a no-op and the
  // wrapper's closeMemda/closeCtm are no-ops (the real ones are passed to _spawnRenderPair); only
  // closeAll runs from the loop's finally. The per-file dir is recreated per attempt.
  return _startReservedPair({
    reservePair: async () => {
      const real = await module.exports._reserveFreePortPair();
      return { ...real, _real: real, closeMemda: async () => {}, closeCtm: async () => {} };
    },
    prepare: async () => {
      fs.rmSync(fileDir, { recursive: true, force: true });
      fs.mkdirSync(fileDir, { recursive: true });
    },
    startFake: async () => {},
    startCtm: async (reserved) => {
      const { port, memdaPort } = reserved;
      try {
        await module.exports._spawnRenderPair({
          port, memdaPort, dataDir: fileDir, selected,
          previousServer,
          label,
          record: { dataDir: fileDir, fileKey, fileSeq },
          reserved: reserved._real,
          ...(spare ? { spare: true } : {}),
        });
      } catch (error) {
        if (_tagPortCollision(error, [port, memdaPort]).renderPortCollision === true) {
          const pids = [port, memdaPort].flatMap((p) => module.exports._listenerPids(p));
          console.error(`[render-test] ${spare ? 'spare' : 'fresh-server'} port pair ${port}/${memdaPort} collided (${pids.length ? `pid ${pids.join(',')}` : 'EADDRINUSE at boot'}); retrying with a new pair`);
        }
        throw error;
      }
      return { port, memdaPort };
    },
    cleanupFailedAttempt: async () => true,
  });
}

async function _probeHealth(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(SPARE_HEALTH_PROBE_MS) });
    return response.ok;
  } catch {
    return false; // expected: a dead or wedged spare answers nothing; the caller falls back to a cold boot
  }
}

// Is this ONE recorded child still the process we spawned, and is its listener answering /api/health?
// Two independent facts, both required: the recorded birth stamp must match the (possibly reused) PID,
// and the port must serve a healthy response. Shared by the spare probe (_spareIsHealthy) and by
// freshServerForFile's reuse check, which must never adopt a pair whose fake Memda has died.
async function _childIsHealthy(record, port) {
  if (!record || !record.start || module.exports._processStart(record.pid) !== record.start) return false;
  return _probeHealth(port);
}

// The LIVE parent of `pid`, or null when it cannot be read. Ownership -- not timing -- is what makes a
// recorded fake trustworthy: the render lane runs workers:1 and the port file is shared across worker
// recycles, so a fake parented by some OTHER (already exited) worker is doomed even while it still
// answers /api/health. Its parent-death watch fires on its next poll, and the CTM half, whose
// MEMDA_PORT was frozen at spawn, is left calling a dead port for the rest of the test.
function _ppidOf(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 1) return null;
  let out;
  try {
    out = execFileSync('ps', ['-o', 'ppid=', '-p', String(numericPid)], { encoding: 'utf8' });
  } catch {
    return null; // expected: the pid is gone (ps exits non-zero); an unreadable parent is never an owner
  }
  const ppid = Number(String(out).trim());
  return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
}

// A recorded fake Memda is trustworthy only when its LIVE parent is this worker (a pair this worker
// spawned and still owns) or the Playwright runner (the globalSetup pair, booted by the process every
// worker is a child of). Any other parent means a recycled worker spawned it and has already exited.
function _fakeIsOwned(record) {
  return !!record && [process.pid, process.ppid].includes(module.exports._ppidOf(record.pid));
}

// A spare is adoptable only if both of its recorded processes are the same births, both listeners answer
// /api/health, this process still OWNS the fake half, and it was booted for exactly the next fileSeq.
async function _spareIsHealthy(spare, expectedSeq) {
  if (!spare || spare.fileSeq !== expectedSeq || typeof spare.healthyAt !== 'number') return false;
  if (!module.exports._fakeIsOwned(spare.fakeMemda)) return false;
  if (!await _childIsHealthy(spare.server, spare.port)) return false;
  return _childIsHealthy(spare.fakeMemda, spare.memdaPort);
}

async function _recordSpareError(message) {
  try { _writeServerInfoPatch({ spareError: { message: String(message).slice(0, 500), at: Date.now() } }); } catch { /* expected: record gone (teardown ran); the error is informational */ }
}

// Stop a spare's pair (the same group-verified path as the live pair) and drop its slot from the port file.
async function _discardSpare(spare, what) {
  await _stopPairAndWaitPorts({ server: spare.server || null, fakeMemda: spare.fakeMemda || null, port: spare.port, memdaPort: spare.memdaPort, what, rebinds: false });
  if (_isValidDataDir(spare.dataDir) && spare.dataDir !== _getDataDir()) await reapSessionHostsForDataDir(spare.dataDir);
  _writeServerInfoPatch({ spare: null });
}

/**
 * Boot the NEXT spec file's pair in the background while the current file runs. Exactly one spare at a
 * time, on its own `f-<fileSeq>` data dir and OS-assigned ports, with the base render env (no
 * restartServer overrides). The spare's processes are recorded in the port file's `spare` slot from the
 * moment they spawn so a killed worker's spare is still reachable by globalTeardown. NEVER throws.
 */
async function prepareSparePair({ selected, runDir, fileSeq }) {
  if (!_spareEnabled()) return;
  if (_spareProcs.inFlight) return;
  const run = (async () => {
    try {
      const info = getServerInfo();
      if (info.spare && await _spareIsHealthy(info.spare, fileSeq)) return;
      if (info.spare) await _discardSpare(info.spare, 'stale-spare');
      const fileDir = path.join(runDir, `f-${fileSeq}`);
      const startedAt = Date.now();
      try {
        await _bootFreshPair({ selected, fileDir, fileKey: null, fileSeq, previousServer: null, label: 'Spare server', spare: true });
      } catch (error) {
        await _recordSpareError(error?.message || error);
        if (!/Unable to verify/.test(String(error?.message))) {
          try { _writeServerInfoPatch({ spare: null }); } catch { /* expected: record gone (teardown ran) */ }
        }
        return;
      }
      const now = Date.now();
      _patchSpareRecord({ bootMs: now - startedAt, healthyAt: now });
    } catch (error) {
      await _recordSpareError(error?.message || error);
    }
  })();
  _spareProcs.inFlight = run;
  try { await run; } finally { if (_spareProcs.inFlight === run) _spareProcs.inFlight = null; }
}

/**
 * Guarantee a CTM server + fake Memda pair that was spawned for `fileKey` (the spec file's
 * absolute path) on a fresh per-file data dir `<runDataDir>/f-<n>` with the base _renderEnv
 * and no inherited restartServer overrides. Ports are a NEW reserved pair each time
 * (restartServer keeps its pair). The previous per-file dir is removed once the new pair is healthy.
 * A healthy spare booted for exactly this file by the previous call (prepareSparePair) is adopted
 * instead of cold-booting; either way the NEXT file's spare is started in the background.
 *
 * When the port file already records this fileKey, the reuse is PROBED rather than assumed: the two
 * recorded children are re-verified (birth stamp + /api/health) and the call reports `reused: true`
 * only for a genuinely serving pair this process still OWNS (`_fakeIsOwned`). Playwright recycles the
 * worker at every `--repeat-each` boundary and after every failed test, and the fake Memda
 * self-terminates on reparenting (its parent-death watch) while the CTM half keeps running -- so a
 * "same fileKey" record can be a live CTM with a dead fake, or with a doomed-but-still-answering fake
 * whose parent worker has already exited. Both cases respawn the fake onto the SAME recorded
 * memdaPort (`fakeRespawned: true`), which is what keeps the CTM child's already-frozen MEMDA_PORT
 * correct; a dead CTM falls through to the unchanged cold-boot path below.
 */
async function freshServerForFile(fileKey) {
  if (typeof fileKey !== 'string' || !fileKey) throw new Error('freshServerForFile requires a non-empty fileKey');
  let info = getServerInfo();
  if (info.fileKey === fileKey) {
    const ctmAlive = await _childIsHealthy(info.server, info.port);
    const fakeAlive = await _childIsHealthy(info.fakeMemda, _memdaPortFromInfo(info));
    if (ctmAlive && fakeAlive && _fakeIsOwned(info.fakeMemda)) return { reused: true, bootMs: 0, adopted: false };
    if (ctmAlive) {
      // Either the fake is already dead, or it is a doomed-but-still-answering orphan left by a recycled
      // worker (its parent-death watch has not polled yet). Stop it first in that second case, so the
      // replacement -- not the orphan -- owns the port. The warm CTM keeps its frozen MEMDA_PORT, so the
      // new fake must come back on the SAME recorded port (ensureFakeMemdaServer rebinds exactly that one).
      if (fakeAlive) await stopFakeMemdaServer();
      await ensureFakeMemdaServer();
      return { reused: true, bootMs: 0, adopted: false, fakeRespawned: true };
    }
    // CTM gone: fall through to the existing cold-boot path below (unchanged).
  }
  const startedAt = Date.now();
  const oldPort = info.port;
  const oldMemdaPort = _memdaPortFromInfo(info);
  await _stopPairAndWaitPorts({ server: info.server, fakeMemda: info.fakeMemda, port: oldPort, memdaPort: oldMemdaPort, what: 'fresh-server', rebinds: false });
  if (_isValidDataDir(info.dataDir)) await reapSessionHostsForDataDir(info.dataDir);
  reapStuckSpawnHelpers({ log: (m) => console.log('[render-test] ' + m) });

  const stopMs = Date.now() - startedAt;
  const fileSeq = (info.fileSeq || 0) + 1;
  const runDir = _getDataDir();
  const fileDir = path.join(runDir, `f-${fileSeq}`);
  const selected = resolveServerRoot(info.serverRoot);

  // A spare still booting in this process is already most of the way to ready: let it finish.
  if (_spareProcs.inFlight) await _spareProcs.inFlight;
  try { info = getServerInfo(); } catch { /* expected: keep the record read above */ }

  let adopted = false;
  let port;
  let memdaPort;
  const spare = info.spare;
  if (spare && await _spareIsHealthy(spare, fileSeq)) {
    ({ port, memdaPort } = spare);
    _writeServerInfoPatch({
      server: spare.server, fakeMemda: spare.fakeMemda, port, memdaPort, dataDir: spare.dataDir,
      fileKey, fileSeq, spare: null,
    });
    if (_spareProcs.server) serverProcess = _spareProcs.server;
    if (_spareProcs.fakeMemda) fakeMemdaProcess = _spareProcs.fakeMemda;
    _spareProcs.server = null;
    _spareProcs.fakeMemda = null;
    _cleanupDone = false;
    adopted = true;
  } else {
    if (spare) {
      await _recordSpareError(`spare for f-${spare.fileSeq} not adoptable (expected f-${fileSeq}); cold boot`);
      await _discardSpare(spare, 'stale-spare');
    }
    ({ port, memdaPort } = await _bootFreshPair({ selected, fileDir, fileKey, fileSeq, previousServer: info.server, label: 'Fresh server', spare: false }));
  }
  if (info.dataDir !== runDir && path.dirname(info.dataDir) === runDir) {
    try { fs.rmSync(info.dataDir, { recursive: true, force: true }); } catch { /* expected: best-effort removal of the previous file's dir; teardown removes the run dir */ }
  }
  // A cold boot reports the whole switch-over (old-pair stop + boot), as before. An adopted spare reports
  // only the adoption (health probes + record swap): the old pair's graceful stop is returned as stopMs.
  const bootMs = Date.now() - startedAt - (adopted ? stopMs : 0);
  const pgid = getServerInfo().server?.pid ?? serverProcess?.pid;
  console.log(`[render-test] Fresh server for ${path.basename(fileKey)} on port ${port} (pgid ${pgid}) in ${bootMs} ms${_spareEnabled() ? ` (adopted spare: ${adopted ? 'yes' : 'no'})` : ''}`);
  // Fire-and-forget: the next file's pair boots while this file's tests run. Errors are only recorded.
  if (_spareEnabled()) void module.exports.prepareSparePair({ selected, runDir, fileSeq: fileSeq + 1 });
  return { reused: false, bootMs, adopted, stopMs };
}

module.exports = {
  globalSetup,
  globalTeardown,
  getServerInfo,
  stopFakeMemdaServer,
  ensureFakeMemdaServer,
  restartServer,
  freshServerForFile,
  prepareSparePair,
  freshServerBudgetMs,
  // The same figure for restartServer callers, which run the same stop + reap + boot
  // sequence (terminal-helpers extends the running test's timeout by it before the restart starts).
  restartServerBudgetMs,
  get SERVER_START_TIMEOUT_MS() { return SERVER_START_TIMEOUT_MS; },
  // Symmetric with SERVER_START_TIMEOUT_MS; exported so the harness test asserts the symmetry
  // rather than a literal.
  get FAKE_MEMDA_HEALTH_TIMEOUT_MS() { return FAKE_MEMDA_HEALTH_TIMEOUT_MS; },
  resolveServerRoot,
  reapOrphanedFakeMemdaHelpers,
  reapSessionHostsForDataDir,
  get PORT_FILE() { return _getPortFile(); },
  // Exposed for orphan-reaper.test.js: the worker-vs-globalSetup stdio decision.
  _childStdio,
  _inPlaywrightWorker,
  // Exposed for the dev-server identity/isolation
  // integration tests (render-dev-server-identity.test.js -- see that file for why it's
  // not under tests/rendering/, which is forced to the e2e tier).
  resolveRunId,
  _processStart: processStart,
  // Exposed for render-dev-server-identity.test.js: the pair-ownership probe (`ps -o ppid=`) is stubbed
  // there to model a fake whose parent worker has already exited.
  _ppidOf,
  _fakeIsOwned,
  _killProcessGroup,
  _processGroupState,
  _classifyZombieGroup: (members, uid) => Array.isArray(members) && members.length > 0 && members.every((m) => m.uid === uid && /Z/.test(m.stat)),
  _processGroupMembershipSnapshot,
  // Diagnostic-only (see _processGroupSurvivorDetail): names the members of a group that survived the
  // SIGKILL window, so a 'group_survived_kill' refusal is diagnosable. Never a cleanup decision.
  _processGroupSurvivorDetail,
  // Exposed for render-dev-server-identity.test.js: the ONE place the render tree's spawn env is
  // composed (fixture-boundary color policy -- see _normalizeFixtureColorEnv above).
  _renderEnv,
  _normalizeFixtureColorEnv,
  _reportUnresolvedCleanup,
  _signalRecordedProcess,
  _cleanupRecordedProcess,
  _validateServerInfo,
  _waitForHealthy,
  _reserveFreePortPair,
  _reservePort,
  _startReservedPair,
  _validateBeforeSpawn,
  _beforeSpawnFailure,
  _recordProcess,
  _stopPairAndWaitPorts,
  _spawnRenderPair,
  _listenerPids,
  _waitForPortFree,
  _startFakeMemdaServer,
  get LOG_FILE() { return _getLogFile(); },
  get DATA_DIR() { return _getDataDir(); },
};

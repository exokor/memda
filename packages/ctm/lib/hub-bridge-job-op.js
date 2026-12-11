'use strict';

// The four long-job ops a pool member asks a hub to run — `job.start` / `job.status` / `job.read` /
// `job.cancel`. The hub `exec` op is capped at 120 s and holds the request open; these run a
// command DETACHED (its own process group, its own `status.json`, its own `log`) for up to 2 h and
// let the caller poll it.
//
//   job.start  {argv[1..256, <=16 KiB total], cwd(abs, existing), deadlineMs(1..7200000, def 30 min),
//               name(<=64, [A-Za-z0-9._-])} -> {jobId}
//   job.status {jobId} -> {jobId, name, state:'running'|'exited'|'lost', rc, signal, timedOut,
//                         startedAt, heartbeatAt, endedAt, logBytes}
//   job.read   {jobId, offset(def 0), limit(def/max 262144)} -> {data, bytes, next, size, state}
//   job.cancel {jobId} -> {ok:true, state}
//
// Layout under the job root (`<data dir>/hub-jobs/`, overridable with `deps.jobRoot`):
//
//   <jobId>/meta.json    {jobId, name, argv, cwd, deadlineMs, createdAt, owner:{machineInstanceId, callerSessionId}}
//   <jobId>/status.json  written by bin/hub-bridge-job-runner.js (atomic tmp + rename)
//   <jobId>/log          stdout+stderr of the command, appended
//
// Every op is tier `exec`, so trust/grant refusals are exactly `exec`'s — no access code
// lives here. OWNERSHIP: status/read/cancel refuse `job_not_found` unless the job's `owner`
// equals the CALLER's `(machineInstanceId, callerSessionId)`, so another caller cannot even learn a
// job exists. The jobId is validated against `/^[0-9a-f]{16}$/` before any path join (no traversal).
// A job's `cwd` is optional — omitted, it is the member user's home (`deps.homedir`/`os.homedir`),
// the same default `exec` uses. The command's env is `execChildEnv(process.env)` plus `HUB_JOB_DIR`
// (the job dir) and `HUB_JOB_REPO_ROOT` (this CTM's repo root; `deps.repoRoot` in tests).
//
// No synchronous fs runs on the CTM main loop here (fs.promises only); the RUNNER is its own process
// and may use sync fs. Every refusal is `Object.assign(new Error(msg), { code })` — the shape
// lib/hub-bridge.js maps into its error frame (lib/hub-bridge-ops.js `_namedError`).
//
// `execChildEnv` — the child-env filter `exec` uses — arrives as `deps.execChildEnv` from the
// registrar (lib/hub-bridge-ops.js passes its own). It is NOT required back from
// lib/hub-bridge-ops.js: that file requires THIS module at registration, so a back-require is both an
// import cycle (dependency-lint) and an edge that drags the whole hub-ops closure onto every importer
// of this module (test-reach-lint). `registerJobOps` is the registration half the sibling op modules
// (`registerRelaySetupOps` / `registerSessionIndexOps`) also export, so this
// module owns its own four `registerOp` calls and lib/hub-bridge-ops.js stays a thin caller.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getDataDir } = require('./data-dir');
// The one atomic tmp+rename write lives in the platform seam (packages/shared/platform/fs-replace.js), so this
// module never reaches for a raw `fs.rename` of its own (the platform-seam ratchet).
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');
// The runner owns the heartbeat/deadline constants, so the op's `lost` detector and the runner's
// status writer can never drift (the runner file is `require.main`-guarded and side-effect free, so
// requiring it from the main thread loads only these two numbers — it runs nothing).
const { HEARTBEAT_MS, KILL_GRACE_MS } = require('../bin/hub-bridge-job-runner');

// The tools repo root this CTM runs from: `__dirname` is `packages/ctm/lib/`, so two levels up
// is the repo root (the SAME constant form lib/hub-bridge-state-op.js `DEFAULT_REPO_ROOT` uses). It is
// handed to a job's child as `HUB_JOB_REPO_ROOT`; injectable as `deps.repoRoot` in tests, and never
// taken from caller args.
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const JOB_DIR_NAME = 'hub-jobs';
const JOB_ID_RE = /^[0-9a-f]{16}$/;
const JOB_MAX_ARGV_ITEMS = 256;
const JOB_MAX_ARGV_BYTES = 16 * 1024;
const JOB_DEFAULT_DEADLINE_MS = 1800000;
const JOB_MAX_DEADLINE_MS = 7200000;
const JOB_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
// A pool member may hold at most this many RUNNING jobs at once; the next start refuses `job_capacity`.
const MAX_RUNNING_JOBS = 4;
// `lost` = the runner is gone OR its heartbeat has been silent for this many heartbeat intervals.
const LOST_HEARTBEAT_INTERVALS = 3;
const JOB_READ_DEFAULT_LIMIT = 262144;
const JOB_READ_MAX_LIMIT = 262144;
// A job dir whose terminal state is older than this is pruned on the next start (best effort).
const JOB_TERMINAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// job.cancel waits this long (bounded) for the runner to publish the child pid, so a cancel issued
// immediately after start is never a silent no-op.
const JOB_CANCEL_PID_WAIT_MS = 2000;
const JOB_CANCEL_PID_POLL_MS = 25;

/** A refusal as the lane speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function _isEnoent(error) {
  return !!error && error.code === 'ENOENT';
}

/** Clamp a possibly-junk numeric arg into [min, max] with `fallback` for a non-number (see hub-bridge-ops). */
function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * `{jobId}` -> the job dir, or `job_not_found`. The id is validated FIRST, so a `../x` id can never
 * reach `path.join` (no traversal, and a foreign caller learns nothing).
 */
function _jobDirFor(jobRoot, rawJobId) {
  const jobId = typeof rawJobId === 'string' ? rawJobId : '';
  if (!JOB_ID_RE.test(jobId)) throw _namedError('job_not_found', `no such job: ${JSON.stringify(rawJobId)}`);
  return { jobId, dir: path.join(jobRoot, jobId) };
}

/** Read a JSON file, or null when it is absent/unreadable — a missing status is not an op failure. */
async function _readJson(fsPromises, file) {
  try {
    return JSON.parse(await fsPromises.readFile(file, 'utf8'));
  } catch {
    // HANDLE via null: an absent or half-written-then-renamed-away file simply has no record.
    return null;
  }
}

/**
 * Load a job the CALLER owns, or `job_not_found`. Ownership is checked before
 * any field of the job is returned, so an unowned id is indistinguishable from an unknown one.
 */
async function _ownedJob(fsPromises, jobRoot, rawJobId, callCtx) {
  const { jobId, dir } = _jobDirFor(jobRoot, rawJobId);
  const meta = await _readJson(fsPromises, path.join(dir, 'meta.json'));
  if (!meta) throw _namedError('job_not_found', `no such job: ${jobId}`);
  const owner = meta.owner && typeof meta.owner === 'object' ? meta.owner : {};
  const callerMachine = String((callCtx && callCtx.machineInstanceId) || '');
  const callerSession = String((callCtx && callCtx.callerSessionId) || '');
  if (String(owner.machineInstanceId || '') !== callerMachine || String(owner.callerSessionId || '') !== callerSession) {
    throw _namedError('job_not_found', `no such job: ${jobId}`);
  }
  return { jobId, dir, meta };
}

/** The current state of a job: `exited` from its status, else `lost`/`running` from the runner live-ness. */
function _stateOf(status, nowMs, killFn) {
  if (status && status.state === 'exited') return 'exited';
  const runnerPid = Number(status && status.runnerPid);
  if (Number.isInteger(runnerPid) && runnerPid > 0) {
    let alive = true;
    try {
      killFn(runnerPid, 0);
    } catch (error) {
      // EPERM means the runner exists but is not ours to signal -- still alive.
      alive = !!error && error.code === 'EPERM';
    }
    if (!alive) return 'lost';
  }
  const heartbeatAt = Number(status && status.heartbeatAt);
  if (!Number.isFinite(heartbeatAt)) return 'lost';
  if (nowMs - heartbeatAt > LOST_HEARTBEAT_INTERVALS * HEARTBEAT_MS) return 'lost';
  return 'running';
}

/** `<jobDir>/log` size in bytes, or 0 when the log does not exist yet. */
async function _logSize(fsPromises, jobDir) {
  try {
    const stat = await fsPromises.stat(path.join(jobDir, 'log'));
    return Number(stat.size) || 0;
  } catch {
    // REPORT via 0: a job whose command has not written anything yet has an empty (or absent) log.
    return 0;
  }
}

/** True once the runner has published a usable, positive child pid. */
function _hasChildPid(status) {
  const pid = Number(status && status.pid);
  return Number.isInteger(pid) && pid > 1;
}

/**
 * Poll status.json until the runner publishes the child pid (or the job ends), bounded by
 * `waitMs`. The runner writes the real pid a few ms after start; without this a cancel issued
 * immediately after start would read the op's own initial status (pid null) and silently do nothing.
 */
async function _awaitChildPid(fsPromises, dir, waitMs, pollMs, setTimeoutFn) {
  const statusPath = path.join(dir, 'status.json');
  let status = await _readJson(fsPromises, statusPath);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if ((status && status.state === 'exited') || _hasChildPid(status)) return status;
    await new Promise((resolve) => setTimeoutFn(resolve, pollMs));
    status = await _readJson(fsPromises, statusPath);
  }
  return status;
}

/** Read `[offset, offset+limit)` bytes of `<jobDir>/log` as utf8 (never loads the whole log). */
async function _readLogSlice(fsPromises, jobDir, offset, limit) {
  const logPath = path.join(jobDir, 'log');
  let stat;
  try {
    stat = await fsPromises.stat(logPath);
  } catch (error) {
    if (_isEnoent(error)) return { data: '', bytes: 0, size: 0 };
    throw error;
  }
  const size = Number(stat.size) || 0;
  if (offset >= size) return { data: '', bytes: 0, size };
  const length = Math.min(limit, size - offset);
  const handle = await fsPromises.open(logPath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return { data: buffer.subarray(0, bytesRead).toString('utf8'), bytes: bytesRead, size };
  } finally {
    await handle.close();
  }
}

/** The status payload `job.read`/`job.status` share, so the two can never disagree on state. */
function _projectStatus(jobId, meta, status, state, logBytes) {
  return {
    jobId,
    name: typeof meta.name === 'string' ? meta.name : '',
    state,
    rc: status && status.rc !== undefined ? status.rc : null,
    signal: (status && status.signal) || null,
    timedOut: !!(status && status.timedOut),
    startedAt: (status && status.startedAt) || meta.createdAt || null,
    heartbeatAt: (status && status.heartbeatAt) || null,
    endedAt: (status && status.endedAt) || null,
    logBytes: Number.isFinite(logBytes) ? logBytes : 0,
  };
}

/** Validate `job.start`'s args, returning the normalised values or throwing `args_invalid`. */
function _normaliseStartArgs(args, homedir) {
  const argv = Array.isArray(args.argv) ? args.argv : null;
  if (!argv || argv.length === 0 || argv.length > JOB_MAX_ARGV_ITEMS) {
    throw _namedError('args_invalid', `argv must be an array of 1..${JOB_MAX_ARGV_ITEMS} strings`);
  }
  const items = argv.map((item) => (typeof item === 'string' ? item : String(item)));
  let totalBytes = 0;
  for (const item of items) totalBytes += Buffer.byteLength(item, 'utf8');
  if (totalBytes > JOB_MAX_ARGV_BYTES) {
    throw _namedError('args_invalid', `argv exceeds ${JOB_MAX_ARGV_BYTES} bytes`);
  }
  if (!items[0]) throw _namedError('args_invalid', 'argv[0] must be a non-empty program');

  const cwd = args.cwd === undefined || args.cwd === null || args.cwd === '' ? homedir() : String(args.cwd);
  if (!path.isAbsolute(cwd)) throw _namedError('cwd_not_absolute', `cwd must be absolute: ${cwd}`);

  let name = typeof args.name === 'string' ? args.name : '';
  if (name && !JOB_NAME_RE.test(name)) {
    throw _namedError('args_invalid', `name '${name}' must be 1..64 of [A-Za-z0-9._-]`);
  }
  if (!name) {
    // The nearest neighbour is `exec`'s audit label: the first program token, basename only.
    const base = path.basename(items[0]).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
    name = base || 'job';
  }

  const deadlineMs = clampInt(args.deadlineMs, JOB_DEFAULT_DEADLINE_MS, 1, JOB_MAX_DEADLINE_MS);
  return { argv: items, cwd, name, deadlineMs };
}

/**
 * The newest timestamp a job dir offers as its last sign of life, or 0 when it has none. Used for a
 * dir whose status is absent OR present-but-not-`exited` (a runner that died mid-run — machine reboot,
 * runner SIGKILLed — leaves `state:'running'` behind):
 *   - a LIVE job rewrites `status.heartbeatAt` every `HEARTBEAT_MS` (30 s), so its last sign of life
 *     is at most one heartbeat old — far newer than `JOB_TERMINAL_MAX_AGE_MS` (24 h) — and it can
 *     never be reaped;
 *   - a dead runner's dir keeps an old heartbeat/start and its meta's `createdAt` (written at start),
 *     so all three stamps age past `JOB_TERMINAL_MAX_AGE_MS` and it is finally reaped.
 */
function _lastSignOfLifeMs(status, meta) {
  const stamps = [status && status.heartbeatAt, status && status.startedAt, meta && meta.createdAt];
  let newest = 0;
  for (const stamp of stamps) {
    const value = Number(stamp);
    if (Number.isFinite(value) && value > newest) newest = value;
  }
  return newest;
}

/**
 * (best effort, never blocks the start): unlink job dirs whose last sign of life is older than
 * `JOB_TERMINAL_MAX_AGE_MS`. An `exited` job uses its `endedAt`; any other status (a runner that died
 * mid-run) or a missing status falls back to the newest heartbeat/start/metadata stamp. A fault is
 * reported with `console.warn` and never fails the start.
 */
async function _pruneOldJobs(fsPromises, jobRoot, nowMs, warn) {
  let dirents = [];
  try {
    dirents = await fsPromises.readdir(jobRoot, { withFileTypes: true });
  } catch {
    // expected: no hub-jobs dir yet -- the first start creates it and there is nothing to prune.
    return;
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || !JOB_ID_RE.test(dirent.name)) continue;
    const dir = path.join(jobRoot, dirent.name);
    const status = await _readJson(fsPromises, path.join(dir, 'status.json'));
    let lastAliveAt;
    if (status && status.state === 'exited') {
      lastAliveAt = Number(status.endedAt) || 0;
    } else {
      // Not `exited` (or no status): the runner is gone or never finished, so read meta.json too and
      // age the dir by the NEWEST sign of life it left behind.
      const meta = await _readJson(fsPromises, path.join(dir, 'meta.json'));
      lastAliveAt = _lastSignOfLifeMs(status, meta);
    }
    if (lastAliveAt && nowMs - lastAliveAt > JOB_TERMINAL_MAX_AGE_MS) {
      try {
        await fsPromises.rm(dir, { recursive: true, force: true });
      } catch (error) {
        // REPORT via warn: a dir we cannot remove today is retried on the next start.
        warn(`hub job prune failed for ${dirent.name}: ${(error && error.message) || error}`);
      }
    }
  }
}

/**
 * Build the four job ops. `deps` = `{ fsPromises = fs.promises, dataDir = () => getDataDir(),
 * jobRoot (string|()=>string, tests), spawn = child_process.spawn, execPath = process.execPath,
 * env = process.env, execChildEnv = identity (the registrar passes lib/hub-bridge-ops.js's filter),
 * now = Date.now, kill = process.kill, homedir = os.homedir, warn = console.warn }`
 * — every one injectable, so a unit test never touches the real data dir, the wall clock or a real
 * process. Each op is `{ tier: 'exec', run }`.
 */
function createJobOps(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const fsPromises = d.fsPromises || fs.promises;
  const dataDir = typeof d.dataDir === 'function' ? d.dataDir : getDataDir;
  const spawnFn = d.spawn || require('node:child_process').spawn;
  const execPath = d.execPath || process.execPath;
  const parentEnv = d.env || process.env;
  // The child-env filter `exec` uses, INJECTED by the registrar (a bare caller, e.g. a unit test,
  // gets the environment unchanged). Never required back from lib/hub-bridge-ops.js — see the header.
  const execChildEnv = typeof d.execChildEnv === 'function' ? d.execChildEnv : ((env) => ({ ...(env || {}) }));
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const killFn = d.kill || ((pid, signal) => process.kill(pid, signal));
  const homedir = d.homedir || os.homedir;
  const repoRoot = typeof d.repoRoot === 'string' && d.repoRoot ? d.repoRoot : DEFAULT_REPO_ROOT;
  const platform = d.platform || process.platform;
  const warn = typeof d.warn === 'function' ? d.warn : ((message) => console.warn(message));
  // The runner is a CLI entrypoint, so it lives beside CTM's other scripts in `bin/`, not in `lib/`
  // (lib/main-thread-lint.js scans lib/** for main-thread sync fs + child_process; bin/** is out of
  // its roots). `__dirname` is `packages/ctm/lib/`, so `..` is the package root.
  const runnerPath = path.join(__dirname, '..', 'bin', 'hub-bridge-job-runner.js');

  /** The job root, read at CALL time so a caller that repoints the data dir between calls is honoured. */
  function jobRootDir() {
    if (typeof d.jobRoot === 'function') return String(d.jobRoot());
    if (typeof d.jobRoot === 'string' && d.jobRoot) return d.jobRoot;
    return path.join(String(dataDir()), JOB_DIR_NAME);
  }

  /** How many job dirs are RUNNING right now (a dir whose runner has not yet written status counts). */
  async function countRunning(jobRoot) {
    let dirents = [];
    try {
      dirents = await fsPromises.readdir(jobRoot, { withFileTypes: true });
    } catch {
      // expected: no hub-jobs dir yet -- nothing is running.
      return 0;
    }
    let running = 0;
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || !JOB_ID_RE.test(dirent.name)) continue;
      const status = await _readJson(fsPromises, path.join(jobRoot, dirent.name, 'status.json'));
      if (!status || status.state !== 'exited') running += 1;
    }
    return running;
  }

  const start = {
    tier: 'exec',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      if (platform === 'win32') {
        throw _namedError('job_unsupported_platform', 'hub jobs are POSIX-only (no process-group deadline on win32)');
      }
      const { argv, cwd, name, deadlineMs } = _normaliseStartArgs(args, homedir);

      let cwdStat = null;
      try {
        cwdStat = await fsPromises.stat(cwd);
      } catch {
        throw _namedError('cwd_not_found', `cwd does not exist: ${cwd}`);
      }
      if (!cwdStat.isDirectory()) throw _namedError('cwd_not_found', `cwd is not a directory: ${cwd}`);

      const jobRoot = jobRootDir();
      // Best effort: never blocks the start, never fails it.
      _pruneOldJobs(fsPromises, jobRoot, now(), warn).catch((error) => {
        // REPORT via warn: the prune is housekeeping; a start the caller paid for must not fail on it.
        warn(`hub job prune failed: ${(error && error.message) || error}`);
      });

      if (await countRunning(jobRoot) >= MAX_RUNNING_JOBS) {
        throw _namedError('job_capacity', `at most ${MAX_RUNNING_JOBS} hub jobs may run at once`);
      }

      const jobId = crypto.randomBytes(8).toString('hex');
      const dir = path.join(jobRoot, jobId);
      const createdAt = now();
      const meta = {
        jobId,
        name,
        argv,
        cwd,
        deadlineMs,
        createdAt,
        owner: {
          machineInstanceId: String((callCtx && callCtx.machineInstanceId) || ''),
          callerSessionId: String((callCtx && callCtx.callerSessionId) || ''),
        },
      };
      await fsPromises.mkdir(dir, { recursive: true });
      // The initial status removes the start->runner race: status/read never see a dir with no status.
      const initial = { state: 'running', pid: null, runnerPid: null, startedAt: createdAt, heartbeatAt: createdAt };
      await _writeJsonAtomic(path.join(dir, 'status.json'), initial);
      await _writeJsonAtomic(path.join(dir, 'meta.json'), meta);

      // The child env is THIS process's `execChildEnv`-filtered env, plus the job's own dir and this
      // CTM's repo root, handed to the runner's own spawn; env is never stored in meta.json (it may
      // hold secrets). `HUB_JOB_DIR` is (re)affirmed by the runner itself — see _jobRunnerEnv.
      const runner = spawnFn(execPath, [runnerPath, dir], {
        cwd: dir,
        env: _jobRunnerEnv(execChildEnv, parentEnv, repoRoot),
        detached: true,
        stdio: 'ignore',
      });
      if (runner && typeof runner.unref === 'function') runner.unref();
      return { jobId };
    },
  };

  const status = {
    tier: 'exec',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const jobRoot = jobRootDir();
      const { jobId, dir, meta } = await _ownedJob(fsPromises, jobRoot, args.jobId, callCtx);
      const st = await _readJson(fsPromises, path.join(dir, 'status.json'));
      const nowMs = now();
      const state = _stateOf(st, nowMs, killFn);
      const logBytes = await _logSize(fsPromises, dir);
      return _projectStatus(jobId, meta, st, state, logBytes);
    },
  };

  const read = {
    tier: 'exec',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const jobRoot = jobRootDir();
      const { jobId, dir, meta } = await _ownedJob(fsPromises, jobRoot, args.jobId, callCtx);
      const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = clampInt(args.limit, JOB_READ_DEFAULT_LIMIT, 1, JOB_READ_MAX_LIMIT);
      const st = await _readJson(fsPromises, path.join(dir, 'status.json'));
      const state = _stateOf(st, now(), killFn);
      const slice = await _readLogSlice(fsPromises, dir, offset, limit);
      // `next` is never past the end: an offset at/after size returns empty data with next === size.
      return {
        jobId,
        name: typeof meta.name === 'string' ? meta.name : '',
        data: slice.data,
        bytes: slice.bytes,
        next: Math.min(offset + slice.bytes, slice.size),
        size: slice.size,
        offset,
        state,
      };
    },
  };

  const cancel = {
    tier: 'exec',
    run: async (rawArgs, callCtx = {}) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      const jobRoot = jobRootDir();
      const { dir } = await _ownedJob(fsPromises, jobRoot, args.jobId, callCtx);
      const setTimeoutFn = d.setTimeout || setTimeout;
      let st = await _readJson(fsPromises, path.join(dir, 'status.json'));
      let state = _stateOf(st, now(), killFn);
      if (state === 'exited') return { ok: true, state: 'exited' };
      if (!_hasChildPid(st)) {
        // Wait (bounded) for the runner's own status write, so an immediate cancel still lands.
        st = await _awaitChildPid(fsPromises, dir, JOB_CANCEL_PID_WAIT_MS, JOB_CANCEL_PID_POLL_MS, setTimeoutFn);
        state = _stateOf(st, now(), killFn);
        if (state === 'exited') return { ok: true, state: 'exited' };
      }
      if (_hasChildPid(st)) {
        _killJobGroup(killFn, Number(st.pid), setTimeoutFn, d.killGraceMs === undefined ? KILL_GRACE_MS : d.killGraceMs);
      }
      return { ok: true, state };
    },
  };

  return { 'job.start': start, 'job.status': status, 'job.read': read, 'job.cancel': cancel };
}

/**
 * Register the four ops on `hubBridge` — the house pattern the sibling op modules use
 * (`registerRelaySetupOps` / `registerSessionIndexOps`), so this module owns
 * its own wiring and lib/hub-bridge-ops.js calls it instead of reaching in. `deps.execChildEnv` rides
 * in from the registrar (lib/hub-bridge-ops.js passes its own filter — see the header), and every
 * other dep is forwarded to `createJobOps` unchanged.
 */
function registerJobOps(hubBridge, deps = {}) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') {
    throw new TypeError('registerJobOps: hubBridge.registerOp must be a function');
  }
  const ops = createJobOps(deps);
  for (const [name, def] of Object.entries(ops)) hubBridge.registerOp(name, def);
  return ops;
}

/**
 * Atomic JSON write via the platform seam's `writeFileAtomic` (a tmp file in the same directory,
 * fsynced, then renamed over the target) — one implementation, shared with the runner's own writer.
 * The seam owns the temp-file naming and the retrying rename, so this module spells neither.
 */
async function _writeJsonAtomic(file, value) {
  await writeFileAtomic(file, JSON.stringify(value));
}

/**
 * The runner's env: `execChildEnv`'s filtered env (CTM's own runtime keys dropped, exactly as `exec`
 * does — the filter is INJECTED, never required back from lib/hub-bridge-ops.js) plus
 * `HUB_JOB_REPO_ROOT` = this CTM's repo root (the one key only the op knows, and the one a test
 * injects). `HUB_JOB_DIR` = the job's own dir is added by the runner itself, which is the authority on
 * its `<jobDir>` argument (bin/hub-bridge-job-runner.js). Neither value is caller-supplied.
 */
function _jobRunnerEnv(execChildEnv, parentEnv, repoRoot) {
  return { ...execChildEnv(parentEnv), HUB_JOB_REPO_ROOT: repoRoot };
}

/** SIGTERM a job's process group, then SIGKILL it after `graceMs` (the timer is unref'd). */
function _killJobGroup(killFn, pid, setTimeoutFn, graceMs) {
  try {
    killFn(-pid, 'SIGTERM');
  } catch {
    // expected: the group is already gone (the command exited between the status read and the kill).
  }
  const timer = setTimeoutFn(() => {
    try {
      killFn(-pid, 'SIGKILL');
    } catch {
      // expected: SIGTERM already reaped the group inside the grace window.
    }
  }, graceMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

module.exports = {
  DEFAULT_REPO_ROOT,
  JOB_DIR_NAME,
  JOB_ID_RE,
  JOB_MAX_ARGV_ITEMS,
  JOB_MAX_ARGV_BYTES,
  JOB_DEFAULT_DEADLINE_MS,
  JOB_MAX_DEADLINE_MS,
  JOB_NAME_RE,
  MAX_RUNNING_JOBS,
  LOST_HEARTBEAT_INTERVALS,
  JOB_READ_DEFAULT_LIMIT,
  JOB_READ_MAX_LIMIT,
  JOB_TERMINAL_MAX_AGE_MS,
  clampInt,
  createJobOps,
  registerJobOps,
};

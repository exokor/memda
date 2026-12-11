'use strict';

// The daily disk reaper's CTM-side job: one Scheduler
// descriptor that (a) checks the free-space alarm every hour and (b) runs the reaper CLI once a day
// on the primary or installed instance, plus the `status()` read its route serves.
//
// THE CLI IS A CHILD PROCESS, NEVER A REQUIRE. tools/disk-reaper.js owns every removal rule;
// this module only decides WHEN to spawn it and reads back its `--json` RunResult. Nothing
// here removes anything: `runReaper()` starts one detached process group, parses its stdout JSON and
// records the outcome. A non-zero exit or unparsable JSON is a RECORDED failed run (visible in
// status()), never a thrown error into a Scheduler tick.
//
// INJECTION SEAMS. The seam list names `spawn`, `now`, `statfs`, `env`, `dispatcher`, `broadcastToAll`,
// `notifyDesktop`. The `spawn` seam is honoured as lib/process-launch.js's brokered `spawnStreaming`,
// NOT a bare `child_process.spawn`: bin/main-thread-lint.js fails an unledgered `spawn(` in the CTM
// main process, and lib/lane-probe/door.js:631-723 made this exact swap for the reaper's own reason
// (on Linux libuv's fork() copies the server's page tables on the calling thread). spawnStreaming
// launches POSIX children detached (their own group leader) and signals `-pid`, so the "kill
// the group at deadline + 60 s" is kept. Three more seams cover the parts the seam list leaves implicit and
// that must be testable without a real filesystem, clock or child:
//   * `stat`   — `fs.promises.stat`. `fs.statfs` exposes no device, so dedupe by filesystem needs
//                `stat(path).dev` (see `collectMounts`); the "dedupe by dev or mount" rule is the
//                licence for it.
//   * `access` — `fs.promises.access`, used only to probe for `ionice` on PATH.
//   * `setTimeout` + `clearTimeout` — the "kill the group at deadline + 60 s" edge, so a unit
//                test asserts the deadline arithmetic instead of sleeping 45 minutes.
// `platform`, `env` and `resolveRole` round out the seams a role/OS-dependent branch needs.
//
// FLAGS ARE READ THROUGH lib/env-flags.js ONLY — a raw `process.env.CTM_*` read here fails
// tools/flag-lint.js. `env` is threaded into every predicate so a test's own map is parsed by the same
// core, never by a second parser.

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const processLaunch = require('../process-launch');
const { resolveInstanceRole } = require('../instance-role');
// A tools/dev.sh instance does not export DEV_CTM_PORT, so the shared role reads 'unknown' there.
// Resolve the role the way the self-restart watchdog does (server/init/06.js): CTM_DEV_INSTANCE=1
// counts as 'dev' only where the shared role is unknown, and never overrides primary/installed.
const { selfRestartRoleOf } = require('../self-restart-policy');
const flags = require('../env-flags');
// The repo's own bin-dir resolver, so the CLI path is `<repo>/bin/disk-reaper.js`
// in this checkout and `<repo>/tools/disk-reaper.js` in the OSS export (the export renames the
// directory). A hand-built join against the wrong base resolved to a file that does not exist.
const { binScript } = require('@memda/shared/repo-root');
// The sanctioned deferral out of the HTTP request zone (lib/main-db-census.js). The
// alarm's mobile dispatcher does main-DB work, which a route may not do in its own zone.
const mainDbCensus = require('../main-db-census');
// The alarm preview names THIS machine
// through the ONE label policy; the id stays only in the machine-readable `stateKey`.
const { machineOwnerName, THIS } = require('../machine-owner-label');

const HOUR_MS = 60 * 60 * 1000;
// Earlier than CTM_DISK_REAPER_HOUR local hours the 20 h clause is inert; past 36 h the run is
// due whatever the hour ("the next tick catches up").
const DUE_AFTER_MS = 20 * HOUR_MS;
const FORCE_AFTER_MS = 36 * HOUR_MS;
// The CLI's own `--deadline-ms` default; CTM kills the group 60 s later.
const DEFAULT_DEADLINE_MS = 2_700_000;
const KILL_GRACE_MS = 60 * 1000;
// Bound on the ledger tail scan: the last run_end is always within a few hundred bytes of EOF, and a
// year of hourly dry-run noise is far under this.
const LEDGER_TAIL_BYTES = 64 * 1024;
// The alarm's byte arithmetic is decimal (250 GB = 250×10⁹), never binary GiB.
const GIGABYTE = 1e9;

/** `YYYY-MM-DD` in LOCAL time — the per-mount-per-day dedupe bucket (stateKey). */
function localDay(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** One decimal place, for the GB figures in the alarm preview. */
function roundGb(bytes) {
  return Math.round((bytes / GIGABYTE) * 10) / 10;
}

/**
 * The CLI path for a resolved tools repo root. `binScript` probes the tree's own
 * bin directory (`bin/` here, `tools/` in the OSS export), so the path is correct in both layouts.
 * A root that carries neither (a unit-test fixture such as `/repo`) makes the probe throw; the
 * caller then gets the literal `<root>/bin/disk-reaper.js` it always used, and `runReaper` reports
 * `cli-missing:<path>` rather than spawning a file that is not there.
 */
function diskReaperCliPath(root) {
  try {
    return binScript('disk-reaper.js', root, { root });
  } catch {
    // expected: a fixture root with no bin/ or tools/ directory -- keep the historical join.
    return path.join(root, 'tools', 'disk-reaper.js');
  }
}

/** An async existence check (never a sync fs call: bin/main-thread-lint.js forbids one here). */
async function defaultFileExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    // expected: the path is absent or unreadable -- the caller records `cli-missing`.
    return false;
  }
}

/**
 * The ledger path the CLI writes under its state dir (tools/disk-reaper/lib/run.js `defaultStateDir`).
 * Spelled here rather than required from `bin/**` so this `lib/**` module carries no dependency on
 * the CLI's directory (the dependency ladder keeps binaries below libraries, not the reverse).
 */
function defaultStateDir(home, env) {
  const base = env.XDG_STATE_HOME && String(env.XDG_STATE_HOME).trim()
    ? String(env.XDG_STATE_HOME)
    : path.join(home, '.local', 'state');
  return path.join(base, 'ctm-memda', 'disk-reaper');
}

/**
 * The last `LEDGER_TAIL_BYTES` of `file`, as text. Bounded on purpose: the ledger grows for the life
 * of the state dir, and only its tail can hold the most recent run_end. Async (HANDLE: a missing or
 * unreadable ledger is "no runs yet", never an error) — bin/main-thread-lint.js forbids a new sync fs
 * call on the main thread.
 */
async function readTail(file) {
  let handle = null;
  try {
    handle = await fsp.open(file, 'r');
    const stat = await handle.stat();
    const size = Number(stat.size);
    if (!Number.isFinite(size) || size <= 0) return '';
    const start = Math.max(0, size - LEDGER_TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    return buffer.toString('utf8');
  } catch {
    // expected: no ledger yet, or one this process cannot read -- both read as "no run recorded".
    return '';
  } finally {
    if (handle) { try { await handle.close(); } catch { /* expected: closing a probe handle must never mask the read result */ } }
  }
}

/** The last parsed ledger line of `type` at or below EOF, or null. JSON-parse failures are skipped. */
function lastLineOfType(text, type) {
  if (!text) return null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      // expected: a tail that starts mid-line yields one truncated head line -- skip it, not an error.
      continue;
    }
    if (parsed && parsed.type === type) return parsed;
  }
  return null;
}

/**
 * A run_end line counts as a SUCCESSFUL run only when it did not stop on an untrustworthy holder
 * scan: `stopped !== 'holders-unavailable'` is exactly the CLI's exit-0 case (tools/disk-reaper/lib/
 * run.js `writeRunEnd` runs for every --apply, so the only non-zero case that still writes a run_end
 * is that one; an exit-1 error writes no run_end at all). A holder-unavailable run must not suppress
 * the next attempt, or the reaper would silently stop for 36 h after one sandbox hiccup.
 */
function isSuccessfulRunEnd(end) {
  return !!end && end.stopped !== 'holders-unavailable';
}

/** The next moment the run becomes due, given the last successful run_end (or null). Epoch ms. */
function nextDueAtFrom(lastMs, hour, at) {
  if (lastMs === null) return at; // never run -> due now
  const gate20 = lastMs + DUE_AFTER_MS;
  const force36 = lastMs + FORCE_AFTER_MS;
  // The 20 h clause also needs the local hour to have reached the off-peak gate; the first such
  // moment at or after `gate20` is 20 h later, at local hour `hour` on whatever day that lands.
  const gate20d = new Date(gate20);
  if (gate20d.getHours() < hour) gate20d.setHours(hour, 0, 0, 0);
  const gate20At = gate20d.getTime();
  return Math.min(gate20At, force36);
}

/**
 * `createDiskReaperJob`. Returns `{ descriptor, status, isDue, runReaper, checkAlarm }`; the
 * descriptor is what `ctmScheduler.register(...)` takes, and `status()` is what
 * `GET /api/disk-reaper/status` serves.
 */
function createDiskReaperJob({
  repoRoot,
  port,
  machineId,
  stateDir,
  dispatcher,
  broadcastToAll,
  notifyDesktop,
  spawnStreaming = processLaunch.spawnStreaming,
  now = Date.now,
  statfs = fsp.statfs,
  stat = fsp.stat,
  access = fsp.access,
  env = process.env,
  platform = process.platform,
  setTimeout: setTimeoutImpl = setTimeout,
  clearTimeout: clearTimeoutImpl = clearTimeout,
  resolveRole = (opts) => ({ role: selfRestartRoleOf({ ...opts, resolveInstanceRole }) }),
  deadlineMs = DEFAULT_DEADLINE_MS,
  // An existence probe for the CLI (a test injects `false` to prove the fail-loud
  // path). The request-zone exit the alarm dispatch runs under; production is the
  // real lib/main-db-census.js#runOutsideRequestZone, a test injects a passthrough to prove the
  // failure path.
  fileExists = defaultFileExists,
  runOutsideRequestZone = mainDbCensus.runOutsideRequestZone,
} = {}) {
  const root = repoRoot || process.cwd();
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const dir = stateDir || defaultStateDir(home, env);
  const ledgerPath = path.join(dir, 'ledger.jsonl');

  // The most recent run THIS process started, whatever its outcome (a failure is a record).
  // It wins over the ledger for `status().lastRun` so a just-run `POST /run` is visible immediately.
  let lastRun = null;

  /** The flag predicates, each parsed from the injected `env` (never raw process.env). */
  const flagEnabled = () => flags.diskReaperEnabled(env);
  const alarmEnabled = () => flags.diskAlarmEnabled(env);
  const reposList = () => flags.diskReaperRepos(env);
  const alarmFreeBytes = () => flags.diskAlarmFreeBytes(env);
  const alarmFreePct = () => flags.diskAlarmFreePct(env);

  const role = () => String((resolveRole({ env, configDir: null }) || {}).role || 'unknown');

  /**
   * The role gate: primary AND installed are the real user machines
   * — after the Memda cut-over the pool machines run as `installed`, so leaving installed off would
   * silently disable the reaper fleet-wide — both are ON. dev/test run only when CTM_DISK_REAPER_REPOS
   * names fixture repos (the doc's dev proof). `unknown` is OFF (fail closed: a role this process
   * cannot resolve must not remove worktrees).
   */
  function roleAllowsRun() {
    const r = role();
    if (r === 'primary' || r === 'installed') return true;
    if (r === 'dev' || r === 'test') return reposList().length > 0;
    return false;
  }

  /** `enabled` for `status()` and the first clause of `isDue()`: flag ON and this role runs it. */
  function enabled() {
    return flagEnabled() && roleAllowsRun();
  }

  async function lastSuccessfulRunEndMs() {
    const end = lastLineOfType(await readTail(ledgerPath), 'run_end');
    if (!isSuccessfulRunEnd(end)) return null;
    const ms = Date.parse(end.ts);
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * Reaper enabled AND role runs it (primary/installed, or dev/test with CTM_DISK_REAPER_REPOS)
   * AND ((no successful run_end within 20 h AND local hour >= CTM_DISK_REAPER_HOUR) OR no successful
   * run_end within 36 h). Both ages are STRICT (`>`), so a run exactly 20 h/36 h old is still "within"
   * the window.
   */
  async function isDueInternal() {
    if (!enabled()) return false;
    const last = await lastSuccessfulRunEndMs();
    if (last === null) return true;
    const age = now() - last;
    if (age > FORCE_AFTER_MS) return true;
    if (age > DUE_AFTER_MS && new Date(now()).getHours() >= flags.diskReaperHour(env)) return true;
    return false;
  }

  /** Probe PATH (the injected env's) for an executable; [] PATH -> not found. */
  async function hasBinary(name) {
    const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const d of dirs) {
      try {
        await access(path.join(d, name), (fsp.constants && fsp.constants.X_OK) || 1);
        return true;
      } catch {
        // expected: this PATH entry has no such binary -- try the next one.
      }
    }
    return false;
  }

  /**
   * The argv to spawn, wrapped `nice -n 19` (and `ionice -c3` outermost on Linux when the
   * binary exists). Returns `{ command, argv }` so a test asserts the wrapper without a real spawn.
   */
  async function buildCommand(cliArgs) {
    const parts = [];
    if (platform === 'linux' && await hasBinary('ionice')) parts.push('ionice', '-c3');
    parts.push('nice', '-n', '19', process.execPath, ...cliArgs);
    return { command: parts[0], argv: parts.slice(1) };
  }

  /**
   * `runReaper()` — launch one detached process group through lib/process-launch, parse its
   * stdout JSON, record the outcome. NEVER throws: a launch failure, a non-zero exit or an unparsable
   * payload is a failed run in `status()`. `dry` runs the CLI without `--apply` (the `POST /run?dry=1`
   * route).
   */
  async function runReaper({ dry = false } = {}) {
    const startedAt = new Date(now()).toISOString();
    const cliPath = diskReaperCliPath(root);
    const cliArgs = [
      cliPath,
      ...(dry ? [] : ['--apply']),
      '--json',
      '--ctm-url', `http://127.0.0.1:${port}`,
      '--idle-hours', String(flags.diskReaperIdleHours(env)),
    ];
    // A dev/test instance is armed only by CTM_DISK_REAPER_REPOS (fixture repos), so
    // its run is confined to the worktree phase -- it must never scan the real round dirs or
    // `~/.cache/ctm-memda`. Primary/installed keep the full run.
    const r = role();
    // Fail closed: any role that is not a real user machine (dev, test, and 'unknown' -- a tools/dev.sh
    // instance resolves to 'unknown' today) is limited to worktrees.
    if (r !== 'primary' && r !== 'installed') cliArgs.push('--only', 'worktrees');
    for (const repo of reposList()) cliArgs.push('--repo', repo);

    const record = {
      ok: false, exitCode: null, signal: null, killed: false,
      startedAt, endedAt: null, error: null, result: null, command: null,
    };

    // Fail loudly (a recorded run, visible in status()) when the CLI is missing --
    // `cli-missing:<path>`, never the misleading `unparsable-json` a spawn of a nonexistent file
    // produced.
    if (!(await fileExists(cliPath))) {
      record.error = `cli-missing:${cliPath}`;
      record.endedAt = new Date(now()).toISOString();
      lastRun = record;
      return record;
    }

    const { command, argv } = await buildCommand(cliArgs);
    record.command = [command, ...argv];

    // `stdout`/`stderr` are assembled from the live stream (never an IPC buffer): spawnStreaming runs
    // with `bufferResult:false`, exactly like lib/lane-probe/door.js's runCheck.
    let stdout = '';
    let stderr = '';
    let handle;
    try {
      handle = spawnStreaming(command, argv, {
        env,
        onChunk: (stream, chunk) => {
          if (stream === 'stdout') stdout += chunk;
          else if (stream === 'stderr') stderr += chunk;
        },
        // The escalation is this seam's, so spawnStreaming's own timer stays off; it launches the
        // child detached on POSIX (its own group leader) and `kill()` signals `-pid`.
        timeoutMs: 0,
        killSignal: 'SIGKILL',
      });
    } catch (error) {
      // REPORT: spawnStreaming never rejects a launch failure (it resolves `done` with the error), but
      // a synchronous throw is still a recorded failed run; the caller (Scheduler) sees a resolved
      // promise with ok:false, never a rejection.
      record.error = `spawn-failed: ${String((error && error.message) || error)}`;
      record.endedAt = new Date(now()).toISOString();
      lastRun = record;
      return record;
    }

    // Kill the GROUP at deadline + 60 s. `handle.kill` signals the detached process group
    // (`process.kill(-pid, signal)`), so `nice`'s grandchildren die too; a fake handle records the call.
    const timer = setTimeoutImpl(() => {
      record.killed = true;
      try {
        handle.kill('SIGKILL');
      } catch (error) {
        // REPORT: the group may already be gone (the CLI exited as the timer fired) -- record why.
        record.error = record.error || `kill-failed: ${String((error && error.message) || error)}`;
      }
    }, deadlineMs + KILL_GRACE_MS);

    // spawnStreaming never rejects: a launch failure or a broker death resolves `done` with `error`.
    const exit = await handle.done;
    clearTimeoutImpl(timer);

    record.exitCode = typeof exit.code === 'number' ? exit.code : null;
    record.signal = exit.signal || null;
    record.endedAt = new Date(now()).toISOString();

    if (exit.error) {
      record.error = `spawn-error: ${String((exit.error && exit.error.message) || exit.error)}`;
    } else {
      try {
        record.result = JSON.parse(String(stdout).trim());
        record.ok = record.exitCode === 0;
      } catch {
        // expected: an unparsable payload is a recorded failed run, never a throw.
        record.error = 'unparsable-json';
      }
    }
    if (stderr) record.stderr = String(stderr).slice(0, 2000);

    lastRun = record;
    return record;
  }

  /**
   * The distinct filesystems holding `$HOME` and each scanned repo, with their free space and the
   * threshold. `fs.statfs` carries no device, so `stat(path).dev` is the dedupe key; a path that
   * does not exist cannot be statfs'd and is skipped. `mount` is the candidate path itself (the
   * filesystem's first-seen path on this machine), which is stable across days for the stateKey.
   */
  async function collectMounts() {
    const candidates = [];
    if (home) candidates.push(home);
    for (const repo of reposList()) candidates.push(repo);

    const seen = new Set();
    const mounts = [];
    for (const p of candidates) {
      let dev = null;
      try {
        dev = String((await stat(p)).dev);
      } catch {
        // expected: a missing candidate has no filesystem to measure -- skip it.
        continue;
      }
      const key = `dev:${dev}`;
      if (seen.has(key)) continue;
      seen.add(key);

      let fsStat;
      try {
        fsStat = await statfs(p);
      } catch (error) {
        // REPORT: a statfs that fails on an existing path leaves this mount out of the report.
        void error;
        continue;
      }
      const bsize = Number(fsStat.bsize);
      const blocks = Number(fsStat.blocks);
      const bavail = Number(fsStat.bavail);
      const freeBytes = bavail * bsize;
      const totalBytes = blocks * bsize;
      const thresholdBytes = Math.min(alarmFreeBytes(), (alarmFreePct() / 100) * totalBytes);
      mounts.push({
        mount: p,
        dev,
        freeBytes,
        totalBytes,
        thresholdBytes,
        low: freeBytes < thresholdBytes,
      });
    }
    return mounts;
  }

  /**
   * `checkAlarm()`. Raises a `disk_low` push per low filesystem through the shared dispatcher,
   * a web toast, and (darwin) a desktop notice. Runs even when the reaper is disabled — only
   * CTM_DISK_ALARM gates it. The push dedupes on `stateKey` (`disk_low:<machineId>:<mount>:<day>`),
   * so the dispatcher's claim is what makes it "at most one push per mount per day".
   */
  async function checkAlarm() {
    const mounts = await collectMounts();
    const alarms = [];
    if (alarmEnabled()) {
      const day = localDay(now());
      for (const m of mounts) {
        if (!m.low) continue;
        const stateKey = `disk_low:${machineId}:${m.mount}:${day}`;
        // The exact preview sentence: `<machine>: <freeGB> GB free on <mount> (alarm below <thrGB> GB)`.
        // `<machine>` is the policy's owner-facing label (the id stays only in `stateKey`).
        const machineName = machineOwnerName(machineId, { fallback: THIS });
        const message = `${machineName}: ${roundGb(m.freeBytes)} GB free on ${m.mount} (alarm below ${roundGb(m.thresholdBytes)} GB)`;
        const alarm = { mount: m.mount, freeBytes: m.freeBytes, thresholdBytes: m.thresholdBytes, stateKey, message, dispatched: false };
        try {
          if (dispatcher && typeof dispatcher.dispatch === 'function') {
            // The mobile dispatcher writes the main DB, so it must run OUTSIDE the
            // request zone -- `POST /api/disk-reaper/alarm-check` runs inside it (a main-DB op there
            // is refused in throw mode). The Scheduler tick is already outside the zone; running the
            // dispatch through the same exit is a no-op there and keeps one code path. The exit only
            // covers work the RESPONSE does not depend on (doc lib/main-db-census.js#runOutsideRequestZone).
            await runOutsideRequestZone(() => dispatcher.dispatch({
              category: 'disk_low',
              source: 'disk-reaper',
              severity: 'high',
              stateKey,
              privatePreview: message,
              createdAt: new Date(now()).toISOString(),
            }));
            alarm.dispatched = true;
          }
        } catch (error) {
          // REPORT: a refused push must not cost the toast or the desktop notice that accompany it.
          alarm.dispatchError = String((error && error.message) || error);
        }
        try {
          if (typeof broadcastToAll === 'function') broadcastToAll({ type: 'toast', level: 'error', message });
        } catch (error) {
          // REPORT: the web toast is best-effort; the push above is the durable channel.
          void error;
        }
        try {
          if (platform === 'darwin' && typeof notifyDesktop === 'function') notifyDesktop('CTM: low disk space', message);
        } catch (error) {
          // REPORT: the OS notification is best-effort (desktop-notify already swallows its own failures).
          void error;
        }
        alarms.push(alarm);
      }
    }
    return { mounts, alarms, checkedAt: new Date(now()).toISOString() };
  }

  /** `status()` — what `GET /api/disk-reaper/status` serves. Async: ledger + statfs. */
  async function status() {
    const mounts = await collectMounts();
    let last = null;
    if (lastRun) {
      last = {
        ok: lastRun.ok,
        exitCode: lastRun.exitCode,
        stopped: lastRun.result ? lastRun.result.stopped : null,
        totals: lastRun.result ? lastRun.result.totals : null,
        startedAt: lastRun.startedAt,
        endedAt: lastRun.endedAt,
        error: lastRun.error,
      };
    } else {
      const end = lastLineOfType(await readTail(ledgerPath), 'run_end');
      if (end) {
        last = {
          ok: isSuccessfulRunEnd(end),
          exitCode: isSuccessfulRunEnd(end) ? 0 : 3,
          stopped: end.stopped,
          totals: end.totals || null,
          startedAt: null,
          endedAt: end.ts || null,
          error: null,
        };
      }
    }

    const lastMs = await lastSuccessfulRunEndMs();
    const nextDue = enabled() ? nextDueAtFrom(lastMs, flags.diskReaperHour(env), now()) : null;
    return {
      enabled: enabled(),
      lastRun: last,
      nextDueAt: nextDue === null ? null : new Date(nextDue).toISOString(),
      alarm: { mounts },
    };
  }

  const descriptor = {
    name: 'disk-reaper',
    intervalMs: 3_600_000,
    startDelayMs: 300_000,
    timeoutMs: 2_820_000,
    run: async () => {
      try {
        await checkAlarm();
        if (await isDueInternal()) await runReaper();
      } catch (error) {
        // REPORT (never RETHROW): a Scheduler tick must not reject on the alarm's account; the
        // failure is named in the log and the next hourly tick retries.
        console.error(`[disk-reaper] tick failed: ${String((error && error.message) || error)}`);
      }
    },
  };

  return { descriptor, status, isDue: isDueInternal, runReaper, checkAlarm };
}

module.exports = {
  createDiskReaperJob,
  diskReaperCliPath,
  defaultStateDir,
  readTail,
  lastLineOfType,
  isSuccessfulRunEnd,
  nextDueAtFrom,
  localDay,
  DUE_AFTER_MS,
  FORCE_AFTER_MS,
  DEFAULT_DEADLINE_MS,
  KILL_GRACE_MS,
};

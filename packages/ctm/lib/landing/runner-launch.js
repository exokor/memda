'use strict';
// Runner lifetime across a CTM systemd restart: a batch's gate is SIGTERM'd mid-run —
// `ctm.service` is `KillMode=control-group`, and `land submit` runs under
// it (the CTM session host that typed the command is a descendant of the unit), so a
// `detached: true` runner child is still in the unit's cgroup: systemd stops the unit and reaps the
// WHOLE cgroup, mid-gate. `detached` moves the process into its own process GROUP and keeps the
// cgroup.
//
// The fix is the same one lib/fleet-update.js documents for the update apply helper: on a systemd
// host, start the runner through a TRANSIENT USER SCOPE (`systemd-run --user --scope …`), which the
// service manager owns directly and the CTM unit cannot reap. With `--scope`, per systemd-run(1),
// the command "will be executed by systemd-run itself as parent process and will thus inherit the
// execution environment of the caller" and "Execution in this case is synchronous, and will return
// only when the command finishes" — so the scope needs no `--setenv`/`StandardOutput=` plumbing
// (env and fds are inherited, and no value ever reaches argv) and systemd-run waits as long as the
// runner lives, exactly like the launcher child it replaces. We detach and unref the LAUNCHER so the
// caller is not held for the runner's lifetime; no timing is promised on either side of this change,
// and how long the caller takes is measured, never asserted (tools/test-timing-lint.js TM-2).
//
// Two launch shapes, and nothing else:
//   * `scope`  — linux AND `INVOCATION_ID` non-empty (systemd sets it for a unit's own processes, so
//                its presence is what proves we are a service and not a human's shell): the runner
//                is handed to a transient scope and the launcher PID is NOT the runner.
//   * `direct` — everything else (macOS/launchd, a plain Linux shell): EXACTLY the legacy
//                `detached: true` child, unchanged.
// `usesTransientScope` is deliberately the same predicate lib/systemd-scope.js#isSystemdService and
// lib/fleet-update.js use, and it consults the INHERITED env the caller hands over (which is the
// scrubbed `childEnv()` the runner is started with), never `process.env` directly, so a test can pin
// the whole matrix.
//
// There is NO fallback from the scope shape to the direct one. A launcher that cannot start (a
// synchronous throw, an `error` event) — or one that later exits non-zero, or on a signal — is an
// UNSUCCESSFUL LAUNCHER LIFECYCLE, and that is all it is: `systemd-run --scope` propagates the
// command's exit status, so by the time such an exit is observed the runner may already have run,
// drained the queue and changed jobs. Nothing here is evidence about the queue's state, so nothing
// here claims any: the honest outcome is one bounded line in the runner log (never the env, never
// argv, which can carry secrets) plus a progress line, and the next `land submit` / `land run`
// starts a runner again. Silently starting an in-cgroup `detached` child instead would re-create the
// exact failure this module exists to prevent, and would do it invisibly.
//
// The node the runner runs on: `launchRunner` launches with the LAUNCHING
// process's `process.execPath`, and a runner hands a changed main off to a successor runner through
// this same path. So once ONE integrator runner ran on a node below this repo's
// `engines.node` `>=24.22.0`, every successor inherited it: the runner's module-load smoke refused
// every file that loads `marked` (ESM-only, unsupported below v20), and those landings exhausted
// their retries (`retry_exhausted`). The launcher therefore RESOLVES the node first
// (`resolveRunnerNode`): a node below `engines.node` is replaced by the repo's own pinned runtime
// (`tools/node-bin.sh`), and if no pinned runtime satisfies the engines it REFUSES the launch rather
// than starting an unsupported node. The resolution happens in `launchRunner`, never in the pure
// `planRunnerLaunch`, and every reader it needs is injectable so a unit test never spawns a process.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { withLiveHome } = require('./data-home-pin');
// `binScript` resolves the repo's own `tools/node-bin.sh` (or its OSS spelling) by PROBE, exactly the
// way lib/landing/git.js#pinnedNodeDir does, so the pinned-node lookup below survives the tools→oss
// export. @memda/shared is dependency-free (node builtins only).
const { binScript } = require('@memda/shared/repo-root.js');

// The real launcher under a second name: the `spawn` PARAMETER below shadows the import, so every
// call site reads `spawn(...)` and bin/main-thread-lint.js keeps SEEING the launches (a call through
// an `*Impl` alias would be invisible to it — see lib/fleet-update.js's identical note). The three
// process-launch/sync sites that leaves behind are ledgered in lib/main-thread-lint-exemptions.json
// for the same reason every other lib/landing/ entry is: this is the `land` CLI's own process, never
// the CTM request path.
const defaultSpawn = spawn;

const UNIT_PREFIX = 'ctm-landing-runner-';
// A unit name is bounded well inside systemd's 255-char limit and carries no path: the suffix is a
// UUID (or an injected token), never a worktree/repository name.
const MAX_UNIT_SUFFIX = 40;
// The CLI's runner drains the queue (`land run`); the CTM `run` endpoint starts it for ONE pass
// (`land run --once`). Everything else about the launch is identical, so the difference is a
// parameter, not a second launcher.
const DEFAULT_RUNNER_ARGS = Object.freeze(['run']);
// A failure reason is a CODE or a SIGNAL — `ENOENT`, `EACCES`, `exit 3`, `signal SIGTERM` — never a
// free-text message: an error's `message` can quote the argv (and thus an env value or a token) of
// whatever failed, and this string is written to a log file. Anything unexpected becomes `unknown`.
const MAX_REASON = 120;
const SAFE_REASON_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:-]*$/;
// A launch may interrogate another node twice (`<node> --version`, and the repo's `tools/node-bin.sh`
// pin resolver). Both are bounded: a hung probe must never hold the launcher (and, on the CTM
// fence-recovery path, the CTM main thread) for longer than this.
const LAUNCH_PROBE_TIMEOUT_MS = 15000;
// The one refusal reason this module can report at return: the launching node is below `engines.node`
// and no pinned runtime satisfies it, so launching it would start an unsupported node.
const NODE_BELOW_ENGINES = 'node_below_engines';

/** True iff this process runs under a systemd unit, i.e. inside a cgroup a restart reaps. */
function usesTransientScope({ platform = process.platform, env = process.env } = {}) {
  return platform === 'linux' && Boolean(env && env.INVOCATION_ID);
}

/** A unique, safe, bounded transient-scope unit name (`ctm-landing-runner-<uuid>`). */
function runnerUnitName(token) {
  const raw = token === undefined || token === null ? crypto.randomUUID() : String(token);
  // Only systemd's own safe characters can survive, so an injected token can never name a path (no
  // `/`, no `..`, no space) or an oversized unit; a UUID passes through unchanged.
  const safe = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').replace(/[^A-Za-z0-9]+$/, '').slice(0, MAX_UNIT_SUFFIX);
  return `${UNIT_PREFIX}${safe || 'runner'}`;
}

/**
 * The exact argv for one launch shape — an array, so nothing goes through a shell and a `$` or a
 * space in a path survives verbatim (`--expand-environment=no` is the belt to systemd-run's own
 * braces: with `--scope` expansion is off by default, and it must stay off).
 */
function runnerLaunchArgv({ mode, nodePath, script, unit, runnerArgs = DEFAULT_RUNNER_ARGS }) {
  if (mode === 'scope') {
    return ['--user', '--scope', '--collect', '--quiet', '--expand-environment=no', `--unit=${unit}`, '--', nodePath, script, ...runnerArgs];
  }
  return [script, ...runnerArgs];
}

/** What would be launched for this platform/env, without launching anything. */
function planRunnerLaunch({ platform = process.platform, env = process.env, nodePath = process.execPath, script, unit, token, runnerArgs = DEFAULT_RUNNER_ARGS } = {}) {
  const mode = usesTransientScope({ platform, env }) ? 'scope' : 'direct';
  const name = mode === 'scope' ? (unit || runnerUnitName(token)) : null;
  return { mode, command: mode === 'scope' ? 'systemd-run' : nodePath, argv: runnerLaunchArgv({ mode, nodePath, script, unit: name, runnerArgs }), unit: name, runnerArgs };
}

// ── the node the runner actually runs on (incident, see the file header) ────────────────
// A version tuple is [major, minor, patch]; the repo pins `engines.node` as `>=X.Y.Z`.
function parseEnginesMinimum(requirement) {
  if (typeof requirement !== 'string') return null;
  // Only the `>=X.Y.Z` / `>=X.Y` / `>=X` form is understood: any other range (`^`, `~`, `||`, a
  // non-`>=` comparator, a distro-style label) is "unparseable" and leaves the node choice untouched.
  const match = /^\s*>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(requirement);
  if (!match) return null;
  return [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)];
}

/** Parse `vX.Y.Z` / `X.Y.Z` (a `--version` line, or `process.versions.node`) into a tuple, or null. */
function parseNodeVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Lexicographic numeric compare: negative when a < b, 0 when equal, positive when a > b. */
function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

const formatVersion = (tuple) => `v${tuple.join('.')}`;

/**
 * Run one command this module NAMES (never caller input) and return its trimmed stdout, or null on a
 * non-zero exit, a signal, a spawn error or the timeout. Never throws: an unreadable answer is "no
 * answer", and every caller keeps its own node rather than failing on a probe.
 */
function runCapture(command, args) {
  try {
    const res = spawnSync(command, args, { encoding: 'utf8', timeout: LAUNCH_PROBE_TIMEOUT_MS });
    if (res && !res.error && res.status === 0) return String(res.stdout || '').trim();
  } catch {
    /* expected: an unlaunchable probe (ENOENT/EACCES/timeout) has no answer; the caller keeps its node */
  }
  return null;
}

/** The `engines.node` requirement string from `<cwd>/package.json`, or null when unreadable/unset. */
function readEnginesNode(cwd) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    return manifest && manifest.engines && typeof manifest.engines.node === 'string' ? manifest.engines.node : null;
  } catch {
    /* expected: no package.json (or not JSON) here is "no engines constraint", never a launch failure */
  }
  return null;
}

/** The version of `nodePath`: this process's own when it IS `process.execPath`, else `<node> --version`. */
function readNodeVersion({ nodePath, execPath = process.execPath, versions = process.versions } = {}) {
  if (nodePath === execPath) return versions && typeof versions.node === 'string' ? versions.node : null;
  return runCapture(nodePath, ['--version']);
}

/**
 * The absolute path of the repo's pinned node for `<cwd>`, resolved by executing its own
 * `tools/node-bin.sh` through its shebang (exactly like lib/landing/git.js#pinnedNodeDir). Null when
 * there is no such script, it fails, or its answer is not an absolute path.
 */
function resolvePinnedNode({ cwd } = {}) {
  let script;
  try {
    script = binScript('node-bin.sh', cwd);
  } catch {
    /* expected: no bin dir above cwd carries node-bin.sh — there is no pin to resolve */
    return null;
  }
  const resolved = runCapture(script, []);
  return resolved && path.isAbsolute(resolved) ? resolved : null;
}

/**
 * The node to launch the runner with. The launcher inherits `process.execPath`, and a runner hands a
 * changed main off to a successor through the same path, so a runner started on an unsupported node
 * would pass it down forever. Resolution:
 *
 *   * `engines.node` is absent or not the `>=X.Y.Z` form → the node is left as it is;
 *   * the current node satisfies the minimum (or its version cannot be read) → left as it is;
 *   * the current node is BELOW the minimum and the repo's pin satisfies it → the pin REPLACES it;
 *   * the current node is BELOW the minimum and no satisfying pin exists → REFUSED
 *     (`reason: 'node_below_engines'`); the caller must not launch.
 *
 * Returns `{ nodePath, replaced, refused, reason, required, from, to }`. Every reader is injectable,
 * so a unit test drives the whole matrix without spawning anything.
 */
function resolveRunnerNode({
  nodePath = process.execPath,
  cwd,
  execPath = process.execPath,
  versions = process.versions,
  readEngines = readEnginesNode,
  readVersion = readNodeVersion,
  resolvePinned = resolvePinnedNode,
} = {}) {
  const minimum = parseEnginesMinimum(readEngines(cwd));
  if (!minimum) return { nodePath, replaced: false, refused: false, reason: null, required: null, from: null, to: null };
  const required = `>=${minimum.join('.')}`;
  const current = parseNodeVersion(readVersion({ nodePath, execPath, versions }));
  // An UNREADABLE current version cannot be proven below engines, so it is left alone (the caller
  // still has a node, and refusing on a failed probe would break every non-exec-path launch).
  if (!current) return { nodePath, replaced: false, refused: false, reason: null, required, from: null, to: null };
  if (compareVersions(current, minimum) >= 0) return { nodePath, replaced: false, refused: false, reason: null, required, from: null, to: null };
  const from = formatVersion(current);
  const pinned = resolvePinned({ cwd });
  if (typeof pinned === 'string' && path.isAbsolute(pinned)) {
    const pinnedTuple = parseNodeVersion(readVersion({ nodePath: pinned, execPath, versions }));
    if (pinnedTuple && compareVersions(pinnedTuple, minimum) >= 0) {
      return { nodePath: pinned, replaced: true, refused: false, reason: null, required, from, to: formatVersion(pinnedTuple) };
    }
  }
  return { nodePath, replaced: false, refused: true, reason: NODE_BELOW_ENGINES, required, from, to: null };
}

/**
 * One bounded, env-free, argv-free line into the runner log. An unwritable log is REPORTED, never
 * turned into a crash (the launcher's own failure reporting has the same rule).
 */
function writeLaunchNote(logPath, text) {
  try {
    fs.appendFileSync(logPath, text);
  } catch {
    /* expected: an unwritable runner log must not turn a launch decision into a crash */
  }
}

function pidOf(child) {
  return child && typeof child.pid === 'number' ? child.pid : null;
}

/**
 * Defect 1: the OBSERVABLE outcome of one `spawn`. `spawn` returns a ChildProcess synchronously,
 * but a launch that fails (EAGAIN on a starved host, EACCES, ENOENT) is only known when the `'error'`
 * event arrives on a later tick — so a returned handle is NOT proof the runner started. This promise
 * resolves exactly once, never rejects: `{ ok: true, reason: null }` on `'spawn'`, or
 * `{ ok: false, reason }` on `'error'` (the reason mapped by `onError`, a safe CODE, never a message).
 * A caller that must not wait (the submit path) can ignore it; a caller that needs to tell "started"
 * from "never started" (the sync wait) awaits it and settles honestly.
 */
function spawnOutcome(child, onError) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    child.once('spawn', () => finish({ ok: true, reason: null }));
    child.once('error', (error) => finish({ ok: false, reason: onError ? onError(error) : failureReason(error) }));
  });
}

/**
 * A safe, bounded failure reason: an error CODE or an explicitly built `exit N` / `signal SIGTERM`
 * phrase. Never an error's `message` (which may quote argv) and never a value from the environment.
 */
function failureReason(why) {
  const code = why && typeof why === 'object' ? why.code : why;
  if (typeof code !== 'string') return 'unknown';
  const text = code.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON);
  return text && SAFE_REASON_RE.test(text) ? text : 'unknown';
}

/**
 * Start the landing runner, in the shape the host calls for.
 *
 * Returns `{ mode, scope, pid, launchPid, unit, logPath, failed, reason, started }`. `pid` is the
 * RUNNER's pid in the direct shape and `null` in the scope shape — the launcher PID is not the
 * process that holds the lease, so callers must not write it onto a job as if it were (a null `pid`
 * is the one thing the callers already skip on). `launchPid` is whatever we actually spawned, for
 * diagnostics only. `failed`/`reason` describe a failure known AT RETURN (a synchronous spawn throw);
 * `started` is the ASYNCHRONOUS verdict (Defect 1) a caller must await to tell "the runner was
 * created" from "the runner never started" — it never rejects and resolves to `{ ok, reason }`.
 */
function launchRunner({
  cwd,
  script,
  logPath,
  nodePath = process.execPath,
  platform = process.platform,
  env = process.env,
  spawn = defaultSpawn,
  progress = () => {},
  unit,
  token,
  runnerArgs = DEFAULT_RUNNER_ARGS,
  // The node-resolution seams (all defaulted): `resolveRunnerNode` reads these, and a unit test
  // injects fakes so it never spawns a node.
  execPath = process.execPath,
  versions = process.versions,
  readEngines,
  readVersion,
  resolvePinned,
} = {}) {
  const resolution = resolveRunnerNode({ nodePath, cwd, execPath, versions, readEngines, readVersion, resolvePinned });
  // The plan and argv carry the RESOLVED node, never the launching process's own when that one is
  // below engines (incident). A refusal is reported before anything is planned-launched.
  const plan = planRunnerLaunch({ platform, env, nodePath: resolution.nodePath, script, unit, token, runnerArgs });
  if (resolution.refused) {
    // Never launch an unsupported node: the outcome is the SAME failed shape a synchronous spawn
    // throw returns, reported once to the log and the progress line.
    const reason = resolution.reason;
    writeLaunchNote(logPath, `[runner-launch] refusing to start the runner: node ${resolution.from} is below engines.node ${resolution.required} and no pinned node satisfies it\n`);
    progress(`runner launch refused: node ${resolution.from} below engines.node ${resolution.required} (log: ${logPath})`);
    return { mode: plan.mode, scope: plan.mode === 'scope', pid: null, launchPid: null, unit: plan.unit, logPath, failed: true, reason, started: Promise.resolve({ ok: false, reason }) };
  }
  if (resolution.replaced) {
    // The launching node was below engines; the repo's pin replaces it for the runner.
    writeLaunchNote(logPath, `[runner-launch] node ${resolution.from} is below engines.node ${resolution.required}; launching on pinned node ${resolution.to}\n`);
    progress(`runner node ${resolution.from} below engines, using pinned node ${resolution.to} (log: ${logPath})`);
  }
  // The one fd the launcher and the runner share: the launcher's copy is closed in the `finally`
  // below, and the child inherits it as its own stdout+stderr.
  const fd = fs.openSync(logPath, 'a');
  // The runner this starts (a hand-off successor, or any runner a pinned `land` starts) is
  // told the LIVE data home explicitly. Its env is this pinned process's env, whose CTM_DATA_DIR is
  // scratch; without the carrier it could only trust its ancestor's `.live-home.json`, and one empty
  // record disabled post-land restarts for every successor after it. The
  // successor's own pin consumes and deletes the key (lib/landing/data-home-pin.js).
  const runnerEnv = withLiveHome(env);
  const options = { cwd, env: runnerEnv, detached: true, stdio: ['ignore', fd, fd] };
  let reported = false;
  // ONE bounded line per failed launch (never the env, never argv), and one progress line — a
  // launcher that both errors and exits reports once, not twice. The wording claims only that the
  // scope ended unsuccessfully: by the time a launcher reports, the runner may already have drained
  // and changed jobs, so nothing here asserts what the queue is doing.
  const reportFailure = (why) => {
    const reason = failureReason(why);
    if (reported) return reason;
    reported = true;
    let note = '';
    try {
      fs.appendFileSync(logPath, `[runner-launch] ${plan.command} scope ${plan.unit} ended unsuccessfully (${reason})\n`);
    } catch (error) {
      // Expected: an unwritable runner log must not turn a reported launch failure into a crash.
      note = ` (log write failed: ${failureReason(error)})`;
    }
    progress(`runner scope ${plan.unit} ended unsuccessfully (${reason})${note} (log: ${logPath})`);
    return reason;
  };
  try {
    if (plan.mode === 'scope') {
      let child;
      try {
        child = spawn(plan.command, plan.argv, options);
      } catch (error) {
        // A synchronous throw is a failed launch like any other: report it, never fall back.
        const reason = reportFailure(error);
        return { mode: plan.mode, scope: true, pid: null, launchPid: null, unit: plan.unit, logPath, failed: true, reason, started: Promise.resolve({ ok: false, reason }) };
      }
      // The launcher is unref'd, so this process may exit before either event; whichever it does
      // observe is REPORTED and never turned into a direct child. `started` carries the same
      // observation to a caller that must act on it: only a failed SPAWN (never created) is a
      // failed runner start; a launcher that later exits non-zero is not (see the file header).
      const started = spawnOutcome(child, (error) => reportFailure(error));
      child.on('error', (error) => reportFailure(error));
      child.on('exit', (code, signal) => {
        if (code !== 0 || signal) reportFailure(signal ? `signal ${signal}` : `exit ${code}`);
      });
      child.unref();
      progress(`runner scope ${plan.unit} launch requested (log: ${logPath})`);
      return { mode: plan.mode, scope: true, pid: null, launchPid: pidOf(child), unit: plan.unit, logPath, failed: false, reason: null, started };
    }
    const child = spawn(plan.command, plan.argv, options);
    // The async spawn verdict, captured BEFORE the error listener below so nothing is missed.
    const started = spawnOutcome(child, (error) => failureReason(error));
    child.on('error', (error) => {
      // Report, never throw: the job is already queued and the next `land submit` (or `land run`)
      // starts a runner again, so a failed spawn must not turn into a stack trace here.
      progress(`runner failed to start: ${error.message}`);
    });
    child.unref();
    progress(`runner ${pidOf(child)} started (log: ${logPath})`);
    return { mode: plan.mode, scope: false, pid: pidOf(child), launchPid: pidOf(child), unit: null, logPath, failed: false, reason: null, started };
  } finally {
    // The child inherited the fd; the parent's copy is closed here — on every path, including a
    // throw out of a direct-shape spawn (whose legacy behaviour is to propagate).
    fs.closeSync(fd);
  }
}

module.exports = {
  usesTransientScope,
  runnerUnitName,
  runnerLaunchArgv,
  planRunnerLaunch,
  launchRunner,
  resolveRunnerNode,
  parseEnginesMinimum,
  parseNodeVersion,
  compareVersions,
  runCapture,
  readNodeVersion,
  readEnginesNode,
  resolvePinnedNode,
  writeLaunchNote,
  failureReason,
  spawnOutcome,
  DEFAULT_RUNNER_ARGS,
  UNIT_PREFIX,
  MAX_UNIT_SUFFIX,
  LAUNCH_PROBE_TIMEOUT_MS,
  NODE_BELOW_ENGINES,
};

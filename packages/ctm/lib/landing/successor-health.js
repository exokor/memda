'use strict';
// A runner that hands off to a successor which cannot start
// leaves the queue with NO runner at all, and nothing on the box says so.
//
// What happens. A landing-config load can throw `repo_not_trusted` for a repository that is not in
// CTM's `trusted_repo_roots`. When main's landing code moves, the old runner hands off (the drain
// loop's `take.stop` -> `handOff = true; break;` -> finally: `lease.release` then `spawnRunner`), and
// every successor dies at start: a runner log with a single line
// `land: error: repo_not_trusted: repository ... is not trusted ...`, exiting almost immediately after
// spawn. The queue then has no runner, and the only trace is a log nobody reads on purpose.
//
// The two questions this module answers, both about the SUCCESSOR (never about this process):
//   * can it start at all?  `probeSuccessor` runs the exact script the hand-off would launch
//     (`runner-code.js#runnerScriptFor`'s answer), `status --json --read-only`, and reads the ONE
//     verdict `cmdStatus` gives a repository whose policy refuses to load: `config.ok === false`
//     carrying the successor's own error code. A probe of a script that dies before it can print JSON
//     is read from its own `land: error: <code>: <message>` line (`bin/land.js` prints exactly that
//     shape), so such a failure is named `repo_not_trusted` and not "unparseable".
//   * does it actually take the queue?  `watchSuccessor` watches the spawn: healthy as soon as the
//     lease holder is a DIFFERENT token whose record is not dead, unhealthy at once when the successor's
//     own log carries a `land: error:` line, when a known pid has exited, or when the launcher failed.
//
// Bounds, all derived from an existing constant or overridable from a fixture (never a test-shaped
// dead wait): `SUCCESSOR_BOUND_MS = 2 * lease.LAND_HEARTBEAT_MS` (20 s).
//   EVIDENCE. A dead successor exits almost immediately after spawn, so the failure mode needs no wait
//   at all. A healthy runner takes a few seconds from spawn to its FIRST TAKE, and the lease claim
//   comes before that take, so a successor that has not claimed inside two heartbeats has not merely
//   been slow: its heartbeat interval is 10 s, and every observed healthy claim fits inside one.
//
// The switch: `LAND_SUCCESSOR_PROBE` (default ON in source, `!== '0'`, read through lib/env-flags).
// OFF is today's behaviour byte for byte: no probe, no watch, no re-claim — the hand-off runs exactly
// as it did before this file existed.
//
// Everything here is the `land` CLI's own process (never the CTM request path), and the probe child is
// launched through lib/process-launch.js (the repo's one launch seam) rather than node's own
// child_process: no new native-launch ledger row, and the process-launch seam is already the sanctioned
// async launcher. No synchronous filesystem or child-process call is made here.

const path = require('path');
const { boolFlag, intFlag } = require('../env-flags');

// The heartbeat the lease owner advertises.
const SUCCESSOR_BOUND_MS = 2 * require('./lease').LAND_HEARTBEAT_MS;
// The probe is ONE `status --read-only` (a queue read, no gate, no fetch) against a tree that is by
// definition already checked out — 10 s is comfortably above a cold `land status` and leaves ample
// headroom, and it is caller-overridable so a fixture never waits it.
const PROBE_TIMEOUT_MS_DEFAULT = 10000;
// `bin/land.js` prints this for every typed refusal: `land: error: <code>: <message>`.
const ERROR_LINE_RE = /^land: error: ([A-Za-z0-9_]+):\s*(.*)$/;
// A status payload is a bounded JSON document (~65 KB on the live store); 8 MiB is headroom, not
// a target, and it keeps a runaway child from growing this process's heap.
const MAX_BUFFER = 8 * 1024 * 1024;
// How much of a runner log the watch reads: the successor's first line, with room for a launcher's own
// chatter ahead of it in the systemd-scope shape.
const LOG_HEAD_BYTES = 8192;
// The one object a healthy classifyStatus returns, so a caller compares against a stable shape.
const HEALTHY = Object.freeze({ ok: true });
// The gate's per-process memory: `Map<landingRoot, gate>`.
const gates = new Map();

function successorProbeEnabled() {
  return boolFlag('LAND_SUCCESSOR_PROBE', true);
}

function probeTimeoutMs() {
  const value = intFlag('LAND_SUCCESSOR_PROBE_MS', PROBE_TIMEOUT_MS_DEFAULT);
  return Number.isFinite(value) && value > 0 ? value : PROBE_TIMEOUT_MS_DEFAULT;
}

/** THIS checkout's `<ctm>/bin/land.js` — the script a hand-off starts from, before it is re-rooted at main. */
function mainLandScript() {
  return path.resolve(__dirname, '..', '..', 'bin', 'land.js');
}

/**
 * The script a hand-off to `mainDir` would ACTUALLY launch: `runner-code.js#runnerScriptFor` re-roots this
 * module's own `bin/land.js` inside main (`HEAD:<ctm>/bin/land.js`), and honours a certified engine pin in
 * an enrolled repository. Probing this checkout's path instead would answer a different question than the
 * hand-off asks — a runner is launched from main, not from whoever is asking.
 */
function successorScriptFor(mainDir) {
  const { runnerScriptFor } = require('./runner-code');
  return runnerScriptFor(mainDir, mainLandScript());
}

/** The landing-code revision MAIN advertises for `ctx.cwd`'s repository, or null ("cannot tell"). */
function successorCodeRevision(ctx, deps = {}) {
  const runRev = deps.landingCodeRevision || require('./runner-code').landingCodeRevision;
  try {
    return runRev(require('./git').mainWorktreeOf(ctx.cwd));
  } catch (error) {
    /* expected: not a repository, no git, or an unreadable pin — "cannot tell" never suppresses a stop */
    return null;
  }
}

// The re-probe window. `drain-settle.js` owns it (`DEFAULT_STALE_ALERT_S` / `staleAlertSeconds()`), and
// its caller ALWAYS injects its reader — this local reading of the same flag exists so this module keeps
// no load-time (or lazy) edge back to drain-settle: dependency-lint counts that as a cycle, and the one
// direction that matters is drain-settle asking here, never the reverse.
function defaultStaleAlertSeconds() {
  const value = intFlag('LAND_STALE_CODE_ALERT_S', 900);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 900;
}

/** `land: error: <code>: <message>` in a bounded prefix of `text`, or null when there is none. */
function parseErrorLine(text) {
  for (const line of String(text || '').split('\n')) {
    const match = ERROR_LINE_RE.exec(line.trim());
    if (match) return { code: match[1], message: match[2].trim() };
  }
  return null;
}

function excerpt(text, limit = 200) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
}

// The probe's verdict from one finished (or killed) `status --json --read-only` child.
//
// Healthy is the conjunction named here: exit 0 AND parsed JSON AND `config.ok !== false`.
// Everything else is unhealthy and is reported with the SUCCESSOR's own code wherever one exists:
//   * JSON with `config.ok === false` -> `config.error.code` / `config.error.message` (the case
//     and the one `cmdStatus` CATCHES while still exiting 0, which is why exit code alone is not a
//     verdict);
//   * no JSON, but a `land: error: <code>: <message>` line on stderr or stdout -> that code (the
//     successor died at load time, before it could print anything else);
//   * otherwise `probe_unparseable` / `probe_exit` / `probe_timeout` / `probe_spawn_failed`.
function classifyStatus({ status = null, stdout = '', stderr = '', timedOut = false, spawnFailed = false, message = null } = {}) {
  if (spawnFailed) return { ok: false, code: 'probe_spawn_failed', message: message || 'the successor process could not be started' };
  if (timedOut) return { ok: false, code: 'probe_timeout', message: message || 'the successor did not answer in time' };
  let payload = null;
  try {
    payload = JSON.parse(String(stdout || ''));
  } catch (error) {
    /* expected: a successor that died before printing its payload has no JSON to read — the error line
       below is the answer, and a genuinely silent child is `probe_unparseable` */
    payload = null;
  }
  if (payload && typeof payload === 'object') {
    const config = payload.config;
    if (config && config.ok === false) {
      const error = config.error && typeof config.error === 'object' ? config.error : {};
      return {
        ok: false,
        code: typeof error.code === 'string' && error.code ? error.code : 'status_unhealthy',
        message: String(error.message === undefined || error.message === null ? 'the successor refused to load its policy' : error.message),
      };
    }
    if (status !== 0) return { ok: false, code: 'probe_exit', message: `the successor's status exited ${status}` };
    return HEALTHY;
  }
  const line = parseErrorLine(stderr) || parseErrorLine(stdout);
  if (line) return { ok: false, code: line.code, message: line.message };
  return { ok: false, code: 'probe_unparseable', message: `the successor printed no JSON status (${excerpt(stderr || stdout, 160)})` };
}

/**
 * A promise that resolves after `ms`. The ONE timer this module owns (registered in
 * release/ownership-registry.json). `onTimer` hands the handle to the caller, so a race that is won by
 * the other branch cancels it instead of keeping the runner's event loop alive for the rest of the bound
 * (measured: an uncancelled 30 s probe deadline kept a test process — and would keep a runner — awake
 * for exactly that long after the child had already answered).
 */
function delay(ms, onTimer = null) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof onTimer === 'function') onTimer(timer);
  });
}

/**
 * Run the successor's own `status --json --read-only` and classify it. Async by contract: this is the
 * runner's main thread, and a synchronous child would freeze the very loop that is deciding whether to
 * hand off (lib/main-thread-lint).
 *
 * @param {{cwd: string, root: string}} ctx
 * @param {{mainDir?: string, script?: string, timeoutMs?: number, env?: object, run?: Function, sleep?: Function}} [options]
 * @returns {Promise<{ok: boolean, code?: string, message?: string}>}
 */
async function probeSuccessor(ctx, options = {}) {
  const git = require('./git');
  const run = options.run || require('../process-launch').execFile;
  const sleep = options.sleep || delay;
  const dir = options.mainDir || git.mainWorktreeOf(ctx.cwd);
  const script = options.script || successorScriptFor(dir);
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : probeTimeoutMs();
  const env = options.env || (typeof git.childEnv === 'function' ? git.childEnv() : process.env);
  let child = null;
  let settle = null;
  const exited = new Promise((resolve) => { settle = resolve; });
  try {
    child = run(process.execPath, [script, 'status', '--json', '--read-only'], {
      cwd: dir, env, encoding: 'utf8', maxBuffer: MAX_BUFFER,
    }, (error, stdout, stderr) => settle({ error, stdout, stderr }));
  } catch (error) {
    return classifyStatus({ spawnFailed: true, message: excerpt((error && error.message) || error) });
  }
  let timer = null;
  const raced = await Promise.race([
    exited.then((value) => ({ value })),
    sleep(timeoutMs, (handle) => { timer = handle; }).then(() => ({ timedOut: true })),
  ]);
  clearTimeout(timer); // the loser of the race is cancelled, never left holding the event loop
  if (raced.timedOut) {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      /* expected: the probe child exited between the timeout and this kill — nothing is left to signal */
    }
    return classifyStatus({ timedOut: true, message: `the successor did not answer \`land status\` within ${timeoutMs} ms` });
  }
  const { error, stdout, stderr } = raced.value;
  // A launch that never started is a string errno (ENOENT/EACCES) with no exit code and no signal.
  if (error && typeof error.code === 'string' && !error.signal && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return classifyStatus({ spawnFailed: true, message: excerpt(error.message) });
  }
  const status = typeof error?.code === 'number' ? error.code : (error ? 1 : 0);
  return classifyStatus({ status, stdout: String(stdout || ''), stderr: String(stderr || '') });
}

/**
 * The successor's own `land: error:` line, read ASYNCHRONOUSLY from the runner log it was launched into,
 * and BOUNDED to its first 8 KiB: the line a successor that cannot start writes is its first line, and a
 * runner log grows for as long as the runner lives — the watch polls this, so it never loads the file.
 */
async function successorErrorLine(logPath) {
  if (!logPath) return null;
  const fs = require('fs');
  let handle = null;
  try {
    handle = await fs.promises.open(logPath, 'r');
    const buffer = Buffer.alloc(LOG_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return parseErrorLine(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch (error) {
    /* expected: the successor has not written its log yet (or the path is not readable) — no verdict here */
    return null;
  } finally {
    if (handle) await handle.close().catch(() => { /* expected: a descriptor we already stopped needing */ });
  }
}

/**
 * Watch a just-spawned successor until it is healthy or provably not, bounded by `boundMs`.
 *
 * Healthy: the lease holder is a DIFFERENT token whose record is not dead (the claim is the successor's
 * own proof it got as far as serving).
 * Unhealthy, at once: the launcher reported a failed lifecycle, the successor's log carries a
 * `land: error:` line, or a known pid has exited.
 * Unhealthy, at the bound: no foreign claim at all (never a real wait in a test — the clock is injected).
 *
 * @returns {Promise<{ok: true, token: string}|{ok: false, code: string, message: string}>}
 */
async function watchSuccessor(ctx, launch, options = {}) {
  const lease = require('./lease');
  const now = options.now || Date.now;
  const sleep = options.sleep || delay;
  const readLease = options.readLease || lease.read;
  const isDead = options.isDead || lease.isDead;
  const isAlive = options.isAlive || ((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return !(error && error.code === 'ESRCH'); // EPERM = alive, but not ours
    }
  });
  const ourToken = options.ourToken === undefined ? null : options.ourToken;
  const boundMs = Number.isFinite(options.boundMs) && options.boundMs > 0 ? options.boundMs : SUCCESSOR_BOUND_MS;
  // Four polls inside the bound, floored at 1 ms so an injected bound of a few ms still terminates.
  const pollMs = Math.max(1, Math.min(1000, Math.floor(boundMs / 4)));
  const deadline = now() + boundMs;
  for (;;) {
    if (launch && launch.failed) return { ok: false, code: 'successor_launch_failed', message: `the successor launcher failed (${launch.reason || 'unknown'})` };
    const logged = await successorErrorLine(launch && launch.logPath);
    if (logged) return { ok: false, code: logged.code, message: `successor log: ${logged.message}` };
    const pid = launch ? launch.pid : null;
    if (typeof pid === 'number' && !isAlive(pid)) return { ok: false, code: 'successor_exited', message: `the successor (pid ${pid}) exited before it took the queue` };
    const holder = readLease(ctx.root);
    if (holder && holder.token !== ourToken && !isDead(holder)) return { ok: true, token: holder.token };
    if (now() >= deadline) {
      return {
        ok: false,
        code: 'successor_no_claim',
        message: `no successor claimed the lease within ${boundMs} ms${holder ? ` (holder ${holder.pid})` : ''}`,
      };
    }
    await sleep(pollMs);
  }
}

// A successor that refuses with `not_integrator` is NOT unhealthy: main now names a different box as
// the integrator (the single-integrator flip), so the new code
// correctly declines to run this box's queue. The right answer is to retire — no code red, no re-claim
// (re-claiming would keep a non-integrator box landing to main on the old code, which is exactly what
// the flip forbids). Every other refusal is still a code red.
const RETIRE_CODES = new Set(['not_integrator']);
function isRetirement(result) {
  return Boolean(result && !result.ok && RETIRE_CODES.has(result.code));
}

// ONE code red for one unhealthy successor, always the same `code` (`successor_unhealthy`) so the
// decision is greppable, with the successor's own error code and text in the message — e.g.
// `repo_not_trusted` — and a reader of the fix request has to be able to see that without the log.
// `fix-request.js#writeFixRequest` is content-derived, so a repeated probe of an unchanged failure
// rewrites nothing and returns the same request (`created: false`).
function raiseSuccessorCodeRed(ctx, result, where) {
  const code = typeof result.code === 'string' && result.code ? result.code : 'unknown';
  const message = `successor_unhealthy (${where}): ${code}: ${excerpt(result.message, 300)}`;
  const written = require('./train-never-block').raiseInfraCodeRed(ctx.root, { code: 'successor_unhealthy', message });
  return { ...written, code, message };
}

/**
 * The per-PROCESS successor gate for one landing root: the memory that keeps a rejected successor from
 * being re-probed on every loop iteration, and the one place the code red and the progress line are
 * written. State lives here (not in the drain observer) because the runner that keeps serving after a
 * rejection re-enters `drain()`, and a fresh observer must not forget that main's revision was already
 * probed and refused.
 *
 * `rejected(currentRev)` — the pre-hand-off question. False when the probe is switched off, when the
 *   revision has not moved since the last probe, or when the remembered rejection is younger than
 *   `staleAlertSeconds()`. Otherwise it probes: healthy forgets the rejection (and the hand-off
 *   proceeds exactly as before); unhealthy remembers the revision, raises ONE code red and prints ONE
 *   progress line, and the caller must NOT hand off.
 * `rejectionHolds(currentRev, atMs)` — the SYNCHRONOUS read `drain-settle.js#observe` needs, because the
 *   stop decision is not async: true exactly while a rejection is remembered for THIS revision and the
 *   re-probe window has not passed. That is what keeps the runner that a rejection sent back into
 *   `drain()` serving instead of stopping again on the same observation — and what lets the stop come
 *   back (one probe, one re-entry) once the window expires.
 * `watch(launch, ourToken, reclaim)` — the post-spawn question. Healthy is null (nothing to do);
 *   unhealthy raises the same code red, records the rejection for main's current revision (so the pass it
 *   re-enters serves rather than breaking on its first observation), and returns what `reclaim()`
 *   returned — the lease record the caller keeps serving with, or null when it lost the re-claim race
 *   (then the successor of some other `land submit` owns the queue and this process must stop).
 */
function createSuccessorGate(ctx, deps = {}) {
  const now = deps.now || Date.now;
  const progress = deps.progress || (() => {});
  const sleep = deps.sleep || delay;
  const probe = deps.probe || ((currentRev) => probeSuccessor(ctx, { sleep }));
  const staleAlertSeconds = deps.staleAlertSeconds || defaultStaleAlertSeconds;
  const mainRev = deps.successorCodeRevision || ((context) => successorCodeRevision(context));
  let rejectedRev = null;
  let probedAt = null;

  // The stop is a SYNCHRONOUS decision, so the rejection memory has to be readable
  // synchronously too. `probedAt` is always stamped with the rejection (see `rejected`/`watch`), so a
  // remembered revision with no clock reading can only mean "never probed" — no hold.
  function rejectionHolds(currentRev, atMs) {
    if (!successorProbeEnabled()) return false;
    if (rejectedRev === null || probedAt === null) return false;
    const known = typeof currentRev === 'string' && currentRev !== '';
    if (!known || rejectedRev !== currentRev) return false;
    const at = atMs === undefined || atMs === null ? now() : atMs;
    return at - probedAt < staleAlertSeconds() * 1000;
  }

  async function rejected(currentRev = null) {
    if (!successorProbeEnabled()) return false;
    const known = typeof currentRev === 'string' && currentRev !== '';
    // The remembered rejection is only re-probed when main's code moved (a code change may be the fix)
    // or when the alert window has passed (a fix can be a TRUST WRITE, not a code change, so the
    // revision alone would never have retried it).
    if (known && rejectedRev === currentRev && probedAt !== null && now() - probedAt < staleAlertSeconds() * 1000) return true;
    probedAt = now();
    const result = await probe(currentRev);
    if (result.ok || isRetirement(result)) {
      if (!result.ok) progress(`successor on main is not this box's to run (${result.code}); retiring this runner`);
      rejectedRev = null;
      return false;
    }
    const first = rejectedRev !== currentRev;
    rejectedRev = known ? currentRev : null;
    // ONE code red per rejected revision (the ledger is content-derived anyway, so even a repeated write
    // would return the same request), and one progress line per refusal — including a re-probe after the
    // window, which is the only evidence a reader has that this runner is still waiting for a fix.
    const raised = first ? raiseSuccessorCodeRed(ctx, result, `handoff to ${currentRev || 'main'}`) : null;
    progress(`successor on main cannot serve (${result.code}: ${excerpt(result.message, 120)}); staying on the current code${raised ? `, fix request ${raised.id}` : ''}`);
    return true;
  }

  async function watch(launch, ourToken, reclaim) {
    if (!successorProbeEnabled()) return null;
    const result = await watchSuccessor(ctx, launch, { ourToken, sleep, now, readLease: deps.readLease, isDead: deps.isDead, isAlive: deps.isAlive });
    if (result.ok) return null;
    if (isRetirement(result)) {
      progress(`successor ${result.code}: ${excerpt(result.message, 120)}; this box no longer runs the queue, retiring without re-claim`);
      return null;
    }
    // A successor that died AFTER the spawn is a rejection for main's CURRENT revision, so
    // the pass this process re-enters serves on it (and the stop comes back only when main's code moves
    // or the window expires).
    rejectedRev = mainRev(ctx);
    probedAt = now();
    const raised = raiseSuccessorCodeRed(ctx, result, 'spawn');
    progress(`successor ${result.code}: ${excerpt(result.message, 120)}; re-claiming the lease and serving the queue on the current code, fix request ${raised.id}`);
    return typeof reclaim === 'function' ? reclaim() : null;
  }

  return {
    rejected,
    rejectionHolds,
    watch,
    probeSuccessor: (options) => probeSuccessor(ctx, options),
    state: () => ({ rejectedRev, probedAt }),
  };
}

/** The memoized gate for a landing root — one per process, so a re-entered `drain()` keeps the memory. */
function successorGate(ctx, deps = {}) {
  const key = ctx && ctx.root ? String(ctx.root) : 'unknown-root';
  let gate = gates.get(key);
  if (!gate) {
    gate = createSuccessorGate(ctx, deps);
    gates.set(key, gate);
  }
  return gate;
}

/** Test seam: forget every gate this process has created (never called by production code). */
function resetSuccessorGates() {
  gates.clear();
}

module.exports = {
  SUCCESSOR_BOUND_MS,
  PROBE_TIMEOUT_MS_DEFAULT,
  ERROR_LINE_RE,
  defaultStaleAlertSeconds,
  successorProbeEnabled,
  probeTimeoutMs,
  mainLandScript,
  successorScriptFor,
  successorCodeRevision,
  parseErrorLine,
  classifyStatus,
  probeSuccessor,
  watchSuccessor,
  successorErrorLine,
  createSuccessorGate,
  successorGate,
  resetSuccessorGates,
  isRetirement,
  delay,
};

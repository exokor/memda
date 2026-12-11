'use strict';
// The integrator's post-publish NUDGE.
//
// A mirror's `main` is moved only by the pull-only follower, and its 15-minute tick is the
// FALLBACK. The integrator closes the window: after a publish succeeds it tells every mirror to run
// `land sync --pull-only` right away. The mirror list is LOCAL git config `landing.mirrors`
// (multi-valued, one `<sshDest>:<repoPath>` per entry — a box-local fact, never committed), and the
// transport is `ssh -o BatchMode=yes`, so a box with no key just fails this one row.
//
// Best effort by construction: a nudge runs AFTER the publish is already recorded, so a missing ssh,
// an unreachable box, a slow command or a mirror that refuses is one metric row
// (`{contract: 2, event: 'nudge', mirror, ok}`) and NEVER a failed publish. `start()` is
// fire-and-forget; `nudgeMirrors()` is the awaitable half — the tests drive that one with an
// injected transport callback.
//
// The ssh child goes through lib/landing/train.js#runShell: an EXISTING bounded async spawn site,
// never a new synchronous spawn in lib/** (an implementation rule).

const { runGitRaw } = require('./git');
const queue = require('./queue');
const train = require('./train');
const integrator = require('./integrator');
const { landScriptPath } = require('../fleet-origin-follower');

// The nudge is bounded — an ssh that has not finished in 120 s is killed (the child, not the
// caller), and the publish that scheduled it was already recorded.
const NUDGE_TIMEOUT_MS = 120000;
// The local (never committed) list of mirror boxes: `git config --get-all landing.mirrors`.
const MIRRORS_KEY = 'landing.mirrors';
// An EVENT row's contract: the same literal every other `event:` row in this queue carries.
const EVENT_CONTRACT = 2;

// Source default ON: `LAND_NUDGE=0` restores "the 15-min tick is the only trigger".
function nudgeEnabled() {
  return process.env.LAND_NUDGE !== '0';
}

/** Every configured mirror entry, in git-config order. An unset key is "no mirrors", never an error. */
function mirrorEntries(cwd) {
  const res = runGitRaw(cwd, ['config', '--get-all', MIRRORS_KEY]);
  if (res.status !== 0) return [];
  return res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * `<sshDest>:<repoPath>` — split on the FIRST colon, so a scp-style destination
 * (`user@host`) and a repo path that itself contains a colon both survive. A malformed entry (no
 * colon, or either half empty) is `null` and is skipped by the caller: a typo in local config must
 * not turn into a nudge at the filesystem root.
 */
function parseMirror(entry) {
  const text = String(entry === undefined || entry === null ? '' : entry).trim();
  const at = text.indexOf(':');
  if (at <= 0) return null;
  const sshDest = text.slice(0, at).trim();
  const repoPath = text.slice(at + 1).trim();
  if (!sshDest || !repoPath) return null;
  return { entry: text, sshDest, repoPath };
}

// A single-quoted POSIX word: the command goes through `/bin/sh -c` (train.runShell) inside ssh.
function shellWord(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** The ssh command for one mirror: `land sync --pull-only` — the mirror never merges, never pushes. */
function nudgeCommand(mirror) {
  const remote = [
    `cd ${shellWord(mirror.repoPath)}`,
    `&& ${shellWord('node')} ${shellWord(landScriptPath(mirror.repoPath))} sync --pull-only --json`,
  ].join(' ');
  return `ssh -o BatchMode=yes ${shellWord(mirror.sshDest)} ${shellWord(remote)}`;
}

// The production transport. Resolves (never rejects) with `{ ok, code, error }` so an unrunnable
// ssh is reported like any other failed nudge.
async function defaultExec({ command, timeoutMs = NUDGE_TIMEOUT_MS } = {}) {
  const ran = await train.runShell(command, { timeoutMs });
  const code = Number.isInteger(ran.status) ? ran.status : null;
  const error = ran.error ? String((ran.error && ran.error.message) || ran.error) : (ran.timedOut ? 'timeout' : null);
  return { ok: code === 0, code, error };
}

// The role read is wrapped: a `git` that cannot be spawned at all must not turn a recorded publish
// into a crash. "Cannot tell" keeps today's behaviour — not a mirror.
function roleOf(config, cwd) {
  try {
    return integrator.role(config, cwd);
  } catch (error) {
    return { role: 'integrator', integrator: integrator.integratorOf(config), boxId: null, configured: false, error: String((error && error.message) || error) };
  }
}

/**
 * Run the nudge on every configured mirror, one row each. Returns
 * `{ skipped, results: [{ mirror, ok, code }] }`; `skipped` names why nothing ran
 * (`'disabled' | 'not_integrator' | 'no_mirrors' | null`).
 *
 * Injected surfaces (production defaults in parentheses):
 *   run         (`defaultExec`) — `({ command, timeoutMs, mirror }) -> Promise<{ ok, code, error }>`.
 *               Deliberately NOT called `exec`: `bin/main-thread-lint.js` reserves that bare token for
 *               a real process launch, and this one is a plain injected callback.
 *   timeoutMs   (`NUDGE_TIMEOUT_MS`)
 *   log         (`() => {}`) — one line per mirror
 *   now         (`Date.now`) — the metric row's clock
 */
async function nudgeMirrors({ cwd, root, config, run = defaultExec, timeoutMs = NUDGE_TIMEOUT_MS, log = () => {}, now = Date.now } = {}) {
  if (!nudgeEnabled()) return { skipped: 'disabled', results: [] };
  const role = roleOf(config, cwd);
  // Only the integrator nudges: a mirror has no mirrors to tell, and a repository with no
  // `landing.integrator` behaves exactly as it did before this nudge existed.
  if (role.role !== 'integrator' || !role.configured) return { skipped: 'not_integrator', results: [] };
  const mirrors = mirrorEntries(cwd).map(parseMirror).filter(Boolean);
  if (!mirrors.length) return { skipped: 'no_mirrors', results: [] };
  const results = [];
  for (const mirror of mirrors) {
    const command = nudgeCommand(mirror);
    let outcome;
    try {
      outcome = await run({ command, timeoutMs, mirror }); // eslint-disable-line no-await-in-loop
    } catch (error) {
      // REPORT: a transport that throws is one failed nudge, named on its own row — never a throw
      // out of a publish that has already happened.
      outcome = { ok: false, code: null, error: String((error && error.message) || error) };
    }
    const ok = Boolean(outcome && outcome.ok === true);
    const code = outcome && Number.isInteger(outcome.code) ? outcome.code : null;
    if (root) {
      try {
        queue.appendMetric(root, { contract: EVENT_CONTRACT, event: 'nudge', mirror: mirror.entry, ok, code, at: new Date(Number(now()) || 0).toISOString() });
      } catch (error) {
        /* expected: an unwritable metrics directory is not a publish failure — the nudge already ran */
        log(`nudge: metric not recorded (${(error && error.message) || error})`);
      }
    }
    log(`nudge: ${mirror.entry} ${ok ? 'ok' : `failed${code === null ? '' : ` (exit ${code})`}`}`);
    results.push({ mirror: mirror.entry, ok, code });
  }
  return { skipped: null, results };
}

/**
 * Fire-and-forget entry point for the publish paths: returns at once and never rejects, so a
 * publish that has already been recorded cannot be turned into a failure by a nudge.
 */
function start(deps = {}) {
  const promise = nudgeMirrors(deps).catch((error) => {
    // REPORT: one line; the caller is a publish that has already succeeded.
    if (typeof deps.log === 'function') deps.log(`nudge: skipped (${(error && error.message) || error})`);
    return { skipped: 'error', results: [] };
  });
  return promise;
}

module.exports = {
  NUDGE_TIMEOUT_MS,
  MIRRORS_KEY,
  EVENT_CONTRACT,
  nudgeEnabled,
  mirrorEntries,
  parseMirror,
  shellWord,
  nudgeCommand,
  defaultExec,
  nudgeMirrors,
  start,
};

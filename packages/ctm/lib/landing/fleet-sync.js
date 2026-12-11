'use strict';
// The multi-repo mode of `land sync` — `land sync --fleet [--json]` — which syncs every repo.
//
// WHY A LOOP AND NOT A SECOND SYNC: each machine's cut leaves TWO repositories to converge (the
// public core repo and a companion one), in ORDER, and the single-repo machine in lib/landing/sync.js
// already knows every rule (fetch, pull, train+gate, push, restart, and each repo's own
// `.ctm.json#landing.publish` policy). This module therefore owns EXACTLY one thing the single-repo
// machine cannot express — the ordered walk — and calls the same `cmdSync` core (sync-cli.js#syncRepo)
// once per repo. There is no second sync implementation here.
//
// THE REPO LIST is machine-local state, never repository policy: `<dataDir>/fleet-sync.json`
// (`lib/data-dir.js#getDataDir`), an ORDERED array:
//
//   { "repos": [ { "path": "~/repos/core-repo" },
//                { "path": "~/repos/companion-repo", "push": false } ] }
//
//   * `~` is expanded; a relative path is REFUSED (a machine-local list that resolves against the
//     caller's cwd would name a different repo per invocation);
//   * `push: false` is the existing pull-only mode of this repo (`land sync --pull-only`); anything
//     else (including no key) leaves the repo's own `.ctm.json#landing.publish` policy in charge,
//     exactly as plain `land sync` does — no publish block means the repo's verdict is
//     `sync_not_configured`, which is REPORTED and is NOT a failure of the run;
//   * a path this machine does not have (or that holds no repository) is REPORTED as `absent` and is
//     NOT a failure either — the list is machine-local, and a machine legitimately lacks the other
//     checkout until its cut-over. A relative path, a checkout on the wrong branch and an unreadable
//     policy are still failures, and they stop the walk (`preflightRepo`).
//
// ONE RESTART, OWNED HERE: every per-repo sync runs with the restart suppressed
// (`--no-restart`, the `lib/landing/sync.js` seam), and this run schedules ONE idle restart AFTER the
// whole walk — but only when a repo's LOCAL tip moved. Two reasons it cannot be per-repo:
//   * `lib/fleet-update.js#scheduleLocalApply` can only restart CTM at a sha of ITS OWN repository
//     (`foreign_repo`), so a move of the companion checkout cannot be scheduled through it at all;
//   * even for the core repo, letting the leading sync restart while the companion one is still running
//     would land the companion change AFTER the boot and leave it stale until the next run.
// The restart is DETACHED (`tools/fleet-apply.js --idle-restart`, launched by
// `lib/fleet-update.js#scheduleFleetIdleRestart` through the same two launch shapes the apply path
// uses) because the CTM restart reaps this process's whole cgroup: the run reports
// `restart: {status:'scheduled', …}` and exits, and the helper writes its verdict to
// `<dataDir>/fleet-sync/last-restart.json`. The launcher is reached through a lib-internal require,
// never a lib -> bin one: the published payload ships every `packages/ctm/lib/**` module and no
// `bin/` script, and its runtime-closure guard refuses a static require out of the payload. The
// cheap refusals — no CTM environment, a `dev-*` instance — are checked SYNCHRONOUSLY here, before
// anything is spawned, so a test or a scratch repo never launches a helper; the launcher re-applies
// them (plus `foreign_repo` / `no_helper` / `no_core_build`) before it starts a process. A walk that
// stopped at a failing repo still restarts for the repos that moved before the failure.
//
// ABSENT FILE = today's command: the list is just the repo of the cwd, so `land sync --fleet` is a
// strict superset of `land sync`.
//
// ORDER AND STOPPING: the repos are walked in list order and the walk STOPS at the first repo whose
// verdict is a failure (conflict, gate_failed, publish_failed, publish_contended, a preflight refusal,
// or any thrown error) — a later repo builds on the earlier ones, so running it after a failed one
// would sync a tree the earlier one was supposed to move. The remaining repos are reported `skipped`
// and the exit code is the first failing repo's own exit code (`sync.exitCodeForVerdict`), else 0.

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const { landingError, currentBranch, isGitRepo } = require('./git');
const { loadLandingConfig } = require('./config');
const { getDataDir } = require('../data-dir');
const { restartRefusalReason } = require('../restart-guard');
const {
  SHARED_FILE,
  LOCAL_FILE,
  WorkspaceManifestError,
  parseManifestEntries,
  parseManifestText,
  validateWorkspace,
  canonicalPath,
} = require('@memda/shared/workspace-manifest');

const CONTRACT = 1;
/** The machine-local ordered repo list, under CTM's data dir. */
const CONFIG_FILE = SHARED_FILE;
/** Verdicts that are a per-repo report, never a failure of the run ("reported, NOT a failure"). */
const NON_FATAL_VERDICTS = Object.freeze(new Set(['sync_not_configured']));
/** The verdict of a list entry this machine does not have — a report, never a failure. */
const ABSENT_VERDICT = 'absent';
/** Why an entry is absent rather than failed: the directory (or the repository in it) is just not here. */
const ABSENT_REASONS = Object.freeze(new Set(['path_missing', 'not_a_git_repo']));
/** The verdict of a repo the walk never reached (an earlier repo failed). */
const SKIPPED_REASON = 'stopped_after_failure';
/** The per-repo sync flag that suppresses that repo's own restart (see the header). */
const NO_RESTART_FLAG = 'no-restart';
/** Verdicts whose LOCAL tip moved — the only ones a restart can be for (a `pushed` moves ORIGIN). */
const LOCAL_MOVE_VERDICTS = Object.freeze(new Set(['pulled', 'published']));

function fleetConfigPath(dataDir) {
  return path.join(dataDir, CONFIG_FILE);
}

/** `~`/`~/…` -> the home directory; every other path is returned unchanged (`path.isAbsolute` then decides). */
function expandHome(value, home = os.homedir()) {
  if (value === '~') return home;
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return value;
}

// ASYNC fs throughout (H: this module loads on CTM's main thread, so a synchronous stat/read here is
// a main-thread-lint finding). `null`/`false` is the "not there" answer the caller reports as a named
// refusal; any other fault is re-thrown and becomes that repo's failure row.
async function isDirectory(target) {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

/** A `WorkspaceManifestError` -> the walk's own `landingError`, so callers keep their error codes. */
function asLandingError(error) {
  if (error instanceof WorkspaceManifestError) {
    return landingError(error.code, error.message, { file: error.file, index: error.index });
  }
  return error;
}

/**
 * Parse one manifest file's text into normalized entries (kept for callers/tests that read a single
 * file): the shared `@memda/shared/workspace-manifest` schema, wrapped in this module's error codes.
 */
function parseFleetConfig(raw, file, { home = os.homedir() } = {}) {
  try {
    return parseManifestText(raw, { file, home, source: 'shared' });
  } catch (error) {
    throw asLandingError(error);
  }
}

/** Async read of one manifest file: `null` = not there; any other fault is a named refusal. */
async function readManifestText(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (error) {
    // HANDLE: ENOENT/ENOTDIR is the ordinary "this machine has no list" answer (a superset of
    // `land sync`); any other read fault is reported, never silently treated as absent.
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw landingError('fleet_config_unreadable', `cannot read ${file}: ${error.message}`, { file });
  }
}

/**
 * The ordered repo list for this machine, or `null` when neither `<dataDir>/fleet-sync.json` nor its
 * `.local.json` addendum is present (the caller then walks the single repo of its cwd, i.e. exactly
 * today's `land sync`).
 *
 * The SHARED file is the pool's ordered list; the LOCAL addendum is APPENDED. A path listed in both
 * is refused `fleet_config_invalid` (a machine that lists a repo twice does not say which entry
 * wins). Within ONE file a repeated path keeps its historical per-row behaviour. A malformed ENTRY
 * is carried as `{ error }` so the walk can report it as that repo's own failure row.
 *
 * @param {{dataDir?: string, home?: string}} [options]
 * @returns {Promise<Array<object>|null>}
 * @throws a typed `fleet_config_unreadable` / `fleet_config_invalid` landingError
 */
async function readFleetRepos({ dataDir = getDataDir(), home = os.homedir() } = {}) {
  const sharedFile = fleetConfigPath(dataDir);
  const localFile = path.join(dataDir, LOCAL_FILE);
  const sharedRaw = await readManifestText(sharedFile);
  const localRaw = await readManifestText(localFile);
  if (sharedRaw === null && localRaw === null) return null;

  let sharedEntries = [];
  let localEntries = [];
  try {
    if (sharedRaw !== null) sharedEntries = parseManifestEntries(sharedRaw, { file: sharedFile, home, source: 'shared' });
    if (localRaw !== null) localEntries = parseManifestEntries(localRaw, { file: localFile, home, source: 'local' });
  } catch (error) {
    throw asLandingError(error);
  }
  const sharedPaths = new Set(sharedEntries.filter((entry) => !entry.error).map((entry) => canonicalPath(entry.resolvedPath)));
  for (const entry of localEntries) {
    if (entry.error) continue;
    if (sharedPaths.has(canonicalPath(entry.resolvedPath))) {
      throw landingError('fleet_config_invalid', `${localFile}: repo path ${entry.path} is already listed in ${CONFIG_FILE}`, { file: localFile });
    }
  }
  const entries = [...sharedEntries, ...localEntries];
  try {
    validateWorkspace(entries.filter((entry) => !entry.error), { uniquePaths: false, uniqueIds: false });
  } catch (error) {
    throw asLandingError(error);
  }
  return entries;
}

/**
 * Is this config entry a repository the single-repo sync may run in? Every refusal is a NAMED reason
 * the report carries (`relative_path`, `path_missing`, `not_a_git_repo`, `branch_mismatch`,
 * `config_invalid`), never an exception out of the walk.
 *
 * The branch check is asked of the repo's OWN landing config (`landing.target`, autodetected when the
 * file has no `landing` object), because that is the branch `land sync` would move.
 *
 * @returns {Promise<{ok: true, path: string}|{ok: false, path: string, reason: string, detail: string}>}
 */
async function preflightRepo(entry, { home = os.homedir() } = {}) {
  const expanded = expandHome(entry.path, home);
  if (!path.isAbsolute(expanded)) {
    return { ok: false, path: entry.path, reason: 'relative_path', detail: `${entry.path} is not an absolute path` };
  }
  const repo = path.resolve(expanded);
  if (!(await isDirectory(repo))) return { ok: false, path: repo, reason: 'path_missing', detail: `${repo} is not a directory` };
  if (!isGitRepo(repo)) return { ok: false, path: repo, reason: 'not_a_git_repo', detail: `${repo} is not a git repository` };
  let target;
  try {
    target = loadLandingConfig(repo).target;
  } catch (error) {
    return { ok: false, path: repo, reason: (error && error.code) || 'config_invalid', detail: error.message };
  }
  const branch = currentBranch(repo);
  if (branch !== target) {
    return {
      ok: false,
      path: repo,
      reason: 'branch_mismatch',
      detail: `${repo} is on ${branch === null ? 'a detached HEAD' : `"${branch}"`}, not its target branch "${target}"`,
    };
  }
  return { ok: true, path: repo };
}

/** One row of the report, folded into the run's exit code (the first failure wins). */
function failureRow(pathname, reason, detail) {
  return { path: pathname, verdict: 'failed', reason, detail: detail || null };
}

/** Did this repo's LOCAL tip move — the one thing a restart can be for? */
function rowMovedLocally(row) {
  if (!row) return false;
  if (LOCAL_MOVE_VERDICTS.has(row.verdict)) return true;
  return Boolean(row.from && row.tip && row.from !== row.tip);
}

/**
 * The ONE idle restart this run schedules, after the whole walk.
 *
 * `noRestart` (`--no-restart`) suppresses it entirely; nothing moved reports `skipped`; the two cheap
 * box guards (`lib/fleet-idle-restart.js#restartRefusalReason`: `no_env`, `dev_instance`) are answered
 * SYNCHRONOUSLY, before anything is spawned, so a test — or a shell with no CTM environment — never
 * launches a helper. Only when they pass is the detached helper started, and this function returns
 * `{status:'scheduled', …}` at once: the helper owns the idle wait, the non-force restart and the
 * `/readyz` confirmation, and writes its verdict under CTM's data dir.
 *
 * @param {{moved: boolean, repos?: string[], noRestart?: boolean, env?: object, dataDir?: string,
 *          launcher?: ((args: {env: object, dataDir: string, repos: string[]}) => Promise<object>|object)|null}} options
 *   `repos` is the walk's repository list: the launcher refuses (`foreign_repo`) unless one of them is
 *   the repository this CTM ships from, so a test's scratch world never launches anything.
 * @returns {Promise<{status: string, reason?: string|null, unit?: string|null, pid?: number|null,
 *          verdictFile?: string, detail?: string}>}
 */
async function scheduleFleetRestart({
  moved,
  repos = [],
  noRestart = false,
  env = process.env,
  dataDir = getDataDir(),
  launcher = null,
} = {}) {
  if (noRestart) return { status: 'suppressed', reason: null };
  if (!moved) return { status: 'skipped', reason: 'no_move' };
  const refusal = restartRefusalReason(env);
  if (refusal) return { status: 'refused', reason: refusal };
  const launch = launcher === null || launcher === undefined ? defaultRestartLauncher : launcher;
  try {
    const launched = await launch({ env, dataDir, repos });
    // The launcher answers with the restart report itself — `lib/fleet-update.js#scheduleFleetIdleRestart`
    // returns `{status:'refused', reason}` for a guard it answered without a process, and
    // `{status:'scheduled', unit, pid, verdictFile}` once the helper is on its way. Either way the
    // report is the launcher's, and this run never turns it into a failure.
    if (launched && launched.status) return launched;
    return { status: 'scheduled', reason: null };
  } catch (error) {
    // REPORT: a launcher that cannot start is a refused restart, never a failed sync — the walk
    // already did the work that matters and its report is the contract.
    return { status: 'refused', reason: 'spawn_failed', detail: String((error && error.message) || error) };
  }
}

/**
 * The real launcher: `lib/fleet-update.js#scheduleFleetIdleRestart` — the module that already owns the
 * detached `tools/fleet-apply.js` launch (`_spawnFleetApplyDetached`'s transient `systemd-run --user`
 * unit, else a detached child). Two reasons it is NOT a lib -> bin require here: the published payload
 * ships no `bin/` script, so the payload's runtime-closure guard refuses exactly that static relative
 * require, and a new process-launch site under `packages/ctm/lib/**` would push
 * `bin/main-thread-lint.js`'s native-launch ratchet past its checked-in ceiling. The require is
 * lib-internal, so it resolves in the payload unchanged.
 */
function defaultRestartLauncher({ env, dataDir, repos }) {
  // eslint-disable-next-line global-require -- loaded only when a fleet run really schedules a restart
  const fleetUpdate = require('../fleet-update');
  return fleetUpdate.scheduleFleetIdleRestart({ repoPaths: repos, env, dataDir });
}

/** The one-line-per-repo text form. */
function reportLine(row) {
  if (row.verdict === 'skipped') return `${row.path}: skipped (${row.reason || SKIPPED_REASON})`;
  if (row.verdict === 'failed' && !row.remote) return `${row.path}: failed (${row.reason}): ${row.detail || 'no detail'}`;
  const where = row.remote && row.branch ? ` (${row.remote}/${row.branch})` : '';
  const attempts = row.attempts > 1 ? ` after ${row.attempts} attempts` : '';
  return `${row.path}: sync: ${row.verdict}${where}${attempts}`;
}

/** The run's restart line — `restart: scheduled`, `restart: skipped (no_move)`, … */
function restartLine(restart) {
  const reason = restart && restart.reason ? ` (${restart.reason})` : '';
  return `restart: ${restart.status}${reason}`;
}

function overallVerdict(rows, stopped) {
  if (stopped) return 'failed';
  return rows.every((row) => row.verdict === 'in_sync') ? 'in_sync' : 'synced';
}

/**
 * Walk the machine's ordered repo list, running the EXISTING single-repo sync once per repo.
 *
 * @param {{cwd: string, dataDir?: string, opts: object,
 *          syncRepo: (repo: string, opts: object) => Promise<{code: number, payload: object}>,
 *          withPullOnly: (opts: object, pullOnly: boolean) => object,
 *          home?: string, env?: object, restartLauncher?: Function|null}} options
 *   `syncRepo`/`withPullOnly` default to sync-cli.js's own exports (injected so a test can drive the
 *   walk without spawning gates or runners); `restartLauncher` is the idle-restart launcher injected
 *   the same way, so no unit test ever spawns a process.
 * @returns {Promise<{code: number, payload: {contract: number, verdict: string, repos: object[],
 *   restart: object}, lines: string[]}>}
 */
async function runFleetSync({
  cwd,
  dataDir = getDataDir(),
  opts,
  syncRepo = null,
  withPullOnly = null,
  home = os.homedir(),
  env = process.env,
  restartLauncher = null,
  run = null,
} = {}) {
  // Required lazily: sync-cli.js is configured by bin/land.js at load, and a test that drives the
  // walk directly must not have to load the whole CLI module graph to inject its own two functions.
  // The single-repo sync is the CALLER's (sync-cli.cmdFleetSync passes sync-cli's own `syncRepo` and
  // `withPullOnly`): this module must not require sync-cli.js, or the two would form a module cycle
  // (tools/dependency-lint.js forbids it). Both are mandatory — a missing one is a caller bug, not a
  // silent no-op.
  if (typeof syncRepo !== 'function' || typeof withPullOnly !== 'function') {
    throw new TypeError('runFleetSync requires syncRepo(repo, opts) and withPullOnly(opts, pullOnly)');
  }
  const runOne = syncRepo;
  const pullOnlyOpts = withPullOnly;

  const dryRun = Boolean(opts && opts.flags && opts.flags.has('dry-run'));
  const bootstrap = Boolean(opts && opts.flags && opts.flags.has('bootstrap'));
  const manifestFile = opts && opts.values ? opts.values.manifest : undefined;
  // `--manifest <file>`: a fresh machine gets the pool manifest (which lives in a private repo the
  // core never names) by copying it into the data dir FIRST. A dry run writes NOTHING — it reads the
  // named file straight into the plan, so the operator sees what the bootstrap WOULD do.
  let entries;
  if (manifestFile && dryRun) {
    entries = await readNamedManifest(manifestFile, home);
  } else {
    if (manifestFile) await installManifest(dataDir, manifestFile, home);
    const configured = await readFleetRepos({ dataDir, home });
    entries = configured === null ? [{ path: cwd, push: true, implicit: true }] : configured;
  }

  // `--bootstrap` (and a bare `--dry-run`) walk with the bootstrap steps; the plain walk is
  // unchanged. The steps live in lib/landing/fleet-bootstrap.js so this loop stays the small walk.
  if (bootstrap || dryRun) {
    // eslint-disable-next-line global-require -- the plain walk must not load the bootstrap module
    const { runBootstrapWalk, defaultRunner } = require('./fleet-bootstrap');
    return runBootstrapWalk({
      cwd,
      dataDir,
      opts,
      home,
      env,
      dryRun,
      entries,
      run: run || defaultRunner(),
      syncRepo: runOne,
      withPullOnly: pullOnlyOpts,
      withNoRestart,
      restartLauncher,
      helpers: {
        CONTRACT,
        SKIPPED_REASON,
        NON_FATAL_VERDICTS,
        failureRow,
        reportLine,
        restartLine,
        overallVerdict,
        rowMovedLocally,
        expandHome,
        scheduleFleetRestart,
      },
    });
  }

  const rows = [];
  let code = 0;
  let stopped = false;
  for (const entry of entries) {
    if (stopped) {
      rows.push({ path: entryDisplayPath(entry, cwd), verdict: 'skipped', reason: SKIPPED_REASON });
      continue;
    }
    if (entry && entry.error) {
      // A malformed ENTRY (the file parsed, this row did not) is REPORTED as its own failure row and
      // stops the walk, exactly as an unreadable config row always did.
      rows.push(failureRow(entry.error.path || entry.error.file, entryErrorReason(entry.error.code), entry.error.message));
      code = 1;
      stopped = true;
      continue;
    }
    // The implicit cwd repo is today's `land sync` exactly: no preflight, no branch requirement.
    const pre = entry.implicit ? { ok: true, path: cwd } : await preflightRepo(entry, { home });
    if (!pre.ok) {
      // A checkout this machine simply does not have (yet) is REPORTED, never fatal: the list is
      // machine-local state, and a machine legitimately lacks the other repository before its
      // cut-over. Everything else — a relative path, the wrong branch, an unreadable policy — is a
      // configuration fault, and the walk stops because every later repo builds on the earlier ones.
      if (ABSENT_REASONS.has(pre.reason)) {
        rows.push({ path: pre.path, verdict: ABSENT_VERDICT, reason: pre.reason, detail: pre.detail });
        continue;
      }
      rows.push(failureRow(pre.path, pre.reason, pre.detail));
      code = 1;
      stopped = true;
      continue;
    }
    let outcome;
    try {
      outcome = await runOne(pre.path, withNoRestart(pullOnlyOpts(opts, !entry.push)));
    } catch (error) {
      // A repo with no publish policy is REPORTED as its own verdict and is not a failure of the
      // run — the single-repo CLI keeps throwing it (its own exit 1), the walk reads it as a row.
      if (error && error.code === 'sync_not_configured') {
        rows.push({ path: pre.path, verdict: 'sync_not_configured', reason: null, detail: error.message });
        continue;
      }
      rows.push(failureRow(pre.path, (error && error.code) || 'sync_failed', error && error.message));
      code = 1;
      stopped = true;
      continue;
    }
    const row = { path: pre.path, ...outcome.payload };
    rows.push(row);
    if (outcome.code !== 0 && !NON_FATAL_VERDICTS.has(row.verdict)) {
      code = Number.isInteger(outcome.code) ? outcome.code : 1;
      stopped = true;
    }
  }

  // ONE restart, after the whole walk, for every repo that moved — even when the walk stopped at a
  // failing one (the repos before it really did move, and this box still has to converge onto them).
  const restart = await scheduleFleetRestart({
    moved: rows.some(rowMovedLocally),
    repos: rows.map((row) => row.path),
    noRestart: Boolean(opts && opts.flags && opts.flags.has(NO_RESTART_FLAG)),
    env,
    dataDir,
    launcher: restartLauncher,
  });

  const payload = { contract: CONTRACT, verdict: overallVerdict(rows, stopped), repos: rows, restart };
  const lines = rows.map(reportLine);
  lines.push(`fleet: ${payload.verdict} (${rows.length} repo${rows.length === 1 ? '' : 's'}, in order)`);
  lines.push(restartLine(restart));
  return { code, payload, lines };
}

/** `opts` with the per-repo restart suppressed — every repo in a fleet run is the run's own to restart. */
function withNoRestart(opts) {
  const flags = new Set(opts.flags);
  flags.add(NO_RESTART_FLAG);
  return { ...opts, flags };
}

/**
 * `--manifest <file>`: when `<dataDir>/fleet-sync.json` is absent, copy the file there first (this
 * is how a fresh machine gets the pool manifest). Refuse `fleet_config_exists` when it is present
 * and DIFFERENT — silently keeping the old list would run a different walk than the operator asked
 * for. Idempotent: the same file copied twice is a no-op.
 */
async function readManifestSource(manifestFile, home) {
  const source = path.resolve(expandHome(manifestFile, home));
  try {
    return await fsp.readFile(source, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      throw landingError('manifest_missing', `--manifest ${manifestFile} does not exist`, { file: manifestFile });
    }
    throw landingError('manifest_unreadable', `cannot read --manifest ${manifestFile}: ${error.message}`, { file: manifestFile });
  }
}

/**
 * Read a `--manifest <file>` straight into entries, writing nothing. This is the DRY-RUN source: the
 * plan a fresh machine would follow, without the copy. Entry-level faults are carried as `{ error }`
 * (parseManifestEntries), exactly as a data-dir manifest's are.
 */
async function readNamedManifest(manifestFile, home) {
  const file = path.resolve(expandHome(manifestFile, home));
  const raw = await readManifestSource(manifestFile, home);
  try {
    return parseManifestEntries(raw, { file, home, source: 'shared' });
  } catch (error) {
    throw asLandingError(error);
  }
}

async function installManifest(dataDir, manifestFile, home) {
  const dest = fleetConfigPath(dataDir);
  const incoming = await readManifestSource(manifestFile, home);
  let existing = null;
  try {
    existing = await fsp.readFile(dest, 'utf8');
  } catch (error) {
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
      throw landingError('fleet_config_unreadable', `cannot read ${dest}: ${error.message}`, { file: dest });
    }
  }
  if (existing !== null) {
    if (existing !== incoming) {
      throw landingError('fleet_config_exists', `${dest} already exists and differs from ${manifestFile}`, { file: dest });
    }
    return;
  }
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(dest, incoming);
}

/** The display path for a row the walk never reached (a skipped or malformed entry). */
function entryDisplayPath(entry, cwd) {
  if (!entry) return cwd;
  if (entry.path) return entry.path;
  if (entry.error) return entry.error.path || entry.error.file || cwd;
  return entry.resolvedPath || cwd;
}

/** A manifest-entry error code as the walk's own report reason (`fleet_config_relative_path` -> `relative_path`). */
function entryErrorReason(code) {
  return code === 'fleet_config_relative_path' ? 'relative_path' : code;
}

module.exports = {
  ABSENT_REASONS,
  ABSENT_VERDICT,
  CONTRACT,
  CONFIG_FILE,
  LOCAL_FILE,
  NON_FATAL_VERDICTS,
  SKIPPED_REASON,
  NO_RESTART_FLAG,
  LOCAL_MOVE_VERDICTS,
  fleetConfigPath,
  expandHome,
  parseFleetConfig,
  readFleetRepos,
  installManifest,
  readNamedManifest,
  preflightRepo,
  rowMovedLocally,
  reportLine,
  restartLine,
  scheduleFleetRestart,
  overallVerdict,
  runFleetSync,
};

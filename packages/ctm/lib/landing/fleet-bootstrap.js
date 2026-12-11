'use strict';

// The ONE-COMMAND machine bootstrap behind `land sync --fleet --bootstrap`.
//
// fleet-sync.js owns the ORDERED walk and its report; this module owns the per-repo bootstrap
// STEPS and the end-of-walk VERIFY, so fleet-sync.js stays the small loop it always was. Nothing
// here re-implements a sync: an existing checkout is still converged by sync-cli.js#syncRepo (the
// caller injects it), and a missing one is `git clone`d at its declared branch.
//
// Per repo, in order (one command gives a machine every repo it should carry):
//   1. clone when the path is missing (`git clone --branch <branch> <url> <path>`); a missing `url`
//      is `absent` exactly as before, and an existing checkout runs the ordinary per-repo sync.
//   2. the BRANCH RULE (a branch is runtime state): a dirty tree on another branch is refused
//      `branch_mismatch_dirty` and left byte-identical; a clean one is switched (reported
//      `branch_switched`) — first reporting `runtime_linked` when the checkout is the target of a
//      `~/.memda/overlays/*` symlink or is listed in `~/.memda/config.json#plugins`.
//   3. `hooks` (a shell command run in the repo dir).
//   4. `npm ci` when the repo has a `package-lock.json` and it is a fresh clone or the lock changed
//      between the pre/post HEAD (skippable ONLY through the injected runner, never a CLI flag).
//   5. `policy` (installs this repo's private policy files; core never names them).
//   6. `profiles` + `profileCommand` ({profile} -> the shell-quoted absolute path, once per profile).
//   ...then VERIFY (once, after every repo): every `hooks` repo has an installed pre-commit hook,
//   and any `expectPlugins` is checked through the core repo's plugin-host CLI.
//
// Every command runs with `cwd` = the repo, through ONE injectable runner (node's own child_process
// shape: array args for git; `bash -c` for the declared command strings), so a test drives the whole
// bootstrap without a process. The default runner is `lib/process-launch.js` (the server's brokered
// execFile), never a bare child_process call the main-thread-launch ratchet would have to grow for.

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const processLaunch = require('../process-launch');
const { expandHome, canonicalPath } = require('@memda/shared/workspace-manifest');
const { loadLandingConfig } = require('./config');

const MAX_BUFFER = 64 * 1024 * 1024;

/** `'a b'` -> `'a'\''b'` — one argument, safe for `bash -c`. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** The process runner shape every step uses: `run(cmd, args, opts) -> {code, stdout, stderr}`. */
function defaultRunner() {
  return (cmd, args, options = {}) => new Promise((resolve) => {
    processLaunch.execFile(cmd, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      maxBuffer: MAX_BUFFER,
    }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        signal: (error && error.signal) || null,
      });
    });
  });
}

async function isDirectory(target) {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

async function fileExists(target) {
  try {
    await fsp.lstat(target);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

const git = (run, cwd, args) => run('git', args, { cwd });

async function isGitRepo(run, cwd) {
  return (await git(run, cwd, ['rev-parse', '--git-dir'])).code === 0;
}

async function currentBranchOf(run, cwd) {
  const res = await git(run, cwd, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (res.code === 0) return res.stdout.trim() || null;
  return null; // exit 1 = detached HEAD; anything else reads as "cannot tell", and the rule refuses
}

async function isDirty(run, cwd) {
  const res = await git(run, cwd, ['status', '--porcelain']);
  return res.code === 0 && res.stdout.trim() !== '';
}

/** The branch this repo's own landing config tracks, or null when it cannot be read. */
async function targetBranchOf(run, repo) {
  try {
    return loadLandingConfig(repo).target || null;
  } catch (error) {
    /* REPORT: a repo with no readable landing config has no declared target — the branch rule then
       only acts on an explicit manifest `branch`. */
    return null;
  }
}

async function lockHashOf(repo) {
  try {
    const bytes = await fsp.readFile(path.join(repo, 'package-lock.json'));
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Is `repo` the runtime checkout some runtime state points at? A branch is runtime state, so a
 * switch may not happen silently. True when the checkout's directory is the target of a symlink
 * under `~/.memda/overlays/*`, or is listed in `~/.memda/config.json#plugins`. Paths are compared
 * canonically (`/var` -> `/private/var`).
 */
async function isRuntimeLinked(repo, home) {
  const target = canonicalPath(repo);
  const overlaysDir = path.join(home, '.memda', 'overlays');
  let names = [];
  try {
    names = await fsp.readdir(overlaysDir);
  } catch (error) {
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
  }
  for (const name of names) {
    let dest;
    try {
      dest = await fsp.readlink(path.join(overlaysDir, name));
    } catch (error) {
      /* expected: a non-symlink entry in the overlays dir is not a runtime link */
      continue;
    }
    if (canonicalPath(path.resolve(overlaysDir, dest)) === target) return true;
  }
  let raw;
  try {
    raw = await fsp.readFile(path.join(home, '.memda', 'config.json'), 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
    return false;
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    /* REPORT: an unparseable runtime config declares no linked plugin — nothing to report */
    return false;
  }
  const plugins = Array.isArray(config && config.plugins) ? config.plugins : [];
  return plugins.some((entry) => {
    const value = typeof entry === 'string' ? entry : entry && entry.path;
    return typeof value === 'string' && value !== '' && canonicalPath(path.resolve(home, value)) === target;
  });
}

/** the row/line for a step that exited non-zero. */
function stepFailed(repo, step, res, helpers) {
  const detail = `${step} exited ${res.code}${res.stderr ? `: ${res.stderr.trim()}` : ''}`;
  const row = { ...helpers.failureRow(repo, 'step_failed', detail), step, exitCode: res.code };
  return { row, line: helpers.reportLine(row) };
}

/** Validate that a manifest field's declared values are strings (defensive; the parser already did). */
async function runDeclaredCommand(ctx, repo, command, step, helpers) {
  const res = await ctx.run('bash', ['-c', command], { cwd: repo });
  if (res.code !== 0) return { failed: stepFailed(repo, step, res, helpers) };
  return { failed: null };
}

/**
 * Bootstrap ONE repo. Returns `{row, line}`; `row.verdict === 'failed'` stops the walk. Never throws
 * for a step failure (that is a row); only a genuinely unexpected fault escapes.
 */
async function bootstrapEntry(entry, ctx) {
  const { run, home, opts, helpers } = ctx;
  const repo = entry.resolvedPath || path.resolve(expandHome(entry.path, home));
  const steps = [];

  let freshClone = false;
  const exists = await isDirectory(repo);
  if (!exists) {
    if (entry.url === undefined) {
      const row = { path: repo, verdict: 'absent', reason: 'path_missing', detail: `${repo} is not a directory` };
      return { row, line: helpers.reportLine(row) };
    }
    await fsp.mkdir(path.dirname(repo), { recursive: true });
    const args = ['clone'];
    if (entry.branch) args.push('--branch', entry.branch);
    args.push(entry.url, repo);
    const res = await run('git', args, { cwd: path.dirname(repo) });
    if (res.code !== 0) return stepFailed(repo, 'clone', res, helpers);
    freshClone = true;
    steps.push({ step: 'clone', ok: true });
  } else if (!(await isGitRepo(run, repo))) {
    const row = { path: repo, verdict: 'absent', reason: 'not_a_git_repo', detail: `${repo} is not a git repository` };
    return { row, line: helpers.reportLine(row) };
  }

  // (2) the branch rule.
  const beforeLock = await lockHashOf(repo);
  const desired = entry.branch || (await targetBranchOf(run, repo));
  const branch = await currentBranchOf(run, repo);
  let switched = false;
  let runtimeLinked = false;
  if (desired && branch !== desired) {
    if (await isDirty(run, repo)) {
      const row = {
        ...helpers.failureRow(repo, 'branch_mismatch_dirty',
          `${repo} is on ${branch === null ? 'a detached HEAD' : `"${branch}"`} (want "${desired}") with uncommitted changes`),
      };
      return { row, line: helpers.reportLine(row) };
    }
    runtimeLinked = await isRuntimeLinked(repo, home);
    const res = await git(run, repo, ['checkout', desired]);
    if (res.code !== 0) return stepFailed(repo, 'branch', res, helpers);
    switched = true;
    steps.push({ step: 'branch', ok: true, branch: desired, runtimeLinked });
  }

  // (1, existing checkout) the ordinary per-repo sync.
  let syncRow = null;
  if (!freshClone) {
    try {
      const outcome = await ctx.syncRepo(repo, ctx.withNoRestart(ctx.withPullOnly(opts, entry.push === false)));
      syncRow = { path: repo, ...outcome.payload };
    } catch (error) {
      if (error && error.code === 'sync_not_configured') {
        syncRow = { path: repo, verdict: 'sync_not_configured', reason: null, detail: error.message };
      } else {
        const row = helpers.failureRow(repo, (error && error.code) || 'sync_failed', error && error.message);
        return { row, line: helpers.reportLine(row) };
      }
    }
  }

  // (3) hooks.
  if (entry.hooks) {
    const { failed } = await runDeclaredCommand(ctx, repo, entry.hooks, 'hooks', helpers);
    if (failed) return failed;
    steps.push({ step: 'hooks', ok: true });
  }

  // (4) npm ci: a fresh clone, or a package-lock.json that moved across the sync.
  const afterLock = await lockHashOf(repo);
  if (afterLock !== null && (freshClone || afterLock !== beforeLock)) {
    const res = await run('npm', ['ci'], { cwd: repo });
    if (res.code !== 0) return stepFailed(repo, 'npm_ci', res, helpers);
    steps.push({ step: 'npm_ci', ok: true });
  }

  // (5) policy.
  if (entry.policy) {
    const { failed } = await runDeclaredCommand(ctx, repo, entry.policy, 'policy', helpers);
    if (failed) return failed;
    steps.push({ step: 'policy', ok: true });
  }

  // (6) profiles, in order; `{profile}` -> the shell-quoted absolute path.
  for (const profile of entry.profiles || []) {
    const absolute = path.resolve(repo, profile);
    const command = String(entry.profileCommand || '').replace(/\{profile\}/g, shellQuote(absolute));
    const res = await run('bash', ['-c', command], { cwd: repo });
    if (res.code !== 0) return stepFailed(repo, 'profiles', res, helpers);
    steps.push({ step: 'profiles', ok: true, profile: absolute });
  }

  const row = { ...(syncRow || {}), path: repo, bootstrap: true, steps };
  if (freshClone) row.verdict = 'cloned';
  if (switched) row.branchSwitched = true;
  if (runtimeLinked) row.runtimeLinked = true;
  return { row, line: bootstrapLine(row, helpers) };
}

function bootstrapLine(row, helpers) {
  const where = row.verdict === 'cloned' ? `cloned (${row.branch || 'default branch'})` : helpers.reportLine(row);
  const notes = [];
  if (row.branchSwitched) notes.push(row.runtimeLinked ? 'branch_switched runtime_linked' : 'branch_switched');
  return notes.length ? `${where} [${notes.join(' ')}]` : where;
}

/** The dry-run plan for one repo: what WOULD happen, with nothing done. */
async function planEntry(entry, ctx) {
  const { run, home } = ctx;
  const repo = entry.resolvedPath || path.resolve(expandHome(entry.path, home));
  const actions = [];
  if (!(await isDirectory(repo))) {
    actions.push(entry.url === undefined ? 'absent (no url)' : `clone ${entry.url} -> ${repo}${entry.branch ? ` (--branch ${entry.branch})` : ''}`);
  } else if (!(await isGitRepo(run, repo))) {
    actions.push('absent (not a git repository)');
  } else {
    actions.push('sync');
    const desired = entry.branch || (await targetBranchOf(run, repo));
    const branch = await currentBranchOf(run, repo);
    if (desired && branch !== desired) {
      actions.push(await isDirty(run, repo) ? `refuse branch_mismatch_dirty (${branch || 'detached HEAD'} -> ${desired})` : `switch ${branch || 'detached HEAD'} -> ${desired}`);
    }
    if (entry.hooks) actions.push(`hooks: ${entry.hooks}`);
    if (entry.policy) actions.push(`policy: ${entry.policy}`);
    for (const profile of entry.profiles || []) actions.push(`profile: ${profile} -> ${entry.profileCommand || ''}`);
  }
  return { path: repo, plan: actions };
}

/** The hooks directory git would use for `repo` (`core.hooksPath`, else the default hooks dir). */
async function hooksDirOf(run, repo) {
  const configured = await git(run, repo, ['config', '--get', 'core.hooksPath']);
  const value = configured.code === 0 ? configured.stdout.trim() : '';
  if (value) {
    if (path.isAbsolute(value)) return value;
    const top = await git(run, repo, ['rev-parse', '--show-toplevel']);
    return path.resolve(top.code === 0 ? top.stdout.trim() : repo, value);
  }
  const resolved = await git(run, repo, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (resolved.code === 0 && resolved.stdout.trim()) return resolved.stdout.trim();
  return path.join(repo, '.git', 'hooks');
}

/**
 * The end-of-walk verify: every `hooks` repo has a pre-commit hook, and any `expectPlugins` is
 * checked through the core repo's plugin-host CLI. Returns `{ failures, lines, plugins }`; a
 * non-empty `failures` is the walk's exit code 3.
 */
async function verifyFleet(ctx, entries) {
  const { run, home, helpers, dryRun } = ctx;
  const failures = [];
  const lines = [];

  for (const entry of entries) {
    if (!entry || entry.error || !entry.hooks) continue;
    const repo = entry.resolvedPath || path.resolve(expandHome(entry.path, home));
    if (!(await isDirectory(repo)) || !(await isGitRepo(run, repo))) continue; // an absent repo is already its own row
    const hooksDir = await hooksDirOf(run, repo);
    if (!(await fileExists(path.join(hooksDir, 'pre-commit')))) {
      failures.push({ path: repo, reason: 'hooks_missing' });
      lines.push(`verify: ${repo}: hooks_missing`);
    }
  }

  const expectEntries = entries.filter((entry) => entry && !entry.error && Array.isArray(entry.expectPlugins) && entry.expectPlugins.length);
  let plugins = { status: 'skipped' };
  if (expectEntries.length) {
    const ids = [...new Set(expectEntries.flatMap((entry) => entry.expectPlugins))];
    // The CLI lives in the CORE checkout, whatever entry declared the expectation.
    const core = entries.find((entry) => entry && !entry.error && entry.role === 'core') || expectEntries[0];
    const corePath = core.resolvedPath || path.resolve(expandHome(core.path, home));
    if (dryRun) {
      plugins = { status: 'planned', expect: ids };
    } else {
      const cli = path.join(corePath, 'packages', 'shared', 'plugin-host', 'cli.js');
      const res = await run('node', [cli, 'status', '--expect', ...ids, '--json'], { cwd: corePath });
      const rejected = res.code === 2 || /unknown option/i.test(`${res.stdout}\n${res.stderr}`);
      if (res.code === 0 && !rejected) plugins = { status: 'present', expect: ids };
      else if (res.code === 3) plugins = { status: 'missing', expect: ids };
      else plugins = { status: 'unmeasured', expect: ids, exitCode: res.code };
      if (plugins.status !== 'present') failures.push({ reason: `plugins_${plugins.status}`, expect: ids });
    }
    lines.push(`verify: plugins: ${plugins.status}${plugins.expect ? ` (${plugins.expect.join(',')})` : ''}`);
  }
  return { failures, lines, plugins };
}

/** The entry's display path for a synthesized skipped row. */
function entryPath(entry, cwd) {
  if (!entry) return cwd;
  if (entry.path) return entry.path;
  if (entry.error) return entry.error.path || entry.error.file || cwd;
  return entry.resolvedPath || cwd;
}

function entryErrorReason(code) {
  return code === 'fleet_config_relative_path' ? 'relative_path' : code;
}

/**
 * The whole `--bootstrap` walk, in list order, stopping at the first failed repo (exit 1); a clean
 * walk whose VERIFY finds missing hooks/plugins exits 3.
 */
async function runBootstrapWalk(ctx) {
  const { entries, dryRun, helpers } = ctx;
  const rows = [];
  const lines = [];
  let code = 0;
  let stopped = false;

  for (const entry of entries) {
    if (stopped) {
      rows.push({ path: entryPath(entry, ctx.cwd), verdict: 'skipped', reason: helpers.SKIPPED_REASON });
      lines.push(helpers.reportLine(rows[rows.length - 1]));
      continue;
    }
    if (entry && entry.error) {
      const row = helpers.failureRow(entryPath(entry, ctx.cwd), entryErrorReason(entry.error.code), entry.error.message);
      rows.push(row);
      lines.push(helpers.reportLine(row));
      code = 1;
      stopped = true;
      continue;
    }
    if (dryRun) {
      const plan = await planEntry(entry, ctx);
      rows.push({ path: plan.path, verdict: 'planned', plan: plan.plan });
      lines.push(`${plan.path}: plan: ${plan.plan.join('; ') || 'nothing to do'}`);
      continue;
    }
    let out;
    try {
      out = await bootstrapEntry(entry, ctx);
    } catch (error) {
      const row = helpers.failureRow(entryPath(entry, ctx.cwd), (error && error.code) || 'step_failed', error && error.message);
      rows.push(row);
      lines.push(helpers.reportLine(row));
      code = 1;
      stopped = true;
      continue;
    }
    rows.push(out.row);
    lines.push(out.line);
    if (out.row.verdict === 'failed') {
      code = 1;
      stopped = true;
    }
  }

  const verify = await verifyFleet(ctx, entries);
  if (code === 0 && verify.failures.length) code = 3;

  const restart = dryRun
    ? { status: 'skipped', reason: 'dry_run' }
    : await helpers.scheduleFleetRestart({
      moved: rows.some(helpers.rowMovedLocally),
      repos: rows.map((row) => row.path),
      noRestart: Boolean(ctx.opts && ctx.opts.flags && ctx.opts.flags.has('no-restart')),
      env: ctx.env,
      dataDir: ctx.dataDir,
      launcher: ctx.restartLauncher,
    });

  let verdict;
  if (code === 0) verdict = dryRun ? 'dry_run' : helpers.overallVerdict(rows, stopped);
  else if (code === 3) verdict = 'failed_verify';
  else verdict = 'failed';
  const payload = { contract: helpers.CONTRACT, verdict, repos: rows, verify: { failures: verify.failures, plugins: verify.plugins }, restart };
  lines.push(...verify.lines);
  lines.push(`fleet: ${verdict} (${rows.length} repo${rows.length === 1 ? '' : 's'}, in order)`);
  lines.push(helpers.restartLine(restart));
  return { code, payload, lines };
}

module.exports = {
  runBootstrapWalk,
  bootstrapEntry,
  planEntry,
  verifyFleet,
  isRuntimeLinked,
  shellQuote,
  defaultRunner,
};

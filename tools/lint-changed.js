#!/usr/bin/env node
'use strict';

// The EDIT-TIME lint.
//
// An agent learns about a lint violation in the commit gate (tens of minutes on a loaded host) or
// after landing. This is the fast check an agent runs right after editing: for each project chain this tree carries, it runs
// ONLY the entries whose declared `inputs` match a changed file -- the whole-tree (`inputs: ["**"]`)
// and `editTime: false` entries are skipped, because they are exactly the ones that would run after
// every edit -- diffs each entry against `--base` (HEAD by default) with tools/lint-parallel.js's own
// differential verdict, and prints ONLY the violations this edit introduced, each with its fix line.
//
//   node tools/lint-changed.js --files <path>... [--base <rev>=HEAD] [--budget-ms N=120000] [--json]
//
// Exit 0: nothing was selected, every selected entry is clean or PRE-EXISTING, or the budget ran out
//         (the commit gate still runs the whole chain). Exit 2: at least one entry's FAIL survived the
//         differential, i.e. this edit introduced a violation (the report is on stderr -- the
//         asyncRewake channel). Exit 1: a usage error.
//
// The tool is ADVISORY and additive: it never replaces the gate, never writes to the tree, and
// `--json` prints its own machine-readable report to stdout. It is also inert on a path no entry
// declares -- no runner is spawned at all.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { globRe } = require('./test-impact-graph.js');
const { projectDirs } = require('./lib-repo-layout.js');
const { binScript } = require('../packages/shared/repo-root.js');

// The default budget, in milliseconds. It covers the serial cost of the entries matching one edited
// file in the common case; the rare heavy tail is the commit gate's job, not a longer edit-time wait.
const DEFAULT_BUDGET_MS = 120000;

// How long a killed pool's group has to die on its own before it is SIGKILLed.
const KILL_GRACE_MS = 1000;

// Each project's chain, relative to that project's own directory -- the `--config` tools/lint-parallel.js
// is given, with the project directory as its cwd.
const CHAIN_REL = path.join('lint', 'lint-chain.json');

// The runner this tool drives: THIS tree's own bin directory (tools/ here, tools/ in the OSS export),
// resolved from this file's location rather than from cwd, so a run from a subdirectory still drives
// the runner that belongs to the tree the user is editing.
const LINT_PARALLEL = binScript('lint-parallel.js', __dirname);

const USAGE = '[lint-changed] usage: lint-changed.js --files <path>... [--base <rev>=HEAD] [--budget-ms N=120000] [--json]';
const BUDGET_EXCEEDED = '[lint-changed] budget exceeded; the commit gate will run the chain';

function parseArgs(argv) {
  const opts = { files: [], base: 'HEAD', budgetMs: DEFAULT_BUDGET_MS, json: false };
  const problems = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--files') {
      // Greedy: every following argument that is not itself a flag is a path, so both
      // `--files a b` and `--files a --files b` mean the same thing.
      const before = opts.files.length;
      while (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) opts.files.push(argv[(i += 1)]);
      if (opts.files.length === before) problems.push('--files needs at least one path');
    } else if (arg === '--base') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || !value || value.startsWith('--')) problems.push('--base needs a revision');
      else { opts.base = value; i += 1; }
    } else if (arg === '--budget-ms') {
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value) || value <= 0) problems.push('--budget-ms needs a positive number of milliseconds');
      else { opts.budgetMs = value; i += 1; }
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      problems.push(`unknown argument ${arg}`);
    }
  }
  if (!opts.files.length && !problems.length) problems.push('at least one --files <path> is required');
  return { opts, problems };
}

/** The nearest ancestor of `startDir` (inclusive) that carries `.git`, or null when there is none. */
function findRepoRoot(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * `files` (absolute, or relative to `cwd`) as repo-root-relative POSIX paths. A path that resolves
 * outside `root` is IGNORED, never reported: an edit-time check is about this repository's chains.
 */
function relativeInputs(root, files, cwd) {
  const rel = [];
  for (const file of files) {
    const relative = path.relative(root, path.resolve(cwd, String(file)));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    rel.push(relative.split(path.sep).join('/'));
  }
  return rel;
}

/**
 * The chains this repository carries, derived from the tree (never spelled): every workspace
 * directory tools/lib-repo-layout.js resolves (`packages/ctm/`, `packages/agent/`, `packages/ctm/` in
 * the export, ...) plus every first-level directory -- the installer is a directory the layout table
 * has no project id for, and its chain is a real one.
 *
 * @returns {Array<{dir: string, rel: string}>} `dir` is repo-relative, `rel` is `dir/lint/lint-chain.json`
 */
function chainFiles(root) {
  const dirs = new Set(Object.values(projectDirs(root)));
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    /* expected: an unreadable root carries no chain this tool can run */
  }
  for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith('.')) dirs.add(entry.name);
  const found = [];
  for (const dir of [...dirs].sort()) {
    const rel = path.join(dir, CHAIN_REL);
    if (fs.existsSync(path.join(root, rel))) found.push({ dir, rel });
  }
  return found;
}

/** One chain file as JSON, or null when it cannot be read or is not a chain. */
function readChain(root, rel) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // REPORT: the caller names the chain it could not read
  }
}

/**
 * The entries of one chain this edit-time run executes, in CONFIG ORDER: an entry whose declared
 * `inputs` match at least one changed file, that does not declare the whole tree (`["**"]` -- the
 * git-spawning entries) and that is not switched off for edit time (`editTime: false`). An entry
 * with no `inputs` at all declares `["**"]` and is therefore skipped too. Pure.
 *
 * @param {object} chain     the parsed chain file
 * @param {string[]} relFiles  repo-root-relative POSIX paths of the changed files
 * @returns {string[]} `argv.join(' ')` keys, in config order
 */
function selectEntries(chain, relFiles) {
  const scripts = Array.isArray(chain && chain.scripts) ? chain.scripts : [];
  const entries = chain && chain.entries && typeof chain.entries === 'object' ? chain.entries : {};
  const selected = [];
  for (const argv of scripts) {
    if (!Array.isArray(argv) || !argv.length) continue;
    const meta = entries[argv.join(' ')] || {};
    if (meta.editTime === false) continue;
    const declared = Array.isArray(meta.inputs) ? meta.inputs.filter((glob) => typeof glob === 'string' && glob) : [];
    const inputs = declared.length ? declared : ['**'];
    if (inputs.includes('**')) continue;
    const matchers = inputs.map((glob) => globRe(glob));
    if (relFiles.some((rel) => matchers.some((re) => re.test(rel)))) selected.push(argv.join(' '));
  }
  return selected;
}

/**
 * pid -> ppid for every live process. Linux reads the kernel's own table (`/proc/<pid>/stat`, field 4);
 * a platform with no procfs (macOS) asks `ps -A -o pid=,ppid=` for the same two columns. Without the
 * fallback a macOS run found no descendants and the detached lint survived the budget kill
 * (the budget-kill case in tests/lint-changed.test.js failed on macOS while passing on Linux). Empty only when
 * neither source can be read, which leaves the caller's group signal.
 */
function processParents(procDir = '/proc') {
  const parents = new Map();
  let names = null;
  try {
    names = fs.readdirSync(procDir);
  } catch {
    /* expected: no procfs on this platform -- fall back to ps below */
  }
  if (names) {
    for (const name of names) {
      if (!/^[0-9]+$/.test(name)) continue;
      let stat;
      try {
        stat = fs.readFileSync(path.join(procDir, name, 'stat'), 'utf8');
      } catch {
        /* expected: the process exited between the listing and the read */
        continue;
      }
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (Number.isSafeInteger(ppid)) parents.set(Number(name), ppid);
    }
    return parents;
  }
  let table = '';
  try {
    table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
  } catch {
    /* expected: no ps either -- the caller's group signal is the whole kill */
    return parents;
  }
  for (const line of table.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) parents.set(Number(m[1]), Number(m[2]));
  }
  return parents;
}

/**
 * Every live pid whose ancestry reaches `rootPid`. tools/lint-parallel.js spawns each lint in its OWN
 * process group (`detached`), so signalling the runner's group cannot reach the lint that is actually
 * burning the budget -- this is what makes "kill the children" true rather than nominal.
 */
function descendantsOf(rootPid, procDir = '/proc') {
  const parents = processParents(procDir);
  const found = [];
  for (const pid of parents.keys()) {
    let current = pid;
    for (let hops = 0; hops < 64; hops += 1) {
      const parent = parents.get(current);
      if (parent === undefined) break;
      if (parent === rootPid) { found.push(pid); break; }
      current = parent;
    }
  }
  return found;
}

/** Signal `child` and everything it spawned, by the same convention tools/lint-parallel.js kills with. */
function killTree(child, signal) {
  const pid = Number(child && child.pid);
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  for (const descendant of descendantsOf(pid)) {
    try {
      process.kill(descendant, signal);
    } catch {
      /* expected: the descendant exited between the scan and the signal */
    }
  }
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else child.kill(signal);
  } catch {
    /* expected: the group leader already exited -- the pid is the last fallback */
    try { child.kill(signal); } catch { /* expected: the child is gone */ }
  }
}

/**
 * Run ONE chain through tools/lint-parallel.js, narrowed with `--only` and diffed against `--base`, and
 * let it write its per-entry JSON report. `deadlineAt` is the whole run's budget: a pool still alive
 * then is killed (whole tree, TERM then KILL) and the caller reports the budget as exceeded.
 *
 * @returns {Promise<{status:number|null, timedOut:boolean, stderr:string, spawnError:Error|null}>}
 */
function runPool({ cwd, cmds, base, jsonPath, env, deadlineAt, spawnImpl, killTreeImpl }) {
  return new Promise((resolve) => {
    const args = ['--config', CHAIN_REL, '--base', base, '--json', jsonPath];
    for (const cmd of cmds) args.push('--only', cmd);
    let child;
    try {
      child = spawnImpl(process.execPath, [LINT_PARALLEL, ...args], {
        cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // Synchronous pre-spawn refusal: no child exists, so the exact value is the result.
      resolve({ status: null, timedOut: false, stderr: '', spawnError: error });
      return;
    }
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killTreeImpl(child, 'SIGTERM');
      killTimer = setTimeout(() => killTreeImpl(child, 'SIGKILL'), KILL_GRACE_MS);
      killTimer.unref?.();
    }, Math.max(1, deadlineAt - Date.now()));
    child.stdout?.on('data', () => { /* the report is the JSON file, never the pool's transcript */ });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { stderr += `\n${error.message}\n`; });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ status: code, timedOut, stderr, spawnError: null });
    });
  });
}

/** The per-entry report tools/lint-parallel.js wrote, or null when there is none to read. */
function readRows(jsonPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // REPORT: the caller names the chain whose pool produced no report
  }
}

/**
 * Fold one pool's rows into the run's report. A row is the EDIT'S OWN violation exactly when the
 * pool's differential KEPT its FAIL (`verdict: 'FAIL'`) -- the same set the pool's own
 * `differential vs <rev>: K pre-existing, J introduced` line calls introduced, and the same set that
 * makes the pool exit 1. A `PRE-EXISTING` row is cleared and a `PASS` row was never red.
 *
 * `lines` carries the violation rows the pool could ATTRIBUTE (its `failureIdentity.violationLines`
 * parser reads the `  - <row>` convention). It is empty for a lint that prints another shape -- e.g.
 * `tools/test-hygiene-lint.js`, whose H-3..H-8 rows are `[test-hygiene] H-5 <file>:<line>: <reason>` --
 * and the entry STILL counts: the tree the edit produced is red for it, and saying nothing would
 * report a clean edit for lint work that failed. No line is ever invented here.
 */
function collectIntroduced(rows, report) {
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.verdict !== 'FAIL') continue;
    const lines = (Array.isArray(row.introduced) ? row.introduced : []).filter((line) => typeof line === 'string' && line);
    report.introduced.push({ cmd: String(row.cmd || ''), lines, fix: typeof row.fix === 'string' ? row.fix : '' });
  }
}

/** The last non-empty stderr line of a pool that wrote no report -- the only diagnostic we can give. */
function lastLine(text) {
  const lines = String(text || '').split('\n').filter((line) => line.trim());
  return lines.length ? lines[lines.length - 1].trim() : '';
}

/**
 * Run every chain this edit selects from, until the budget is spent. A chain whose pool produced no
 * report is named and skipped: the tool is advisory, and the commit gate still runs the whole chain.
 */
async function runChains({ root, relFiles, opts, report, spawnImpl, killTreeImpl, env }) {
  const deadlineAt = Date.now() + opts.budgetMs;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-changed-'));
  try {
    const chains = chainFiles(root);
    for (let index = 0; index < chains.length; index += 1) {
      const chain = chains[index];
      const parsed = readChain(root, chain.rel);
      if (!parsed) {
        console.error(`[lint-changed] ${chain.rel}: not readable as a lint chain; the commit gate will run the chain`);
        continue;
      }
      const selected = selectEntries(parsed, relFiles);
      if (!selected.length) continue;
      report.selected.push(...selected);
      if (Date.now() >= deadlineAt) {
        report.budgetExceeded = true;
        return;
      }
      const jsonPath = path.join(tmpDir, `pool-${index}.json`);
      const run = await runPool({
        cwd: path.join(root, chain.dir), cmds: selected, base: opts.base, jsonPath, env, deadlineAt, spawnImpl, killTreeImpl,
      });
      if (run.timedOut) {
        report.budgetExceeded = true;
        return;
      }
      const rows = readRows(jsonPath);
      if (!rows) {
        const detail = lastLine(run.stderr);
        console.error(`[lint-changed] ${chain.rel}: lint-parallel wrote no report (exit ${run.status})${detail ? `: ${detail}` : ''}; the commit gate will run the chain`);
        continue;
      }
      collectIntroduced(rows, report);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** stderr carries the report (the asyncRewake channel); `--json` also prints it on stdout. */
function printReport(report, opts) {
  for (const entry of report.introduced) {
    console.error(`lint-changed: ${entry.cmd}`);
    for (const line of entry.lines) console.error(`  - ${line}`);
    if (entry.fix) console.error(`  fix: ${entry.fix}`);
  }
  if (report.budgetExceeded) console.error(BUDGET_EXCEEDED);
  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

async function main(argv = process.argv.slice(2), {
  spawnImpl = spawn,
  killTreeImpl = killTree,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const { opts, problems } = parseArgs(argv);
  if (problems.length) {
    for (const problem of problems) console.error(`[lint-changed] ${problem}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  // The repo root is found by walking up from the working directory (`.git` may be a directory or a
  // worktree's file); with no repo above us there is nothing this tool can select.
  const root = findRepoRoot(cwd);
  const relFiles = root ? relativeInputs(root, opts.files, cwd) : [];
  const report = { selected: [], introduced: [], budgetExceeded: false };
  if (root && relFiles.length) await runChains({ root, relFiles, opts, report, spawnImpl, killTreeImpl, env });
  printReport(report, opts);
  process.exitCode = report.introduced.length ? 2 : 0;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack || error);
    process.exitCode = 1;
  });
}

module.exports = {
  main, parseArgs, findRepoRoot, relativeInputs, chainFiles, readChain, selectEntries,
  descendantsOf, killTree, runPool, collectIntroduced, DEFAULT_BUDGET_MS, BUDGET_EXCEEDED, LINT_PARALLEL,
};

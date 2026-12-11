#!/usr/bin/env node
'use strict';

// The fast pre-commit runner.
//
// Under land-first a commit's PASS no longer buys anything at landing -- lib/landing/land-first.js
// proofRequired() is false and the post-merge verifier re-tests the tip -- yet tools/pre-commit-hook.sh
// ran the full commit gate (tools/test-gate.sh --commit) for every commit, most of its wall time spent
// waiting for test-broker slots behind many concurrent gates. This runner replaces that gate in FAST
// MODE with the checks a commit can actually be held to in minutes, and with the focused tests that
// directly cover the change. The full suite still runs -- once, in the post-merge verifier.
//
// What this file OWNS (and the shell hook must not re-implement):
//   * the fast check list -- CTM and Memda lint chains, the root file-size ratchet,
//     closure-policy-rebind --check, the create-memda template build, and the stabilization lint
//     only when the CTM chain does not already carry it (lint-flow added it there);
//   * focused-test selection and budgeting through tools/test-plan.js, with NO broad fallback:
//     a planner that would go broad narrows to the changed test files and says so in one line;
//   * bounded-concurrency execution where every child runs in its OWN process group with its own
//     deadline, so one hung check can never hold the hook open (CLAUDE.md: no unbounded watchers).
//
// Exit codes: 0 = every check passed (files deferred to the verifier do not block), 1 = at least one
// check or focused test FAILED. A check that cannot run is never a pass: a spawn failure, a
// non-zero exit, or a deadline kill all count as failed except where explicitly defers
// (a test file that could not START before the wall budget, and a runner INCONCLUSIVE, exit 3).
//
// Everything is read from the COMMAND LINE, never the environment, except for the documented
// tuning flags below -- the hook decides mode (LAND_FIRST / CTM_PRECOMMIT_FULL) and passes the
// staged snapshot root; this file decides only what to run inside it.

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The repo DIRECTORY name (tools/ here, tools/ in the OSS export), so the column-classes check names
// this tree's own script path rather than a literal -- the same resolver the rest of the tree uses.
const { binDirName } = require('../packages/shared/repo-root.js');
// 's selection lives in its own module (its rules and its comments are what tools/fast-precommit.js
// would otherwise carry, and this file is close to the file-size limit); re-exported below so the
// existing `fast.selectFocusedTests` callers (tests/fast-precommit.test.js) keep working.
const { selectFocusedTests, DEFAULT_TEST_FILE_BUDGET } = require('./lib-focused-select.js');
// SYMBOL PINS: a changed function's NAME pins the tests that name it, and a test that EVALUATES SOURCE
// TEXT (a VM/Function sandbox -- see tools/lib-focused-symbol-pins.js#SOURCE_EVALUATOR) ranks first. The
// motivating replay: a landed change to `_startDeferredRestoreSession` and
// packages/ctm/tests/session-class.test.js -- which slices it -- was deferred, because its only
// planner reason is a read key carried by many `run` rows (>> PIN_FANOUT_MAX 8). Its diff/parse/read
// orchestration lives in the module and takes injected git/fs, so the wiring here is one call; any
// failure degrades to the reason-only selection and says so.
const { collectSymbolMentions } = require('./lib-focused-symbol-pins.js');
const { buildLintPhaseChecks } = require('./lib-precommit-phases.js');
// Pre-existing-red attribution: a focused-test file that ALSO fails on the commit's base is never a
// reason to block this commit (the landing queue quarantines/fixes it). The rules live in their own
// module (tools/lib-precommit-base-rerun.js) so they are unit-testable without a real worktree.
const { runFailedFilesOnBase, applyBaseRerun, failedFilesFromOutput, normalizeRel } = require('./lib-precommit-base-rerun.js');
// the fast hook reads a phase's exit code the same way every other tools/ runner does, so the
// ONE spelling of "the slot broker refused admission and the phase judged nothing" lives in the broker
// (tools/test-slot-broker/init/03.js#ADMISSION_EXIT_CODE). tools/lint-parallel.js, tools/test-browser-release.js
// and tools/host-load.js all import it from here rather than re-declaring `3`; so does this file. This is
// the same-project path (tools/ -> tools/), unlike reaching into packages/ctm/lib/landing/triage.js,
// whose `isInconclusiveStatus` is the CTM-landing reader of the same code, not the owner of it.
const { ADMISSION_EXIT_CODE } = require('./test-slot-broker');

const DEFAULTS = Object.freeze({
  // a MEASURED file budget and wall budget. The changed test files plus their depth-1 importers
  // are far fewer than this on a normal commit, so the budget is
  // now FILLED with the planner's deeper reach (tools/lib-focused-select.js#selectFocusedTests); the cap
  // exists so a planner that hands back a large but non-broad selection still cannot grow into a second
  // full gate. It stays 30: a large selection still fits inside the 600 s wall.
  testFileBudget: DEFAULT_TEST_FILE_BUDGET,
  testBudgetMs: 600_000,
  checkBudgetMs: 1_800_000,
  jobs: 4,
  // Files per runner invocation. Chunking is what makes "this file did not START before the wall
  // budget" an observable fact rather than a guess: chunks that were never launched are
  // deferred by name, and a chunk that dies at the deadline defers exactly its own files.
  testChunkFiles: 6,
  killGraceMs: 1_000,
});

// How many deferred file names the one summary line prints before it switches to a count.
const DEFERRED_NAMES_PRINTED = 40;

// The `git diff -U0 <base>...HEAD` buffer the symbol-pin step reads: the same 64 MiB metadata envelope
// tools/test-plan.js uses (GIT_MAX_BUFFER), so a large staged delta is never truncated into a missed symbol.
const GIT_DIFF_MAX_BUFFER = 64 * 1024 * 1024;

// the fast-check phase names, as ONE frozen list. `buildChecks` names every check from it, and
// `precommitPhases()` exports the same list so a reader (lib/landing/selection-miss.js: "did the fast
// pre-commit ever run this gate phase?") needs no second hardcoded copy. This is the ONLY place the
// names are spelled; a check added above without a row here is a bug the `--list` test can see.
const CHECK_PHASES = Object.freeze({
  ctmLint: 'ctm-lint',
  memdaLint: 'memda-lint',
  stabilization: 'stabilization-lint',
  fileSize: 'file-size-lint',
  platformSeam: 'platform-seam-lint',
  closureRebind: 'closure-policy-rebind',
  createMemda: 'create-memda-template',
  migrateColumnClasses: 'migrate-column-classes',
});

/** The phases the fast pre-commit can run, for a reader mapping a verifier FAIL identity back to a
 * pre-commit selection. The focused-test lane runs FILES by path (a `test` identity's phase is the
 * empty string), so it is not a phase name and is not listed: only the check phases are. */
function precommitPhases() {
  return Object.values(CHECK_PHASES);
}

const USAGE = [
  'usage: node tools/fast-precommit.js --root <staged-snapshot-root> [options]',
  '',
  '  --root <dir>            the tree to check (default: cwd)',
  '  --base <rev>            the plan base for focused-test selection (default: HEAD~1,',
  '                          the same snapshot-mode base tools/test-gate.sh uses)',
  '  --test-file-budget <n>  max focused test files (default 30)',
  '  --test-budget-ms <n>    focused-test wall budget (default 600000)',
  '  --check-budget-ms <n>   per-check deadline (default 1800000)',
  '  --jobs <n>              bounded concurrency for the fast checks (default 4)',
  '  --no-tests              run the fast checks only (no focused tests)',
  '  --list                  print the check list and exit (no execution)',
  '  --json <path>           also write the machine-readable summary here',
  '  --help                  this text',
].join('\n');

// ── argv ────────────────────────────────────────────────────────────────────────────────────────

function positiveInt(raw, fallback, name) {
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer (got ${JSON.stringify(raw)})`);
  return value;
}

function parseArgs(argv) {
  const out = {
    root: process.cwd(),
    base: 'HEAD~1',
    testFileBudget: DEFAULTS.testFileBudget,
    testBudgetMs: DEFAULTS.testBudgetMs,
    checkBudgetMs: DEFAULTS.checkBudgetMs,
    jobs: DEFAULTS.jobs,
    tests: true,
    list: false,
    json: '',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--root': out.root = next(); break;
      case '--base': out.base = next(); break;
      case '--test-file-budget': out.testFileBudget = positiveInt(next(), DEFAULTS.testFileBudget, arg); break;
      case '--test-budget-ms': out.testBudgetMs = positiveInt(next(), DEFAULTS.testBudgetMs, arg); break;
      case '--check-budget-ms': out.checkBudgetMs = positiveInt(next(), DEFAULTS.checkBudgetMs, arg); break;
      case '--jobs': out.jobs = positiveInt(next(), DEFAULTS.jobs, arg); break;
      case '--json': out.json = next(); break;
      case '--no-tests': out.tests = false; break;
      case '--list': out.list = true; break;
      case '--help': case '-h': out.help = true; break;
      default: throw new Error(`unknown argument ${arg}`);
    }
  }
  return out;
}

// ── the fast check list ───────────────────────────────────────────────────────────────────

// `lib/lint-chain.json` in either project is `{ scripts: [[...argv], ...] }` (tools/lint-parallel.js
// reads exactly that). One entry may carry a `script` label instead; both spellings are read.
function chainEntries(chainJson) {
  const scripts = Array.isArray(chainJson) ? chainJson : chainJson && chainJson.scripts;
  if (!Array.isArray(scripts)) return null;
  return scripts.map((entry) => (Array.isArray(entry) ? entry : entry && entry.script ? entry.script : null)).filter(Boolean);
}

// Does the CTM chain already run `tools/stabilization-lint.js`? lint-flow added it, and
// says the fast path must not run it twice. Read from the chain JSON itself (never a hard-coded
// "it is there"): a tree whose chain does not carry it gets the separate check instead.
function chainListsScript(chainJson, scriptName) {
  const entries = chainEntries(chainJson);
  if (!entries) return false;
  return entries.some((argv) => argv.some((token) => path.basename(String(token)) === scriptName));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // an unreadable chain is reported by the check that needs it, never silently OK
  }
}

// ── the column-classes manifest check (F-d) ─────────────────────────────────────────────────────
//
// A change added brain
// migration 118 (`packages/agent/brain/**schema*.js`, `packages/agent/brain/schema-ensures.js`) and bumped
// packages/shared/release-schema.json + packages/installer/lib/release-schema.json 117->118 without regenerating
// packages/installer/lib/migrate/column-classes.json, so `tests/migrate-column-classes.test.js` (AC-M0a)
// turned main red -- and only the POST-merge verifier ran it. The generator costs ~2 s wall, so the
// fast hook can carry it -- but only when the staged delta touches something the generator reads,
// because running it on every commit would be pure cost. `--check` exits 1 and names the stale keys,
// so what reaches the author is the generator's own verdict, not a restatement.

// The generator's inputs, as repo-relative path specs (`{ path, prefix }`), DERIVED from the layout
// table so the OSS export's `packages/<project>/...` spelling follows it (never a project-directory
// literal). Read off tools/migrate-column-classes.js itself: its own module and the overrides it
// requires, the manifest and the reasons file it writes, the CTM/brain/opencode/usage-ledger init
// code it runs in child processes, and the two release-schema.json files whose version bump is what
// desynchronises the manifest. A missing directory (a project this tree does not carry) is skipped.
function columnClassesInputSpecs(dirs = {}, binDir = 'bin') {
  const specs = [];
  const rel = (value) => String(value).split(path.sep).join('/');
  const file = (value) => { if (value) specs.push({ path: rel(value), prefix: false }); };
  const tree = (value) => { if (value) specs.push({ path: `${rel(value)}/`, prefix: true }); };

  file(path.join(binDir, 'migrate-column-classes.js'));
  file(path.join(binDir, 'migrate-column-classes-overrides.js'));
  if (dirs.installer) {
    file(path.join(dirs.installer, 'lib/migrate/column-classes.json'));
    file(path.join(dirs.installer, 'lib/migrate/column-classes.reasons.json'));
  }
  if (dirs['shared-storage']) file(path.join(dirs['shared-storage'], 'release-schema.json'));
  if (dirs['create-memda']) file(path.join(dirs['create-memda'], 'lib/release-schema.json'));
  if (dirs.ctm) {
    file(path.join(dirs.ctm, 'db.js'));
    tree(path.join(dirs.ctm, 'db'));
    tree(path.join(dirs.ctm, 'lib/migrations'));
    file(path.join(dirs.ctm, 'lib/db-schema-source-files.js'));
    file(path.join(dirs.ctm, 'lib/opencode-conversation-store.js'));
    tree(path.join(dirs.ctm, 'lib/usage-ledger'));
  }
  if (dirs['memda']) {
    tree(path.join(dirs['memda'], 'brain'));
    file(path.join(dirs['memda'], 'brain.js'));
    file(path.join(dirs['memda'], 'embeddings.js'));
  }
  return specs;
}

// Does this change set touch any generator input? A path matches a spec exactly, or sits under a
// `tree` spec's directory. Pure: no fs, no git, no spawning.
function needsColumnClassesCheck(changedPaths, { dirs, binDir } = {}) {
  const specs = columnClassesInputSpecs(dirs, binDir);
  const norm = (value) => String(value).split(path.sep).join('/').replace(/^\.\//, '');
  return (changedPaths || []).some((raw) => {
    if (!raw) return false;
    const file = norm(raw);
    return specs.some((spec) => (spec.prefix ? file.startsWith(spec.path) : file === spec.path));
  });
}

// Every check is `{ name, argv, cwd, note?, hint? }`. cwd is ALWAYS inside `--root` (the staged
// snapshot), so a lint verdict describes the bytes being committed, never the author's working tree
// . `hint` is printed beside a FAIL: the one-line remedy, when the check has one.
//
// `base` (the commit's base revision, when main() knows one) is handed to the two chains as
// tools/lint-parallel.js's `--base`: a whole-tree chain fails on findings the commit never touched, so
// each failing entry is compared with the same entry on the base and an entry whose every violation
// line is also red there is PRE-EXISTING, not this commit's (design rule: a red already on main is the
// landing queue's job). No base -> today's argv, byte for byte.
function buildChecks({ root, ctmDir, memdaDir, templateDir, chainExists, installerDir = '', columnClasses = false, base = '' }) {
  const checks = [];
  const node = process.execPath;
  const visible = (rel) => fs.existsSync(path.join(root, rel));
  const lintBase = base ? ['--base', String(base)] : [];

  // The CTM and Memda lint chains: the same invocation `npm run lint` makes in each project
  // (node ./lint-parallel.js --config lint/lint-chain.json), pooled and reported in config order.
  //
  // The runner entry is spelled RELATIVE from the chain's own cwd (the project directory) to this
  // tree's script directory (`./lint-parallel.js` here, `../../tools/lint-parallel.js` in the OSS
  // export, where the project sits under packages/). It is DERIVED, never the literal `./`: the
  // export transform reads a bare literal as file-relative, so `'./lint-parallel.js'` written
  // HERE (tools/) exported to `'./lint-parallel.js'` beside the wrong directory and the chain died
  // MODULE_NOT_FOUND; `path.relative` cannot be misread that way.
  const lintParallelRel = (dir) => path.relative(path.join(root, dir), path.join(root, binDirName(__dirname), 'lint-parallel.js'));
  if (ctmDir && visible(path.join(ctmDir, 'lint/lint-chain.json'))) {
    checks.push({ name: CHECK_PHASES.ctmLint, cwd: path.join(root, ctmDir), argv: [node, lintParallelRel(ctmDir), '--config', 'lint/lint-chain.json', ...lintBase] });
  }
  if (memdaDir && visible(path.join(memdaDir, 'lint/lint-chain.json'))) {
    checks.push({ name: CHECK_PHASES.memdaLint, cwd: path.join(root, memdaDir), argv: [node, lintParallelRel(memdaDir), '--config', 'lint/lint-chain.json', ...lintBase] });
  }
  // lint-flow put stabilization-lint INSIDE the CTM chain; run it a second time only when the
  // chain does not carry it. The skip names itself so a reader can see the check happened.
  if (chainExists) {
    checks.push({ name: CHECK_PHASES.stabilization, cwd: root, argv: [node, 'tools/stabilization-lint.js'] });
  }
  checks.push({ name: CHECK_PHASES.fileSize, cwd: root, argv: [node, 'tools/file-size-lint.js', '--config', 'lint/file-size.config.json'] });
  // The platform seam ratchet: raw POSIX-only primitives outside packages/shared/platform/ may not grow.
  checks.push({ name: CHECK_PHASES.platformSeam, cwd: root, argv: [node, 'tools/platform-seam-lint.js', '--config', 'lint/platform-seam.config.json'] });
  // The closure-policy rebind guard reads packages/installer/lib/runtime-closure-policy.json; that
  // policy is not tracked in every tree (the OSS export drops it), and the script exits 2 ENOENT when
  // it is missing. Run the guard only where the policy it checks is present, so an absent policy is a
  // silent skip rather than a red check.
  if (visible('packages/installer/lib/runtime-closure-policy.json')) {
    checks.push({ name: CHECK_PHASES.closureRebind, cwd: root, argv: [node, 'tools/closure-policy-rebind.js', '--check'] });
  }
  // The create-memda template build (~16 s) into a throwaway dir: it is the one build the installer
  // surface must survive, and it is removed as soon as it finishes.
  if (visible('packages/installer/scripts/build-template.js')) {
    checks.push({ name: CHECK_PHASES.createMemda, cwd: root, argv: [node, 'packages/installer/scripts/build-template.js', root, templateDir] });
  }
  // F-d: only when the staged delta touches a generator input (`columnClasses`, decided by main()
  // from one git diff -- never run unconditionally, and never silently skipped: main() prints the
  // skip when this tree carries no generator).
  if (columnClasses) {
    const generator = path.join(binDirName(__dirname), 'migrate-column-classes.js');
    checks.push({
      name: CHECK_PHASES.migrateColumnClasses,
      cwd: root,
      argv: [node, generator, '--check'],
      // The generator WRITES on a bare run -- its parseArgs accepts only --check/--manifest, so
      // `--write` does not exist and the hint must name the real invocation.
      hint: `a schema/migration input changed — regenerate the manifest with \`node ${generator}\` (a bare run writes it; --check only compares) and commit ${path.join(installerDir, 'lib/migrate/column-classes.json')}`,
    });
  }
  return checks;
}

// ── focused tests ─────────────────────────────────────────────────────────────────────────

// The runner contract per project: `dir` is the project directory ('' = the repo root), `argv` is
// spelled exactly as tools/test-plan.js's PROJECT_COMMANDS spells it, and `files` are passed relative
// to `dir`. NEVER bare `node --test` (root CLAUDE.md, AGENTS.md §Test hygiene): the repo-rooted lanes
// go through the broker's launcher.
function runnerFor(project, root, projectDirs) {
  switch (project) {
    case 'ctm':
      return { dir: path.join(root, projectDirs.ctm), prefix: [process.execPath, 'bin/run-test-suite.js'], strip: `${projectDirs.ctm}/` };
    case 'memda':
      return { dir: path.join(root, projectDirs['memda']), prefix: [process.execPath, 'tests/run-hermetic.js'], strip: `${projectDirs['memda']}/` };
    case 'root':
    case 'shared-storage':
    case 'ctm-relay':
    // F-b: the OSS installer
    // project is a REPO-ROOTED lane too -- tools/test-gate.sh#project_phase_command runs
    // `create-memda-selected` from the repository root with repo-relative file paths -- so its focused
    // files run through this same wrapper. That is what makes their ledger count: the adapter folds
    // every project ledger the run root contains (quarantine-lib.js#scopeQuarantineToProjects), so
    // `<project>/tests/quarantine.json` is honoured, keyed by the project directory (never a literal).
    // Before this the file was DEFERRED and its ledger was never consulted.
    case 'create-memda':
      // The repo-root lanes share ONE runner: tools/with-test-slots.js claims the host slots and
      // hands the named files to tools/test-runner-adapter.js, the ledger-aware mechanism. `slotWrapper`
      // marks that shape: a LONE file is only routed to the adapter when a gate invocation is present
      // (tools/with-test-slots.js:349), so that is the one case the fast path must transport for.
      return { dir: root, prefix: [process.execPath, path.join(binDirName(__dirname), 'with-test-slots.js'), '--', 'node', '--test'], strip: '', slotWrapper: true };
    // The two projects below are this tree's own extra file-scoped lanes -- projects the export does not
    // carry -- whose files tools/test-gate.sh#project_phase_command runs file-scoped from the PROJECT's own
    // directory: `cd <project> && node <up>/bin/with-test-slots.js --phase <phase> ... -- node --test
    // <files#<dir>/>`. This tree's own `tools/test-plan.js#PROJECT_COMMANDS` spells the same lane with a
    // relative wrapper path, one `..` per directory segment. Before this, `runnerFor`
    // returned null for both, so every one of their files was DEFERRED and the census counted reds in
    // the `<project>-selected` phases.
    // `repoRoot` is the repository root (prepareRootInvocation binds the gate-invocation transport there,
    // exactly as tools/test-gate.sh#prepare_node_phase passes `--repo-root "$ROOT"`), never the runner dir.
    case 'installer':
    case 'relay-plugin': {
      const dir = projectDirs[project];
      // A tree that does not carry the project (the layout table resolves no directory for it) keeps the
      // DEFERRED behaviour -- never a phantom runner.
      if (!dir) return null;
      const up = Array(dir.split('/').length).fill('..');
      return {
        dir: path.join(root, dir),
        repoRoot: root,
        prefix: [process.execPath, path.join(...up, binDirName(__dirname), 'with-test-slots.js'), '--', 'node', '--test'],
        strip: `${dir}/`,
        slotWrapper: true,
      };
    }
    default:
      // A project with no file-scoped lane (tools/test-plan.js's browser project runs `npm run
      // test:render` over the whole render suite) is DEFERRED, never silently reported as tested.
      return null;
  }
}

function chunkFiles(files, size) {
  const chunks = [];
  for (let i = 0; i < files.length; i += size) chunks.push(files.slice(i, i + size));
  return chunks;
}

// selection is `require('./lib-focused-select.js')#selectFocusedTests` (imported above and
// re-exported below): pure, no fs/git/spawning, unit-testable on its own. See that module for the
// ordering (changed tests, depth-1 importers, then the planner's deeper reach by depth/tier/path) and
// for the fallback rule (only a repository-wide fallback narrows to changed tests).

// Group the selected files by the runner that owns them; unsupported projects are deferred.
function groupByRunner(files, root, projectDirs, projectFor) {
  const groups = new Map();
  const deferred = [];
  for (const file of files) {
    const project = projectFor(file, root);
    const runner = runnerFor(project, root, projectDirs);
    if (!runner) {
      deferred.push(file);
      continue;
    }
    if (!groups.has(project)) groups.set(project, { project, runner, files: [] });
    groups.get(project).files.push(file);
  }
  return { groups: [...groups.values()], deferred };
}

// ── process execution ───────────────────────────────────────────────────────────────────────────

/**
 * Run one child in its OWN process group with its own deadline (design risk: "focused tests still
 * wait for broker slots under load -- the wall budget bounds that wait"). The group is signalled, so
 * a runner's grandchildren (test files, brokers) die with it.
 */
function runCheck({ name, argv, cwd, deadlineMs, hint, graceMs = DEFAULTS.killGraceMs, env = process.env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const finish = (extra) => resolve({
      name,
      hint,
      seconds: (Date.now() - started) / 1000,
      killed: false,
      output: '',
      ...extra,
    });
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      finish({ code: 127, output: `could not start ${argv[0]}: ${error.message}` });
      return;
    }
    // Bounded in-memory tail: a lint chain's full transcript is not evidence, its verdict is.
    const CAP = 256 * 1024;
    let output = '';
    const appender = (chunk) => { if (output.length < CAP) output += chunk.toString(); };
    child.stdout.on('data', appender);
    child.stderr.on('data', appender);
    let killed = false;
    const killGroup = (signal) => {
      try { process.kill(-child.pid, signal); } catch { /* already gone: the exit event owns the verdict */ }
    };
    const timer = setTimeout(() => {
      killed = true;
      killGroup('SIGTERM');
      const hard = setTimeout(() => killGroup('SIGKILL'), graceMs);
      hard.unref();
    }, deadlineMs);
    timer.unref();
    child.on('error', (error) => { appender(`spawn error: ${error.message}\n`); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ name, hint, code: code === null ? 1 : code, signal, killed, seconds: (Date.now() - started) / 1000, output });
    });
  });
}

/** Bounded-concurrency pool; results come back in CHECK ORDER so output is deterministic. */
async function runChecksPool(checks, jobs, run) {
  const results = new Array(checks.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= checks.length) return;
      results[index] = await run(checks[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, checks.length)) }, worker));
  return results;
}

// ── output ──────────────────────────────────────────────────────────────────────────────────────

function tail(output, lines = 40) {
  const rows = String(output || '').split('\n').filter((line) => line.length > 0);
  return rows.slice(-lines).join('\n');
}

// A lint chain's own verdict rows, at column 0 (tools/lint-parallel.js#reportRows prints them that
// way). A chain's transcript runs to hundreds of lines, so the tail below would drop the ONE line
// that names WHICH entry failed -- or which was cleared because the base reds it too. `chainRows`
// pulls every such row out of the transcript so `report` can print it whole, ahead of the tail, and
// `rest` is the transcript with those rows removed (so a row is never printed twice).
const CHAIN_ROW = /^\[lint-parallel\] (?:FAIL|PRE-EXISTING) /;

function chainRows(output) {
  return String(output || '').split('\n').filter((line) => CHAIN_ROW.test(line));
}

function splitChainRows(output) {
  const rows = [];
  const rest = [];
  for (const line of String(output || '').split('\n')) {
    if (CHAIN_ROW.test(line)) rows.push(line); else rest.push(line);
  }
  return { rows, rest: rest.join('\n') };
}

// The FAIL half of `report`: the chain's verdict rows first (never lost to the tail), then the tail
// of everything else in the transcript.
function reportFailureOutput(output) {
  const { rows, rest } = splitChainRows(output);
  if (rows.length) console.error(rows.join('\n'));
  if (rest) console.error(tail(rest));
}

// a phase result is INCONCLUSIVE -- never a FAIL -- when the slot broker refused it a slot
// and the phase therefore judged NOTHING about the tree (rc = the broker's ADMISSION_EXIT_CODE). It is
// the same reading the focused-tests chunk path below already applies (`result.code === 3`), stated once
// here so `report`, the record and the exit-code decision can never disagree about the same row. A run
// killed at its own deadline (result.killed) is the same "reached no verdict" class but keeps its own
// distinct message; it is not routed through this predicate.
function isInconclusiveResult(result) {
  return !result.killed && result.code === ADMISSION_EXIT_CODE;
}

function report(result) {
  const seconds = result.seconds.toFixed(1);
  if (result.killed) {
    console.error(`[pre-commit] fast: ${result.name}: FAIL (deadline reached after ${seconds}s; ${result.signal || 'killed'})`);
    reportFailureOutput(result.output);
    if (result.hint) console.error(`[pre-commit] fast: ${result.hint}`);
    return false;
  }
  if (result.code === 0) {
    console.log(`[pre-commit] fast: ${result.name}: PASS (${seconds}s)`);
    return true;
  }
  if (isInconclusiveResult(result)) {
    // an admission expiry is NOT a content FAIL -- the phase never ran, so it reached no verdict
    // about the tree. It stays non-zero (a check that cannot run is never a pass, ) and stays
    // distinguishable: the line says INCONCLUSIVE, not FAIL, and main returns the broker's own code for
    // it. The transcript tail is still printed so the admission line itself is visible.
    console.error(`[pre-commit] fast: ${result.name}: INCONCLUSIVE (rc=${result.code}, broker admission expiry, ${seconds}s) — the phase judged nothing; the post-merge verifier runs the full suite`);
    reportFailureOutput(result.output);
    if (result.hint) console.error(`[pre-commit] fast: ${result.hint}`);
    return false;
  }
  console.error(`[pre-commit] fast: ${result.name}: FAIL (rc=${result.code}, ${seconds}s)`);
  reportFailureOutput(result.output);
  // A check whose failure has a one-line remedy says it (F-d: the column-classes manifest). The
  // remedy is the check's own, never a guess: runCheck carries it through unchanged.
  if (result.hint) console.error(`[pre-commit] fast: ${result.hint}`);
  return false;
}

// ── the gate-invocation transport ─────────────────────────────────────────────────

// The phase name a fast-path invocation records. tools/with-test-slots.js accepts it (its grammar is
// /^[a-z][a-z0-9-]*$/), and it is distinct from every gate phase so a stray fast-path directory can
// never be mistaken for gate evidence.
const GATE_INVOCATION_PHASE = 'fast-precommit';

/**
 * Prepare ONE private gate-invocation directory for a LONE root-tier test, exactly as
 * tools/test-gate.sh:2651 prepares one for a phase: a private (0700) directory under a private parent,
 * bound to the repository's HEAD tree, then `tools/test-gate-coverage.js prepare`.
 *
 * Why a lone file needs it: tools/with-test-slots.js#explicitRootTestFiles resolves a single named root
 * test only when `allowSingle` is set, and that flag follows the gate invocation
 * (tools/with-test-slots.js:349). Without it, a one-file command falls through to the wrapper's bare
 * spawn -- `node --test <file>` with no adapter -- where tests/quarantine.json is never read, so a
 * correctly quarantined root test still fails the pre-commit run. A chunk of
 * two or more files already routes to the adapter and is untouched.
 *
 * Returns `{ base, directory }` -- `base` is removed by the caller the moment the chunk settles -- or
 * null when the transport cannot be prepared, in which case the caller falls back to the argv it
 * would have used anyway (never a silent pass: the caller prints the fallback). Cost: one
 * `git rev-parse` plus one `node tools/test-gate-coverage.js prepare` per lone root chunk (~60 ms
 * measured), and one directory under $TMPDIR for the length of that chunk.
 */
async function prepareRootInvocation(runner) {
  // The repository root the transport is bound to. A repo-root lane's runner.dir IS the root; a
  // project lane rooted in its own directory (see runnerFor) carries a
  // `repoRoot` beside it, because tools/test-gate.sh#prepare_node_phase prepares every phase with
  // `--repo-root "$ROOT"` and the coverage script lives at the ROOT, never in the project directory.
  const repoRoot = runner.repoRoot || runner.dir;
  const resolved = await runCheck({ name: 'gate-invocation-tree', argv: ['git', 'rev-parse', 'HEAD^{tree}'], cwd: repoRoot, deadlineMs: 30_000 });
  const oid = resolved.code === 0 ? resolved.output.trim() : '';
  // No git identity here (a copied tree) is not an error: the transport is optional and the caller
  // keeps the argv it always used.
  if (!/^[a-f0-9]{40}$/.test(oid)) return null;
  let base;
  try {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-invocation.'));
  } catch {
    // HANDLE: an unwritable TMPDIR falls back to the plain argv, which the caller reports.
    return null;
  }
  const directory = path.join(base, GATE_INVOCATION_PHASE);
  const prepared = await runCheck({
    name: 'gate-invocation-prepare',
    argv: [process.execPath, path.join(repoRoot, binDirName(__dirname), 'test-gate-coverage.js'),
      'prepare', '--directory', directory, '--phase', GATE_INVOCATION_PHASE, '--repo-root', repoRoot, '--tree', oid],
    cwd: repoRoot,
    deadlineMs: 120_000,
  });
  if (prepared.code !== 0) {
    fs.rmSync(base, { recursive: true, force: true });
    return null;
  }
  return { base, directory };
}

// The argv a root-tier runner receives: its own prefix, the gate-invocation transport (when one was
// prepared) inserted before the `--` separator so the wrapper still owns everything after it, then
// the files. Without a transport the argv is byte-for-byte what it always was.
function rootRunnerArgv(runner, files, invocation) {
  if (!invocation) return [...runner.prefix, ...files];
  const separator = runner.prefix.indexOf('--');
  return [
    ...runner.prefix.slice(0, separator),
    '--phase', GATE_INVOCATION_PHASE, '--gate-invocation', invocation.directory,
    ...runner.prefix.slice(separator),
    ...files,
  ];
}

// ── focused-test phase ──────────────────────────────────────────────────────────────────────────

async function runTestsPhase({ opts, root, projectDirs, projectFor, spawnCheck }) {
  const planLib = require('./test-plan.js');
  let plan;
  try {
    plan = planLib.buildPlan({ root, base: opts.base, mode: 'snapshot' });
  } catch (error) {
    // A planner that cannot answer is NOT a reason to run nothing: the changed test files come from
    // git, and the lints already ran. It is still never silent.
    console.error(`[pre-commit] fast: planner unavailable (${error.message}); running changed tests only — the post-merge verifier runs the rest`);
    const inventory = planLib.inventory(root);
    plan = { changes: planLib.changedFiles({ root, base: opts.base, mode: 'snapshot' }) || [], uncertainty: [{ reason: `planner-error:${error.message}` }], fallback: true, dispositions: [] };
    const selection = selectFocusedTests({ plan, inventory, context: { root, projectDirs }, fileBudget: opts.testFileBudget });
    return await executeTests({ opts, root, projectDirs, projectFor, selection, spawnCheck });
  }
  const inventory = planLib.inventory(root);
  // SYMBOL PINS (and SLICE PINS): the plan's own `run` rows re-ranked by the changed functions their
  // source text names, with the ones that EVALUATE SOURCE TEXT (a VM/Function sandbox) ranked first.
  // `base...HEAD` is the same base/mode the plan diffs in
  // `snapshot` mode (tools/test-plan.js#changedFiles). ANY failure here is caught inside the module and
  // degrades to the reason-only selection, so a git/read error never fails the commit and never widens
  // the selection -- it just prints one line.
  const symbolPins = collectSymbolMentions({
    plan,
    base: opts.base,
    execGit: (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: GIT_DIFF_MAX_BUFFER }),
    readFile: (file) => fs.readFileSync(path.join(root, file), 'utf8'),
  });
  if (symbolPins.error) {
    console.error(`[pre-commit] fast: symbol pins unavailable (${symbolPins.error}); continuing without them`);
  }
  const selection = selectFocusedTests({ plan, inventory, context: { root, projectDirs }, fileBudget: opts.testFileBudget, symbolMentions: symbolPins.mentions, sourceEvaluators: symbolPins.sourceEvaluators });
  // 's one line, printed exactly once, naming WHICH case applied: a repository-wide fallback (or
  // a plan with no dispositions) narrows to the changed test files; a component-scoped fallback keeps
  // the plan's reach and always says so, so a reader can tell the two apart at a glance.
  if (selection.broad) {
    const why = selection.fallbackKind === 'repository' ? 'repository-wide' : 'with no dispositions to consult';
    console.log(`[pre-commit] fast: planner fell back ${why} (${selection.reasons.join(', ') || 'broad'}); running changed tests only — the post-merge verifier runs the rest`);
  } else if (selection.fallbackKind === 'component') {
    const lane = selection.fallbackComponents.join(', ');
    console.log(`[pre-commit] fast: planner fell back to a component-scoped lane (${lane || selection.reasons.join(', ') || 'component'}); keeping the plan's reach — the post-merge verifier runs the rest`);
  } else if (selection.reachedDeeper > 0) {
    console.log(`[pre-commit] fast: ${selection.reachedDeeper} planner-reached test file(s) did not fit the file budget; the post-merge verifier runs them`);
  }
  // How many of the selected pins came from a changed function's name (symbol pins), and how many of
  // those also evaluate source text (slice pins). Said once, only when the derived edge did the work, so
  // a reader can tell a symbol-pinned run from a reason-only one.
  if (!selection.broad && selection.symbolPins.length > 0) {
    console.log(`[pre-commit] fast: ${selection.symbolPins.length} test file(s) pinned by a changed function name (symbol pins); ${selection.slicePins.length} also evaluate source text (slice pins)`);
  }
  return await executeTests({ opts, root, projectDirs, projectFor, selection, spawnCheck });
}

/**
 * The REAL base rerun, wired to this file's own process runner and git queries. Bound lazily: a run
 * with no failed focused test never resolves the repository or touches the filesystem.
 *
 * The base worktree is created beside the hook's staged snapshots (`<repoRoot>/.worktrees/`), exactly
 * as tools/pre-commit-hook.sh materializes `precommit-staged.*`, and removed in the rerun's `finally`.
 */
function baseRerunFor({ root, opts, projectDirs, runCheck }) {
  let resolved;
  const resolveOnce = () => {
    if (resolved !== undefined) return resolved;
    const commonDir = resolveSelectionCommonDir(root);
    // The canonical checkout (the parent of the git common dir) is both the borrow source
    // depSourceAndFallback falls back to and the repository whose `.worktrees/` the base tree lives
    // in -- the same computation tools/lib-tree-subs.sh#ctm_dep_fallback makes.
    resolved = { repoRoot: commonDir ? path.dirname(commonDir) : null };
    return resolved;
  };
  return async ({ project, files, remainingMs }) => {
    const { repoRoot } = resolveOnce();
    return runFailedFilesOnBase({
      root,
      base: opts.base,
      repoRoot,
      canonical: repoRoot,
      project,
      files,
      remainingMs,
      projectDirs,
      runnerFor,
      rootRunnerArgv,
      prepareRootInvocation,
      runCheck,
      // The worktree add/remove are git calls: they must never inherit the hook's GIT_DIR.
      runGit: (check) => runCheck({ ...check, env: scrubbedGitEnv() }),
    });
  };
}

async function executeTests({ opts, root, projectDirs, projectFor, selection, spawnCheck, baseRerun }) {
  const { groups, deferred: unrunnable } = groupByRunner(selection.files, root, projectDirs, projectFor);
  let failed = false;
  // The files a runner actually judged (a chunk that reached a verdict, pass or fail), the failed
  // chunks (project + the files that failed together), and the lane names that still block -- the
  // facts the Part-1 selection record keeps (see writeSelectionRecord).
  const ranFiles = [];
  const failedLanes = [];
  const failedChunks = [];
  let preExisting = [];
  const started = Date.now();
  const results = await Promise.all(groups.map(async ({ project, runner, files }) => {
    const chunks = chunkFiles(files, DEFAULTS.testChunkFiles);
    const deferredHere = [];
    let ran = 0;
    for (const chunk of chunks) {
      const elapsed = Date.now() - started;
      if (elapsed >= opts.testBudgetMs) {
        // these files never STARTED inside the wall budget -> named, deferred, non-blocking.
        deferredHere.push(...chunk);
        continue;
      }
      const rel = chunk.map((file) => (runner.strip && file.startsWith(runner.strip) ? file.slice(runner.strip.length) : file));
      // the LONE root-tier file is the one shape tools/with-test-slots.js cannot route to
      // the ledger-aware adapter on its own, so it is the one shape that needs a gate invocation
      // (see prepareRootInvocation). The transport lives exactly as long as this chunk.
      const invocation = runner.slotWrapper && rel.length === 1 ? await prepareRootInvocation(runner) : null;
      if (runner.slotWrapper && rel.length === 1 && !invocation) {
        console.error(`[pre-commit] fast: focused-tests(${project}): no gate invocation could be prepared — a lone root-tier file runs the plain way and its quarantine ledger is not consulted`);
      }
      let result;
      try {
        result = await spawnCheck({
          name: `focused-tests(${project})`,
          argv: rootRunnerArgv(runner, rel, invocation),
          cwd: runner.dir,
          deadlineMs: Math.max(1, opts.testBudgetMs - elapsed),
        });
      } finally {
        if (invocation) fs.rmSync(invocation.base, { recursive: true, force: true });
      }
      ran += chunk.length;
      if (result.killed) {
        deferredHere.push(...chunk);
        console.error(`[pre-commit] fast: focused-tests(${project}): ${chunk.length} file(s) did not finish inside the wall budget; deferred — the post-merge verifier runs them`);
        break;
      }
      if (isInconclusiveResult(result)) {
        // A runner INCONCLUSIVE is not a pass and not a failure: it defers, loudly.
        deferredHere.push(...chunk);
        console.error(`[pre-commit] fast: focused-tests(${project}): INCONCLUSIVE (rc=${ADMISSION_EXIT_CODE}) — ${chunk.length} file(s) deferred to the post-merge verifier`);
        if (result.output) console.error(tail(result.output, 10));
        continue;
      }
      // A chunk that reached a verdict RAN: its files are what the selection record calls `selected`
      // (a deferred or INCONCLUSIVE chunk is `deferred` instead, exactly as reads).
      ranFiles.push(...chunk);
      if (result.code !== 0) {
        // The exit code is per-invocation, so the runner's own receipt (`[test-result] <path>`, its
        // tests[].verdict rows, relative to the runner dir) names which FILES failed. Only those are
        // compared against base: a chunk-mate that PASSED here must never keep a pre-existing red
        // blocking. No readable receipt (or no FAIL row) keeps the whole chunk as the failed unit.
        const headFailed = failedFilesFromOutput(result.output);
        const strip = runner.strip || '';
        const relOf = (file) => normalizeRel(strip && file.startsWith(strip) ? file.slice(strip.length) : file);
        const failedHere = headFailed && headFailed.size ? chunk.filter((file) => headFailed.has(relOf(file))) : [];
        failedChunks.push({ project, files: failedHere.length ? failedHere : chunk });
        report(result);
        break;
      }
    }
    return { project, ran, deferredHere };
  }));
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  for (const row of results) {
    const state = row.deferredHere.length ? `DEFERRED ${row.deferredHere.length}` : 'PASS';
    console.log(`[pre-commit] fast: focused-tests(${row.project}): ${row.ran} file(s) ${state} (${seconds}s)`);
  }
  // every file this phase did NOT run is named -- the file budget's remainder, a project with
  // no file-scoped runner, and every chunk that never started or died at the wall budget.
  const deferred = [...new Set([...selection.deferred, ...unrunnable, ...results.flatMap((row) => row.deferredHere)])];
  if (deferred.length) {
    // Named, never silently dropped -- but a plan that selects hundreds of files must not
    // print megabytes into a commit transcript, so the tail is a COUNT once the head stops being
    // readable. The count is what makes the truncation honest: nothing is dropped, it is deferred,
    // and the post-merge verifier runs it.
    const head = deferred.slice(0, DEFERRED_NAMES_PRINTED);
    const rest = deferred.length - head.length;
    console.log(`[pre-commit] fast: deferred to the post-merge verifier (wall/file budget): ${head.join(' ')}${rest > 0 ? ` ... (+${rest} more file(s) deferred)` : ''}`);
  }
  // Pre-existing-red attribution (the owner's rule: a red already on base is the landing queue's job,
  // never a reason to block THIS commit). Rerun the failed chunks on a clean base worktree, inside
  // the REMAINING test wall budget; a file that fails there too is PRE-EXISTING and stops blocking,
  // while anything the rerun could not attribute stays blocking.
  if (failedChunks.length) {
    const remainingMs = Math.max(0, opts.testBudgetMs - (Date.now() - started));
    const rerun = baseRerun || baseRerunFor({ root, opts, projectDirs, runCheck: spawnCheck });
    const outcome = await applyBaseRerun({
      failedChunks,
      remainingMs,
      baseRerun: rerun,
      base12: String(opts.base || '').slice(0, 12),
      log: (line) => console.error(line),
    });
    preExisting = outcome.preExisting;
    const blocking = new Set(outcome.blocking);
    failedLanes.length = 0;
    for (const chunk of failedChunks) {
      if (chunk.files.some((file) => blocking.has(file))) failedLanes.push(`focused-tests(${chunk.project})`);
    }
    failed = outcome.blocking.length > 0;
  }
  return {
    failed,
    deferred,
    groups: results,
    ran: [...new Set(ranFiles)],
    failedLanes,
    // The focused-test files that ALSO fail on the base commit: recorded, never blocking (Part 1).
    preExisting,
    // The plan facts the Part-1 record keeps (see writeSelectionRecord): changed test files,
    // the reach left to the verifier, whether the planner went broad, and why.
    changedTests: selection.changedTestFiles || [],
    reachedDeeper: selection.reachedDeeper || 0,
    broad: Boolean(selection.broad),
    reasons: selection.reasons || [],
  };
}

// ── the selection record (Part 1) ────────────────────────────────────────────────────────────────
//
// WHY this exists at all: under land-first a commit's PASS buys nothing at landing, and the landing
// queue merges FIRST — the post-merge verifier then runs the full suite. So every verifier FAIL is a
// commit whose fast pre-commit did not SELECT (or could not CATCH) the failing test, and until now
// nothing recorded what each pre-commit selected or how long it took: every red cost a manual
// archaeology to answer "did the culprit's gate run this test?".
//
// This appends ONE JSON line per run (PASS or FAIL) to
// `<git-common-dir>/landing/precommit-runs/<UTC-date>.jsonl`, keyed by the STAGED TREE, so a later
// reader maps a landed commit to its record with `git rev-parse <commit>^{tree}` and asks
// lib/landing/selection-miss.js which pre-commit ran the identity now failing on main.
//
// It is BEST-EFFORT: a write failure prints one line and NEVER changes the exit code (this file's
// verdict is the checks' and the focused tests' alone), and the git queries below are read-only.

const SELECTION_RECORD_CONTRACT = 1;
// Writing the record prunes files older than this. 30 days is longer than any red's archaeology and
// far longer than the 14-day index lib/landing/selection-miss.js builds, so a pruned file is one no
// reader still asks for.
const SELECTION_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// git's own context vars (tools/git-test-env.js GIT_CONTEXT_ENV_KEYS, the same list lib/landing/git.js
// scrubs): a child that inherits GIT_DIR acts on the WRONG repository.
const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

/** `process.env` with git's own context vars removed (a GIT_DIR leak: a child
 * that inherits GIT_DIR acts on the WRONG repository). Git EXPORTS these into hooks, so every git
 * spawn this runner makes -- the read-only queries below and the base-rerun worktree add/remove --
 * must run with them gone and its repository discovered from `cwd` alone. */
function scrubbedGitEnv() {
  const env = { ...process.env };
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];
  return env;
}

/** One read-only git query in `cwd`, or null. Never throws: a missing git answer is a null field in
 * the record, never a blocked commit. */
function gitOut(cwd, args) {
  const env = scrubbedGitEnv();
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    /* REPORT: git could not answer here — the caller records a null field and the hook's exit code is
       untouched; the record is evidence about a run, never a gate on it */
    return null;
  }
}

/** The REAL repository's common dir for the tree under `--root`. The root is usually the staged
 * snapshot (a LINKED worktree), whose common dir is the real repo's — `--git-common-dir` is the one
 * spelling that answers it, NOT the snapshot copy inside `.git/worktrees/`. */
function resolveSelectionCommonDir(root) {
  const absolute = gitOut(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (absolute) return absolute;
  const plain = gitOut(root, ['rev-parse', '--git-common-dir']);
  if (!plain) return null;
  return path.isAbsolute(plain) ? plain : path.resolve(root, plain);
}

function selectionRecordFile(commonDir, at) {
  return path.join(commonDir, 'landing', 'precommit-runs', `${at.toISOString().slice(0, 10)}.jsonl`);
}

// Retention: drop `<date>.jsonl` files older than SELECTION_RETENTION_DAYS. Best-effort (a file that
// cannot be removed is retried next run), and never fatal — the record itself is already written.
function pruneSelectionRecords(dir, nowMs = Date.now()) {
  const cutoff = nowMs - SELECTION_RETENTION_DAYS * DAY_MS;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* REPORT: an unreadable runs dir has nothing this call can prune; the write above already landed */
    return;
  }
  for (const name of names) {
    const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!match) continue;
    const stamp = Date.parse(`${match[1]}T00:00:00.000Z`);
    if (!Number.isFinite(stamp) || stamp >= cutoff) continue;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      /* REPORT: a file we could not remove is simply retried on the next run — never a failure */
    }
  }
}

// The `deferred` list in the record is CAPPED: after the wider selection it can carry thousands of
// names (a large JSONL line), and the reader (lib/landing/selection-miss.js) only asks
// "is this file deferred". 200 names keep the line well under 16 KB while still naming the closest
// 200 (the list is already in priority order); `deferredCount` carries the full number and
// `deferredTruncated` says the list was cut, so a name missing from it is not proof of "not deferred".
const DEFERRED_RECORD_CAP = 200;

function buildSelectionRecord({ root, opts, ok, exitCode, wallMs, phasesMs, testOutcome, failedChecks, ranChecks = [] }) {
  const at = new Date();
  const deferredAll = testOutcome.deferred || [];
  return {
    contract: SELECTION_RECORD_CONTRACT,
    event: 'precommit_run',
    at: at.toISOString(),
    // The staged index tree (`git write-tree` in the tree being committed): the resulting commit's
    // `^{tree}` equals it, which is how a later reader maps commit -> record.
    tree: gitOut(root, ['write-tree']) || gitOut(root, ['rev-parse', 'HEAD^{tree}']),
    base: resolveRecordBase(root, opts.base),
    // The snapshot the hook gates is a DETACHED worktree, so this is null in production and a name
    // only when the runner is invoked by hand on a branch — honest either way.
    branch: gitOut(root, ['symbolic-ref', '-q', '--short', 'HEAD']),
    // the process exit code, so a record for an admission-expired run reads `exit: 3`, not a
    // false `1`. `exitCode` is supplied by main; a caller that passes only `ok` (unit fixtures) keeps
    // the original 0/1 reading.
    exit: Number.isInteger(exitCode) ? exitCode : (ok ? 0 : 1),
    wallMs: Math.round(wallMs),
    phases: { checks: Math.round(phasesMs.checks), tests: Math.round(phasesMs.tests) },
    selected: testOutcome.ran || [],
    // The full count, the capped (closest-first) names, and whether the list was cut.
    deferredCount: deferredAll.length,
    deferred: deferredAll.slice(0, DEFERRED_RECORD_CAP),
    deferredTruncated: deferredAll.length > DEFERRED_RECORD_CAP,
    changedTests: testOutcome.changedTests || [],
    reachedDeeper: testOutcome.reachedDeeper || 0,
    broad: Boolean(testOutcome.broad),
    reasons: testOutcome.reasons || [],
    // The focused-test files that also fail on the recorded `base` (attributed by
    // tools/lib-precommit-base-rerun.js): they are NOT in `failed`, because a red already on base is
    // the landing queue's job, never this commit's.
    preExisting: testOutcome.preExisting || [],
    failed: [...failedChecks, ...(testOutcome.failedLanes || [])],
    // The check phases this run had (the fixed CHECK_PHASES plus the gate lint phases this delta
    // obliged, tools/lib-precommit-phases.js), so a selection-miss reader needs no copy of this file.
    checkPhases: [...new Set([...precommitPhases(), ...ranChecks])],
  };
}

function resolveRecordBase(root, base) {
  if (!base) return null;
  return gitOut(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
}

/**
 * Append this run's ONE selection record, and prune the retention bound. Returns the record written,
 * or null when it could not be (a line is printed, the exit code is untouched).
 */
function writeSelectionRecord({ root, opts, ok, exitCode, wallMs, phasesMs, testOutcome, failedChecks, ranChecks }) {
  try {
    const commonDir = resolveSelectionCommonDir(root);
    if (!commonDir) {
      console.error('[pre-commit] fast: selection record not written (no git common dir for the tree)');
      return null;
    }
    const record = buildSelectionRecord({ root, opts, ok, exitCode, wallMs, phasesMs, testOutcome, failedChecks, ranChecks });
    const file = selectionRecordFile(commonDir, new Date());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
    pruneSelectionRecords(path.dirname(file));
    return record;
  } catch (error) {
    console.error(`[pre-commit] fast: selection record not written (${(error && error.message) || error})`);
    return null;
  }
}

// ── main ────────────────────────────────────────────────────────────────────────────────────────

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const root = path.resolve(opts.root);
  // projectDirs() is the LAYOUT table (tools/lib-repo-layout.js); projectFor comes from the planner,
  // which requires the same table -- so the two can never disagree about a directory name.
  const { projectDirs } = require('./lib-repo-layout.js');
  const { projectFor } = require('./test-plan.js');
  const dirs = projectDirs(root);
  const templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-template.'));
  // The G0 lint phases' generated single-entry chain configs (tools/lib-precommit-phases.js): one file
  // per phase step, read by the tools/lint-parallel.js invocation each check runs, and removed with the
  // template dir once the run is over.
  const phaseConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-phases.'));
  const removeTempDirs = () => {
    for (const dir of [templateDir, phaseConfigDir]) fs.rmSync(dir, { recursive: true, force: true });
  };
  // The CTM chain decides whether the separate stabilization-lint check is needed.
  const ctmChain = dirs.ctm ? readJson(path.join(root, dirs.ctm, 'lint/lint-chain.json')) : null;
  const wantStabilization = !(ctmChain && chainListsScript(ctmChain, 'stabilization-lint.js'));
  if (!wantStabilization) {
    console.log('[pre-commit] fast: stabilization-lint skipped — the CTM lint chain already runs it');
  }
  // F-d: does this staged delta touch an input the column-classes generator reads? One git diff
  // (`planLib.changedFiles` is the same call the focused-test plan makes), then a pure path match.
  // A planner that cannot answer never becomes a silent skip: the check runs, and the planner's own
  // error is reported below by the tests phase.
  let columnClasses = false;
  let changed = null;
  try {
    const { changedFiles } = require('./test-plan.js');
    changed = changedFiles({ root, base: opts.base, mode: 'snapshot' })
      .flatMap((change) => (typeof change === 'string' ? [change] : [change.to, change.from]))
      .filter(Boolean);
    columnClasses = needsColumnClassesCheck(changed, { dirs, binDir: binDirName(__dirname) });
  } catch (error) {
    console.error(`[pre-commit] fast: cannot read the staged delta for the column-classes manifest (${error.message}); running the manifest check unconditionally`);
    columnClasses = true;
  }
  if (columnClasses && !fs.existsSync(path.join(root, binDirName(__dirname), 'migrate-column-classes.js'))) {
    console.log(`[pre-commit] fast: schema/migration inputs changed but ${path.join(binDirName(__dirname), 'migrate-column-classes.js')} is absent from this tree — the manifest check cannot run here (the post-merge verifier runs tests/migrate-column-classes.test.js)`);
    columnClasses = false;
  }
  const checks = buildChecks({
    root,
    ctmDir: dirs.ctm,
    memdaDir: dirs['memda'],
    templateDir,
    installerDir: dirs.installer,
    chainExists: wantStabilization,
    columnClasses,
    base: opts.base,
  });
  // The gate's cheap G0 lint phases this delta obliges (tools/lib-precommit-phases.js, predicates
  // ported from tools/test-gate.sh and pinned by tests/precommit-phases.test.js). An unreadable delta
  // obliges every phase rather than none, the same rule as the column-classes check above. Each phase
  // is hosted through tools/lint-parallel.js with `--base` (phaseConfigDir), so a phase red on the
  // commit's base as well does not block it -- the same rule the chains above now use.
  checks.push(...buildLintPhaseChecks({ root, changedFiles: changed, node: process.execPath, base: opts.base, configDir: phaseConfigDir }));

  if (opts.list) {
    for (const check of checks) process.stdout.write(`${check.name}\t${check.argv.join(' ')}\n`);
    removeTempDirs();
    return 0;
  }

  let ok = true;
  // a genuine FAIL (`failed`) and a phase that never reached a verdict (`inconclusive`) are
  // separate flags, so the exit status can tell them apart; `ok` stays the single "everything passed".
  let failed = false;
  let inconclusive = false;
  const mainStarted = Date.now();
  // Each phase times ITSELF (they run concurrently, so a shared start would make both walls the same).
  const phasesMs = { checks: 0, tests: 0 };
  let checkResults = [];
  let testOutcome = { failed: false, deferred: [], groups: [], ran: [], failedLanes: [], preExisting: [] };
  try {
    [checkResults] = await Promise.all([
      (async () => {
        const at = Date.now();
        const rows = await runChecksPool(checks, opts.jobs, (check) => runCheck({ ...check, deadlineMs: opts.checkBudgetMs }));
        phasesMs.checks = Date.now() - at;
        return rows;
      })(),
      opts.tests
        ? (async () => {
          const at = Date.now();
          const outcome = await runTestsPhase({ opts, root, projectDirs: dirs, projectFor, spawnCheck: runCheck });
          phasesMs.tests = Date.now() - at;
          testOutcome = outcome;
          return outcome;
        })()
        : Promise.resolve(null),
    ]);
    // a genuine FAIL and an INCONCLUSIVE phase are tracked apart. A row that never reached a
    // verdict (the broker refused it admission) is not a content failure; a real red still is. This is
    // the ONE place the two are told apart, and every reader below reads the same two flags.
    for (const result of checkResults) {
      if (isInconclusiveResult(result)) { inconclusive = true; report(result); continue; }
      if (!report(result)) failed = true;
    }
    if (testOutcome && testOutcome.failed) failed = true;
    ok = !failed && !inconclusive;
  } finally {
    removeTempDirs();
  }
  // the process exit status. 0 = everything passed; 1 = a real check/test FAILED (the actionable
  // "the tree is red"); ADMISSION_EXIT_CODE = a phase could not run because the broker refused it a slot
  // -- never a pass, but distinguishable from a content failure, exactly as tools/test-browser-release.js:783
  // and tools/lint-parallel.js:1449 already spell it. When BOTH happen a real failure wins: a masked red is
  // worse than a mislabelled one, and the codebase's own three-valued verdict does the same
  // (tools/test-process-launcher.js:3967: FAIL wins over INCONCLUSIVE).
  const exitCode = !failed && inconclusive ? ADMISSION_EXIT_CODE : ok ? 0 : 1;
  const verdict = ok ? 'PASS' : !failed && inconclusive ? 'INCONCLUSIVE' : 'FAIL';
  // Part 1: the ONE selection record. Written after the verdict is fixed (so it can never gate the
  // run) and never allowed to change the exit code (writeSelectionRecord swallows its own failure).
  // `exit` carries the process exit code above, so a record for an admission-expired run reads
  // `exit: 3` -- not a false `1` -- and an INCONCLUSIVE row is not named in `failed` (it did not run).
  writeSelectionRecord({
    root,
    opts,
    ok,
    exitCode,
    wallMs: Date.now() - mainStarted,
    phasesMs,
    testOutcome,
    failedChecks: checkResults.filter((row) => row.killed || (row.code !== 0 && !isInconclusiveResult(row))).map((row) => row.name),
    ranChecks: checks.map((check) => check.name),
  });

  if (opts.json) {
    const summary = {
      version: 1,
      root,
      base: opts.base,
      mode: 'fast',
      checks: checks.map((check) => ({ name: check.name, argv: check.argv, cwd: check.cwd })),
      deferred: testOutcome.deferred,
      verdict,
    };
    try {
      fs.writeFileSync(opts.json, `${JSON.stringify(summary, null, 2)}\n`);
    } catch (error) {
      console.error(`[pre-commit] fast: could not write the summary to ${opts.json}: ${error.message}`);
    }
  }

  if (ok) {
    console.log('[pre-commit] fast: all checks passed (the post-merge verifier runs the full suite)');
    return 0;
  }
  if (!failed && inconclusive) {
    // nothing FAILED, but at least one phase was refused admission and never ran. that is
    // never a pass, so the commit is still refused -- with the broker's own code, not a content FAIL, so
    // a reader (and tools/pre-commit-hook.sh's `rc -ne 0` branch, which prints its own line) can tell "the
    // tree is red" from "the host could not judge the tree".
    console.error(`[pre-commit] fast: no check failed, but a phase was INCONCLUSIVE (rc=${ADMISSION_EXIT_CODE}, broker admission expiry) — the tree was not judged; the post-merge verifier runs the full suite`);
    return exitCode;
  }
  console.error('[pre-commit] fast: a fast check failed above');
  return exitCode;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`[pre-commit] fast: ${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULTS,
  USAGE,
  GATE_INVOCATION_PHASE,
  CHECK_PHASES,
  DEFERRED_RECORD_CAP,
  precommitPhases,
  parseArgs,
  buildChecks,
  chainEntries,
  chainListsScript,
  columnClassesInputSpecs,
  needsColumnClassesCheck,
  chunkFiles,
  runnerFor,
  prepareRootInvocation,
  rootRunnerArgv,
  selectFocusedTests,
  groupByRunner,
  runCheck,
  report,
  isInconclusiveResult,
  ADMISSION_EXIT_CODE,
  chainRows,
  splitChainRows,
  runChecksPool,
  runTestsPhase,
  executeTests,
  gitOut,
  resolveSelectionCommonDir,
  selectionRecordFile,
  pruneSelectionRecords,
  buildSelectionRecord,
  writeSelectionRecord,
  main,
};

#!/usr/bin/env node
'use strict';

// Deterministic planner: it selects only from declared/static evidence. Any unknown
// executable input, scan error, dynamic edge, or graph truncation becomes a visible
// conservative component fallback; timing data is deliberately never read here.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const graphLib = require('./test-impact-graph');
const os = require('node:os');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const REPO_ROOT = path.resolve(__dirname, '..');
// The ONE repository layout table (tools/lib-repo-layout.js): the planner, the plan consumer
// and every plan reader require the same module, so no directory name is ever written a
// second time here. PROJECT_DIRS is that table's inverse for THIS checkout -- the CTM
// package sits at its tools path here and at packages/ctm/ in the OSS export -- and every
// directory literal the planner needs below is built from it.
const {
  projectDirs, layoutFor, projectFor: layoutProjectFor, componentFor: layoutComponentFor,
  projectLockfiles,
} = require('./lib-repo-layout');
// Declared path ownership. The
// resolver reads `<root>/.ctm.json` `.planning.ownership[]` and never returns null -- an undeclared
// path resolves to its own component, which is what makes ownership checkable.
const {
  resolveOwnership, planOwnershipDeclared, readOwnershipDeclarations, PLAN_OWNERSHIP_DECLARED_DEFAULT,
} = require('./lib-plan-ownership');
// The obligation the planner records for a declared `phase:<name>` owner: a named gate phase owns the
// file, so no test row is manufactured for it. One spelling, read by the plan consumers below.
const OWNERSHIP_CONTRACT_ID = 'planning.ownership';
const OWNERSHIP_OBLIGATION_KIND = 'unowned-path';
const PROJECT_DIRS = projectDirs(REPO_ROOT);
const regexEscape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The directories that carry a tests/.deflake or tests/quarantine.json ledger, in the planner's
// canonical order. '' is the REPOSITORY ROOT: tests/quarantine.json at the root is a real, active
// ledger whose entries name real root-tier tests, and tests/.deflake/ at the root is where
// tools/deflake.sh writes its evidence logs -- neither lives inside a project directory, and a root
// entry the planner cannot see is a root-tier test the fast path cannot quarantine.
//
// This widens to EVERY project this tree's layout table carries, not just the two that
// hold an entry today. Each project's gate phase runs with that project's own directory as cwd (see
// PROJECTS below), so its runner resolves `<project>/tests/quarantine.json` and its evidence lands in
// `<project>/tests/.deflake/`: a project missing from this list is a project whose quarantine entry
// the planner reports as an unmapped input and whose deflake evidence it calls a production input --
// the same class of gap that was closed at the root. Derived from the layout table (projectDirs()), never
// typed: a directory name is true in one tree and stale in the other, and a workspace the table does
// not name (for example docs/site/) is deliberately absent. The deflake-log pattern and the
// quarantine-ledger lookup both read it; the changed tests-slow pattern is its own list (below).
const LEDGER_DIRS = Object.freeze(['', ...Object.values(PROJECT_DIRS)]);
// A ledger directory is the repository root when it is the EMPTY STRING, so a naive `${dir}/x`
// would spell the absolute-looking `/x` and match nothing. The one join below owns both spellings:
// 'tests/quarantine.json' at the root, '<project>/tests/quarantine.json' in a project.
const ledgerPath = (dir, rest) => (dir ? `${dir}/${rest}` : rest);
// The regex prefix of each ledger directory, root included: '' at the root, '<dir>/' otherwise.
const LEDGER_DIR_PREFIX = LEDGER_DIRS.map((dir) => regexEscape(dir ? `${dir}/` : ''));
// PLAN_VERSION (the legacy plan contract) is imported from the canonical consumer below:
// the planner must not re-implement a plan-version literal the readers validate against.
// Exact, non-glob list. A changed path equal to one of these (or under a trailing-slash entry)
// is a broad planner uncertainty with a printed reason. Nothing else is broad by class.
const GATE_INFRASTRUCTURE_PATHS = Object.freeze([
  'tools/test-gate.sh', 'tools/lib-test-gate-classes.sh', 'tools/lib-test-gate-summary.sh',
  'tools/test-plan.js', 'tools/test-impact-graph.js', 'tools/test-impact-graph-cache.js', 'tools/test-input-digest.js',
  'tools/test-runner-adapter.js', 'tools/test-process-launcher.js', 'tools/test-process-registry.js',
  'tools/test-runner-adapter/', 'tools/test-process-launcher/',
  'tools/lib-test-env.js', 'tools/with-test-slots.js', 'tools/test-slot-broker.js',
  'tools/test-admission-policy.js', 'tools/test-resource-scheduler.js', 'tools/test-result-cache.js',
  'tools/curated-browser-membership.js', 'tools/test-browser-selection.js', 'tools/test-browser-selection-rerun.js',
  'tools/test-render-lane.js',
  // The one shared layout module is gate infrastructure too: a change to it moves every
  // project directory the plan names, so the gate must never narrow on it.
  'tools/lib-repo-layout.js',
  'tests/test-contracts.json', 'tests/dynamic-requires.json',
  // The ROOT lockfile is the one lockfile that stays broad, and it is the ONLY lockfile here: it is
  // not one project's install. In a tree that declares workspaces (the OSS export) npm hoists every
  // workspace into this single file, so no project id answers for it and the gate must never narrow
  // on it -- a change to it keeps the whole legacy phase list, exactly like the gate scripts above.
  //
  // The PER-PROJECT lockfiles are NOT here (they used to be, via a spread beside this line). Each of
  // them is a build input for exactly ONE project's install, so it selects that project's own lane
  // through PROJECT_LOCKFILES below instead of the whole repository: a one-line edit to
  // `<project>/package-lock.json` used to plan and run every project's suite. Decided by the LAYOUT
  // (never by whether the file exists right now), so deleting a per-project lockfile in a tree that
  // carries one is still classified; in a tree that declares workspaces (the OSS export) npm hoists
  // every install into the single ROOT lockfile, so no per-project path is ever changed there and the
  // root entry above is the whole story for that tree.
  'package-lock.json',
]);
const isGateInfrastructure = (file) => GATE_INFRASTRUCTURE_PATHS.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
// Per-project npm lockfile -> the project whose install it pins (tools/lib-repo-layout.js#projectLockfiles).
// Read once, from the ONE layout table: the export's `packages/ctm` and this checkout's own directory
// resolve to the same project id, and no directory name is written here.
const PROJECT_LOCKFILES = projectLockfiles(REPO_ROOT);
const BASE_GRAPH_CACHE_VERSION = 2;
// project id -> its test-tier directories beneath the project directory ('' is the project
// directory itself) and the lane command that runs them. Structure only: every DIRECTORY
// comes from PROJECT_DIRS, so the export's `cd packages/ctm && …` is the same entry as this
// checkout's own CTM directory.
const PROJECT_TIERS = Object.freeze({
  'shared-storage': ['tests', 'tests-integration', 'storage/tests', 'storage/tests-integration'],
  ctm: ['tests', 'tests-integration', 'tests-e2e'],
  'memda': ['tests', 'tests-integration', 'tests-e2e'],
  'create-memda': [''],
  'ctm-relay': ['tests'],
  // The data migrator's suite, this tree's own project (`packages/installer/tests`; the export carries the
  // same files under its `create-memda` project, whose directory IS that package there).
  //
  // `tests-integration` is the migrator's heavyweight tier -- the same directory-to-tier convention
  // the other projects use. `migrate-big-file-e2e.test.js` (a 2.1 GiB synthetic-home rehearsal that
  // writes ~6.8 GiB across its cases) lives there, so its per-file budget is the integration tier's
  // 300 s instead of the unit tier's 60 s. Without this root the moved file would be in NO project's
  // roots and the gate would silently stop selecting it for installer changes.
  installer: ['tests', 'tests-integration'],
  // The relay PLUGIN project, this tree's own: the export carries no directory for it, so no
  // destination resolves the id. It belongs in the impact-graph roots too (`buildPlan`), so a change
  // to it resolves to its own tests rather than the declared row's component lane.
  'relay-plugin': ['tests', 'tests-integration', 'tests-e2e'],
});
const PROJECT_COMMANDS = Object.freeze({
  'shared-storage': () => 'node tools/with-test-slots.js -- node --test',
  ctm: (dir) => `cd ${dir} && node bin/run-test-suite.js`,
  'memda': (dir) => `cd ${dir} && node tests/run-hermetic.js`,
  'create-memda': (dir) => `cd ${dir} && npm test`,
  'ctm-relay': (dir) => `cd ${dir} && node ../bin/with-test-slots.js -- node --test`,
  // Not a `npm test` lane: the migrator's package script routes through its own bin/run-tools.js
  // and globs one root, while the plan names files individually. Its files are plain
  // `node --test` files, so it runs exactly like ctm-relay's lane, from its own directory
  // (tools/with-test-slots.js injects the granted `--test-concurrency`, as for every other project).
  installer: (dir) => `cd ${dir} && node ../bin/with-test-slots.js -- node --test`,
  // A workspace package's lane. Its own `npm test` runs its `tests/run.js` wrapper over the WHOLE
  // suite, which would discard the planner's per-file narrowing; its files are plain `node --test`
  // files, so it runs exactly like the installer/ctm-relay lanes, from its own directory. The
  // script path is `../../bin/...` because the project directory is TWO segments deep
  // (`plugins/relay`), unlike every other project here.
  'relay-plugin': (dir) => `cd ${dir} && node ../../bin/with-test-slots.js -- node --test`,
});
// This entry added ctm-relay's own
// suite: before that entry, the relay package's tests/*.test.js were in no project's
// roots, so the gate never ran them. Not a `npm test` lane -- the relay package has no
// test script and its files are plain `node --test` files. The installer entry (the data
// migrator's own suite) was added the same way and for the same reason: `packages/installer/tests/`
// belonged to no project's roots here, so the gate never ran it. (In the export it already
// runs -- those files ARE that tree's `create-memda` project -- so the entry is absent
// there, not missing.)
function buildProjects(dirs) {
  const rows = [{ id: 'root', roots: ['tests', 'tests-integration'], command: 'node tools/with-test-slots.js -- node --test', lane: 'root' }];
  for (const id of ['shared-storage', 'ctm', 'memda', 'create-memda', 'ctm-relay', 'installer', 'relay-plugin']) {
    const dir = dirs[id];
    if (!dir) continue; // this tree does not carry that package (the export drops two of them)
    rows.push({ id, roots: PROJECT_TIERS[id].map((tier) => (tier ? `${dir}/${tier}` : dir)), command: PROJECT_COMMANDS[id](dir), lane: id });
  }
  if (dirs.ctm) rows.push({ id: 'browser', roots: [`${dirs.ctm}/tests/rendering`], command: `cd ${dirs.ctm} && npm run test:render`, lane: 'browser' });
  return rows;
}
// The project table for a tree: the plan's own `inventories` field for THIS checkout, and
// the same rows (packages/ctm, packages/agent, ...) when handed the OSS export's root.
const projectsFor = (root = REPO_ROOT) => buildProjects(projectDirs(root));
const PROJECTS = Object.freeze(projectsFor(REPO_ROOT));

// The glob matcher is shared with tools/test-impact-graph.js's declared-site
// validation (tests/dynamic-requires.json `resolves` globs) so the two never drift.
const { globRe } = graphLib;
function matches(file, patterns) { return patterns.some((pattern) => globRe(pattern).test(file)); }
// Semantic input ownership: a lint-only data input is owned by a G0 lint phase,
// never by a fictitious Node test owner. The typed declaration grammar and the plan-version
// constants live in the canonical consumer module; this planner never re-implements them.
const { validateOwnsPhase, PHASE_AWARE_PLAN_VERSION, LEGACY_PLAN_VERSION: PLAN_VERSION } = require('./test-plan-consumer');
// The planner's shared Git metadata seam reads whole listings
// (`ls-tree -r -z`, `ls-files --others`, `diff --name-status -z`, `show`). Node's
// spawnSync default of 1 MiB is smaller than this repository's own tracked tree, so a
// legitimate listing refused with ENOBUFS and the caller failed closed to broad coverage.
// This is the repository's already-reviewed metadata envelope (tools/deflake-source-snapshot.js:
// 15-22), not a limit on user content. Arguments, the synchronous Buffer return, the error
// check/order and every caller-specific fallback class are unchanged.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
function git(args, cwd = REPO_ROOT) {
  const result = spawnSync('git', args, { cwd, encoding: 'buffer', maxBuffer: GIT_MAX_BUFFER });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.error?.message || result.stderr?.toString() || `exit ${result.status}`}`);
  return result.stdout;
}
function gitText(args, cwd = REPO_ROOT) { return git(args, cwd).toString('utf8'); }
function parseNameStatus(buffer) {
  const parts = buffer.toString('utf8').split('\0').filter(Boolean); const changes = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (/^[RC]/.test(status)) { const from = parts[i++]; const to = parts[i++]; changes.push({ status: status[0], from, to }); }
    else { const file = parts[i++]; changes.push({ status: status[0], from: status[0] === 'D' ? file : undefined, to: status[0] === 'D' ? undefined : file }); }
  }
  return changes;
}
function changedFiles({ base, target, mode, root = REPO_ROOT }) {
  // The gate diffs the tree once. `${base}...HEAD` (three-dot: merge-base(base,
  // HEAD)..HEAD) is provably empty whenever base === 'HEAD' (merge-base(HEAD,HEAD) ===
  // HEAD), so --commit's worktree-mode plan (base='HEAD') skips this call entirely
  // instead of running it and discarding an always-empty result.
  const all = base === 'HEAD' ? [] : parseNameStatus(git(['diff', '--name-status', '-z', `${base}...HEAD`], root));
  if (mode === 'worktree') {
    all.push(...parseNameStatus(git(['diff', '--name-status', '-z', 'HEAD'], root)));
    for (const file of git(['ls-files', '--others', '--exclude-standard', '-z'], root).toString('utf8').split('\0').filter(Boolean)) all.push({ status: 'A', to: file });
  }
  const seen = new Set(); return all.filter((c) => { const key = `${c.status}\0${c.from || ''}\0${c.to || ''}`; if (seen.has(key)) return false; seen.add(key); return true; });
}
// The declaration files, in load order. tests/test-contracts.json is the PUBLIC file: it
// travels to the OSS export, so every owner it names must travel with it.
// tests/test-contracts.personal.json is the COMPANION: the contracts whose owner tests are not
// exported, kept beside the public file so a declaration and the owners it names are always
// in the same repository (design rule: fix it at the source, never patch the
// export). The companion is OPTIONAL -- a tree that does not carry it
// simply has the contracts the public file declares.
const PUBLIC_CONTRACTS_FILE = 'tests/test-contracts.json';
const COMPANION_CONTRACTS_FILE = 'tests/test-contracts.personal.json';
function loadContracts(root = REPO_ROOT) {
  const contracts = [];
  const declaredIn = new Map();
  for (const file of [PUBLIC_CONTRACTS_FILE, COMPANION_CONTRACTS_FILE]) {
    const absolute = path.join(root, file);
    // Only the companion may be missing: the public declaration is this reader's contract.
    if (file === COMPANION_CONTRACTS_FILE && !fs.existsSync(absolute)) continue;
    const raw = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    if (raw.version !== 1 || !Array.isArray(raw.contracts)) throw new Error(`${file} must contain version: 1 and contracts[]`);
    for (const c of raw.contracts) if (!c.id || !c.component || !Array.isArray(c.inputs) || !Array.isArray(c.tests) || !c.lane || !c.command) throw new Error(`invalid test contract ${c.id || '<unknown>'}`);
    for (const c of raw.contracts) {
      // One id, one declaration: two files claiming it would leave a plan reason
      // ambiguous about which record selected the owner.
      if (declaredIn.has(c.id)) throw new Error(`duplicate test contract ${c.id}: declared in both ${declaredIn.get(c.id)} and ${file}`);
      declaredIn.set(c.id, file);
    }
    contracts.push(...raw.contracts);
  }
  for (const c of contracts) if (Object.hasOwn(c, 'ownsPhase')) validateOwnsPhase(c);
  for (const contract of contracts) require('./curated-browser-membership').validateRepairCoverage(contract);
  for (const contract of contracts.filter(c => Object.hasOwn(c, 'repairCoverage'))) {
    if (contracts.filter(c => c.id === contract.id).length !== 1) throw new Error(`ambiguous duplicate repairCoverage owner ${contract.id}`);
  }
  return contracts;
}
function inventory(root = REPO_ROOT) {
  // ONE discovery listing for the whole inventory. This used to be
  // 22 separate graphLib.listRootFiles calls -- discoverTestFiles' eight tier
  // directories plus one per configured project root -- and every one of them ran
  // its own `git rev-parse --show-toplevel` and `git ls-files` over the same tree.
  // The directory set, the per-directory predicates and the dedup/filter/sort
  // below are unchanged; the listing is simply taken once for every directory and
  // partitioned in memory. Still a FRESH listing per call, never cached across
  // buildPlan calls: the working tree can change between plans.
  const discoveryRoots = graphLib.testDiscoveryRoots();
  const projectRoots = projectsFor(root).flatMap((project) => project.roots);
  const listing = graphLib.listFilesByRoot(root, [...new Set([...discoveryRoots, ...projectRoots])]);
  const found = graphLib.discoverTestFiles(root, undefined, { byRoot: listing });
  const rootTests = [];
  for (const rootDir of projectRoots) {
    for (const f of listing.get(rootDir)) if (/\.(test|spec)\.js$/.test(f.relPath)) rootTests.push(f.relPath);
  }
  return [...new Set([...found, ...rootTests])]
    .filter((file) => !file.includes('/tests-slow/') && !file.startsWith('tests/fixtures/'))
    .sort();
}
// The project a changed path belongs to: the shared layout table, never a literal. The
// optional root is the tree the PATH is relative to -- the planner's own checkout by
// default (so every existing one-argument call site is unchanged), the OSS export's root
// when a caller classifies an exported path.
const projectFor = (file, root = REPO_ROOT) => layoutProjectFor(file, layoutFor(root));
// Deflake evidence is observational metadata produced by tools/deflake.sh. Keep it
// in planner inputs so known graph readers and explicit contracts still select
// their owners, but do not mistake these exact project-local logs for production
// inputs that need an unknown-input fallback or self-dynamic component widening.
const DEFLAKE_LOG_RE = new RegExp(`^(?:${LEDGER_DIR_PREFIX.join('|')})tests/\\.deflake/[^/]+\\.log$`);
function isDeflakeEvidenceLog(file) {
  return DEFLAKE_LOG_RE.test(file);
}
const QUARANTINE_LEDGERS = new Map(LEDGER_DIRS.map((dir) => [ledgerPath(dir, 'tests/quarantine.json'), dir]));
// The ledger's DIRECTORY: '' for the repository-root ledger, so this value is never a truthiness
// test -- ask isQuarantineLedger() whether a path is a ledger, and use this value only to spell the
// paths derived from it (changedQuarantineOwners).
function quarantineLedgerProject(file) {
  return QUARANTINE_LEDGERS.has(file) ? QUARANTINE_LEDGERS.get(file) : null;
}
function isQuarantineLedger(file) {
  return QUARANTINE_LEDGERS.has(file);
}
function readQuarantineEntries(root, file, ref, { allowDuplicates = false } = {}) {
  let raw;
  if (ref) raw = git(['show', `${ref}:${file}`], root).toString('utf8');
  else {
    const absolute = path.join(root, file);
    if (!fs.lstatSync(absolute).isFile()) throw new Error('ledger target is not a regular file');
    raw = fs.readFileSync(absolute, 'utf8');
  }
  const data = JSON.parse(raw);
  if (!data || Object.keys(data).length !== 1 || !Object.hasOwn(data, 'entries')) throw new Error('unsupported ledger top-level shape');
  const validated = require('./quarantine-lib').validateQuarantine(data);
  const entries = new Map();
  for (const entry of [...validated.entries, ...validated.expired]) {
    const key = require('./quarantine-lib').quarantineKey(entry.file, entry.test);
    if (entries.has(key) && !allowDuplicates) throw new Error(`duplicate ledger entry ${entry.file} :: ${entry.test}`);
    const group = entries.get(key) || [];
    group.push(entry);
    entries.set(key, group);
  }
  return entries;
}
function changedQuarantineOwners({ root, file, changes, base, targetOid, mode, tests }) {
  const project = quarantineLedgerProject(file);
  if (changes.some((change) => (change.from === file || change.to === file) && (change.status === 'D' || change.status === 'R'))) {
    throw new Error('ledger deletion or rename has no supported target');
  }
  const baseRef = gitText(['merge-base', base, 'HEAD'], root).trim();
  const added = changes.some((change) => change.status === 'A' && change.to === file);
  // A legacy duplicate in the base may be repaired, but a duplicate in the
  // target remains uncertain. Preserve every old record while comparing so a
  // shadowed entry's removal still selects its owning test.
  const before = added ? new Map() : readQuarantineEntries(root, file, baseRef, { allowDuplicates: true });
  const after = readQuarantineEntries(root, file, mode === 'worktree' ? null : targetOid || 'HEAD');
  const owners = new Set();
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const oldEntries = before.get(key) || []; const newEntries = after.get(key) || [];
    if (isDeepStrictEqual(oldEntries, newEntries)) continue;
    for (const entry of [...oldEntries, ...newEntries]) {
      const relative = entry.file;
      if (path.isAbsolute(relative) || relative.startsWith('/') || relative.split('/').includes('..') || relative.includes('\\')) {
        throw new Error(`invalid project-relative test path ${relative}`);
      }
      const owner = ledgerPath(project, relative);
      // The owner is the test in the same project as the ledger: `project` is the ledger's
      // directory ('' at the repository root), so its project id comes from the same table (never a
      // literal pair) -- read from the LEDGER PATH itself, because `${project}/` would be the bare
      // '/' at the root and would not describe the ledger at all.
      if (!tests.includes(owner) || projectFor(owner) !== projectFor(file)) {
        throw new Error(`ledger entry does not name a discovered project test: ${owner}`);
      }
      owners.add(owner);
    }
  }
  return owners;
}

// Mirrors tools/lib-test-gate-classes.sh's classify_one_path
// exactly (same class names, same first-match-wins order) so the shell can consume
// `classes` from the plan instead of re-diffing the tree itself. Kept as a hand
// port (not a shared source) because one side is bash and the other Node; the
// class-name set is small and stable -- test-gate-classes.test.js and this file's
// own tests both assert on it, so drift shows as a red test on either side.
const CLASS_ORDER = Object.freeze(['docs', 'tests', 'lint-config', 'infra', 'public', 'ctm-src', 'memda-src', 'shared-src', 'other']);
// The directory that carries this planner and tools/lib-repo-layout.js: `tools/` in this checkout,
// `tools/` in the OSS export (routing.json maps `tools/` -> `tools/`). Derived from this module's own
// location -- never written down a second time -- because the export only maps literal paths: a
// written-down `tools/` prefix would classify every exported `tools/test-*.js` as `other` and every
// `tools/**` file as `shared-src`, while `tools/lint-parallel.js` (a literal) kept its `infra` class.
const TOOLING_DIR = path.relative(REPO_ROOT, __dirname).split(path.sep).join('/');
// `dirs` is the project-directory table (tools/lib-repo-layout.js#projectDirs) of the tree
// the path is relative to; the caller's own checkout by default, so the class of an
// exported `packages/ctm/public/a.js` is `public` only when the export root is passed.
function classifyOnePath(p, dirs = PROJECT_DIRS) {
  if (p.includes('/docs/') || p.startsWith('docs/') || /\.md$/.test(p) || p === 'MEMORY.md') return 'docs';
  if (p.startsWith(`${TOOLING_DIR}/test-`) || p.startsWith(`${TOOLING_DIR}/lib-test-`)
    || p.startsWith(`${TOOLING_DIR}/pre-commit-`) || p.startsWith(`${TOOLING_DIR}/pre-push-`)
    || p === `${TOOLING_DIR}/lint-parallel.js` || p === `${TOOLING_DIR}/classify-test-groups.js`
    || p.startsWith(`${TOOLING_DIR}/flaky-`)
    || p.endsWith('/tests/test-groups.json') || p === 'package.json' || p.endsWith('/package.json')) return 'infra';
  if (p.includes('/tests/') || p.includes('/tests-integration/') || p.includes('/tests-e2e/') || p.includes('/tests-slow/') || p.startsWith('tests/') || p.startsWith('tests-integration/')) return 'tests';
  if (p.includes('/lint/') || (p.startsWith(`${TOOLING_DIR}/`) && p.endsWith('-lint.js')) || p.startsWith('lint/')) return 'lint-config';
  if (p.startsWith(`${dirs.ctm}/public/`)) return 'public';
  if (p.startsWith(`${dirs.ctm}/`)) return 'ctm-src';
  if (p.startsWith(`${dirs['memda']}/`)) return 'memda-src';
  if (p.startsWith(`${dirs['shared-storage']}/`) || p.startsWith(`${TOOLING_DIR}/`)) return 'shared-src';
  return 'other';
}
function isObservationalChangeSet(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return false;
  for (const change of changes) {
    if (!change || typeof change !== 'object' || Array.isArray(change)) return false;
    const paths = [change.from, change.to].filter((value) => value != null);
    if (!(paths.length > 0 && paths.every((file) => typeof file === 'string'
      && file.length > 0
      && (isDeflakeEvidenceLog(file) || classifyOnePath(file) === 'docs')))) return false;
  }
  return true;
}
// The commit gate runs the tests-slow file it edits. The
// inventory() filter below still keeps the opt-in tier out of every wildcard /
// reverse-dependency selection; naming the changed file IS the opt-in
// (Bazel `manual`: excluded from expansion, run when named).
//
// Its own list, deliberately NARROWER than LEDGER_DIRS: a slow tier exists only where a runner
// reads one -- `bin/run-test-suite.js --slow` (ctm), `packages/agent/tests/run-hermetic.js --slow`, and the
// repository root's own tests-slow/ (tools/test-gate.sh root-selected). Every other project's
// tests-slow tree stays out because no gate phase runs it, which is what
// tests-integration/test-gate-classes.test/init/01.js pins (packages/installer/tests-slow/
// three.test.js is NOT selected). Reading LEDGER_DIRS here would silently select it.
const SLOW_TEST_DIRS = Object.freeze(['', PROJECT_DIRS.ctm, PROJECT_DIRS['memda']].filter((dir) => dir !== undefined));
const SLOW_TEST_DIR_PREFIX = SLOW_TEST_DIRS.map((dir) => regexEscape(dir ? `${dir}/` : ''));
const CHANGED_SLOW_TEST_RE = new RegExp(`^(?:${SLOW_TEST_DIR_PREFIX.join('|')})tests-slow/.+\\.test\\.js$`);
function changedSlowTestFiles(changes) {
  const files = new Set();
  for (const change of Array.isArray(changes) ? changes : []) {
    if (!change || typeof change !== 'object' || Array.isArray(change)) continue;
    // 'D' has no target-side file to run; 'R' resolves through `to` (the new path),
    // exactly like parseNameStatus records it.
    if (change.status === 'D') continue;
    const file = change.to || change.from;
    if (typeof file === 'string' && CHANGED_SLOW_TEST_RE.test(file)) files.add(file);
  }
  return [...files].sort();
}
function computeClasses(changes) {
  const present = new Set();
  for (const c of changes) { const file = c.to || c.from; if (file) present.add(classifyOnePath(file)); }
  return CLASS_ORDER.filter((cls) => present.has(cls));
}
const componentFor = (file, root = REPO_ROOT) => layoutComponentFor(file, layoutFor(root));
// ── The two unowned states, named
//
// The planner had two opposite failure modes for a changed file it could not place, and both are
// decided by the two helpers below.
//
// LOUD. A `.js/.cjs/.mjs` with no graph node (the file is outside every graph root, or the
// graph never saw it) used to fall through to the repo-wide broad fallback: it selected nothing
// itself and scheduled every lane in the repository. It now resolves through the DECLARED ownership
// table (`.ctm.json` `.planning.ownership[]`, tools/lib-plan-ownership.js) and, absent a declaration,
// to the file's own component -- never to the repository.
//
// SILENT. A file inside a graph root that the graph PARSED but for which it found NO inbound
// require/read/exec edge produced no uncertainty row at all: `!graph.edges.has(file)` is false for it
// (tools/test-impact-graph.js#assembleGraphFromRecords seeds every scanned file into edges/reverse), so
// neither predicate fired and the change was unowned without saying so. `zeroInboundEdges` names that
// state from the graph's own evidence: reverse.get(file) is an EMPTY SET for such a file, while
// readReverse/execReverse carry no key at all.
function zeroInboundEdges(graph, file) {
  return graph.edges.has(file) && !(graph.reverse.get(file)?.size)
    && !(graph.readReverse?.get(file)?.size) && !(graph.execReverse?.get(file)?.size);
}

// unownedPathOutcome(file, root) -> { row, uncertainty | obligation | ignored }
// The consultation for one unowned input: `row` is always recorded in the plan's `ownership[]`
// audit surface (one row per input), and exactly one of the three consequences applies --
// an `unowned-path` component fallback, a gate-phase obligation (no test row is manufactured for a
// phase-owned path), or a declared-ignored row (printed, nothing selected for the file).
function unownedPathOutcome(file, root) {
  const ownership = resolveOwnership(file, root);
  const row = { file, owns: ownership.owns, source: ownership.source, rule: ownership.rule };
  if (ownership.owns === 'ignore') {
    const declared = readOwnershipDeclarations(root).find((entry) => entry.glob === ownership.rule);
    return { row, ignored: { file, rule: ownership.rule, reason: declared.reason } };
  }
  if (ownership.owns.startsWith('phase:')) {
    return { row, obligation: { file, contractId: OWNERSHIP_CONTRACT_ID, phase: ownership.owns.slice('phase:'.length), kind: OWNERSHIP_OBLIGATION_KIND } };
  }
  return { row, uncertainty: { file, reason: 'unowned-path', fallback: 'component', component: ownership.owns.slice('project:'.length) } };
}

function mergeGraphs(...graphs) {
  const merged = { edges: new Map(), reverse: new Map(), dynamicCounts: new Map(), rawDynamicCounts: new Map(), scanErrors: new Map(), readEdges: new Map(), readReverse: new Map(), execEdges: new Map(), execReverse: new Map() };
  for (const graph of graphs.filter(Boolean)) {
    for (const node of new Set([...graph.edges.keys(), ...graph.reverse.keys()])) {
      if (!merged.edges.has(node)) merged.edges.set(node, new Set());
      if (!merged.reverse.has(node)) merged.reverse.set(node, new Set());
    }
    for (const [from, tos] of graph.edges) for (const to of tos) {
      if (!merged.edges.has(from)) merged.edges.set(from, new Set());
      if (!merged.reverse.has(from)) merged.reverse.set(from, new Set());
      if (!merged.edges.has(to)) merged.edges.set(to, new Set());
      if (!merged.reverse.has(to)) merged.reverse.set(to, new Set());
      merged.edges.get(from).add(to); merged.reverse.get(to).add(from);
    }
    // Text-read edges are a SEPARATE terminal map -- merged the
    // same way as require edges, but kept apart so the base/target merge
    // never lets a read edge become transitively followable.
    for (const [from, tos] of graph.readEdges || []) for (const to of tos) {
      if (!merged.readEdges.has(from)) merged.readEdges.set(from, new Set());
      if (!merged.readReverse.has(to)) merged.readReverse.set(to, new Set());
      merged.readEdges.get(from).add(to); merged.readReverse.get(to).add(from);
    }
    for (const [from, tos] of graph.execEdges || []) for (const to of tos) {
      if (!merged.execEdges.has(from)) merged.execEdges.set(from, new Set());
      if (!merged.execReverse.has(to)) merged.execReverse.set(to, new Set());
      merged.execEdges.get(from).add(to); merged.execReverse.get(to).add(from);
    }
    for (const [file, count] of graph.dynamicCounts || []) merged.dynamicCounts.set(file, Math.max(count, merged.dynamicCounts.get(file) || 0));
    for (const [file, count] of graph.rawDynamicCounts || graph.dynamicCounts || []) merged.rawDynamicCounts.set(file, Math.max(count, merged.rawDynamicCounts.get(file) || 0));
    for (const [file, error] of graph.scanErrors || []) merged.scanErrors.set(file, error);
  }
  return merged;
}
function cachePathForBase(tree, roots = []) {
  const identity = JSON.stringify({ tree, roots: [...roots].sort() });
  // HOST-shared base-graph cache, in the ONE directory the impact-graph
  // cache also uses (graphLib.impactCacheDir() -- already required here, so no new require
  // for the fixture copy lists / tools/test-broker-protocol.js REQUIRED_FILES). The scratch
  // materialization below is per-invocation temp and deliberately stays on os.tmpdir(),
  // which a runner child now points inside its own run root.
  return path.join(graphLib.impactCacheDir(), `ctm-memda-impact-base-${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 20)}.json`);
}
function _readBatchHeader(fsImpl, fd, offset, name) {
  const header = Buffer.allocUnsafe(128);
  const read = fsImpl.readSync(fd, header, 0, header.length, offset);
  const end = header.subarray(0, Math.max(0, read)).indexOf(10);
  if (read <= 0 || end < 0) throw new Error('git cat-file returned truncated header for ' + name);
  const match = /^([0-9a-f]{40}|[0-9a-f]{64}) blob ([0-9]+)$/.exec(header.subarray(0, end).toString('utf8'));
  const size = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(size) || size < 0) throw new Error('git cat-file returned invalid blob for ' + name);
  return { object: match[1], size, nextOffset: offset + end + 1 };
}
function _copyBatchBlob(fsImpl, fd, offset, size, destination, buffer, name, object) {
  const hash = crypto.createHash(object.length === 40 ? 'sha1' : 'sha256').update(`blob ${size}\0`);
  const output = fsImpl.openSync(destination, 'w');
  let copied = 0;
  try {
    while (copied < size) {
      const wanted = Math.min(buffer.length, size - copied);
      const read = fsImpl.readSync(fd, buffer, 0, wanted, offset + copied);
      if (read !== wanted) throw new Error('git cat-file returned truncated blob for ' + name);
      hash.update(buffer.subarray(0, read));
      let written = 0;
      while (written < wanted) {
        const count = fsImpl.writeSync(output, buffer, written, wanted - written);
        if (!Number.isSafeInteger(count) || count <= 0 || count > wanted - written) throw new Error('git cat-file short write for ' + name);
        written += count;
      }
      copied += wanted;
    }
  } finally { fsImpl.closeSync(output); }
  if (hash.digest('hex') !== object) throw new Error('git cat-file returned mismatched blob hash for ' + name);
  return offset + size;
}
function isObjectRecord(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function isSafeHistoricalPath(name) {
  return typeof name === 'string' && name.length > 0 && !path.posix.isAbsolute(name)
    && !name.includes('\r') && !name.includes('\n') && !name.split('/').some((part) => part === '' || part === '.' || part === '..');
}
function historicalTreeEntries(root, tree) {
  const entries = [];
  for (const entry of git(['ls-tree', '-r', '-z', tree], root).toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(\d+) (\S+) ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/.exec(entry);
    if (!match) throw new Error('git ls-tree returned malformed leaf entry');
    const [, mode, type, object, name] = match;
    if (!isSafeHistoricalPath(name)) throw new Error('git ls-tree returned unsafe path: ' + JSON.stringify(name));
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error(`git ls-tree returned unsupported leaf ${mode} ${type}: ${name}`);
    entries.push({ name, object });
  }
  return entries;
}
function expectedHistoricalSources(entries, roots) {
  const expected = new Set();
  for (const { name } of entries) {
    for (const root of roots) {
      const normalizedRoot = path.posix.normalize(root || '.');
      const relativeToRoot = normalizedRoot === '.' ? name : name.startsWith(normalizedRoot + '/') ? name.slice(normalizedRoot.length + 1) : null;
      if (relativeToRoot == null) continue;
      if (graphLib.JS_EXTENSIONS.includes(path.extname(name)) && !graphLib.skipPath(relativeToRoot)) expected.add(name);
    }
  }
  return expected;
}
function validSerializedBaseGraph(graph, rawDynamicCounts, historicalPaths, expectedSources) {
  if (!isObjectRecord(graph) || !isObjectRecord(graph.edges) || !isObjectRecord(graph.dynamicCounts)
    || !isObjectRecord(graph.scanErrors) || !isObjectRecord(graph.readEdges) || !isObjectRecord(rawDynamicCounts)) return false;
  for (const deps of [...Object.values(graph.edges), ...Object.values(graph.readEdges)]) if (!Array.isArray(deps) || !deps.every((dep) => typeof dep === 'string')) return false;
  for (const count of [...Object.values(graph.dynamicCounts), ...Object.values(rawDynamicCounts)]) if (!Number.isSafeInteger(count) || count <= 0) return false;
  for (const [file, count] of Object.entries(graph.dynamicCounts)) if (!(rawDynamicCounts[file] >= count)) return false;
  if (!Object.values(graph.scanErrors).every((error) => typeof error === 'string')) return false;
  for (const source of expectedSources) if (!Object.hasOwn(graph.edges, source)) return false;
  for (const key of Object.keys(graph.edges)) if (!historicalPaths.has(key)) return false;
  for (const deps of Object.values(graph.edges)) if (!deps.every((dep) => historicalPaths.has(dep))) return false;
  for (const [source, targets] of Object.entries(graph.readEdges)) {
    if (!expectedSources.has(source) || !targets.every((target) => historicalPaths.has(target))) return false;
  }
  for (const key of [...Object.keys(graph.dynamicCounts), ...Object.keys(rawDynamicCounts), ...Object.keys(graph.scanErrors)]) if (!expectedSources.has(key)) return false;
  return true;
}
function baseGraph(root, base, roots, options = {}) {
  const tree = gitText(['rev-parse', base + '^{tree}'], root).trim();
  const cachePath = options.cachePath || cachePathForBase(tree, roots);
  const cacheUsable = Boolean(options.cachePath) || graphLib.prepareImpactCacheDir().ok;
  const cacheRoots = [...roots].sort();
  const entries = historicalTreeEntries(root, tree);
  const historicalPaths = new Set(entries.map(({ name }) => name));
  const expectedSources = expectedHistoricalSources(entries, roots);
  if (cacheUsable) try {
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (cached.version === BASE_GRAPH_CACHE_VERSION && cached.tree === tree
      && Array.isArray(cached.roots) && isDeepStrictEqual(cached.roots, cacheRoots)
      && cached.algorithmVersion === graphLib.GRAPH_ALGORITHM_VERSION
      && validSerializedBaseGraph(cached.graph, cached.rawDynamicCounts, historicalPaths, expectedSources)) {
      const graph = graphLib.deserializeGraph(cached.graph);
      graph.rawDynamicCounts = new Map(Object.entries(cached.rawDynamicCounts));
      return { graph, tree, cacheHit: true };
    }
  } catch { /* no valid immutable base cache */ }
  return withHistoricalMaterialization(root, tree, roots, entries, ({ graph }) => {
    const temporary = cachePath + '.' + process.pid + '.tmp';
    const rawDynamicCounts = Object.fromEntries(graph.rawDynamicCounts || []);
    if (!validSerializedBaseGraph(graphLib.serializeGraph(graph), rawDynamicCounts, historicalPaths, expectedSources)) throw new Error('historical graph has invalid cache shape');
    // The dedicated cache directory (graphLib.impactCacheDir(), created 0700) exists only
    // after a first write on a box -- create it here rather than relying on a flat host tmpdir.
    if (cacheUsable) {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify({ version: BASE_GRAPH_CACHE_VERSION, tree, roots: cacheRoots, algorithmVersion: graphLib.GRAPH_ALGORITHM_VERSION, graph: graphLib.serializeGraph(graph), rawDynamicCounts })); fs.renameSync(temporary, cachePath);
    }
    return { graph, tree, cacheHit: false };
  }, options, false);
}

// A source view always reparses a fresh private materialization. Graph-only base
// receipts cannot establish parsed-byte authority, even for the same tree/roots.
function withHistoricalSourceView(root, ref, roots, consume, options = {}) {
  if (typeof consume !== 'function') throw new TypeError('historical source view consume must be callable');
  if (!Array.isArray(roots) || !roots.every((scanRoot) => typeof scanRoot === 'string'
    && (scanRoot === '.' || isSafeHistoricalPath(scanRoot))
    && !scanRoot.includes('\\') && !scanRoot.includes('\0'))) throw new TypeError('invalid historical root configuration');
  const tree = gitText(['rev-parse', ref + '^{tree}'], root).trim();
  return withHistoricalMaterialization(root, tree, roots, historicalTreeEntries(root, tree), consume, options, true);
}

function withHistoricalMaterialization(root, tree, roots, entries, consume, options, requireAuthority) {
  const fsImpl = options.fsImpl || fs;
  const blobShaOf = new Map(entries.map(({ name, object }) => [name, object]));
  const expectedSources = expectedHistoricalSources(entries, roots);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-base-graph-'));
  let closed = false;
  try {
    const treeRoot = path.join(scratch, 'tree');
    const readText = (relativePath) => {
      if (closed) throw Object.assign(new Error('historical source view is closed'), { code: 'HISTORICAL_SOURCE_VIEW_CLOSED' });
      if (!isSafeHistoricalPath(relativePath) || relativePath.includes('\\') || relativePath.includes('\0') || !blobShaOf.has(relativePath)) throw new Error('invalid historical member path: ' + JSON.stringify(relativePath));
      if (!fsImpl.lstatSync(scratch).isDirectory() || !fsImpl.lstatSync(treeRoot).isDirectory()) throw new Error('historical source view has unsafe directory');
      let directory = treeRoot;
      for (const part of relativePath.split('/').slice(0, -1)) {
        directory = path.join(directory, part);
        if (!fsImpl.lstatSync(directory).isDirectory()) throw new Error('historical member has unsafe directory: ' + relativePath);
      }
      const file = path.join(treeRoot, relativePath);
      if (!fsImpl.lstatSync(file).isFile()) throw new Error('historical member is not a regular file: ' + relativePath);
      const bytes = fsImpl.readFileSync(file);
      const object = blobShaOf.get(relativePath);
      const actual = crypto.createHash(object.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (actual !== object) throw new Error('historical member blob hash changed: ' + relativePath);
      return bytes.toString('utf8');
    };
    fs.mkdirSync(treeRoot, { recursive: true });
    const spoolPath = path.join(scratch, 'cat-file.batch');
    const spoolFd = fs.openSync(spoolPath, 'w');
    let batch;
    try {
      const spawn = options.spawnSyncImpl || spawnSync;
      batch = spawn('git', ['cat-file', '--batch'], {
        cwd: root,
        input: Buffer.from(entries.map(({ object }) => object + '\n').join('')),
        stdio: ['pipe', spoolFd, 'pipe'],
        encoding: 'buffer',
        maxBuffer: 1024 * 1024,
      });
    } finally { fs.closeSync(spoolFd); }
    if (batch.error || batch.status !== 0) throw new Error('git cat-file --batch failed: ' + (batch.error?.message || batch.stderr?.toString() || batch.status));
    const input = fs.openSync(spoolPath, 'r');
    try {
      const totalBytes = fs.statSync(spoolPath).size;
      const chunkBytes = Math.max(1, Number(options.copyChunkBytes) || 64 * 1024);
      const bodyBuffer = Buffer.allocUnsafe(chunkBytes);
      let offset = 0;
      for (const { name, object } of entries) {
        const headerLine = _readBatchHeader(fsImpl, input, offset, name);
        const size = headerLine.size;
        if (size > totalBytes - headerLine.nextOffset - 1) throw new Error('git cat-file returned truncated blob for ' + name);
        if (headerLine.object !== object) throw new Error('git cat-file header does not match requested object for ' + name);
        const destination = path.join(treeRoot, name); fsImpl.mkdirSync(path.dirname(destination), { recursive: true });
        offset = _copyBatchBlob(fsImpl, input, headerLine.nextOffset, size, destination, bodyBuffer, name, object);
        const trailer = Buffer.allocUnsafe(1);
        if (fs.readSync(input, trailer, 0, 1, offset) !== 1 || trailer[0] !== 10) throw new Error('git cat-file returned truncated trailer for ' + name);
        offset += 1;
      }
      if (offset !== totalBytes) throw new Error('git cat-file returned trailing unread data');
    } finally { fs.closeSync(input); }
    const declaredPath = graphLib.DECLARED_SITES_RELPATH;
    if (blobShaOf.has(declaredPath)) readText(declaredPath);
    const declared = graphLib.loadDeclaredSites(treeRoot);
    for (const site of declared.sites) {
      if (!blobShaOf.has(site.file)) throw new Error(`historical declaration path is not in the immutable tree: ${site.file}`);
    }
    const { graph, sourceAuthority } = graphLib.loadOrBuildGraph(treeRoot, {
      roots,
      declared,
      cachePath: path.join(scratch, '.historical-parse-cache.json'),
      blobShaMapImpl: () => new Map(blobShaOf),
    });
    if (blobShaOf.has(declaredPath)) readText(declaredPath);
    if (requireAuthority) {
      if (!validSerializedBaseGraph(graphLib.serializeGraph(graph), Object.fromEntries(graph.rawDynamicCounts || []), new Set(blobShaOf.keys()), expectedSources)) throw new Error('historical graph has invalid inventory shape');
      if (sourceAuthority.root !== fs.realpathSync(treeRoot) || sourceAuthority.records.size !== expectedSources.size) throw new Error('historical source authority has foreign or missing records');
      for (const [file, record] of sourceAuthority.records) {
        if (!expectedSources.has(file) || record.blobSha !== blobShaOf.get(file)) throw new Error('historical source authority does not match immutable blob hash: ' + file);
      }
    }
    const result = consume({ tree, graph, sourceAuthority: { tree, roots: sourceAuthority.roots, records: sourceAuthority.records }, blobShaOf: new Map(blobShaOf), readText });
    if (result != null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') throw new TypeError('historical source view consume must be synchronous');
    return result;
  } finally {
    closed = true;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
// The uncertainty row ONE input earns from the graph's own evidence, ahead of the unmapped-input rule
// (`buildPlan`'s per-file loop, below): a gate script (infrastructure -- the whole legacy phase list
// stays), a per-project lockfile (ONE project's install), an executable the graph cannot reach, and a
// file the graph parsed but found no edge to at all. Returns the row to push, or null when none
// of them applies -- the caller then runs its unmapped-input branch itself.
function classifyInputUncertainty(file, { owners, generated, graph, ownershipDeclared, isTestFile }) {
  if (isGateInfrastructure(file)) return { file, reason: 'gate-infrastructure', fallback: 'broad' };
  // A per-project lockfile is a build INPUT for exactly one project's install, so it names that
  // project's lane (its own inventory) rather than the repository -- the same conservatism as
  // `zeroInbound`, scoped to the one component the path can actually break. The ROOT lockfile never
  // reaches here: it is gate infrastructure above, because it is not one project's install.
  const lockfileProject = PROJECT_LOCKFILES.get(file);
  if (lockfileProject) return { file, reason: 'lockfile', fallback: 'component', component: lockfileProject };
  // An executable (a script a test spawns rather than require()s) with ZERO
  // inbound edges of any kind -- require, source-text read, or exec
  // reference -- is invisible to the graph: no test can be reached from it.
  // That is never "not impacted"; the owning component's tests always run
  // (never the whole repo). Checked before the unmapped-input rule below.
  const executableUnreached = !generated && !owners.length && !isTestFile(file) && graphLib.isExecutablePath(file)
    && !(graph.reverse.get(file)?.size) && !(graph.readReverse?.get(file)?.size) && !(graph.execReverse?.get(file)?.size);
  if (executableUnreached) return { file, reason: 'executable-unreached', fallback: 'component', component: componentFor(file) };
  // Name the state instead of falling through both predicates (component, never broad).
  if (ownershipDeclared && !generated && !owners.length && !isTestFile(file) && zeroInboundEdges(graph, file)) {
    return { file, reason: 'zeroInbound', fallback: 'component', component: componentFor(file) };
  }
  return null;
}
// The CHAINED plan base's forced-include
// list, handed over by tools/test-gate.sh as `--include-file <path>` (the file gate.js wrote). A chained
// plan measures `M..tip`, which by construction no longer shows the test files the PREVIOUS verify run
// named -- so the planner is told to run them regardless of the diff. A listed path the inventory knows
// joins `byTest` with reason `chain-include` and the same `run` disposition a changed test gets; a path
// the inventory does NOT know (a test file renamed or deleted between M and tip) is REPORTED in
// `uncertainty` -- never silently dropped -- and its component is scheduled conservatively, because the
// planner cannot know what that obligation became.
function applyChainIncludes({ files, tests, byTest, uncertainty, projectFor: projectOf }) {
  if (!Array.isArray(files) || files.length === 0) return;
  const known = new Set(tests);
  for (const file of files) {
    if (typeof file !== 'string' || file.length === 0) continue;
    if (known.has(file)) {
      const prior = byTest.get(file);
      const reason = { reason: 'chain-include' };
      byTest.set(file, prior && prior.disposition === 'run'
        ? { ...prior, reasons: [...prior.reasons, reason] }
        : { file, project: projectOf(file), disposition: 'run', reasons: [reason] });
      continue;
    }
    uncertainty.push({ file, reason: 'chain-include-missing', fallback: 'component', component: projectOf(file) });
  }
}
// The include file itself: one repo-relative path per line, blank-tolerant (gate.js writes a trailing
// newline, and an empty list is a legal zero-byte file). No `--include-file` at all is no includes; a
// path that cannot be read is treated the same, because the gate only names a file it just wrote.
function readIncludeFile(file) {
  if (!file) return [];
  try {
    return fs.readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
  } catch (error) {
    /* HANDLE: the gate resolved this path before exporting it; a raced removal is simply no includes */
    return [];
  }
}
function buildPlan({ root = REPO_ROOT, base = 'main', changedBase, includeFile, target: targetOid, mode = 'worktree' } = {}) {
  // Prerequisite: `baseline` is the
  // ONE opt-in mode that does not diff a change set at all -- it inventories the whole Node test
  // tree and binds it to one exact commit. Dispatched here so the CLI keeps its single entry point.
  if (mode === 'baseline') return buildBaselinePlan({ root, target: targetOid });
  const plannerStart = Date.now();
  if (mode === 'commit') mode = 'snapshot';
  if (!['worktree', 'snapshot'].includes(mode)) throw new Error('mode must be worktree, snapshot, commit, or baseline');
  if (mode === 'snapshot' && targetOid && targetOid !== gitText(['rev-parse', 'HEAD'], root).trim()) {
    throw new Error('snapshot target does not match actual HEAD');
  }
  const changes = changedFiles({ base, target: targetOid, mode, root });
  // The STRICT changed window.
  // A land-first verifier plans the whole delta since the last validated commit V, so `changes` grows
  // with every failed verify and every test file in it is marked `changedTest` (no rerun forgiveness)
  // -- the ratchet this strict window removes. `--changed-base S` names the SECOND, tighter base (the previous
  // verify's tip): the runner reads `strictChanges` for the marker while `changes` keeps driving
  // selection, classes and dispositions, so the set of tests that RUN is byte-identical.
  // Absent the flag neither key is written: the plan JSON is exactly today's bytes.
  const strictChangedBase = changedBase ? gitText(['rev-parse', '--verify', `${changedBase}^{commit}`], root).trim() : null;
  const strictChanges = strictChangedBase ? changedFiles({ base: strictChangedBase, target: targetOid, mode, root }) : null;
  const contracts = loadContracts(root); const tests = inventory(root);
  // The graph roots are the packages OUTSIDE graphLib.DEFAULT_ROOTS. `installer` is here for the
  // same reason as create-memda and ctm-relay: without it no `packages/installer/**` file is a graph node,
  // so every installer input was an unmapped-executable-input with a repo-wide broad fallback.
  // `relay-plugin` joins them for the same reason; its PROJECT_TIERS entry carries the rationale.
  const roots = [...graphLib.DEFAULT_ROOTS, 'tests', 'tests-integration', 'storage',
    PROJECT_DIRS['create-memda'], PROJECT_DIRS['ctm-relay'], PROJECT_DIRS.installer, PROJECT_DIRS['relay-plugin']].filter(Boolean);
  // A malformed/stale tests/dynamic-requires.json must never crash
  // the planner -- it fails closed (broad fallback, below) and the graph loads with
  // an empty declaration set so the rest of the plan can still be built.
  let declaredSitesError;
  let target;
  try {
    target = graphLib.loadOrBuildGraph(root, { roots });
  } catch (error) {
    if (error.code !== 'DECLARED_SITES_INVALID') throw error;
    declaredSitesError = error.message;
    target = graphLib.loadOrBuildGraph(root, { roots, declared: { version: 1, sites: [] } });
  }
  let graph = target.graph; let baseGraphInfo;
  if (changes.some((change) => change.status === 'D' || change.status === 'R')) {
    try { baseGraphInfo = baseGraph(root, base, roots); graph = mergeGraphs(target.graph, baseGraphInfo.graph); }
    catch (error) { baseGraphInfo = { error: error.message }; }
  }
  const inputs = [...new Set(changes.flatMap((c) => [c.from, c.to]).filter(Boolean))];
  const selected = graphLib.selectTests(graph, inputs, { tests });
  const byTest = new Map([...selected.selected].map((file) => [file, { file, project: projectFor(file), disposition: 'run', reasons: [...selected.byReasons.get(file)] }]));
  const uncertainty = [];
  const isTestFile = (file) => /\.(?:test|spec)\.js$/.test(file);
  const phaseObligations = [];
  // Off under PLAN_OWNERSHIP_DECLARED=0 -- no consult, no new fields.
  const ownershipDeclared = planOwnershipDeclared();
  const ownershipRows = [];
  const declaredIgnored = [];
  const selfSelectedTestFiles = [];
  for (const file of inputs) {
    const owners = contracts.filter((c) => matches(file, c.inputs));
    for (const owner of owners) {
      // A typed phase-owning contract has no Node owner by design: the obligation is
      // recorded and the file is not uncertain, but no fictitious test row is manufactured.
      if (Object.hasOwn(owner, 'ownsPhase')) {
        phaseObligations.push({ file, contractId: owner.id, phase: owner.ownsPhase.phase, kind: owner.ownsPhase.kind });
        continue;
      }
      const owned = owner.tests.flatMap((pattern) => tests.filter((candidate) => matches(candidate, [pattern])));
      if (!owned.length) throw new Error(`contract ${owner.id} matched ${file} but owns zero discovered runnable tests`);
      for (const test of owned) {
        const prior = byTest.get(test); const reason = { manifest: owner.id, via: file };
        byTest.set(test, prior ? { ...prior, reasons: [...prior.reasons, reason] } : { file: test, project: projectFor(test), disposition: 'run', reasons: [reason] });
      }
    }
    const generated = isDeflakeEvidenceLog(file) || isQuarantineLedger(file);
    const specialRow = classifyInputUncertainty(file, { owners, generated, graph, ownershipDeclared, isTestFile });
    if (specialRow) { uncertainty.push(specialRow); continue; }
    if (!generated && !owners.length && !/\.(?:md|html?)$/i.test(file) && (selected.unmapped.includes(file) || (!tests.includes(file) && !graph.edges.has(file)))) {
      // A non-JS input (shell script, JSON manifest, ...) with no graph node
      // has nothing to be uncertain about beyond its own project -- narrow
      // the fallback to that file's component instead of the whole repo. A JS
      // file with no graph node (deleted/unreadable/outside roots) keeps the
      // repo-wide broad fallback, since the graph itself may be incomplete.
      // Tracked executables (tools/, packages/<project>/bin/) never reach this
      // branch without inbound edges: they take executable-unreached above.
      // That JS fallback is the PLAN_OWNERSHIP_DECLARED=0 tail only: with
      // ownership declared, the file goes to its declared owner instead.
      if (ownershipDeclared && isTestFile(file)) selfSelectedTestFiles.push(file); // self-select
      else if (ownershipDeclared) {
        const outcome = unownedPathOutcome(file, root); // Declared owner, never the repository
        ownershipRows.push(outcome.row);
        if (outcome.ignored) declaredIgnored.push(outcome.ignored);
        else if (outcome.obligation) phaseObligations.push(outcome.obligation);
        else uncertainty.push(outcome.uncertainty);
      } else if (/\.(?:c|m)?js$/.test(file)) uncertainty.push({ file, reason: 'unmapped-executable-input', fallback: 'broad' });
      else uncertainty.push({ file, reason: 'unmapped-executable-input', fallback: 'component', component: componentFor(file) });
    }
  }
  for (const file of inputs.filter(isQuarantineLedger)) {
    try {
      for (const test of changedQuarantineOwners({ root, file, changes, base, targetOid, mode, tests })) {
        const reason = { quarantineLedger: file, via: test };
        const prior = byTest.get(test);
        byTest.set(test, prior ? { ...prior, reasons: [...prior.reasons, reason] }
          : { file: test, project: projectFor(test), disposition: 'run', reasons: [reason] });
      }
    } catch (error) {
      uncertainty.push({ file, reason: `quarantine-ledger-unattributed:${error.message}`, fallback: 'component', component: projectFor(file) });
    }
  }
  if (declaredSitesError) uncertainty.push({ reason: `declared-sites-invalid:${declaredSitesError}`, fallback: 'broad' });
  if (baseGraphInfo?.error) uncertainty.push({ reason: `base-graph-unavailable:${baseGraphInfo.error}`, fallback: 'broad' });
  if (selected.incomplete) uncertainty.push({ reason: 'graph-traversal-incomplete', fallback: 'broad' });
  // Fallback is by reach, never by component membership. A dynamic
  // site or scan error only widens selection when it is reachable from the
  // change (dynamicCallersAffected / uncertainCallersAffected walk the graph's
  // reverse edges from `inputs`) -- the old component-wide sweep over every
  // graph.dynamicCounts/scanErrors entry is gone. A TEST file never contributes
  // a component fallback for its own dynamic site; it self-selects instead
  // (below) whenever its component has a changed production file.
  const productionComponents = new Set(inputs.filter((file) => !isDeflakeEvidenceLog(file) && !isQuarantineLedger(file) && !isTestFile(file) && !/\.(?:md|html?)$/i.test(file)).flatMap((file) => [componentFor(file), projectFor(file)]));
  const dynamicCallers = new Set([...graphLib.dynamicCallersAffected(graph, inputs)].filter((file) => !isTestFile(file)));
  for (const file of dynamicCallers) uncertainty.push({ file, reason: `dynamic-dependencies:${graph.dynamicCounts.get(file)}`, fallback: 'component', component: componentFor(file) });
  const scanErrorCallers = new Set([...graphLib.uncertainCallersAffected(graph, inputs, selected.scanErrors)].filter((file) => !isTestFile(file)));
  for (const file of scanErrorCallers) uncertainty.push({ file, reason: `scan-error:${selected.scanErrors.get(file)}`, fallback: 'component', component: componentFor(file) });
  // Self-selection for a TEST file with a dynamic
  // require site must survive declaring that site `kind: "argument"` --
  // the target comes from argv/a test parameter, no production reach, but the
  // file still self-selects). Declaring a site removes it from
  // graph.dynamicCounts ("no longer widens selection"), so self-dynamic
  // reads the untouched AST count in rawDynamicCounts instead. Production
  // `argument` sites stay exempt from fallback -- they never reach this loop
  // (isTestFile filters them out immediately below), so this changes nothing
  // for any other selection rule.
  for (const [file] of (graph.rawDynamicCounts || graph.dynamicCounts)) {
    if (!isTestFile(file)) continue;
    if (!productionComponents.has(projectFor(file))) continue;
    const prior = byTest.get(file);
    if (prior && prior.disposition === 'run') { byTest.set(file, { ...prior, reasons: [...prior.reasons, { selfDynamic: true }] }); continue; }
    byTest.set(file, { file, project: projectFor(file), disposition: 'run', reasons: [{ selfDynamic: true }] });
  }
  // The CHAINED plan's forced includes -- files the PREVIOUS verify named, which this
  // plan's narrower `M..tip` diff no longer shows. Applied after every other uncertainty source and
  // before `fallback` is computed, so a missing include is reported beside them and widens the lane:
  // a chained plan is never narrower than the chain it claims to prove.
  applyChainIncludes({ files: readIncludeFile(includeFile), tests, byTest, uncertainty, projectFor });
  const broadFallback = uncertainty.some((entry) => entry.fallback === 'broad');
  const componentFallbacks = new Set(uncertainty.filter((entry) => entry.fallback === 'component').map((entry) => entry.component));
  const fallback = broadFallback || componentFallbacks.size > 0;
  let dispositions = tests.map((file) => byTest.get(file) || { file, project: projectFor(file), disposition: broadFallback || componentFallbacks.has(projectFor(file)) ? 'scheduled-broad-lane' : 'not-impacted', reasons: broadFallback || componentFallbacks.has(projectFor(file)) ? [{ fallback: broadFallback ? 'broad' : 'component', uncertaintyRef: 'uncertainty' }] : [] });
  if (mode !== 'snapshot') {
    const { applyBrowserRepairPolicy } = require('./curated-browser-membership');
    const releaseReady = ['tools/check-release-ready.js', 'tools/nightly-gate.sh', 'tools/test-browser-release.js'].every(file => fs.existsSync(path.join(root, file)));
    dispositions = applyBrowserRepairPolicy(dispositions, inputs, { inventory: tests, releaseReady, uncertainty, repairContracts: contracts.filter(c => Object.hasOwn(c, 'repairCoverage')), matches, knownComponents: PROJECTS.map(project => project.id) });
  }
  // A changed tests-slow test file is named explicitly by the
  // change set, so it self-selects -- appended after the browser repair policy and
  // before selectedByProject is counted (so PLAN_RUN_COUNT > 0 and the commit gate
  // no longer refuses). Outside the snapshot guard on purpose: --commit plans in
  // snapshot mode. One row per file: a file that already owns a row keeps it
  // (tools/test-plan-consumer.js#validatePlan throws on a duplicate disposition).
  const rowedFiles = new Set(dispositions.map((row) => row.file));
  // The changed test file no project's inventory() covers is its own target. Appended
  // here, not through byTest: the disposition map above can only carry inventory files, so an
  // out-of-inventory self-selection would otherwise be dropped on the floor.
  for (const file of selfSelectedTestFiles) {
    if (rowedFiles.has(file)) continue;
    rowedFiles.add(file);
    dispositions.push({ file, project: projectFor(file), disposition: 'run', reasons: [{ unownedTestSelfSelect: true }] });
  }
  for (const file of changedSlowTestFiles(changes)) {
    if (rowedFiles.has(file)) continue;
    rowedFiles.add(file);
    dispositions.push({ file, project: projectFor(file), disposition: 'run', reasons: [{ changedSlowTest: true }] });
  }
  // Honest-summary evidence: per-project selected/inventory
  // counts, planner wall time, graph cache status, and the change classes
  // tools/lib-test-gate-classes.sh would compute from this same `changes` list (so
  // the shell can read them from the plan instead of diffing the tree again).
  const selectedByProject = {}; const inventorySizes = {};
  for (const project of PROJECTS) { selectedByProject[project.id] = 0; inventorySizes[project.id] = 0; }
  for (const file of tests) inventorySizes[projectFor(file)] = (inventorySizes[projectFor(file)] || 0) + 1;
  for (const d of dispositions) if (d.disposition === 'run') selectedByProject[d.project] = (selectedByProject[d.project] || 0) + 1;
  const classes = computeClasses(changes);
  const plannerMs = Date.now() - plannerStart;
  // Deterministic obligation rows: deduplicated by identity, then sorted by file/contract/phase,
  // so two runs over the same tree emit byte-identical arrays.
  const obligationKey = (row) => `${row.file}\0${row.contractId}\0${row.phase}\0${row.kind}`;
  const sortedObligations = [...new Map(phaseObligations.map((row) => [obligationKey(row), row])).values()]
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
      || (a.contractId < b.contractId ? -1 : a.contractId > b.contractId ? 1 : 0)
      || (a.phase < b.phase ? -1 : a.phase > b.phase ? 1 : 0));
  // The audit surface: one row per resolved unowned input, sorted for identical bytes.
  const byFile = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const ownershipFields = ownershipDeclared ? { ownership: [...ownershipRows].sort(byFile), declaredIgnored: [...declaredIgnored].sort(byFile) } : {};
  return { version: sortedObligations.length ? PHASE_AWARE_PLAN_VERSION : PLAN_VERSION, snapshot: { base, target: targetOid || 'HEAD', mode, includes: mode === 'worktree' ? ['committed', 'staged', 'unstaged', 'untracked'] : ['exact-parent-to-snapshot'], baseGraph: baseGraphInfo ? { tree: baseGraphInfo.tree, cacheHit: baseGraphInfo.cacheHit, error: baseGraphInfo.error } : undefined, ...(strictChangedBase ? { changedBase: strictChangedBase } : {}) }, changes, ...(strictChanges ? { strictChanges } : {}), cacheHit: target.cacheHit, inventories: PROJECTS, uncertainty, fallback, dispositions, selectedByProject, inventorySizes, plannerMs, graph: { cacheHit: target.cacheHit, reparsed: target.reparsed, fromCache: target.fromCache }, classes, ...ownershipFields, ...(sortedObligations.length ? { phaseObligations: sortedObligations } : {}) };
}
// ── baseline inventory ──────────────────────────────────
// Why this exists: `--full` never
// builds a plan, so its Node coverage reconciles against an EMPTY obligation set
// (`requiredPlanFiles(null) === []`) and reads COMPLETE. That is not proof of full-baseline
// coverage. This mode is the ONE opt-in that gives a full run a nonzero, durable, commit-bound
// required Node inventory.
//
// What it is NOT: a certificate, publication approval, or evidence about browser contracts,
// lint phases, policy, toolchain or platform. Those stay open, and the smoke/render phases keep
// their own meaning and are never claimed here.
const BASELINE_MODE = 'baseline';
const FULL_OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BASELINE_BROWSER_REASON = 'browser coverage owned by full gate smoke phase, not this Node inventory';
// The candidate must be an EXACT committed clean tracked checkout, and no untracked test or
// executable input may be sitting in the tree: inventory() lists TRACKED files only, so an
// uncommitted test would otherwise be silently absent from the required set while the run
// still reported complete coverage. Every refusal is a refusal (never a silent widening,
// narrowing or ref mutation).
function assertBaselineCandidate(root, target) {
  if (typeof target !== 'string' || !FULL_OBJECT_ID_RE.test(target) || /^0+$/.test(target)) {
    throw new Error('baseline target must be the full, nonzero object id of the commit being certified');
  }
  const head = gitText(['rev-parse', '--verify', 'HEAD^{commit}'], root).trim();
  if (head !== target) throw new Error(`baseline target ${target} is not the checked-out commit (HEAD is ${head})`);
  if (gitText(['status', '--porcelain', '--untracked-files=no'], root).trim() !== '') {
    throw new Error('baseline candidate has uncommitted tracked changes; commit or discard them first');
  }
  const untracked = gitText(['ls-files', '--others', '--exclude-standard'], root).split('\n').filter(Boolean);
  const inputs = untracked.filter((file) => graphLib.isExecutablePath(file) || /\.(?:test|spec)\.js$/.test(file));
  if (inputs.length > 0) throw new Error(`baseline candidate has untracked test or executable inputs: ${inputs.join(', ')}`);
  return head;
}
// Every discovered Node test file is REQUIRED (`run`), one row per file, sorted and deduped.
// Browser rows are recorded as not-impacted with an explicit reason, so a reader can see the
// browser obligation was considered and deliberately left to the smoke phase -- never claimed
// here and never silently dropped.
function buildBaselinePlan({ root = REPO_ROOT, target } = {}) {
  const resolvedTarget = assertBaselineCandidate(root, target);
  // A caller rebuilding another checkout must use that candidate's project set.
  const projects = projectsFor(root);
  const dispositions = [...new Set(inventory(root))].sort().map((file) => {
    const project = projectFor(file, root);
    return project === 'browser'
      ? { file, project, disposition: 'not-impacted', reasons: [{ baseline: 'browser-not-node', reason: BASELINE_BROWSER_REASON }] }
      : { file, project, disposition: 'run', reasons: [{ baseline: 'full-node-inventory', reason: 'full-node-baseline' }] };
  });
  const selectedByProject = {}; const inventorySizes = {};
  for (const project of projects) { selectedByProject[project.id] = 0; inventorySizes[project.id] = 0; }
  for (const row of dispositions) {
    inventorySizes[row.project] = (inventorySizes[row.project] || 0) + 1;
    if (row.disposition === 'run') selectedByProject[row.project] = (selectedByProject[row.project] || 0) + 1;
  }
  return {
    version: PLAN_VERSION,
    snapshot: { base: null, target: resolvedTarget, mode: BASELINE_MODE, includes: ['full-node-inventory'] },
    changes: [],
    uncertainty: [],
    dispositions,
    selectedByProject,
    inventorySizes,
    inventories: projects,
    classes: [],
    // No impact graph is built here, so no cache/reparse fact exists: null, never a
    // fabricated hit or a timing measurement (the gate prints its own baseline line).
    graph: { cacheHit: null, reparsed: null, fromCache: null, mode: BASELINE_MODE },
  };
}
function parseArgv(argv) { const out = { base: 'main', mode: 'worktree', root: REPO_ROOT, json: false, explain: false, files: undefined, includeFile: undefined }; for (let i = 0; i < argv.length; i += 1) { if (argv[i] === '--base') out.base = argv[++i]; else if (argv[i] === '--changed-base') out.changedBase = argv[++i]; else if (argv[i] === '--include-file') out.includeFile = argv[++i]; else if (argv[i] === '--target') out.target = argv[++i]; else if (argv[i] === '--mode') out.mode = argv[++i]; else if (argv[i] === '--root') out.root = path.resolve(argv[++i]); else if (argv[i] === '--json') out.json = true; else if (argv[i] === '--explain') out.explain = true; else if (argv[i] === '--files') out.files = argv[++i]; else throw new Error(`unknown argument ${argv[i]}`); } return out; }
function runCli(argv) { const args = parseArgv(argv); const plan = buildPlan(args); if (args.files) return process.stdout.write(`${plan.dispositions.filter((d) => d.project === args.files && d.disposition === 'run').map((d) => d.file).join('\n')}\n`); if (args.json) return process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`); for (const d of plan.dispositions.filter((x) => x.disposition === 'run')) process.stdout.write(`${d.disposition}\t${d.file}${args.explain ? `\t${JSON.stringify(d.reasons)}` : ''}\n`); if (plan.fallback) process.stdout.write(`scheduled-broad-lane\tbroad\t${JSON.stringify(plan.uncertainty)}\n`); }
if (require.main === module) { try { runCli(process.argv.slice(2)); } catch (error) { process.stderr.write(`[test-plan] ${error.message}\n`); process.exitCode = 1; } }
module.exports = { PLAN_VERSION, PHASE_AWARE_PLAN_VERSION, GATE_INFRASTRUCTURE_PATHS, PROJECTS, projectsFor, globRe, matches, parseNameStatus, changedFiles, loadContracts, inventory, projectFor, componentFor, mergeGraphs, cachePathForBase, baseGraph, withHistoricalSourceView, buildPlan, buildBaselinePlan, BASELINE_MODE, BASELINE_BROWSER_REASON, parseArgv, runCli, CLASS_ORDER, classifyOnePath, computeClasses, changedSlowTestFiles, isObservationalChangeSet, resolveOwnership, readOwnershipDeclarations, planOwnershipDeclared, PLAN_OWNERSHIP_DECLARED_DEFAULT, OWNERSHIP_CONTRACT_ID, OWNERSHIP_OBLIGATION_KIND };

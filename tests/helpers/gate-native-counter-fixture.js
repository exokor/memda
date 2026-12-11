'use strict';

// Private, real-gate counter fixture. It copies the checked-in runner/tooling
// bytes into a tiny Git world, borrows installed node_modules read-only, and
// keeps counters and gate logs outside the Git tree.
//
// Exactly THREE phase commands are replaced with small REAL native
// `node --test` commands -- release-contracts, test-substrate and shared --
// each naming TWO real fixture files through the canonical
// tools/with-test-slots.js wrapper, so the wrapper takes its structured
// explicit-file adapter instead of its single-file opaque immediate borrow.
// Every other phase either runs a real project runner (ctm-unit/memda-unit,
// ctm-full/memda-full, the *-changed and *-selected planner lanes, root-full,
// create-memda-unit) or is a non-node stub (the lint phases and the
// render/browser phases). No typed producer is faked and no synthetic helper is
// imported: every counter below is written by a real `node --test` body.
//
// The shared override is this fixture's OWN command (two real repo-relative
// files, no --test-force-exit). It never qualifies production's default
// `--test-force-exit` glob shape; default-command forwarding needs its own
// verification, and removing that force-exit is the parent's own change.
//
// Isolation: runGate deletes the inherited invocation-owned artifact
// destinations (CTM/MEMDA/ROOT_TEST_RESULT_PATH, *_TEST_TIMING_PATH,
// *_TEST_FLAKY_LEDGER_PATH, *_TEST_QUARANTINE_STREAKS_PATH) from the child
// environment, so a nested CTM/Memda producer derives its own repo-local
// per-process result/timing default and the fixture-HOME machine flake ledger
// instead of overwriting the OUTER run's artifacts.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binDirName, resolveBinDir } = require('../../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { spawn } = require('node:child_process');
const { sanitizedGitEnv } = require('../../tools/git-test-env');
const { projectDirs } = require('../../tools/lib-repo-layout');
const { sh, gitEnvFor } = require('./deflake-fixture');
// The world copy is DERIVED from the runner's relative-require closure (see
// copiedProjectFiles below) instead of a hand-kept list. tools/ is copied wholesale, so every file
// the copied runner reaches by require INSIDE tools/ is already present; a require that ESCAPES tools/
// (a `require('../...')`) is not, and that is exactly how it broke every consumer of this
// fixture -- tools/lib-test-env.js lazily loads the SHIPPED packages/ctm/lib/tier-constants.js.
const { requireClosure } = require('./fixture-tree');
// A REUSED root
// name per run instead of a fresh mkdtemp name.
const { acquireStableTempRoot } = require('./stable-temp-root');
// A WORKSPACE tree (the OSS/Memda export) hoists every workspace package's dependencies into the
// ONE root node_modules -- no per-package nested install ever exists there, by design (see
// packages/shared/lockfiles.js's own vocabulary). Borrowing that project's deps must therefore read the
// tree's real shape instead of assuming tools' own per-project nested-install layout.
const { isWorkspaceTree, governedDirs, ROOT_LOCKFILE } = require('../../packages/shared/lockfiles');

const SOURCE_ROOT = path.resolve(__dirname, '../..');
// The mask library's own repo-relative path, RESOLVED rather than spelled: `tools/lib/lint-mask.js` in the
// tools checkout, `tools/lib/lint-mask.js` in the OSS export. The world below copies it to the same
// relative path, so both sides come from the one resolved value.
const LINT_MASK_REL = path.relative(SOURCE_ROOT, require.resolve('../../tools/lib/lint-mask.js')).split(path.sep).join('/');

// This fixture MODELS the repository in a temp Git world, so every directory it lays out is named
// from the tree's own layout TABLE (tools/lib-repo-layout.js#projectDirs), never from a literal: the
// OSS export moves packages/ctm/ to packages/ctm/, packages/agent/ to packages/agent/, packages/shared/ to
// packages/shared/ and packages/installer/ to packages/installer/, and a bare directory token is
// deliberately unmapped by the path pass, so a literal would name a directory the tree does not have.
const LAYOUT_DIRS = projectDirs(SOURCE_ROOT);
const CTM_DIR = LAYOUT_DIRS.ctm;
const AGENT_DIR = LAYOUT_DIRS['memda'];
const SHARED_DIR = LAYOUT_DIRS['shared-storage'];
const INSTALLER_DIR = LAYOUT_DIRS['create-memda'];
// An optional sibling project this tree may or may not carry; the layout table answers `undefined`
// for its directory where it is absent. Nothing below fabricates a name for it: every thing shaped
// for that project (the borrowed dependencies, the .gitignore rows, the extra counter, the real
// phase) exists only when the tree really carries it, and a PRESENT project whose
// dependencies are missing still fails (requiredBorrows below), never a silently weaker world.
const RELAY_DIR = LAYOUT_DIRS['ctm-relay'];
const HAS_RELAY = typeof RELAY_DIR === 'string' && RELAY_DIR.length > 0;
// create-memda is a TEST tree (the gate's own `create-memda-unit` phase), so a world built from a
// tree that carries its manifest must be able to borrow its install -- see requiredBorrows below.
const HAS_INSTALLER = typeof INSTALLER_DIR === 'string' && INSTALLER_DIR.length > 0;

const FILES = Object.freeze({
  rootRelease: 'tests/mini-release.test.js',
  rootReleaseCompanion: 'tests/mini-release-companion.test.js',
  rootSubstrate: 'tests/mini-substrate.test.js',
  rootSubstrateCompanion: 'tests/mini-substrate-companion.test.js',
  rootHidden: 'tests-integration/root-hidden.test.js',
  sharedUnit: `${SHARED_DIR}/tests/shared-unit.test.js`,
  storageUnit: `${SHARED_DIR}/storage/tests/storage-unit.test.js`,
  sharedHidden: `${SHARED_DIR}/storage/tests-integration/shared-hidden.test.js`,
  createUnit: `${INSTALLER_DIR}/tests/create-unit.test.js`,
  createIntegration: `${INSTALLER_DIR}/tests-integration/create-integration.test.js`,
  createE2e: `${INSTALLER_DIR}/tests-e2e/create-hidden-b.test.js`,
  ctmUnit: `${CTM_DIR}/tests/ctm-unit-u.test.js`,
  ctmIntegration: `${CTM_DIR}/tests-integration/ctm-legacy-a.test.js`,
  ctmHidden: `${CTM_DIR}/tests-integration/ctm-hidden-b.test.js`,
  ctmE2e: `${CTM_DIR}/tests-e2e/ctm-e2e-c.test.js`,
  memdaUnit: `${AGENT_DIR}/tests/memda-unit-u.test.js`,
  memdaIntegration: `${AGENT_DIR}/tests-integration/memda-legacy-a.test.js`,
  memdaHidden: `${AGENT_DIR}/tests-integration/memda-hidden-b.test.js`,
});

const COUNTER_IDS = Object.freeze(Object.keys(FILES));

// Prerequisite: the extra owners a
// `--certification-baseline` world carries, and ONLY that world.
// relayUnit -- that extra project is discovered by the planner's inventory but has no lane in a
// plan-less `--full` run, so the baseline (which requires every discovered Node test file) is the
// only thing that makes it run. It is a REAL `node --test` owner through the same wrapper every
// other fixture owner uses, and it exists only in a tree that carries that project (a tree without
// it has no such owner there at all).
// renderSpec -- a rendering spec file. Every ctm-render-* phase is a non-node stub in this
// fixture, so this file exists only to prove the baseline plan records a browser row as
// not-impacted (browser work belongs to the full gate's smoke phase) instead of inventing a
// Node obligation for it.
const BASELINE_FILES = Object.freeze({
 // Only a tree that really carries that extra project gets this owner at all.
  ...(HAS_RELAY ? { relayUnit: `${RELAY_DIR}/tests/relay-unit.test.js` } : {}),
  renderSpec: `${CTM_DIR}/tests/rendering/baseline-inventory.spec.js`,
});
// The counter key of that extra owner: appended to the counter id list ONLY by the
// certification-baseline world, never by an existing one.
const RELAY_COUNTER_ID = 'relayUnit';

// The ONE required Node owner a case may deny a producer receipt to, as
// `{ file, counterId, phase }`: an owner the plan's own remaining-owner projection reaches
// through its `<project>-selected` lane and NO other phase carries, so stubbing `phase` really
// leaves `file` uncovered.
// * A tree WITH the extra project: its owner/`ctm-relay-selected` (that project has no lane
// in a plan-less --full run at all).
// * A tree WITHOUT it: the shared-storage integration owner/
// `shared-storage-selected` -- the `shared` phase runs `tests/*.test.js storage/tests/*.test.js`
// only, so its tests-integration file reaches the plan's remaining-owner projection and
// nothing else.
// Deliberately never a ctm owner: that project's full lane (`ctm-full`, `--tier all`) owns every
// one of its files in both layouts, so stubbing a `-selected` phase there would deny nothing.
function coverageOwnerFor() {
  if (HAS_RELAY) {
    return { file: BASELINE_FILES.relayUnit, counterId: RELAY_COUNTER_ID, phase: 'ctm-relay-selected' };
  }
  return { file: FILES.sharedHidden, counterId: 'sharedHidden', phase: 'shared-storage-selected' };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// The gate reads a phase override from `PHASE_CMD_<phase>` with every `-` replaced by `_`
// (tools/test-gate.sh phase_cmd: `varname="PHASE_CMD_$(echo "$key" | tr '-' '_')"`), so both this
// fixture's own overrides and a case that stubs a phase at run time build the name the same way.
function phaseCommandVar(phase) {
  return `PHASE_CMD_${String(phase).replace(/-/g, '_')}`;
}

// ONE bounded JSON record per NON-clean nested gate run,
// handed to the OUTER test as `t.diagnostic` so a fixture failure is readable from the receipt node
// writes instead of only from this fixture's own log files. The caps are this fixture's own
// chosen evidence budget: the RAW record content -- stdoutTail + stderrTail + phaseSummary -- is
// <= 20 KiB (8192 + 4096 + 16x512), far below tools/test-process-launcher.js's DEFAULT_MAX_OUTPUT_BYTES,
// so this is NOT a production constant. JSON escaping (newlines, quotes, a `\uXXXX` for a control
// char) adds only bounded overhead on top of that raw budget. Each cap counts UTF-8 BYTES: a
// truncation that would split a code point drops the boundary byte instead of miscounting it as a
// character (the same rule the launcher's output spool uses, tools/test-process-launcher.js:368). A
// clean run emits nothing, and a missing or throwing diagnostic sink must never change the result the
// caller gets.
const NESTED_GATE_DIAGNOSTIC = Object.freeze({
  kind: 'nested-gate-failure-v1',
  stdoutBytes: 8192,
  stderrBytes: 4096,
  phaseLines: 16,
  phaseLineBytes: 512,
});
const TOP_LEVEL_GATE_LINE = /^\[test-gate\] (?:FAIL|INCONCLUSIVE|VERDICT|failing:)/;

// Keep at most `maxBytes` UTF-8 bytes from `value`, always on a code-point boundary: `fromEnd` keeps a
// tail (the interesting end of a log), otherwise a head. A partial multi-byte sequence is dropped
// rather than replaced, so the result is never longer than the cap and never carries U+FFFD from a
// split boundary.
function utf8Clamp(value, maxBytes, fromEnd) {
  const text = value === undefined || value === null ? '' : String(value);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return bytes.toString('utf8');
  if (fromEnd) {
    let start = bytes.length - maxBytes;
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
    return bytes.subarray(start).toString('utf8');
  }
  let end = maxBytes;
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

// The top-level gate verdict lines a nested run printed, at most `phaseLines` of them, each clamped to
// `phaseLineBytes` UTF-8 bytes. Read from stdout AND stderr: the phase rows and the normal terminal
// `[test-gate] VERDICT:` are printed on stdout (tools/lib-test-gate-summary.sh:331) while the FATAL and
// interrupted verdicts go to stderr (tools/test-gate.sh:86/1014/1065) -- whichever one this run took is
// the one the record must carry.
function nestedGatePhaseSummary(result) {
  const lines = [];
  for (const line of `${result.stdout || ''}\n${result.stderr || ''}`.split('\n')) {
    if (!TOP_LEVEL_GATE_LINE.test(line)) continue;
    lines.push(utf8Clamp(line, NESTED_GATE_DIAGNOSTIC.phaseLineBytes, false));
    if (lines.length >= NESTED_GATE_DIAGNOSTIC.phaseLines) break;
  }
  return lines;
}

function emitNestedGateDiagnostic(t, result, label) {
  if (typeof t?.diagnostic !== 'function') return;
  const clean = result.errorCode === null && result.joined === true && result.status === 0;
  if (clean) return;
  try {
    t.diagnostic(JSON.stringify({
      kind: NESTED_GATE_DIAGNOSTIC.kind,
      label,
      status: result.status,
      signal: result.signal,
      errorCode: result.errorCode,
      joined: result.joined,
      stdoutTail: utf8Clamp(result.stdout, NESTED_GATE_DIAGNOSTIC.stdoutBytes, true),
      stderrTail: utf8Clamp(result.stderr, NESTED_GATE_DIAGNOSTIC.stderrBytes, true),
      phaseSummary: nestedGatePhaseSummary(result),
    }));
  } catch {
 /* expected: a diagnostic sink the outer runner refused is the only thing lost -- the caller still
 gets the nested run's own failure, never a rewritten success and never a discarded result */
  }
}

function writeFile(root, relative, contents, mode) {
  const target = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, mode === undefined ? undefined : { mode });
  return target;
}

function counterTestSource(counterPath, { requires = [], childProcessProbe = false } = {}) {
  const imports = requires.map((specifier) => `require(${JSON.stringify(specifier)});`).join('\n');
  const childProcessImport = childProcessProbe
    ? "const { execFileSync } = require('node:child_process');\nexecFileSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });\n"
    : '';
  return `'use strict';
const fs = require('node:fs');
const test = require('node:test');
${imports}
${childProcessImport}
const counterPath = ${JSON.stringify(counterPath)};
let count = 0;
try { count = Number(fs.readFileSync(counterPath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
count += 1;
fs.writeFileSync(counterPath, String(count));
test('native gate counter body runs once per intended owner', () => {
  if (count === 2) throw new Error('native gate counter observed a repeated body');
});
`;
}

function contractTests({ planMode }) {
  return {
    root: [FILES.rootRelease, FILES.rootReleaseCompanion, FILES.rootSubstrate, FILES.rootSubstrateCompanion, FILES.rootHidden],
    'shared-storage': [FILES.sharedUnit, FILES.storageUnit, ...(planMode ? [FILES.sharedHidden] : [])],
    'create-memda': [FILES.createUnit, FILES.createIntegration, ...(planMode ? [FILES.createE2e] : [])],
    ctm: [FILES.ctmUnit, FILES.ctmIntegration, FILES.ctmHidden, FILES.ctmE2e],
    'memda': [FILES.memdaUnit, FILES.memdaIntegration, FILES.memdaHidden],
  };
}

// The canonical curated wrapper command: the real tools/with-test-slots.js, the
// phase name, no cache, and an explicit `node --test` file list -- TWO distinct
// real files for every fixture override, which is what routes the wrapper
// through its structured explicit-file adapter instead of the single-file
// opaque immediate borrow. The `$1`/`$2` branch is the future explicit
// gate-invocation/plan transport; the gate passes no positional arguments
// today, so the plain list form is the one that runs.
function rootNodePhaseCommand(repoRoot, phase, files) {
  const wrapper = shQuote(path.join(repoRoot, REPO_BIN_DIR, 'with-test-slots.js'));
  const phaseArg = shQuote(phase);
  const fileArgs = files.map((file) => shQuote(file)).join(' ');
  const base = `${wrapper} --phase ${phaseArg} --no-cache`;
  return [
    'cd ' + shQuote(repoRoot) + ' &&',
    'if [ -n "${1:-}" ]; then',
    '  if [ -n "${2:-}" ]; then',
    `    node ${base} --gate-invocation "$1" --plan "$2" -- node --test ${fileArgs}`,
    '  else',
    `    node ${base} --gate-invocation "$1" -- node --test ${fileArgs}`,
    '  fi',
    'else',
    `  node ${base} -- node --test ${fileArgs}`,
    'fi',
  ].join('\n');
}

// Fault-injection prerequisite: `extraPhaseCommands`
// lets a case FAULT-INJECT through the same PHASE_CMD_* surface every other override uses -- a
// phase that exits nonzero (a native phase FAIL) or one that writes a host-precondition record
// into the gate's own $CTM_HOST_PRECONDITION_DIR. It is merged LAST so a case's fault wins over
// the fixture's own stub, and a case that passes nothing gets exactly the fixture as before.
function writePhasesFile(world, extraPhaseCommands) {
  const overrides = {
    'doc-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:doc-lint'",
    'ctm-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:ctm-lint'",
    'memda-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:memda-lint'",
    'model-facts-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:model-facts-lint'",
    'model-roles-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:model-roles-lint'",
 // The parity catalogue lint, gated on parity/** or migrate/** changing.
    'parity-catalogue-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:parity-catalogue-lint'",
 // The two G0 privacy phases. `oss-isolation-lint` joins G0 whenever the gate's own
 // tree carries the export script -- this fixture copies tools/ wholesale, so it does -- and refuses a
 // root with no lint/oss-isolation-baseline.json (an absent ledger is a failure, never a
 // skip"); `privacy` is unconditional for --commit and reads the engine from this same copied
 // tree. Both are tree-scans of the FIXTURE world, which carries neither this repo's oss-routed
 // layout nor its private roots, so both are stubbed exactly like the lint phases above and the
 // phases this fixture is about (planner counters, selection records, fail-fast, early verdicts)
 // keep their own real commands. Selection of the privacy phase is proven where it belongs, from
 // the gate's own read-only seam (a private-tree test, --commit --print-phases).
    'oss-isolation-lint': "printf '%s\\n' 'FIXTURE_NON_NODE:oss-isolation-lint'",
    privacy: "printf '%s\\n' 'FIXTURE_NON_NODE:privacy'",
 // export-layout:
 // the phase exports the gated tree into a private dir, `npm ci --offline`s it and runs the
 // OSS-routed test files THERE -- a tree-scan of the FIXTURE world exactly like privacy and
 // oss-isolation-lint above, and one this world cannot satisfy: it copies tools/ wholesale, so
 // every `$ROOT/<path>` an exported shell script names (packages/ctm/bin/*.js,
 // packages/shared/plugin-host/cli.js, ...) is absent, and the export tooling's own path check refuses
 // the export with exit 2 before a single test runs (a private-tree test is the same confession for
 // its own world). The phase's
 // SELECTION unions the planner's own run set with the changed list, so a fixture whose plan
 // carries any OSS-routed test owner (every counter world does) now selects the phase every
 // --commit run; the SELECTION probe is still a real node run, this is only the phase command.
    'export-layout': "printf '%s\\n' 'FIXTURE_NON_NODE:export-layout'",
 // The staged-export core-alone ratchet, gated on an oss-routed JS or
 // export tooling change. Its SELECTION predicate (a private-tree parity script,
 // --select-only) is a real node run against this world, so a test of the wiring must copy
 // that script in; the phase command itself is this stub.
    'parity-ev1-core-alone': "printf '%s\\n' 'FIXTURE_NON_NODE:parity-ev1-core-alone'",
    'ctm-render-smoke': "printf '%s\\n' 'FIXTURE_NON_NODE:ctm-render-smoke'",
    'ctm-render-smoke-image': "printf '%s\\n' 'FIXTURE_NON_NODE:ctm-render-smoke-image'",
    'ctm-render-smoke-curated': "printf '%s\\n' 'FIXTURE_NON_NODE:ctm-render-smoke-curated'",
    'ctm-render-selected': "printf '%s\\n' 'FIXTURE_NON_NODE:ctm-render-selected'",
    'release-contracts': rootNodePhaseCommand(world.repoRoot, 'release-contracts', [FILES.rootRelease, FILES.rootReleaseCompanion]),
    'test-substrate': rootNodePhaseCommand(world.repoRoot, 'test-substrate', [FILES.rootSubstrate, FILES.rootSubstrateCompanion]),
 // The only PROJECT phase override: production's own shared command shape
 // (real wrapper, real repo-relative files, no cache) with BOTH real shared
 // files and WITHOUT production's --test-force-exit.
    shared: rootNodePhaseCommand(world.repoRoot, 'shared', [FILES.sharedUnit, FILES.storageUnit]),
    ...(extraPhaseCommands || {}),
  };
  const lines = Object.entries(overrides)
    .map(([phase, command]) => `${phaseCommandVar(phase)}=${shQuote(command)}`);
  fs.writeFileSync(world.phasesFile, `${lines.join('\n')}\n`, { mode: 0o600 });
}

function copyIfPresent(from, to) {
  if (fs.existsSync(from)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    return true;
  }
  return false;
}

function makeGateNativeCounterFixture(t, { planMode = true, certificationBaseline = false, extraPhaseCommands = null } = {}) {
  const { root: stableRoot, release } = acquireStableTempRoot('gate-native-counter');
  const root = fs.realpathSync(stableRoot);
  const world = {
    root,
    repoRoot: path.join(root, 'repo'),
    countersRoot: path.join(root, 'counters'),
    outputRoot: path.join(root, 'gate-output'),
    tempRoot: path.join(root, 'tmp'),
    phasesFile: path.join(root, 'phases.local.sh'),
    gateScript: path.join(root, 'repo', REPO_BIN_DIR, 'test-gate.sh'),
    binDir: path.join(root, 'repo', REPO_BIN_DIR),
 // The durable destination a --certification-baseline run must be given: canonical, 0700 and
 // OUTSIDE the Git checkout, so the plan, its receipts and the reconciliation report outlive
 // the tree they describe. Created here; the gate never has to create it.
    evidenceRoot: path.join(root, 'certification-evidence'),
    baselineFiles: BASELINE_FILES,
 // Whether THIS tree (and therefore this world) carries that extra project, and the
 // required owner a case may deny a producer receipt to -- an owner reached ONLY by its
 // `<project>-selected` lane, so both a tree with the project and one without it have an owner.
    layoutHasRelay: HAS_RELAY,
    coverageOwner: coverageOwnerFor(),
    counterPaths: {},
    cleanupSafe: false,
  };
  t.after(() => {
 // A retained (unproven-process-closure) fixture asks the stable-temp-root owner to keep its root
 // AND its lock so a diagnosis can still be read off the log files. That is BEST EFFORT, not a
 // durable record: the root name is REUSED (tests/helpers/stable-temp-root.js) and a later run
 // reclaims a dead owner's lock and deletes the tree it holds, so these files may already be gone by
 // the time anyone looks. The durable evidence is the bounded JSON record runGate hands the OUTER
 // test as t.diagnostic (emitNestedGateDiagnostic).
    if (world.cleanupSafe) release();
    else t.diagnostic(`retained private gate fixture after unproven process closure: ${world.root}`);
  });

  for (const directory of [world.repoRoot, world.countersRoot, world.outputRoot, world.tempRoot, world.evidenceRoot]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  copyIfPresent(path.join(SOURCE_ROOT, 'packages/shared/module-link.js'), path.join(world.repoRoot, 'packages/shared/module-link.js'));
  fs.cpSync(resolveBinDir(__dirname, { root: SOURCE_ROOT }), path.join(world.repoRoot, REPO_BIN_DIR), { recursive: true });
  fs.chmodSync(world.gateScript, 0o755);

 // Every project whose installed dependencies this world BORROWS read-only. The
 // certification-baseline world additionally borrows that extra project -- where the tree carries it
 // at all -- since it is the only world whose plan reaches that project's real Node owner
 // (see BASELINE_FILES above).
  const borrowedProjects = [
    CTM_DIR, AGENT_DIR, SHARED_DIR, INSTALLER_DIR,
    ...(certificationBaseline && HAS_RELAY ? [RELAY_DIR] : []),
  ];
 // A borrow this world NEEDS is a setup error when absent, never a silently weaker world:
 // * the extra project -- the certification-baseline world's own owner for it cannot run without the
 // real dependencies; a tree that does not carry that project has no such borrow to require.
 // * create-memda -- a test tree in its own right (the gate's `create-memda-unit` phase, and the
 // deps phase that checks it), so a world whose source tree carries `<create-memda>/package.json`
 // must be able to borrow its node_modules: copying the manifest alone would build a world whose
 // nested gate FAILS create-memda's deps check instead of running it. A tree that does not carry
 // that project at all has no such borrow to require -- the same rule as above.
  const requiredBorrows = new Map();
  if (certificationBaseline && HAS_RELAY) {
    requiredBorrows.set(RELAY_DIR, 'a certification-baseline world requires installed dependencies');
  }
  if (HAS_INSTALLER && fs.existsSync(path.join(SOURCE_ROOT, INSTALLER_DIR, 'package.json'))) {
    requiredBorrows.set(INSTALLER_DIR, 'this tree carries the create-memda test project, which requires installed dependencies');
  }
 // A workspace tree (the export's workspace) governs every workspace package directory from the
 // ONE root lockfile -- npm hoists that package's dependencies into the root node_modules instead
 // of installing a nested one, so `<project>/node_modules` never exists there and is never the
 // install site the setup error below should name. `governedDirs` reads this from the tree's own
 // manifest (never a hard-coded project name), so a NON-workspace tree (tools itself today) keeps
 // requiring the literal nested install this fixture has always required.
  const workspaceTree = isWorkspaceTree(SOURCE_ROOT);
  const workspaceGovernedDirs = workspaceTree ? new Set(governedDirs(SOURCE_ROOT, ROOT_LOCKFILE)) : null;
  for (const project of borrowedProjects) {
    const projectRoot = path.join(world.repoRoot, project);
    fs.mkdirSync(projectRoot, { recursive: true });
    copyIfPresent(path.join(SOURCE_ROOT, project, 'package.json'), path.join(projectRoot, 'package.json'));
    copyIfPresent(path.join(SOURCE_ROOT, project, 'package-lock.json'), path.join(projectRoot, 'package-lock.json'));
    const sourceModules = path.join(SOURCE_ROOT, project, 'node_modules');
    if (fs.existsSync(sourceModules)) {
      fs.symlinkSync(sourceModules, path.join(projectRoot, 'node_modules'), 'dir');
      continue;
    }
    if (requiredBorrows.has(project)) {
      const hoistedByWorkspace = workspaceTree
        && workspaceGovernedDirs.has(project)
        && fs.existsSync(path.join(SOURCE_ROOT, 'node_modules'));
 // The workspace's hoisted root node_modules is symlinked into this world below (the
 // `copyIfPresent(... 'package.json' ...)` + root-node_modules symlink a few lines down) --
 // nothing further to borrow for this project here, and resolving a bare require from inside
 // it walks up to that same root node_modules exactly as the real workspace install does.
      if (hoistedByWorkspace) continue;
      throw new Error(
        `gate-native-counter-fixture: ${requiredBorrows.get(project)} at `
        + `${path.join(project, 'node_modules')} (install them in ${project}/)`,
      );
    }
  }
  copyIfPresent(path.join(SOURCE_ROOT, 'package.json'), path.join(world.repoRoot, 'package.json'));
  copyIfPresent(path.join(SOURCE_ROOT, 'package-lock.json'), path.join(world.repoRoot, 'package-lock.json'));
  copyIfPresent(path.join(SOURCE_ROOT, '.node-version'), path.join(world.repoRoot, '.node-version'));
  copyIfPresent(path.join(SOURCE_ROOT, LINT_MASK_REL), path.join(world.repoRoot, LINT_MASK_REL));
  if (fs.existsSync(path.join(SOURCE_ROOT, 'node_modules'))) {
    fs.symlinkSync(path.join(SOURCE_ROOT, 'node_modules'), path.join(world.repoRoot, 'node_modules'), 'dir');
  }

 // Source == destination, both repo-relative: the file is copied into the world at the same
 // relative path it has in this tree. Every path is built from the layout table's directory.
 //
 // These entries are the SEEDS of a relative-require closure (below), not a hand-kept list of
 // everything copied: the non-bin files the copied runner reaches by `require` are followed
 // automatically, and an escaping require (e.g. tools/lib-test-env.js ->
 // ../<ctm-dir>/lib/tier-constants.js) is copied at its same relative path instead of
 // silently dropped. Explicit entries remain only for files the closure cannot SEE -- a shell/fs
 // read rather than a require (the PATH-shadowing shims below, marked where they are copied).
 // The shipped packages/ctm/lib/tier-constants.js is NOT listed here: the closure reaches it
 // through the CTM runner (its bin/run-test-suite.js) -> the copied tools/lib-test-env.js.
  const copiedProjectFiles = [
    `${CTM_DIR}/bin/run-test-suite.js`,
    `${CTM_DIR}/bin/run-first-file.js`,
    `${CTM_DIR}/bin/test-cli-args.js`,
    `${CTM_DIR}/lib/env-flags.js`,
    `${CTM_DIR}/tests/helpers/reap-stuck-spawn-helpers.js`,
    `${AGENT_DIR}/tests/run-hermetic.js`,
    `${AGENT_DIR}/tests/run-hermetic-lib.js`,
    `${AGENT_DIR}/tests/run-changed.js`,
    `${CTM_DIR}/tests/env-guard.js`,
    `${CTM_DIR}/lib/hermetic-agent-child-process-preload.js`,
    `${CTM_DIR}/lib/hermetic-agent-launch-guard.js`,
    `${SHARED_DIR}/network/external-network-guard.js`,
 // tools/lib-test-env.js preloads the live-data shield into every test child;
 // the shield requires the guard beside it at load time.
    `${SHARED_DIR}/live-data-shield.cjs`,
    `${SHARED_DIR}/live-data-guard.js`,
 // The guard reads the legacy home's name from the brand table beside the repository layout.
    `${LAYOUT_DIRS.installer}/lib/brand.js`,
    `${SHARED_DIR}/log-dedupe.js`,
 // Sandbox CLI env: tools/lib-test-env.js resolves
 // packages/shared/sandbox-cli-env.js LAZILY (call-time require, so a load-time copy list
 // never sees it), and that module's SHIM_DIR is packages/shared/sandbox-shims. A fixture
 // world without them fails inside the wrapper before any test body runs. That
 // module's own pure closure -- the GitHub env scrub and the error vocabulary it
 // builds on -- is required at LOAD time (./github-session-env, which requires
 // ./github-account-selection), so both are copied here too.
    `${SHARED_DIR}/sandbox-cli-env.js`,
    `${SHARED_DIR}/github-session-env.js`,
    `${SHARED_DIR}/github-account-selection.js`,
 // [non-require] PATH-shadowing executables, found on PATH -- no require reaches them, so the
 // closure above cannot see them and they stay explicit.
    `${SHARED_DIR}/sandbox-shims/gh`,
    `${SHARED_DIR}/sandbox-shims/open`,
    `${SHARED_DIR}/sandbox-shims/xdg-open`,
 // tools/ is copied wholesale, so every module the copied bin scripts require at LOAD time must
 // be here too: tools/test-input-digest.js takes this tree's bin-directory name and project dirs
 // from packages/shared/repo-root.js + tools/lib-repo-layout.js, and tools/with-test-slots.js reaches it
 // through tools/test-runner-adapter.js before any phase runs.
    `${SHARED_DIR}/repo-root.js`,
 // the export layout owner stamp requires packages/shared/platform/procfs at LOAD time
 // tools/ is copied wholesale, so the gate's export-layout `--select` probe loads it;
 // without it the probe crashes and the nested gate reports "export-layout selection probe failed".
    `${SHARED_DIR}/platform/procfs.js`,
 // tools/test-slot-delegation/parts/02-release-loan.js reaches rename through the platform seam at
 // LOAD time (fs-replace -> secure-fs -> fs-path), and tools/ is copied wholesale.
    `${SHARED_DIR}/platform/fs-replace.js`,
    `${SHARED_DIR}/platform/secure-fs.js`,
    `${SHARED_DIR}/platform/fs-path.js`,
 // tools/bounded.js (the supervisor the gate runs under) requires the restart-inhibitor
 // registry client at LOAD time. Seeding it lets requireClosure carry that client
 // and its own requires; without it the copied bounded.js dies with MODULE_NOT_FOUND before it
 // ever spawns the gate.
    'tools/bounded.js',
  ];
 // The copied runner's relative-require closure, ROOTED AT THE REPOSITORY so an escaping require is
 // followed (requireClosure resolves a `../` specifier against the source root, not against tools/).
 // The entries above are the seeds; every file they reach by require -- inside tools/ or outside it --
 // is copied at its same relative path. This is what makes a later escaping require impossible to
 // forget: moved the tier constants into the SHIPPED packages/ctm/lib/
 // tier-constants.js and every fixture that hand-listed its copy broke. Re-copying a tools/ file that
 // the wholesale `fs.cpSync` above already placed is a harmless no-op at the same path.
  for (const relative of new Set([...copiedProjectFiles, ...requireClosure(SOURCE_ROOT, copiedProjectFiles)])) {
    copyIfPresent(path.join(SOURCE_ROOT, relative), path.join(world.repoRoot, relative));
  }

 // The three shims are PATH-shadowing executables: the copy must keep its mode
 // (copyFileSync carries the source mode through umask, but `gh`/`open`/`xdg-open`
 // silently becoming non-executable is exactly the fail-open this fixture must not
 // have), so the mode is set explicitly to match this file's own gateScript chmod.
  for (const shim of ['gh', 'open', 'xdg-open']) {
    const copiedShim = path.join(world.repoRoot, SHARED_DIR, 'sandbox-shims', shim);
    if (fs.existsSync(copiedShim)) fs.chmodSync(copiedShim, 0o755);
  }

 // The borrowed installations are SYMLINKS, and git never matches a
 // trailing-slash ("directory-only") pattern against a symlink entry -- so
 // `/node_modules/` would let every borrowed tree into `git add -A` and into
 // this fixture's tracked baseline tree. These anchored,
 // no-trailing-slash rules -- one per borrowed project (the extra project only in the
 // certification-baseline world of a tree that carries it) -- are what keeps them out (the same rule
 // tests/helpers/deflake-fixture.js documents).
  const ignoredBorrowedLinks = [
    '/node_modules', ...borrowedProjects.map((dir) => `/${dir}/node_modules`),
  ];
 // Real directories this world's own runners create, never symlinks -- the
 // directory-only form stays correct (and stays ignored).
  const ignoredMetadata = ['/tests/.results/', '/tests/.timings.json'];
  for (const dir of [CTM_DIR, AGENT_DIR]) {
    ignoredMetadata.push(`/${dir}/tests/.results/`, `/${dir}/tests/.timings.json`, `/${dir}/tests/.quarantine-streaks.json`);
  }
  for (const dir of [SHARED_DIR, INSTALLER_DIR]) {
    ignoredMetadata.push(`/${dir}/tests/.results/`, `/${dir}/tests/.timings.json`);
  }
  if (certificationBaseline && HAS_RELAY) {
    ignoredMetadata.push(
      `/${RELAY_DIR}/tests/.results/`,
      `/${RELAY_DIR}/tests/.timings.json`,
      `/${RELAY_DIR}/tests/.quarantine-streaks.json`,
    );
  }
  writeFile(world.repoRoot, '.gitignore', `${[...ignoredBorrowedLinks, ...ignoredMetadata].join('\n')}\n`);
  writeFile(world.repoRoot, '.node-version', fs.readFileSync(path.join(SOURCE_ROOT, '.node-version'), 'utf8'));
  writeFile(world.repoRoot, 'tests/dynamic-requires.json', JSON.stringify({ version: 1, sites: [] }));

  for (const project of [CTM_DIR, AGENT_DIR]) {
    writeFile(world.repoRoot, `${project}/tests/test-groups.json`, JSON.stringify({ groups: {}, membership: {} }));
    writeFile(world.repoRoot, `${project}/tests/quarantine.json`, JSON.stringify({ entries: [] }));
  }

  const selectedFiles = Object.fromEntries(Object.entries(FILES).filter(([id]) => (
    planMode || (id !== 'sharedHidden' && id !== 'createE2e')
  )));
  if (certificationBaseline) {
    if (HAS_RELAY) {
 // Its own REAL owner for that project. It is not a contract input, so no --commit/--fast case in
 // this fixture can select it: the baseline inventory reaches it through the planner's whole-tree
 // obligation instead.
      selectedFiles[RELAY_COUNTER_ID] = BASELINE_FILES.relayUnit;
    }
    writeFile(world.repoRoot, BASELINE_FILES.renderSpec, [
      "'use strict';",
      "// A browser row for the baseline inventory: every ctm-render-* phase is a non-node stub in",
      "// this fixture, so this spec is never executed here -- it exists to prove the baseline plan",
      "// records a rendering spec as not-impacted instead of claiming Node or browser coverage.",
      "module.exports = { baselineInventoryRow: true };",
      '',
    ].join('\n'));
  }
 // The ONE counter identity list this world reports, in this order: the ORIGINAL COUNTER_IDS for
 // every pre-existing world (so every existing expectation keeps its exact keys, including the
 // explicit 0 for a file a planMode:false world does not create), with the extra owner appended
 // ONLY by the certification-baseline world of a tree that carries that project. `readCounters()` and
 // `world.counterIds` both read THIS value, so an expectation built from counterIds can never
 // disagree with what is reported: an id a world does not run is present with 0, never a missing key.
  const counterIds = certificationBaseline && HAS_RELAY ? [...COUNTER_IDS, RELAY_COUNTER_ID] : COUNTER_IDS;
  const contracts = Object.entries(contractTests({ planMode })).map(([component, tests]) => ({
    id: `native-counter-${component}`,
    component,
    inputs: component === 'create-memda'
      ? [`${CTM_DIR}/server.js`, `${INSTALLER_DIR}/lib/runtime-closure-policy.json`]
      : [`${CTM_DIR}/server.js`],
    tests,
    lane: `native-counter-${component}`,
    command: 'inert fixture metadata; never executed',
  }));
  writeFile(world.repoRoot, 'tests/test-contracts.json', JSON.stringify({ version: 1, contracts }));

  writeFile(world.repoRoot, `${CTM_DIR}/server.js`, 'module.exports = {};\n');
  writeFile(world.repoRoot, `${CTM_DIR}/lib/legacy.js`, "module.exports = 'baseline';\n");
  writeFile(world.repoRoot, `${AGENT_DIR}/lib/legacy.js`, "module.exports = 'baseline';\n");
  writeFile(world.repoRoot, `${INSTALLER_DIR}/lib/runtime-closure-policy.json`, JSON.stringify({ policy: 'baseline' }));

  for (const [id, relativeFile] of Object.entries(selectedFiles)) {
    const counterPath = path.join(world.countersRoot, `${id}.count`);
    world.counterPaths[id] = counterPath;
    const requires = [];
    if (id === 'ctmUnit' || id === 'ctmIntegration') requires.push('../lib/legacy');
    if (id === 'ctmIntegration') requires.push('../server');
    if (id === 'memdaUnit' || id === 'memdaIntegration') requires.push('../lib/legacy');
    if (id === 'createUnit') requires.push('../lib/runtime-closure-policy.json');
    writeFile(world.repoRoot, relativeFile, counterTestSource(counterPath, {
      requires,
      childProcessProbe: id === 'createE2e',
    }), 0o600);
  }

  writePhasesFile(world, extraPhaseCommands);
  const fixtureEnv = gitEnvFor(world.repoRoot);
  sh('git', ['init', '-q', '-b', 'main'], world.repoRoot, fixtureEnv);
  sh('git', ['config', 'user.name', 'Gate Native Counter Fixture'], world.repoRoot, fixtureEnv);
  sh('git', ['config', 'user.email', 'gate-native-counter@example.test'], world.repoRoot, fixtureEnv);
  sh('git', ['config', 'commit.gpgsign', 'false'], world.repoRoot, fixtureEnv);
  sh('git', ['add', '-A'], world.repoRoot, fixtureEnv);
  sh('git', ['commit', '-qm', 'private native gate baseline'], world.repoRoot, fixtureEnv);
  world.tree = sh('git', ['rev-parse', 'HEAD^{tree}'], world.repoRoot, fixtureEnv).trim();
 // The commit the world is checked out at. A --certification-baseline plan binds exactly this
 // object id, so the assertion reads it once, here, instead of re-deriving git state in a test.
  world.headOid = sh('git', ['rev-parse', 'HEAD'], world.repoRoot, fixtureEnv).trim();

  world.writeChanges = ({ server = false, legacy = false, closurePolicy = false } = {}) => {
    if (server) writeFile(world.repoRoot, `${CTM_DIR}/server.js`, 'module.exports = { changed: true };\n');
    if (legacy) {
      writeFile(world.repoRoot, `${CTM_DIR}/lib/legacy.js`, "module.exports = 'changed';\n");
      writeFile(world.repoRoot, `${AGENT_DIR}/lib/legacy.js`, "module.exports = 'changed';\n");
    }
    if (closurePolicy) writeFile(world.repoRoot, `${INSTALLER_DIR}/lib/runtime-closure-policy.json`, JSON.stringify({ policy: 'changed' }));
  };
  world.readCounter = (id) => {
    if (!world.counterPaths[id]) return 0;
    try { return Number(fs.readFileSync(world.counterPaths[id], 'utf8')); }
    catch (error) { if (error?.code === 'ENOENT') return 0; throw error; }
  };
 // Over this world's own counterIds -- the SAME list world.counterIds exports (set at the end of
 // this factory), so a caller that builds an expected vector from counterIds gets exactly the keys
 // this reader returns.
  world.readCounters = () => Object.fromEntries(world.counterIds.map((id) => [id, world.readCounter(id)]));
 // `extraEnv` (optional): keys set on the gate child AFTER the sanitized base -- e.g. a case that
 // pins CTM_GATE_PLANNER_AUTHORITY=0 to exercise the legacy shell class fallback.
  world.runGate = async (label, args, extraEnv = {}) => {
    const stdoutPath = path.join(world.outputRoot, `${label}.stdout.log`);
    const stderrPath = path.join(world.outputRoot, `${label}.stderr.log`);
    let stdoutFd;
    let stderrFd;
    let child;
    let errorCode = null;
    let close;
    try {
      stdoutFd = fs.openSync(stdoutPath, 'wx', 0o600);
      stderrFd = fs.openSync(stderrPath, 'wx', 0o600);
      const childEnv = {
        ...sanitizedGitEnv(),
        ...gitEnvFor(world.repoRoot),
        TMPDIR: world.tempRoot,
        XDG_CACHE_HOME: path.join(world.root, 'xdg-cache'),
 // The gate keeps its run records under ${XDG_STATE_HOME:-$HOME/.local/state}; HOME is the fixture repo,
 // so without a pinned state root (a plain `node --test` on a host with none set) the records land INSIDE
 // the repo and read as unmapped staged inputs. Pinned beside the repo, never in it.
        XDG_STATE_HOME: path.join(world.root, 'xdg-state'),
        PATH: [path.dirname(process.execPath), process.env.PATH || ''].filter(Boolean).join(path.delimiter),
      };
      for (const key of [
        'CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_DIR', 'CTM_TEST_BROKER_PROTOCOL_VERSION',
        'CTM_TEST_SLOT_RESERVATION', 'CTM_TEST_PARENT_PROCESS_REGISTRY',
      ]) {
        if (process.env[key] !== undefined) childEnv[key] = process.env[key];
      }
 // Isolation (explicit fixed prefix/suffix matrix, never a broad CTM_TEST_*
 // sweep): an invocation-owned artifact destination inherited from the
 // OUTER run (tools/test-fixture.js's buildHermeticTestEnv, tools/deflake.sh's
 // RUN_RESULT, an operator's shell) would otherwise be the exact path every
 // nested CTM/Memda producer writes. Dropping these 12 keys makes each child
 // runner derive its own repo-local per-process result/timing default inside
 // this fixture world and the fixture HOME's machine flake ledger
 // (XDG_CACHE_HOME below). Everything else stays inherited unchanged:
 // CTM_TEST_CHILD_DATA_DIR, NODE_OPTIONS preload/diagnostic guards, the
 // data/network guards, the broker CONTEXT/DIR/PROTOCOL/SLOT_RESERVATION/
 // PARENT_PROCESS_REGISTRY, deadlines and widths.
      for (const prefix of ['CTM', 'MEMDA', 'ROOT']) {
        for (const suffix of ['_TEST_RESULT_PATH', '_TEST_TIMING_PATH', '_TEST_FLAKY_LEDGER_PATH', '_TEST_QUARANTINE_STREAKS_PATH']) {
          delete childEnv[`${prefix}${suffix}`];
        }
      }
      delete childEnv.NODE_TEST_CONTEXT;
      Object.assign(childEnv, extraEnv);
      child = spawn('/bin/bash', [world.gateScript, ...args, '--phases-file', world.phasesFile], {
        cwd: world.repoRoot,
        env: childEnv,
        stdio: ['ignore', stdoutFd, stderrFd],
      });
      child.on('error', (error) => {
        if (errorCode === null) errorCode = String(error?.code || error?.name || 'unknown').slice(0, 80);
      });
      close = await new Promise((resolve) => child.once('close', (status, signal) => resolve({ status, signal: signal || null })));
    } catch (error) {
      if (errorCode === null) {
        errorCode = stdoutFd === undefined || stderrFd === undefined
          ? 'fixture-log-open-error'
          : String(error?.code || error?.name || 'unknown').slice(0, 80);
      }
    } finally {
      for (const which of ['stdoutFd', 'stderrFd']) {
        const ownedFd = which === 'stdoutFd' ? stdoutFd : stderrFd;
        if (which === 'stdoutFd') stdoutFd = undefined;
        else stderrFd = undefined;
        if (ownedFd === undefined) continue;
        try {
          fs.closeSync(ownedFd);
        } catch {
          if (errorCode === null) errorCode = 'fixture-log-close-error';
        }
      }
    }
    const joined = !!close && close.signal === null && Number.isSafeInteger(close.status);
    const result = {
      errorCode,
      status: close ? close.status : null,
      signal: close ? close.signal : null,
      stdoutPath,
      stderrPath,
      stdout: fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, 'utf8') : '',
      stderr: fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : '',
      joined,
    };
 // Emitted BEFORE the result is returned, so the record reaches the outer TAP receipt even when the
 // caller asserts on the result and throws: a nested failure stays a failure, never a rewritten
 // success, and the returned values above are exactly what they were before this call.
    emitNestedGateDiagnostic(t, result, label);
    return result;
  };
  world.files = selectedFiles;
  world.counterIds = counterIds;
  world.shQuote = shQuote;
 // The phase name -> `PHASE_CMD_<name>` variable the gate itself reads, so a case that stubs a
 // phase at run time spells the override exactly like this fixture's own overrides.
  world.phaseCommandVar = phaseCommandVar;
  return world;
}

module.exports = { FILES, COUNTER_IDS, BASELINE_FILES, makeGateNativeCounterFixture };

'use strict';
// @test-inputs: ../lib/landing/failure-attribution.js ../lib/landing/culprit.js ../lib/landing/failure-identity.js fixtures/landing/verify-test-substrate-freeze.log.txt
// @test-inputs: ../lib/landing/fence-decision.js ../lib/landing/never-block.js ../fixtures/phases/*.log.txt ../phases/unattributable.json
// `lib/landing/failure-attribution.js`: ATTRIBUTABLE UNITS, and the culprit scan's `unrunnable` details.
//
// Tier: unit. The fixtures are three sample gate sections, with the repo root replaced by
// /tmp/scratch-root. Every project directory in them comes from `projectDirs()` (the layout
// table), never from a literal: this file is `packages/ctm/tests/…` here and `packages/ctm/tests/…`
// in the OSS export, and tools/layout-literal-lint.js fails a test that spells either tree.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const attribution = require('../lib/landing/failure-attribution');
const culprit = require('../lib/landing/culprit');
const failureIdentity = require('../lib/landing/failure-identity');
// The scratch repositories the `not_in_train_tree` case builds, exactly as tests/landing-culprit.test.js
// does: a real git repository under os.tmpdir(), never a write inside this tree.
const { createWorldRegistry } = require('./helpers/landing-world');
// The CTM workspace directory (derived from the repo layout).
const { projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;

const { mkTmp, initRepo, runOk, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- fixture gate sections -----------------------------------------------------------

// A `privacy` phase whose findings name the file, and whose verdict line names only the phase. The
// `[privacy] … scanned=… findings=…` lines are the phase's own summaries and are never findings.
const PRIVACY_SECTION = [
  '[test-gate] >>> privacy',
  '[privacy] paths clean scanned=1230 findings=0 review=0',
  '[privacy] secrets leak scanned=1230 findings=5 review=0',
  '[privacy] gitleaks clean scanned=1230 findings=0 review=0',
  `${CTM_DIR}/tests/agent-cli-update-wait.test.js:106 secrets labelled-secret`,
  '[privacy] verdict leak',
  '[test-gate] FAIL  privacy (exit 1, 9s wall, 13.0 cpu-s, 1.44 cores, idle@start 0.1, foreign-test-procs 55)',
].join('\n');

// `doc-lint`'s staleness row, whose path is ABSOLUTE inside the verifier's own worktree.
const DOC_LINT_SECTION = [
  '[test-gate] >>> doc-lint',
  `[generate-doc-index] FAIL: /tmp/scratch-root/.worktrees/land-verify-main-000000000000/${CTM_DIR}/docs/INDEX.html is stale (regeneration differs) -- run: node tools/generate-doc-index.js --docs-dir /tmp/scratch-root/.worktrees/land-verify-main-000000000000/${CTM_DIR}/docs`,
].join('\n');

// `export-layout` relays the export-shaped TAP rows; the duplicate `not ok 4` line is real.
const EXPORT_LAYOUT_FILE = `${CTM_DIR}/tests-integration/permission-intent-schema.test.js`;
const EXPORT_LAYOUT_CASES = [
  'normalizeExpectedIntent applies legacy aliases onto canonical keys',
  'normalizeExpectedIntent prefers an already-canonical key over its alias',
  'normalizeExpectedIntent does not apply aliases when CTM_PERMISSION_INTENT_ALIASES=0',
];
const EXPORT_LAYOUT_SECTION = [
  '[test-gate] >>> export-layout',
  `export-layout: ${EXPORT_LAYOUT_FILE} fails in the export layout as packages/ctm/tests-integration/permission-intent-schema.test.js (pass 7, fail 3; counts from footer; exit 1; tap tap-unattributed)`,
  `export-layout:   not ok 4 - ${EXPORT_LAYOUT_CASES[0]}`,
  `export-layout:   not ok 5 - ${EXPORT_LAYOUT_CASES[1]}`,
  `export-layout:   not ok 7 - ${EXPORT_LAYOUT_CASES[2]}`,
  `export-layout:   not ok 4 - ${EXPORT_LAYOUT_CASES[0]}`,
  '[test-gate] FAIL  export-layout (exit 1, 775s wall, 634.0 cpu-s, 0.82 cores, idle@start 6.7, foreign-test-procs 18)',
].join('\n');

// The unattributable section: a phase header with nothing under it that names a file.
const MEMDA_UNIT_SECTION = [
  '[test-gate] >>> memda-unit',
  '[run-hermetic] FAIL (introduced 1, pre-existing 0)',
].join('\n');

// A `test-substrate` red — the phase printed ONE violation row
// (`  - <path>: <n> lines exceeds its freeze <m> …`) inside its own section,
// with no `test-substrate:` prefix, and at first no rule read it.
const FREEZE_FIXTURE = path.join(__dirname, 'fixtures', 'landing', 'verify-test-substrate-freeze.log.txt');

// The phase identity the gate mints for a `[test-gate] failing: phase=<p>` line
// (failure-identity.js:274) — the shape both the unattributable case and the end-to-end case below hand over.
function phaseIdentity(phase) {
  return { kind: 'phase', phase, key: phase, project: null, detail: [], reason: null, loadAttributed: false };
}

// --- the three section parsers --------------------------------------------------

test('privacyPaths names the file the phase printed, and no summary line', () => {
  assert.deepEqual(attribution.privacyPaths(PRIVACY_SECTION), [`${CTM_DIR}/tests/agent-cli-update-wait.test.js`]);
  // Not a section at all: nothing to attribute, and never a throw.
  assert.deepEqual(attribution.privacyPaths(null), []);
  assert.deepEqual(attribution.privacyPaths('[privacy] secrets leak scanned=1230 findings=5 review=0\n'), []);
});

test('docIndexPaths makes the verifier-absolute stale index repo-relative', () => {
  assert.deepEqual(attribution.docIndexPaths(DOC_LINT_SECTION), [`${CTM_DIR}/docs/INDEX.html`]);
  // A path no project directory of this tree appears in is never guessed at.
  assert.deepEqual(
    attribution.docIndexPaths('[generate-doc-index] FAIL: /nowhere/docs/INDEX.html is stale (regeneration differs)\n'),
    [],
  );
});

test('exportLayoutUnits opens one test unit per file and dedupes its case titles in order', () => {
  const units = attribution.exportLayoutUnits(EXPORT_LAYOUT_SECTION);
  assert.equal(units.length, 1);
  const [unit] = units;
  assert.equal(unit.kind, 'test');
  assert.equal(unit.phase, 'export-layout');
  assert.equal(unit.file, EXPORT_LAYOUT_FILE);
  assert.deepEqual(unit.paths, [EXPORT_LAYOUT_FILE]);
  assert.deepEqual(unit.cases, EXPORT_LAYOUT_CASES, 'the repeated `not ok 4` row is one case');
  assert.equal(unit.identityKey, failureIdentity.identityKey(phaseIdentity('export-layout')));
});

// An `export-layout` file the phase ITSELF excused
// (`quarantined: <file> :: …; not counted as a failure`) is not a failure the run named, so it must yield
// no unit — while a real failing file beside it still does.
const EXCUSED_FILE = `${CTM_DIR}/tests-integration/gate-hooks-inconclusive.test.js`;
const REAL_FAILING_FILE = `${CTM_DIR}/tests-integration/split-file-rebase.test.js`;
const EXPORT_LAYOUT_MIXED_SECTION = [
  '[test-gate] >>> export-layout',
  `export-layout: ${EXCUSED_FILE} fails in the export layout as tests-integration/gate-hooks-inconclusive.test.js (pass 11, fail 2; counts from footer; exit 1; tap complete)`,
  'export-layout:   not ok 10 - nightly: GATE_STATUS 3 writes external INCONCLUSIVE evidence and exits 1',
  `export-layout: ${REAL_FAILING_FILE} fails in the export layout as tests-integration/split-file-rebase.test.js (pass 0, fail 1; counts from footer; exit 1; tap complete)`,
  'export-layout:   not ok 1 - tests-integration/split-file-rebase.test.js',
  `export-layout: quarantined: ${EXCUSED_FILE} :: (file) (tests/quarantine.json); not counted as a failure`,
].join('\n');

test('an export-layout file the phase excused yields NO unit; a real failing one still does', () => {
  const { units, unattributable } = attribution.unitsFromFailure(
    [phaseIdentity('export-layout')], EXPORT_LAYOUT_MIXED_SECTION,
  );
  assert.deepEqual(units.map((unit) => unit.file), [REAL_FAILING_FILE],
    'only the non-excused file becomes a unit');
  assert.ok(units.every((unit) => unit.kind === 'test'), 'and it is a real test unit');
  assert.deepEqual(unattributable, [], 'the phase named a real file, so it is not unattributable');
  // The SAME shared reader the fence uses names the excused file — the unit layer and the identity layer
  // agree on which spelling of the file is excused.
  assert.deepEqual(failureIdentity.quarantinedFilesFromLog(EXPORT_LAYOUT_MIXED_SECTION), [EXCUSED_FILE]);
  // Control: with the excuse line removed, BOTH files are units — the rule drops the excused file, never
  // the export-layout phase.
  const noExcuse = EXPORT_LAYOUT_MIXED_SECTION.split('\n').filter((line) => !line.includes('quarantined:')).join('\n');
  const control = attribution.unitsFromFailure([phaseIdentity('export-layout')], noExcuse);
  assert.deepEqual(control.units.map((unit) => unit.file), [EXCUSED_FILE, REAL_FAILING_FILE],
    'without the excuse both files are units');
});

test('splitPhaseSections cuts at each `[test-gate] >>>` header and keys by phase', () => {
  const sections = attribution.splitPhaseSections([PRIVACY_SECTION, DOC_LINT_SECTION, EXPORT_LAYOUT_SECTION].join('\n'));
  assert.deepEqual([...sections.keys()], ['privacy', 'doc-lint', 'export-layout']);
  assert.equal(sections.get('privacy'), PRIVACY_SECTION);
  assert.equal(sections.get('doc-lint'), DOC_LINT_SECTION);
  assert.equal(sections.get('export-layout'), EXPORT_LAYOUT_SECTION);
  assert.deepEqual([...attribution.splitPhaseSections('no gate phase here\n').keys()], []);
});

// --- the unattributable section + the end-to-end reduction ---------------------------------------------------------------

test('a phase section that names no file is `unattributable`, not a guessed unit', () => {
  const identity = phaseIdentity('memda-unit');
  const { units, unattributable } = attribution.unitsFromFailure([identity], MEMDA_UNIT_SECTION);
  assert.deepEqual(units, []);
  assert.deepEqual(unattributable, [failureIdentity.identityKey(identity)]);
});

test('a privacy FAIL reduces to ONE static unit through identitiesFromLog', () => {
  const log = `${PRIVACY_SECTION}\n[test-gate] failing: phase=privacy rc=1 at=2026-11-14T00:00:00Z\n`;
  const { identities } = failureIdentity.identitiesFromLog(log);
  const phase = identities.find((identity) => identity.kind === 'phase');
  assert.ok(phase, `the failing phase names an identity: ${JSON.stringify(identities)}`);
  const { units, unattributable } = attribution.unitsFromFailure(identities, log);
  assert.deepEqual(unattributable, []);
  assert.deepEqual(units, [{
    kind: 'static',
    identityKey: failureIdentity.identityKey(phase),
    phase: 'privacy',
    file: null,
    cases: [],
    paths: [`${CTM_DIR}/tests/agent-cli-update-wait.test.js`],
  }]);
});

test('a lint identity keeps its own command and reads the files out of its violation rows', () => {
  // `  - <path>:<line>  <snippet>` is a real lint row (tools/tier-placement-lint.js:214), and the rows are
  // what `failureIdentity.violationLines` trims onto `identity.detail`.
  const identity = {
    kind: 'lint',
    phase: 'ctm-lint',
    key: 'node tools/tier-placement-lint.js --config lint/test-tier.config.json',
    project: CTM_DIR,
    detail: [
      `${CTM_DIR}/lib/landing/culprit.js:12  requires a db-backed module`,
      `${CTM_DIR}/lib/landing/culprit.js:12  requires a db-backed module`,
      `${CTM_DIR}/lib/landing/train.js:9  requires a db-backed module`,
    ],
    reason: null,
    loadAttributed: false,
  };
  const { units, unattributable } = attribution.unitsFromFailure([identity], '');
  assert.deepEqual(unattributable, []);
  assert.deepEqual(units, [{
    kind: 'lint',
    identityKey: failureIdentity.identityKey(identity),
    phase: 'ctm-lint',
    file: null,
    cases: [],
    paths: [`${CTM_DIR}/lib/landing/culprit.js`, `${CTM_DIR}/lib/landing/train.js`],
  }]);
});

test('a test identity carries its file as its path and its row text as its case titles', () => {
  const identity = {
    kind: 'test',
    phase: 'ctm-unit',
    key: `${CTM_DIR}/tests/agent-cli-update-wait.test.js`,
    project: null,
    detail: [],
    reason: 'waits for the agent CLI to exit; reports the exit code',
    loadAttributed: false,
  };
  const { units } = attribution.unitsFromFailure([identity], '');
  assert.deepEqual(units, [{
    kind: 'test',
    identityKey: failureIdentity.identityKey(identity),
    phase: 'ctm-unit',
    file: identity.key,
    cases: ['waits for the agent CLI to exit', 'reports the exit code'],
    paths: [identity.key],
  }]);
});

// --- a phase with no specific rule that NAMES ITS FILE ---------------------------------

describe('a static red that names its file gets a unit', () => {
  // The row's path is read from the fixture, not spelled here: the OSS export rewrites a `bin/` path
  // literal in test source to its `tools/` home but ships the fixture transcript verbatim, so a
  // spelled literal disagrees with the fixture in the export layout.
  const FREEZE_ROW_PATH = (fs.readFileSync(FREEZE_FIXTURE, 'utf8').match(/^ {2}- (\S+\/test-slot-broker\/init\/02\.js):/m) || [])[1];

  test('the fixture names the frozen file row', () => {
    assert.match(String(FREEZE_ROW_PATH), /test-slot-broker\/init\/02\.js$/);
  });

  test('phaseViolationPaths reads the `  - <path>: <text>` rows and nothing else', () => {
    assert.deepEqual(
      attribution.phaseViolationPaths('[test-gate] >>> test-substrate\n  - bin/a/01.js: too big\nA ceiling moves only in an isolated commit\n'),
      ['bin/a/01.js'],
    );
    // A row whose token is not path-shaped (prose, or a bare identifier) contributes nothing, and a
    // phase section that names no file at all stays empty — that is (e)'s job, not a guess here.
    assert.deepEqual(attribution.phaseViolationPaths('  - something went wrong here\n'), []);
    assert.deepEqual(attribution.phaseViolationPaths('[run-hermetic] FAIL (introduced 1, pre-existing 0)\n'), []);
    assert.deepEqual(attribution.phaseViolationPaths(null), []);
  });

  test('the live test-substrate red reduces to ONE static unit naming its path', () => {
    const log = fs.readFileSync(FREEZE_FIXTURE, 'utf8');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    assert.strictEqual(sawGatePhase, true, 'the fixture is a gate transcript');
    assert.deepEqual(identities.map((identity) => `${identity.kind}/${identity.phase}`), ['phase/test-substrate']);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(unattributable, [], 'the phase is no longer unattributable');
    assert.deepEqual(units, [{
      kind: 'static',
      identityKey: failureIdentity.identityKey(identities[0]),
      phase: 'test-substrate',
      file: null,
      cases: [],
      paths: [FREEZE_ROW_PATH],
    }]);
    // Where the row sits: INSIDE the phase's own `[test-gate] >>> test-substrate` section — the
    // section opens at the header and runs to the next header, so the row at the section's tail and
    // the `[test-gate] FAIL test-substrate` line after it are both in it (no prefix on the row).
    const sections = attribution.splitPhaseSections(log);
    assert.ok(sections.get('test-substrate').includes(FREEZE_ROW_PATH), 'the section carries the row');
  });
});

// --- the culprit scan's `unrunnable` details -------------------------------------------------

describe('the `unrunnable` verdicts name WHICH refusal fired', () => {
  const members = [
    { id: 'm1', tip: 'a'.repeat(40) },
    { id: 'm2', tip: 'b'.repeat(40) },
  ];

  test('findCulprit with nothing runnable says `no_runnable_identity`', async () => {
    const result = await culprit.findCulprit({
      members,
      identities: [phaseIdentity('export-layout')],
    });
    assert.equal(result.reason, 'unrunnable');
    assert.equal(result.detail, 'no_runnable_identity');
    assert.equal(result.runs, 0);
    assert.equal(result.culprit, null);
  });

  test('findCulprit with one member says `too_few_members`', async () => {
    const result = await culprit.findCulprit({
      members: [members[0]],
      identities: [{
        kind: 'test', phase: 'ctm-unit', key: `${CTM_DIR}/tests/x.test.js`, project: null, detail: [],
      }],
    });
    assert.equal(result.reason, 'unrunnable');
    assert.equal(result.detail, 'too_few_members');
    assert.equal(result.runs, 0);
  });

  test('findCulprit names the path no train tree carries', async () => {
    // The only refusal that needs a built train, so it runs against a real scratch repository: two
    // members, and a test file none of their trees has (`train.rerunOnBase` would skip it, which would
    // read as "reproduced nowhere" — a flake verdict for something that was never runnable).
    const repo = mkTmp('landing-attribution-');
    initRepo(repo);
    writeFiles(repo, { 'base.txt': 'base\n' });
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const scratchMembers = ['m1', 'm2'].map((name) => {
      runOk(repo, ['checkout', '-q', '-b', name, 'main']);
      writeFiles(repo, { [`${name}.txt`]: `${name}\n` });
      runOk(repo, ['add', '-A']);
      runOk(repo, ['commit', '-qm', name]);
      return { id: name, tip: runOk(repo, ['rev-parse', 'HEAD']).trim(), branch: name, title: name };
    });
    const key = `${CTM_DIR}/tests/absent.test.js`;
    const result = await culprit.findCulprit({
      workdir: repo,
      base,
      members: scratchMembers,
      identities: [{ kind: 'test', phase: 'ctm-unit', key, project: null, detail: [] }],
    });
    assert.equal(result.reason, 'unrunnable');
    assert.equal(result.detail, `not_in_train_tree:${key}`);
    assert.equal(result.runs, 0);
  });

  test('reproducesAt with only a phase identity says `no_runnable_identity`', async () => {
    const result = await culprit.reproducesAt({
      workdir: '/nonexistent',
      commit: 'a'.repeat(40),
      identities: [phaseIdentity('export-layout')],
    });
    assert.equal(result.reason, 'unrunnable');
    assert.equal(result.detail, 'no_runnable_identity');
    assert.equal(result.runs, 0);
  });
});

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

describe('a phase identity covered by its own test/lint identities is not a separate unit', () => {
  test('ctm-unit test failure + its `failing: phase=ctm-unit` line → only the test unit, nothing unattributable', () => {
    const file = `${CTM_DIR}/tests/example-covered.test.js`;
    const identities = [
      { kind: 'test', phase: 'ctm-unit', key: file, project: null, detail: [], reason: 'a case title', loadAttributed: false },
      { kind: 'phase', phase: 'ctm-unit', key: 'ctm-unit', project: null, detail: [], reason: null, loadAttributed: false },
    ];
    const log = [
      '[test-gate] >>> ctm-unit',
      `  - ${file}: a case title`,
      '[test-gate] failing: phase=ctm-unit rc=1 at=2026-11-14T00:00:00Z',
    ].join('\n');
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(units.map((unit) => [unit.kind, unit.file]), [['test', file]]);
    assert.deepEqual(unattributable, []);
  });

  test('a phase with no test/lint identity still goes through the phase rules (unattributable when it names nothing)', () => {
    const identities = [{ kind: 'phase', phase: 'memda-lint', key: 'memda-lint', project: null, detail: [], reason: null, loadAttributed: false }];
    const { units, unattributable } = attribution.unitsFromFailure(identities, '[test-gate] failing: phase=memda-lint rc=1 at=2026-11-14T00:00:00Z');
    assert.deepEqual(units, []);
    assert.equal(unattributable.length, 1);
  });
});

// The runner's own verdict reasons are not case titles. The quarantine path once quarantined
// 'terminal attempt failed' / 'changed test failed on its first attempt' as test names;
// a unit left with no real title must not be quarantinable, so decide() routes it to a fix request.
test('runner verdict reasons are never case titles; real titles beside them are kept', () => {
  const base = { kind: 'test', phase: 'ctm-unit', key: `${CTM_DIR}/tests/x.test.js`, project: null, detail: [], loadAttributed: false };
  for (const reason of [
    'terminal attempt failed',
    'changed test failed on its first attempt',
    'test failed before passing on a diagnostic rerun; bundle forced-exit cleanup failure',
    'killed after 300000ms (possible synchronous spin)',
    'no attempts produced a verdict',
  ]) {
    const { units } = attribution.unitsFromFailure([{ ...base, reason }], '');
    assert.deepEqual(units[0].cases, [], reason);
  }
  const { units } = attribution.unitsFromFailure([{ ...base, reason: 'reports the exit code; terminal attempt failed' }], '');
  assert.deepEqual(units[0].cases, ['reports the exit code']);
});

// ====================================================================================================
// PHASE ATTRIBUTION.
//
// THE RULE: a red with no file behind it is an ATTRIBUTION DEFECT, not an eternal hold. Every
// phase identity — `privacy`, `oss-isolation-lint`, `export-layout`, `test-substrate`,
// `derived-fresh` — must either yield ≥1 file unit
// from that phase's OWN failing output, or be DECLARED in `phases/unattributable.json` with a reason
// and a fingerprint, and raise one attention + one metrics row PER OCCURRENCE.
//
// Every fixture under `fixtures/phases/` is the bytes the phase's own tool wrote on failure (the gate's
// own `[test-gate] >>> <phase>` header and `[test-gate] FAIL <phase>` tail around it); the source of
// each phase's format is named in the module's phase-reader comment block. Nothing in
// this file spells a repository path: an expected path is READ from the fixture it came from, so the
// OSS export (which re-bases the project directories but ships a fixture transcript verbatim) agrees
// with itself. tools/layout-literal-lint.js's rule.
// ====================================================================================================

const fenceDecisionLib = require('../lib/landing/fence-decision');
const neverBlock = require('../lib/landing/never-block');

// `packages/ctm/fixtures/phases/` here, `packages/ctm/fixtures/phases/` in the export — always
// derived from `__dirname`, never spelled.
const PHASE_FIXTURES = path.join(__dirname, '..', 'fixtures', 'phases');
// The tree root, one level above the project directory this test lives in.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// The declared residue, at the path the module itself resolves (never spelled here).
const REGISTRY_PATH = path.join(REPO_ROOT, attribution.unattributableRegistryRelativePath());
const registryDocument = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));

function readPhaseFixture(name) {
  return fs.readFileSync(path.join(PHASE_FIXTURES, name), 'utf8');
}

// The five measured phase identities, each with the fixture(s) holding that phase's real failing
// output. `test-substrate` has two, because it prints two really different shapes: the runner's own
// `[run-hermetic] FAILED (N file(s)):` block, and the file-size lint's violation row.
const MEASURED_PHASES = [
  { phase: 'privacy', fixtures: ['privacy.log.txt'] },
  { phase: 'oss-isolation-lint', fixtures: ['oss-isolation-lint.log.txt'] },
  { phase: 'export-layout', fixtures: ['export-layout.log.txt'] },
  { phase: 'test-substrate', fixtures: ['test-substrate.log.txt', 'test-substrate-tap.log.txt'] },
  { phase: 'derived-fresh', fixtures: ['derived-fresh.log.txt'] },
];
// The rule's OTHER end state: the real `derived-fresh` shapes that name no file at all, one fixture per
// declaration in `phases/unattributable.json` (both are `checkFresh`'s no-path branches, never a guess).
const DECLARED_REDS = [
  { phase: 'derived-fresh', fixture: 'derived-fresh-no-replay-tree.log.txt' },
  { phase: 'derived-fresh', fixture: 'derived-fresh-refresh-failed.log.txt' },
];

describe('every measured phase red attributes to ≥1 file unit', () => {
  for (const entry of MEASURED_PHASES) {
    test(`${entry.phase} — a real failing-output fixture yields ≥1 unit naming a file`, () => {
      let named = 0;
      for (const name of entry.fixtures) {
        const log = readPhaseFixture(name);
        const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
        assert.strictEqual(sawGatePhase, true, `${name} is a gate transcript`);
        assert.ok(
          identities.some((identity) => identity.kind === 'phase' && identity.phase === entry.phase),
          `${name} names the phase identity`,
        );
        const { units } = attribution.unitsFromFailure(identities, log);
        const attributed = units.filter((unit) => unit.phase === entry.phase
          && Array.isArray(unit.paths) && unit.paths.length);
        assert.ok(attributed.length >= 1, `${name}: ${entry.phase} yielded no unit naming a file`);
        named += attributed.length;
      }
      assert.ok(named >= 1, `${entry.phase}: no fixture attributed`);
    });
  }

  test('a phase red with no parseable file is DECLARED, not fabricated', () => {
    for (const declared of DECLARED_REDS) {
      const log = readPhaseFixture(declared.fixture);
      const { units, unattributable } = attribution.unitsFromFailure(
        failureIdentity.identitiesFromLog(log).identities,
        log,
      );
      assert.deepEqual(units, [], `${declared.fixture}: no file is named, so no unit is invented`);
      assert.equal(unattributable.length, 1);
      assert.strictEqual(attribution.unattributableByDesign(registryDocument, declared.phase), true);
      const { declarations, error } = attribution.declarationsFromRegistry(registryDocument, { phase: declared.phase });
      assert.equal(error, null);
      assert.ok(declarations.length >= 1, 'the phase carries at least one declaration');
      const matching = declarations.filter((declaration) => log.includes(declaration.logFingerprint));
      assert.equal(matching.length, 1, `${declared.fixture}: exactly one declared fingerprint occurs in it`);
      assert.ok(matching[0].reason.length > 0, 'the declaration carries a reason');
    }
  });

  test('the table names all five measured phases, and each reader is a function', () => {
    for (const entry of MEASURED_PHASES) {
      assert.equal(typeof attribution.PHASE_READERS[entry.phase], 'function', entry.phase);
    }
    // A phase the table does not name still falls back to the generic violation rows — the table only
    // ever ADDS attribution.
    assert.equal(attribution.PHASE_READERS['no-such-phase'], undefined);
  });
});

describe("a phase red that now yields a unit is COVERED (proved against the real fence)", () => {
  const VALIDATED = 'a'.repeat(40);
  const decisionArgs = (identities) => ({ verdict: 'FAIL', identities, newIdentities: [], validated: VALIDATED });

  test("end to end: test-substrate's own runner block mints TEST identities in the phase, so the fence no longer holds on the uncovered phase", () => {
    const log = readPhaseFixture('test-substrate-tap.log.txt');
    const { identities } = failureIdentity.identitiesFromLog(log);
    const tests = identities.filter((identity) => identity.kind === 'test');
    assert.ok(tests.length >= 1, 'the runner block names test identities');
    assert.deepEqual([...new Set(tests.map((identity) => identity.phase))], ['test-substrate']);
    // NOTHING is synthesized here: the identities are the run's own, and the real decision reads them
    // in the phase-identity shape it has always read (`kind\0phase\0key`).
    assert.notEqual(fenceDecisionLib.fenceHoldReason(decisionArgs(identities)), 'unclassified_fail');
    assert.equal(fenceDecisionLib.fenceDecision(decisionArgs(identities)), 'advance_no_new');
  });

  for (const entry of MEASURED_PHASES) {
    test(`${entry.phase} — the unit the red yields covers its phase identity`, () => {
      for (const name of entry.fixtures) {
        const log = readPhaseFixture(name);
        const { identities } = failureIdentity.identitiesFromLog(log);
        const { units } = attribution.unitsFromFailure(identities, log);
        assert.ok(units.length >= 1, name);
        // The identity a unit IS, in the shape `hasUncoveredPhase` reads: `{kind, phase}` — `test` for
        // a runner/TAP row, `static` for a phase that names files in its own output. Both are non-phase
        // kinds, which is exactly what COVERS the phase identity.
        const covered = [...identities, ...units.map((unit) => ({ kind: unit.kind, phase: unit.phase, key: unit.identityKey }))];
        assert.notEqual(
          fenceDecisionLib.fenceHoldReason(decisionArgs(covered)),
          'unclassified_fail',
          `${name}: ${entry.phase} still holds on an uncovered phase`,
        );
      }
    });
  }

  // FLIPPED by the enrichment seam, exactly as the comment that stood here said it would be: the three
  // assertions this test pinned are all still here and unchanged in the raw half (the identity layer alone
  // still mints the phase identity — `failure-identity.js` is untouched — and the
  // unit layer still names the files), and the gap it pinned is now closed by the call site: the same
  // run through the enrichment the fence is fed produces a COVERED phase identity.
  // `privacy` is deliberately NOT in this loop: `PUBLICATION_UNSAFE_PHASES` makes it a PUBLICATION-UNSAFE phase, so a
  // privacy identity holds with `publication_unsafe` ABOVE the uncovered-phase branch — never
  // `unclassified_fail`. Its own row is pinned in the test just below; the phases here are the ones
  // whose only hold is the attribution gap the enrichment closes.
  for (const phase of ['test-substrate', 'oss-isolation-lint', 'export-layout', 'derived-fresh']) {
    test(`${phase} is attributed as a UNIT and COVERED as a phase IDENTITY`, () => {
      const entry = MEASURED_PHASES.find((candidate) => candidate.phase === phase);
      const log = readPhaseFixture(entry.fixtures[0]);
      const { identities } = failureIdentity.identitiesFromLog(log);
      assert.deepEqual(identities.map((identity) => identity.kind), ['phase'], 'the identity layer alone still names only the phase');
      assert.deepEqual(
        [...new Set(attribution.unitsFromFailure(identities, log).units.map((unit) => unit.kind))],
        [phase === 'export-layout' ? 'test' : 'static'],
        'the unit layer DOES name the files',
      );
      // The raw behaviour is still reachable by handing the fence the RAW identity list — this is
      // the failure the flip proves is fixed, asserted in the same test so it cannot silently return.
      assert.equal(fenceDecisionLib.fenceHoldReason(decisionArgs(identities)), 'unclassified_fail');
      const covered = attribution.attributePhaseIdentities(identities, log);
      assert.notEqual(fenceDecisionLib.fenceHoldReason(decisionArgs(covered)), 'unclassified_fail');
    });
  }

  test('the same row with phase `privacy` is publication-unsafe, never the attribution gap', () => {
    // The loop above avoids `privacy` on purpose: `PUBLICATION_UNSAFE_PHASES` makes
    // a privacy identity hold with its own name, ABOVE the uncovered-phase branch, so `privacy` never
    // reaches the `unclassified_fail` word this describe is about.
    const entry = MEASURED_PHASES.find((candidate) => candidate.phase === 'privacy');
    const log = readPhaseFixture(entry.fixtures[0]);
    const { identities } = failureIdentity.identitiesFromLog(log);
    assert.deepEqual(identities.map((identity) => identity.kind), ['phase'], 'the identity layer names only the phase');
    assert.equal(fenceDecisionLib.fenceHoldReason(decisionArgs(identities)), 'publication_unsafe');
  });
});

// ====================================================================================================
// THE SEAM.
//
// THE RULE: a red with no file behind it is an ATTRIBUTION defect, not an eternal hold. The phase readers
// name the files; this seam feeds those files to the fence as IDENTITIES, in the phase they came
// from, so `hasUncoveredPhase` (fence-decision.js:119) stops firing on a red whose offending file is
// printed one line below the phase header.
//
// The seam is `failure-attribution.js#attributePhaseIdentities(identities, logText)` — PURE, in this
// module because the dependency runs one way (`failure-attribution` -> `failure-identity`, so the
// identity module cannot call `unitsFromFailure` without a cycle). One call site: `merge-first.js`.
// ====================================================================================================

describe('attributePhaseIdentities covers the phases whose own output named files', () => {
  const VALIDATED = 'a'.repeat(40);
  const run = (identities) => ({ verdict: 'FAIL', identities, newIdentities: [], validated: VALIDATED });

  // The unit -> identity kind mapping, per phase, asserted from the fixtures themselves (never spelled).
  test('a `test` unit becomes a `test` identity; a `static` unit becomes one `lint` identity per path', () => {
    for (const entry of MEASURED_PHASES) {
      const log = readPhaseFixture(entry.fixtures[0]);
      const { identities } = failureIdentity.identitiesFromLog(log);
      const units = attribution.unitsFromFailure(identities, log).units;
      const covered = attribution.attributePhaseIdentities(identities, log);
      const added = covered.slice(identities.length);
      if (!units.length) {
        assert.deepEqual(added, [], `${entry.phase}: no unit, no identity`);
        continue;
      }
      const expectedKinds = [...new Set(units.map((unit) => (unit.kind === 'test' ? 'test' : 'lint')))].sort();
      assert.deepEqual([...new Set(added.map((identity) => identity.kind))].sort(), expectedKinds, entry.phase);
      // Every added identity is NON-phase and carries the phase — which is the whole of the rule
      // `hasUncoveredPhase` reads (a phase is covered by any non-phase identity sharing its phase).
      for (const identity of added) {
        assert.notEqual(identity.kind, 'phase', entry.phase);
        assert.equal(identity.phase, entry.phase);
        assert.ok(identity.key.length > 0, `${entry.phase}: an identity names something`);
        assert.equal(identity.loadAttributed, false, `${entry.phase}: the enrichment never invents load evidence`);
      }
      // One identity per PATH the phase named — no path is dropped, none is invented.
      const named = [...new Set(units.flatMap((unit) => unit.paths))];
      assert.deepEqual(added.map((identity) => identity.key), named, entry.phase);
      // The run's OWN identities come back first, byte-identical: the enrichment only ever APPENDS.
      assert.deepEqual(covered.slice(0, identities.length), identities, entry.phase);
    }
  });

  test('a phase the run\'s own test/lint identities already cover is left byte-identical', () => {
    // `test-substrate-tap.log.txt` mints real `test` identities in its phase (the runner's own block),
    // so there is nothing to cover and nothing to add — the same list comes back.
    const log = readPhaseFixture('test-substrate-tap.log.txt');
    const { identities } = failureIdentity.identitiesFromLog(log);
    assert.ok(identities.some((identity) => identity.kind === 'test' && identity.phase === 'test-substrate'));
    assert.strictEqual(attribution.attributePhaseIdentities(identities, log), identities, 'the same array, not a copy');
  });

  test('a phase whose own output named no file is NOT covered (the declared residue keeps its hold)', () => {
    for (const declared of DECLARED_REDS) {
      const log = readPhaseFixture(declared.fixture);
      const { identities } = failureIdentity.identitiesFromLog(log);
      const covered = attribution.attributePhaseIdentities(identities, log);
      assert.strictEqual(covered, identities, `${declared.fixture}: nothing is invented`);
      assert.equal(fenceDecisionLib.fenceHoldReason(run(covered)), 'unclassified_fail', declared.fixture);
    }
  });

  test('a phase named ONLY by the gate\'s verdict row still holds — the row is never attribution', () => {
    // The fail-open rule (tools/gate-base-red.js#uncoveredFailPhases): the verdict row is printed for EVERY
    // failed phase, so it can never say what inside the phase failed. A silent transcript yields no
    // identity here, however loudly the row names the phase.
    const silent = [
      '[test-gate] >>> memda-unit',
      '[run-hermetic] FAIL (introduced 1, pre-existing 0)',
      '[test-gate] FAIL  memda-unit (exit 1, 9s wall, 1.0 cpu-s, 1.0 cores, idle@start 1.0, foreign-test-procs 2)',
    ].join('\n');
    const { identities } = failureIdentity.identitiesFromLog(silent);
    assert.deepEqual(identities.map((identity) => [identity.kind, identity.fromVerdictRow]), [['phase', true]]);
    const covered = attribution.attributePhaseIdentities(identities, silent);
    assert.strictEqual(covered, identities);
    assert.equal(fenceDecisionLib.fenceHoldReason(run(covered)), 'unclassified_fail');
    // The other direction, so the rule is "the SECTION is the evidence", not "a verdict row is fatal":
    // the same verdict-row phase whose own section prints a violation row IS covered, because the
    // section (not the row) named the file — the rule's "fix the phase's own output so phaseViolationPaths
    // can read it".
    const naming = [
      '[test-gate] >>> memda-unit',
      '  - lib/example/01.js: 1760 lines exceeds its freeze 1754',
      '[test-gate] FAIL  memda-unit (exit 1, 9s wall, 1.0 cpu-s, 1.0 cores, idle@start 1.0, foreign-test-procs 2)',
    ].join('\n');
    const named = failureIdentity.identitiesFromLog(naming).identities;
    assert.deepEqual(named.map((identity) => identity.fromVerdictRow), [true]);
    const enriched = attribution.attributePhaseIdentities(named, naming);
    assert.deepEqual(enriched.slice(named.length).map((identity) => `${identity.kind}/${identity.phase}/${identity.key}`), ['lint/memda-unit/lib/example/01.js']);
    assert.notEqual(fenceDecisionLib.fenceHoldReason(run(enriched)), 'unclassified_fail');
  });

  test('`advance_no_new` is still reachable — a run that names no uncovered phase is untouched', () => {
    // A test identity in a phase, and NO phase identity at all: nothing to cover, so the fence reaches
    // the advance the branch order has always had. A blanket "any phase identity holds" (or a blanket
    // coverage) would make this unreachable, which is why the enrichment only ever looks at phases that
    // are actually uncovered.
    const log = [
      '[test-gate] >>> ctm-unit',
      '[run-hermetic] FAILED (1 file(s)):',
      `  - ${CTM_DIR}/tests/example-covered.test.js: a case title`,
    ].join('\n');
    const { identities } = failureIdentity.identitiesFromLog(log);
    assert.deepEqual(identities.map((identity) => identity.kind), ['test']);
    const covered = attribution.attributePhaseIdentities(identities, log);
    assert.strictEqual(covered, identities);
    assert.equal(fenceDecisionLib.fenceHoldReason(run(covered)), null);
    assert.equal(fenceDecisionLib.fenceDecision(run(covered)), 'advance_no_new');
  });

  test('only the phase\'s OWN section is read — a file printed under another phase covers nothing', () => {
    // `privacy` is NOT the phase here: it is publication-unsafe, so it never reaches the
    // `unclassified_fail` word this test is about (its own row is asserted at the end).
    const log = [
      '[test-gate] >>> oss-isolation-lint',
      '[oss-isolation-lint] verdict leak',
      '[test-gate] FAIL  oss-isolation-lint (exit 1, 9s wall)',
      '[test-gate] >>> derived-fresh',
      `derived-fresh: ${CTM_DIR}/release/capabilities.json is stale — run: node tools/capability-manifest-digest.js --write`,
      '[test-gate] FAIL  derived-fresh (exit 1, 21s wall)',
    ].join('\n');
    const { identities } = failureIdentity.identitiesFromLog(log);
    const covered = attribution.attributePhaseIdentities(identities, log);
    const added = covered.slice(identities.length);
    // `oss-isolation-lint`'s section named nothing; `derived-fresh`'s named one file. The reader for each
    // phase reads only its own section, so exactly one identity is added and it belongs to `derived-fresh`.
    assert.deepEqual(added.map((identity) => `${identity.kind}/${identity.phase}`), ['lint/derived-fresh']);
    assert.equal(fenceDecisionLib.fenceHoldReason(run(covered)), 'unclassified_fail', 'oss-isolation-lint is still uncovered');
    // The same phase-identity row with phase `privacy` is publication-unsafe, never the attribution gap.
    const privacyRow = run([{ kind: 'phase', phase: 'privacy', key: 'privacy' }]);
    assert.equal(fenceDecisionLib.fenceHoldReason(privacyRow), 'publication_unsafe');
  });

  test('the input identities are never mutated, and no arguments are required', () => {
    const log = readPhaseFixture('privacy.log.txt');
    const { identities } = failureIdentity.identitiesFromLog(log);
    const before = JSON.stringify(identities);
    const covered = attribution.attributePhaseIdentities(identities, log);
    assert.equal(JSON.stringify(identities), before, 'the caller\'s list is untouched');
    assert.ok(covered.length > identities.length);
    // Total, like the rest of the module: nothing in, a list out, never a throw.
    assert.deepEqual(attribution.attributePhaseIdentities(null, null), []);
    assert.deepEqual(attribution.attributePhaseIdentities([], 'no gate phase here\n'), []);
    // A caller that already has the sections hands them over (`splitPhaseSections` is only the default).
    const sections = attribution.splitPhaseSections(log);
    assert.deepEqual(
      attribution.attributePhaseIdentities(identities, 'IGNORED — sections win', { phaseSections: sections }),
      covered,
    );
  });
});

describe('a runner verdict reason is never a ledger row NAMED after it', () => {
  test('a log whose row text is a runner reason string produces no case-title row — only file-level `(file)` rows', () => {
    const log = readPhaseFixture('test-substrate-tap.log.txt');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(units.map((unit) => unit.cases), [[], []], 'a reason is not a case title');
    // `decide` is the pure core of the quarantine path; `decision.entries` is the exact array
    // `auto-quarantine.js#entriesFor` turns into `tests/quarantine.json` rows.
    //
    // A LATER CHANGE INVERTED THIS EXPECTATION — do not read it as a test weakened to pass. The fixture's
    // two rows carry the runner's REASON text ("terminal attempt failed" / "changed test failed on its
    // first attempt") where a case title would be, so `cases` is empty on both units. A test unit is now
    // quarantinable at FILE level; the old predicate required `(cases.length || loadAttributed)`, which
    // made exactly this shape un-quarantinable. The disposition is therefore `quarantine` now, not
    // `fix_forward`/`main_red` — the same inversion is documented at landing-never-block.test.js
    // ("a test unit with no case titles that is NOT loadAttributed"). The no-reason-as-title rule still
    // holds, and is what this test now asserts directly: no runner reason is ever used
    // as a row's `test` name. The two rows are file-level `(file)` entries for the two named files.
    const decision = neverBlock.decide({
      units, unattributable, sawGatePhase, members: [], pathTouchers: new Map(),
    });
    assert.equal(decision.action, 'quarantine');
    assert.equal(decision.reason, 'untouched');
    assert.deepEqual(decision.entries, [
      { file: 'tests/task-verdict.test.js', test: '(file)', evidenceHint: null },
      { file: 'tests-integration/test-gate-red-attribution.test.js', test: '(file)', evidenceHint: null },
    ], 'a runner reason is never a row NAME — the only rows are file-level `(file)` entries');
    // The rule as an absolute, independent of the row count: no row is named after a reason string.
    for (const entry of decision.entries) {
      assert.equal(entry.test, '(file)');
      assert.ok(!/attempt failed|terminal attempt/.test(entry.test), 'a runner reason never names a row');
    }
  });

  test('the control — a row carrying a REAL case title still quarantines (the rule is not a blanket refusal)', () => {
    const log = [
      '[test-gate] >>> ctm-unit',
      '[run-hermetic] FAILED (1 file(s)):',
      '  - tests/example-real-title.test.js: waits for the exit code',
    ].join('\n');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(units.map((unit) => unit.cases), [['waits for the exit code']]);
    const decision = neverBlock.decide({
      units, unattributable, sawGatePhase, members: [], pathTouchers: new Map(),
    });
    assert.equal(decision.action, 'quarantine');
    assert.deepEqual(decision.entries.map((entry) => entry.test), ['waits for the exit code']);
  });
});

// A hub-bridge red: the runner's flaky-recurrence MESSAGE wraps the failing case's OWN title,
// and the row it is printed in opens with the runner's verdict reason. `tools/flaky-ledger-lib.js`
// (`checkRecurrence`, ~:405) is the producer of that message; the parser is `failure-attribution.js`'s
// `caseTitles`/`flakyRecurrenceTitle`, so the TITLE it wraps — never the message — reaches
// `tests/quarantine.json` through `never-block.js#quarantineEntriesOf` + `auto-quarantine.js#entriesFor`.
// Before the fix the message itself became the `test`, which `tools/quarantine-lib.js#findQuarantineEntry`
// can never match.
const FLAKY_RECURRENCE_ROW = 'test failed before passing on a diagnostic rerun; [flaky-recurrence] '
  + 'tests/hub-bridge-peer.test.js::status() carries NO peers key while the lane is empty '
  + '(older bodies stay byte-identical) has recurred 2 times in the last 14 days';
const FLAKY_RECURRENCE_TITLE = 'status() carries NO peers key while the lane is empty (older bodies stay byte-identical)';

test('a flaky-recurrence reason yields the CASE TITLE it wraps, never the message', () => {
  const base = {
    kind: 'test',
    phase: 'ctm-unit',
    key: `${CTM_DIR}/tests/hub-bridge-peer.test.js`,
    project: null,
    detail: [],
    loadAttributed: false,
  };
  const { units } = attribution.unitsFromFailure([{ ...base, reason: FLAKY_RECURRENCE_ROW }], '');
  assert.deepEqual(units[0].cases, [FLAKY_RECURRENCE_TITLE]);
  // The exported parser is the ONE spelling of the producer's format.
  assert.equal(
    attribution.flakyRecurrenceTitle(
      '[flaky-recurrence] tests/x.test.js::a real title has recurred 3 times in the last 14 days',
    ),
    'a real title',
  );
  assert.equal(attribution.flakyRecurrenceTitle('terminal attempt failed'), null);
  assert.equal(attribution.flakyRecurrenceTitle('[flaky-recurrence] tests/x.test.js:: has recurred 1 times in the last 1 days'), '');
  // Any other bracketed runner part is likewise not a title (a runner tag is never a case name).
  assert.deepEqual(
    attribution.unitsFromFailure(
      [{ ...base, reason: '[test-gate] FAIL ctm-unit (exit 1); [privacy] secrets leak scanned=1 findings=0' }],
      '',
    ).units[0].cases,
    [],
  );
});

test('the entry path writes the real title as `test`, not the recurrence message', () => {
  const base = {
    kind: 'test',
    phase: 'ctm-unit',
    key: `${CTM_DIR}/tests/hub-bridge-peer.test.js`,
    project: null,
    detail: [],
    loadAttributed: false,
  };
  const { units, unattributable } = attribution.unitsFromFailure([{ ...base, reason: FLAKY_RECURRENCE_ROW }], '');
  const decision = neverBlock.decide({
    units, unattributable, sawGatePhase: true, members: [], pathTouchers: new Map(),
  });
  assert.equal(decision.action, 'quarantine');
  assert.deepEqual(decision.entries.map((entry) => entry.test), [FLAKY_RECURRENCE_TITLE]);
});

describe('a declared-unattributable phase red is never silently held', () => {
  test('the checked-in registry parses, and every entry carries a reason and a fingerprint', () => {
    assert.equal(registryDocument.schemaVersion, attribution.UNATTRIBUTABLE_SCHEMA_VERSION);
    const { declarations, error } = attribution.declarationsFromRegistry(registryDocument);
    assert.equal(error, null);
    assert.equal(declarations.length, DECLARED_REDS.length, 'one declaration per declared red');
    for (const declaration of declarations) {
      assert.ok(declaration.phase.length > 0);
      assert.ok(declaration.reason.length > 0, `${declaration.phase}: a declaration needs a reason`);
      assert.ok(declaration.logFingerprint.length > 0);
      // The fingerprint is a REAL substring of the phase's own failure output — a paraphrase would
      // never break when the format changes, which is the whole job of the field.
      assert.ok(
        DECLARED_REDS.some((declared) => readPhaseFixture(declared.fixture).includes(declaration.logFingerprint)),
        `${declaration.phase}: the fingerprint occurs in a checked-in fixture`,
      );
    }
  });

  test('ONE attention and ONE metrics row PER OCCURRENCE, and zero on a clean run', () => {
    const attentions = [];
    const metrics = [];
    const collect = {
      onAttention: (row) => attentions.push(row),
      onMetric: (row) => metrics.push(row),
    };
    let expected = 0;
    for (const declared of DECLARED_REDS) {
      const section = readPhaseFixture(declared.fixture);
      const once = attribution.attestUnattributable({
        document: registryDocument,
        sections: attribution.splitPhaseSections(section),
        ...collect,
      });
      assert.equal(once.error, null);
      assert.equal(once.occurrences.length, 1, `${declared.fixture}: one occurrence`);
      assert.equal(once.attentions, 1, 'one attention');
      assert.equal(once.metrics, 1, 'one metrics row');
      expected += 1;
      // "Per occurrence": a job's log is the concatenation of its attempts, so the same block twice is
      // two occurrences — two attentions, two rows.
      const twice = attribution.attestUnattributable({
        document: registryDocument,
        sections: attribution.splitPhaseSections(`${section}\n${section}`),
        ...collect,
      });
      assert.equal(twice.occurrences.length, 2, `${declared.fixture}: repeated block counts twice`);
      expected += 2;
    }
    assert.equal(attentions.length, expected);
    assert.equal(metrics.length, expected);
    for (const row of metrics) assert.equal(row.event, attribution.UNATTRIBUTABLE_METRIC_EVENT);
    for (const row of attentions) assert.equal(row.phase, 'derived-fresh');

    // A clean run of the declared phase raises NOTHING.
    const clean = attribution.attestUnattributable({
      document: registryDocument,
      sections: new Map([['derived-fresh', '[test-gate] >>> derived-fresh\n[test-gate] FAIL  derived-fresh (exit 0, 1s wall)\n']]),
      ...collect,
    });
    assert.equal(clean.occurrences.length, 0);
    assert.equal(clean.attentions, 0);
    assert.equal(clean.metrics, 0);
    assert.equal(attentions.length, expected, 'a clean run raises nothing');
    assert.equal(metrics.length, expected, 'a clean run writes no metrics row');
  });

  test('a malformed registry is REPORTED, never silently treated as empty', () => {
    assert.equal(attribution.declarationsFromRegistry({ schemaVersion: 2, phases: [] }).error, 'schema');
    assert.equal(attribution.declarationsFromRegistry({ schemaVersion: 1, phases: [{ phase: 'x' }] }).error, 'entry');
    assert.equal(attribution.attestUnattributable({ document: null }).error, 'schema');
    assert.equal(attribution.unattributableByDesign({ schemaVersion: 1, phases: [] }, 'privacy'), false);
  });
});

// ====================================================================================================
// The per-STEP quarantine of a TEST phase (the responder side).
//
// A TEST phase (`test-substrate`, …) runs its own test tier and then a `&&` chain of NON-test tail
// steps. When one of those steps — never a test run — is what failed, the phase's own bytes carry one
// marker line printed for the FIRST failing step:
//
//   `[test-gate] phase-step-failed: <phase>=<step>`
//
// The reader turns it into a `phase-step` unit, and ONLY when the phase named zero test identities of
// its own — so a real failing test file can never be excused by a marker beside it. An ABSENT marker is
// always "no step" and is never read as one.
// ====================================================================================================

// The three markers the gate's test-substrate tail can print, verbatim in shape (the step name is the
// tail script's basename without `.js`).
const PHASE_STEP_LOG = [
  '[test-gate] >>> test-substrate',
  '[gate-width-lint] OK',
  '[test-inputs-lint] 1 undeclared source read(s); add a // @test-inputs: header',
  '[test-gate] phase-step-failed: test-substrate=test-inputs-lint',
  '[test-gate] FAIL  test-substrate (exit 1, 198s wall, 1.0 cpu-s, 1.0 cores, idle@start 1.0, foreign-test-procs 2)',
].join('\n');

describe('a TEST phase\'s own step marker becomes one `phase-step` unit', () => {
  test('phaseStepUnit reads the marker for its own phase and names the step; nothing else is a step', () => {
    const key = failureIdentity.identityKey({ kind: 'phase', phase: 'test-substrate', key: 'test-substrate' });
    assert.deepEqual(attribution.phaseStepUnit(PHASE_STEP_LOG, 'test-substrate', key), {
      kind: 'phase-step',
      identityKey: key,
      phase: 'test-substrate',
      file: null,
      cases: [],
      paths: [],
      step: 'test-inputs-lint',
    });
    // A marker for ANOTHER phase in this text is not this phase's step.
    assert.equal(attribution.phaseStepUnit(PHASE_STEP_LOG, 'export-layout', key), null);
    // No marker at all: never a step (absence is never read as one).
    assert.equal(attribution.phaseStepUnit('[test-gate] >>> test-substrate\n', 'test-substrate', key), null);
    assert.equal(attribution.phaseStepUnit(null, 'test-substrate', key), null);
  });

  test('(a) the marker log reduces to exactly ONE `phase-step` unit, and NOTHING unattributable', () => {
    const { identities } = failureIdentity.identitiesFromLog(PHASE_STEP_LOG);
    assert.deepEqual(identities.map((identity) => `${identity.kind}/${identity.phase}`), ['phase/test-substrate']);
    const { units, unattributable } = attribution.unitsFromFailure(identities, PHASE_STEP_LOG);
    assert.deepEqual(unattributable, []);
    assert.deepEqual(units, [{
      kind: 'phase-step',
      identityKey: failureIdentity.identityKey(identities[0]),
      phase: 'test-substrate',
      file: null,
      cases: [],
      paths: [],
      step: 'test-inputs-lint',
    }]);
  });

  test('(a, end to end) the marker log yields exactly the one root-ledger row `{ phase:test-substrate, test-inputs-lint }`', () => {
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(PHASE_STEP_LOG);
    const { units, unattributable } = attribution.unitsFromFailure(identities, PHASE_STEP_LOG);
    assert.equal(sawGatePhase, true);
    const decision = neverBlock.decide({ units, unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    assert.equal(decision.action, 'quarantine', JSON.stringify(decision));
    assert.equal(decision.reason, 'untouched');
    assert.deepEqual(decision.entries, [{ file: 'phase:test-substrate', test: 'test-inputs-lint', evidenceHint: null }]);
    assert.equal(decision.forward, null);
  });

  test('(b) a marker BESIDE a failing test identity is refused — the test identities are quarantined as today', () => {
    const log = [
      '[test-gate] >>> test-substrate',
      '[run-hermetic] FAILED (1 file(s)):',
      '  - tests/example-marker-beside.test.js: a case title',
      '[test-gate] phase-step-failed: test-substrate=test-inputs-lint',
      '[test-gate] FAIL  test-substrate (exit 1, 198s wall)',
    ].join('\n');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.equal(units.some((unit) => unit.kind === 'phase-step'), false, 'a test red is never excused by a step marker');
    assert.deepEqual(units.map((unit) => unit.kind), ['test']);
    assert.deepEqual(unattributable, []);
    const decision = neverBlock.decide({ units, unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    assert.equal(decision.action, 'quarantine');
    assert.deepEqual(decision.entries, [{ file: 'tests/example-marker-beside.test.js', test: 'a case title', evidenceHint: null }]);
  });

  test('(c) export-layout failing on `npm ci` with NO marker yields no step unit and no `(phase)` row', () => {
    const log = [
      '[test-gate] >>> export-layout',
      'export-layout: npm ci: [node-abi] package manifest must declare engines.node as a minimum',
      '[test-gate] FAIL  export-layout (exit 78, 301s wall)',
    ].join('\n');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(units, []);
    assert.deepEqual(unattributable, [failureIdentity.identityKey({ kind: 'phase', phase: 'export-layout', key: 'export-layout' })]);
    const decision = neverBlock.decide({ units, unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    // No step row, no `(phase)` row: `export-layout` is a TEST phase, never a lint phase.
    assert.equal(neverBlock.isLintPhase('export-layout'), false);
    assert.equal(decision.action, 'fix_forward', JSON.stringify(decision));
    assert.equal(decision.reason, 'main_red_no_units');
    assert.equal(decision.entries, undefined);
  });
});

// ====================================================================================================
// Rule: main stays green — a NON-lint phase red that names no test identity and prints no
// `phase-step-failed` marker, but DOES print ONE column-0 `[failure-code] <CODE>` line, becomes a
// per-step `code:<CODE>` unit so the never-block settle can quarantine the phase (instead of leaving it
// unattributable and main red). The explicit marker still wins; a TAP red and an ambiguous code set do
// not become a step.
// ====================================================================================================

// Export-layout bytes: the export proves the browser plan noncanonical, prints its coded failure line
// at column 0, and the phase FAILs with no test identity of its own. The plan path is
// `packages/ctm/public/js/message-renderer.js`; only its tail is kept in the fixture so this file
// spells no repository layout literal (layout-literal-lint flags a literal and masks comments). The
// readers never parse this line -- only the column-0 `[failure-code]` line counts.
function codedPhaseLog(phase) {
  return [
    `[test-gate] >>> ${phase}`,
    `${phase}: export: browser-v2 export proof: noncanonical source plan public/js/message-renderer.js`,
    '[failure-code] OSS_BROWSER_SPLIT_PROOF',
    `[test-gate] FAIL  ${phase} (exit 1, 301s wall)`,
  ].join('\n');
}

describe('a coded non-lint phase failure becomes a per-step `code:<CODE>` unit', () => {
  test('(i) the export-layout red yields one `code:OSS_BROWSER_SPLIT_PROOF` step and quarantines', () => {
    const log = codedPhaseLog('export-layout');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(unattributable, []);
    assert.deepEqual(units, [{
      kind: 'phase-step',
      identityKey: failureIdentity.identityKey({ kind: 'phase', phase: 'export-layout', key: 'export-layout' }),
      phase: 'export-layout',
      file: null,
      cases: [],
      paths: [],
      step: 'code:OSS_BROWSER_SPLIT_PROOF',
    }]);
    const decision = neverBlock.decide({ units, unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    assert.equal(decision.action, 'quarantine', JSON.stringify(decision));
    assert.deepEqual(decision.entries, [{ file: 'phase:export-layout', test: 'code:OSS_BROWSER_SPLIT_PROOF', evidenceHint: null }]);
    assert.equal(decision.forward, null);
  });

  test('(ii) the same coded red on `parity-ev1-core-alone` quarantines with its own phase row', () => {
    const log = codedPhaseLog('parity-ev1-core-alone');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(unattributable, []);
    assert.equal(units.length, 1);
    assert.equal(units[0].kind, 'phase-step');
    assert.equal(units[0].phase, 'parity-ev1-core-alone');
    assert.equal(units[0].step, 'code:OSS_BROWSER_SPLIT_PROOF');
    const decision = neverBlock.decide({ units, unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    assert.equal(decision.action, 'quarantine', JSON.stringify(decision));
    assert.deepEqual(decision.entries, [{ file: 'phase:parity-ev1-core-alone', test: 'code:OSS_BROWSER_SPLIT_PROOF', evidenceHint: null }]);
  });

  test('(iii) TWO distinct code lines are ambiguous and yield no step unit', () => {
    const log = [
      '[test-gate] >>> export-layout',
      '[failure-code] OSS_BROWSER_SPLIT_PROOF',
      '[failure-code] OSS_PATH_RESOLUTION',
      '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
    ].join('\n');
    assert.equal(attribution.phaseStepUnit(log, 'export-layout', 'k'), null);
    const { identities } = failureIdentity.identitiesFromLog(log);
    const { units } = attribution.unitsFromFailure(identities, log);
    assert.equal(units.some((unit) => unit.kind === 'phase-step'), false);
  });

  test('(iv) a code line BESIDE a TAP failure row yields no step unit (the test red is the identity)', () => {
    const log = [
      '[test-gate] >>> export-layout',
      'not ok 1 - a real failing case',
      '[failure-code] OSS_BROWSER_SPLIT_PROOF',
      '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
    ].join('\n');
    assert.equal(attribution.phaseStepUnit(log, 'export-layout', 'k'), null);
    const { identities } = failureIdentity.identitiesFromLog(log);
    const { units } = attribution.unitsFromFailure(identities, log);
    assert.equal(units.some((unit) => unit.kind === 'phase-step'), false);
  });

  test('(v) an explicit `phase-step-failed` marker beside a code wins', () => {
    const log = [
      '[test-gate] >>> export-layout',
      '[test-gate] phase-step-failed: export-layout=layout-literal-lint',
      '[failure-code] OSS_BROWSER_SPLIT_PROOF',
      '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
    ].join('\n');
    const step = attribution.phaseStepUnit(log, 'export-layout', 'k');
    assert.equal(step && step.step, 'layout-literal-lint');
  });

  test('(vi) the SAME code printed twice is still ONE distinct code and quarantines', () => {
    // A producer that relays what its child already printed (parity/gate/ev1-core-alone.js reprints the
    // line its child's stderr carried) legitimately prints the same code twice; the reader collects into
    // a Set, so repetition is not ambiguity. Only two DIFFERENT codes are (case (iii)).
    const log = [
      '[test-gate] >>> export-layout',
      '[failure-code] OSS_BROWSER_SPLIT_PROOF',
      '[failure-code] OSS_BROWSER_SPLIT_PROOF',
      '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
    ].join('\n');
    const step = attribution.phaseStepUnit(log, 'export-layout', 'k');
    assert.equal(step && step.step, 'code:OSS_BROWSER_SPLIT_PROOF');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(unattributable, []);
    const decision = neverBlock.decide({ units, unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    assert.equal(decision.action, 'quarantine', JSON.stringify(decision));
    assert.deepEqual(decision.entries, [{ file: 'phase:export-layout', test: 'code:OSS_BROWSER_SPLIT_PROOF', evidenceHint: null }]);
  });
});

// ====================================================================================================
// The `ctm-render-*` Playwright phases attribute per CASE.
//
// A gate can fail BOTH `ctm-changed` (a node test) and `ctm-render-edited` (a Playwright case). The
// node red becomes a quarantine row; a render red used to become UNATTRIBUTABLE and leave main red.
// WHY: `unitsFromFailure` reached the phase branch with `phaseReaderFor('ctm-render-edited')`
// (failure-attribution.js:628) — but the OLD code read `PHASE_READERS[identity.phase]`, and the render
// phase is not a node gate phase, so `reader` was `undefined`; it fell through to `phaseViolationPaths`
// (`  - <path>: <text>` rows), which Playwright never prints, so `units` was `[]` and the phase identity
// landed in `unattributable`.
//
// The reader below reads Playwright's LIST reporter (the shape `tools/test-render-lane.js` writes) and, to
// honour the lane's rerun-once policy, reads ONLY the run AFTER the lane's last `[render-lane] rerun`
// marker: a case that failed once and PASSED its isolated rerun is flaky and is never quarantined as a
// hard red. The bytes are sample reporter lines with a made-up spec name and title.
// ====================================================================================================

const RENDER_SPEC = 'tests/rendering/scenarios/example-widget-chip.spec.js';
const RENDER_DESCRIBE = 'example widget-chip';
const RENDER_TITLE = 'a slow frame shows the chip and no parked card';
const RENDER_TITLE_B = 'a warm select settles "timeout"';

// Two runs as the lane prints them: the first pass (one ✘ + one ✓) and the isolated rerun. The reader
// reads only what follows the LAST `[render-lane] rerun` line, so the first pass never mints a case.
function renderSection(rerun) {
  const first = [
    'Running 2 tests using 1 worker',
    `  ✘  1 [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} (1.1m)`,
    `  ✓  2 [full] › ${RENDER_SPEC}:145:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE_B} (14.4s)`,
    '',
    `  1) [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} `,
    '',
    '  1 failed',
    `    [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} `,
    '  1 passed (2.4m)',
  ];
  const tail = rerun === 'pass'
    ? [
      '[render-lane] rerun 1/1: 1 failed case(s) alone (CTM_TEST_RERUN_FAILED_ONCE=0 disables)',
      'Running 1 test using 1 worker',
      `  ✓  1 [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} (1.1m)`,
      '  1 passed (1.1m)',
      '[render-lane] VERDICT: FLAKY (rerun: passed)',
      '[test-gate] PASS  ctm-render-edited (247s wall)',
    ]
    : [
      '[render-lane] rerun 1/1: 1 failed case(s) alone (CTM_TEST_RERUN_FAILED_ONCE=0 disables)',
      'Running 1 test using 1 worker',
      `  ✘  1 [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} (1.1m)`,
      '',
      `  1) [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} `,
      '',
      '  1 failed',
      `    [full] › ${RENDER_SPEC}:98:3 › ${RENDER_DESCRIBE} › ${RENDER_TITLE} `,
      `[render-lane] VERDICT: FAIL (rerun: ${RENDER_SPEC} :: full › ${RENDER_DESCRIBE} › ${RENDER_TITLE} failed again)`,
      '[test-gate] FAIL  ctm-render-edited (exit 1, 247s wall)',
    ];
  return ['[test-gate] >>> ctm-render-edited', ...first, ...tail].join('\n');
}

describe('a ctm-render-* phase attributes per CASE', () => {
  test('a failing render case yields ONE test unit: repo-relative file + the LAST ` › ` title segment', () => {
    const log = renderSection('fail');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    assert.strictEqual(sawGatePhase, true);
    // The identity layer ALONE still names only the phase — the reader is the whole of the attribution.
    assert.deepEqual(identities.map((identity) => identity.kind), ['phase']);
    assert.equal(identities[0].phase, 'ctm-render-edited');

    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(unattributable, [], 'a render red with a case is NEVER unattributable');
    assert.equal(units.length, 1);
    const [unit] = units;
    assert.equal(unit.kind, 'test');
    assert.equal(unit.phase, 'ctm-render-edited');
    // The ledger path is project-relative; the unit is repo-relative (the project directory is prepended).
    assert.equal(unit.file, `${CTM_DIR}/${RENDER_SPEC}`);
    assert.deepEqual(unit.paths, [`${CTM_DIR}/${RENDER_SPEC}`]);
    assert.deepEqual(unit.cases, [RENDER_TITLE], 'the title is the last ` › ` segment, never the describe path');
  });

  test('the attributed render case COVERS its phase, so the fence no longer holds on it', () => {
    const log = renderSection('fail');
    const { identities } = failureIdentity.identitiesFromLog(log);
    const VALIDATED = 'a'.repeat(40);
    const run = (list) => ({ verdict: 'FAIL', identities: list, newIdentities: [], validated: VALIDATED });
    // Pre-fix shape: the phase identity alone holds the fence — this is the main-red the fix removes.
    assert.equal(fenceDecisionLib.fenceHoldReason(run(identities)), 'unclassified_fail');
    const covered = attribution.attributePhaseIdentities(identities, log);
    // The enrichment APPENDS one non-phase identity in the phase; the run's own list comes back first.
    assert.deepEqual(covered.slice(0, identities.length), identities);
    assert.deepEqual(
      covered.slice(identities.length).map((identity) => `${identity.kind}/${identity.phase}/${identity.key}`),
      [`test/ctm-render-edited/${CTM_DIR}/${RENDER_SPEC}`],
    );
    assert.notEqual(fenceDecisionLib.fenceHoldReason(run(covered)), 'unclassified_fail');
  });

  test('a render case that PASSED its isolated rerun is flaky — no unit, no hard-red quarantine', () => {
    const log = renderSection('pass');
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    // The rerun PASSED, so the lane prints no `[test-gate] FAIL` row and mints no phase identity at all.
    assert.deepEqual(identities, []);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(units, [], 'the first pass\'s failure is not a case: the rerun block is the only evidence');
    assert.deepEqual(unattributable, []);
    // Even if a hand-built run DID name the phase, the reader reads only the rerun block, so nothing is
    // minted — the flaky case can never become a `test` identity (and so can never be quarantined).
    const forced = attribution.unitsFromFailure([phaseIdentity('ctm-render-edited')], log);
    assert.deepEqual(forced.units, []);
    assert.deepEqual(forced.unattributable, [failureIdentity.identityKey(phaseIdentity('ctm-render-edited'))]);
    const decision = neverBlock.decide({ units: forced.units, unattributable: forced.unattributable, sawGatePhase, members: [], pathTouchers: new Map() });
    assert.notEqual(decision.action, 'quarantine', 'a flaky render case is never quarantined as a hard red');
    assert.deepEqual(decision.entries, undefined);
  });

  test('unparseable render output stays UNATTRIBUTABLE — never a whole-phase green', () => {
    // The phase failed but printed no Playwright case block (a lane crash, a truncated transcript, a
    // future reporter change). There is no case to name, so the phase identity is NOT covered.
    const log = [
      '[test-gate] >>> ctm-render-edited',
      '[render-lane] lifecycle receipt: /tmp/ctm-render-lifecycle-XXXX/supervision.json',
      '[render-test] Dev server started on port 30000 (pgid 1)',
      '[render-lane] VERDICT: FAIL (lane crashed before any case ran)',
      '[test-gate] FAIL  ctm-render-edited (exit 1, 247s wall)',
    ].join('\n');
    const { identities } = failureIdentity.identitiesFromLog(log);
    const { units, unattributable } = attribution.unitsFromFailure(identities, log);
    assert.deepEqual(units, []);
    assert.deepEqual(unattributable, [failureIdentity.identityKey(phaseIdentity('ctm-render-edited'))]);
    // The reader is one spelling of the rule: a section with no case row yields nothing, for any spec.
    assert.deepEqual(attribution.renderUnits('[test-gate] >>> ctm-render-edited\nno cases here\n', 'k', 'ctm-render-edited'), []);
  });

  test('the render reader is the ONE spelling — `phaseReaderFor` serves every ctm-render-* phase and nothing else', () => {
    assert.equal(typeof attribution.phaseReaderFor('ctm-render-edited'), 'function');
    assert.equal(typeof attribution.phaseReaderFor('ctm-render-planned'), 'function');
    assert.equal(attribution.phaseReaderFor('privacy'), attribution.PHASE_READERS.privacy);
    assert.equal(attribution.phaseReaderFor('not-a-phase'), null);
    assert.equal(attribution.phaseReaderFor(undefined), null);
    // The reader is keyed to the phase it is resolved for: the unit carries that phase, not a literal.
    const units = attribution.phaseReaderFor('ctm-render-planned')(renderSection('fail'), 'k');
    assert.deepEqual(units.map((unit) => unit.phase), ['ctm-render-planned']);
  });
});

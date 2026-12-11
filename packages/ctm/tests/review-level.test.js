'use strict';
// Unit tests for packages/ctm/lib/lane-review/review-level.js: the work-type table, the level map,
// the per-path level and the level-to-policy mapping.
// Pure module: no DB, no fixtures. The glob lists are copied inline on purpose — the module
// under test must not import lib/program/staffing.js, so neither does this test.
//
// Layout names come from the tree's own resolvers, never a literal (layout-literal-lint): an export
// can re-spell `packages/ctm/` or `bin/`, so a literal
// fixture path would go red in a destination with a different layout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');

const {
  laneChangedPaths,
  computeRaise,
  applyRaiseToMarkerFile,
  LEVEL_RAISE_POLICY,
  RAISED_BY_CAP,
} = require('../lib/lane-review/level-raise.js');

// The import-free glob LEAF the commit/land re-classification reads — the real
// DENY_PATHS and the `effectiveProtectedGlobs` union. A leaf (no model-selection chain), so requiring it
// adds no reach this test's own note above guards against.
const { DENY_PATHS, effectiveProtectedGlobs } = require('../lib/lane-review/protected-globs.js');

const {
  LEVELS,
  WORK_TYPES,
  BASE_LEVEL,
  WRITES_NOTHING_PROTECTED,
  WORK_SHAPE_TO_TYPE,
  DEFAULT_ALLOWED_WRITES,
  DOC_PATH_GLOBS,
  levelRank,
  maxLevel,
  resolveWorkType,
  reviewLevelFor,
  levelOfPath,
  observedLevel,
  levelToPolicy,
} = require('../lib/lane-review/review-level.js');

// The transform command grammar, and the determinism census whose PURE comparison
// step admits a tool to it. Requiring the census runs no git — its `main()` is behind
// `require.main === module` — and it requires no module of this repo, so it adds no test reach.
const {
  TRANSFORM_TOOLS,
  TRANSFORM_TOOL_NAMES,
  parseTransformCmd,
  transformToolNames,
} = require('../lib/lane-review/transform-tools.js');
const { identicalTrees, splitInputSource, CANDIDATES } = require('../bin/transform-determinism-census.js');

// The ctm project directory and the repo bin directory, resolved rather than spelled.
const CTM = projectDirs().ctm;
const BIN = binDirName(__dirname);

// The protected globs (repo-relative), copied inline with the repo-root script directory
// resolved (`${BIN}`): the export renames root `bin/` to `tools/` but never rewrites a glob.
const PROTECTED_GLOBS = [
  '**/bin/land*', '**/lib/landing/**', '**/migrations/**',
  '**/auth*/**', '**/secrets/**', '**/*.pem', '**/.github/workflows/**',
  '**/lib/relay-*.js', `${BIN}/relay-*`, '**/lib/*pairing*', '**/lib/*grant*',
  `${BIN}/pre-commit-*.sh`, `${BIN}/check-isolated-commit*`, '**/installer/lib/migrate/**',
  `${BIN}/privacy/**`, `${BIN}/privacy-*`,
];
// The tooling globs, the same way.
const TOOLING_GLOBS = [`${BIN}/*-lint.js`, `${BIN}/**/generate-*.js`, `${BIN}/docs-index.js`, `${BIN}/generate-doc-index.js`];

// A path that hits no glob, one that hits a tooling glob, one that hits a protected glob.
const NO_HIT = [`${CTM}/lib/foo.js`];
const TOOLING_HIT = [`${BIN}/foo-lint.js`];
const PROTECTED_HIT = [`${CTM}/lib/landing/never-block.js`];

// The scenario labels and the base levels (asserted literally, independent of the module).
const SCENARIO = {
  facts: 'S1', design_doc: 'S2', docs: 'S3', ops: 'S4', transform: 'S5', burndown: 'S6',
  test_fix: 'S7', bugfix: 'S8', feature: 'S9', tooling: 'S10', owner_text: 'S11',
};
const EXPECTED_BASE = {
  facts: 'L0', design_doc: 'L0', docs: 'L0', ops: 'L0', transform: 'L0',
  burndown: 'L1', test_fix: 'L1', bugfix: 'L1', feature: 'L1', owner_text: 'L1',
  tooling: 'L2',
};

test('exports: LEVELS / WORK_TYPES / BASE_LEVEL / WRITES_NOTHING_PROTECTED / WORK_SHAPE_TO_TYPE / DOC_PATH_GLOBS', () => {
  assert.deepEqual(LEVELS, ['L0', 'L1', 'L2', 'L3']);
  assert.deepEqual(WORK_TYPES, [
    'facts', 'design_doc', 'docs', 'ops', 'transform', 'burndown',
    'test_fix', 'bugfix', 'feature', 'tooling', 'owner_text',
  ]);
  assert.deepEqual(BASE_LEVEL, EXPECTED_BASE);
  assert.deepEqual([...WRITES_NOTHING_PROTECTED].sort(), ['design_doc', 'docs', 'facts']);
  assert.deepEqual(WORK_SHAPE_TO_TYPE, {
    split: 'transform', rename: 'transform', fixture: 'transform', resync: 'transform',
    'lint-burndown': 'burndown', 'test-fix': 'test_fix', docs: 'docs', verify: 'facts',
  });
  assert.deepEqual(DEFAULT_ALLOWED_WRITES, {
    facts: ['.briefs/**'],
    design_doc: ['**/docs/**/*.html', '**/docs/**/*.md', '**/docs/INDEX.html', '**/docs/INDEX.md'],
    docs: ['**/*.md', '**/docs/**', '**/README*'],
  });
  assert.deepEqual(DOC_PATH_GLOBS, ['**/*.md', '**/docs/**', '**/README*']);
});

test('levelRank: 0..3 for the four levels, -1 for anything else', () => {
  assert.equal(levelRank('L0'), 0);
  assert.equal(levelRank('L1'), 1);
  assert.equal(levelRank('L2'), 2);
  assert.equal(levelRank('L3'), 3);
  assert.equal(levelRank('bogus'), -1);
  assert.equal(levelRank(undefined), -1);
});

test('maxLevel: the higher level wins', () => {
  assert.equal(maxLevel('L0', 'L3'), 'L3');
  assert.equal(maxLevel('L3', 'L0'), 'L3');
  assert.equal(maxLevel('L1', 'L2'), 'L2');
  assert.equal(maxLevel('L2', 'L1'), 'L2');
  assert.equal(maxLevel('L0', 'L0'), 'L0');
});

// --- the work-type table, every work_type × {no hit, tooling hit, protected hit, risky class} -----

for (const workType of WORK_TYPES) {
  const base = EXPECTED_BASE[workType];
  const scenario = SCENARIO[workType];
  const writesProtected = !WRITES_NOTHING_PROTECTED.has(workType);

  test(`work-type table: ${workType} — no glob hit keeps the base level`, () => {
    const r = reviewLevelFor({
      workType, laneClass: 'economy', scopePaths: NO_HIT,
      protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
    });
    assert.equal(r.level, base);
    assert.equal(r.scenario, scenario);
    assert.equal(r.protectedHit, null);
    assert.equal(r.toolingHit, null);
    assert.deepEqual(r.allowedWrites, writesProtected ? NO_HIT : DEFAULT_ALLOWED_WRITES[workType]);
  });

  test(`work-type table: ${workType} — tooling hit (${writesProtected ? 'raises to L2' : 'no raise: writes no tooling'})`, () => {
    const r = reviewLevelFor({
      workType, laneClass: 'economy', scopePaths: TOOLING_HIT,
      protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
    });
    assert.equal(r.level, writesProtected ? 'L2' : base);
    assert.equal(r.scenario, scenario);
    assert.equal(r.toolingHit, `${BIN}/*-lint.js`);
    assert.equal(r.reasons.includes(`tooling_path:${BIN}/*-lint.js`), writesProtected);
    assert.deepEqual(r.allowedWrites, writesProtected ? TOOLING_HIT : DEFAULT_ALLOWED_WRITES[workType]);
  });

  test(`work-type table: ${workType} — protected hit (${writesProtected ? 'L3 +S12' : 'no overlay: writes nothing protected'})`, () => {
    const r = reviewLevelFor({
      workType, laneClass: 'economy', scopePaths: PROTECTED_HIT,
      protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
    });
    assert.equal(r.level, writesProtected ? 'L3' : base);
    assert.equal(r.scenario, writesProtected ? `${scenario}+S12` : scenario);
    assert.equal(r.protectedHit, '**/lib/landing/**');
    if (writesProtected) assert.ok(r.reasons.includes('protected_path:**/lib/landing/**'));
    assert.deepEqual(r.allowedWrites, writesProtected ? PROTECTED_HIT : DEFAULT_ALLOWED_WRITES[workType]);
  });

  test(`work-type table: ${workType} — risky class (${writesProtected ? 'L3 +S12' : 'no overlay: writes nothing protected'})`, () => {
    const r = reviewLevelFor({
      workType, laneClass: 'risky', scopePaths: NO_HIT,
      protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
    });
    assert.equal(r.level, writesProtected ? 'L3' : base);
    assert.equal(r.scenario, writesProtected ? `${scenario}+S12` : scenario);
    assert.equal(r.protectedHit, null);
    if (writesProtected) assert.ok(r.reasons.includes('risky_class'));
    assert.deepEqual(r.allowedWrites, writesProtected ? NO_HIT : DEFAULT_ALLOWED_WRITES[workType]);
  });
}

test('worked examples: a write-nothing type, a protected overlay and a tooling raise', () => {
  const run = (workType, scopePaths, laneClass = 'economy') => reviewLevelFor({
    workType, laneClass, scopePaths, protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(run('facts', PROTECTED_HIT).level, 'L0');            // writes nothing protected
  assert.equal(run('facts', PROTECTED_HIT).scenario, 'S1');
  assert.equal(run('bugfix', PROTECTED_HIT).level, 'L3');           // S8 + S12
  assert.equal(run('bugfix', PROTECTED_HIT).scenario, 'S8+S12');
  assert.equal(run('burndown', TOOLING_HIT).level, 'L2');           // S6 raised by tooling
  assert.equal(run('tooling', PROTECTED_HIT).level, 'L3');          // S10 + S12
  assert.equal(run('tooling', PROTECTED_HIT).scenario, 'S10+S12');
});

test('reviewLevelFor throws a TypeError naming work_type for unknown/missing workType', () => {
  assert.throws(
    () => reviewLevelFor({ workType: 'bogus', laneClass: 'economy', scopePaths: [], protectedGlobs: [], toolingGlobs: [] }),
    (err) => err instanceof TypeError && /work_type/.test(err.message),
  );
  assert.throws(
    () => reviewLevelFor({ laneClass: 'economy', scopePaths: [], protectedGlobs: [], toolingGlobs: [] }),
    (err) => err instanceof TypeError && /work_type/.test(err.message),
  );
  for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.throws(
      () => reviewLevelFor({ workType: key, scopePaths: [], protectedGlobs: [], toolingGlobs: [] }),
      (err) => err instanceof TypeError && /work_type/.test(err.message),
      `prototype key ${key} is not a work type`,
    );
  }
});

test('reviewLevelFor tolerates missing glob lists (defaults to none)', () => {
  const r = reviewLevelFor({ workType: 'bugfix', scopePaths: [`${CTM}/lib/landing/never-block.js`] });
  assert.equal(r.level, 'L1');
  assert.equal(r.scenario, 'S8');
  assert.equal(r.protectedHit, null);
});

// --- resolveWorkType -----------------------------------------------------------------------

test('resolveWorkType: declared wins over work_shape and lane_class', () => {
  assert.deepEqual(resolveWorkType({ workType: 'bugfix', workShape: 'docs', laneClass: 'owner_facing' }), {
    workType: 'bugfix', source: 'declared',
  });
});

test("resolveWorkType: work_shape:'lint-burndown' alone yields burndown", () => {
  assert.deepEqual(resolveWorkType({ workShape: 'lint-burndown' }), { workType: 'burndown', source: 'work_shape' });
});

test('resolveWorkType: every work_shape maps', () => {
  const cases = {
    split: 'transform', rename: 'transform', fixture: 'transform', resync: 'transform',
    'lint-burndown': 'burndown', 'test-fix': 'test_fix', docs: 'docs', verify: 'facts',
  };
  for (const [shape, type] of Object.entries(cases)) {
    assert.deepEqual(resolveWorkType({ workShape: shape }), { workType: type, source: 'work_shape' }, shape);
  }
});

test("resolveWorkType: laneClass 'owner_facing' alone yields owner_text", () => {
  assert.deepEqual(resolveWorkType({ laneClass: 'owner_facing' }), { workType: 'owner_text', source: 'lane_class' });
});

test('resolveWorkType: nothing declared yields null', () => {
  assert.deepEqual(resolveWorkType({}), { workType: null, source: null });
  assert.deepEqual(resolveWorkType({ laneClass: 'risky', workShape: 'nope' }), { workType: null, source: null });
  assert.deepEqual(resolveWorkType(), { workType: null, source: null });
});

test("brief headline: work_shape:'lint-burndown' alone -> reviewLevelFor L1 / S6", () => {
  const { workType, source } = resolveWorkType({ workShape: 'lint-burndown' });
  assert.equal(source, 'work_shape');
  const r = reviewLevelFor({
    workType, laneClass: 'economy', scopePaths: [`${CTM}/lib/foo.js`],
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(r.level, 'L1');
  assert.equal(r.scenario, 'S6');
});

// --- levelOfPath / observedLevel -------------------------------------------------------

// An S2 (design_doc, L0) marker: allowed writes are its default design-doc globs.
const S2_MARKER = {
  reviewLevel: 'L0',
  allowedWrites: DEFAULT_ALLOWED_WRITES.design_doc,
  workType: 'design_doc',
};

test('levelOfPath: S2 marker — a lib/ code path raises to L1', () => {
  const level = levelOfPath(`${CTM}/lib/foo.js`, S2_MARKER, {
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(level, 'L1');
});

test('levelOfPath: S2 marker — a protected path raises to L3', () => {
  const level = levelOfPath(`${CTM}/lib/landing/never-block.js`, S2_MARKER, {
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(level, 'L3');
});

test('levelOfPath: S2 marker — a docs path is unchanged at L0', () => {
  const level = levelOfPath(`${CTM}/docs/x.html`, S2_MARKER, {
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(level, 'L0');
});

test('levelOfPath: a protected path inside a broad allowedWrites still hits L3', () => {
  const broadMarker = { reviewLevel: 'L1', allowedWrites: [`${CTM}/**`], workType: 'feature' };
  const level = levelOfPath(`${CTM}/lib/landing/never-block.js`, broadMarker, {
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(level, 'L3');
});

test('levelOfPath: tooling glob raises to at least L2, even inside a broad allowedWrites', () => {
  const broadMarker = { reviewLevel: 'L0', allowedWrites: [`${BIN}/**`], workType: 'transform' };
  assert.equal(
    levelOfPath(`${BIN}/foo-lint.js`, broadMarker, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS }),
    'L2',
  );
});

test("levelOfPath: a missing/unknown marker.reviewLevel reads as 'L0'", () => {
  assert.equal(
    levelOfPath(`${CTM}/lib/foo.js`, {}, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS }),
    'L1',
  );
  assert.equal(
    levelOfPath(`${CTM}/docs/x.html`, { allowedWrites: ['**/docs/**'] }, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS }),
    'L0',
  );
  assert.equal(
    levelOfPath(`${CTM}/lib/foo.js`, { reviewLevel: 'nope' }, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS }),
    'L1',
  );
});

test('levelOfPath: a .briefs/ path is unchanged from the marker level', () => {
  const l1 = { reviewLevel: 'L1', allowedWrites: [], workType: 'bugfix' };
  assert.equal(levelOfPath('.briefs/lane/report.md', l1, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS }), 'L1');
});

test('levelOfPath: Windows-style backslash paths normalise before matching', () => {
  assert.equal(
    levelOfPath(`${CTM}\\lib\\landing\\never-block.js`, S2_MARKER, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS }),
    'L3',
  );
  assert.equal(
    levelOfPath(`${CTM}\\docs\\x.html`, S2_MARKER, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS }),
    'L0',
  );
});

test('observedLevel: max over paths with raisedBy of the paths above the marker', () => {
  const r = observedLevel(
    [`${CTM}/docs/x.html`, `${CTM}/lib/foo.js`],
    S2_MARKER,
    { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS },
  );
  assert.equal(r.level, 'L1');
  assert.deepEqual(r.raisedBy, [`${CTM}/lib/foo.js`]);
});

test('observedLevel: a docs-only diff on an S2 marker stays L0 with empty raisedBy', () => {
  const r = observedLevel([`${CTM}/docs/x.html`], S2_MARKER, {
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(r.level, 'L0');
  assert.deepEqual(r.raisedBy, []);
});

test('observedLevel: empty path list never drops below the marker level', () => {
  const r = observedLevel([], { reviewLevel: 'L2', allowedWrites: [], workType: 'tooling' }, {
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(r.level, 'L2');
  assert.deepEqual(r.raisedBy, []);
});

test('observedLevel: a doc path on an L1 marker never returns below L1', () => {
  const marker = { reviewLevel: 'L1', allowedWrites: ['**/docs/**'], workType: 'bugfix' };
  const r = observedLevel([`${CTM}/docs/x.html`], marker, {
    protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS,
  });
  assert.equal(r.level, 'L1');
  assert.deepEqual(r.raisedBy, []);
});

test('observedLevel: raisedBy is capped at 20, in input order', () => {
  const paths = Array.from({ length: 25 }, (_, i) => `${CTM}/lib/f${i}.js`);
  const r = observedLevel(paths, S2_MARKER, { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS });
  assert.equal(r.level, 'L1');
  assert.equal(r.raisedBy.length, 20);
  assert.deepEqual(r.raisedBy, paths.slice(0, 20));
});

test('observedLevel: a protected path raises to L3', () => {
  const r = observedLevel(
    [`${CTM}/lib/landing/never-block.js`],
    S2_MARKER,
    { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS },
  );
  assert.equal(r.level, 'L3');
  assert.deepEqual(r.raisedBy, [`${CTM}/lib/landing/never-block.js`]);
});

// --- levelToPolicy -------------------------------------------------------------------------

test('levelToPolicy: maps each level to the policy vocabulary', () => {
  assert.deepEqual(levelToPolicy('L0'), { reviewPolicy: 'none', tier: null });
  assert.deepEqual(levelToPolicy('L1'), { reviewPolicy: 'final', tier: null });
  assert.deepEqual(levelToPolicy('L2'), { reviewPolicy: 'final2', tier: null });
  assert.deepEqual(levelToPolicy('L3'), { reviewPolicy: 'none', tier: 'default' });
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
// The RAISE module — the level follows the DIFF. Pure: no DB, no real git (the runner is a scripted stub).
// ═══════════════════════════════════════════════════════════════════════════════════════════════════

test('level-raise exports: LEVEL_RAISE_POLICY (L3 → final, NOT Opus-lead) and RAISED_BY_CAP', () => {
  assert.deepEqual(LEVEL_RAISE_POLICY, { L0: 'none', L1: 'final', L2: 'final2', L3: 'final' });
  assert.equal(RAISED_BY_CAP, 20);
});

// --- laneChangedPaths ------------------------------------------------------------------

/** A scripted sync git runner: `table` maps `args.join(' ')` -> stdout (an array is joined by \n). */
function scriptedGit(table) {
  const calls = [];
  const git = (cwd, args) => {
    calls.push({ cwd, args: [...args] });
    const key = args.join(' ');
    if (!Object.prototype.hasOwnProperty.call(table, key)) {
      return { status: 1, stdout: '', stderr: `unexpected: ${key}` };
    }
    const hit = table[key];
    if (hit && typeof hit === 'object' && 'status' in hit) return hit;
    return { status: 0, stdout: Array.isArray(hit) ? `${hit.join('\n')}\n` : String(hit), stderr: '' };
  };
  git.calls = calls;
  git.argvs = () => calls.map((c) => c.args.join(' '));
  return git;
}

const BASE = 'base0000';
const LANE_TABLE = {
  'merge-base main HEAD': BASE,
  [`log --first-parent --no-merges --name-only --format= ${BASE}..HEAD`]: ['lib/a.js', 'lib/b.js'],
  [`log --first-parent --merges --format=%H ${BASE}..HEAD`]: ['m1111111'],
  [`show --cc --name-only --format= m1111111`]: ['lib/c.js'],
  'diff --cached --name-only': ['lib/d.js'],
};

test('laneChangedPaths: union of the lane\'s own non-merge commits and the merges\' conflict hunks', () => {
  const git = scriptedGit(LANE_TABLE);
  assert.deepEqual(laneChangedPaths(git, '/lane', 'main', { staged: false }), ['lib/a.js', 'lib/b.js', 'lib/c.js']);
  // the staged index is NOT read unless asked for
  assert.ok(!git.argvs().includes('diff --cached --name-only'));
});

test('laneChangedPaths: staged:true adds the staged index (the hook\'s about-to-be commit)', () => {
  const git = scriptedGit(LANE_TABLE);
  assert.deepEqual(
    laneChangedPaths(git, '/lane', 'main', { staged: true }),
    ['lib/a.js', 'lib/b.js', 'lib/c.js', 'lib/d.js'],
  );
});

test('laneChangedPaths: dedupes, first-seen order, normalises backslashes', () => {
  const base = 'base0000';
  const git = scriptedGit({
    'merge-base main HEAD': base,
    [`log --first-parent --no-merges --name-only --format= ${base}..HEAD`]: ['lib\\a.js', 'lib/b.js', 'lib/a.js', ''],
    [`log --first-parent --merges --format=%H ${base}..HEAD`]: '',
  });
  assert.deepEqual(laneChangedPaths(git, '/lane', 'main'), ['lib/a.js', 'lib/b.js']);
});

test('laneChangedPaths: (a) reads the lane\'s FIRST-PARENT history only, never the merged-in commits', () => {
  const git = scriptedGit(LANE_TABLE);
  laneChangedPaths(git, '/lane', 'main');
  const argv = git.argvs();
  const logArgv = argv.find((a) => a.startsWith('log --first-parent --no-merges'));
  assert.ok(logArgv, `the own-commit walk must be first-parent: ${JSON.stringify(argv)}`);
});

test('laneChangedPaths: (b) the MERGE listing is first-parent too', () => {
  // Without `--first-parent` on the merge listing, a merge a merged-in SIDE BRANCH carried — which the
  // lane inherited but never performed — is walked as if the lane had done it. Both walks are pinned.
  const git = scriptedGit(LANE_TABLE);
  laneChangedPaths(git, '/lane', 'main');
  const argv = git.argvs();
  const mergesArgv = argv.find((a) => a.includes('--merges'));
  assert.equal(
    mergesArgv,
    `log --first-parent --merges --format=%H ${BASE}..HEAD`,
    `the merge listing must be first-parent: ${JSON.stringify(argv)}`,
  );
});

test('laneChangedPaths strict: a failing git call THROWS instead of contributing nothing', () => {
  // The lenient default (above) answers [] for a broken repo — right for the commit hook, which must
  // never refuse a commit. The gate passes `strict:true` so it can FAIL CLOSED instead.
  const git = scriptedGit({
    'merge-base main HEAD': { status: 128, stdout: '', stderr: 'fatal: not a repo' },
  });
  assert.throws(
    () => laneChangedPaths(git, '/lane', 'main', { strict: true }),
    (error) => {
      assert.match(error.message, /merge-base main HEAD/, 'the error names the failing argv');
      assert.match(error.message, /\/lane/, 'the error names the worktree');
      assert.match(error.message, /fatal: not a repo/, 'the error carries git\'s own stderr');
      return true;
    },
  );
  // and the LENIENT default is unchanged: the very same script answers []
  assert.deepEqual(laneChangedPaths(scriptedGit({
    'merge-base main HEAD': { status: 128, stdout: '', stderr: 'fatal: not a repo' },
  }), '/lane', 'main'), []);
});

test('laneChangedPaths strict: a failing LATER call throws too (log, show, staged diff)', () => {
  const base = 'base0000';
  const failLog = scriptedGit({
    'merge-base main HEAD': base,
    [`log --first-parent --no-merges --name-only --format= ${base}..HEAD`]: { status: 128, stdout: '', stderr: 'boom' },
  });
  assert.throws(() => laneChangedPaths(failLog, '/lane', 'main', { strict: true }), /boom/);

  const failMerges = scriptedGit({
    'merge-base main HEAD': base,
    [`log --first-parent --no-merges --name-only --format= ${base}..HEAD`]: '',
    [`log --first-parent --merges --format=%H ${base}..HEAD`]: { status: 128, stdout: '', stderr: 'boom' },
  });
  assert.throws(() => laneChangedPaths(failMerges, '/lane', 'main', { strict: true }), /boom/);

  const failStaged = scriptedGit({
    'merge-base main HEAD': base,
    [`log --first-parent --no-merges --name-only --format= ${base}..HEAD`]: '',
    [`log --first-parent --merges --format=%H ${base}..HEAD`]: '',
    'diff --cached --name-only': { status: 1, stdout: '', stderr: 'index lock' },
  });
  assert.throws(() => laneChangedPaths(failStaged, '/lane', 'main', { staged: true, strict: true }), /index lock/);
});

test('laneChangedPaths: a merge of a branch that changed lib/ files adds NONE of its own paths', () => {
  // A plain merge prints nothing from `git show --cc` (a path is printed only when it differs from
  // EVERY parent), and `--first-parent` keeps the other branch's commits out of (a) — so a merge that
  // only brings someone else's lib/ work in contributes no path at all.
  const base = 'base0000';
  const git = scriptedGit({
    'merge-base main HEAD': base,
    [`log --first-parent --no-merges --name-only --format= ${base}..HEAD`]: 'docs/only.html\n',
    [`log --first-parent --merges --format=%H ${base}..HEAD`]: 'm2222222\n',
    [`show --cc --name-only --format= m2222222`]: '',
  });
  assert.deepEqual(laneChangedPaths(git, '/lane', 'main'), ['docs/only.html']);
});

test('laneChangedPaths: a merge whose conflict resolution edits a lib/ file DOES contribute it (b)', () => {
  const base = 'base0000';
  const git = scriptedGit({
    'merge-base main HEAD': base,
    [`log --first-parent --no-merges --name-only --format= ${base}..HEAD`]: 'docs/only.html\n',
    [`log --first-parent --merges --format=%H ${base}..HEAD`]: 'm3333333\n',
    [`show --cc --name-only --format= m3333333`]: 'lib/landing/resolved.js\n',
  });
  assert.deepEqual(laneChangedPaths(git, '/lane', 'main'), ['docs/only.html', 'lib/landing/resolved.js']);
});

test('laneChangedPaths: no merge-base (unborn/unknown target) skips (a)+(b) rather than inventing one', () => {
  const git = scriptedGit({ 'diff --cached --name-only': ['lib/d.js'] });
  assert.deepEqual(laneChangedPaths(git, '/lane', 'main', { staged: true }), ['lib/d.js']);
  assert.deepEqual(git.argvs(), ['merge-base main HEAD', 'diff --cached --name-only']);
});

test('laneChangedPaths: an empty target never runs merge-base/log at all', () => {
  const git = scriptedGit({ 'diff --cached --name-only': ['lib/d.js'] });
  assert.deepEqual(laneChangedPaths(git, '/lane', '', { staged: true }), ['lib/d.js']);
  assert.deepEqual(git.argvs(), ['diff --cached --name-only']);
});

test('laneChangedPaths: a failing git command contributes no paths (fail-safe: no raise)', () => {
  const git = scriptedGit({
    'merge-base main HEAD': { status: 128, stdout: '', stderr: 'fatal: not a repo' },
  });
  assert.deepEqual(laneChangedPaths(git, '/lane', 'main', { staged: true }), []);
});

// --- computeRaise --------------------------------------------------------------

/** An S2 marker (design_doc, L0) — the shape the create site writes for a docs lane. */
function s2Marker(extra = {}) {
  return { reviewLevel: 'L0', allowedWrites: DEFAULT_ALLOWED_WRITES.design_doc, workType: 'design_doc', ...extra };
}
const OPTS = { protectedGlobs: PROTECTED_GLOBS, toolingGlobs: TOOLING_GLOBS };
const NOW = () => new Date('2026-11-28T12:00:00.000Z');

test('computeRaise: null for a marker with no reviewLevel (not a level-managed lane)', () => {
  assert.equal(computeRaise({ marker: { reviewPolicy: 'final' }, paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW }), null);
  assert.equal(computeRaise({ marker: null, paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW }), null);
  assert.equal(computeRaise({ paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW }), null);
});

test('computeRaise: null for a marker whose reviewLevel is outside the closed vocabulary', () => {
  assert.equal(computeRaise({ marker: s2Marker({ reviewLevel: 'L9' }), paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW }), null);
});

test('computeRaise: null when the observed level is not above the marker (never down)', () => {
  // docs-only diff on an L0 marker: same level, no raise
  assert.equal(computeRaise({ marker: s2Marker(), paths: [`${CTM}/docs/x.html`], ...OPTS, now: NOW }), null);
  assert.equal(computeRaise({ marker: s2Marker(), paths: [], ...OPTS, now: NOW }), null);
  // an L1 marker with a plain lib/ diff: still not above
  assert.equal(
    computeRaise({ marker: s2Marker({ reviewLevel: 'L1' }), paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW }),
    null,
  );
  // a revert (the path left the diff) never lowers a raised marker
  assert.equal(
    computeRaise({ marker: s2Marker({ reviewLevel: 'L3', raisedFrom: 'L0' }), paths: [`${CTM}/docs/x.html`], ...OPTS, now: NOW }),
    null,
  );
});

test('computeRaise: an L0 design_doc lane whose diff touches lib/ raises to L1 with policy final', () => {
  const patch = computeRaise({ marker: s2Marker(), paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW });
  assert.deepEqual(patch, {
    reviewLevel: 'L1',
    reviewPolicy: 'final',
    raisedFrom: 'L0',
    raisedAt: '2026-11-28T12:00:00.000Z',
    raisedBy: [`${CTM}/lib/foo.js`],
  });
});

test('computeRaise: a protected path raises straight to L3 and its policy is final', () => {
  const patch = computeRaise({ marker: s2Marker(), paths: [`${CTM}/lib/landing/never-block.js`], ...OPTS, now: NOW });
  assert.equal(patch.reviewLevel, 'L3');
  assert.equal(patch.reviewPolicy, 'final');
  assert.equal(patch.raisedFrom, 'L0');
  assert.deepEqual(patch.raisedBy, [`${CTM}/lib/landing/never-block.js`]);
});

test('computeRaise: L2 raises carry the final2 policy; tooling globs raise to L2', () => {
  const patch = computeRaise({ marker: s2Marker(), paths: [`${BIN}/foo-lint.js`], ...OPTS, now: NOW });
  assert.equal(patch.reviewLevel, 'L2');
  assert.equal(patch.reviewPolicy, 'final2');
});

test('computeRaise: raisedFrom keeps the FIRST original level across a second raise', () => {
  const first = computeRaise({ marker: s2Marker(), paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW });
  assert.equal(first.raisedFrom, 'L0');
  const second = computeRaise({
    marker: s2Marker({ reviewLevel: first.reviewLevel, raisedFrom: first.raisedFrom, raisedBy: first.raisedBy }),
    paths: [`${CTM}/lib/landing/never-block.js`],
    ...OPTS,
    now: NOW,
  });
  assert.equal(second.reviewLevel, 'L3');
  assert.equal(second.raisedFrom, 'L0', 'the intermediate L1 must not become raisedFrom');
  assert.deepEqual(second.raisedBy, [`${CTM}/lib/foo.js`, `${CTM}/lib/landing/never-block.js`]);
});

test('computeRaise: raisedBy is the union of earlier raisedBy and this raise\'s paths, capped at 20', () => {
  const earlier = Array.from({ length: 18 }, (_, i) => `earlier/f${i}.js`);
  const patch = computeRaise({
    marker: s2Marker({ raisedBy: earlier }),
    paths: [`${CTM}/lib/1.js`, `${CTM}/lib/2.js`, `${CTM}/lib/3.js`, `${CTM}/lib/4.js`, `${CTM}/lib/5.js`],
    ...OPTS, now: NOW,
  });
  assert.equal(patch.raisedBy.length, 20);
  assert.deepEqual(patch.raisedBy, [...earlier, `${CTM}/lib/1.js`, `${CTM}/lib/2.js`]);
});

test('computeRaise: an earlier path repeated in this raise is not duplicated', () => {
  const dup = `${CTM}/lib/foo.js`;
  const patch = computeRaise({ marker: s2Marker({ raisedBy: [dup] }), paths: [dup, `${CTM}/lib/bar.js`], ...OPTS, now: NOW });
  assert.deepEqual(patch.raisedBy, [dup, `${CTM}/lib/bar.js`]);
});

// --- the EFFECTIVE protected list a commit/land re-classification matches on --------

test('effectiveProtectedGlobs ignores a non-array (or non-object) marker value, keeping DENY_PATHS', () => {
  for (const bad of [
    undefined, null, 'nope', 42, true,
    {}, [], { protectedGlobs: undefined }, { protectedGlobs: 'nope' },
    { protectedGlobs: 42 }, { protectedGlobs: {} }, { protectedGlobs: null },
  ]) {
    assert.deepEqual(effectiveProtectedGlobs(bad), [...DENY_PATHS], `ignored: ${JSON.stringify(bad)}`);
  }
});

test('effectiveProtectedGlobs drops non-string and blank entries but keeps the good ones, trimmed', () => {
  const effective = effectiveProtectedGlobs({
    protectedGlobs: ['x/lib/a/**', 7, '', '   ', null, '  x/lib/b/**  ', 'x/lib/a/**'],
  });
  assert.deepEqual(effective, [...DENY_PATHS, 'x/lib/a/**', 'x/lib/b/**']);
});

test('a marker list that OMITS DENY_PATHS entries never weakens protection (DENY_PATHS first, undropped)', () => {
  const effective = effectiveProtectedGlobs({ protectedGlobs: ['x/lib/only-mine/**'] });
  assert.ok(effective.length >= DENY_PATHS.length, 'never fewer globs than DENY_PATHS');
  assert.deepEqual(effective.slice(0, DENY_PATHS.length), [...DENY_PATHS], 'DENY_PATHS comes first, none dropped');
  assert.equal(effective.includes('x/lib/only-mine/**'), true, 'and the marker\'s own glob is unioned in');
  // A DENY_PATHS path still raises to L3 when the effective list is the one passed to computeRaise.
  const patch = computeRaise({
    marker: { reviewLevel: 'L1', allowedWrites: [], protectedGlobs: ['x/lib/only-mine/**'] },
    paths: [`${CTM}/lib/landing/never-block.js`], protectedGlobs: effective, toolingGlobs: TOOLING_GLOBS, now: NOW,
  });
  assert.equal(patch.reviewLevel, 'L3');
});

test('one path classifies identically at create and at commit for every glob source', () => {
  // The list the create rule stores: the charter `protected_paths` then the policy `deny_paths` — the
  // same composition lib/program/lane-review-level.js#protectedGlobs builds and puts on the record.
  const CHARTER = `${CTM}/lib/secret-area/**`;
  const POLICY = `${CTM}/lib/policy-area/**`;
  const stored = [CHARTER, POLICY];
  // Create matches a SCOPE list against the protected/tooling globs (reviewLevelFor); commit matches ONE
  // changed path against marker.allowedWrites, then the protected/tooling globs (levelOfPath). The marker
  // below sits at the bugfix base (L1), so "ordinary" paths agree at L1.
  const cases = [
    ['charter glob', `${CTM}/lib/secret-area/a.js`, 'L3'],
    ['policy deny_paths glob', `${CTM}/lib/policy-area/b.js`, 'L3'],
    ['DENY_PATHS glob', `${CTM}/lib/landing/never-block.js`, 'L3'],
    ['tooling glob', `${BIN}/foo-lint.js`, 'L2'],
    ['ordinary path', `${CTM}/lib/ordinary/thing.js`, 'L1'],
  ];
  for (const [label, path, expected] of cases) {
    const atCreate = reviewLevelFor({
      workType: 'bugfix', scopePaths: [path], protectedGlobs: [...stored, ...DENY_PATHS], toolingGlobs: TOOLING_GLOBS,
    }).level;
    const atCommit = levelOfPath(path, { reviewLevel: 'L1', allowedWrites: [], protectedGlobs: stored }, {
      protectedGlobs: effectiveProtectedGlobs({ protectedGlobs: stored }), toolingGlobs: TOOLING_GLOBS,
    });
    assert.equal(atCreate, expected, `${label}: create`);
    assert.equal(atCommit, expected, `${label}: commit`);
    assert.equal(atCommit, atCreate, `${label}: create and commit agree`);
  }
});

// --- applyRaiseToMarkerFile ----------------------------------------------------------------

test('applyRaiseToMarkerFile: rewrites only the patch keys, byte-preserving every other key and the mode', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-raise-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const markerPath = path.join(dir, 'ctm-program-lane.json');
  const original = {
    version: 1, programId: 'prog_1', ticketId: 'lane_1', branch: 'lane/x', atMs: 1700000000000,
    reviewPolicy: 'none', workType: 'design_doc', reviewLevel: 'L0', allowedWrites: ['**/docs/**'],
    transformCmd: 'node bin/x.js',
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(original, null, 2)}\n`, 'utf8');
  fs.chmodSync(markerPath, 0o600);

  const patch = computeRaise({ marker: original, paths: [`${CTM}/lib/foo.js`], ...OPTS, now: NOW });
  const merged = applyRaiseToMarkerFile(markerPath, patch);

  const onDisk = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.deepEqual(onDisk, merged);
  for (const [key, value] of Object.entries(original)) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) continue; // reviewPolicy/reviewLevel are the raise
    assert.deepEqual(onDisk[key], value, `${key} must survive the raise untouched`);
  }
  assert.equal(onDisk.reviewLevel, 'L1');
  assert.equal(onDisk.reviewPolicy, 'final');
  assert.equal(onDisk.raisedFrom, 'L0');
  // the mode rides with the file (a 0600 marker must not become 0644)
  assert.equal(fs.statSync(markerPath).mode & 0o777, 0o600);
  // key order is preserved for existing keys (JSON round-trip, patch spread in place)
  assert.deepEqual(
    Object.keys(onDisk).slice(0, Object.keys(original).length),
    Object.keys(original),
  );
  // no temp file is left behind
  assert.deepEqual(fs.readdirSync(dir), ['ctm-program-lane.json']);
});

/* ------------------------------------------------------------------ *
 * THE TRANSFORM COMMAND GRAMMAR (`lib/lane-review/transform-tools.js`) and the determinism census
 * (`bin/transform-determinism-census.js`) that decides which tools the grammar may admit.
 *
 * Pure — no fixture, no DB, no spawn: the census script is required only for its PURE comparison step
 * (`identicalTrees`) and its deterministic input builder, neither of which runs git.
 * ------------------------------------------------------------------ */

// The split tool as the grammar spells it, resolved through the tree's own bin directory name (the
// export renames `bin/` to `tools/` and rewrites both sides — never a literal here).
const SPLIT_TOOL = `${BIN}/split-file.js`;
// The canonical command: plan, then apply. Both steps are `node <tool> …args`, joined by ' && '.
const CANONICAL_TRANSFORM_CMD =
  `node ${SPLIT_TOOL} plan big.js --out big.plan.json && node ${SPLIT_TOOL} apply --plan big.plan.json`;

/** Escape a literal for `new RegExp`. */
function literalRe(text) {
  return new RegExp(String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

test('transform grammar: the canonical two-step command parses into the exact argv the replay runs', () => {
  assert.deepEqual(parseTransformCmd(CANONICAL_TRANSFORM_CMD), {
    ok: true,
    steps: [
      ['node', SPLIT_TOOL, 'plan', 'big.js', '--out', 'big.plan.json'],
      ['node', SPLIT_TOOL, 'apply', '--plan', 'big.plan.json'],
    ],
  });
  // A single step is enough, whitespace is collapsed, and `git mv` is the other admitted step.
  assert.deepEqual(parseTransformCmd(`  node   ${SPLIT_TOOL}   plan   big.js  `).steps, [
    ['node', SPLIT_TOOL, 'plan', 'big.js'],
  ]);
  assert.deepEqual(parseTransformCmd('git mv big.js big/parts/01.js').steps, [
    ['git', 'mv', 'big.js', 'big/parts/01.js'],
  ]);
  // Every admitted tool parses, and each is `node <tool> …args` with a repo-relative tool path.
  for (const tool of transformToolNames()) {
    assert.deepEqual(parseTransformCmd(`node ${tool}`), { ok: true, steps: [['node', tool]] });
  }
});

test('transform grammar: a shell metacharacter, an unlisted tool or an escaping path is refused, with a reason', () => {
  const refused = [
    // An empty command, in every shape a caller can produce one.
    ['', 'the command is empty'],
    ['   ', 'the command is empty'],
    [null, 'the command is empty'],
    [undefined, 'the command is empty'],
    [42, 'the command is empty'],
    // A second line is a second command, not a step.
    [`node ${SPLIT_TOOL} plan big.js\nnode ${SPLIT_TOOL} apply`, 'the command contains a newline'],
    [`node ${SPLIT_TOOL} plan big.js\r\nnode ${SPLIT_TOOL} apply`, 'the command contains a newline'],
    // Command separators, pipes, redirections, command substitution, quoting, globbing, escapes.
    [`node ${SPLIT_TOOL} plan big.js; rm -rf .`, 'shell metacharacter not allowed: ;'],
    [`node ${SPLIT_TOOL} plan big.js | tee out`, 'shell metacharacter not allowed: |'],
    [`node ${SPLIT_TOOL} plan big.js > out.json`, 'shell metacharacter not allowed: >'],
    [`node ${SPLIT_TOOL} plan < in.js`, 'shell metacharacter not allowed: <'],
    ['node $(rm -rf .)', 'shell metacharacter not allowed: $'],
    ['node `which x`', 'shell metacharacter not allowed: `'],
    [`node ${SPLIT_TOOL} plan 'big.js'`, "shell metacharacter not allowed: '"],
    [`node ${SPLIT_TOOL} plan "big.js"`, 'shell metacharacter not allowed: "'],
    [`node ${SPLIT_TOOL} plan big*.js`, 'shell metacharacter not allowed: *'],
    [`node ${SPLIT_TOOL} plan ~/big.js`, 'shell metacharacter not allowed: ~'],
    [`node ${SPLIT_TOOL} plan big.js \\`, 'shell metacharacter not allowed: \\'],
    // The ONLY `&` the grammar has is the ` && ` separator.
    [`node ${SPLIT_TOOL} plan big.js & rm -rf .`, "a malformed step separator: '&' is not ' && '"],
    [`node ${SPLIT_TOOL} plan big.js && `, "a malformed step separator: '&&' is not ' && '"],
    [`node ${SPLIT_TOOL} plan big.js &&  && node ${SPLIT_TOOL} apply`, 'an empty step (a doubled " && ")'],
    [` && node ${SPLIT_TOOL} plan big.js`, "a malformed step separator: '&&' is not ' && '"],
    // A step that is not `node <tool>` or `git mv <a> <b>`.
    ['rm -rf /', "only 'node <tool> …args' or 'git mv <a> <b>' steps are allowed, not 'rm -rf'"],
    [`bash ${SPLIT_TOOL} plan big.js`, `only 'node <tool> …args' or 'git mv <a> <b>' steps are allowed, not 'bash ${SPLIT_TOOL}'`],
    // A tool the census has not admitted — the allowlist is the ONLY door.
    ['node ./bin/other.js x', 'tool is not on the transform allowlist'],
    [`node ${SPLIT_TOOL}.bak x`, `tool is not on the transform allowlist: ${SPLIT_TOOL}.bak`],
    // `git mv` takes exactly two paths.
    ['git mv a.js', "'git mv' takes exactly two paths"],
    ['git mv a.js b.js c.js', "'git mv' takes exactly two paths"],
    // Escaping paths: absolute (bare, and behind a `--flag=`), and `..` segments.
    [`node ${SPLIT_TOOL} /etc/passwd`, 'absolute path not allowed: /etc/passwd'],
    [`node ${SPLIT_TOOL} --out=/etc/passwd`, 'absolute path not allowed: /etc/passwd'],
    [`node ${SPLIT_TOOL} ../../etc/passwd`, "'..' path segment not allowed: ../../etc/passwd"],
    ['git mv a.js ../b.js', "'..' path segment not allowed: ../b.js"],
  ];
  for (const [cmd, reason] of refused) {
    const parsed = parseTransformCmd(cmd);
    assert.equal(parsed.ok, false, `must be refused: ${JSON.stringify(cmd)}`);
    assert.match(parsed.reason, literalRe(reason), `reason for ${JSON.stringify(cmd)}`);
  }
});

test('the tool allowlist is CLOSED, and every entry names the census run that admitted it', () => {
  assert.ok(TRANSFORM_TOOLS.length > 0, 'the allowlist is not empty');
  for (const entry of TRANSFORM_TOOLS) {
    assert.deepEqual(Object.keys(entry).sort(), ['evidence', 'tool'], 'an allowlist entry is {tool, evidence}');
    assert.match(entry.evidence, /determinism census \d{4}-\d{2}-\d{2}/, `${entry.tool}: evidence names the census run`);
    assert.match(entry.evidence, /[0-9a-f]{40}/, `${entry.tool}: evidence carries the two-run tree hash`);
    assert.equal(TRANSFORM_TOOL_NAMES.has(entry.tool), true);
  }
  assert.equal(new Set(transformToolNames()).size, TRANSFORM_TOOLS.length, 'no duplicate tools');
  // A tool may be admitted ONLY after the census measured it — every allowlisted tool is one of
  // the census's own candidates.
  for (const tool of transformToolNames()) {
    assert.ok(CANDIDATES.some((candidate) => candidate.tool === tool), `${tool} is a census candidate`);
  }
});

test('`identicalTrees` is the comparison that admits a tool — an empty tree is never a proof', () => {
  assert.equal(identicalTrees('4b825dc642cb6eb9a060e54bf8d69288fbee4904', '4b825dc642cb6eb9a060e54bf8d69288fbee4904'), true);
  assert.equal(identicalTrees('aaaa', 'aaab'), false, 'a differing tree is not identical');
  // A missing/empty tree hash means git could not answer, which can never be a pass.
  assert.equal(identicalTrees('', ''), false);
  assert.equal(identicalTrees('', 'aaaa'), false);
  assert.equal(identicalTrees(null, null), false);
  assert.equal(identicalTrees(undefined, 'aaaa'), false);
  assert.equal(identicalTrees(42, 42), false, 'only a string is a tree');
  // The census's input is deterministic — the same bytes every run, so a differing tree can only come
  // from the tool (the whole premise of the comparison above).
  assert.equal(splitInputSource(), splitInputSource());
  assert.ok(splitInputSource().length > 1000, 'the census input is large enough to split');
});

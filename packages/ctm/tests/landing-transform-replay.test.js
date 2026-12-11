'use strict';

// Acceptance: the REPLAY CHECK for a `work_type:'transform'` lane — the gate side of it.
//
// The rule: a transform lane is L0 ("no review") ONLY with a passing replay. The gate re-runs
// the lane's declared `transform_cmd` at the merge-base and keeps L0 only when that re-run reproduces
// the tip tree byte for byte; otherwise raises the lane to L1 ('final', `raisedFrom:'L0'`) and the
// existing `review_level_raised` refusal follows.
//
// Tier: unit — this file spawns nothing (the tier classifier reads a test file's OWN text; the only
// `spawn` here is the replay's injected seam). Every fixture is a REAL throwaway git repository built
// through the shared fixture helper (`tests/helpers/git-repo-fixture.js` owns the spawn call) and a
// REAL lane marker written by the real `writeLaneMarker`. The lane repo CARRIES the real tooling (a
// copy of this repository's own `<bin>` directory, i.e. the REAL `split-file.js` and its modules, plus
// the root `lib/` its require closure reaches), and the split that produces the lane's commit is driven
// IN PROCESS through the tool's own exported `main()`.
//
// This suite lives apart from tests/landing-final-review-precheck.test.js because
// that file had reached its file-size cap (1500 lines); it was moved here, not compacted.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test, after } = require('node:test');

const { makeRepoTracker } = require('./helpers/git-repo-fixture');
// The REAL marker writer/reader: the create site writes `reviewLevel`/`workType`/`transformCmd`, and
// the raise keys come from `patchLaneMarker` (the raise writer) — never from the create writer.
const { writeLaneMarker, patchLaneMarker, MARKER_FILENAME } = require('../lib/program/lane-marker');
const { finalReviewPrecheck } = require('../lib/landing/final-review-gate');
// The gate's `deps.git` seam is the SYNC runner (`lib/landing/git.js#runGitRaw`), so
// a case can watch — or delegate — every git call the replay makes.
const { runGitRaw } = require('../lib/landing/git');
const { replayTransform } = require('../lib/lane-review/transform-replay');
// The tree's own resolvers for the fixture repo (a layout name is never spelled here —
// layout-literal-lint: the export renames `bin/` to `tools/`).
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');

// The REAL split tool, loaded through a STATIC relative specifier: the export rewrites a literal
// `require()` specifier for a renamed directory (`bin/` -> `tools/`) and `tools/layout-literal-lint.js`
// exempts exactly this form, whereas a computed specifier would be an undeclared dynamic-require site
// (`tools/dynamic-require-lint.js`).
const splitTool = require('../../../tools/split-file.js');

const tracker = makeRepoTracker();
after(() => {
  tracker.cleanup();
});

/* ------------------------------------------------------------------ *
 * fixtures: a real repo whose `lane` branch is one commit ahead of `main`
 * ------------------------------------------------------------------ */

const LANE_BRANCH = 'prog-lane-final';
const PROGRAM = 'prog_0123456789abcdef';
const TICKET = 'lane_0123456789abcdef';

/** A real lane repo whose ONE lane commit writes exactly `paths` (repo-relative -> contents). */
function makeLevelRepo(paths) {
  const repo = tracker.make({ branch: 'main' });
  repo.git('checkout', '-q', '-b', LANE_BRANCH);
  for (const [rel, body] of Object.entries(paths)) {
    const full = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'lane change');
  return repo;
}

/** The marker the create site writes for a level-managed lane. */
function markLaneLevel(repo, overrides = {}) {
  return writeLaneMarker({
    worktreePath: repo.dir, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    reviewPolicy: 'none', workType: 'design_doc', reviewLevel: 'L0',
    allowedWrites: ['**/docs/**/*.html'], ...overrides,
  });
}

/** The marker file's bytes, exactly as written — the "nothing was rewritten" comparison. */
function markerBytes(repo) {
  return fs.readFileSync(path.join(repo.dir, '.git', MARKER_FILENAME), 'utf8');
}

/* ------------------------------------------------------------------ *
 * fixtures: a lane that really ran the transform it declares
 * ------------------------------------------------------------------ */

// The fixture's tool directories, resolved from the tree's own layout table, never spelled.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);
const LIB_DIR = 'lib';

// The tool the fixture lane declares, its input, and the canonical two-step command the grammar
// admits (`plan`, then `apply`). `FAILING_TRANSFORM_CMD` is the same shape with a step that fails: the
// file it names is not there.
const SPLIT_TOOL = `${BIN_DIR}/split-file.js`;
const SPLIT_INPUT = 'big.js';
const SPLIT_PLAN = 'big.plan.json';
const TRANSFORM_CMD = `node ${SPLIT_TOOL} plan ${SPLIT_INPUT} --out ${SPLIT_PLAN} && node ${SPLIT_TOOL} apply --plan ${SPLIT_PLAN}`;
const FAILING_TRANSFORM_CMD = `node ${SPLIT_TOOL} plan ${SPLIT_INPUT}.missing --out ${SPLIT_PLAN}`;

/**
 * The deterministic cjs source the splitter splits: ~3842 lines, so the planner emits several parts.
 * PURE — the same bytes every run, so a differing tree can only come from the tool.
 */
function splitInputSource() {
  let out = "'use strict';\n";
  for (let i = 0; i < 640; i += 1) {
    out += `function f${i}(a, b) {\n  const x = a + b + ${i};\n  const y = x * 2 + ${i};\n  return x + y;\n}\n\n`;
  }
  return `${out}module.exports = { f0: f0, f1: f1 };\n`;
}

/**
 * Run the REAL split tool IN PROCESS, with `dir` as its cwd (the tool resolves its input, its plan and
 * the manifest directory from `process.cwd()`), so this file never shells out.
 */
function runSplitTool(dir, argv) {
  const before = process.cwd();
  process.chdir(dir);
  try {
    const code = splitTool.main(argv);
    assert.equal(code, 0, `split-file ${argv.join(' ')} exited ${code}`);
  } finally {
    process.chdir(before);
  }
}

/**
 * A REAL lane repo that ran the split: `main` carries a copy of this repository's own `<bin>` directory
 * (the real `split-file.js` and its modules) and the root `lib/` its closure reaches, plus the large
 * cjs file; the lane branch then ran `plan` + `apply` and committed what they wrote (the entry deleted,
 * the parts, the manifest and the plan added) — exactly the shape described.
 *
 * The project's install is SYMLINKED in, as the replay itself links it into its scratch worktree: the
 * splitter resolves its parser BY NAME and a tree that carries no `node_modules` cannot start.
 *
 * @returns {{dir:string, git:Function, emitted:string[]}} `emitted` = the part files the split added
 */
function makeSplitLane() {
  const repo = tracker.make({ branch: 'main' });
  fs.writeFileSync(path.join(repo.dir, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(repo.dir, SPLIT_INPUT), splitInputSource());
  fs.cpSync(path.join(REPO_ROOT, BIN_DIR), path.join(repo.dir, BIN_DIR), { recursive: true });
  // The tools tree keeps the scripts' shared helpers in a root `lib/` beside `bin/`; the oss export moves
  // them INTO its script directory (`tools/lib/`), which the copy above already carries, so a root
  // `lib/` is copied only where this tree has one.
  if (fs.existsSync(path.join(REPO_ROOT, LIB_DIR))) {
    fs.cpSync(path.join(REPO_ROOT, LIB_DIR), path.join(repo.dir, LIB_DIR), { recursive: true });
  }
  fs.mkdirSync(path.join(repo.dir, CTM_DIR), { recursive: true });
  // Both installs, where each exists: a per-project tree keeps the parser in the project's own
  // `node_modules`, while an npm-workspace tree (the oss export) hoists it to the repository root.
  for (const rel of [CTM_DIR, '.']) {
    const install = path.join(REPO_ROOT, rel, 'node_modules');
    if (fs.existsSync(install)) fs.symlinkSync(install, path.join(repo.dir, rel, 'node_modules'), 'dir');
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'base');

  repo.git('checkout', '-q', '-b', LANE_BRANCH);
  runSplitTool(repo.dir, ['plan', SPLIT_INPUT, '--out', SPLIT_PLAN]);
  runSplitTool(repo.dir, ['apply', '--plan', SPLIT_PLAN]);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'split the big file');

  const emitted = repo.git('diff', '--name-only', '--diff-filter=A', 'main', 'HEAD')
    .split('\n').map((line) => line.trim()).filter((line) => line.endsWith('.js'));
  return { ...repo, emitted };
}

/**
 * The marker the create site writes for a transform lane: L0/'none' with its `transform_cmd`.
 * `allowedWrites` is what the transform itself writes — the entry, the parts, the plan and the
 * splitter's manifest — so the classifier has nothing to raise on its own.
 */
function markTransformLane(repo, overrides = {}) {
  return writeLaneMarker({
    worktreePath: repo.dir, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH,
    reviewPolicy: 'none', workType: 'transform', reviewLevel: 'L0',
    allowedWrites: [SPLIT_INPUT, SPLIT_PLAN, 'big/**', 'lint/**'],
    transformCmd: TRANSFORM_CMD, ...overrides,
  });
}

/** Every worktree git knows for this repo, realpath'd and sorted — the scratch worktree must not be here. */
function worktreeEntries(repo) {
  return repo.git('worktree', 'list', '--porcelain')
    .split('\n').filter((line) => line.startsWith('worktree '))
    .map((line) => fs.realpathSync(line.slice('worktree '.length).trim()))
    .sort();
}

/** The repo's own entry — the ONLY worktree left once the replay has cleaned up. */
function soleWorktree(repo) {
  return [fs.realpathSync(repo.dir)];
}

describe('a transform lane is replayed at land submit', () => {
  test('the declared command reproduces the split byte for byte — L0 stays ungated, with NO review', async () => {
    const repo = makeSplitLane();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markTransformLane(repo);
    const gitArgvs = [];
    const spyGit = (cwd, args, opts) => { gitArgvs.push(args.join(' ')); return runGitRaw(cwd, args, opts); };

    const result = finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, {
      readFinalReviewRow: () => null,
      git: spyGit,
    });
    assert.deepEqual(result, { ok: true, gated: false }, 'a passing replay needs no review at all');
    // The replay REALLY ran: it checked the merge-base out into a scratch worktree and re-ran the tool.
    assert.ok(
      gitArgvs.some((argv) => argv.startsWith('worktree add')),
      `expected the replay's own worktree add: ${JSON.stringify(gitArgvs)}`,
    );
    assert.deepEqual(worktreeEntries(repo), soleWorktree(repo), 'the scratch worktree is gone afterwards');

    const marker = JSON.parse(markerBytes(repo));
    assert.equal(marker.reviewLevel, 'L0', 'a verified transform lane stays at L0');
    assert.equal(marker.reviewPolicy, 'none');
    assert.equal(marker.replayVerifiedTip, tip, 'the verified tip is recorded');
    assert.equal(marker.raisedFrom, undefined, 'nothing was raised');
    assert.equal(marker.transformCmd, TRANSFORM_CMD, 'the command rides the marker unchanged');
    assert.equal(marker.ticketId, TICKET, 'every other key survives');

    // A re-submit of the SAME tip is already proved — no second replay.
    gitArgvs.length = 0;
    assert.deepEqual(
      finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null, git: spyGit }),
      { ok: true, gated: false },
    );
    assert.ok(
      !gitArgvs.some((argv) => argv.startsWith('worktree add')),
      `a tip already proved is not replayed: ${JSON.stringify(gitArgvs)}`,
    );
  });

  test('a hand edit to one split part is not reproducible — the lane is raised to L1 and refused', async () => {
    const repo = makeSplitLane();
    const edited = repo.emitted[0];
    assert.ok(edited, 'the split emitted at least one part');
    // The post-split hand edit: one part is no longer what the declared command produces.
    fs.writeFileSync(path.join(repo.dir, edited), `// hand edit after the split\n${fs.readFileSync(path.join(repo.dir, edited), 'utf8')}`);
    repo.git('add', '-A');
    repo.git('commit', '-q', '--amend', '--no-edit');
    const tip = repo.git('rev-parse', 'HEAD').trim();
    await markTransformLane(repo);

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => {
        assert.equal(error.code, 'review_level_raised', 'a mismatched replay raises the lane');
        assert.equal(error.raised_to, 'L1');
        assert.equal(error.raised_from, 'L0');
        assert.deepEqual(error.raised_by, [edited], 'the refusal names the path that broke the replay');
        assert.equal(error.next_step, 'call memda_checkpoint_review {kind:"final"}');
        assert.match(error.message, /raised to L1 from L0/);
        assert.ok(error.message.includes(edited), 'the message names the edited path');
        return true;
      },
    );

    // The raise is WRITTEN, with the replay's own verdict as its evidence.
    const marker = JSON.parse(markerBytes(repo));
    assert.equal(marker.reviewLevel, 'L1');
    assert.equal(marker.reviewPolicy, 'final');
    assert.equal(marker.raisedFrom, 'L0');
    assert.deepEqual(marker.raisedBy, [edited]);
    assert.equal(marker.replayResult.reason, 'mismatch');
    assert.equal(marker.raisedAt, marker.replayResult.at, 'the raise and its replay result are one event');
    assert.equal(marker.ticketId, TICKET, 'every other key survives the raise');
    assert.deepEqual(worktreeEntries(repo), soleWorktree(repo), 'the scratch worktree is gone afterwards');
  });

  test('a step that FAILS (or is killed at its deadline) is a mismatch — the lane is raised, never passed', async () => {
    const repo = makeSplitLane();
    const tip = repo.git('rev-parse', 'HEAD').trim();
    // The command PARSES (the tool is allowlisted, every path is relative) — the STEP is what fails,
    // and a failed step must be a mismatch, never a pass.
    await markTransformLane(repo, { transformCmd: FAILING_TRANSFORM_CMD });

    assert.throws(
      () => finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null }),
      (error) => {
        assert.equal(error.code, 'review_level_raised', 'a failed step raises the lane');
        assert.equal(error.raised_to, 'L1');
        assert.equal(error.raised_from, 'L0');
        // With no tree to compare, the evidence is the lane's own diff.
        const lanePaths = repo.git('diff', '--name-only', 'main', 'HEAD')
          .split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
        assert.deepEqual(
          [...error.raised_by].sort(), [...lanePaths].sort(),
          'a step failure names the diff it could not reproduce',
        );
        return true;
      },
    );
    const marker = JSON.parse(markerBytes(repo));
    assert.equal(marker.reviewLevel, 'L1');
    assert.equal(marker.reviewPolicy, 'final');
    assert.equal(marker.replayResult.reason, 'step_failed');
    assert.deepEqual(worktreeEntries(repo), soleWorktree(repo), 'the scratch worktree is gone after a failure');

    // A DEADLINE is the same verdict, and it is enforced by this repo's own `tools/bounded.js`: a 1 ms
    // budget cannot survive node's own startup, so the step is killed and classified as a deadline.
    const killed = replayTransform({
      git: runGitRaw, cwd: repo.dir, target: 'main', tip, transformCmd: TRANSFORM_CMD, deadlineMs: 1,
    });
    assert.equal(killed.match, false, 'a killed step is never a pass');
    assert.equal(killed.reason, 'deadline');
    assert.deepEqual(worktreeEntries(repo), soleWorktree(repo), 'the scratch worktree is gone after a deadline');
  });

  test("the replay's step seam: a non-zero exit, a 124 and a spawn fault are all mismatches, and cleanup always runs", async () => {
    // A lane repo that needs no tooling: every step is answered by the injected `spawn`, and the
    // remaining git calls (merge-base, worktree add/remove) run for real on a one-commit lane.
    const repo = makeLevelRepo({ 'docs/lane.html': '<p>lane</p>\n' });
    const tip = repo.git('rev-parse', 'HEAD').trim();
    const cases = [
      ['a step exits non-zero', () => ({ status: 1, stdout: '', stderr: 'boom' }), 'step_failed'],
      ['a step was killed at its deadline', () => ({ status: 124, stdout: '', stderr: '' }), 'deadline'],
      ['the step could not be spawned at all', () => ({ error: new Error('ENOENT'), status: null }), 'step_failed'],
    ];
    for (const [what, spawn, reason] of cases) {
      const result = replayTransform({ git: runGitRaw, cwd: repo.dir, target: 'main', tip, transformCmd: TRANSFORM_CMD, spawn });
      assert.equal(result.match, false, `${what} is never a pass`);
      assert.equal(result.reason, reason, what);
      assert.ok(result.paths.length > 0, `${what} still carries the lane's own paths as evidence`);
      assert.deepEqual(worktreeEntries(repo), soleWorktree(repo), `the scratch worktree is gone after: ${what}`);
    }
  });

  test('a marker that is not a still-L0 transform lane never reaches the replay — no `worktree add` at all', async () => {
    // (a) a plain L0 lane of another work type, (b) a transform lane that is ALREADY raised. Neither
    // may pay for a worktree: the path (and a raised lane's re-submit) stays byte-for-byte.
    const cases = [
      ['a non-transform L0 lane', { workType: 'design_doc' }, null],
      ['a transform lane already raised to L1', { workType: 'transform', reviewLevel: 'L1', reviewPolicy: 'final' }, 'L0'],
    ];
    for (const [what, overrides, raisedFrom] of cases) {
      const repo = makeLevelRepo({ 'docs/lane.html': '<p>lane</p>\n' });
      const tip = repo.git('rev-parse', 'HEAD').trim();
      await markLaneLevel(repo, overrides);
      if (raisedFrom) {
        // The raise keys come from the RAISE writer (`patchLaneMarker`), never from the create writer.
        await patchLaneMarker({
          worktreePath: repo.dir,
          patch: { raisedFrom, raisedAt: '2026-11-28T00:00:00.000Z', raisedBy: ['docs/lane.html'] },
        });
      }
      const before = markerBytes(repo);
      const gitArgvs = [];
      const spyGit = (cwd, args, opts) => { gitArgvs.push(args.join(' ')); return runGitRaw(cwd, args, opts); };
      let outcome = null;
      try {
        outcome = { result: finalReviewPrecheck({ cwd: repo.dir, tip, target: 'main' }, { readFinalReviewRow: () => null, git: spyGit }) };
      } catch (error) {
        outcome = { error };
      }

      assert.ok(
        !gitArgvs.some((argv) => argv.startsWith('worktree ')),
        `${what} must not create a worktree: ${JSON.stringify(gitArgvs)}`,
      );
      assert.equal(markerBytes(repo), before, `${what}: nothing to replay, nothing to rewrite`);
      if (raisedFrom) {
        // An already-raised lane is refused as one, with no replay and no rewrite.
        assert.equal(outcome.error && outcome.error.code, 'review_level_raised', what);
      } else {
        assert.deepEqual(outcome.result, { ok: true, gated: false }, `${what} is not gated`);
      }
    }
  });
});

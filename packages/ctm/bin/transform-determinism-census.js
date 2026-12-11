#!/usr/bin/env node
'use strict';

// The DETERMINISM CENSUS for the tools a `work_type:'transform'` lane may declare as its
// `transform_cmd`.
//
// WHY IT EXISTS. A transform lane is kept at L0 ("no review") only when a byte-for-byte replay
// of its declared command reproduces the head tree. That proof is only sound if the tool is
// DETERMINISTIC — run twice from the same base, the same bytes come out. This script measures that
// per tool, and only the tools that pass may enter `lib/lane-review/transform-tools.js#TRANSFORM_TOOLS`.
//
// WHAT IT DOES. On a fixed input in a SCRATCH WORKTREE of THIS repository at HEAD (never this
// checkout's own tree — see the H-7 rule), it runs the tool's documented transform
// TWICE from the same base, staging (`git add -A`) and `git write-tree`-ing after each run, and
// compares the two tree hashes. One JSON line per tool:
//
//   {"tool":"tools/split-file.js","cmd":"...","runs":2,"identical":true,"tree1":"<sha>","tree2":"<sha>"}
//
// A tool that differs prints `identical:false` plus the paths that differ between its two runs, and
// must NOT be listed in TRANSFORM_TOOLS ("a tool that does not is not allowed").
//
// The worktree is removed in a `finally`. Run it from the repository root:
//   node packages/ctm/bin/transform-determinism-census.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The platform seam for a directory link (`tools/platform-seam-lint.js` pattern 7): the POSIX
// symlink / win32 junction choice lives once in `packages/shared/platform/link-primitives.js`.
const { linkDir } = require('@memda/shared/platform/link-primitives.js');

// `<script>/../../` is the repository root this census measures (the tools repo, which owns `bin/`).
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// `<script>/..` is the packages/ctm package, whose node_modules the splitter resolves its
// parser from (`tools/split-file/analyze.js` requires `../../../node_modules/acorn`).
const CTM_ROOT = path.resolve(__dirname, '..');

// The large cjs file the splitter is pointed at. Kept small enough to plan/apply in a second, large
// enough to split into several parts (the planner packs ~950-line parts under the 1500-line cap).
const SPLIT_INPUT = 'lib/census-big.js';
const SPLIT_PLAN = '.briefs/census-big.plan.json';

/**
 * The deterministic cjs source the splitter splits. Pure: the same bytes every run, so a differing
 * tree can only come from the tool.
 * @returns {string}
 */
function splitInputSource() {
  let out = "'use strict';\n";
  for (let i = 0; i < 640; i += 1) {
    out += `function f${i}(a, b) {\n  const x = a + b + ${i};\n  const y = x * 2 + ${i};\n  return x + y;\n}\n\n`;
  }
  return `${out}module.exports = { f0: f0, f1: f1 };\n`;
}

// The candidate transforms, each a documented invocation of one tool. `setup` writes the tool's
// input (repo-relative); `steps` is the argv list run in the scratch worktree.
const CANDIDATES = [
  {
    tool: 'tools/split-file.js',
    setup: (dir) => {
      fs.mkdirSync(path.join(dir, path.dirname(SPLIT_INPUT)), { recursive: true });
      fs.writeFileSync(path.join(dir, SPLIT_INPUT), splitInputSource());
    },
    steps: [
      ['node', 'tools/split-file.js', 'plan', SPLIT_INPUT, '--out', SPLIT_PLAN],
      ['node', 'tools/split-file.js', 'apply', '--plan', SPLIT_PLAN],
    ],
  },
  {
    tool: 'tools/generate-doc-index.js',
    setup: () => {},
    // `--out` names a path absent at HEAD, so the run really WRITES (a no-op would make the
    // comparison vacuous: two copies of the base tree). The generated INDEX is the deterministic
    // artifact; it is untracked in the scratch worktree and never committed.
    steps: [['node', 'tools/generate-doc-index.js', '--docs-dir', 'packages/ctm/docs', '--out', 'packages/ctm/docs/INDEX-census.html']],
  },
  {
    tool: 'tools/docs-index.js',
    setup: () => {},
    steps: [['node', 'tools/docs-index.js']],
  },
  {
    // A "baseline writer" candidate: regenerates the env-flag manifest
    // (packages/ctm/lib/feature-manifest.js) from the tree. No network. The probe file makes
    // the run WRITE (a fresh CTM_* read the checked-in manifest does not yet declare).
    tool: 'tools/generate-feature-manifest.js',
    setup: (dir) => {
      const probe = path.join(dir, 'packages/ctm', 'lib', 'census-probe.js');
      fs.writeFileSync(probe, "'use strict';\nmodule.exports = process.env.CTM_CENSUS_PROBE_FLAG === '1';\n");
    },
    steps: [['node', 'tools/generate-feature-manifest.js', '--write', '--project', 'ctm']],
  },
];

/** `node` in a step resolves to THIS interpreter, so the census never depends on PATH. PURE. */
function programFor(argv) {
  return argv[0] === 'node' ? process.execPath : argv[0];
}

/** Run one argv in `cwd`; `{status, stdout, stderr}` with `status` null on a spawn fault. */
function run(argv, cwd) {
  const result = spawnSync(programFor(argv), argv.slice(1), { cwd, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', error: result.error };
}

/** `git <args>` in `cwd`, same shape as `run`. */
function git(args, cwd) {
  return run(['git', ...args], cwd);
}

/** Non-empty trimmed lines of a git `--name-only` output. PURE. */
function outputLines(stdout) {
  return String(stdout || '').split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * PURE: are two `git write-tree` results the SAME non-empty tree? The one comparison step, exported
 * so a unit test can pin it (the census itself needs git and a worktree).
 * @param {string} tree1
 * @param {string} tree2
 * @returns {boolean}
 */
function identicalTrees(tree1, tree2) {
  return typeof tree1 === 'string' && tree1.length > 0 && tree1 === tree2;
}

/** The paths that differ between two trees, via `git diff-tree` (capped at 20). */
function differingPaths(dir, tree1, tree2) {
  const res = git(['diff-tree', '-r', '--name-only', tree1, tree2], dir);
  return res.status === 0 ? outputLines(res.stdout).slice(0, 20) : [];
}

/** Stage everything in `dir` and return its tree hash ('' when git cannot answer). */
function writeTree(dir) {
  const add = git(['add', '-A'], dir);
  if (add.status !== 0) return '';
  const tree = git(['write-tree'], dir);
  return tree.status === 0 ? tree.stdout.trim() : '';
}

/**
 * Reset the scratch worktree to its BASE: `git reset --hard HEAD` restores tracked files AND the
 * index (so a previous candidate's staged writes cannot leak into the next), and `git clean -fd`
 * drops untracked files. `-x` is deliberately NOT passed: the `packages/ctm/node_modules`
 * symlink is gitignored and must survive.
 */
function resetTree(dir) {
  git(['reset', '-q', '--hard', 'HEAD'], dir);
  git(['clean', '-qfd'], dir);
}

/**
 * Run ONE candidate's transform on a fresh base and return its tree hash ('' on a step fault).
 * @returns {{tree:string, failure:string|null}}
 */
function measureOnce(dir, candidate) {
  resetTree(dir);
  candidate.setup(dir);
  for (const step of candidate.steps) {
    const result = run(step, dir);
    if (result.error || result.status !== 0) {
      return { tree: '', failure: `${step.join(' ')} exited ${result.status}${result.error ? ` (${result.error.message})` : ''}` };
    }
  }
  return { tree: writeTree(dir), failure: null };
}

/**
 * Measure one candidate: two runs from the same base, compared. PURE apart from the git it runs.
 * @returns {{tool:string, cmd:string, runs:number, identical:boolean, tree1:string, tree2:string,
 *   differingPaths:string[], failure:string|null}}
 */
function censusCandidate(dir, candidate) {
  const cmd = candidate.steps.map((step) => step.join(' ')).join(' && ');
  resetTree(dir);
  const base = writeTree(dir);
  const first = measureOnce(dir, candidate);
  const second = first.failure ? { tree: '', failure: first.failure } : measureOnce(dir, candidate);
  const identical = !first.failure && !second.failure && identicalTrees(first.tree, second.tree);
  return {
    tool: candidate.tool,
    cmd,
    runs: 2,
    identical,
    base,
    // `changed` guards against a vacuous pass: a tool that wrote nothing would give two base trees.
    changed: Boolean(first.tree) && first.tree !== base,
    tree1: first.tree,
    tree2: second.tree,
    differingPaths: identical || !first.tree || !second.tree ? [] : differingPaths(dir, first.tree, second.tree),
    failure: first.failure || second.failure,
  };
}

/**
 * The repository's main working-tree root — where `node_modules` physically lives. A LINKED worktree
 * (this checkout, and the scratch one we create) does not carry `node_modules`; the packages a bin
 * script resolves by name (`require('acorn')`) resolve from the main tree's copy.
 * @returns {string|null}
 */
function mainWorktreeRoot() {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], REPO_ROOT);
  if (common.status !== 0) return null;
  const commonDir = common.stdout.trim();
  return commonDir ? path.dirname(commonDir) : null;
}

/** Directory-link `target` at `linkPath` when it exists; silent (reported) when it does not. */
function linkModules(linkPath, target) {
  if (!target || !fs.existsSync(target)) return;
  try {
    linkDir(target, linkPath);
  } catch (error) {
    /* REPORT: an already-present node_modules (or a platform that refuses the link) is not fatal --
       a candidate that cannot resolve its parser reports its own step failure below. */
    process.stderr.write(`[census] node_modules link skipped (${linkPath}): ${error.message}\n`);
  }
}

/** A detached scratch worktree of this repo at HEAD, under os.tmpdir(). */
function makeScratchWorktree() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transform-census-'));
  const dir = path.join(parent, 'wt');
  const add = git(['worktree', 'add', '--detach', dir, 'HEAD'], REPO_ROOT);
  if (add.status !== 0) {
    throw new Error(`census: git worktree add failed: ${add.stderr.trim() || add.status}`);
  }
  // Restore the two node_modules a bin script resolves against (a linked worktree carries neither).
  // node_modules is gitignored, so these symlinks never enter a measured tree.
  const main = mainWorktreeRoot();
  linkModules(path.join(dir, 'node_modules'), main ? path.join(main, 'node_modules') : null);
  linkModules(path.join(dir, 'packages/ctm', 'node_modules'), path.join(CTM_ROOT, 'node_modules'));
  return { parent, dir };
}

function main() {
  const scratch = makeScratchWorktree();
  const lines = [];
  try {
    for (const candidate of CANDIDATES) {
      lines.push(censusCandidate(scratch.dir, candidate));
    }
  } finally {
    git(['worktree', 'remove', '--force', scratch.dir], REPO_ROOT);
    fs.rmSync(scratch.parent, { recursive: true, force: true });
  }
  for (const line of lines) process.stdout.write(`${JSON.stringify(line)}\n`);
  return 0;
}

module.exports = { identicalTrees, splitInputSource, CANDIDATES, censusCandidate };

if (require.main === module) process.exit(main());

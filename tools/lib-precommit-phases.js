'use strict';

// ── lib-precommit-phases: the repo-root G0 LINT phases the fast pre-commit owes ─────────────────
//
// The fast pre-commit (tools/fast-precommit.js#buildChecks, CHECK_PHASES) runs the CTM/Memda lint
// chains plus a handful of repo-root lints, and the post-merge gate (tools/test-gate.sh) ALSO
// registers repo-root G0 lint phases, each behind a predicate over the commit's changed files
// (`CHANGE_FILES`). A census of verifier reds (the precommit-miss census)
// found reds from phases the fast pre-commit never ran -- `oss-isolation-lint`,
// `model-facts-lint`, `privacy`, and generated artifacts not regenerated (the doc index, class (d)).
//
// This module is the ONE port of those G0 lint phases into the fast path, so the two gates cannot
// drift: `GATE_LINT_PHASES` is a frozen table with one row per phase, each carrying the phase's
// gate predicate (as a pattern SOURCE, so tests/precommit-phases.test.js can diff it against the
// literal `grep -qE` in tools/test-gate.sh) and its exact command. `obligedLintPhases` is what the
// pre-commit calls: the rows whose predicate matches the changed set AND whose script exists in
// this tree (a missing script is a SKIP, exactly like the gate's own `[ -f ... ]` guards).
//
// Only the commit-mode arm is ported (`MODE_COMMIT=1`): the fast pre-commit runs on a
// staged-snapshot tree, so the `MODE_FULL` arms (which widen a whole-tree lint onto every full
// gate) are not a pre-commit concern.
//
// Layout is DERIVED, never spelled: the project directories come from tools/lib-repo-layout.js
// (#projectDirs) and the bin directory name from packages/shared/repo-root.js (#binDirName), exactly like
// tools/test-gate.sh lines ~60-79 read its own table. Nothing here writes a project directory or
// 'bin' as a literal (tools/layout-literal-lint.js + tools/repo-root-join-lint.js keep it that way).
//
// ── Excluded on MEASURED cost (post-merge verifier only) ────────────────────────────────────────
// `export-layout` (~375 s), `parity-ev1-core-alone` (~263 s), `release-contracts` (~421 s) and
// `test-substrate` are deliberately NOT ported: their measured wall time is a second gate, not a
// pre-commit. Anything already in tools/fast-precommit.js#CHECK_PHASES (`ctm-lint`, `memda-lint`,
// `stabilization-lint`, `file-size-lint`, `platform-seam-lint`, `closure-policy-rebind`,
// `create-memda-template`, `migrate-column-classes`) is not ported either -- the hook runs it once.
//
// ── MEASURED wall time (this host, load ~50 on 20 cores; `TMPDIR=$PWD/tmp-phase/tmp`) ───────────
//   model-facts-lint           4.0 s   (tools/lint-model-facts.js)
//   shared-copy-parity-lint    7.9 s   (tools/lint-shared-copy-parity.js)
//   model-roles-lint           5.7 s   (tools/lint-model-roles.js)
//   split-check                SKIP    (bin/split-section.js absent in this tree -- the gate's own
//                                      `[ -f bin/split-section.js ]` guard skips it too)
//   parity-catalogue-lint      0.1 s   (parity/cli.js catalogue lint --gate)
//   oss-isolation-lint        71.3 s   (the export CLI routes --check --ratchet ... --rev HEAD;
//                                      measured in the tmp-phase/snap scratch worktree, which
//                                      carries node_modules; the gate measured 61-82 s)
//   doc-lint                   2.8 s   (doc-status-lint + generate-doc-index --check)
//   derived-fresh             12.4 s   (tools/landing-derived-paths.js --check)
//   privacy                   32.5 s   (whole HEAD tree, --checks paths,binaries; the wired row narrows with --changed-from <base>, ~1 s in the gate's form)
//   `oss-lint` (npm run lint:oss) is EXCLUDED: this tree carries no `lint:oss` script and no
//   `lint/lint-chain.json`, so the gate's own `[ -f "$SCRIPT_ROOT/lint/lint-chain.json" ]` guard
//   never registers it here (and it is just file-size + function-size over the tree, already run
//   by file-size-lint).
// Every included phase runs in PARALLEL with the CTM lint chain (~420 s), so the pre-commit wall
// time is bounded by that chain: the slowest row (oss-isolation-lint, ~71 s) fits well inside it.

const fs = require('node:fs');
const path = require('node:path');
const { projectDirs } = require('./lib-repo-layout.js');
const { binDirName } = require('../packages/shared/repo-root.js');
const { derivedPaths } = require('./landing-derived-paths.js');

// ── layout ──────────────────────────────────────────────────────────────────────────────────────

// The layout values the gate's own table spells (tools/test-gate.sh:70-79), derived the same way:
// the project directories from tools/lib-repo-layout.js#projectDirs, the bin directory NAME from
// packages/shared/repo-root.js#binDirName (this file's own location, so a fixture root with no tools/ still
// gets this tree's name). `workspace` is `dirname(<ctm dir>)` -- '.' here, 'packages' in the OSS
// export -- and is what `split-section check-all --root` scans.
//
// A directory token carries its TRAILING slash (the spelling the gate's path map reads) and is
// `null` when this tree does not carry the project, so a pattern built from a missing token simply
// drops that alternative rather than matching everything.
function layoutFor(root) {
  const resolved = path.resolve(root);
  const dirs = projectDirs(resolved);
  const slash = (dir) => (dir ? `${dir}/` : null);
  const ctm = dirs.ctm || null;
  return Object.freeze({
    root: resolved,
    ctm: slash(ctm),
    agent: slash(dirs['memda']),
    shared: slash(dirs['shared-storage']),
    installer: slash(dirs['create-memda']),
    // The bin directory's NAME in this tree ('bin' vs the export's 'tools'). Taken from THIS file's
    // own tree -- a fixture root with no tools/ still classifies by the tree the code lives in.
    bin: binDirName(__dirname),
    workspace: ctm ? path.dirname(ctm) : '.',
  });
}

// ── path classes (ported from tools/lib-test-gate-classes.sh#classify_one_path) ──────────────────

const _derivedCache = new Map();
// The union of `.ctm.json#landing.refresh[].paths` and `landing.regenerate[].paths`, via the SAME
// helper the gate sources (`tools/landing-derived-paths.js`, DERIVED_PATHS at test-gate.sh:2611). A
// generated file is classified `derived` FIRST, so it never obliges a docs phase.
function derivedPathsFor(root) {
  const key = path.resolve(root);
  if (_derivedCache.has(key)) return _derivedCache.get(key);
  let set;
  try {
    set = new Set(derivedPaths(key));
  } catch {
    // expected: an absent/unreadable `.ctm.json` names no derived paths -- the gate's own
    // `DERIVED_PATHS="$(... || true)"` leaves the set empty in exactly this case.
    set = new Set();
  }
  _derivedCache.set(key, set);
  return set;
}

// The `docs` class (tools/lib-test-gate-classes.sh:56): `*/docs/*|docs/*|*.md|MEMORY.md`. A path in
// the derived set is `derived` and is never `docs`.
function isDocsClass(file, derived) {
  if (derived.has(file)) return false;
  return /(^|\/)docs\/./.test(file) || /\.md$/.test(file);
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

const asArray = (files) => (Array.isArray(files) ? files : []);

// The buildChecks runner spawns argv[0] with argv.slice(1) and no shell. A phase that is the gate's
// `&&` chain of two commands (doc-lint) declares `steps` instead of `argv`: each step becomes its own
// check under the phase's name, so either failing fails the phase -- the same verdict, no shell.

// ── predicate sources (ported verbatim from tools/test-gate.sh) ───────────────────────────────────
//
// Each is the RIGHT-HAND side of the gate's own `grep -qE "..."` for that phase, with the gate's
// layout variables (`${GATE_CTM_DIR}`, `${GATE_AGENT_DIR}`, `${GATE_SHARED_DIR}`,
// `${GATE_INSTALLER_DIR}`, `${BIN_DIR_NAME}`) substituted for this tree's layout. The pattern is a
// SOURCE (not a RegExp), so tests/precommit-phases.test.js can compare it literally against the
// gate's text after the same substitution -- a gate predicate that changes fails that test.
const PREDICATES = Object.freeze({
  // tools/test-gate.sh:3718
  modelFacts: (l) => `^${l.agent}|^${l.ctm}(lib/|server\\.js$|workers/)|^${l.bin}/lint-model-facts\\.js$|^tests/lint-model-facts\\.test\\.js$`,
  // tools/test-gate.sh:3730
  sharedCopyParity: (l) => `^(${l.agent})?${l.shared}sqlite-write-(lock|retry)\\.js$|^${l.ctm}tests/helpers/temp-db\\.js$|^${l.bin}/lint-shared-copy-parity\\.js$|^tests/lint-shared-copy-parity\\.test\\.js$`,
  // tools/test-gate.sh:3737
  modelRoles: (l) => `^${l.agent}|^${l.ctm}(lib/|public/|server\\.js$|workers/)|^${l.bin}/lint-model-roles\\.js$|^tests/lint-model-facts\\.test\\.js$`,
  // tools/test-gate.sh:3745
  split: (l) => `^(${l.ctm}|${l.agent}|${l.shared}|${l.installer})|^${l.bin}/split-section\\.js$|^${l.bin}/lib/a4-`,
  // tools/test-gate.sh:3769
  parityCatalogue: () => '^parity/|^migrate/',
});

// ── the table ───────────────────────────────────────────────────────────────────────────────────
//
// One row per G0 lint phase: `predicate(layout)` is the ported `grep -qE` pattern SOURCE (or null
// for a phase the gate selects by `phase_selected`/unconditionally), `matches(files, layout)` is
// the decision the fast path makes, `requires(root, layout)` names the scripts that must exist (a
// missing one is a SKIP, like the gate's `[ -f ... ]` guards), and `argv(root, layout, node)` is
// the exact command. Pattern sources are pinned by tests/precommit-phases.test.js against
// tools/test-gate.sh, so a gate predicate that changes fails that test until this table follows.
const GATE_LINT_PHASES = Object.freeze([
  {
    name: 'model-facts-lint',
    why: 'tools/lint-model-facts.js is a repo-root lint gated on packages/agent/ or ctm lib|server|workers (test-gate.sh:3718).',
    predicate: PREDICATES.modelFacts,
    matches: (files, layout) => matchesAny(PREDICATES.modelFacts(layout), files),
    requires: (root, l) => [path.join(root, l.bin, 'lint-model-facts.js')],
    cwd: (root) => root,
    argv: (root, l, node) => [node, path.join(root, l.bin, 'lint-model-facts.js')],
  },
  {
    name: 'shared-copy-parity-lint',
    why: 'tools/lint-shared-copy-parity.js keeps the shared sqlite-write-{lock,retry}.js copies byte-identical (test-gate.sh:3730).',
    predicate: PREDICATES.sharedCopyParity,
    matches: (files, layout) => matchesAny(PREDICATES.sharedCopyParity(layout), files),
    requires: (root, l) => [path.join(root, l.bin, 'lint-shared-copy-parity.js')],
    cwd: (root) => root,
    argv: (root, l, node) => [node, path.join(root, l.bin, 'lint-shared-copy-parity.js')],
  },
  {
    name: 'model-roles-lint',
    why: 'tools/lint-model-roles.js keeps model choice in packages/agent/llm/model-roles.js, on packages/agent/ or ctm lib|public|server|workers (test-gate.sh:3737).',
    predicate: PREDICATES.modelRoles,
    matches: (files, layout) => matchesAny(PREDICATES.modelRoles(layout), files),
    requires: (root, l) => [path.join(root, l.bin, 'lint-model-roles.js')],
    cwd: (root) => root,
    argv: (root, l, node) => [node, path.join(root, l.bin, 'lint-model-roles.js')],
  },
  {
    name: 'split-check',
    why: 'A4 split files: an edited entry/section whose generated link code was not rebuilt diverges (test-gate.sh:3745).',
    predicate: PREDICATES.split,
    matches: (files, layout) => matchesAny(PREDICATES.split(layout), files),
    // The gate guards the phase on the SCRIPT, not the change class; a tree without the codemod is a
    // clean no-op.
    requires: (root, l) => [path.join(root, l.bin, 'split-section.js')],
    cwd: (root) => root,
    argv: (root, l, node) => [node, path.join(root, l.bin, 'split-section.js'), 'check-all', '--root', l.workspace],
  },
  {
    name: 'parity-catalogue-lint',
    why: 'The designed-change catalogue lint, gated on parity/ or migrate/ (test-gate.sh:3769).',
    predicate: PREDICATES.parityCatalogue,
    matches: (files, layout) => matchesAny(PREDICATES.parityCatalogue(layout), files),
    requires: (root) => [path.join(root, 'parity', 'cli.js')],
    cwd: (root) => root,
    argv: (root, _l, node) => [node, path.join(root, 'parity', 'cli.js'), 'catalogue', 'lint', '--gate'],
  },
  {
    name: 'oss-isolation-lint',
    why: 'The export isolation ratchet; the gate registers it UNCONDITIONALLY (no change class), guarded only on the tooling (test-gate.sh:3789-3799).',
    // No change-class predicate: the gate runs it whenever the tooling exists. A missing baseline is
    // rebuilt into a FAILING command below, never a silent skip.
    predicate: null,
    matches: () => true,
    requires: (root, l) => [path.join(root, l.bin, 'export.js')],
    cwd: (root) => root,
    argv: (root, l, node) => {
      const baseline = path.join(root, 'lint', 'oss-isolation-baseline.json');
      if (!fs.existsSync(baseline)) {
        // An absent ledger is a FAIL, never a skip. The gate prints this reason and exits 1; a
        // node -e reproduces that verdict through the same argv shape.
        const message = `[pre-commit] oss-isolation: FAIL -- ${baseline} is missing (an absent ledger is a failure, never a skip)`;
        return [node, '-e', `console.error(${JSON.stringify(message)}); process.exit(1)`];
      }
      // A staged-snapshot run reads exactly the tree `git commit` would write (test-gate.sh:3793).
      return [node, path.join(root, l.bin, 'export.js'), 'routes', '--check', '--ratchet', baseline, '--repo', root, '--staged'];
    },
  },
  {
    name: 'doc-lint',
    why: 'Generated-artifact class (d): doc status + the doc INDEX both must be current (test-gate.sh:3639). Selected by the `docs` change class.',
    // `phase_selected doc-lint`: no grep predicate in commit mode -- the class routing selects it
    // whenever a changed path classifies as `docs` (tools/lib-test-gate-classes.sh:208).
    predicate: null,
    matches: (files, layout) => {
      const derived = derivedPathsFor(layout.root);
      return asArray(files).some((file) => isDocsClass(file, derived));
    },
    requires: (root, l) => [path.join(root, l.bin, 'doc-status-lint.js'), path.join(root, l.bin, 'generate-doc-index.js')],
    cwd: (root) => root,
    // Two commands, one phase (the gate's `&&` chain): two checks under the one name.
    steps: (root, l, node) => [
      [node, path.join(root, l.bin, 'doc-status-lint.js'), '--repo-root', root],
      [node, path.join(root, l.bin, 'generate-doc-index.js'), '--docs-dir', path.join(root, l.ctm, 'docs'), '--check'],
    ],
  },
  {
    name: 'derived-fresh',
    why: 'Generated-artifact class (d): every `.ctm.json#landing.refresh` entry must output current bytes (test-gate.sh:3676). Unconditional for any non-empty staged delta.',
    // `phase_selected derived-fresh`: appended for --commit --staged-snapshot whenever the delta is
    // non-empty (test-gate.sh:3193); no grep predicate.
    predicate: null,
    matches: (files) => asArray(files).length > 0,
    requires: (root, l) => [path.join(root, l.bin, 'landing-derived-paths.js')],
    cwd: (root) => root,
    argv: (root, l, node) => [node, path.join(root, l.bin, 'landing-derived-paths.js'), '--root', root, '--check'],
  },
  {
    name: 'privacy',
    why: 'The hook already scans the staged index for names,terms,pii,secrets,gitleaks,hashed-terms,corpus-fp; this row adds only the gate checks the hook does not run -- `paths` and `binaries` (test-gate.sh:3891).',
    // `phase_selected privacy`: appended for --commit whenever the delta is non-empty
    // (test-gate.sh:3202); no grep predicate.
    predicate: null,
    matches: (files) => asArray(files).length > 0,
    requires: (root, l) => [path.join(root, l.bin, 'privacy', 'cli.js')],
    cwd: (root) => root,
    // --dest defaults to `oss` in the engine, but it is named explicitly to mirror the gate. The
    // scan reads the snapshot tree (--rev HEAD) narrowed to this commit's delta with
    // `--changed-from <base>` -- the gate's own staged-snapshot form (test-gate.sh PRIVACY_SCAN_SOURCE)
    // -- so existing whole-tree debt the gate tolerates never blocks an unrelated commit. The hook's
    // own --staged run already covered the leak checks, so only paths,binaries are asked here.
    //
    // The POLICY (tools mode vs destination mode) is the tree's property, decided by the SAME rule the
    // hook (tools/pre-commit-hook.sh:200-275) and the gate (tools/test-gate.sh:4761) both apply: a tree
    // that carries the export routing registry scans under the tools policy; a tree without it is a
    // DESTINATION -- the OSS export routes routing.json personal, so it never exports -- where a scan
    // with no policy is a PolicyError. There the scan runs with `--generic-only` (the engine's GENERIC
    // policy; the verdict reads `generic-only`, never `clean`) and with `--source dest`: a
    // destination's paths ARE destination paths, so there is no routing to apply. `--generic-only` is
    // itself REFUSED (exit 2) when routing.json IS present, so this branch can never weaken a tools
    // tree, which keeps byte-for-byte the argv it always had.
    argv: (root, l, node, ctx = {}) => {
      const toolsPolicy = fs.existsSync(path.join(root, l.bin, 'export', 'routing.json'));
      return [
        node, path.join(root, l.bin, 'privacy', 'cli.js'), 'scan',
        '--repo', root, '--source', toolsPolicy ? 'tools' : 'dest', '--dest', 'oss', '--rev', 'HEAD',
        ...(ctx.base ? ['--changed-from', ctx.base] : []), '--checks', 'paths,binaries',
        ...(toolsPolicy ? [] : ['--generic-only']),
      ];
    },
  },
]);

// ── hosting each phase through tools/lint-parallel.js ─────────────────────────────────────────────
//
// WHY (design rule: a red already on the commit's base is the landing queue's job, never a reason to
// block this commit): a whole-tree phase -- model-facts-lint scans all of packages/agent/ and ctm
// lib|server|workers -- can be red on the commit's BASE and still fail this commit. tools/lint-parallel.js
// `--base <rev>` already answers exactly that for the chains (each failing entry is
// compared line for line with the same entry run on `<rev>`; an entry whose every violation line is
// also red on base prints PRE-EXISTING and does not fail the run, and a crash/timeout/signal keeps
// its FAIL). Rather than grow a second violation-line comparator here, every obliged phase is run
// through that SAME runner with ONE generated config entry, so the differential has one
// implementation.
//
// The config is written into the caller's temp dir (`configDir`, an os.tmpdir() scratch directory
// tools/fast-precommit.js owns and removes) and its entry's argv is read off the phase table and spelled
// RELATIVE to the check's cwd. The spelling is what makes the base run a real base run: lint-parallel
// re-runs the SAME argv with the cwd moved to a detached worktree of `--base`
// (tools/lint-parallel.js#applyDifferential), so a relative token resolves to the BASE tree's own copy
// of the script and of every file argument. An absolute path into the snapshot would make the base
// run re-read the snapshot, and every head FAIL would then look PRE-EXISTING -- a silent fail-open.
//
// TWO READERS, so no phase is left un-comparable: every generated config carries
// `"violationFormat": "path-line"`, which makes the differential read BOTH sides with
// `failureIdentity.pathLineViolationLines` -- the indented `  - <violation>` row (the convention
// tools/lint-shared-copy-parity.js and tools/doc-status-lint.js print) AND the column-0
// `<path>:<line>: <message>` row most phase lints print (tools/lint-model-facts.js,
// tools/lint-model-roles.js, tools/landing-derived-paths.js, the export CLI, tools/generate-doc-index.js).
// A base red is therefore cleared whichever convention the phase uses; a red the commit introduces is
// still a FAIL, and a lint that prints neither shape still keeps its FAIL -- the fail-closed side,
// never a clearance.

// One token, respelled relative to `cwd`; a non-path token, and an absolute path OUTSIDE the tree
// (e.g. the node binary), are returned unchanged. The tree root itself becomes '.' -- never the ''
// `path.relative` answers with, which node would read as "no such file".
function relativeToCwd(token, cwd) {
  if (typeof token !== 'string' || !path.isAbsolute(token)) return token;
  const rel = path.relative(path.resolve(cwd), token);
  if (rel === '') return '.';
  return rel.startsWith('..') || path.isAbsolute(rel) ? token : rel;
}

// A command that names no file in the tree (`node -e <script>`, the missing-ledger refusal)
// reads nothing the differential could move: run on any tree it prints the same bytes, so the base
// side would always red too and a structural refusal would silently stop blocking. Such a check is
// never hosted; it runs exactly as the table spells it.
function readsNoTree(argv) {
  return Array.isArray(argv) && argv.length >= 2 && argv[1] === '-e';
}

// The lint-parallel invocation for ONE phase step: its own generated single-entry chain config, and
// the differential base. The check keeps the phase's own `name` (and its cwd, so lint-parallel's base
// side runs in the matching directory).
function hostedPhaseCheck({ name, cwd, argv, root, layout, node, base, configDir, index }) {
  const config = path.join(configDir, `${String(index).padStart(2, '0')}-${name}.json`);
  fs.writeFileSync(config, `${JSON.stringify({ scripts: [argv.map((token) => relativeToCwd(token, cwd))], violationFormat: 'path-line' }, null, 2)}\n`);
  return {
    name,
    cwd,
    argv: [node, path.join(root, layout.bin, 'lint-parallel.js'), '--config', config, '--base', String(base)],
  };
}

// ── the decision ────────────────────────────────────────────────────────────────────────────────

function matchesAny(patternSource, files) {
  const re = new RegExp(patternSource);
  return asArray(files).some((file) => re.test(file));
}

function scriptsExist(row, root, layout) {
  return row.requires(root, layout).every((script) => fs.existsSync(script));
}

/**
 * The rows whose gate predicate matches `changedFiles` AND whose script(s) exist in this tree.
 * `changedFiles === null` means the caller could not read the delta: every row is obliged, never none.
 */
function obligedLintPhases(changedFiles = [], { root } = {}) {
  if (!root) throw new Error('obligedLintPhases needs a { root }');
  const layout = layoutFor(root);
  const obliged = (row) => changedFiles === null || row.matches(asArray(changedFiles), layout);
  return GATE_LINT_PHASES.filter((row) => obliged(row) && scriptsExist(row, layout.root, layout));
}

/**
 * The `{ name, cwd, argv }` rows tools/fast-precommit.js#buildChecks pushes onto `checks`.
 *
 * With a `base` AND a `configDir`, each obliged step is hosted through tools/lint-parallel.js (see
 * above), so a phase that is red on the base as well does not block this commit. Without one, the
 * phase's command is returned as the table spells it -- today's behaviour, and the shape a caller
 * with no differential base still gets.
 */
function buildLintPhaseChecks({ root, changedFiles = [], node = process.execPath, base = null, configDir = null } = {}) {
  if (!root) throw new Error('buildLintPhaseChecks needs a { root }');
  const layout = layoutFor(root);
  const host = Boolean(configDir && base);
  if (host) fs.mkdirSync(configDir, { recursive: true });
  const checks = [];
  for (const row of obligedLintPhases(changedFiles, { root })) {
    const cwd = row.cwd(layout.root, layout);
    const argvs = row.steps ? row.steps(layout.root, layout, node, { base }) : [row.argv(layout.root, layout, node, { base })];
    for (const argv of argvs) {
      checks.push(host && !readsNoTree(argv)
        ? hostedPhaseCheck({ name: row.name, cwd, argv, root: layout.root, layout, node, base, configDir, index: checks.length })
        : { name: row.name, cwd, argv });
    }
  }
  return checks;
}

module.exports = {
  GATE_LINT_PHASES,
  layoutFor,
  obligedLintPhases,
  buildLintPhaseChecks,
  relativeToCwd,
};

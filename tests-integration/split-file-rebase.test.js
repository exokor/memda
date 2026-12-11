'use strict';
// The subset case below copies PUBLIC inputs, built from an array at run time, so `cpSync` plus a
// path variable is not statically modelled; they are declared here instead (test-input truth, no new
// graph mechanism). Every one of them routes to the exported `oss` destination, so this header also
// resolves in the exported tree -- unlike a private path, which would be unmatched and throw.
// @test-inputs: ../tools/split-file.js ../tools/split-file/ ../tools/test-impact-graph.js ../tools/lib/lint-mask.js ../packages/ctm/lib/baseline-relocation.js ../packages/ctm/bin/raf-site-lint.js ../packages/ctm/bin/lib/raf-census.js ../tools/layout-literal-lint.js ../lint/layout-literal-baseline.json ../tools/lib-repo-layout.js ../tools/ddl-outside-runner-lint.js ../tools/dependency-lint.js ../tools/repo-root-join-lint.js ../packages/shared/conversation-storage-v2-contract.js ../packages/shared/conversation-admission.js ../packages/shared/transcript-record-type.js ../packages/shared/conversation-provenance.js ../packages/ctm/public/js/pasted-content.js ../packages/shared/repo-root.js ../packages/ctm/bin/baseline-owner-lint.js ../packages/ctm/lib/split-logical-source.js ../package.json ../tools/node-bin.sh ../packages/ctm/lib/classic-script-asset.js ../tools/logical-source/

// The file-size-cap and mechanical splitter `rebase`: normalizing both sides of a split so an
// owner's branch replays cleanly.
//
// The synthetic base'/tip' pair rebases onto main with zero conflicts (and names the file when main
//      and the branch edited the same line); the branch ref is untouched.
// The temporary worktree is removed even when `apply` throws.
//
// The fixture is a temp git repo under the platform temp dir (nothing under this repo is written); each
// test builds its own, because two of them add commits on main. The split itself is produced by the real
// `plan` + `apply` CLI, so the fixture's main is exactly what a landing would put there.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { binScript, binDirName } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
// The layout's own names for the two projects these fixtures model, plus this tree's entry-script
// directory -- all read from the layout table (tools/lib-repo-layout.js), never spelled here.
const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const requireCtm = createRequire(path.join(REPO_ROOT, CTM_DIR, 'package.json'));
const AGENT_DIR = projectDirs(REPO_ROOT)['memda'];
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
// The bin directory's export/sync tooling, and one test-env helper, stay out of the materialized public
// subset. The path is derived from the layout's bin-dir name, never typed.
const PRIVATE_SOURCE_RE = new RegExp(`^${REPO_BIN_DIR}/export/|^${REPO_BIN_DIR}/git-test-env\\.js$`);
const { spawnSync } = require('node:child_process');
// A pre-commit hook runs this file with git's GIT_DIR/GIT_INDEX_FILE exported. Every fixture git call (the
// spawns below and the ones the in-process splitter makes) inherits process.env, so those keys would point
// the fixture's `git init`/`config`/`commit` at the committing repository. Drop them once, for the file.
const { GIT_CONTEXT_ENV_KEYS } = require('../tools/git-test-env.js');
for (const key of GIT_CONTEXT_ENV_KEYS) delete process.env[key];
const crypto = require('node:crypto');

const { runRebase, planWithTemplate } = require('../tools/split-file/rebase.js');
const { analyze } = require('../tools/split-file/analyze.js');

const ROOT = path.resolve(__dirname, '..');
const DISPATCHER = binScript('split-file.js', __dirname, { root: ROOT });
const PLAN_REL = 'lint/split-plans/lib-mod.json';

// An A4 split entry (the oss export's tools/split-section.js writes it; this tree carries none today)
// binds its sections through a linker module named on the line after its `// @a4-link-begin` header:
//   const srv = require('../packages/shared/module-link').create(__filename);
// and the linker loads the entry's own section-parts directory (same basename as the entry, no
// extension -- e.g. tools/test-impact-graph/part-01.js) beside it. The linker module sits OUTSIDE the
// bin dir, so a fixture that `cpSync`s only the entry (as the fixtures below do, one file at a time,
// not through the closure-walking helpers in tests/helpers/bin-closure.js) loads fine here -- the entry
// is not split in this tree -- but dies in the exported tree with "Cannot find module
// '../packages/shared/module-link'" (or, with the linker but not the parts, a missing part file) the
// moment the copied entry is required there. Both copies below are no-ops when the copied file carries
// no A4 header and no section-parts directory, which is this tree's own state today -- the parity entry
// the export's own destination-edits parity record for this file records
// that the destination already carries an equivalent hand fix (flow-back owed to tools).
const A4_LINK_RE = /^\/\/ @a4-link-begin\b[^\n]*\n\s*const\s+[\w$]+\s*=\s*require\((['"])(\.\.?\/[^'"]+)\1\)\.create\(__filename\)/m;
// sourceEntryAbs is the REAL, un-copied entry on disk (e.g. the file `binScript(...)` names), never the
// fixture's copy of it -- the linker and the section-parts directory the entry needs both live beside
// the real entry, not beside whatever tmp path the fixture copied it to.
//
// The header is read as PHYSICAL text, always (a no-encoding Buffer read). A test child runs under
// tools/lib/a4-test-fs.js (preloaded through NODE_OPTIONS by tools/lib-test-env.js), whose patched
// fs.readFileSync hands a `tests*/` caller a split entry's PRE-SPLIT virtual text: that text carries no
// `// @a4-link-begin` header, so a utf8 read would make A4_LINK_RE miss and this helper copy neither
// the linker nor the section-parts directory. The fixture's copied entry (copied physically by
// fs.cpSync, which the layer does not touch) then dies on its own
// `require('../packages/shared/module-link')` with MODULE_NOT_FOUND instead of exercising the prover's
// laziness. A no-encoding Buffer read is the A4 layer's own documented escape hatch
// (tools/lib/a4-test-fs.js header; tests/helpers/bin-closure.js copies for exactly the same reason).
function copyA4SplitSupport(sourceEntryAbs, destBinDir) {
  const text = fs.readFileSync(sourceEntryAbs).toString('utf8');
  const match = A4_LINK_RE.exec(text);
  if (match) {
    const rel = match[2];
    const source = [rel, `${rel}.js`]
      .map((candidate) => path.join(path.dirname(sourceEntryAbs), candidate))
      .find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
    if (!source) throw new Error(`missing A4 linker for a test-impact-graph.js fixture: ${rel}`);
    const target = path.join(destBinDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  const partsDir = sourceEntryAbs.replace(/\.js$/, '');
  if (fs.existsSync(partsDir) && fs.statSync(partsDir).isDirectory()) {
    fs.cpSync(partsDir, path.join(destBinDir, path.basename(partsDir)), { recursive: true });
  }
}

test('classic v3 rebase refuses before Git or synthetic plan rewriting', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-rebase-refusal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const planPath = path.join(root, 'plan.json');
  const original = JSON.stringify({ version: 3, kind: 'browser-classic', entry: 'public/js/classic.js',
    sourceSha256: 'a'.repeat(64) }) + '\n';
  fs.writeFileSync(planPath, original);
  const lines = [];
  t.mock.method(process.stderr, 'write', value => { lines.push(String(value)); return true; });
  // No Git repository exists. Refusal must precede merge-base and worktree creation,
  // even when the old operation's source-SHA override was explicitly requested.
  const outcome = runRebase(['--plan', planPath, '--branch', 'missing', '--allow-sha-mismatch'], { cwd: root });
  assert.equal(outcome.code, 3);
  assert.match(lines.join(''), /BC-REBASE:.*genuine source revisions/);
  assert.equal(fs.readFileSync(planPath, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(root), ['plan.json']);
});

test('classic v3 native CLI exports its canonical helpers before planning and applying', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-cli-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = 'public/js/classic.js';
  const planPath = 'lint/split-plans/public-js-classic.json';
  const source = 'var first = later();\nlet lexical = 9;\nfunction later() { return 7; }\n';
  write(root, entry, source);
  spawn([process.execPath, DISPATCHER, 'plan', entry, '--kind', 'browser-classic',
    '--target', '4', '--cap', '20', '--out', planPath], root);
  const planBytes = fs.readFileSync(path.join(root, planPath));
  assert.equal(JSON.parse(planBytes).sourceSha256, crypto.createHash('sha256').update(source).digest('hex'));
  spawn([process.execPath, DISPATCHER, 'apply', '--plan', planPath], root);
  assert.deepEqual(fs.readFileSync(path.join(root, planPath)), planBytes);
  assert.equal(require('../tools/logical-source').readLogicalSource(entry, { root }), source);
  const descriptor = requireCtm('./lib/classic-script-asset').parseClassicEntry(
    fs.readFileSync(path.join(root, entry)), { requestPath: '/js/classic.js' });
  assert.equal(descriptor.kind, 'browser-classic');
  for (const member of descriptor.members) assert.equal(fs.statSync(path.join(root, member.file)).mode & 0o111, 0);
});

test('native Git metadata reader validates a canonical origin manifest larger than the default pipe buffer', t => {
  const { analyzeClassic, planClassic } = require('../tools/split-file/analyze-browser-classic');
  const { emitClassicBatch } = require('../tools/split-file/emit-browser-classic');
  const { planText } = require('../tools/split-file/classic-operations');
  const { classicPlanPath, classicManifestPath } = require('../tools/logical-classic-source');
  const { createMetadataReader, readMetadataCatalog } = require('../tools/split-file/relocate-test-family');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-large-metadata-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'metadata@example.invalid']);
  git(repo, ['config', 'user.name', 'metadata fixture']);
  const entry = 'public/js/large.js';
  const source = Array.from({ length: 1000 }, (_, index) => `function originalSymbol${index}() { return ${index}; }\n`).join('');
  write(repo, entry, source);
  commit(repo, 'authentic original classic program');
  const model = analyzeClassic(source, { entry });
  const plan = planClassic(model, { entry, target: 500, cap: 1200 });
  const planBytes = planText(plan);
  const family = { source, model, plan, planBytes, planSha256: crypto.createHash('sha256').update(planBytes).digest('hex') };
  const emitted = emitClassicBatch({ families: [family] });
  for (const [file, bytes] of emitted.files) write(repo, file, bytes);
  write(repo, classicPlanPath(entry), planBytes);
  git(repo, ['add', '-A']);
  const manifestPath = classicManifestPath(entry), expected = fs.readFileSync(path.join(repo, manifestPath));
  assert.ok(expected.length > 1024 * 1024, 'real canonical origin metadata reaches the native default-buffer regression');
  const reader = createMetadataReader({ cwd: repo });
  const tuple = reader.tuple(':', manifestPath);
  assert.equal(tuple.mode, '100644');
  assert.deepEqual(reader.raw(tuple), expected, 'the complete authoritative blob is read and OID-checked');
  assert.equal(reader.textAt(':', manifestPath), expected.toString('utf8'));
  const catalog = readMetadataCatalog(reader, ':');
  assert.deepEqual(catalog.errors, []);
  assert.equal(catalog.owners.length, 1);
  assert.equal(catalog.owners[0].value.entry, entry);
  assert.equal(catalog.owners[0].value.functionOrigins.length, 1000, 'no truncation or dropped origin assertion');
});

function sourceLines(extra) {
  const lines = ["'use strict';", "const helper = require('./helper.js');", ''];
  for (let index = 1; index <= 6; index += 1) {
    lines.push(`function fnAlpha${index}(x) {`, `  return x + ${index};`, '}', '');
  }
  if (extra) lines.push(extra, '');
  lines.push('function fnOmega(x) {', '  return fnAlpha1(fnAlpha2(x));', '}', '');
  lines.push('module.exports = { fnAlpha1, fnAlpha2, fnAlpha3, fnAlpha4, fnAlpha5, fnAlpha6, fnOmega };', '');
  return lines.join('\n');
}

const MOD_SOURCE = sourceLines();
const NEW_FUNCTION = 'function fnAlphaNew(x) {\n  return x * 7;\n}';

function write(repo, rel, text) {
  const target = path.join(repo, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function spawn(args, cwd) {
  const result = spawnSync(args[0], args.slice(1), { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function git(repo, args) {
  return spawn(['git', ...args], repo);
}

function commit(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
}

// The fixture: main carries the split of lib/mod.js (plan + apply, one commit); `b` edits a function body
// from the same merge base the plan was made on.
function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-rebase-test-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'rebase@example.invalid']);
  git(repo, ['config', 'user.name', 'rebase fixture']);
  write(repo, 'lib/mod.js', MOD_SOURCE);
  write(repo, 'lib/helper.js', "'use strict';\nmodule.exports.double = (n) => n * 2;\n");
  commit(repo, 'init');

  git(repo, ['checkout', '-q', '-b', 'b']);
  write(repo, 'lib/mod.js', MOD_SOURCE.replace('return x + 3;', 'return x + 333;'));
  commit(repo, 'b: edit the fnAlpha3 body');

  git(repo, ['checkout', '-q', 'main']);
  spawn([process.execPath, DISPATCHER, 'plan', 'lib/mod.js', '--target', '10', '--out', PLAN_REL], repo);
  spawn([process.execPath, DISPATCHER, 'apply', '--plan', PLAN_REL], repo);
  commit(repo, 'split-file: split lib/mod.js');

  // The part that holds fnAlpha3 — read off the plan instead of hardcoding a cut the planner is free to move.
  const planned = JSON.parse(fs.readFileSync(path.join(repo, PLAN_REL), 'utf8'));
  const part = planned.parts.find((candidate) => candidate.names.includes('fnAlpha3'));
  assert.ok(part, 'the plan must place fnAlpha3 in a part');
  return { root, repo, partRel: `lib/mod/parts/${part.id}.js` };
}

function rebaseLines(result) {
  return result.lines.join('\n');
}

function capture(fn) {
  const out = [];
  const err = [];
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    return { result: fn(), out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

function runFixtureRebase(repo, argv) {
  return capture(() => runRebase(argv, { cwd: repo }));
}

// Replays the printed command in a clone, so the tool's verdict is checked against git itself.
function applyRebase(repo, base, tip) {
  const clone = path.join(path.dirname(repo), 'clone');
  git(repo, ['clone', '-q', '--no-hardlinks', repo, clone]);
  git(clone, ['config', 'user.email', 'rebase@example.invalid']);
  git(clone, ['config', 'user.name', 'rebase fixture']);
  git(clone, ['fetch', '-q', 'origin', base, tip]);
  return spawnSync('git', ['rebase', '--onto', 'main', base, tip], { cwd: clone, encoding: 'utf8' });
}

test('rebase normalizes both sides so the printed command applies with zero conflicts', () => {
  const { root, repo, partRel } = buildFixture();
  try {
    const branchBefore = git(repo, ['rev-parse', 'b']).trim();
    const { result, out } = runFixtureRebase(repo, ['--plan', PLAN_REL, '--branch', 'b', '--onto', 'main']);

    assert.equal(result.code, 0, rebaseLines(result));
    assert.match(out, /^rebase: base'=[0-9a-f]{40} tip'=[0-9a-f]{40}\n/);
    assert.match(out, new RegExp(`^rebase: git rebase --onto main ${result.base} ${result.tip}\n`, 'm'));
    assert.match(out, /^rebase: clean\n$/m);
    assert.equal(result.clean, true);
    // The branch itself is never touched.
    assert.equal(git(repo, ['rev-parse', 'b']).trim(), branchBefore);

    const rebased = applyRebase(repo, result.base, result.tip);
    assert.equal(rebased.status, 0, rebased.stderr);
    const changed = git(path.join(path.dirname(repo), 'clone'), ['diff', '--name-only', 'main', 'HEAD']).trim();
    assert.equal(changed, partRel);
    const part = git(path.join(path.dirname(repo), 'clone'), ['show', `HEAD:${partRel}`]);
    assert.match(part, /return x \+ 333;/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rebase reports the file when main and the branch edited the same line', () => {
  const { root, repo, partRel } = buildFixture();
  try {
    // main moves on after the split: an ordinary follow-up commit touching the same line.
    write(repo, partRel, fs.readFileSync(path.join(repo, partRel), 'utf8').replace('return x + 3;', 'return x + 30;'));
    commit(repo, 'main: edit the same line');

    const { result, out } = runFixtureRebase(repo, ['--plan', PLAN_REL, '--branch', 'b', '--onto', 'main']);
    assert.equal(result.code, 0, rebaseLines(result));
    assert.match(out, new RegExp(`^rebase: conflicts ${partRel.replace(/[/.]/g, '\\$&')}\n$`, 'm'));
    assert.equal(result.clean, false);
    assert.deepEqual(result.conflicts, [partRel]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the temporary worktree is removed when the plan does not describe the base', () => {
  const { root, repo } = buildFixture();
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-rebase-tmp-'));
  const previous = process.env.TMPDIR;
  try {
    const badPlan = path.join(root, 'plan-bad-sha.json');
    const parsed = JSON.parse(fs.readFileSync(path.join(repo, PLAN_REL), 'utf8'));
    parsed.sourceSha256 = 'f'.repeat(64);
    fs.writeFileSync(badPlan, `${JSON.stringify(parsed, null, 2)}\n`);

    process.env.TMPDIR = tmpdir;
    const { result, err } = runFixtureRebase(repo, ['--plan', badPlan, '--branch', 'b', '--onto', 'main']);
    assert.equal(result.code, 2);
    assert.match(err, /rebase: plan was made for f{64}, base has [0-9a-f]{64}; re-plan on the base or pass --allow-sha-mismatch/);

    // nothing the run created is left behind: no temp directory, no registered worktree
    assert.deepEqual(fs.readdirSync(tmpdir), []);
    const worktrees = git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n').filter((line) => line.startsWith('worktree '));
    assert.equal(worktrees.length, 1);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(tmpdir, { recursive: true, force: true });
  }
});

test('a branch that adds a top-level function keeps the plan membership and still replays cleanly', () => {
  const { root, repo, partRel } = buildFixture();
  try {
    const base = git(repo, ['rev-parse', 'main~1']).trim();
    git(repo, ['checkout', '-q', '-b', 'b-new', base]);
    write(repo, 'lib/mod.js', MOD_SOURCE.replace('function fnAlpha4', `${NEW_FUNCTION}\nfunction fnAlpha4`));
    commit(repo, 'b-new: add fnAlphaNew before fnAlpha4');
    git(repo, ['checkout', '-q', 'main']);

    const template = JSON.parse(fs.readFileSync(path.join(repo, PLAN_REL), 'utf8'));
    const branchTip = git(repo, ['show', 'b-new:lib/mod.js']);
    const derived = planWithTemplate(analyze(branchTip, { kind: 'cjs' }), {
      entry: 'lib/mod.js', target: template.target, cap: template.cap, layoutDir: template.layout.dir, sourceSha256: 'x',
    }, template);
    const partOf = derived.parts.find((part) => part.names.includes('fnAlphaNew'));
    assert.equal(`lib/mod/parts/${partOf.id}.js`, partRel,
      'a new name joins the part of its nearest preceding planned name');

    const { result, out } = runFixtureRebase(repo, ['--plan', PLAN_REL, '--branch', 'b-new', '--onto', 'main']);
    assert.equal(result.code, 0, rebaseLines(result));
    assert.match(out, /^rebase: clean\n$/m);

    const rebased = applyRebase(repo, result.base, result.tip);
    assert.equal(rebased.status, 0, rebased.stderr);
    const part = git(path.join(path.dirname(repo), 'clone'), ['show', `HEAD:${partRel}`]);
    assert.match(part, /function fnAlphaNew\(x\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The term-allowance relocation and the classifier parity cases live in their own private integration
// owner, outside this tree: the sync tooling is tools-only, so this public file must not declare
// private inputs. What stays here
// is the public half -- the splitter must plan and apply with no private tool present at all.

// The public splitter must plan and apply in a tree that has NO private OSS tool at all -- the
// exported subset (`dest: oss` is a public destination, but the sync tooling is tools-only). This
// materializes the REAL public sources into a temp dir (no clone, no install, no checkout mutation)
// and runs the plan + apply CLI there; the repo's node_modules is symlinked only so Node resolves
// third-party packages exactly as a normal install would in the destination. A top-level `require`
// of the private module from public splitter code would throw MODULE_NOT_FOUND here, and a private
// ledger step that tried to run would report itself in the manual lines.
const PUBLIC_SUBSET_SOURCES = [
  // Real runtime-root marker and bin-directory probe used by the public lint closure.
  'package.json',
  'tools/node-bin.sh',
  'tools/split-file.js',
  'tools/split-file',
  // The forwarded-require prover is a public owner too, and the lazy-require
  // cases below copy the graph module into a tree of its own, so it is a declared copy input.
  'tools/test-impact-graph.js',
  // Destination layout: the graph module is an A4 split entry (its sections live under
  // tools/test-impact-graph/ and load through packages/shared/module-link), and the destination's
  // ddl-outside-runner-lint reads A4 virtual text through tools/lib/a4-virtual.js.
  'tools/test-impact-graph',
  'packages/shared/module-link.js',
  'tools/lib/a4-virtual.js',
  // `apply` records the statement-positions sidecar through the logical-source reader (public).
  'tools/logical-source.js',
  'tools/logical-source',
  // Count-ledger adapters locate the optional agent project through this public resolver.
  'tools/lib-repo-layout.js',
  // Mandatory public closure of ledgers-lint-owners; each path routes to oss.
  "tools/ddl-outside-runner-lint.js",
  // The ledger lints read through the A4 logical-source reader (public, routes to oss).
  'tools/lib/a4-virtual.js',
  "tools/dependency-lint.js",
  "tools/repo-root-join-lint.js",
  "packages/shared/conversation-storage-v2-contract.js",
  "packages/shared/conversation-admission.js",
  "packages/shared/transcript-record-type.js",
  "packages/shared/conversation-provenance.js",
  // The one paste recogniser the provenance classifier imports (soleBody). It ships in the public payload
  // (packages/installer/lib/build-surface.js RELEASE_SURFACE: ctmDirectories includes 'public'), so a tree
  // that carries packages/shared/conversation-provenance.js carries it too -- without this copy the subset's
  // require of it is a MODULE_NOT_FOUND.
  `${CTM_DIR}/public/js/pasted-content.js`,
  "packages/shared/repo-root.js",
  `${CTM_DIR}/bin/baseline-owner-lint.js`,
  `${CTM_DIR}/lib/split-logical-source.js`,
  `${CTM_DIR}/lib/classic-script-asset.js`,
  'tools/lib/lint-mask.js',
  'tools/layout-literal-lint.js',
  'lint/layout-literal-baseline.json',
  `${CTM_DIR}/lib/baseline-relocation.js`,
  `${CTM_DIR}/bin/raf-site-lint.js`,
  `${CTM_DIR}/bin/lib/raf-census.js`,
];

test('the public splitter plans and applies with no private OSS tool present', () => {
  const subset = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-public-subset-'));
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-public-subset-repo-'));
  try {
    for (const rel of PUBLIC_SUBSET_SOURCES) {
      fs.cpSync(path.join(ROOT, rel), path.join(subset, rel), { recursive: true });
    }
    // `apply --ledgers` below requires tools/test-impact-graph.js in-process (tools/split-file/loader-contract.js
    // and friends), which is an A4 split entry in the exported tree; carry its linker the same way the
    // forwarded-prover fixture below does, or the subprocess dies on module-link in the exported layout.
    copyA4SplitSupport(binScript('test-impact-graph.js', __dirname, { root: ROOT }), path.join(subset, REPO_BIN_DIR));
    // Dependencies only: tools/split-file/analyze.js resolves its parser from
    // packages/ctm/node_modules first and the root copy second, so both are linked, exactly as
    // a normal install provides them in the destination. No package is fetched and nothing is installed.
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(subset, 'node_modules'), 'dir');
    fs.symlinkSync(path.join(ROOT, CTM_DIR, 'node_modules'),
      path.join(subset, CTM_DIR, 'node_modules'), 'dir');
    const dispatcher = path.join(subset, REPO_BIN_DIR, 'split-file.js');
    assert.equal(fs.existsSync(path.join(subset, REPO_BIN_DIR, 'export')), false,
      'the materialized subset must not carry the private tool');

    const repo = path.join(fixture, 'repo');
    fs.mkdirSync(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 'subset@example.invalid']);
    git(repo, ['config', 'user.name', 'public subset fixture']);
    write(repo, 'lib/mod.js', MOD_SOURCE);
    write(repo, 'lib/helper.js', "'use strict';\nmodule.exports.double = (n) => n * 2;\n");
    commit(repo, 'init');

    spawn([process.execPath, dispatcher, 'plan', 'lib/mod.js', '--target', '10', '--out', PLAN_REL], repo);
    const stdout = spawn([process.execPath, dispatcher, 'apply', '--plan', PLAN_REL, '--ledgers'], repo);
    assert.doesNotMatch(stdout, /L-16 |L-17 /, 'no private ledger step may run without the private tool');
    const planned = JSON.parse(fs.readFileSync(path.join(repo, PLAN_REL), 'utf8'));
    for (const part of planned.parts) {
      assert.ok(fs.existsSync(path.join(repo, `lib/mod/parts/${part.id}.js`)), `part ${part.id} emitted`);
    }

    // The public owner must survive the canonical DECLARATION consumer in the ORIGINAL tree and in the
    // materialized subset. Its header names the public inputs this case copies, so the declaration
    // must expand to real copied files and must name nothing private: the canonical reader throws
    // `declared input not found` on an unmatched glob, which is exactly what a private path would be in
    // an exported tree.
    const digestLib = require('../tools/test-input-digest.js');
    const recursiveFiles = (dir, prefix = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return recursiveFiles(path.join(dir, entry.name), rel);
      return entry.isFile() ? [rel] : []; // symlinked dependency dirs stay out of the identity map
    });
    const identify = (dir, rels) => rels.map((rel) => [rel, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex')]);
    assert.deepEqual(recursiveFiles(subset).filter((rel) => PRIVATE_SOURCE_RE.test(rel)), [],
      'the materialized subset must carry no private source');
    fs.mkdirSync(path.join(subset, 'tests-integration'), { recursive: true });
    fs.copyFileSync(__filename, path.join(subset, 'tests-integration', 'split-file-rebase.test.js'));
    const subsetRows = identify(subset, recursiveFiles(subset));
    const declared = digestLib.declaredTestInputShas(subset, 'tests-integration/split-file-rebase.test.js', { blobShaOf: subsetRows });
    assert.ok(declared.length >= PUBLIC_SUBSET_SOURCES.length, `declared ${declared.length} row(s)`);
    const copied = new Set(subsetRows.map(([rel]) => rel));
    for (const [rel] of declared) {
      assert.ok(copied.has(rel), `declared input ${rel} must be a real copied file`);
      assert.equal(PRIVATE_SOURCE_RE.test(rel), false,
        `the public owner must not declare ${rel}`);
    }
    // Identity, not mere absence: the rows are content-addressed, so changing one copied source changes
    // the declared input manifest the digest is built from.
    assert.ok(declared.some(([rel]) => rel === 'tools/lib/lint-mask.js'), 'tools/lib/lint-mask.js is a declared copy input');
    const mutated = digestLib.declaredTestInputShas(subset, 'tests-integration/split-file-rebase.test.js', {
      blobShaOf: subsetRows.map(([rel, sha]) => (rel === 'tools/lib/lint-mask.js' ? [rel, 'f'.repeat(64)] : [rel, sha])),
    });
    assert.notDeepEqual(mutated, declared, 'a copied source change must change the declared manifest');
  } finally {
    fs.rmSync(subset, { recursive: true, force: true });
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Forwarded require ARGUMENT sites. The splitter moves a non-literal
// `require(x)` into a fragment as `S.__require(x)` -- the ENTRY's own `require`, forwarded
// through the shared state object the entry assigns it into. That call IS a dynamic site of the
// fragment (the operand names no target), and the graph must count it -- but only when the actual
// bindings prove the forwarding ABI: a UNIQUE manifest owner, the entry assigning its own lexical
// `require` into the state slot, the fragment importing THAT SAME state object, and the call
// resolving to that exact unshadowed, unrebound binding. `S` is the emitter's spelling, never the
// proof, and nothing here invents a static edge: a non-literal operand resolves to nothing.
// ---------------------------------------------------------------------------------------------

const {
  loadOrBuildGraph, buildGraph, dynamicCallersAffected, GRAPH_ALGORITHM_VERSION,
} = require('../tools/test-impact-graph.js');

const FWD_ENTRY = 'lib/app.js';
const FWD_STATE = 'lib/app/state.js';
const FWD_INIT_01 = 'lib/app/init/01.js';
const FWD_INIT_02 = 'lib/app/init/02.js';
const FWD_INIT_03 = 'lib/app/init/03.js';
const FWD_INIT_04 = 'lib/app/init/04.js';
const FWD_INIT_05 = 'lib/app/init/05.js';
const FWD_FRAGMENT_DEP = 'lib/app/init/dep.js';
const FWD_ENTRY_DEP = 'lib/dep.js';
const FWD_PLAIN = 'lib/plain.js';
const FWD_AMBIGUOUS = 'lib/ambiguous.js';
// The fixture repo's own scan root, derived from its entry rather than spelled: the oss export rewrites a
// string literal that names an existing tools-repo directory (`'lib'` became `'tools/lib'`), which would
// point the graph at a directory this throwaway repo does not have.
const FWD_ROOTS = [FWD_ENTRY.split('/')[0]];
const FWD_MANIFEST = 'lint/split-manifests/lib-app.js.json';
const FWD_MANIFEST_TWO = 'lint/split-manifests/lib-ambiguous.js.json';
const FWD_MANIFEST_THREE = 'lint/split-manifests/lib-ambiguous-two.js.json';

// The generated loader (tools/split-file/emit-cjs.js:66), with the one assignment the proof hinges on
// spelled as a parameter so a test can break exactly that binding.
function forwardedEntry(assignment = 'S.__require = require;') {
  return [
    "'use strict';",
    "const S = require('./app/state');",
    `S.__module = module; ${assignment} S.__dirname = __dirname; S.__filename = __filename;`,
    "require('./app/init/01');",
    "require('./app/init/02');",
    "require('./app/init/03');",
    "require('./app/init/04');",
    "require('./app/init/05');",
    '',
  ].join('\n');
}

// init/01: the positive -- a manifest-proven forwarded argument call.
const FWD_INIT_01_TEXT = [
  "'use strict';",
  "const S = require('../state');",
  "const path = require('node:path');",
  "S.test('dyn one', () => { S.__require(path.join(__dirname, 'dynamic-one')); });",
  '',
].join('\n');

// init/02: literal operand, require.resolve, `.call` and `.apply` -- none is an argument site, and
// none may become an edge out of the fragment either.
const FWD_INIT_02_TEXT = [
  "'use strict';",
  "const S = require('../state');",
  "const path = require('node:path');",
  "S.__require('./literal-dep');",
  "S.__require.resolve('./literal-dep');",
  "S.__require.call(null, path.join(__dirname, 'called'));",
  "S.__require.apply(null, [path.join(__dirname, 'applied')]);",
  '',
].join('\n');

// init/03: a shadowed state parameter, a shadowed local object, an unrelated alias, a rebound
// alias, a comment mention and a string mention -- plus ONE plain non-literal require(), which is
// the pre-existing dynamic-count spelling and must stay exactly one.
const FWD_INIT_03_TEXT = [
  "'use strict';",
  "const S = require('../state');",
  "const path = require('node:path');",
  "function shadowed(S) { S.__require(path.join(__dirname, 'shadowed')); }",
  'function localObject() { const S = { __require: (x) => x }; S.__require(path.join(__dirname, \'local\')); }',
  "function unrelated(Q) { Q.__require(path.join(__dirname, 'unrelated')); }",
  'function rebound() { S = { __require: () => {} }; S.__require(path.join(__dirname, \'rebound\')); }',
  "// S.__require(path.join(__dirname, 'commented'));",
  'const mention = "S.__require(path.join(__dirname, \'string\'))";',
  'module.exports = { shadowed, localObject, unrelated, rebound, mention };',
  'require(process.argv[4]);',
  '',
].join('\n');

// init/04: the same relative literal in the entry's dialect and the fragment's, with two DISTINCT
// physical targets on disk. The forwarded literal is not a site and creates no edge from any base;
// the plain literal keeps its ordinary fragment-directory edge.
const FWD_INIT_04_TEXT = [
  "'use strict';",
  "const S = require('../state');",
  "S.__require('./dep');",
  "require('./dep');",
  '',
].join('\n');

// init/05: a parameter owns this local method; mutating it never certifies a shared require.
const FWD_INIT_05_TEXT = [
  "'use strict';",
  "const S = require('../state');",
  "const path = require('node:path');",
  'function overwritten(S) { S.__require = (spec) => spec;',
  "  S.__require(path.join(__dirname, 'overwritten')); }",
  '',
].join('\n');

function forwardedManifest(overrides = {}) {
  return {
    version: 1, entry: FWD_ENTRY, kind: 'node-test-shared', state: FWD_STATE,
    files: [FWD_ENTRY, FWD_STATE, FWD_INIT_01, FWD_INIT_02, FWD_INIT_03, FWD_INIT_04, FWD_INIT_05],
    names: {}, ...overrides,
  };
}

function manifestText(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

// An unowned hand-written object method named `__require` -- syntactically indistinguishable from
// the generated alias, and the reason the gate is a binding proof rather than a substring match.
const FWD_PLAIN_TEXT = "'use strict';\nconst S = { __require: (x) => x };\nS.__require(process.argv[2]);\n";
// The same call in a file two manifests claim: ambiguity must not manufacture a trusted count.
const FWD_AMBIGUOUS_TEXT = "const S = require('./app/state');\nS.__require(process.argv[3]);\n";

function forwardedWorld(extra = {}) {
  return {
    [FWD_ENTRY]: forwardedEntry(),
    [FWD_STATE]: "'use strict';\nmodule.exports = Object.create(null);\n",
    [FWD_INIT_01]: FWD_INIT_01_TEXT,
    [FWD_INIT_02]: FWD_INIT_02_TEXT,
    [FWD_INIT_03]: FWD_INIT_03_TEXT,
    [FWD_INIT_04]: FWD_INIT_04_TEXT,
    [FWD_INIT_05]: FWD_INIT_05_TEXT,
    [FWD_FRAGMENT_DEP]: "'use strict';\nmodule.exports = 'fragment-dir target';\n",
    [FWD_ENTRY_DEP]: "'use strict';\nmodule.exports = 'entry-dir target';\n",
    [FWD_PLAIN]: FWD_PLAIN_TEXT,
    [FWD_AMBIGUOUS]: FWD_AMBIGUOUS_TEXT,
    [FWD_MANIFEST]: manifestText(forwardedManifest()),
    [FWD_MANIFEST_TWO]: manifestText({ version: 1, entry: FWD_AMBIGUOUS, kind: 'node-test-shared', state: FWD_STATE, files: [FWD_AMBIGUOUS] }),
    [FWD_MANIFEST_THREE]: manifestText({ version: 1, entry: `${FWD_AMBIGUOUS}-twin`, kind: 'node-test-shared', state: FWD_STATE, files: [FWD_AMBIGUOUS] }),
    ...extra,
  };
}

// A real throwaway checkout: discovery is Git's, so the fixture has to be a repository.
function buildForwardedFixture(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-forwarded-'));
  const repo = path.join(root, 'repo');
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(repo);
  fs.mkdirSync(cacheDir);
  git(repo, ['init', '-q', '-b', 'main']);
  const world = { ...forwardedWorld(), ...files };
  for (const [rel, text] of Object.entries(world)) if (text !== null) write(repo, rel, text);
  git(repo, ['add', '-A']);
  return { root, repo, cacheDir };
}

// The git blob identity the record carries, so an injected blob map can prove a record REUSE.
function blobShaOf(text) {
  return crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
}

// Every tracked-looking file under tools/lib/, so a file the phase just created is hashed too.
function shaMapFor(repo) {
  const map = new Map();
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else map.set(rel, blobShaOf(fs.readFileSync(path.join(dir, entry.name), 'utf8')));
    }
  };
  walk(path.join(repo, 'lib'), 'lib');
  return map;
}

function graphCounts(pairs) {
  return [...pairs].sort(([left], [right]) => (left < right ? -1 : 1));
}

test('the graph counts a manifest-proven forwarded require argument site on its holders only', () => {
  const { root, repo, cacheDir } = buildForwardedFixture();
  try {
    const { graph } = loadOrBuildGraph(repo, { roots: FWD_ROOTS, cachePath: path.join(cacheDir, 'graph.json') });
    const counts = graph.dynamicCounts;
    assert.equal(counts.get(FWD_INIT_01), 1, 'the manifest-proven forwarded call is one dynamic site');
    assert.equal(counts.has(FWD_INIT_02), false, 'a literal operand, require.resolve, .call and .apply are not argument sites');
    assert.equal(counts.get(FWD_INIT_03), 1, 'only its plain require(non-literal) counts: shadowed, local-object, unrelated and rebound calls never do');
    assert.equal(counts.has(FWD_INIT_04), false, 'a forwarded LITERAL is not an argument site');
    assert.equal(counts.has(FWD_INIT_05), false, 'an overwritten state slot is not the forwarded alias');
    assert.equal(counts.has(FWD_PLAIN), false, 'an unowned hand-written __require object is never proven');
    assert.equal(counts.has(FWD_AMBIGUOUS), false, 'two manifests claiming one file prove nothing');
    assert.equal(counts.has(FWD_ENTRY), false, 'the entry loader assigns the alias; it never calls it');

    // No static edge is invented from a non-literal operand, from either resolution base.
    const edges = graph.edges.get(FWD_INIT_04) || new Set();
    assert.ok(edges.has(FWD_FRAGMENT_DEP), `the plain literal keeps its fragment-directory edge: ${[...edges]}`);
    assert.ok(!edges.has(FWD_ENTRY_DEP), 'a forwarded literal must not become a physical-base edge');

    // The holder is an uncertain caller until the declaration row names it (the "no fallback
    // surprise" invariant): uncertainty is the graph's dynamicCounts, and this is what it feeds.
    assert.ok(dynamicCallersAffected(graph, [FWD_STATE]).has(FWD_INIT_01));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a declared argument row on a forwarded holder removes uncertainty and keeps the raw count', () => {
  const declaration = `${JSON.stringify({ version: 1, sites: [
    { file: FWD_INIT_01, line: 0, kind: 'argument' },
  ] }, null, 2)}\n`;
  const { root, repo, cacheDir } = buildForwardedFixture({ 'tests/dynamic-requires.json': declaration });
  try {
    const { graph } = loadOrBuildGraph(repo, { roots: FWD_ROOTS, cachePath: path.join(cacheDir, 'graph.json') });
    assert.equal(graph.rawDynamicCounts.get(FWD_INIT_01), 1, 'the proof still feeds the lint ratchet');
    assert.equal(graph.dynamicCounts.has(FWD_INIT_01), false, 'a declared site no longer widens selection');
    assert.equal(dynamicCallersAffected(graph, [FWD_STATE]).has(FWD_INIT_01), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the forwarded proof is re-derived per assembly while the fragment record is reused', () => {
  const { root, repo, cacheDir } = buildForwardedFixture();
  const cachePath = path.join(cacheDir, 'graph.json');
  const options = (parsed) => ({
    roots: FWD_ROOTS, cachePath, blobShaMapImpl: () => shaMapFor(repo),
    onFileParsed: (rel) => parsed.push(rel),
  });
  try {
    const firstParsed = [];
    const first = loadOrBuildGraph(repo, options(firstParsed));
    assert.ok(first.reparsed > 0, 'the first load parses');
    assert.equal(first.graph.dynamicCounts.get(FWD_INIT_01), 1);

    // (1) manifest CONTENT only -- same path, same fragment bytes, no directory change at all.
    write(repo, FWD_MANIFEST, manifestText(forwardedManifest({
      files: [FWD_ENTRY, FWD_STATE, FWD_INIT_02, FWD_INIT_03, FWD_INIT_04, FWD_INIT_05],
    })));
    const secondParsed = [];
    const second = loadOrBuildGraph(repo, options(secondParsed));
    assert.deepEqual(secondParsed, [], 'no byte changed: every record is reused');
    assert.equal(second.cacheHit, true);
    assert.equal(second.graph.dynamicCounts.has(FWD_INIT_01), false, 'ownership is re-proved, never remembered from the cache');

    // (2) entry assignment bytes only: the alias must be the entry's OWN require.
    write(repo, FWD_MANIFEST, manifestText(forwardedManifest()));
    write(repo, FWD_ENTRY, forwardedEntry('S.__require = module.require;'));
    const thirdParsed = [];
    const third = loadOrBuildGraph(repo, options(thirdParsed));
    assert.deepEqual(thirdParsed, [FWD_ENTRY], 'only the entry re-parses');
    assert.equal(third.graph.dynamicCounts.has(FWD_INIT_01), false, 'a non-lexical require is not the forwarded ABI');

    // (3) manifest state target only: the fragment's own import no longer names that object.
    write(repo, FWD_ENTRY, forwardedEntry());
    write(repo, FWD_MANIFEST, manifestText(forwardedManifest({ state: 'lib/app/other-state.js' })));
    write(repo, 'lib/app/other-state.js', "'use strict';\nmodule.exports = Object.create(null);\n");
    const fourthParsed = [];
    const fourth = loadOrBuildGraph(repo, options(fourthParsed));
    assert.deepEqual([...fourthParsed].sort(), ['lib/app.js', 'lib/app/other-state.js'], 'the restored entry and the new state file parse; the fragment does not');
    assert.equal(fourth.graph.dynamicCounts.has(FWD_INIT_01), false);

    // (4) fragment state-import bytes only.
    write(repo, FWD_MANIFEST, manifestText(forwardedManifest()));
    write(repo, FWD_INIT_01, FWD_INIT_01_TEXT.replace("require('../state')", "require('./state-copy')"));
    const fifthParsed = [];
    const fifth = loadOrBuildGraph(repo, options(fifthParsed));
    assert.deepEqual(fifthParsed, [FWD_INIT_01]);
    assert.equal(fifth.graph.dynamicCounts.has(FWD_INIT_01), false, 'the fragment must import the manifest state object');

    // (5) buildGraph and loadOrBuildGraph agree on the same tree.
    write(repo, FWD_INIT_01, FWD_INIT_01_TEXT);
    const fresh = buildGraph(repo, { roots: FWD_ROOTS });
    const cached = loadOrBuildGraph(repo, options([]));
    assert.deepEqual(graphCounts(fresh.dynamicCounts), graphCounts(cached.graph.dynamicCounts));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a cache whose algorithm version predates the forwarded field is ignored outright', () => {
  const { root, repo, cacheDir } = buildForwardedFixture();
  const cachePath = path.join(cacheDir, 'graph.json');
  try {
    const sha = blobShaOf(FWD_INIT_01_TEXT);
    fs.writeFileSync(cachePath, JSON.stringify({
      algorithmVersion: GRAPH_ALGORITHM_VERSION - 1,
      records: {
        [FWD_INIT_01]: {
          blobSha: sha, contentBlobSha: sha, specs: [], readSpecs: [], declaredInputGlobs: [], execSpecs: [],
          dynamicCount: 99, undeclaredSourceReads: [], unknownBaseReads: [], scanError: null,
        },
      },
    }));
    const parsed = [];
    const { graph } = loadOrBuildGraph(repo, {
      roots: FWD_ROOTS, cachePath, blobShaMapImpl: () => shaMapFor(repo),
      onFileParsed: (rel) => parsed.push(rel),
    });
    assert.ok(parsed.includes(FWD_INIT_01), 'a pre-field record must not be reused with an undefined candidate list');
    assert.equal(graph.dynamicCounts.get(FWD_INIT_01), 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the forwarded prover is required lazily: no split metadata keeps working, a split without it fails loudly', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-forwarded-lazy-'));
  const split = buildForwardedFixture();
  const bare = buildForwardedFixture({ [FWD_MANIFEST]: null, [FWD_MANIFEST_TWO]: null, [FWD_MANIFEST_THREE]: null });
  try {
    fs.mkdirSync(path.join(tree, REPO_BIN_DIR), { recursive: true });
    fs.mkdirSync(path.join(tree, CTM_DIR), { recursive: true });
    fs.cpSync(binScript('test-impact-graph.js', __dirname, { root: ROOT }), path.join(tree, REPO_BIN_DIR, 'test-impact-graph.js'));
    copyA4SplitSupport(binScript('test-impact-graph.js', __dirname, { root: ROOT }), path.join(tree, REPO_BIN_DIR));
    // test-impact-graph.js loads its logical-read sibling on the first call expression it walks (main's v15, lazily
    // required but always reached); the fixture under test is the forwarded prover's laziness, not that module's.
    fs.cpSync(binScript('test-impact-graph-logical.js', __dirname, { root: ROOT }), path.join(tree, REPO_BIN_DIR, 'test-impact-graph-logical.js'));
    fs.cpSync(binScript('test-impact-graph-children.js', __dirname, { root: ROOT }), path.join(tree, REPO_BIN_DIR, 'test-impact-graph-children.js'));
    fs.cpSync(binScript('test-impact-graph-exec.js', __dirname, { root: ROOT }), path.join(tree, REPO_BIN_DIR, 'test-impact-graph-exec.js'));
    // v19: the graph's cache-directory prune policy is its own lazily-required module, so the fixture carries it too.
    fs.cpSync(binScript('impact-cache-prune.js', __dirname, { root: ROOT }), path.join(tree, REPO_BIN_DIR, 'impact-cache-prune.js'));
    // v22: the corePath/coreResolve edge reader is its own lazily-required module.
    fs.cpSync(binScript('test-impact-graph-core-path.js', __dirname, { root: ROOT }), path.join(tree, REPO_BIN_DIR, 'test-impact-graph-core-path.js'));
    // Both dependency roots, as the public-subset case above links them: test-impact-graph.js resolves
    // acorn from the CTM project directory, and a workspace install (the oss export's `npm ci`) hoists
    // it to the root node_modules, which that lookup reaches only by walking up into the tree's root.
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tree, 'node_modules'), 'dir');
    fs.symlinkSync(path.join(ROOT, CTM_DIR, 'node_modules'),
      path.join(tree, CTM_DIR, 'node_modules'), 'dir');
    const copied = require(path.join(tree, REPO_BIN_DIR, 'test-impact-graph.js'));

    // (a) a synthetic tree with no split metadata at all: nothing is provable, nothing throws.
    assert.equal(fs.existsSync(path.join(bare.repo, 'lint', 'split-manifests')), false);
    const uncounted = copied.buildGraph(bare.repo, { roots: FWD_ROOTS });
    assert.equal(uncounted.dynamicCounts.has(FWD_INIT_01), false);

    // (b) a tree that DOES carry the split: the missing prover is a loud failure, never a silent
    //     drop of the counts the declaration rows depend on.
    assert.equal(fs.existsSync(path.join(split.repo, 'lint', 'split-manifests')), true);
    assert.equal(fs.existsSync(path.join(tree, REPO_BIN_DIR, 'forwarded-require-sites.js')), false);
    assert.throws(() => copied.buildGraph(split.repo, { roots: FWD_ROOTS }), /forwarded-require-sites/);
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(split.root, { recursive: true, force: true });
    fs.rmSync(bare.root, { recursive: true, force: true });
  }
});


test('actual sibling overwrites and state accessors cannot certify a forwarded CJS call', () => {
  const { qualifiedForwardedCounts } = require('../tools/forwarded-require-sites');
  for (const kind of ['sibling-overwrite', 'state-accessor', 'inline-state-overwrite']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forwarded-mutation-review-'));
    const files = ['lib/app.js', 'lib/app/state.js', 'lib/app/init/01.js', 'lib/app/init/02.js'];
    try {
      const entry = "const S=require('./app/state'); S.__require=require; require('./app/init/01'); module.exports=require('./app/init/02');";
      const state = kind === 'state-accessor'
        ? "module.exports=Object.create(null);Object.defineProperty(module.exports,'__require',{get(){return ()=>'CUSTOM';},set(_){}});"
        : 'module.exports=Object.create(null);';
      const sibling = kind === 'sibling-overwrite' ? "const S=require('../state');S.__require=()=> 'CUSTOM';"
        : kind === 'inline-state-overwrite' ? "require('../state').__require=()=> 'CUSTOM';" : "const S=require('../state');";
      const caller = "const S=require('../state');const arg=1;module.exports=S.__require(arg);";
      for (const [i, file] of files.entries()) write(root, file, [entry, state, sibling, caller][i]);
      write(root, 'lint/split-manifests/lib-app.js.json', JSON.stringify({ version: 1, kind: 'node-test-shared', entry: files[0], state: files[1], files }));
      assert.equal(require(path.join(root, files[0])), 'CUSTOM', 'the real call uses a custom function');
      assert.equal(qualifiedForwardedCounts({ root, candidates: [files[3]] }).get(files[3]) || 0, 0,
        `${kind} must not manufacture a CJS require count`);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

// ---------------------------------------------------------------------------------------------
// The ONE count baseline whose cohort lives at the REPO ROOT --
// layout-literal-lint. Its scope is the root test tree, its ledger is a line-per-row
// {file,rule,count} document, and it resolves its scan root from its own MODULE location unless
// `--root` names another tree. `apply --ledgers` must therefore drive it with an absolute tools
// script PLUS explicit --root/--baseline; cwd alone would scan the tree the tool lives in.
//
// The fixture below is a minimal split: the post-split entry loader, the two fragments that hold the
// moved literals (one per rule), one unrelated row, and a root ledger as the split's PARENT recorded
// it (2 cohort sites + 1 unrelated).
// ---------------------------------------------------------------------------------------------

const { applyLedgers } = require('../tools/split-file/ledgers.js');
const { verifyLedgers } = require('../tools/split-file/verify.js');

const GRAPH_LINT = binScript('layout-literal-lint.js', __dirname, { root: ROOT });
const GRAPH_LEDGER = 'lint/layout-literal-baseline.json';
const GRAPH_NOTE = 'fixture: the root layout-literal ledger as the graph split recorded it';
const GRAPH_ENTRY = `${CTM_DIR}/tests/widget-graph.test.js`;
const GRAPH_DIR = `${CTM_DIR}/tests/widget-graph`;
const GRAPH_PART = `${GRAPH_DIR}/parts/01.js`;
const GRAPH_INIT = `${GRAPH_DIR}/init/01.js`;
const GRAPH_OTHER = `${CTM_DIR}/tests/widget-other.test.js`;
const GRAPH_PLAN = {
  entry: GRAPH_ENTRY,
  layout: { dir: GRAPH_DIR, state: `${GRAPH_DIR}/state.js`, parts: ['01'], init: ['01'] },
};
const GRAPH_MANIFEST = {
  kind: 'node-test', files: [GRAPH_PART, GRAPH_INIT], fragments: [GRAPH_PART, GRAPH_INIT], names: {},
};
// The relocation the split needs, spelled root-relative exactly as relocationSpecFor()'s ROOT variant
// hands it to the CLI.
const GRAPH_SPEC = `${GRAPH_ENTRY}=${GRAPH_DIR}/parts,${GRAPH_DIR}/init`;
// An ABSOLUTE tools script with an explicit ROOT project: the fixture carries no tools/ of its own, and a
// relative script would be resolved inside the fixture and never found.
const GRAPH_COUNT_LINTS = [{ project: '', script: GRAPH_LINT, config: null, baseline: GRAPH_LEDGER }];
// A directory spelled the way a FIXTURE's own source must (one quoted component per segment) without
// this file carrying a layout literal of its own.
const quotedArgs = (dir) => dir.split('/').map((component) => `'${component}'`).join(', ');

// The ledger as the split's PARENT recorded it: 2 cohort sites on the entry, 1 unrelated site.
function graphLedgerDocument() {
  return `${JSON.stringify({
    version: 1,
    note: GRAPH_NOTE,
    rules: { 'project-literal': 'fixture', 'path-contains': 'fixture', 'join-segment': 'fixture' },
    counts: [
      { file: GRAPH_ENTRY, rule: 'join-segment', count: 1 },
      { file: GRAPH_ENTRY, rule: 'project-literal', count: 1 },
      { file: GRAPH_OTHER, rule: 'project-literal', count: 1 },
    ],
  }, null, 2)}\n`;
}

function graphRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-graph-ledger-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'graph-ledger@example.invalid']);
  git(repo, ['config', 'user.name', 'graph ledger fixture']);
  write(repo, GRAPH_ENTRY, [
    `const lock = '${CTM_DIR}/package-lock.json';`,
    `const joined = path.join(__dirname, ${quotedArgs(REPO_BIN_DIR)}, 'lib-repo-layout.js');`,
    '',
  ].join('\n'));
  write(repo, GRAPH_OTHER, `const unrelated = '${AGENT_DIR}/brain.js';\n`);
  write(repo, GRAPH_LEDGER, graphLedgerDocument());
  commit(repo, 'pre-split: the entry holds the two layout literals');
  return { root, repo };
}

// The post-split tree: the entry is the loader the emitter leaves behind and the two literals live in
// the fragments the plan names.
function splitGraphRepo(repo) {
  write(repo, GRAPH_ENTRY, "require('./widget-graph/parts/01.js');\nrequire('./widget-graph/init/01.js');\n");
  write(repo, `${GRAPH_DIR}/state.js`, "'use strict';\nmodule.exports = { touches: 0 };\n");
  write(repo, GRAPH_PART, `const lock = '${CTM_DIR}/package-lock.json';\n`);
  write(repo, GRAPH_INIT, `const joined = path.join(__dirname, ${quotedArgs(REPO_BIN_DIR)}, 'x.js');\n`);
}

const fileTree = (repo) => (rel) => {
  try {
    return fs.readFileSync(path.join(repo, rel), 'utf8');
  } catch {
    return null; /* expected: a path the revision does not hold is a MISSING verdict, not a crash */
  }
};

const baseTreeOf = (repo) => (rel) => {
  const shown = spawnSync('git', ['show', `HEAD:${rel}`], { cwd: repo, encoding: 'utf8' });
  return shown.status === 0 ? shown.stdout : null; /* expected: a path the parent never held */
};

const GRAPH_RELOCATION = [{
  source: GRAPH_ENTRY,
  destinations: [`${GRAPH_DIR}/parts`, `${GRAPH_DIR}/init`],
  ceilings: { 'join-segment': 1, 'project-literal': 1 },
}];

test('the ROOT layout-literal ledger relocates through apply --ledgers and verify re-derives it byte for byte', () => {
  const { root, repo } = graphRepo();
  try {
    splitGraphRepo(repo);
    const before = fs.readFileSync(path.join(repo, GRAPH_LEDGER), 'utf8');
    const invalid = applyLedgers({
      plan: GRAPH_PLAN, manifest: GRAPH_MANIFEST, repoRoot: repo,
      countBaselineLints: [{ project: '', script: GRAPH_LINT, config: null }],
    });
    assert.deepEqual(invalid.edits, [], 'an unspecified root ledger must never fall back to the tool tree');
    assert.match(invalid.manual.join('\n'), /root lint requires an explicit baseline/);
    assert.equal(fs.readFileSync(path.join(repo, GRAPH_LEDGER), 'utf8'), before);
    const run = () => applyLedgers({ plan: GRAPH_PLAN, manifest: GRAPH_MANIFEST, repoRoot: repo, countBaselineLints: GRAPH_COUNT_LINTS });
    const applied = run();
    assert.deepEqual(applied.failures, []);
    assert.deepEqual(applied.manual, []);
    assert.deepEqual(applied.edits.map((edit) => edit.path), [GRAPH_LEDGER]);

    const moved = fs.readFileSync(path.join(repo, GRAPH_LEDGER), 'utf8');
    const document = JSON.parse(moved);
    // The source rows are gone, the cohort rows come from the LIVE scan, the unrelated row is untouched.
    assert.deepEqual(document.counts, [
      { file: GRAPH_INIT, rule: 'join-segment', count: 1 },
      { file: GRAPH_PART, rule: 'project-literal', count: 1 },
      { file: GRAPH_OTHER, rule: 'project-literal', count: 1 },
    ]);
    assert.equal(document.note, GRAPH_NOTE, 'top-level metadata survives the rewrite');
    assert.deepEqual(document.relocations, GRAPH_RELOCATION);

    // A second pass re-derives the same collapsed cohort: no effective growth, no edit, byte-identical.
    const second = run();
    assert.deepEqual(second.edits, [], second.manual.join(' | '));
    assert.deepEqual(second.manual, []);
    assert.equal(fs.readFileSync(path.join(repo, GRAPH_LEDGER), 'utf8'), moved);

    // verify re-derives the ledger inside a materialised copy of the TARGET revision and byte-compares.
    git(repo, ['add', '-A']);
    const verifyArgs = { plan: GRAPH_PLAN, manifest: GRAPH_MANIFEST, baseTree: baseTreeOf(repo), target: { cwd: repo, staged: true }, countBaselineLints: GRAPH_COUNT_LINTS };
    const ok = verifyLedgers({ ...verifyArgs, tree: fileTree(repo) });
    assert.equal(ok.ok, true, ok.lines.join(' | '));
    assert.deepEqual(ok.lines, [`ledger: ${GRAPH_LEDGER} OK`]);

    // A hand edit to a CHILD row the plan did not produce is a DIFF, never a pass.
    const tampered = moved.replace(
      `{"file":"${GRAPH_PART}","rule":"project-literal","count":1}`,
      `{"file":"${GRAPH_PART}","rule":"project-literal","count":2}`,
    );
    assert.notEqual(tampered, moved);
    fs.writeFileSync(path.join(repo, GRAPH_LEDGER), tampered);
    git(repo, ['add', '-A']);
    const failed = verifyLedgers({ ...verifyArgs, tree: fileTree(repo) });
    assert.equal(failed.ok, false, failed.lines.join(' | '));
    assert.match(failed.lines.join('\n'), new RegExp(`^ledger: ${GRAPH_LEDGER.replace(/[/.]/g, '\\$&')} DIFF \\d+$`, 'm'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the root layout-literal CLI refuses a grown cohort, a scoped write and an incompatible mode without writing', () => {
  const realLedger = path.join(ROOT, GRAPH_LEDGER);
  const realBefore = fs.readFileSync(realLedger, 'utf8');
  const { root, repo } = graphRepo();
  try {
    const ledger = path.join(repo, GRAPH_LEDGER);
    const run = (args) => spawnSync(process.execPath, [GRAPH_LINT, '--root', repo, '--baseline', ledger, ...args], { cwd: repo, encoding: 'utf8' });
    const out = (result) => `${result.stdout}${result.stderr}`;
    const legacyWrite = run(['--write']);
    assert.equal(legacyWrite.status, 0, out(legacyWrite));
    assert.match(JSON.parse(fs.readFileSync(ledger, 'utf8')).note, /^tools\/layout-literal-lint\.js grandfathered/,
      'a v1 ledger without relocations keeps its existing canonical regeneration behavior');
    splitGraphRepo(repo);
    applyLedgers({ plan: GRAPH_PLAN, manifest: GRAPH_MANIFEST, repoRoot: repo, countBaselineLints: GRAPH_COUNT_LINTS });

    // The relocated ledger matches the post-split tree: the cohort sits at its recorded ceiling.
    const clean = run([]);
    assert.equal(clean.status, 0, out(clean));
    assert.match(clean.stdout, /^ok: layout-literal-lint: /m);

    // --write on a tree that did NOT grow keeps the recorded ceilings: they ARE the growth guard.
    const written = run(['--write']);
    assert.equal(written.status, 0, out(written));
    assert.deepEqual(JSON.parse(fs.readFileSync(ledger, 'utf8')).relocations, GRAPH_RELOCATION);

    // A SCOPED --write cannot re-derive a cohort ceiling, and a relocation owns the whole root: all
    // four combinations exit 2 and none of them writes a byte.
    const refusals = [
      ['--write', '--', GRAPH_PART],
      ['--relocate-baseline', GRAPH_SPEC, '--write'],
      ['--relocate-baseline', GRAPH_SPEC, '--report'],
      ['--relocate-baseline', GRAPH_SPEC, '--', GRAPH_PART],
    ];
    for (const args of refusals) {
      const before = fs.readFileSync(ledger, 'utf8');
      const refused = run(args);
      assert.equal(refused.status, 2, `${args.join(' ')}: ${out(refused)}`);
      assert.equal(fs.readFileSync(ledger, 'utf8'), before, `${args.join(' ')} wrote the ledger`);
    }
    assert.match(out(run(refusals[0])), /--write refuses an explicit file list while the baseline records relocations/);
    assert.match(out(run(refusals[1])), /--relocate-baseline cannot be combined with --write/);

    // GROW the cohort, and forge the per-file row ABOVE its original budget: the per-row ratchet then has
    // room, and ONLY the recorded relocation ceiling catches the growth.
    const good = fs.readFileSync(ledger, 'utf8');
    fs.appendFileSync(path.join(repo, GRAPH_PART), `const extra = '${AGENT_DIR}/third.js';\n`);
    fs.writeFileSync(ledger, good.replace(
      `{"file":"${GRAPH_PART}","rule":"project-literal","count":1}`,
      `{"file":"${GRAPH_PART}","rule":"project-literal","count":5}`,
    ));
    const grown = run([]);
    assert.equal(grown.status, 1, out(grown));
    assert.match(out(grown), /relocation .*cohort count 2 exceeds ceiling 1/);
    assert.match(out(grown), /0 new literal layout spelling\(s\)/, 'the forged row bought no room: the cohort ceiling is what failed');
    // --report stays pure observation of the grown tree: it never gates and never writes.
    const bytes = fs.readFileSync(ledger, 'utf8');
    const report = run(['--report']);
    assert.equal(report.status, 0, out(report));
    assert.match(report.stdout, /--report 4 literal site\(s\)/);
    assert.equal(fs.readFileSync(ledger, 'utf8'), bytes, 'a failing check and a report write nothing');

    // ... and --write refuses the same growth BEFORE writing, keeping the ceilings it refused to reset.
    const refusedWrite = run(['--write']);
    assert.equal(refusedWrite.status, 2, out(refusedWrite));
    assert.match(out(refusedWrite), /cohort count 2 exceeds ceiling 1/);
    assert.equal(fs.readFileSync(ledger, 'utf8'), bytes, '--write must not forgive the growth it refused');

    // The laundering guard: the ledger STILL records the relocation, the child row is still forged at 5,
    // and the SOURCE literal comes back -- so a relocation would otherwise re-derive a fresh ceiling of 5
    // from that forged row and rewrite the recorded one. It must refuse with the COHORT CEILING already
    // recorded (the restored literal makes the missing-source skip impossible, so this is the guard).
    fs.appendFileSync(path.join(repo, GRAPH_ENTRY), `const restored = '${CTM_DIR}/package-lock.json';\n`);
    const laundering = run(['--relocate-baseline', GRAPH_SPEC]);
    assert.equal(laundering.status, 2, out(laundering));
    assert.match(out(laundering), /relocation .*: project-literal cohort count (3|5) exceeds ceiling 1/,
      'the recorded ceiling is what refuses, over the stored row and the live cohort');
    assert.doesNotMatch(out(laundering), /source is absent from baseline/, 'refused by the ceiling guard, not by the missing-source skip');
    assert.equal(fs.readFileSync(ledger, 'utf8'), bytes, 'a refused relocation writes nothing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    // In `finally` so it also holds when an assertion above threw: no test of this file may leave the
    // production ledger touched.
    assert.equal(fs.readFileSync(realLedger, 'utf8'), realBefore, 'this test never writes the production ledger');
  }
});

test('resolution-only forwarded holders keep native-policy count2 and canonically relocate the declaration', () => {
  const { applyLedgers } = require('../tools/split-file/ledgers');
  const { forwardedHolders } = require('../tools/forwarded-require-sites');
  const body = ["const S=require('../state');", "const path=require('node:path');",
    "S.__require.resolve(path.join(syntheticRoot,'release-runtime-policy.js'));",
    "S.__require.resolve(path.join(syntheticRoot,'release-runtime-policy'));", ''].join('\n');
  const manifest = { ...forwardedManifest(), files: [FWD_ENTRY, FWD_STATE, FWD_INIT_01] };
  const entrySource = "const S=require('./app/state');S.__require=require;require('./app/init/01');\n";
  const row = { file: FWD_ENTRY, line: 0, kind: 'argument', note: 'synthetic resolution-only controls; no module execution' };
  const { root, repo, cacheDir } = buildForwardedFixture({
    [FWD_ENTRY]: entrySource, [FWD_INIT_01]: body, [FWD_MANIFEST]: manifestText(manifest),
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [row] }) + '\n',
  });
  try {
    const readText = rel => fs.readFileSync(path.join(repo, rel), 'utf8');
    assert.deepEqual(forwardedHolders({ entry: FWD_ENTRY, manifest, readText }), [FWD_INIT_01]);
    // The fixture has no count-lint world. This existing test API override concerns only this
    // tiny fixture; the real cohort uses all default14 adapters with no override.
    const args = { plan: { entry: FWD_ENTRY, kind: 'node-test-shared', layout: { dir: 'lib/app' } },
      manifest, originalSource: body.replaceAll('S.__require', 'require'), repoRoot: repo, countBaselineLints: [] };
    const result = applyLedgers(args);
    assert.deepEqual(result.manual, []);
    assert.deepEqual(result.failures, []);
    const declared = JSON.parse(readText('tests/dynamic-requires.json'));
    assert.deepEqual(declared.sites, [{ ...row, file: FWD_INIT_01 }]);
    const { graph } = loadOrBuildGraph(repo, { roots: FWD_ROOTS, cachePath: path.join(cacheDir, 'resolve-only.json') });
    assert.equal(graph.rawDynamicCounts.get(FWD_INIT_01), 2, 'do not double-count resolution operands');
    assert.equal(graph.dynamicCounts.has(FWD_INIT_01), false, 'the exact holder is declared');
    assert.equal((graph.readEdges.get(FWD_INIT_01) || new Set()).size, 0, 'unknown resolution does not invent a read edge');
    const repeated = applyLedgers(args);
    assert.deepEqual(repeated.manual, []);
    assert.deepEqual(repeated.failures, []);
    assert.deepEqual(repeated.edits, [], 'completed declaration relocation is idempotent');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

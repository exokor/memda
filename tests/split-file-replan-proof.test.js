'use strict';

// A browser-v2 family whose ORIGINAL revision already holds its split can be RE-PLANNED, and the
// isolated-commit hook path can prove it: verify reads the PRE-SPLIT VIEW of that original -- the entry as the
// logical source its maintained parts reconstruct to (the same definition the export
// split-export-browser.js authenticates against), and each companion container with the family's delivery
// group restored to the recorded `originalTagOrAsset`. Everything else (BR-SOURCE, BR-COMPANION, the byte
// reproduction of every emitted file, the ledger re-derivation) still runs.
//
// Every case builds its own temp git repo (nothing is written inside the worktree), so the worktree's
// own index is never read, staged or touched.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const { readBrowserLogicalSource } = require('../tools/logical-browser-source');
const { recoverBrowserCompanions } = require('../tools/split-file/browser-delivery');
const { sha256 } = require('../tools/split-file/emit-cjs');
const { checkIsolatedCommit, checkCommitMessage } = require('../tools/check-isolated-commit');

const REPO = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
const SPLIT = binScript('split-file.js', __dirname);
const TARGET = '12';

const ENTRY = `${CTM_DIR}/public/js/widget.js`;
const PAGE = `${CTM_DIR}/public/index.html`;
const SLUG = ENTRY.replaceAll('/', '-').replace(/\.[^.]*$/, '');
const PLAN = `lint/split-plans/${SLUG}.json`;
const MANIFEST = `lint/split-manifests/${SLUG}.js.json`;
const RECORD = `lint/split-manifests/${SLUG}.js.logical.json`;
const PARTS = `${ENTRY.replace(/\.js$/, '')}/parts`;

// A browser IIFE with enough top-level statements that `--target 12` cuts it into several parts and init
// files, plus one evaluated statement and the IIFE's own `return {…}` (the browser-iife shape).
const ENTRY_SOURCE = `window.Widget = (function () {
  'use strict';
  var count = 0;
  var label = 'widget';

  function bump() {
    count += 1;
    return count;
  }

  function read() {
    return count;
  }

  function reset() {
    count = 0;
    return count;
  }

  function describe() {
    return label + ':' + read();
  }

  function run() {
    bump();
    bump();
    return describe();
  }

  window.log('run', run());
  return {
    bump: bump,
    read: read,
    reset: reset,
    describe: describe,
    run: run,
    LABEL: label,
  };
})();
`;

const PAGE_SOURCE = `<!doctype html>
<html><body>
<script src="js/widget.js?v=__CTM_ASSET_EPOCH__"></script>
</body></html>
`;

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-replan-'));
}

function write(absolute, text) {
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text);
}

function read(absolute) {
  return fs.readFileSync(absolute, 'utf8');
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// git is run with an explicit identity/config so a fixture repo never depends on the host's global
// configuration (a global `core.hooksPath` or `commit.gpgsign` must not reach it).
function git(args, cwd) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function commit(cwd, message) {
  git(['add', '-A'], cwd);
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', message], cwd);
}

// `split` runs the real CLI in the fixture repo: the code under test is the repo's own tools/split-file.js.
function split(args, cwd) {
  return execFileSync(process.execPath, [SPLIT, ...args], { cwd, encoding: 'utf8' });
}

// `verify` is spawned (not required) so the exit code and the printed proof are both observed.
function verify(cwd, plans = [PLAN]) {
  return spawnSync(
    process.execPath, [SPLIT, 'verify', '--staged', ...plans.flatMap(plan => ['--plan', plan])],
    { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
}

function manifestOf(dir) {
  return JSON.parse(read(path.join(dir, MANIFEST)));
}

// A committed browser-v2 split: the fixture writes the unsplit entry and its owner page, then the real
// producer (plan + apply) splits it and the result is committed, so HEAD is the ORIGINAL revision that
// already holds the split -- exactly the state the isolated-commit hook could not prove.
function splitRepo(t, { commitSplit = true } = {}) {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(path.join(dir, ENTRY), ENTRY_SOURCE);
  write(path.join(dir, PAGE), PAGE_SOURCE);
  git(['init', '-q', '--initial-branch=main'], dir);
  commit(dir, 'fixture base');
  split(['plan', ENTRY, '--out', PLAN, '--target', TARGET], dir);
  split(['apply', '--plan', PLAN], dir);
  if (commitSplit) commit(dir, 'fixture: split widget');
  return dir;
}

// The producer path for a re-plan ("plan + apply in a scratch pre-split copy"): the maintained
// tree's split is un-emitted with the REPO'S OWN inverses -- readBrowserLogicalSource for the entry and
// recoverBrowserCompanions for the containers -- so this helper never re-implements the view verify uses.
function replanFromMaintained(dir, scratch) {
  const manifest = manifestOf(dir);
  const entrySource = readBrowserLogicalSource(ENTRY, { root: dir, manifest });
  const containers = recoverBrowserCompanions({
    manifests: [manifest],
    read: rel => read(path.join(dir, rel)),
    mode: rel => (fs.statSync(path.join(dir, rel)).mode & 0o111 ? 0o755 : 0o644),
  });
  write(path.join(scratch, ENTRY), entrySource);
  for (const [file, input] of containers) {
    write(path.join(scratch, file), input.text);
    fs.chmodSync(path.join(scratch, file), input.mode);
  }
  split(['plan', ENTRY, '--out', PLAN, '--target', TARGET], scratch);
  split(['apply', '--plan', PLAN], scratch);
  // The re-planned tree replaces the maintained one: the loader, the emitted parts, the rewritten
  // container, the manifest and the logical record -- the whole family, from the plan the scratch
  // producer just wrote.
  fs.cpSync(scratch, dir, { recursive: true, force: true });
}

// The part file that currently holds `needle` (the packer decides which part a function lands in).
function partHolding(dir, needle) {
  const manifest = manifestOf(dir);
  const file = manifest.browserFiles.find(rel => rel.startsWith(PARTS) && read(path.join(dir, rel)).includes(needle));
  assert.ok(file, `no part holds ${JSON.stringify(needle)}`);
  return path.posix.basename(file);
}

function editPart(dir, part, from, to) {
  const file = path.join(dir, PARTS, part);
  const text = read(file);
  assert.ok(text.includes(from), `${part} should hold ${JSON.stringify(from)}`);
  fs.writeFileSync(file, text.replace(from, to));
}

// ---------------------------------------------------------------------------------------------
// A re-plan of an already-split family verifies.
// ---------------------------------------------------------------------------------------------

test('a re-plan of an already-split browser-v2 family verifies against the pre-split view', (t) => {
  const dir = splitRepo(t);
  const scratch = tmpdir();
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const before = readBrowserLogicalSource(ENTRY, { root: dir, manifest: manifestOf(dir) });

  // The re-plan's edit: one function inside one committed part changes.
  editPart(dir, partHolding(dir, 'count += 1;'), 'count += 1;', 'count += 2;');
  replanFromMaintained(dir, scratch);
  git(['add', '-A'], dir);

  const result = verify(dir);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  // The proof covers the re-planned family, not a stub. (The plan is the proof's input, not an emitted
  // file, so it has no `verify:` line of its own.)
  for (const file of [ENTRY, PAGE, MANIFEST, RECORD]) {
    assert.ok(result.stdout.includes(`verify: ${file} OK`), `${file} not proved:\n${result.stdout}`);
  }
  for (const file of manifestOf(dir).browserFiles) {
    assert.ok(result.stdout.includes(`verify: ${file} OK`), `${file} not proved:\n${result.stdout}`);
  }
  // The staged plan is the re-plan: its sourceSha256 is the digest of the logical source the maintained
  // parts reconstruct to (the export proof's own definition), and it is not the pre-edit source.
  const staged = JSON.parse(gitShowOrNull(PLAN, dir));
  const view = readBrowserLogicalSource(ENTRY, {
    manifest: JSON.parse(gitShowOrNull(MANIFEST, dir)), read: rel => gitShowOrNull(rel, dir),
  });
  assert.equal(staged.sourceSha256, sha256(view), 'the staged plan describes the maintained logical source');
  assert.notEqual(staged.sourceSha256, sha256(before), 'the edit really changed the source');
});

function gitShowOrNull(rel, cwd) {
  try {
    return execFileSync('git', ['show', `:${rel}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null; /* expected: a path the index does not hold */
  }
}

// ---------------------------------------------------------------------------------------------
// The pre-split view does not weaken byte reproduction.
// ---------------------------------------------------------------------------------------------

test('a staged fragment byte-changed by hand after apply is refused, naming the file', (t) => {
  const dir = splitRepo(t);
  const scratch = tmpdir();
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  editPart(dir, partHolding(dir, 'count += 1;'), 'count += 1;', 'count += 2;');
  replanFromMaintained(dir, scratch);
  git(['add', '-A'], dir);
  assert.equal(verify(dir).status, 0, 'the untampered re-plan must verify');

  // One byte of the fragment's generated framing, changed by hand after apply.
  const part = partHolding(dir, 'count += 2;');
  const tampered = path.join(dir, PARTS, part);
  const text = read(tampered);
  fs.writeFileSync(tampered, text.replace('(function (C) {', '(function (D) {'));
  git(['add', '-A'], dir);
  const result = verify(dir);
  assert.notEqual(result.status, 0);
  assert.ok(`${result.stdout}\n${result.stderr}`.includes(`${PARTS}/${part}`),
    `the refusal must name the fragment:\n${result.stdout}\n${result.stderr}`);
});

test('a hand-edited statement body is refused as an unauthentic source', (t) => {
  const dir = splitRepo(t);
  const scratch = tmpdir();
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  editPart(dir, partHolding(dir, 'count += 1;'), 'count += 1;', 'count += 2;');
  replanFromMaintained(dir, scratch);
  git(['add', '-A'], dir);

  // A body edit inside a recorded statement: the logical source the parts reconstruct no longer hashes to
  // the digest the staged plan pins, so the commit cannot authenticate its own source.
  const tampered = path.join(dir, PARTS, partHolding(dir, 'count += 2;'));
  fs.writeFileSync(tampered, read(tampered).replace('count += 2;', 'count += 3;'));
  git(['add', '-A'], dir);
  const result = verify(dir);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /BR-SOURCE/);
  assert.ok(`${result.stdout}\n${result.stderr}`.includes(ENTRY), 'the refusal names the source it could not authenticate');
});

// ---------------------------------------------------------------------------------------------
// A plan whose sourceSha256 is not the logical source fails BR-SOURCE.
// ---------------------------------------------------------------------------------------------

test('a staged plan whose sourceSha256 is not the logical source fails BR-SOURCE', (t) => {
  const dir = splitRepo(t);
  const scratch = tmpdir();
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  editPart(dir, partHolding(dir, 'count += 1;'), 'count += 1;', 'count += 2;');
  replanFromMaintained(dir, scratch);

  // Make every other record agree with the rewritten plan, so the ONLY check left that can fail is
  // "the plan's sourceSha256 is the logical source".
  const plan = JSON.parse(read(path.join(dir, PLAN)));
  plan.sourceSha256 = sha256('not the logical source');
  const planText = json(plan);
  fs.writeFileSync(path.join(dir, PLAN), planText);
  const manifest = manifestOf(dir);
  manifest.planSha256 = sha256(planText);
  manifest.logical.planSha256 = manifest.planSha256;
  fs.writeFileSync(path.join(dir, MANIFEST), json(manifest));
  const record = JSON.parse(read(path.join(dir, RECORD)));
  record.planSha256 = manifest.planSha256;
  record.planContentSha256 = sha256(JSON.stringify(plan));
  record.sourceSha256 = plan.sourceSha256;
  fs.writeFileSync(path.join(dir, RECORD), json(record));
  git(['add', '-A'], dir);

  const result = verify(dir);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /BR-SOURCE/);
});

// ---------------------------------------------------------------------------------------------
// A first split (unsplit parent) is unchanged.
// ---------------------------------------------------------------------------------------------

test('a first split whose parent is unsplit still verifies', (t) => {
  const dir = splitRepo(t, { commitSplit: false });
  git(['add', '-A'], dir);
  const result = verify(dir);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes(`verify: ${ENTRY} OK`), result.stdout);
});

// ---------------------------------------------------------------------------------------------
// The isolated-commit hook half admits the re-plan with exemption `split-commit`.
// ---------------------------------------------------------------------------------------------

test('check-isolated-commit admits the staged re-plan with exemption split-commit', (t) => {
  const dir = splitRepo(t);
  const scratch = tmpdir();
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  editPart(dir, partHolding(dir, 'count += 1;'), 'count += 1;', 'count += 2;');
  replanFromMaintained(dir, scratch);
  git(['add', '-A'], dir);

  const files = git(['diff', '--cached', '--name-only'], dir).trim().split('\n').filter(Boolean);
  assert.ok(files.includes(MANIFEST), `the manifest is staged: ${files.join(', ')}`);
  const result = checkIsolatedCommit(files, { cwd: dir });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.exemption, 'split-commit');
  assert.equal(result.plan, PLAN);

  // The message half: the trailer pins the staged plan bytes.
  const digest = sha256(gitShowOrNull(PLAN, dir));
  const message = `re-plan the widget family\n\nSplit-File: ${ENTRY} plan=${digest}\n`;
  const trailer = checkCommitMessage(message, files, { cwd: dir });
  assert.equal(trailer.ok, true, trailer.reason);
});

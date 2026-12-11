'use strict';

// A commit added brain
// migration 118 and bumped the release schema 117->118 without regenerating
// `packages/installer/lib/migrate/column-classes.json`, so `tests/migrate-column-classes.test.js` (AC-M0a, the
// post-merge verifier) went red on main. The fast pre-commit hook ran neither the manifest check nor
// anything reading the manifest, so the break was only visible AFTER the landing.
//
// The fix is a fast check that runs `node tools/migrate-column-classes.js --check` -- but ONLY when the
// staged delta touches an input the generator reads (its own module + overrides, the manifest and its
// reasons file, the CTM/brain/opencode/usage-ledger schema sources, and the two release-schema.json
// files). The selection is a pure function over the changed-path list, one git diff per commit, so it
// is unit-tested here IN PROCESS; the check itself is cheap.
//
// No project directory is spelled here (lint/layout-literal-lint.js rule 1: `'memda'` IS a project
// directory): the input list is DERIVED from the layout table, and the two names this file needs are
// read off the name table (`DIRS['memda']` is a brand literal even as a lookup key), exactly as
// tools/fast-precommit.js derives its own list.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const fast = require('../tools/fast-precommit');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
const { binDirName } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
const DIRS = projectDirs(REPO_ROOT);
const BIN_DIR = binDirName(__dirname);

// The project directories this file exercises, looked up through the name table so no layout name
// appears as a string literal (the OSS export re-spells each directory).
const dirOf = (packageName) => DIRS[NAME_TO_PROJECT.get(packageName)];
const AGENT_DIR = dirOf('@memda/agent');
const CREATE_MEMDA_DIR = dirOf('@memda/installer');
const SHARED_DIR = dirOf('@memda/shared');

test('F-d: a staged migration/schema input selects the column-classes --check', () => {
  const ctm = DIRS.ctm;
 // Every shape the generator reads, one per class: its own module, a CTM migration, the CTM schema
 // list file, the CTM opencode store, a brain schema source, and both release-schema.json files.
  const inputs = [
    path.join(BIN_DIR, 'migrate-column-classes.js'),
    path.join(BIN_DIR, 'migrate-column-classes-overrides.js'),
    path.join(ctm, 'lib', 'migrations', 'v118-example.js'),
    path.join(ctm, 'db.js'),
    path.join(ctm, 'lib', 'db-schema-source-files.js'),
    path.join(ctm, 'lib', 'opencode-conversation-store.js'),
    path.join(AGENT_DIR, 'brain', 'schema-ensures.js'),
    path.join(SHARED_DIR, 'release-schema.json'),
    path.join(CREATE_MEMDA_DIR, 'lib', 'release-schema.json'),
  ];
 // The manifest is a generator input only where this tree CARRIES the `installer` project: the
 // product's own spec list keys it on `dirs.installer` and skips it when the tree folds the
 // installer into create-memda (the OSS export), so the fixture mirrors that rather than spelling a
 // directory this tree does not have (`path.join(undefined, ...)` throws).
  if (DIRS.installer) inputs.push(path.join(DIRS.installer, 'lib', 'migrate', 'column-classes.json'));
  for (const file of inputs) {
    assert.equal(fast.needsColumnClassesCheck([file], { dirs: DIRS, binDir: BIN_DIR }), true,
      `${file} must select the column-classes --check`);
  }
 // The inputs are real paths in this tree: a list that matched nothing would be a silent hole.
  assert.ok(fast.columnClassesInputSpecs(DIRS, BIN_DIR).length >= 8, 'the input list was really derived');
});

test('F-d: an unrelated staged file never selects the check (no cost when no schema input moved)', () => {
  const unrelated = [
    'README.md',
    path.join(DIRS.ctm, 'tests', 'a.test.js'),
    path.join(DIRS.ctm, 'lib', 'some-other-store.js'),
    path.join(AGENT_DIR, 'lib', 'agent.js'),
    path.join(DIRS.ctm, 'docs', 'design.html'),
  ];
  for (const file of unrelated) {
    assert.equal(fast.needsColumnClassesCheck([file], { dirs: DIRS, binDir: BIN_DIR }), false,
      `${file} must NOT select the column-classes --check`);
  }
  assert.equal(fast.needsColumnClassesCheck([], { dirs: DIRS, binDir: BIN_DIR }), false, 'an empty change set selects nothing');
});

test('F-d: the selected check runs the generator --check in the snapshot root', () => {
  const checks = fast.buildChecks({
    root: '/r', ctmDir: DIRS.ctm, memdaDir: AGENT_DIR, templateDir: '/tmp/tpl',
    chainExists: true, columnClasses: true,
  });
  const check = checks.find((row) => row.name === 'migrate-column-classes');
  assert.ok(check, `the check is in the list: ${checks.map((row) => row.name).join(', ')}`);
  assert.equal(check.cwd, '/r');
  assert.deepEqual(check.argv.slice(1), [path.join(BIN_DIR, 'migrate-column-classes.js'), '--check']);
 // The failure message names the REAL regenerate invocation: the generator writes the manifest on a
 // bare run (its own parseArgs accepts only --check/--manifest -- there is no --write flag).
  assert.match(check.hint, /migrate-column-classes\.js/);
  assert.doesNotMatch(check.hint, /--write/, 'there is no --write flag to name');
});

test('F-d: with no schema input staged the check is absent from the list (no unconditional cost)', () => {
  const names = fast.buildChecks({
    root: '/r', ctmDir: DIRS.ctm, memdaDir: AGENT_DIR, templateDir: '/tmp/tpl',
    chainExists: true, columnClasses: false,
  }).map((row) => row.name);
  assert.equal(names.includes('migrate-column-classes'), false);
});

test('F-d: the input list is derived from the layout table, never a literal project directory', () => {
 // Every emitted spec must sit under a directory projectDirs() itself names, or the resolved bin
 // directory, so the OSS export's `packages/<project>/...` spelling follows the table.
  const dirs = [...Object.values(DIRS), BIN_DIR];
  for (const spec of fast.columnClassesInputSpecs(DIRS, BIN_DIR)) {
    assert.equal(spec.path.startsWith('/'), false, `${spec.path} must be repo-relative`);
    assert.ok(dirs.some((dir) => spec.path === dir || spec.path.startsWith(`${dir}/`)),
      `${spec.path} is not under a projectDirs() directory or the bin directory`);
  }
});

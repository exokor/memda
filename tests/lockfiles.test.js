'use strict';

// brief: lockfile-resolver — `packages/shared/lockfiles.js` is the ONE place that answers "which lockfiles does
// this tree have, and which package does each one govern?" for the two layouts the repo runs in:
//
//   * tools — no `workspaces` in the root manifest, one lockfile per project;
//   * the OSS/Memda export — an npm WORKSPACE (`workspaces: ["packages/*"]`) with exactly ONE root
//     lockfile, where the per-package paths the tools code used to spell (`packages/ctm/…`) do not
//     exist.
//
// The temptation the module exists to remove is a hard-coded per-package path, which is true in
// exactly one of the two layouts. Every case below builds its own temp tree; nothing here reads the
// real repo's layout or its lockfiles.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isWorkspaceTree, lockfilesFor, repoLockfiles, governedDirs } = require('../packages/shared/lockfiles');
const { NAME_TO_PROJECT } = require('../tools/lib-repo-layout');

// A fixture tree has to spell its package directories somehow, and the export rewrites a tools
// spelling it can RESOLVE (`<ctm-dir>/x` -> `'packages/ctm/x'`) while leaving a bare directory name
// inconsistent with it — so a spelled fixture goes red in the destination. Take the names from the
// layout table instead (tools/lib-repo-layout.js), which carries every spelling in both trees: the
// FIRST unscoped name per project is a single directory segment in each tree, so it can stand in for
// a first-level package directory either way. The synthetic trees below are only ever read by
// `packages/shared/lockfiles.js`, never by the layout table, so the names need only be consistent.
function fixtureDir(project) {
  return [...NAME_TO_PROJECT].find(([name, id]) => id === project && !name.startsWith('@'))[0];
}
// The workspace-directory spelling of a project (`packages/ctm` in the export): the layout table
// carries that spelling as one of its own keys in BOTH trees, so a workspace-shaped fixture names
// its directories with it instead of writing the spelling down.
function workspaceDir(project) {
  return [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
}
const CTM_DIR = fixtureDir('ctm');
// The agent project's ID, read from the table's package-name key in both trees (`memda` here,
// `memda` in the export), never spelled as a directory name.
const AGENT_PROJECT = NAME_TO_PROJECT.get('@memda/agent');
const AGENT_DIR = fixtureDir(AGENT_PROJECT);
const SHARED_DIR = fixtureDir('shared-storage');
/** The export's workspace directories and the workspace root that holds them (`packages`). */
const WS_CTM_DIR = workspaceDir('ctm');
const WS_AGENT_DIR = workspaceDir(AGENT_PROJECT);
const WS_ROOT = path.dirname(WS_CTM_DIR);
/** The package directories of the tools-shaped fixture, in the order `repoLockfiles` reports them. */
const PACKAGE_DIRS = [CTM_DIR, AGENT_DIR].sort();
const lockOf = (dir) => `${dir}/package-lock.json`;

/** A temp tree; `files` maps a repo-relative path to its contents (a `null` value creates a directory). */
function makeTree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lockfiles-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (contents === null) fs.mkdirSync(abs, { recursive: true });
    else fs.writeFileSync(abs, contents);
  }
  return root;
}

/** The tools layout: no `workspaces`, one lockfile per project, next to that project's manifest. */
const TOOLS_SHAPED = {
  'package.json': '{"name":"memda","private":true}',
  'package-lock.json': '{"lockfileVersion":3}\n',
  [`${CTM_DIR}/package.json`]: JSON.stringify({ name: CTM_DIR }),
  [lockOf(CTM_DIR)]: '{"lockfileVersion":3}\n',
  [`${AGENT_DIR}/package.json`]: '{"name":"memda"}',
  [lockOf(AGENT_DIR)]: '{"lockfileVersion":3}\n',
  // A first-level directory with a manifest but no lockfile, and one with neither: neither is a lockfile.
  [`${SHARED_DIR}/package.json`]: '{"name":"shared"}',
  'docs/readme.md': 'not a package\n',
};

/** The export layout: one root lockfile, workspace packages resolved from the `packages/*` glob. */
const WORKSPACE_SHAPED = {
  'package.json': `{"name":"memda","workspaces":["${WS_ROOT}/*"]}`,
  'package-lock.json': '{"lockfileVersion":3}\n',
  [`${WS_CTM_DIR}/package.json`]: '{"name":"@memda/ctm"}',
  [`${WS_AGENT_DIR}/package.json`]: '{"name":"@memda/agent"}',
  // A workspace-prefixed directory with no manifest is not a workspace package.
  [`${WS_ROOT}/tools/readme.md`]: 'not a package\n',
};

test('isWorkspaceTree: true only for a declared, non-empty `workspaces`', (t) => {
  const tools = makeTree(t, TOOLS_SHAPED);
  assert.equal(isWorkspaceTree(tools), false);

  const arrayForm = makeTree(t, { 'package.json': '{"workspaces":["packages/*"]}' });
  assert.equal(isWorkspaceTree(arrayForm), true);

  const objectForm = makeTree(t, { 'package.json': '{"workspaces":{"packages":["packages/*"],"nohoist":["x"]}}' });
  assert.equal(isWorkspaceTree(objectForm), true);

  // Declared but empty — npm's own "no workspaces" — and a root with no manifest at all.
  const empty = makeTree(t, { 'package.json': '{"workspaces":[]}' });
  assert.equal(isWorkspaceTree(empty), false);
  const bare = makeTree(t, { 'readme.md': 'nothing here\n' });
  assert.equal(isWorkspaceTree(bare), false);
});

test('repoLockfiles: the root lockfile plus every first-level package lockfile, root first', (t) => {
  const root = makeTree(t, TOOLS_SHAPED);
  assert.deepEqual(repoLockfiles(root), ['package-lock.json', ...PACKAGE_DIRS.map(lockOf)]);
  // `packages/shared/` has a manifest but no lockfile, `docs/` has neither: both are omitted.
  assert.equal(repoLockfiles(root).includes(lockOf(SHARED_DIR)), false);
  assert.equal(repoLockfiles(root).includes('docs/package-lock.json'), false);
});

test('repoLockfiles: a workspace tree has exactly one lockfile, at the root', (t) => {
  const root = makeTree(t, WORKSPACE_SHAPED);
  assert.deepEqual(repoLockfiles(root), ['package-lock.json']);
  // The per-package paths the export's code used to spell out do not exist — and are never invented.
  const dir = path.join(root, WS_CTM_DIR);
  assert.deepEqual(lockfilesFor(root, dir), ['package-lock.json']);
  assert.equal(repoLockfiles(root).some((rel) => rel.startsWith(`${WS_ROOT}/`)), false);
});

test('lockfilesFor: the package lockfile first, then the root one; a directory outside the tree adds none', (t) => {
  const root = makeTree(t, TOOLS_SHAPED);
  assert.deepEqual(lockfilesFor(root, path.join(root, CTM_DIR)), [
    lockOf(CTM_DIR),
    'package-lock.json',
  ]);
  assert.deepEqual(lockfilesFor(root, path.join(root, AGENT_DIR)), [
    lockOf(AGENT_DIR),
    'package-lock.json',
  ]);
  // The root package's own lockfile IS the root lockfile — never `<root>/package-lock.json` again.
  assert.deepEqual(lockfilesFor(root, root), ['package-lock.json']);
  // `packages/shared/` has no lockfile of its own, so only the root one governs it.
  assert.deepEqual(lockfilesFor(root, path.join(root, SHARED_DIR)), ['package-lock.json']);
  // A directory outside the tree (an installed slot, a sibling checkout) has no repo-relative lockfile.
  assert.deepEqual(lockfilesFor(root, path.join(root, '..', 'somewhere-else')), ['package-lock.json']);
});

test('lockfilesFor: missing lockfiles are omitted, never reported as present', (t) => {
  const noRootLock = makeTree(t, {
    'package.json': '{"name":"memda"}',
    [`${CTM_DIR}/package.json`]: JSON.stringify({ name: CTM_DIR }),
    [lockOf(CTM_DIR)]: '{}',
  });
  assert.deepEqual(repoLockfiles(noRootLock), [lockOf(CTM_DIR)]);
  assert.deepEqual(lockfilesFor(noRootLock, path.join(noRootLock, CTM_DIR)), [lockOf(CTM_DIR)]);
  assert.deepEqual(lockfilesFor(noRootLock, noRootLock), []);

  const noPackageLock = makeTree(t, {
    'package.json': '{"name":"memda"}',
    'package-lock.json': '{}',
    [`${CTM_DIR}/package.json`]: JSON.stringify({ name: CTM_DIR }),
  });
  assert.deepEqual(repoLockfiles(noPackageLock), ['package-lock.json']);
  assert.deepEqual(lockfilesFor(noPackageLock, path.join(noPackageLock, CTM_DIR)), ['package-lock.json']);

  // A workspace tree whose root lockfile is missing has no lockfile at all.
  const workspaceNoRootLock = makeTree(t, {
    'package.json': `{"workspaces":["${WS_ROOT}/*"]}`,
    [`${WS_CTM_DIR}/package.json`]: '{"name":"@memda/ctm"}',
  });
  assert.deepEqual(repoLockfiles(workspaceNoRootLock), []);
  assert.deepEqual(lockfilesFor(workspaceNoRootLock, path.join(workspaceNoRootLock, WS_CTM_DIR)), []);
});

test('governedDirs: a workspace root lockfile governs every workspace package; otherwise one directory each', (t) => {
  const tools = makeTree(t, TOOLS_SHAPED);
  // In a non-workspace tree the root lockfile governs the repo root alone — not the packages under it.
  assert.deepEqual(governedDirs(tools, 'package-lock.json'), ['']);
  assert.deepEqual(governedDirs(tools, lockOf(CTM_DIR)), [CTM_DIR]);
  assert.deepEqual(governedDirs(tools, lockOf(AGENT_DIR)), [AGENT_DIR]);
  assert.deepEqual(governedDirs(tools, ''), []);

  const workspace = makeTree(t, WORKSPACE_SHAPED);
  // Resolved by LISTING `packages/`, so `packages/tools` (no manifest) is not a governed dir.
  assert.deepEqual(governedDirs(workspace, 'package-lock.json'), [WS_AGENT_DIR, WS_CTM_DIR].sort());
  // A workspace tree that somehow kept a nested lockfile still governs only its own directory.
  assert.deepEqual(governedDirs(workspace, lockOf(WS_CTM_DIR)), [WS_CTM_DIR]);
});

test('governedDirs: a literal workspace pattern names a directory without a glob', (t) => {
  const root = makeTree(t, {
    'package.json': `{"workspaces":["${WS_ROOT}/*","vendored"]}`,
    'package-lock.json': '{}',
    [`${WS_CTM_DIR}/package.json`]: '{"name":"@memda/ctm"}',
    'vendored/package.json': '{"name":"vendored"}',
  });
  assert.deepEqual(governedDirs(root, 'package-lock.json'), [WS_CTM_DIR, 'vendored']);
});

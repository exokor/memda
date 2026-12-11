'use strict';

// ── the repository layout ───────────────────────────────────────────────────
// A project's directory is DERIVED from the tree, never hardcoded. The OSS export
// moves packages/ctm/ -> packages/ctm/ and packages/agent/ -> packages/agent/
// (the export's path map), so a literal directory name is true in one
// tree and stale in the other -- and the brand rename spells the memda project
// `memda` in the export. The one table below resolves a workspace directory to its
// project id by the directory's own package.json `name`; NAME_TO_PROJECT carries
// every spelling of every package name -- and of every workspace directory that
// holds one -- in both trees. The planner (tools/test-plan.js)
// and every plan reader (tools/test-plan-consumer.js) require THIS module, so no
// second copy of the layout can drift.
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

// The legacy CTM directory name (when a legacy brand is configured) comes from the ONE legacy
// source, never a literal here. A copied fixture that carries no shared workspace falls back to
// the export's own directory name -- the only one a public tree has.
const CTM_DIR_CANDIDATES = (() => {
  try { return require('@memda/shared/repo-root').CTM_DIR_CANDIDATES; }
  catch { return ['packages/ctm']; /* expected: a copied fixture carries no shared package */ }
})();

// package name (or directory name) -> project id. Written as a pair LIST rather than an
// object literal on purpose: the export's brand rename collapses the spellings of one
// brand onto one name (memda/memda/memda -> memda), and a Map built from a list keeps
// the last of those identical pairs, where a renamed object literal would carry duplicate
// keys. Both trees therefore read the same table without a build-specific shape.
// The export also spells each project by its WORKSPACE DIRECTORY (`packages/ctm`,
// `packages/agent`), which is neither a package name nor a first-level directory name. A tree that
// declares no `workspaces` -- a test fixture, or the export's own shape before its root manifest is
// read -- is classified by directory name alone (resolveLayout's fallback below), so the table has
// to carry those spellings too or a `packages/ctm`-shaped fixture resolves to no CTM project at
// all. Harmless in a tree that keeps the directories at the root: a name that is not a directory
// here simply never matches.
const NAME_TO_PROJECT = new Map([
  [CTM_DIR_CANDIDATES[0], 'ctm'],
  ['packages/ctm', 'ctm'],
  ['@memda/ctm', 'ctm'],
  ['memda', 'memda'],
  ['memda', 'memda'],
  ['memda', 'memda'],
  ['packages/agent', 'memda'],
  ['@memda/agent', 'memda'],
  ['create-memda', 'create-memda'],
  ['create-memda', 'create-memda'],
  ['@memda/installer', 'create-memda'],
  ['packages/installer', 'create-memda'],
  ['ctm-relay', 'ctm-relay'],
  ['shared', 'shared-storage'],
  ['@memda/shared', 'shared-storage'],
  // The export's workspace spelling of the same package: tools keeps one copy at `packages/shared/`
  // (memda requires it directly, with no packages/agent/shared/ duplicate),
  // the export re-spells it as `packages/shared/**` (the export's path map), which the
  // declared branch resolves by manifest name and a manifest-less fixture needs as a directory spelling.
  ['packages/shared', 'shared-storage'],
  // The data migrator: its own DIRECTORY here, a package of its own. It is a project of THIS tree
  // only. The export re-spells `packages/installer/**` as `packages/installer/**` and brand-renames that
  // package's name to `create-memda`, which the create-memda rows above
  // already claim -- so the export keeps classifying the installer as `create-memda`, whose lane
  // runs its suite, and no `installer` project exists there (buildProjects skips a project this
  // tree does not carry, exactly as it skips the relay). Both trees therefore run the migrator's
  // tests; only this one needs the extra project, because `packages/installer/` here is a DIFFERENT
  // package and never reaches `packages/installer/`.
  ['installer', 'installer'],
  // The self-hosted relay PLUGIN: a workspace of its own under `plugins/`, and -- like `installer`
  // above -- a project of THIS tree only. The export carries `plugins/relay/**` to no destination, so
  // `projectDirs()` reports this project as not-exported and the export's own gate-phase planner prunes
  // its phase name, its `project_phase_command` arm and its owner-loop entries on the way out. The key is the
  // DIRECTORY PATH, not a package name: `resolveLayout`'s non-declared branch matches directory
  // names (`fs.statSync(root, name)`), and one directory belongs to one project (`taken`), which is
  // why this is a new id rather than a second directory for `ctm-relay`.
  ['plugins/relay', 'relay-plugin'],
]);

function readPackageJson(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null; // no manifest, or an unparseable one: the directory is not a workspace
  }
}

// The workspace directories of `root`: the root manifest's `workspaces` globs (the
// export's shape -- ["packages/*"]) or, when there is no `workspaces` (tools), every
// first-level directory that carries a package.json. `declared` says which of the two
// shapes this tree is, because only the declared one is one-directory-per-package.
function workspaceDirectories(root) {
  const dirs = [];
  const manifest = readPackageJson(root) || {};
  const workspaces = manifest.workspaces;
  const patterns = Array.isArray(workspaces) ? workspaces
    : (workspaces && Array.isArray(workspaces.packages) ? workspaces.packages : []);
  const add = (rel) => { if (readPackageJson(path.join(root, rel))) dirs.push(rel); };
  if (patterns.length) {
    for (const pattern of patterns) {
      if (typeof pattern !== 'string' || pattern.length === 0) continue;
      if (!pattern.endsWith('/*')) {
        add(pattern.endsWith('/') ? pattern.slice(0, -1) : pattern);
        continue;
      }
      const base = pattern.slice(0, -2);
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(root, base), { withFileTypes: true });
      } catch {
        continue; // a workspace root that is not there names no directory
      }
      for (const entry of entries) if (entry.isDirectory()) add(`${base}/${entry.name}`);
    }
  } else {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) if (entry.isDirectory()) add(entry.name);
  }
  return { dirs, declared: patterns.length > 0 };
}

// The layout table: workspace directory -> project id, for the tree rooted at `root`.
function resolveLayout(root = REPO_ROOT) {
  const { dirs, declared } = workspaceDirectories(root);
  const claims = [];
  for (const dir of dirs) {
    const manifest = readPackageJson(path.join(root, dir)) || {};
    const project = NAME_TO_PROJECT.get(manifest.name) || NAME_TO_PROJECT.get(path.basename(dir));
    if (project) claims.push({ dir, project });
  }
  // A tree that DECLARES its workspaces (the export: ["packages/*"]) lists one directory
  // per package, so it is taken as written.
  if (declared) return new Map(claims.map(({ dir, project }) => [dir, project]));
  // This repo declares none. The planner has always classified it by DIRECTORY NAME
  // (packages/ctm/, packages/agent/, packages/installer/, ctm-relay/, packages/shared/), whether or not the
  // directory carries a package.json -- the gate's own fixture trees carry none -- so the
  // table is the directory names from NAME_TO_PROJECT that exist here, first one per
  // project. That set includes the export's workspace spellings (packages/ctm, packages/agent),
  // because a package.json-less fixture of the destination's shape carries no root manifest for
  // the declared branch above to read and would otherwise resolve to no project at all. A
  // directory that only borrows another project's package name (packages/installer/ ships as
  // `create-memda`) is classified by its OWN directory name (`installer`): this branch matches
  // directory names only, so a manifest that names another project's package cannot re-spell the
  // directory. The borrowed name matters only in the declared branch above, which reads manifests.
  const table = new Map();
  const taken = new Set();
  for (const [name, project] of NAME_TO_PROJECT) {
    if (name.startsWith('@') || taken.has(project)) continue;
    let isDir = false;
    try { isDir = fs.statSync(path.join(root, name)).isDirectory(); } catch { isDir = false; } // expected: an absent directory names no project
    if (!isDir) continue;
    table.set(name, project);
    taken.add(project);
  }
  return table;
}

const LAYOUTS = new Map();
function layoutFor(root = REPO_ROOT) {
  const key = path.resolve(root);
  let table = LAYOUTS.get(key);
  if (!table) {
    table = resolveLayout(key);
    LAYOUTS.set(key, table);
  }
  return table;
}

// The workspace directory that owns `file`, or null when the file belongs to the
// repository root. The longest match wins, so a workspace nested in another one is
// never shadowed by its parent.
function owningDirectory(file, table) {
  let best = null;
  for (const dir of table.keys()) {
    if ((file === dir || file.startsWith(`${dir}/`)) && (best === null || dir.length > best.length)) best = dir;
  }
  return best;
}

function isRenderingPath(file, table) {
  const dir = owningDirectory(file, table);
  return dir !== null && table.get(dir) === 'ctm' && file.startsWith(`${dir}/tests/rendering/`);
}

// Mirrors tools/test-plan.js#projectFor without loading the planner or graph.
function projectFor(file, table = layoutFor()) {
  if (isRenderingPath(file, table) && file.endsWith('.spec.js')) return 'browser';
  const dir = owningDirectory(file, table);
  if (dir !== null) return table.get(dir);
  if (/^(shared|storage)\//.test(file)) return 'shared-storage';
  return 'root';
}

// Mirrors tools/test-plan.js#componentFor, which is intentionally broader than projectFor:
// rendering helpers and specs can own a browser component without being browser test rows.
function componentFor(file, table = layoutFor()) {
  return isRenderingPath(file, table) && !file.endsWith('.test.js') ? 'browser' : projectFor(file, table);
}

// The project id of a path in the tree rooted at `root` -- the single classification
// entry point for callers that hold a root rather than an already-resolved table.
function projectOf(file, root = REPO_ROOT) {
  return projectFor(file, layoutFor(root));
}

// The npm lockfile of each project this tree carries: `<project directory>/package-lock.json` -> its
// project id. The DIRECTORY comes from the layout table, so the export's `packages/ctm/package-lock.json`
// and this checkout's own spelling are the same entry and neither is ever written down here.
//
// Layout-derived, never existence-derived: an entry is an answer about a PATH, not about the tree, so a
// lockfile DELETED in a change set is still classified (a deletion is a change like any other), and the
// mapping stays honest for every path the layout names even in a tree that keeps no such file. A tree
// that declares workspaces (the OSS export) hoists every install into ONE root lockfile, so nothing
// under these paths ever changes there -- the root lockfile is the whole story for that tree, and no
// caller may read this map as "this tree only has these files".
//
// The ROOT lockfile is deliberately absent: it is not one project's install. In a tree that declares
// workspaces it backs every workspace at once, so no single project id answers for it and callers
// must not narrow on it (tools/test-plan.js keeps it in GATE_INFRASTRUCTURE_PATHS).
function projectLockfiles(root = REPO_ROOT) {
  const lockfiles = new Map();
  for (const [project, dir] of Object.entries(projectDirs(root))) lockfiles.set(`${dir}/package-lock.json`, project);
  return lockfiles;
}

// The project ids this repository knows, in the planner's canonical order. A directory
// name is never written here: each id's directory comes from the layout table above, so
// the export and a legacy checkout resolve the CTM project through the same entry. `root`
// and `browser` are deliberately absent -- neither is a workspace package.
// `installer` is this tree's own extra project (the export's installer IS its create-memda
// project); it is listed here so a tree that carries the directory resolves it, and is
// simply absent from a tree that does not. `relay-plugin` is the same shape: the relay PLUGIN
// (`plugins/relay`) is this tree's own project, whose directory the export does not carry at all
// (the export carries it to no destination), so a destination tree simply never resolves the id.
const PROJECT_IDS = Object.freeze(['shared-storage', 'ctm', 'memda', 'create-memda', 'ctm-relay', 'installer', 'relay-plugin']);

// project id -> workspace directory: the inverse of the layout table. A project this
// tree does not carry is simply missing from the result (the caller's own table decides
// whether that is legal). Deterministic: directories are visited in sorted order, so a
// tree that somehow carries two directories for one project still resolves the same way
// on every run.
function projectDirs(root = REPO_ROOT) {
  const table = layoutFor(root);
  const dirs = {};
  for (const dir of [...table.keys()].sort()) {
    const project = table.get(dir);
    if (!(project in dirs)) dirs[project] = dir;
  }
  const ordered = {};
  for (const id of PROJECT_IDS) if (id in dirs) ordered[id] = dirs[id];
  return ordered;
}

module.exports = {
  REPO_ROOT, NAME_TO_PROJECT, readPackageJson, workspaceDirectories, resolveLayout, layoutFor,
  owningDirectory, isRenderingPath, projectFor, componentFor, projectOf, projectDirs, projectLockfiles,
};

'use strict';

// The INSTALLED layout must let a forked brain-owner worker resolve the workspace packages.
//
// The export (its routing registry, destination `oss`) turns the worker's cross-package relative
// requires into package names -- `../../shared/network/external-network-guard` and
// `../shared/sqlite-write-lock` both become `@memda/shared/...` -- so the exported worker only loads
// when that package resolves from its own directory. A canary that booted the export WITHOUT the
// workspace install (`npm ci` at the repo root, which is what the installer runs) died with
// MODULE_NOT_FOUND on line 3; the worker is forked with stderr ignored, so the parent logged only
// `Brain owner worker exited with code 1`.
//
// This test installs nothing: it builds a synthetic install of the same SHAPE (a workspace root whose
// node_modules links the exported packages, which is where `npm ci` puts them) and forks the worker
// with the install's own spelling. Both directions are asserted: with the workspace links the worker
// starts; without them it dies on the package name -- the canary's symptom. The directories and
// package names are derived (tools/lib-repo-layout.js projectDirs + the workspace manifests), so this
// file spells no layout of its own and reads the same in tools and in the export.
//
// `// @test-inputs: ../workers/brain-owner-worker.js ../workers/brain-owner-custom-calls.js ../../../tools/lib-repo-layout.js`

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');

const { projectDirs } = require('../../../tools/lib-repo-layout');

const TOOLS_ROOT = path.resolve(__dirname, '..', '..', '..');
const AGENT_SOURCE = path.resolve(__dirname, '..');
const PROJECT_DIRS = projectDirs(TOOLS_ROOT);
// The agent's own directory is where this file lives -- never a literal, so the export's
// `packages/agent` reads the same as tools' directory name here.
const AGENT_DIR = path.relative(TOOLS_ROOT, AGENT_SOURCE).split(path.sep).join('/');
const SHARED_DIR = PROJECT_DIRS['shared-storage'];
const REAL_WORKER = path.join(AGENT_SOURCE, 'workers', 'brain-owner-worker.js');
const BOOT_TIMEOUT_MS = 60 * 1000;

function manifestName(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
}

const AGENT_PACKAGE = manifestName(path.join(TOOLS_ROOT, AGENT_DIR));
const SHARED_PACKAGE = manifestName(path.join(TOOLS_ROOT, SHARED_DIR));
// The worker reads its own brand's variable names (`MEMDA_*` here, `MEMDA_*` in the export, which
// renames the prefix with the rest of the file): taken from the agent manifest's own name.
const ENV_PREFIX = AGENT_PACKAGE.replace(/^@/, '').split('/')[0].replace(/-/g, '_').toUpperCase();
const WORKER_DIR = path.posix.dirname(path.relative(TOOLS_ROOT, REAL_WORKER).split(path.sep).join('/'));
const GUARD_SUBPATH = 'network/external-network-guard';

function escapeSpecifier(specifier) {
  return specifier.replace(/[/@]/g, (c) => `\\${c}`);
}

// The two repository-relative names of the ONE shared workspace: the tree's own `packages/shared/`, and the
// agent's nested copy of it (the export routing registry maps both to the export's packages/shared).
const SHARED_PREFIXES = [`${SHARED_DIR}/`, `${AGENT_DIR}/${SHARED_DIR}/`];

// A relative require specifier is CROSS-PACKAGE when the path it resolves to -- from the worker's own
// directory -- lands in the shared workspace. The INSTALL must carry none of them: it spells them as
// the workspace package name instead. This is a property of the SOURCE spellings, so it asks the same
// question in both layouts: tools spells them relatively (`../../shared/...`, `../shared/...`) and the
// export's destination already spells them as package names, where this finds nothing to rewrite.
function relativeCrossPackageRequires(source) {
  const found = [];
  for (const match of source.matchAll(/require\((?:'|")(\.{1,2}\/[^'"]+)(?:'|")\)/g)) {
    const target = path.posix.normalize(path.posix.join(WORKER_DIR, match[1]));
    if (SHARED_PREFIXES.some((prefix) => target.startsWith(prefix))) found.push(match[1]);
  }
  return found;
}

// The worker as the INSTALL carries it: every relative require that leaves the agent's own workspace
// is spelled as the workspace package name there (routing.json pathMap/packageNames -- `memda/shared`
// and the root `packages/shared/` are ONE workspace, packages/shared, in the export). A specifier that stays
// inside the agent package keeps its relative spelling, which is what the export leaves alone. A
// source that already spells its cross-package requires as package names has nothing to rewrite here,
// so the result is byte-identical to the source -- an equality that is the expected outcome, never a
// failure.
function installedWorkerSource() {
  return fs.readFileSync(REAL_WORKER, 'utf8').replace(/require\((?:'|")(\.{1,2}\/[^'"]+)(?:'|")\)/g, (all, specifier) => {
    const target = path.posix.normalize(path.posix.join(WORKER_DIR, specifier));
    const sharedEdge = SHARED_PREFIXES.find((prefix) => target.startsWith(prefix));
    if (!sharedEdge) return all;
    return `require('${SHARED_PACKAGE}/${target.slice(sharedEdge.length)}')`;
  });
}

function linkDir(target, link) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, 'dir');
}

function linkEntry(target, link) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link);
}

// The exported shared package is the UNION of the tree's two shared directories (routing.json maps
// both the root `packages/shared/` and the agent's own `packages/shared/` to packages/shared/): the install has one
// package directory holding every file either of them carries.
function linkSharedPackage(sourceDirs, packageDir) {
  fs.mkdirSync(packageDir, { recursive: true });
  for (const source of sourceDirs) {
    if (!fs.existsSync(source)) continue;
    for (const entry of fs.readdirSync(source)) {
      const link = path.join(packageDir, entry);
      if (fs.existsSync(link)) continue;
      linkEntry(path.join(source, entry), link);
    }
  }
}

function workspaceLink(root, projectDir) {
  return path.join(root, 'node_modules', ...manifestName(path.join(TOOLS_ROOT, projectDir)).split('/'));
}

// One entry of `<dir>/node_modules`, `@scope/name` handled at its own level, linked into the
// install's hoisted node_modules the way `npm ci` hoists it.
function linkPackageTree(fromModules, toModules) {
  fs.mkdirSync(toModules, { recursive: true });
  for (const entry of fs.readdirSync(fromModules)) {
    if (entry.startsWith('.')) continue;
    const from = path.join(fromModules, entry);
    if (!fs.statSync(from).isDirectory()) continue;
    if (entry.startsWith('@')) {
      fs.mkdirSync(path.join(toModules, entry), { recursive: true });
      for (const scoped of fs.readdirSync(from)) linkDir(path.join(from, scoped), path.join(toModules, entry, scoped));
      continue;
    }
    linkDir(from, path.join(toModules, entry));
  }
}

// A synthetic install: a workspace root whose node_modules carries the workspace packages, exactly
// where `npm ci` at the repo root puts them. Each package directory is the tree's own, so the
// worker's neighbours resolve as they do in a real install.
function makeSyntheticInstall(t, { workspaceLinks = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-installed-worker-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({ name: 'memda', private: true, workspaces: ['packages/*'] }, null, 2)}\n`);

  const agentDir = path.join(root, AGENT_DIR);
  fs.mkdirSync(path.join(agentDir, 'workers'), { recursive: true });
  for (const entry of fs.readdirSync(AGENT_SOURCE)) {
    if (entry === 'workers' || entry === 'node_modules') continue;
    linkDir(path.join(AGENT_SOURCE, entry), path.join(agentDir, entry));
  }
  fs.writeFileSync(path.join(agentDir, 'workers', 'brain-owner-worker.js'), installedWorkerSource());
  // The worker's CUSTOM_BRAIN_CALLS table now lives in this sibling module, so the synthetic
  // install needs it beside the worker text for its relative require to resolve.
  fs.copyFileSync(
    path.join(AGENT_SOURCE, 'workers', 'brain-owner-custom-calls.js'),
    path.join(agentDir, 'workers', 'brain-owner-custom-calls.js'),
  );
  linkSharedPackage([path.join(TOOLS_ROOT, SHARED_DIR), path.join(AGENT_SOURCE, SHARED_DIR)], path.join(root, SHARED_DIR));

  if (workspaceLinks) {
    linkDir(path.join(root, SHARED_DIR), workspaceLink(root, SHARED_DIR));
    linkDir(agentDir, workspaceLink(root, AGENT_DIR));
  }
  // The install's hoisted dependencies, under the workspace links. The directory is PROBED, never
  // read as the agent package's own unconditionally: tools installs its projects one by one, so the
  // agent keeps its own `<agent>/node_modules`, while the OSS export is ONE npm workspace whose
  // dependencies hoist to the repository ROOT -- `packages/agent/node_modules` does not exist there,
  // and reading it threw ENOENT. A tree with no install of its own hoists nothing:
  // the worker's own requires resolve through the workspace links this test builds above, and every
  // relative require lands on a real file of the tree, which resolves this layout's node_modules
  // itself.
  const hoistedModules = path.join(AGENT_SOURCE, 'node_modules');
  if (fs.existsSync(hoistedModules)) linkPackageTree(hoistedModules, path.join(root, 'node_modules'));
  return { root, agentDir };
}

// The fork the client performs (lib/brain-owner-worker-client.js `_spawnOwnerProcess`): worker path,
// the package directory as cwd, the owner env shape, JSON IPC -- and stderr piped, so the caller can
// see why a worker that never posts `ready` died.
function forkWorkerLikeClient(agentDir, dbDir) {
  const child = fork(path.join(agentDir, 'workers', 'brain-owner-worker.js'), [], {
    cwd: agentDir,
    env: {
      HOME: dbDir,
      PATH: process.env.PATH || '',
      TMPDIR: os.tmpdir(),
      [`${ENV_PREFIX}_PROCESS_ROLE`]: 'brain-owner-worker',
      [`${ENV_PREFIX}_DATA_DIR`]: dbDir,
      [`${ENV_PREFIX}_BRAIN_OWNER_DB_PATH`]: path.join(dbDir, 'brain.db'),
      [`${ENV_PREFIX}_BRAIN_OWNER_INIT_DB`]: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'json',
  });
  const outcome = new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    const finish = (verdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ verdict, stderr });
    };
    const timer = setTimeout(() => finish('timeout'), BOOT_TIMEOUT_MS);
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('message', (msg) => {
      if (msg && msg.type === 'ready') finish('ready');
      else if (msg && msg.type === 'fatal') { stderr += `fatal: ${msg.message || ''}\n`; finish('fatal'); }
    });
    child.on('error', (error) => { stderr += String(error.message || error); });
    child.on('exit', (code) => finish(`exit:${code}`));
  });
  return {
    outcome,
    stop() {
      try { child.kill('SIGKILL'); } catch { /* expected: the child may already have exited — nothing left to kill */ }
    },
  };
}

async function forkInInstall(t, { workspaceLinks }) {
  const { agentDir } = makeSyntheticInstall(t, { workspaceLinks });
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-installed-worker-db-'));
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));
  const worker = forkWorkerLikeClient(agentDir, dbDir);
  t.after(() => worker.stop());
  return worker.outcome;
}

test('a forked brain-owner worker resolves the workspace packages in the installed layout', async (t) => {
  const toolsSource = fs.readFileSync(REAL_WORKER, 'utf8');
  const installedSource = installedWorkerSource();
  // The requirement is RESOLUTION, not a textual difference: the install text must name the shared
  // workspace package and must carry no relative cross-package require. The source spellings are the
  // tree's own business -- tools spells them relatively and this rewrites them; the export's
  // destination already spells them as package names, so its install text EQUALS the source. That
  // equality is the expected outcome there, never a failure.
  assert.match(toolsSource, /require\((?:'|")(?:[^'"]*\/)?external-network-guard(?:'|")\)/, 'the worker arms the shared external-network guard');
  assert.deepEqual(relativeCrossPackageRequires(installedSource), [], 'the installed worker spells every cross-package require as the shared package name');
  assert.match(installedSource, new RegExp(`require\\('${escapeSpecifier(SHARED_PACKAGE)}/${GUARD_SUBPATH}'\\)`), 'the installed worker requires the shared package by name');

  const result = await forkInInstall(t, { workspaceLinks: true });
  assert.equal(result.verdict, 'ready', `the forked worker did not start (${result.verdict}): ${result.stderr.trim()}`);
});

test('without the workspace links the same fork dies on the package name (the canary symptom)', async (t) => {
  const result = await forkInInstall(t, { workspaceLinks: false });
  assert.equal(result.verdict, 'exit:1', `expected a failed boot, got ${result.verdict}`);
  assert.match(result.stderr, new RegExp(`Cannot find module '[^']*${escapeSpecifier(SHARED_PACKAGE)}/${GUARD_SUBPATH}'`));
});

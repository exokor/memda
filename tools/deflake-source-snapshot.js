#!/usr/bin/env node
'use strict';

// One deflake campaign's source boundary, using the staged-hook worktree pattern.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('./git-test-env');
const { ChildProcessRegistry, spawnDetachedWithSignalForwarding, digestFiles, PARENT_PROCESS_REGISTRY_ENV, sampleProcessGroupTree } = require('./test-process-launcher');
const { descendantState, MAX_DEPTH } = require('./test-process-registry');
const { processStart } = require('./test-broker-context');
const { assertSourceLinkBoundary } = require('./source-link-boundary');

// The default 1 MiB maxBuffer is smaller than this repo's own `ls-files --stage -z` /
// `ls-tree -r -z` listings, which a campaign reads whole; an ENOBUFS here refused every
// evidence run once the tracked tree crossed it.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
// The local source pin's fixed namespace, one object-identity shape (SHA-1 or SHA-256 width)
// and the two PER-OPERATION Git controls every new availability read carries. They are
// environment values for one subprocess, never global configuration, a user flag or a new
// dependency -- `git()` itself and everything it inherits are unchanged.
// The claim itself lives in its own module (and its own process): the namespace, the object
// shape and the per-operation controls are defined once there and imported here, and the
// require is static so the planner's import graph and the result cache's closure see it.
const { claimSourcePin, SOURCE_PIN_REF_PREFIX, SOURCE_PIN_OBJECT_RE, SOURCE_PIN_GIT_ENV } = require('./deflake-source-pin');
const SOURCE_PIN_FIELDS = Object.freeze(['kind', 'ref', 'commit', 'tree']);
function git(root, args, extraEnv = {}, options = {}) {
  const output = execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], {
    env: { ...sanitizedGitEnv(), ...extraEnv }, encoding: options.binary ? null : 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER,
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  return options.binary ? output : output.trim();
}
function digest(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function inside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function assertSnapshotSelectedTest(record) {
  const project=path.join(record.snapshotRoot,record.project);
  const selected=fs.realpathSync(path.join(record.snapshotRoot,record.selectedFile));
  if(fs.realpathSync(project)!==project||!inside(project,selected)||!fs.statSync(selected).isFile())throw new Error('selected test escapes the materialized snapshot project or is not a regular file');
}
function assertSnapshotSourceLinks(record) {
  const entries = git(record.snapshotRoot, ['ls-tree', '-r', '-z', record.sourceTree]).split('\0').filter(Boolean);
  for (const entry of entries) {
    const separator = entry.indexOf('\t');
    if (entry.slice(0, separator).startsWith('120000 ')) assertSourceLinkBoundary(record.snapshotRoot, entry.slice(separator + 1));
  }
}
function sourceTree(root, recordRoot, excluded = []) {
  const index = path.join(recordRoot, `index-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    git(root, ['read-tree', 'HEAD'], env);
    // Official ls-files --stage -z / update-index -z --index-info format:
    // mode SP object SP stage TAB path NUL. Import only path/blob identity,
    // never the caller's stat cache or assume-unchanged/skip-worktree bits.
    // HEAD seeding also keeps paths staged for deletion but still present on disk.
    const staged = git(root, ['ls-files', '--stage', '-z'], {}, { binary: true });
    for (let offset = 0; offset < staged.length;) {
      const end = staged.indexOf(0, offset);
      const tab = staged.indexOf(9, offset);
      if (end < 0 || tab < offset || tab >= end || tab + 1 === end) throw new Error('invalid real-index record');
      const metadata = staged.subarray(offset, tab).toString('ascii');
      if (!/^(?:100644|100755|120000) [a-f0-9]{40}(?:[a-f0-9]{24})? 0$/.test(metadata)) throw new Error('unmerged or unsupported real-index entry; source snapshot refused');
      offset = end + 1;
    }
    if (staged.length) git(root, ['update-index', '--replace', '-z', '--index-info'], env, { input: staged });
    const addExclusions = excluded.filter((file) => {
      try {
        git(root, ['check-ignore', '--no-index', '--', file]);
        return false; // Already ignored; explicit pathspecs would make git add refuse it.
      } catch (error) {
        if (error.status === 1 && !error.signal) return true; // Expected: this exact owned input is not ignored.
        throw error;
      }
    });
    git(root, ['-c', 'core.filemode=true', 'add', '-A', '--', '.', ...addExclusions.map((file) => `:(top,exclude,literal)${file}`)], env);
    // An excluded newly allocated file may be present in HEAD but deleted in the
    // captured disk tree. Remove only that exact owned path from this temp index.
    for (const file of excluded) git(root, ['--literal-pathspecs', 'rm', '--cached', '-f', '--ignore-unmatch', '--', file], env);
    return git(root, ['write-tree'], env);
  } finally {
    for (const file of [index, `${index}.lock`]) if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}
// The ROOT-run red `source drift: snapshot runtime/dependency provenance changed` came from
// digesting the borrowed installation's own npm bookkeeping lock (`<installedRoot>/.package-lock.json`).
// That file is not the tested source: every checkout reaches the one shared install through a symlink,
// and npm REWRITES the hidden lock on any install/ci/prune/dedupe run anywhere in that checkout -- a
// concurrent session's run therefore read as source drift and blocked the campaign, intermittently and
// under load, while the campaign's own tree hash still matched. The tested source's lockfile is still
// digested (`sourceLockSha256` below, from the tree itself) and every declared dependency's installed
// manifest is still digested (`packages[].installedManifestSha256`), so a real source or dependency
// change is still refused; only npm's private, host-shared bookkeeping left the evidence contract.
function toolchain(root) {
  const binary = fs.realpathSync(process.execPath);
  // npm workspaces install into ONE root lockfile: an OSS-export workspace that carries its own
  // node_modules but no package-lock.json declares `workspaces: ["packages/*"]` and hoists, so its
  // declaration/lock evidence lives in the ROOT lock's `packages[<sub>]` entry and its installed
  // dependencies resolve from its own node_modules first, then the hoisted root node_modules. Read
  // the root lock once; a sub that ships an own lock still wins, exactly as before.
  const rootLockFile = path.join(root, 'package-lock.json');
  const rootLock = fs.existsSync(rootLockFile) ? JSON.parse(fs.readFileSync(rootLockFile, 'utf8')) : null;
  const rootModules = path.join(root, 'node_modules');
  const installations = installationSubs(root).map((sub) => {
    const modules = path.join(root, sub, 'node_modules');
    const manifest = path.join(root, sub, 'package.json');
    const lockFile = path.join(root, sub, 'package-lock.json');
    const sourceManifestSha256 = fs.existsSync(manifest) ? digest(manifest) : null;
    const sourceLockSha256 = fs.existsSync(lockFile) ? digest(lockFile) : null;
    if (!fs.existsSync(modules)) return { sub, installedRoot: null, sourceManifestSha256, sourceLockSha256, packages: [] };
    const installedRoot = fs.realpathSync(modules);
    const declaration = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : {};
    // The declaration/lock evidence for this sub: its own lock, or -- for a single-root npm
    // workspace whose sub ships no lock of its own -- the root lock's `packages[<sub>]` entry.
    const ownLock = fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf8')) : null;
    const workspaceEntry = !ownLock && sub !== '' ? (rootLock?.packages?.[sub] || null) : null;
    const declaredLock = ownLock ? ownLock.packages?.[''] : workspaceEntry;
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      if (Object.keys(declaration[group] || {}).length) {
        const ordered = (value) => Object.entries(value || {}).sort(([a], [b]) => a.localeCompare(b));
        same(ordered(declaredLock?.[group]), ordered(declaration[group]), `${sub || 'root'} declaration/lock ${group}`);
      }
    }
    // The lock entries version checks read: the sub's own lock, else the root lock, whose keys are
    // spelled relative to the repository root.
    const lockPackages = ownLock ? ownLock.packages : rootLock?.packages;
    const packages = Object.keys({ ...declaration.dependencies, ...declaration.devDependencies, ...declaration.optionalDependencies }).sort().map((name) => {
      // Resolve the installed manifest from this sub's own node_modules first, then the hoisted
      // root node_modules.
      const candidates = [path.join(installedRoot, name, 'package.json')];
      if (sub !== '') candidates.push(path.join(rootModules, name, 'package.json'));
      const packageManifest = candidates.find((candidate) => fs.existsSync(candidate));
      if (!packageManifest) {
        if (Object.hasOwn(declaration.optionalDependencies || {}, name)) return { name, installedManifestSha256: null, version: null };
        throw new Error(`installed dependency missing: ${sub || 'root'}/${name}`);
      }
      const installed = JSON.parse(fs.readFileSync(packageManifest, 'utf8'));
      // A `file:` dependency is locked as { resolved: '<path>', link: true } with no version; its version
      // lives on the lock's own entry for that path (npm lockfileVersion 3), so compare against that.
      // An own lock spells the key relative to the sub; the root lock spells it relative to the repo.
      const lockEntry = ownLock
        ? lockPackages?.[`node_modules/${name}`]
        : (lockPackages?.[`${sub}/node_modules/${name}`] || lockPackages?.[`node_modules/${name}`]);
      const expected = lockEntry?.link === true && typeof lockEntry.resolved === 'string'
        ? lockPackages[path.posix.normalize(lockEntry.resolved)]
        : lockEntry;
      if (!expected?.version || installed.version !== expected.version) throw new Error(`declared/installed dependency manifest mismatch: ${sub || 'root'}/${name}`);
      return { name, installedManifestSha256: digest(packageManifest), version: installed.version };
    });
    return { sub, installedRoot, sourceManifestSha256, sourceLockSha256, packages };
  });
  return { node: { binary, sha256: digest(binary), version: process.version, abi: process.versions.modules, platform: process.platform, arch: process.arch }, installations, dependencyScope: 'installed-package-manifest-provenance-only; full closure not yet proven' };
}
function same(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`source drift: ${label} changed`);
}
function allocateLog(directory, stem, stamp) {
  if (!/^[A-Za-z0-9._-]+$/.test(stem) || !/^\d{8}$/.test(stamp)) throw new Error('invalid evidence filename');
  for (let suffix = 0; suffix < 1000; suffix += 1) {
    const file = path.join(directory, `${stem}-${stamp}${suffix ? `-${suffix}` : ''}.log`);
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.closeSync(fd);
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('could not allocate exclusive evidence log after 1000 collisions');
}
function writeRecord(recordPath, record, first = false) {
  // Serialized once, before any effect: every later step publishes these exact bytes.
  const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
  if (first) {
    // Exclusive initial allocation: an occupied path is a collision, never adopted.
    fs.writeFileSync(recordPath, bytes, { mode: 0o600, flag: 'wx' });
    return;
  }
  const assertOwnedLeaf = () => {
    const leaf = fs.lstatSync(recordPath);
    if (!leaf.isFile() || leaf.isSymbolicLink() || leaf.uid !== process.getuid() || (leaf.mode & 0o777) !== 0o600) throw new Error('source record is not an owned private file');
  };
  assertOwnedLeaf();
  const temporary = path.join(path.dirname(recordPath), `.${path.basename(recordPath)}.${crypto.randomUUID()}.tmp`);
  let ownTemporary = false; // this call's exclusive create succeeded
  let created = null; // BigInt dev/ino of the leaf this call created, when readable
  let fd = null;
  let closeAttempted = false;
  const diagnostics = [];
  const removeOwnTemporary = () => {
    if (!ownTemporary) return; // this call created nothing at the temporary path
    ownTemporary = false; // one bounded cleanup attempt
    if (created === null) { diagnostics.push(new Error('owned record temporary identity unverified; retained')); return; }
    try {
      const current = fs.lstatSync(temporary, { bigint: true });
      // A replaced leaf is never this call's own temporary; the mismatch is retained,
      // never acted on, so foreign bytes survive an uncertain cleanup.
      if (current.dev !== created.dev || current.ino !== created.ino) { diagnostics.push(new Error('owned record temporary identity changed; retained')); return; }
      fs.unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') diagnostics.push(error);
    }
  };
  const abandon = (error) => {
    if (fd !== null && !closeAttempted) {
      closeAttempted = true; // an ambiguous close is never retried
      try { fs.closeSync(fd); } catch (closeError) { diagnostics.push(closeError); } // retained, never swallowed
    }
    removeOwnTemporary();
    // Literal message, primary first: no error property is read, so a hostile message
    // getter can never run here and can never replace the caller's own error.
    if (diagnostics.length) throw new AggregateError([error, ...diagnostics], 'record temporary cleanup failed');
    throw error;
  };
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    ownTemporary = true;
    created = fs.fstatSync(fd, { bigint: true });
    fs.writeFileSync(fd, bytes);
    closeAttempted = true;
    fs.closeSync(fd);
    fd = null;
    assertOwnedLeaf();
    // rename is the only old-complete/new-complete boundary: the published inode is
    // never written or truncated, so an already-open reader keeps its complete bytes.
    fs.renameSync(temporary, recordPath);
    ownTemporary = false; // published: no temporary remains for this call to clean
  } catch (error) {
    abandon(error);
  }
}
// ── the projects a campaign can run, and where they are in THIS tree ─────────
// A project's DIRECTORY is never fixed here: it is read from the tree's own layout table
// (tools/lib-repo-layout.js), because the OSS export moves packages/ctm/ to packages/ctm/
// and packages/agent/ to packages/agent/ under a brand rename. A literal directory name would be true in
// one tree and stale in the other, and every path this helper publishes -- the snapshot path, the
// evidence directory, the borrowed dependency tree -- has to name the directory that is really
// here.
//
// '.' is the repo ROOT tier (root-level tests/*.test.js and tests-integration/*.test.js).
// Every `path.join(root, project, ...)` below already resolves correctly for it --
// path.join(root, '.', 'tests', '.deflake') is <root>/tests/.deflake, path.join(project, rel) is
// rel, and the attempt cwd path.join(snapshotRoot, '.') is the snapshot root -- so the two named
// projects keep exactly their existing behaviour and only this allow-list grows.
//
// A fixture that copies this file without the repo's bin tree (tests/helpers/deflake-fixture.js)
// carries no layout table. There the historical fixed names ARE the fixture's own tree, so they
// stay as the fallback; no real checkout, in either layout, reaches it.
const LAYOUT_TABLE = path.join(__dirname, 'lib-repo-layout.js');
const layoutTable = fs.existsSync(LAYOUT_TABLE) ? require('./lib-repo-layout') : null;
// tools/deps-doctor.js owns this repository's ONE npm-workspaces expansion (`declaredLocalDeps`,
// `workspaceLocalDeps`) and the disposable-worktree materialization built on it
// (`planWorktreeDeps`/`materializeWorktreeDeps`), which has always bound an in-repo workspace member
// to the tree being materialized. The deflake snapshot is the SAME problem -- a `git
// worktree` checkout whose node_modules is BORROWED from the origin -- so it reuses that plan and
// this file never grows a second workspace-pattern expander.
//
// The require is existence-guarded for the same reason the layout table above is: a fixture that
// copies this file without the repo's bin tree (tests/helpers/deflake-fixture.js copies this script
// and its declared helpers, not the whole bin directory) has none beside it. A tree whose manifests
// declare no in-repo dependency has nothing to rebind, and the borrow stays wholesale there exactly
// as it always was (materializeDependencies below), so no fixture loses behaviour it had.
const DEPS_DOCTOR = path.join(__dirname, 'deps-doctor.js');
const depsDoctor = fs.existsSync(DEPS_DOCTOR) ? require('./deps-doctor') : null;
// The legacy CTM directory name (when a legacy brand is configured) comes from the ONE legacy
// source, never a literal here; a copied fixture with no shared package falls back to the export's
// own directory name.
const CTM_DIR_CANDIDATES = (() => {
  try { return require('@memda/shared/repo-root').CTM_DIR_CANDIDATES; }
  catch { return ['packages/ctm']; /* expected: a fixture copy carries no shared package */ }
})();
const FIXTURE_PROJECTS = [CTM_DIR_CANDIDATES[0], 'memda', '.'];
const FIXTURE_INSTALLATIONS = ['', 'packages/ctm', 'packages/agent', 'packages/shared', 'ctm-relay'];
// The installation dependencies are the repo root plus every workspace that carries one, in the
// layout's own spelling for this tree -- `create-memda` INCLUDED: it is a test tree like the others
// (the gate's own `create-memda-unit` phase, and the deps phase that checks it), and a snapshot's
// gate worlds borrow its install (tests/helpers/gate-native-counter-fixture.js symlinks
// `<create-memda>/node_modules`). A snapshot that left it unlinked built worlds whose nested gate
// FAILED `deps: create-memda missing jsonc-parser ...`, so no attempt could produce evidence.
// `relay-plugin` (plugins/relay) too: its node_modules is the only place its runtime package and ws
// resolve, so without it the in-tree workspace package failed to load and no plugin ingress socket bound
// (phone-access-e2e / phone-access-probes failed every deflake run, 13/13 green outside one).
const INSTALLATION_PROJECTS = ['ctm', 'memda', 'shared-storage', 'ctm-relay', 'create-memda', 'relay-plugin'];

// The projects a campaign may run in `root`, in the spelling this tree really uses (the project
// DIRECTORY relative to `root`: `packages/ctm`, `create-memda`, `plugins/relay`, and `.`
// for the repo root -- the same spelling tools/deflake.sh hands this helper as PROJECT_ID).
//
// The projects a campaign may run are EXACTLY the projects the gate runs tests for, and
// tools/lib-repo-layout.js#projectDirs is the one place that decides which those are -- DERIVED here,
// never a two-name list. The previous list was `[dirs.ctm, dirs['memda'], '.']`, which refused
// `create-memda` (and shared-storage, ctm-relay, installer, relay-plugin) even though tools/deflake.sh
// already resolves every one of them (:120-169) and every gate project needs evidence: a red in
// create-memda could be quarantined but never deflaked. Reading projectDirs keeps this list and the
// shell's own derivation in lockstep, so the wrapper and this helper cannot disagree about which
// projects exist. The refusal still holds: a workspace the layout does not name (docs/site/,
// plugins/voice/, ...) is not in the table and stays refused. The repo root keeps its own '.'.
// A tree that carries no layout table is a copied fixture (tests/helpers/deflake-fixture.js copies
// this script, not the repo's bin tree) whose project directories ARE the historical fixed names
// below, so FIXTURE_PROJECTS is unchanged and no real checkout reaches it.
function deflakeProjects(root) {
  if (!layoutTable) return FIXTURE_PROJECTS;
  const dirs = layoutTable.projectDirs(root);
  return [...Object.values(dirs), '.'];
}

// The dependency trees a snapshot borrows, as paths relative to `root`.
function installationSubs(root) {
  if (!layoutTable) return FIXTURE_INSTALLATIONS;
  const dirs = layoutTable.projectDirs(root);
  return ['', ...INSTALLATION_PROJECTS.filter((id) => id in dirs).map((id) => dirs[id])];
}

// This tree's directory for the CTM project -- the one project whose rendering specs launch a
// browser -- or null when this tree does not carry it.
function ctmDirectory(root) {
  if (!layoutTable) return CTM_DIR_CANDIDATES[0];
  return layoutTable.projectDirs(root).ctm ?? null;
}

// A snapshot's owner identity lives in Git's OWN worktree lock, because the only other record of
// it sits under os.tmpdir() and is swept -- which is how 41 orphaned snapshots accumulated.
// Git removes a locked tree only after an explicit unlock, so the lock is both the owner record
// and the proof that no earlier code path could have removed the tree behind a live campaign.
const LOCK_REASON_RE = /^deflake-snapshot runId=([0-9a-f-]{36}) ownerPid=(\d+) ownerStart=(.+)$/;
const SNAPSHOT_BASENAME_RE = /^deflake-snapshot-[A-Za-z0-9]{6}$/;
const SNAPSHOT_IDENTITY_RE = /^deflake immutable source snapshot ([0-9a-f-]{36}) \(temporary, unreferenced\)$/;
const LEGACY_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_PARENT_DIRNAME = '.worktrees';
// The reaper's keep reasons, in reporting order. Nothing outside this list is ever a verdict.
const REAP_REASONS = ['live-owner', 'foreign-lock', 'young-legacy', 'cwd-in-use', 'cwd-unknown', 'live-descendants', 'identity-mismatch', 'remove-failed'];

function snapshotIdentity(runId) { return `deflake immutable source snapshot ${runId} (temporary, unreferenced)`; }
function lockReason(runId, ownerPid, ownerStart) { return `deflake-snapshot runId=${runId} ownerPid=${ownerPid} ownerStart=${ownerStart}`; }

// One `git worktree list --porcelain` block per entry: `worktree <path>`, then its facts. A
// `locked` line carries the reason git wrote into <common>/worktrees/<name>/locked (empty when
// the file is empty).
function parseWorktrees(text) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) entries.push({ path: line.slice('worktree '.length), head: null, lockedReason: null });
    else if (!entries.length) continue;
    else if (line.startsWith('HEAD ')) entries[entries.length - 1].head = line.slice('HEAD '.length);
    else if (line === 'locked') entries[entries.length - 1].lockedReason = '';
    else if (line.startsWith('locked ')) entries[entries.length - 1].lockedReason = line.slice('locked '.length);
  }
  return entries;
}
function worktreesOf(root) { return parseWorktrees(git(root, ['worktree', 'list', '--porcelain'])); }

// Reaper check (d): every process cwd, from `lsof -a -d cwd -Fn`; null when lsof cannot answer for the
// host at all (missing binary, or a non-zero exit), which the caller turns into "keep". macOS
// installs lsof in /usr/sbin, which is not on every PATH a gate or a launchd job runs with, so
// the lookup falls back to the fixed install locations rather than silently reaping nothing.
const LSOF_BINARIES = ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof'];
function lsofCwdUsers() {
  for (const binary of LSOF_BINARIES) {
    let output;
    try {
      output = execFileSync(binary, ['-a', '-d', 'cwd', '-Fn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
    } catch (error) {
      if (error?.code === 'ENOENT') continue; // not installed at this location; try the next one
      return null; // lsof ran and refused: the caller keeps every candidate (cwd-unknown)
    }
    return output.split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1)).filter(Boolean);
  }
  return null;
}
function isAtOrUnder(root, candidate) { return candidate === root || inside(root, candidate); }

// The owned record directories of one temporary parent; an unreadable or foreign leaf is simply
// not one of them (REPORT: its own reader decides what to do with it, never this scan).
function recordDirs(tmpParent) {
  let entries;
  try {
    entries = fs.readdirSync(tmpParent, { withFileTypes: true });
  } catch {
    return []; // no readable temporary parent: no owned records to consider
  }
  return entries.filter((entry) => entry.isDirectory() && entry.name.startsWith('deflake-source-')).map((entry) => path.join(tmpParent, entry.name));
}
function readRecordFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // an unreadable leaf is not an owned record for any candidate
  }
}
function recordForRun(tmpParent, runId) {
  for (const dir of recordDirs(tmpParent)) {
    const record = readRecordFile(path.join(dir, 'source.json'));
    if (record && record.kind === 'deflake-source-snapshot' && record.runId === runId && record.recordRoot === dir) return record;
  }
  return null;
}

/**
 * Collect the deflake snapshots of this repository whose owner is provably gone.
 *
 * @param {string} root                        realpath of any worktree of the repository
 * @param {{dryRun?:boolean, now?:number, processStart?:(pid:number)=>string|null,
 *          cwdUsers?:()=>string[]|null, log?:(line:string)=>void}} [opts]
 *   cwdUsers default: parse `lsof -a -d cwd -Fn` ('n' lines); null when lsof exits non-zero.
 *   dryRun: no Git or filesystem effect at all; the returned verdicts -- and the verdict line --
 *   are exactly what a real run would report for the same state.
 * @returns {{removed:string[], kept:{path:string, reason:string}[], recordsDiscarded:number}}
 */
function reap(rootArg, opts = {}) {
  const root = fs.realpathSync(rootArg);
  const dryRun = opts.dryRun === true;
  const now = opts.now === undefined ? Date.now() : opts.now;
  const startOf = opts.processStart || processStart;
  const cwdUsers = opts.cwdUsers || lsofCwdUsers;
  const log = opts.log || (() => {});
  const removed = [];
  const kept = [];
  const keep = (candidate, reason) => { kept.push({ path: candidate, reason }); };
  let tmpParent = os.tmpdir();
  try {
    tmpParent = fs.realpathSync(tmpParent);
  } catch { /* expected: an unresolvable temporary parent leaves the record scan empty */ }
  // Check (d) is one host-wide question: ask it once, and only for a candidate that reached it.
  let users;
  const hostCwdUsers = () => {
    if (users === undefined) { const answer = cwdUsers(); users = Array.isArray(answer) ? answer : null; }
    return users;
  };
  for (const entry of worktreesOf(root)) {
    const candidate = entry.path;
    // (a) registration, name and parent: everything else under .worktrees belongs to another owner.
    if (!SNAPSHOT_BASENAME_RE.test(path.basename(candidate))) continue;
    if (path.basename(path.dirname(candidate)) !== SNAPSHOT_PARENT_DIRNAME) continue;
    let locked = null;
    if (entry.lockedReason !== null) {
      locked = LOCK_REASON_RE.exec(entry.lockedReason);
      if (!locked) { keep(candidate, 'foreign-lock'); continue; } // check (c): no owner to prove dead
    }
    // (b) the commit subject IS the run identity; a lock reason may not contradict it.
    const subject = entry.head === null ? null : (() => { try { return git(root, ['show', '-s', '--format=%s', entry.head]); } catch { return null; } })();
    const identity = subject === null ? null : SNAPSHOT_IDENTITY_RE.exec(subject);
    if (!identity || (locked && locked[1] !== identity[1])) { keep(candidate, 'identity-mismatch'); continue; }
    const runId = identity[1];
    // (c) the owner must be provably gone: a dead (or replaced) pid for a locked snapshot, a
    // snapshot older than the legacy floor for an unlocked one.
    if (locked) {
      const current = startOf(Number(locked[2]));
      if (current !== null && current === locked[3]) { keep(candidate, 'live-owner'); continue; }
    } else {
      let stat = null;
      try {
        stat = fs.lstatSync(candidate);
      } catch { /* expected: an unreadable legacy candidate cannot prove its own age */ }
      if (!stat) { keep(candidate, 'identity-mismatch'); continue; }
      if (now - stat.mtimeMs < LEGACY_MIN_AGE_MS) { keep(candidate, 'young-legacy'); continue; }
    }
    // (d) nobody may hold a cwd at or under it; an unknown answer keeps it.
    const cwds = hostCwdUsers();
    if (cwds === null) { keep(candidate, 'cwd-unknown'); continue; }
    if (cwds.some((dir) => isAtOrUnder(candidate, dir))) { keep(candidate, 'cwd-in-use'); continue; }
    // (e) a surviving record must prove every descendant closed.
    const record = recordForRun(tmpParent, runId);
    if (record && descendantState(record.registry) !== 'DEAD') { keep(candidate, 'live-descendants'); continue; }
    // Removal is Git's own: unlock (if locked), then remove --force. Any error keeps the tree;
    // there is no rm fallback.
    if (!dryRun) {
      try {
        if (entry.lockedReason !== null) git(root, ['worktree', 'unlock', candidate]);
        git(root, ['worktree', 'remove', '--force', candidate]);
      } catch (error) {
        process.stderr.write(`[deflake] reap: ${candidate} kept: ${error.message}\n`);
        keep(candidate, 'remove-failed');
        continue;
      }
    }
    removed.push(candidate);
  }
  // A settled record is not evidence any more; its own reader (the campaign) has already
  // published the durable log. Only records this scan can prove it owns are discarded.
  let recordsDiscarded = 0;
  for (const dir of recordDirs(tmpParent)) {
    const record = readRecordFile(path.join(dir, 'source.json'));
    if (!record || record.kind !== 'deflake-source-snapshot' || record.state !== 'cleaned' || record.recordRoot !== dir) continue;
    if (!dryRun) {
      try {
        fs.rmSync(dir, { recursive: true });
      } catch { continue; } // a record that cannot be removed is retained, never counted
    }
    recordsDiscarded += 1;
  }
  const counts = Object.fromEntries(REAP_REASONS.map((reason) => [reason, 0]));
  for (const { reason } of kept) counts[reason] += 1;
  const breakdown = REAP_REASONS.filter((reason) => counts[reason]).map((reason) => `${reason} ${counts[reason]}`).join(', ');
  log(`[deflake] reap: removed ${removed.length}, kept ${kept.length}${kept.length ? ` (${breakdown})` : ''}, records discarded ${recordsDiscarded}`);
  return { removed, kept, recordsDiscarded };
}

// The campaign's own record is discarded only once it is settled ('cleaned') and only
// when it is one of this helper's owned record roots. Called with frozen=false semantics: the
// snapshot (and the frozen helper inside it) is already gone by the time this runs.
function discard(recordPath) {
  const record = readRecord(recordPath, false);
  if (record.state !== 'cleaned') throw new Error(`source record is not settled; retained at ${recordPath}`);
  const recordRoot = path.dirname(recordPath);
  if (!path.basename(recordRoot).startsWith('deflake-source-')) throw new Error('source record root is not an owned deflake record');
  fs.rmSync(recordRoot, { recursive: true });
}

// ---------------------------------------------------------------------------
// Borrowed installs
// ---------------------------------------------------------------------------
// A snapshot carries tracked files only, so each installation's installed dependencies are BORROWED
// from the origin checkout. A wholesale link is right for external packages -- their bytes are the
// origin's bytes, by design -- but this repository is ONE npm workspace (`workspaces: ["packages/*"]`,
// a single hoisted root install), and npm materializes every member as a link INSIDE node_modules
// (`node_modules/@memda/shared -> ../../packages/shared`). Borrowing the install whole therefore
// resolved `@memda/*` into the ORIGIN checkout: a deflake run for a repo-root gate world exercised the
// origin's packages/shared bytes, so a snapshot's own `packages/shared/sandbox-shims/gh` never ran
// (hermetic-env-parity failed 9/9; the same defect already fixed for gate worktrees).
//
// A sub whose manifest declares an in-repo source is therefore MIRRORED instead: its node_modules is
// a REAL directory whose entries are links to the origin's OWN entries (a scoped package one level
// deeper, per entry) EXCEPT the workspace members, which link to the SNAPSHOT's member directory.
// The entry plan is tools/deps-doctor.js's own (see the require above): `planWorktreeDeps` decides
// both shapes -- wholesale for a manifest that declares no in-repo source, mirror for a manifest that
// does -- so the two tools cannot drift apart about what "in-repo dependency" means.
//
// The dependency tree of one sub is the pair (origin path, snapshot path) plus the path relative to
// the snapshot, which is what the record and the tree comparison spell.
function dependencyRoots(root, record) {
  const roots = [];
  for (const sub of installationSubs(root)) {
    const src = path.join(root, sub, 'node_modules');
    const dst = path.join(record.snapshotRoot, sub, 'node_modules');
    // Only a sub with an install of its own, and only when the snapshot does not already carry the
    // path: a tracked node_modules in the captured tree is the snapshot's own dependency (the
    // worktree checked it out) and is never shadowed by a borrowed one.
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    const relative = path.relative(record.snapshotRoot, dst);
    git(root, ['check-ignore', '--no-index', src]);
    if (git(root, ['ls-tree', record.sourceTree, '--', relative])) throw new Error('missing captured dependency cannot be replaced by a borrowed link');
    roots.push({ sub, src, dst, relative });
  }
  return roots;
}

// One entry per recorded line: `path` is the install root relative to the snapshot, `target` the
// ORIGIN install it borrows (which the toolchain provenance also names for that sub), and `entries`
// the per-entry links of a MIRROR (`null` for a wholesale borrow). `check` re-reads exactly this.
function materializeDependencies(root, record) {
  record.generatedLinks = [];
  const roots = dependencyRoots(root, record);
  if (roots.length === 0) return;
  // One plan for every borrowable sub, materialized by its owner. `fallbackSource` is deliberately
  // absent: the origin IS this tree's install, and this helper never substitutes another checkout.
  const plan = depsDoctor
    ? depsDoctor.materializeWorktreeDeps({ source: root, target: record.snapshotRoot, subs: roots.map((row) => row.sub) })
    : null;
  for (const row of roots) {
    let links = plan ? plan.links.filter((link) => link.sub === row.sub) : [];
    if (!fs.existsSync(row.dst)) {
      // Nothing was materialized for this sub: this helper has no plan beside it (a copied fixture), or
      // the captured tree does not carry the sub's own directory at all (the plan reports
      // `target-absent`) and there is therefore no destination package to mirror. Both are today's
      // wholesale borrow, created here with today's own two lines.
      fs.mkdirSync(path.dirname(row.dst), { recursive: true });
      fs.symlinkSync(fs.realpathSync(row.src), row.dst);
      links = [];
    }
    const mirrored = links.length > 0 && links.some((link) => !link.wholesale);
    record.generatedLinks.push({
      path: row.relative,
      target: fs.realpathSync(row.src),
      entries: mirrored ? links.map((link) => ({ path: path.relative(record.snapshotRoot, link.dst), target: fs.realpathSync(link.src) })) : null,
    });
  }
}

// The toolchain provenance a snapshot reports, spelled in the ORIGIN's paths. Each install root is
// materialized INSIDE the snapshot (a mirror directory, or a link to the origin), so the path a
// snapshot reports for `installedRoot` is its own while the recorded digest names the origin's -- the
// same install, reached from the other side, which the generated links above already pin. Every other
// field (the lock digest, each source manifest/lock hash, every installed dependency's manifest hash
// and version) is read THROUGH those links and must still match byte for byte.
function provenance(root, record, scope) {
  const actual = toolchain(root);
  if (scope !== 'snapshot') return actual;
  const installations = actual.installations.map((row) => {
    if (row.installedRoot === null) return row;
    const origin = path.join(record.originRoot, row.sub, 'node_modules');
    return { ...row, installedRoot: fs.existsSync(origin) ? fs.realpathSync(origin) : null };
  });
  return { ...actual, installations };
}

function prepare(rootArg, project, rel, stem, stamp, ownerPidArg) {
  const root = fs.realpathSync(rootArg);
  if (!deflakeProjects(root).includes(project)) throw new Error('invalid deflake project');
  const selectedFile = path.join(project, rel);
  const test = fs.realpathSync(path.resolve(root, selectedFile));
  if (!inside(path.join(root, project), test) || !fs.statSync(test).isFile()) throw new Error('selected test escapes its project');
  same(fs.realpathSync(git(root, ['rev-parse', '--show-toplevel'])), root, 'origin root');
  // The owner is the campaign shell, not this helper -- this process runs inside the
  // command substitution's subshell, which is already gone by the time anyone looks.
  const ownerPid = Number(ownerPidArg);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) throw new Error('deflake owner is not a live process');
  const ownerStart = processStart(ownerPid);
  if (ownerStart === null) throw new Error('deflake owner is not a live process');
  const worktrees = path.join(root, '.worktrees');
  git(root, ['check-ignore', '--no-index', path.join(worktrees, 'deflake-snapshot-probe')]);
  if (fs.existsSync(worktrees) && (fs.lstatSync(worktrees).isSymbolicLink() || !fs.statSync(worktrees).isDirectory())) throw new Error('snapshot parent is not an owned directory');
  const tempParent = fs.realpathSync(os.tmpdir());
  if (tempParent === root || inside(root, tempParent)) throw new Error('source records require an external temporary parent');
  // Every prepare reaps first, over the common repository's registered worktrees, so a
  // campaign that was interrupted or killed does not need a scheduler to be collected. A reap
  // failure is reported and never fails the campaign that is about to start.
  try {
    reap(root, { log: (line) => process.stderr.write(`${line}\n`) });
  } catch (error) {
    process.stderr.write(`[deflake] reap failed: ${error.message}\n`);
  }
  const recordRoot = fs.mkdtempSync(path.join(tempParent, 'deflake-source-'));
  fs.chmodSync(recordRoot, 0o700);
  const recordPath = path.join(recordRoot, 'source.json');
  const runId = crypto.randomUUID();
  const record = { schema: 1, kind: 'deflake-source-snapshot', runId, originRoot: root, project, rel, selectedFile, recordRoot, recordPath, ownerPid, ownerStart, state: 'preparing' };
  writeRecord(recordPath, record, true);
  try {
    record.originHEAD = git(root, ['rev-parse', 'HEAD']);
    record.commonGitDir = fs.realpathSync(path.resolve(root, git(root, ['rev-parse', '--git-common-dir'])));
    record.sourceTree = sourceTree(root, recordRoot);
    record.testBlob = git(root, ['hash-object', '--', test]);
    record.testSha256 = digest(test);
    record.toolchain = toolchain(root);
    if (project === ctmDirectory(root) && rel.startsWith('tests/rendering/') && rel.endsWith('.spec.js')) {
      // The nearest installation that carries the launcher, walking up as Node resolution does: the
      // project's own node_modules, else the repository root's (an npm-workspace tree hoists it there).
      const modules = [path.join(root, project, 'node_modules'), path.join(root, 'node_modules')]
        .find((dir) => fs.existsSync(path.join(dir, '.bin', 'playwright'))) || path.join(root, project, 'node_modules');
      const launchLink = path.join(modules, '.bin', 'playwright');
      const cli = fs.realpathSync(launchLink);
      let metadata;
      for (const name of ['@playwright/test', 'playwright']) {
        const candidate = path.join(modules, name, 'package.json');
        if (!fs.existsSync(candidate)) continue;
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        const binary = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.playwright;
        if (typeof binary === 'string' && fs.realpathSync(path.resolve(path.dirname(candidate), binary)) === cli) { metadata = candidate; break; }
      }
      if (!metadata || !inside(fs.realpathSync(path.dirname(metadata)), cli)) throw new Error('browser executable link has no matching installed Playwright declaration');
      record.browserCLI = { packageManifest: fs.realpathSync(metadata), manifestSha256: digest(metadata), cli, cliSha256: digest(cli), launchLinkRelative: path.relative(root, launchLink) };
    }
    record.snapshotCommit = git(root, ['commit-tree', record.sourceTree, '-p', record.originHEAD, '-m', `deflake immutable source snapshot ${runId} (temporary, unreferenced)`], { GIT_AUTHOR_NAME: 'Deflake snapshot', GIT_AUTHOR_EMAIL: 'deflake@localhost', GIT_COMMITTER_NAME: 'Deflake snapshot', GIT_COMMITTER_EMAIL: 'deflake@localhost' });
    fs.mkdirSync(worktrees, { recursive: true });
    record.snapshotRoot = fs.mkdtempSync(path.join(worktrees, 'deflake-snapshot-'));
    fs.rmdirSync(record.snapshotRoot);
    writeRecord(recordPath, record);
    git(root, ['worktree', 'add', '--detach', '--quiet', '--lock', '--reason', lockReason(record.runId, record.ownerPid, record.ownerStart), record.snapshotRoot, record.snapshotCommit]);
    record.materialized = true;
    const snapshotStat = fs.lstatSync(record.snapshotRoot);
    if (!snapshotStat.isDirectory() || snapshotStat.isSymbolicLink() || snapshotStat.uid !== process.getuid() || fs.realpathSync(record.snapshotRoot) !== record.snapshotRoot) throw new Error('materialized snapshot is not an owned directory');
    fs.chmodSync(record.snapshotRoot, 0o700);
    assertSnapshotSelectedTest(record);
    assertSnapshotSourceLinks(record);
    record.snapshotTree = git(record.snapshotRoot, ['rev-parse', 'HEAD^{tree}']);
    materializeDependencies(root, record);
    const logDir = path.join(root, project, 'tests', '.deflake');
    if (fs.lstatSync(logDir).isSymbolicLink() || fs.realpathSync(logDir) !== logDir) throw new Error('evidence directory is not an owned project directory');
    record.logFile = allocateLog(logDir, stem, stamp);
    record.excludedOriginFiles = [path.relative(root, record.logFile)];
    record.state = 'prepared';
    writeRecord(recordPath, record);
    check(recordPath, 'origin', false);
    check(recordPath, 'snapshot', false);
    process.stdout.write(`${recordPath}\n`);
  } catch (error) {
    record.state = 'preparation-failed'; record.error = error.message;
    writeRecord(recordPath, record);
    process.stderr.write(`[deflake] source records retained at ${recordPath}\n`);
    // No attempt has started. Remove only a successfully registered owned tree.
    if (record.materialized) {
      try { cleanup(recordPath, false); } catch (cleanupError) { throw new AggregateError([error, cleanupError], `${error.message}; snapshot cleanup failed: ${cleanupError.message}`); }
    }
    throw error;
  }
}
function readRecord(recordPath, frozen = true) {
  const file = fs.lstatSync(recordPath);
  if (!file.isFile() || file.isSymbolicLink() || file.uid !== process.getuid() || (file.mode & 0o777) !== 0o600) throw new Error('source record is not an owned private file');
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  if (record.schema !== 1 || record.kind !== 'deflake-source-snapshot' || !/^[a-f0-9-]{36}$/.test(record.runId || '')) throw new Error('invalid source record identity');
  if (!deflakeProjects(record.originRoot).includes(record.project) || typeof record.rel !== 'string' || record.selectedFile !== path.join(record.project, record.rel) || !inside(path.join(record.originRoot, record.project), path.resolve(record.originRoot, record.selectedFile))) throw new Error('invalid source record selected path');
  if (record.recordPath !== recordPath || path.dirname(recordPath) !== record.recordRoot || fs.realpathSync(record.recordRoot) !== record.recordRoot || (fs.statSync(record.recordRoot).mode & 0o777) !== 0o700) throw new Error('invalid owned source record root');
  if (record.logFile && (path.dirname(record.logFile) !== path.join(record.originRoot, record.project, 'tests', '.deflake') || JSON.stringify(record.excludedOriginFiles) !== JSON.stringify([path.relative(record.originRoot, record.logFile)]))) throw new Error('invalid exact owned evidence exclusion');
  if (record.snapshotRoot && (path.dirname(record.snapshotRoot) !== path.join(record.originRoot, '.worktrees') || !path.basename(record.snapshotRoot).startsWith('deflake-snapshot-'))) throw new Error('invalid owned snapshot path');
  if (frozen && path.resolve(__dirname, '..') !== record.snapshotRoot) throw new Error('check and cleanup require the frozen snapshot helper');
  return record;
}
function check(recordPath, scope, frozen = true) {
  const record = readRecord(recordPath, frozen);
  if (record.active || record.interrupted || (record.closure && record.closure !== 'DEAD')) throw new Error('active, interrupted or unknown prior runner closure; no next attempt');
  const root = scope === 'snapshot' ? record.snapshotRoot : record.originRoot;
  if (!['snapshot', 'origin'].includes(scope)) throw new Error('invalid source check scope');
  same(git(root, ['rev-parse', 'HEAD']), scope === 'snapshot' ? record.snapshotCommit : record.originHEAD, `${scope} HEAD`);
  if (scope === 'snapshot') {
    assertSnapshotSelectedTest(record);
    assertSnapshotSourceLinks(record);
    const headTree = git(root, ['rev-parse', 'HEAD^{tree}']);
    same(headTree, record.snapshotTree, 'snapshot actual/reported HEAD tree');
    same(headTree, record.sourceTree, 'snapshot HEAD/captured source tree');
  }
  const generatedLinks = record.generatedLinks || [];
  if (scope === 'snapshot') for (const link of generatedLinks) {
    const sub = installationSubs(record.originRoot).find((name) => path.join(name, 'node_modules') === link.path);
    if (sub === undefined || link.target !== record.toolchain.installations.find((row) => row.sub === sub)?.installedRoot) throw new Error('invalid exact owned dependency link');
    const file = path.join(root, link.path);
    if (Array.isArray(link.entries)) {
      // A MIRRORED install root (materializeDependencies): a REAL directory, never a link, whose every
      // recorded entry is a link to the origin's own entry -- or, for a workspace member, to the
      // SNAPSHOT's own member directory. A wholesale link here is the defect this shape prevents, so
      // its type is asserted before any entry is resolved.
      const stat = fs.lstatSync(file);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('source drift: generated dependency mirror type changed');
      for (const entry of link.entries) {
        if (!entry.path.startsWith(`${link.path}/`) || !fs.lstatSync(path.join(root, entry.path)).isSymbolicLink()) throw new Error('invalid exact owned dependency entry');
        const resolved = fs.realpathSync(path.join(root, entry.path));
        same(resolved, entry.target, 'generated dependency entry target');
        // ... and its resolution is one of the two legitimate sides: the origin's OWN entry of that
        // name, or a directory inside this snapshot (which is what a workspace member must be).
        const name = entry.path.slice(`${link.path}/`.length);
        const borrowed = fs.existsSync(path.join(link.target, name)) ? fs.realpathSync(path.join(link.target, name)) : null;
        if (resolved !== borrowed && !inside(record.snapshotRoot, resolved)) throw new Error('generated dependency entry resolves outside its own tree');
      }
      continue;
    }
    if (!fs.lstatSync(file).isSymbolicLink()) throw new Error('source drift: generated dependency link type changed');
    same(fs.realpathSync(file), link.target, 'generated dependency link target');
  }
  same(sourceTree(root, record.recordRoot, scope === 'origin' ? record.excludedOriginFiles : generatedLinks.map((link) => link.path)), record.sourceTree, `${scope} tree`);
  same(digest(path.join(root, record.selectedFile)), record.testSha256, `${scope} selected test digest`);
  same(provenance(root, record, scope), record.toolchain, `${scope} runtime/dependency provenance`);
  if (record.browserCLI) {
    same(digest(record.browserCLI.packageManifest), record.browserCLI.manifestSha256, 'browser package manifest');
    same(digest(record.browserCLI.cli), record.browserCLI.cliSha256, 'browser CLI');
    same(fs.realpathSync(path.join(root, record.browserCLI.launchLinkRelative)), record.browserCLI.cli, 'browser executable link');
  }
}
function cleanup(recordPath, frozen = true) {
  const record = readRecord(recordPath, frozen);
  if (!record.materialized) return;
  if (record.active || record.interrupted || (record.closure && record.closure !== 'DEAD')) throw new Error('active or unknown runner closure; snapshot retained');
  if (record.registry && descendantState(record.registry) !== 'DEAD') throw new Error('active or unknown descendants; snapshot retained');
  const snapshot = fs.lstatSync(record.snapshotRoot);
  if (!snapshot.isDirectory() || snapshot.isSymbolicLink() || snapshot.uid !== process.getuid() || fs.realpathSync(record.snapshotRoot) !== record.snapshotRoot) throw new Error('cleanup snapshot is not an owned directory');
  const gitFile = fs.lstatSync(path.join(record.snapshotRoot, '.git'));
  if (!gitFile.isFile() || gitFile.isSymbolicLink()) throw new Error('cleanup snapshot Git registration is not an owned file');
  same(fs.realpathSync(git(record.snapshotRoot, ['rev-parse', '--show-toplevel'])), record.snapshotRoot, 'cleanup checkout root');
  same(fs.realpathSync(path.resolve(record.originRoot, git(record.originRoot, ['rev-parse', '--git-common-dir']))), record.commonGitDir, 'cleanup origin repository');
  same(fs.realpathSync(path.resolve(record.snapshotRoot, git(record.snapshotRoot, ['rev-parse', '--git-common-dir']))), record.commonGitDir, 'cleanup snapshot repository');
  same(git(record.snapshotRoot, ['rev-parse', 'HEAD']), record.snapshotCommit, 'cleanup snapshot HEAD');
  same(git(record.snapshotRoot, ['show', '-s', '--format=%B', 'HEAD']), snapshotIdentity(record.runId), 'cleanup exclusive run identity');
  const registration = worktreesOf(record.originRoot).find((entry) => entry.path === record.snapshotRoot);
  if (!registration) throw new Error('snapshot checkout is not registered');
  // A record's own retention claim is verified BEFORE the Git removal and
  // again after the cleaned state is durable, before any completion -- so the source survives
  // whenever that claim is not true, and a pin that became unverifiable in between can never be
  // completed. A PRESENT `historySourcePin` -- even null, false or malformed -- is a present
  // claim and refuses; only a genuinely ABSENT field keeps the old, pre-pin cleanup semantics,
  // in BOTH places.
  const verifyRecordedPin = () => {
    if (Object.hasOwn(record, 'historySourcePin')) historyFailure('campaign source retention unverified', () => verifyLocalSourcePin(record));
  };
  verifyRecordedPin();
  // Every refusal above runs first and is unchanged. Only now is the owner's own lock
  // released, immediately before the removal -- Git refuses to remove a locked tree.
  if (registration.lockedReason !== null) git(record.originRoot, ['worktree', 'unlock', record.snapshotRoot]);
  // Called only after the foreground runner has settled. Git owns registration
  // and removal; an error retains the tree and records, with no rm fallback.
  // A SEALED campaign loads its history owner BEFORE the Git
  // removal, so the archive module is already in hand for the completion below.
  // The removal/state-cleaned/writeRecord order is otherwise unchanged, and an
  // unsealed (old-schema) record keeps exactly its previous behavior.
  const history = record.historySeal ? require('./deflake-campaign-history') : null;
  git(record.originRoot, ['worktree', 'remove', '--force', record.snapshotRoot]);
  record.materialized = false; record.state = 'cleaned';
  // The released state is durable FIRST. A completion that then fails can never leave a
  // record claiming a tree that Git has already removed, and the pointer is a separate
  // publication after the archive itself exists.
  writeRecord(recordPath, record);
  if (history) {
    // Verified AGAIN here, after the cleaned state is durable and before any
    // completion. The removal is never rolled back, "repaired" or recreated, and the truthful
    // cleaned record stays exactly as written.
    verifyRecordedPin();
    // A failure here is reported loudly -- never rolled back, retried or "repaired" -- and
    // can leave no false completion credit behind.
    const completed = historyFailure('campaign completion failed', () => history.completeNodeCampaign({ record }));
    record.historyCompleted = { manifestPath: completed.manifestPath, manifestDigest: completed.manifestDigest };
    writeRecord(recordPath, record);
  }
}
// ---------------------------------------------------------------------------------------------
// (measurement only): name the live processes a non-DEAD runner closure left behind.
//
// `descendantState` answers only WHICH state a deflake attempt's descendants are in. Its LIVE
// verdict is a bare signal-0 probe of the recorded process group (test-process-registry.js:103),
// so it can say "some process in this group is still alive" but never WHICH one, nor whether a
// teardown is merely still draining. A 9/9 green e2e campaign was found blocked by that exact
// guard, with nothing on record to tell a real leak from a slow teardown.
//
// This block MEASURES that, and changes nothing about the verdict: `closure` and `active` are
// still decided by `descendantState` above, before this runs, and a failure to read the operating
// system is recorded INSIDE the evidence instead of raised. The recorded commands are local
// diagnostics for the private /tmp source record and campaign log -- never a commit message, a
// test fixture or a public string.
// ---------------------------------------------------------------------------------------------
const CLOSURE_EVIDENCE_COMMAND_CHARS = 300;
const CLOSURE_EVIDENCE_MAX_MEMBERS = 50;
const CLOSURE_EVIDENCE_RESAMPLE_MS = 2000;
const CLOSURE_EVIDENCE_PS_TIMEOUT_MS = 5000;

// The process groups the registry rows name, in traversal order. Mirrors descendantState's own
// reach -- this registry's rows, then each `.delegates/<generation>.json` link -- but collects
// pgids instead of a verdict. Read-only: no signal is sent and no row is rewritten.
function registryGroupIds(descriptor, { fsImpl = fs } = {}) {
  const groups = new Map();
  const seen = new Set();
  const visit = (d, depth) => {
    if (!d || typeof d.path !== 'string' || typeof d.generation !== 'string' || depth > MAX_DEPTH) return;
    if (seen.has(d.generation)) return;
    seen.add(d.generation);
    let snapshot = null;
    try { snapshot = JSON.parse(fsImpl.readFileSync(d.path, 'utf8')); }
    catch {
      /* expected: a registry file the campaign already removed contributes no group -- an absent
         listing is "no members", never a verdict, and the caller reports it as such */
      return;
    }
    if (!snapshot || snapshot.generation !== d.generation || !Array.isArray(snapshot.children)) return;
    for (const child of snapshot.children) {
      if (!child || !Number.isInteger(child.pgid) || child.pgid <= 1) continue;
      if (!groups.has(child.pgid)) groups.set(child.pgid, { pgid: child.pgid, rowPid: Number.isInteger(child.pid) ? child.pid : null });
    }
    let links = [];
    try { links = fsImpl.readdirSync(`${d.path}.delegates`); }
    catch {
      /* expected: an attempt that linked no delegate registry has no `.delegates` directory --
         an ordinary attempt, and the same reach descendantState itself takes */
      links = [];
    }
    for (const name of links) {
      let linked = null;
      try { linked = JSON.parse(fsImpl.readFileSync(path.join(`${d.path}.delegates`, name), 'utf8')); }
      catch {
        /* expected: an unreadable or already removed delegate link contributes nothing to a
           diagnostic listing; it is not a refusal */
        continue;
      }
      visit(linked, depth + 1);
    }
  };
  visit(descriptor, 0);
  return [...groups.values()];
}

// The start time of one member, through the repository's ONE start-time authority. A read that
// cannot answer is null -- a diagnostic field, never a verdict.
function memberStartTime(pid) {
  try { return processStart(pid); }
  catch { return null; /* expected: a diagnostic start time that cannot be read is null, never a verdict */ }
}

// ONE bounded `ps` group listing through the repository's existing helper
// (test-process-launcher's sampleProcessGroupTree). The wrapper exists only to OBSERVE the read
// failure that helper swallows into an empty array, so a failure is reported rather than guessed.
async function sampleGroupMembers(pgid, { sample = sampleProcessGroupTree, startOf = memberStartTime } = {}) {
  let readError = null;
  const execFileImpl = (file, args, options, callback) => execFile(file, args, { ...options, timeout: CLOSURE_EVIDENCE_PS_TIMEOUT_MS }, (error, stdout, stderr) => {
    if (error) readError = error.message || String(error);
    callback(error, stdout, stderr);
  });
  let rows = [];
  try { rows = await sample(pgid, { execFile: execFileImpl }); }
  catch (error) { readError = error?.message || String(error); }
  const members = (Array.isArray(rows) ? rows : []).slice(0, CLOSURE_EVIDENCE_MAX_MEMBERS).map((row) => ({
    pid: row.pid,
    ppid: row.ppid,
    pgid,
    startTime: startOf(row.pid),
    elapsedS: row.etimeSec,
    state: row.stat,
    command: String(row.command || '').slice(0, CLOSURE_EVIDENCE_COMMAND_CHARS),
  }));
  return { members, error: readError };
}

// One pass over every group the registry names. A failure to read ONE group is recorded and the
// pass continues; it never throws and never changes a verdict.
async function sampleGroups(descriptor, sample) {
  let entries = [];
  try { entries = registryGroupIds(descriptor); }
  catch (error) { return { groups: [], error: error?.message || String(error) }; }
  const groups = [];
  let error = null;
  for (const { pgid, rowPid } of entries) {
    let sampled = { members: [], error: null };
    try { sampled = await sample(pgid); }
    catch (sampleError) { sampled = { members: [], error: sampleError?.message || String(sampleError) }; }
    groups.push({ pgid, rowPid, members: sampled.members });
    if (sampled.error && !error) error = `group ${pgid}: ${sampled.error}`;
  }
  return { groups, error };
}

// The measurement: the live members of every named group NOW, then the same listing about
// CLOSURE_EVIDENCE_RESAMPLE_MS later with, for each first-sample pid, whether it had drained.
// Injectable `sample`/`now`/`delay` exist so the failure and drain paths are testable without a
// real leak. The result is evidence for the record; nothing here reads or writes `record.closure`.
async function collectClosureEvidence(descriptor, { sample = sampleGroupMembers, now = () => Date.now(), delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const sampledAt = new Date(now()).toISOString();
  const first = await sampleGroups(descriptor, sample);
  try { await delay(CLOSURE_EVIDENCE_RESAMPLE_MS); }
  catch { /* expected: an injected delay that rejects only shortens the observation window; the resample still runs */ }
  const second = await sampleGroups(descriptor, sample);
  const resampled = new Set(second.groups.flatMap((group) => group.members.map((member) => member.pid)));
  const firstSample = first.groups.flatMap((group) => group.members.map((member) => ({
    pid: member.pid,
    // A failed second read cannot answer "still alive", so it says so instead of guessing dead.
    alive: second.error ? null : resampled.has(member.pid),
  })));
  return { sampledAt, groups: first.groups, error: first.error, resample: { sampledAt: new Date(now()).toISOString(), groups: second.groups, error: second.error, firstSample } };
}

// One stderr line for the campaign log when the closure is not DEAD. Names up to five members and
// whether each had drained at the resample. A read failure is part of the SAME line: its text (a
// spawn error carries the child's own stderr, newlines included) is collapsed to one line first.
function reportClosureEvidence(closure, evidence) {
  const groups = Array.isArray(evidence?.groups) ? evidence.groups : [];
  const members = groups.flatMap((group) => group.members);
  const pgids = groups.map((group) => group.pgid).join(', ') || 'none';
  const shown = members.slice(0, 5).map((member) => `${member.pid} ${String(member.command).replace(/[\r\n]+/g, ' ')}`).join('; ');
  const alive = new Map((evidence?.resample?.firstSample || []).map((row) => [row.pid, row.alive]));
  const drained = members.slice(0, 5).map((member) => {
    const state = alive.get(member.pid);
    return `${member.pid} ${state === true ? 'still live' : state === false ? 'drained' : 'unknown'}`;
  }).join('; ');
  const failure = evidence?.error ? `; read error: ${String(evidence.error).replace(/\s+/g, ' ').trim()}` : '';
  process.stderr.write(`[deflake] runner closure ${closure}: ${members.length} live process(es) in group(s) ${pgids}: ${shown || 'none'}; at resample: ${drained || 'none'}${failure}\n`);
}

async function attempt(recordPath, runLog, runResult, strictQuarantine, command, args) {
  const record = readRecord(recordPath);
  assertSnapshotSelectedTest(record);
  assertSnapshotSourceLinks(record);
  if (record.active || record.interrupted || (record.closure && record.closure !== 'DEAD')) throw new Error('active, interrupted or unknown prior runner closure; no next attempt');
  (record.evidence ||= []).push({ runLog, runResult });
  record.strictQuarantine = strictQuarantine;
  const registry = new ChildProcessRegistry({ registryPath: path.join(record.recordRoot, `children-${crypto.randomUUID()}.json`), controllerParent: process.env[PARENT_PROCESS_REGISTRY_ENV] });
  record.registry = registry.ownershipDescriptor(); record.active = true; record.closure = 'UNKNOWN';
  writeRecord(recordPath, record);
  const interrupted = () => { record.interrupted = true; writeRecord(recordPath, record); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, interrupted);
  const fd = fs.openSync(runLog, 'a');
  try {
    const result = await spawnDetachedWithSignalForwarding(command, args, {
      cwd: path.join(record.snapshotRoot, record.project), env: { ...sanitizedGitEnv(), [PARENT_PROCESS_REGISTRY_ENV]: JSON.stringify(registry.ownershipDescriptor()) },
      stdio: ['ignore', fd, fd], signals: [], registry, registryEntry: { id: 'deflake-attempt', file: record.selectedFile },
    });
    record.closure = descendantState(record.registry, { ownerPid: process.pid });
    record.active = record.closure !== 'DEAD';
    record.terminal = { code: result.code, signal: result.signal, error: result.error?.message || null };
    // Only a non-DEAD closure is measured, and the measurement is written BEFORE the
    // verdict line below. It never feeds back into `record.closure`/`record.active`.
    if (record.closure !== 'DEAD') {
      record.closureEvidence = await collectClosureEvidence(record.registry);
      reportClosureEvidence(record.closure, record.closureEvidence);
    }
    writeRecord(recordPath, record);
    if (record.interrupted || record.active || result.error || result.signal || !Number.isInteger(result.code)) throw new Error('interrupted or unknown runner closure; snapshot and raw evidence retained');
    return result.code;
  } finally {
    fs.closeSync(fd);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, interrupted);
  }
}

// Give back the evidence binding of an attempt that executed no test.
//
// `attempt` above binds `record.evidence.push({runLog, runResult})` BEFORE it runs the command, because
// the strict verdict needs a bound attempt. A repetition that never started a test (the broker admission
// expired, exit 3; or a launcher that never spawned a test, so no execution evidence exists) is NOT RUN:
// tools/deflake.sh retries it within a bounded budget. The retry MUST bind the SAME ordinal, or the
// campaign's captures stop being contiguous (1..N) and `seal-node-campaign` -- which requires
// `record.evidence.length === expectedAttempts` and a capture at every ordinal 1..expectedAttempts --
// can never seal. So the shell hands the not-run binding back here, exactly as `attempt` took it.
//
// The verb is deliberately narrow: it refuses a record that is not settled (active/interrupted/unknown
// closure), refuses an empty evidence list, and refuses a `runResult` that is not the record's OWN last
// binding -- so it can never pop an attempt it did not make. It writes no archive and cleans up nothing.
function revertAttempt(recordPath, runResult) {
  const record = readRecord(recordPath);
  if (record.active || record.interrupted || (record.closure && record.closure !== 'DEAD')) throw new Error('active, interrupted or unknown runner closure; no attempt to revert');
  if (!Array.isArray(record.evidence) || record.evidence.length === 0) throw new Error('no bound attempt to revert');
  const bound = record.evidence[record.evidence.length - 1];
  if (typeof runResult !== 'string' || !bound || typeof bound !== 'object' || Array.isArray(bound) || bound.runResult !== runResult) {
    throw new Error('revert is not the record\'s own last attempt');
  }
  record.evidence.pop();
  writeRecord(recordPath, record);
}

// The production verb the Node branch of tools/deflake.sh consults
// instead of its old inline predicate. It is a COMPOSITION over the existing private
// record reader, the existing source check and the strict attempt verifier -- there is
// no second lifecycle owner, no new record schema, no timer, retry or flag, and no
// write of any kind.
//
// The artifactDigest is derived HERE, while the checked selected source still exists,
// from the declared selected path's own bytes (`path.resolve(snapshotRoot,
// selectedFile)` -- never its realpath alias) through the actual digestFiles owner, so
// required reads propagate failure instead of using its legacy missing marker. Each refusal throws ONE fixed,
// content-free category; the CLI's existing catch turns it into exit 1, so an exit-0
// run whose proof the strict predicate rejects is INCOMPLETE, never PASS.
function verifyNodeAttempt(recordPath, resultPath) {
  const record = readRecord(recordPath);
  check(recordPath, 'snapshot');
  if (descendantState(record.registry) !== 'DEAD') throw new Error('strict Node attempt unverified: source attempt binding');
  const selected = path.resolve(record.snapshotRoot, record.selectedFile);
  let selectedStat;
  try {
    selectedStat = fs.statSync(selected);
  } catch {
    throw new Error('strict Node attempt unverified: source attempt binding');
  }
  if (!selectedStat.isFile()) throw new Error('strict Node attempt unverified: source attempt binding');
  let artifactDigest;
  try { artifactDigest = digestFiles([selected], { required: true }); }
  catch { throw new Error('strict Node attempt unverified: source attempt binding'); }
  // Loaded at the moment of use, so this verb adds no startup dependency to prepare,
  // check, attempt or cleanup -- the campaign's own lifecycle is unchanged.
  const { verifyStrictNodeAttempt } = require('./strict-node-attempt-evidence');
  const verified = verifyStrictNodeAttempt(record, resultPath, { artifactDigest });
  if (verified.ok !== true) throw new Error(`strict Node attempt unverified: ${verified.errors[0]}`);
}

// The frozen owner's two NEW verbs. They add NO second lifecycle: the
// existing reader, the existing source check and the existing strict predicate decide what
// is captured, and `tools/deflake-campaign-history.js` owns archive storage only.
//
// The artifactDigest is derived HERE from the DECLARED selected path's own bytes, exactly
// as the pure verify verb above derives it, so the archive keeps that recipe's inputs
// instead of a relabelled copy. The source tree is re-checked BEFORE and AFTER the copy:
// only a capture whose source did not move is indexed on the record.
//
// The NEW history verbs report ONE fixed, content-free category. The archive owner's own
// refusals deliberately never carry a path, a run identity or a payload, and the campaign is
// refused rather than qualified -- while check/prepare/Git keep their existing, more
// informative errors untouched.
// The category alone hid WHY (a history-capture failure for an archive base
// inside the captured tree), so the cause is surfaced -- but only its content-free part: an
// errno code, and the message only when it is a short plain sentence with no path, separator
// or value in it (the archive owner's own literal refusals). Anything else stays hidden, and
// the cause is never attached, so a printed error cannot carry its path-bearing stack.
const HISTORY_DETAIL_RE = /^[A-Za-z][A-Za-z0-9 ,;'()-]{0,159}$/;
function historyFailureDetail(error) {
  let code; let message;
  try { code = error && error.code; message = error && error.message; } catch { /* expected: a hostile getter only loses the detail */ return ''; }
  const parts = [];
  if (typeof code === 'string' && /^E[A-Z0-9]{1,30}$/.test(code)) parts.push(code);
  if (typeof message === 'string' && HISTORY_DETAIL_RE.test(message)) parts.push(message);
  return parts.join(' ');
}
function historyFailure(category, action) {
  try {
    return action();
  } catch (error) {
    const detail = historyFailureDetail(error);
    throw new Error(detail ? `${category}: ${detail}` : category);
  }
}

// The local source pin, as TWO internal helpers -- no new export, CLI verb,
// record schema, user flag or dependency. `localSourcePin` COMPUTES the exact descriptor;
// `verifyLocalSourcePin` decides whether a RECORDED descriptor is the truth: the four exact
// semantic fields, this record's own canonical common Git dir, one exact DIRECT ref row, the
// commit->tree relation and the availability of every object in the pinned tree. Every Git
// call below is a read that carries the two per-operation controls (no lazy fetch, no
// replacement-object substitution) and is reported by its caller as ONE fixed, content-free
// category -- never a raw private Git diagnostic. Availability is exactly that: the tree's own
// objects being present locally, never a fresh rehash of every blob and never a lifetime proof
// for an external object store.
function localSourcePin(record) {
  if (!/^[a-f0-9-]{36}$/.test(record.runId || '')) throw new Error('source pin requires a current run identity');
  for (const oid of [record.snapshotCommit, record.sourceTree]) {
    if (typeof oid !== 'string' || !SOURCE_PIN_OBJECT_RE.test(oid)) throw new Error('source pin requires exact captured object identities');
  }
  return { kind: 'local-git-ref', ref: `${SOURCE_PIN_REF_PREFIX}${record.runId}`, commit: record.snapshotCommit, tree: record.sourceTree };
}

// Semantic identity, never JSON text: exactly the four fields, each with the exact value, so
// property ORDER cannot make a descriptor "different" (or let an extra field through).
function isExactSourcePin(recorded, pin) {
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) return false;
  if (Object.keys(recorded).length !== SOURCE_PIN_FIELDS.length) return false;
  return SOURCE_PIN_FIELDS.every((field) => Object.hasOwn(recorded, field) && recorded[field] === pin[field]);
}

function verifyLocalSourcePin(record) {
  const pin = localSourcePin(record);
  if (!isExactSourcePin(record.historySourcePin, pin)) throw new Error('source pin descriptor mismatch');
  // The ref must live in THIS record's own canonical common Git dir -- the repository the
  // source tree and snapshot commit were captured from, resolved the same way prepare does.
  same(fs.realpathSync(path.resolve(record.originRoot, git(record.originRoot, ['rev-parse', '--git-common-dir'], SOURCE_PIN_GIT_ENV))), record.commonGitDir, 'source pin owning repository');
  // Exactly ONE row, and it must be this exact DIRECT ref: a symbolic ref reports its target
  // in the third field (a dangling symbolic ref is invisible to for-each-ref and so reports no
  // row at all), and a missing ref reports nothing. Every one of those refuses.
  const rows = git(record.originRoot, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', pin.ref], SOURCE_PIN_GIT_ENV)
    .split('\n').filter(Boolean);
  if (rows.length !== 1) throw new Error('source pin ref identity');
  const [refname, objectname, symref] = rows[0].split('\0');
  if (refname !== pin.ref || objectname !== pin.commit || symref) throw new Error('source pin ref identity');
  same(git(record.originRoot, ['rev-parse', `${pin.ref}^{tree}`], SOURCE_PIN_GIT_ENV), pin.tree, 'source pin commit/tree relation');
  // Object availability, from the object store itself: a missing object prints as `?<oid>`, an
  // unavailable store or a failed traversal throws, and an empty walk is not a pass. Any row
  // that is not a bare object ID (including the `?` form) refuses.
  const walked = git(record.originRoot, ['rev-list', '--objects', '--no-object-names', '--missing=print', pin.tree], SOURCE_PIN_GIT_ENV)
    .split('\n').filter(Boolean);
  if (!walked.length) throw new Error('source pin tree availability');
  for (const oid of walked) if (!SOURCE_PIN_OBJECT_RE.test(oid)) throw new Error('source pin tree availability');
}

function captureNodeAttemptVerb(recordPath, resultPath) {
  const record = readRecord(recordPath);
  check(recordPath, 'snapshot');
  // The same positive descendant-closure requirement the pure verify verb applies, so a
  // capture can never publish while an owned process tree is still unresolved.
  if (descendantState(record.registry) !== 'DEAD') throw new Error('history capture unverified: source attempt binding');
  const selected = path.resolve(record.snapshotRoot, record.selectedFile);
  let artifactDigest;
  try { artifactDigest = digestFiles([selected], { required: true }); }
  catch { throw new Error('history capture unverified: source attempt binding'); }
  // Loaded at the moment of use, so prepare/check/attempt/cleanup keep their startup cost.
  const history = require('./deflake-campaign-history');
  const captured = historyFailure('history capture failed', () => history.captureNodeAttempt({ record, resultPath, artifactDigest }));
  check(recordPath, 'snapshot');
  record.historyRoot = captured.campaignRoot;
  writeRecord(recordPath, record);
  process.stdout.write(`${JSON.stringify({ campaignRoot: captured.campaignRoot, attempt: captured.attempt, captureDigest: captured.captureDigest })}\n`);
}

// Seal only the contiguous captures this run published, and only after the frozen
// owner's own final source checks have just run. The seal identity is stored on the record
// as `historySeal`, which is what makes the later completion (and nothing else) legal.
//
// ORDER is the contract. The original read/count validation, the snapshot
// and origin checks and the EXISTING `history.sealNodeCampaign` publication all run first,
// unchanged. Only after that publication succeeds does this verb allocate the pin
// EXCLUSIVELY, verify it, and publish the pin and the existing seal in ONE atomic record
// write. A later failure retains the pin/seal residue: nothing is rolled back, retried,
// adopted or deleted, and no success is claimed. A source-record I/O failure keeps its
// existing raw behavior -- it is never relabelled as a Git retention refusal.
function sealNodeCampaignVerb(recordPath, expectedAttemptsArg) {
  const record = readRecord(recordPath);
  const expectedAttempts = Number(expectedAttemptsArg);
  if (!/^[1-9][0-9]*$/.test(String(expectedAttemptsArg))) throw new Error('campaign seal requires a positive attempt count');
  const history = require('./deflake-campaign-history');
  check(recordPath, 'snapshot');
  check(recordPath, 'origin');
  const sealed = historyFailure('campaign seal failed', () => history.sealNodeCampaign({ record, expectedAttempts }));
  // The pin NAME is claimed through ONE interactive
  // `git update-ref --no-deref --stdin` session, whose `prepare` holds Git's own reference
  // lock while the name's own identity is read. A direct ref at the same or a different
  // commit, a valid or DANGLING or self-referential symbolic ref, an unresolvable name and any
  // UNKNOWN answer all abort that session: the resolved value a zero old OID compares against
  // is never the predicate, so no occupied name can be adopted. Nothing is overwritten,
  // deleted, rolled back or retried, and no filesystem lock is invented.
  const pin = historyFailure('campaign source retention failed', () => {
    const computed = localSourcePin(record);
    claimSourcePin(record.originRoot, computed.ref, computed.commit);
    return computed;
  });
  record.historySourcePin = pin;
  historyFailure('campaign source retention unverified', () => verifyLocalSourcePin(record));
  record.historySeal = { root: sealed.campaignRoot, digest: sealed.sealDigest };
  writeRecord(recordPath, record);
  process.stdout.write(`${JSON.stringify({ campaignRoot: sealed.campaignRoot, sealDigest: sealed.sealDigest })}\n`);
}

if (require.main === module) {
  (async () => {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'prepare' && args.length === 6) prepare(...args);
    else if (command === 'check' && args.length === 2) check(...args);
    else if (command === 'cleanup' && args.length === 1) cleanup(...args);
    else if (command === 'attempt' && args.length >= 5) process.exitCode = await attempt(args[0], args[1], args[2], args[3], args[4], args.slice(5));
    else if (command === 'revert-attempt' && args.length === 2) revertAttempt(...args);
    else if (command === 'verify-node-attempt' && args.length === 2) verifyNodeAttempt(...args);
    else if (command === 'reap' && (args.length === 1 || (args.length === 2 && args[1] === '--dry-run'))) reap(args[0], { dryRun: args[1] === '--dry-run', log: (line) => process.stderr.write(`${line}\n`) });
    else if (command === 'discard' && args.length === 1) discard(...args);
    else if (command === 'capture-node-attempt' && args.length === 2) captureNodeAttemptVerb(...args);
    else if (command === 'seal-node-campaign' && args.length === 2) sealNodeCampaignVerb(...args);
    else throw new Error('invalid deflake snapshot command');
  })().catch((error) => { process.stderr.write(`[deflake] ${error.message}\n`); process.exitCode = 1; });
}
module.exports = { allocateLog, prepare, check, cleanup, reap, discard, lockReason, collectClosureEvidence, registryGroupIds };

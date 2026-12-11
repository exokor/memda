'use strict';

/**
 * CODEX INSTALL-MODE — the one place the host writes into its own home.
 *
 * Codex has no session-scoped skills root (`--add-dir` is a Claude-only flag, and `CODEX_HOME` also
 * holds the user's sign-in, so it cannot be swapped per session — the decision row, read
 * codex-rs/ext/skills/src/host_roots.rs:48-185), so the bundle's `codex/<name>/` items are
 * INSTALLED into `$HOME/.agents/skills/<name>/` with the SAME dpkg-conffile rule the box's own
 * managed-skill installer already uses (lib/coding-cli-skill-installer.js): a pristine copy is
 * created/updated, an edited copy is kept and reported, a folder CTM never wrote is untouched.
 *
 * REPLACE/REUSE, never a parallel installer: the marker/record constants, the root-record reader,
 * the root-record writer and the `writeAllowed` all come from lib/coding-cli-skill-installer.js.
 * A directory-source plan is a genuinely different shape from that module's one-file template plan
 * (its `buildPlan` classifies a single SKILL.md against a known-hash SET; here the unit is a whole
 * directory compared hash-for-hash against the tree copy), so the planner lives here and calls the
 * shared helpers; folding the two into one function would make the single-file path read worse.
 *
 * Classification (first match wins), per name:
 *   1. target dir missing            -> `removed` when the root record remembers an `agent-bundle`
 *                                       entry (the user deleted it — never resurrect), else `create`.
 *                                       EXCEPTION: a leftover `.<name>.ctm-retired-*` (crash
 *                                       mid-swap) means `create`.
 *   2. no marker, or `source !== 'agent-bundle'` -> `conflict` (user-authored, or another
 *                                       installer's copy — untouched, not even hashed).
 *   3. `diskDirHash !== marker.sha256` -> `edited` (kept; reported as "changed on box").
 *   4. `diskDirHash === bundleDirHash` -> `noop`.
 *   5. else                             -> `update`.
 *   retire: an installed `agent-bundle` copy of THIS hub, pristine, ABSENT from the current tree ->
 *           `retire` (the hub deleted that skill). Edited or other-hub copies are never retired.
 *
 * Write order per skill: staging dir (0644/0755 — the tree's read-only modes must NOT be copied, the
 * user has to be able to edit) holding the copied bytes + the marker, then the swap (rename old to
 * `.<name>.ctm-retired-*`, rename staging into place, remove the retired dir), then the root-record
 * entry (atomic writes throughout, mirroring the installer's order).
 *
 * EVENT-DRIVEN, never a timer (stabilization lint): the store only changes at the two moments
 * lib/agent-bundle/gc.js already names (boot, and a manifest PUT), so the codex install is scheduled
 * from the manifest-PUT seam — and, on a box, once per boot for every hub pointer it holds
 * (`scheduleCodexInstallForAllHubsAtBoot`) — and is single-flight exactly like `scheduleCollectGarbage`.
 *
 * MANAGED NAMES: a tree
 * item whose name is a key of `MANAGED_SKILLS` is still classified `skipped_managed` — the hub's
 * bytes never land as a managed copy — but the run then asks the BOX's own managed installer
 * (`_installManagedForCodex`) to install that name for `codex` in mode `install`. Presence comes from
 * the hub's tree; content always comes from the box's release; the installer keeps its own modes,
 * markers and gates.
 *
 * The SAME planner/executor runs a
 * SECOND target — the tree's `claude/.claude/skills/<name>/` items into the box's own Claude skills
 * home (`installer.skillsRootFor('claude')`), with identical classification/marker/record/retire rules
 * — so a Claude session created LOCALLY on the box (no hub bundle mount) still gets the user's skills.
 * See `TARGETS`; the module keeps its `codex` name because that first target is the contract.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const { atomicWriteFile } = require('../../atomic-write');
const store = require('./store');
const installer = require('../coding-cli-skill-installer');
const { ctmPluginEnabled } = require('../ctm-plugin');

/** The box-home write target. NOT `$CODEX_HOME/skills` — Codex marks that root deprecated. */
const AGENTS_SKILLS_DIR = '.agents';
const SKILLS_DIR = 'skills';
/** The id shape an item name must have to be usable as a directory name (store.js's ID_RE). */
const NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
const STAGING_RE = /^\.(.+)\.ctm-staging-[0-9a-f]+$/;
const RETIRED_RE = /^\.(.+)\.ctm-retired-[0-9a-f]+$/;
/** The marker `source` THIS module writes (the installer's own copies carry its own source string). */
const SOURCE = 'agent-bundle';

const { writeAllowed, MANAGED_SKILLS, LEGACY_MANAGED_NAMES } = installer;
const { MARKER_FILE, ROOT_RECORD_FILE, readMarker, readRootRecord, writeRootRecord } = installer._internals;

/**
 * The SAME planner/executor drives
 * two targets — (tree sub-path, box root) — instead of a second installer.
 *
 * `codex` is the install this module has always done: `<treeDir>/codex/<name>/` →
 * `<homeDir>/.agents/skills/<name>/`.
 *
 * `claude` is the new half: `<treeDir>/claude/.claude/skills/<name>/` → the box's OWN Claude skills
 * home (`installer.skillsRootFor('claude')` = `<CLAUDE_CONFIG_DIR|~/.claude>/skills`). A Claude session
 * created LOCALLY on the box (no hub record → no `--add-dir` bundle mount) then still sees the hub's
 * user skills, so its user skills resolve.
 *
 * `managed(name)` marks the names whose hub bytes must NEVER land — the box's own release/plugin is
 * their source (`skipped_managed`). The Codex side keeps exactly today's `MANAGED_SKILLS`
 * rule (its run then asks the box's managed installer to supply the bytes); the Claude side skips the
 * wider `MANAGED_SKILLS ∪ LEGACY_MANAGED_NAMES` set the hub's own Claude side already drops (build.js
 * `PLUGIN_MANAGED_SKILL_NAMES`), with no managed re-install step — the plugin supplies them.
 */
const TARGETS = Object.freeze({
  codex: Object.freeze({
    agent: 'codex',
    treeSubdir: 'codex',
    managed: (name) => Object.hasOwn(MANAGED_SKILLS, name),
    rootFor: (homeDir) => path.join(homeDir, AGENTS_SKILLS_DIR, SKILLS_DIR),
  }),
  claude: Object.freeze({
    agent: 'claude',
    treeSubdir: 'claude/.claude/skills',
    managed: (name) => Object.hasOwn(MANAGED_SKILLS, name) || Object.hasOwn(LEGACY_MANAGED_NAMES, name),
    // The box's own Claude skills home, resolved by the INSTALLER so a root change is caught here too.
    rootFor: (homeDir, env) => installer.skillsRootFor('claude', { env, homeDir }),
  }),
});

/** Resolve a target spec by id (default `codex`). An unknown id is a programming error, not data. */
function targetSpec(target) {
  const spec = TARGETS[target || 'codex'];
  if (!spec) throw new Error(`Unknown agent-bundle install target: ${target}`);
  return spec;
}

/** REPORT sink: a throwing reporting backend must never turn a per-skill failure into a throw. */
function _report(report, error) {
  if (typeof report !== 'function') return;
  try {
    report(error);
  } catch {
    /* expected: the report sink is best-effort telemetry; its own failure is not an install failure */
  }
}

function _rand() {
  return crypto.randomBytes(6).toString('hex');
}

function _sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** The Codex install root. Absolute; `homeDir` is injected so a test never reads the real home.
 *  The Claude target's root is `installer.skillsRootFor('claude', …)` (see TARGETS) — never re-derived. */
function skillsRoot(homeDir) {
  return path.join(homeDir, AGENTS_SKILLS_DIR, SKILLS_DIR);
}

async function _statOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error; // RETHROW: an unreadable path is a real fault the caller REPORTs
  }
}

async function _isDir(target) {
  const stat = await _statOrNull(target);
  return stat !== null && stat.isDirectory();
}

/** readdir of a directory that may not exist yet (an empty root is not an error). */
async function _readdirOrEmpty(dir) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return []; /* expected: no root yet */
    throw error; // RETHROW: an unreadable directory is a real fault
  }
}

/** Recursive remove that tolerates a vanished path (a concurrent run, or the rename that consumed it). */
async function _removeQuiet(target) {
  try {
    await fsp.rm(target, { recursive: true, force: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return; /* expected: already gone */
    throw error; // RETHROW: a failed removal is a real fault (the caller REPORTs it)
  }
}

/**
 * sha256 over the sorted `{relPath, exec, sha256}` of every regular file under `dir`, EXCLUDING
 * dot-names at any depth (so a `.ctm-managed` marker or a `.SKILL.md.edited-*.bak` backup never
 * counts) and never following a symlink out of the directory (symlinks and other non-regular files
 * are skipped — the hub builder already excludes them from the tree, so the tree copy and the
 * installed copy hash equal iff their bytes match).
 *
 * @returns {Promise<string>} 64-hex digest
 */
async function dirHash(dir) {
  const files = [];
  await _walk(dir, '', files);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const payload = files.map((file) => `${file.relPath}\0${file.exec ? 'x' : '-'}\0${file.sha256}\n`).join('');
  return _sha256(payload);
}

async function _walk(base, rel, out) {
  const current = rel ? path.join(base, rel) : base;
  for (const dirent of await _readdirOrEmpty(current)) {
    if (dirent.name.startsWith('.')) continue; // markers/backups are never content
    const childRel = rel ? `${rel}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      await _walk(base, childRel, out);
      continue;
    }
    if (!dirent.isFile()) continue; // symlink/socket/fifo: never followed, never hashed
    const full = path.join(base, ...childRel.split('/'));
    const stat = await fsp.lstat(full);
    const content = await fsp.readFile(full);
    out.push({ relPath: childRel, exec: (stat.mode & 0o111) !== 0, sha256: _sha256(content) });
  }
}

/** Copy a tree item into `destDir` with USER-writable modes: files 0644 (the exec bit preserved as
 *  0755), dirs 0755. The tree's 0444/0555 read-only modes must never be reproduced — the user edits
 *  these copies, and a 0444 SKILL.md would make that a chmod first. */
async function _copyDir(srcDir, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  await fsp.chmod(destDir, 0o755);
  for (const dirent of await fsp.readdir(srcDir, { withFileTypes: true })) {
    if (dirent.name.startsWith('.')) continue; // a tree never carries one, but a marker never travels
    const src = path.join(srcDir, dirent.name);
    const dest = path.join(destDir, dirent.name);
    if (dirent.isDirectory()) {
      await _copyDir(src, dest);
      continue;
    }
    if (!dirent.isFile()) continue;
    const stat = await fsp.lstat(src);
    await fsp.copyFile(src, dest);
    await fsp.chmod(dest, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644);
  }
}

/** The bundle's item names for one target — directories under `<treeDir>/<treeSubdir>`, sorted,
 *  dot-names excluded. `treeSubdir` is the manifest entry prefix (`codex`, or `claude/.claude/skills`). */
async function _bundleItemNames(treeDir, treeSubdir = 'codex') {
  const dirents = await _readdirOrEmpty(path.join(treeDir, ...String(treeSubdir).split('/')));
  return dirents
    .filter((dirent) => dirent.isDirectory() && !dirent.name.startsWith('.') && NAME_RE.test(dirent.name))
    .map((dirent) => dirent.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The names under `root` a hub copy could own: real directories that are not our bookkeeping dirs. */
function _installedNames(dirents) {
  return dirents
    .filter((dirent) => dirent.isDirectory() && !dirent.name.startsWith('.') && NAME_RE.test(dirent.name))
    .map((dirent) => dirent.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The names a leftover DIRECTORY in `root` belongs to — the fingerprint of a crash between the two
 *  renames of a swap (or of a retire that never finished). */
function _leftoverPrefixes(dirents) {
  const names = new Set();
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const match = RETIRED_RE.exec(dirent.name) || STAGING_RE.exec(dirent.name);
    if (match) names.add(match[1]);
  }
  return names;
}

function _recordEntry(record, name) {
  const entry = record && record.skills && record.skills[name];
  return entry && typeof entry === 'object' ? entry : null;
}

/**
 * Plan the install. Read-only: not a single write happens here.
 *
 * @param {string} treeDir absolute materialized tree dir (`trees/<hex>`)
 * @param {object} [options]
 * @param {'codex'|'claude'} [options.target='codex'] which (tree sub-path, box root) to plan —
 *   `codex` is the `<treeDir>/codex/<name>/` → `<homeDir>/.agents/skills/<name>/`; `claude` is
 *   `<treeDir>/claude/.claude/skills/<name>/` → `installer.skillsRootFor('claude')`.
 * @param {string} [options.hubPeerId] the hub whose copy this is (marker + retire ownership)
 * @param {string} [options.homeDir=os.homedir()] the box user's home (a test passes a temp HOME)
 * @param {NodeJS.ProcessEnv} [options.env=process.env] the Claude root honours `CLAUDE_CONFIG_DIR`
 * @param {boolean} [options.isPrimary=false] only a primary may write the real home
 * @param {string} [options.realHome=os.userInfo().homedir] the password-database home (ignores $HOME)
 * @param {Function} [options.log]
 * @returns {Promise<{root: string, writeAllowed: boolean, plans: object[]}>} plus the re-plan inputs
 *          an apply needs (`target`, `treeDir`, `hubPeerId`, `treeHash`, `homeDir`, `env`, `isPrimary`,
 *          `realHome`, `treeSubdir`).
 */
async function planBundleCodexInstall(treeDir, {
  target = 'codex', hubPeerId = '', homeDir = os.homedir(), env = process.env,
  isPrimary = false, realHome = os.userInfo().homedir, log,
  // Apply's per-name re-plan passes the one name it is about to write, so a run hashes each
  // directory a bounded number of times instead of re-hashing every skill once per skill.
  onlyName = null,
} = {}) {
  const spec = targetSpec(target);
  const root = spec.rootFor(homeDir, env);
  const hub = String(hubPeerId == null ? '' : hubPeerId).trim();
  const baseName = path.basename(treeDir);
  const treeHash = /^[0-9a-f]{64}$/.test(baseName) ? `sha256:${baseName}` : null;

  const [allowed, record, bundleNames, rootDirents] = await Promise.all([
    writeAllowed(root, { isPrimary, realHome }),
    readRootRecord(root, { log }),
    _bundleItemNames(treeDir, spec.treeSubdir),
    _readdirOrEmpty(root),
  ]);
  const leftovers = _leftoverPrefixes(rootDirents);

  const plans = [];
  for (const name of bundleNames) {
    if (onlyName !== null && name !== onlyName) continue;
    const targetDir = path.join(root, name);
    const bundleDirHash = await dirHash(path.join(treeDir, ...spec.treeSubdir.split('/'), name));
    if (spec.managed(name)) {
      // The row stays `skipped_managed` — the hub's bytes are never written, not even
      // hashed for content. The BOX's own release supplies the bytes, through the box's managed
      // installer (`_installManagedForCodex`, mode `install`, run right after the bundle apply), so a
      // hub copy can never shadow the release its Memda MCP tools pair with. The Claude
      // side skips the same names (plus the legacy ones) with no managed step — its plugin supplies them.
      plans.push({ name, action: 'skipped_managed', targetDir, bundleDirHash, diskDirHash: null, marker: null });
      continue;
    }
    let action;
    let diskDirHash = null;
    let marker = null;
    if (!(await _isDir(targetDir))) {
      // Rule 1. The leftover-retired exception is checked FIRST: a name the tree still HAS must be
      // restored even though a record entry (which the crashed run never dropped) would say `removed`.
      if (leftovers.has(name)) action = 'create';
      else {
        const entry = _recordEntry(record, name);
        action = entry && entry.source === SOURCE ? 'removed' : 'create';
      }
    } else {
      marker = await readMarker(targetDir, name);
      if (!marker || marker.source !== SOURCE) {
        action = 'conflict'; // user-authored, or another installer's copy — not even hashed
      } else {
        diskDirHash = await dirHash(targetDir);
        if (marker.sha256 !== diskDirHash) action = 'edited';
        else if (diskDirHash === bundleDirHash) action = 'noop';
        else action = 'update';
      }
    }
    plans.push({ name, action, targetDir, bundleDirHash, diskDirHash, marker });
  }

  // Retire: installed agent-bundle copies of THIS hub that the current tree no longer has.
  const inTree = new Set(bundleNames);
  for (const name of _installedNames(rootDirents)) {
    if (inTree.has(name)) continue;
    if (onlyName !== null && name !== onlyName) continue;
    const targetDir = path.join(root, name);
    const marker = await readMarker(targetDir, name);
    if (!marker || marker.source !== SOURCE || marker.hubPeerId !== hub) continue; // not ours: never retired
    const diskDirHash = await dirHash(targetDir);
    if (marker.sha256 !== diskDirHash) continue; // edited on the box: kept, never retired
    plans.push({ name, action: 'retire', targetDir, bundleDirHash: null, diskDirHash, marker });
  }

  return {
    target: spec.agent, treeSubdir: spec.treeSubdir,
    root, writeAllowed: allowed, plans, treeDir, hubPeerId: hub, treeHash, homeDir, env, isPrimary, realHome,
  };
}

/**
 * Dirs a crashed run left behind, removed once they are older than this run (nothing of OURS is
 * younger than `runStartMs`).
 *
 * `wanted(name)` splits the job in two, and that split is load-bearing: a `.<name>.ctm-retired-*` dir
 * is the ONLY evidence that a swap crashed mid-flight (rule 1's exception), so it must still be there
 * when the apply-time re-plan classifies the name — hence the start-of-apply sweep skips the names
 * this run is about to act on, and those get their leftovers removed after the run's own swaps.
 */
async function _sweepLeftovers(root, runStartMs, wanted = () => true) {
  for (const dirent of await _readdirOrEmpty(root)) {
    if (!dirent.isDirectory()) continue;
    const match = RETIRED_RE.exec(dirent.name) || STAGING_RE.exec(dirent.name);
    if (!match || !wanted(match[1])) continue;
    const target = path.join(root, dirent.name);
    const stat = await _statOrNull(target);
    if (!stat || stat.mtimeMs > runStartMs) continue; // younger than this run: not ours to touch
    await _removeQuiet(target);
  }
}

/** Remove the root-record entry for `name`. `writeRootRecord` only merges, so a drop reads and writes
 *  through the shared reader/format — a re-add by the hub must then classify `create`, not `removed`. */
async function _dropRecordEntry(root, name, log) {
  const current = await readRootRecord(root, { log });
  if (!current || !current.skills || !Object.hasOwn(current.skills, name)) return;
  delete current.skills[name];
  await atomicWriteFile(path.join(root, ROOT_RECORD_FILE), JSON.stringify(current, null, 2) + '\n');
}

/**
 * Apply a plan. Never throws for a per-skill failure — that skill's result carries `skipped:'error'`
 * and the fault reaches `report`; the run continues (REPORT + continue, like syncManagedSkills).
 *
 * @param {object} plan from planBundleCodexInstall
 * @param {object} [options]
 * @param {string} [options.hubPeerId] falls back to the plan's
 * @param {string} [options.treeHash] falls back to the plan's (derived from the tree dir name)
 * @param {() => Date} [options.now]
 * @param {Function} [options.report]
 * @param {Function} [options.log]
 * @returns {Promise<{results: Array<{name: string, action: string, written: boolean, skipped: string|null}>}>}
 */
async function applyBundleCodexInstall(plan, {
  hubPeerId = null, treeHash = null, now = () => new Date(), report = null, log,
} = {}) {
  const root = plan.root;
  const hub = String((hubPeerId == null ? plan.hubPeerId : hubPeerId) || '').trim();
  const hash = treeHash == null ? plan.treeHash : treeHash;

  if (!plan.writeAllowed) {
    // A non-primary instance never writes the real home. Every result says so; nothing is touched.
    return {
      results: plan.plans.map((entry) => ({
        name: entry.name, action: entry.action, written: false, skipped: 'write_blocked_real_home',
      })),
    };
  }

  const stamp = now();
  const plannedNames = new Set(plan.plans.map((entry) => entry.name));
  const results = [];
  try {
    // Start of apply: everything older than this run EXCEPT the names below — their leftover is the
    // crash fingerprint the re-plan still has to read (see _sweepLeftovers).
    await _sweepLeftovers(root, stamp.getTime(), (name) => !plannedNames.has(name));
  } catch (error) {
    _report(report, error); // REPORT: a failed cleanup must not stop this run's real work
  }

  for (const entry of plan.plans) {
    const result = { name: entry.name, action: entry.action, written: false, skipped: null };
    try {
      // Re-plan THIS name and refuse if its action moved (a lost race): never write against a stale plan.
      const fresh = await planBundleCodexInstall(plan.treeDir, {
        target: plan.target, hubPeerId: hub, homeDir: plan.homeDir, env: plan.env,
        isPrimary: plan.isPrimary, realHome: plan.realHome, log,
        onlyName: entry.name,
      });
      const current = fresh.plans.find((candidate) => candidate.name === entry.name) || null;
      if (!current || current.action !== entry.action) {
        result.skipped = 'plan_changed';
        results.push(result);
        continue;
      }
      if (current.action === 'create' || current.action === 'update') {
        await _installOne(root, current, fresh, { hub, hash, stamp, report, log });
        result.written = true;
      } else if (current.action === 'retire') {
        await _retireOne(root, current, log);
        result.written = true;
      }
      // noop / conflict / edited / removed / skipped_managed: nothing is written.
    } catch (error) {
      // REPORT: one skill's failure never aborts the others (and never rejects the caller).
      result.skipped = 'error';
      _report(report, error);
    }
    results.push(result);
  }

  try {
    // End of apply: the names the start sweep had to leave alone (no swap of ours survives this).
    await _sweepLeftovers(root, stamp.getTime(), (name) => plannedNames.has(name));
  } catch (error) {
    _report(report, error); // REPORT: leftover cleanup is best-effort and retried by the next run
  }
  return { results };
}

async function _installOne(root, current, fresh, { hub, hash, stamp, report, log }) {
  const name = current.name;
  const installedAt = (current.marker && current.marker.installedAt) || stamp.toISOString();
  const staging = path.join(root, `.${name}.ctm-staging-${_rand()}`);
  try {
    await _copyDir(path.join(fresh.treeDir, ...fresh.treeSubdir.split('/'), name), staging);
    await atomicWriteFile(path.join(staging, MARKER_FILE), JSON.stringify({
      schema: 2,
      name,
      source: SOURCE,
      hubPeerId: hub,
      treeHash: hash,
      sha256: current.bundleDirHash,
      installedAt,
      updatedAt: stamp.toISOString(),
    }, null, 2) + '\n');
    if (current.action === 'update') {
      // Crash window: between these two renames the target is missing and `.<name>.ctm-retired-*`
      // is present — which is exactly what the planner's rule-1 exception turns back into `create`.
      const retired = path.join(root, `.${name}.ctm-retired-${_rand()}`);
      await fsp.rename(current.targetDir, retired);
      try {
        await fsp.rename(staging, current.targetDir);
      } catch (error) {
        await _removeQuiet(retired); // then RETHROW: never leave a half-swapped install behind
        throw error;
      }
      await _removeQuiet(retired);
    } else {
      await fsp.rename(staging, current.targetDir);
    }
  } catch (error) {
    await _removeQuiet(staging); // RETHROW: the caller REPORTs it and the original directory survives
    throw error;
  }
  await writeRootRecord(root, name, {
    source: SOURCE,
    hubPeerId: hub,
    lastSha256: current.bundleDirHash,
    lastWrittenAt: stamp.toISOString(),
    firstInstalledAt: installedAt,
  }, log);
}

async function _retireOne(root, current, log) {
  const retired = path.join(root, `.${current.name}.ctm-retired-${_rand()}`);
  await fsp.rename(current.targetDir, retired);
  await _removeQuiet(retired);
  // Drop the record entry: a later re-add by the hub is `create`, never `removed`.
  await _dropRecordEntry(root, current.name, log);
}

let _inFlight = null;
// hubPeerId -> { dataDir, deps } for calls that arrived while a run was in flight. Unlike the GC
// (one sweep covers everything), a run installs ONE hub's tree as of when it read the pointer, so a
// call for another hub — or the same hub after a newer PUT — must get a run of its own afterwards.
const _pending = new Map();

/**
 * Single-flight trigger for the manifest-PUT seam (and any future boot hook). A call while an install
 * is running returns THAT run's promise and queues one follow-up run for its hub (coalesced: the
 * latest deps per hub win), started as soon as the current run settles; a call after it settles
 * starts a new one. Never rejects: the returned promise always resolves (a fault reaches `report`).
 * The tree is resolved through the hub's CURRENT pointer, so the caller needs nothing but the hub
 * identity.
 *
 * Deliberately not `async` — an async wrapper would hand every caller a fresh promise and break the
 * "same promise" contract the single-flight test asserts (gc.js's own reasoning).
 *
 * @param {string} dataDir
 * @param {object} [deps]
 * @param {string} [deps.hubPeerId] the hub whose CURRENT tree to install
 * @param {boolean} [deps.isPrimary]
 * @param {string} [deps.homeDir]
 * @param {string} [deps.realHome]
 * @param {() => Date} [deps.now]
 * @param {Function} [deps.report]
 * @param {Function} [deps.log]
 * @returns {Promise<{results: object[], managed: object[], claudeResults: object[]}>} `results` are the
 *   Codex-target rows, `managed` the box-release managed rows, `claudeResults` the Claude-target
 *   rows (same shape as `results`); all three are `[]` when there is no hub, no pointer, or no tree.
 */
function scheduleBundleCodexInstall(dataDir, deps = {}) {
  if (_inFlight) {
    _pending.set(String((deps && deps.hubPeerId) || ''), { dataDir, deps });
    return _inFlight;
  }
  const run = Promise.resolve()
    .then(() => _runCodexInstall(dataDir, deps))
    .catch((error) => {
      // REPORT: a run that fails as a whole (not per skill) must not reject into a `void` caller.
      _report(deps && deps.report, error);
      return { results: [], managed: [], claudeResults: [] };
    });
  _inFlight = run;
  // `run` never rejects, so this settlement tail cannot itself create an unhandled rejection.
  const settle = () => {
    if (_inFlight !== run) return;
    _inFlight = null;
    if (!_pending.size) return;
    const [key, next] = _pending.entries().next().value;
    _pending.delete(key);
    scheduleBundleCodexInstall(next.dataDir, next.deps); // never rejects (see above)
  };
  run.then(settle, settle);
  return run;
}

/** The one-word outcome for a managed row (`created` / `updated` / `kept-<action>` / `skipped-<reason>`).
 *  The plugin-lane row is the one exception: its outcome prints as the phrase this lane
 *  names (`ctm plugin lane`), not as a `skipped-...` token. */
function _managedOutcome(row) {
  if (row.skipped === 'ctm_plugin_lane') return 'ctm plugin lane';
  if (row.skipped) return `skipped-${row.skipped}`;
  if (row.written) return row.action === 'create' ? 'created' : 'updated';
  return `kept-${row.action}`;
}

/**
 * Run the box's OWN
 * managed installer for every plan entry the bundle layer classified `skipped_managed`.
 *
 * Presence is the hub's tree (an entry exists only because `<treeDir>/codex/<name>/` does); content,
 * mode, marker and gates are the installer's (`mode: 'install'` — create/update only, so a user's
 * deletion or edit is respected exactly as on a desktop — plus the MCP gate and the real-home
 * gate). Nothing here reads the hub's bytes.
 *
 * One name's failure never stops another: a throw becomes `skipped: 'error'` on that row, is REPORTed,
 * and the loop continues.
 *
 * When the plugin lane is on
 * (`ctmPluginEnabled()`), Codex gets these skills from the CTM plugin instead, so every row is
 * returned as `skipped: 'ctm_plugin_lane'` with the installer never called.
 *
 * @param {Array<{name: string, action: string}>} planEntries  `plan.plans` from planBundleCodexInstall
 * @param {{ env?: object, homeDir?: string, isPrimary?: boolean, realHome?: string,
 *           isMcpConfigured?: (agent: string) => boolean, now?: () => Date,
 *           report?: Function, log?: Function }} [deps]
 * @returns {Promise<Array<{name: string, action: string|null, written: boolean, skipped: string|null}>>}
 *          one row per managed name (action = the installer plan's action; skipped: 'error' on a throw)
 */
async function _installManagedForCodex(planEntries, deps = {}) {
  const options = deps || {};
  const log = typeof options.log === 'function' ? options.log : console.log;
  const rows = [];
  for (const entry of Array.isArray(planEntries) ? planEntries : []) {
    if (!entry || entry.action !== 'skipped_managed') continue;
    const name = entry.name;
    if (ctmPluginEnabled()) {
      // With the plugin lane on, Codex loads these skills from the CTM plugin, so the
      // box stops creating legacy `$CODEX_HOME/skills` copies for them. Presence is still the hub's
      // tree; only the COPY is dropped, and the row says why.
      const laneRow = { name, action: entry.action, written: false, skipped: 'ctm_plugin_lane' };
      log(`[agent-bundle] codex managed ${name}: ${_managedOutcome(laneRow)}`);
      rows.push(laneRow);
      continue;
    }
    const row = { name, action: null, written: false, skipped: null };
    try {
      // `isMcpConfigured` is passed through UNCHANGED (including `undefined`): the installer itself
      // answers `mcp_not_configured` when it is not a function, so there is exactly one gate.
      const managedPlan = await installer.planSkillInstall('codex', name, {
        env: options.env,
        homeDir: options.homeDir,
        isPrimary: options.isPrimary,
        realHome: options.realHome,
        log: options.log,
      });
      row.action = managedPlan.action;
      const result = await installer.applySkillInstall(managedPlan, {
        mode: 'install',
        isMcpConfigured: options.isMcpConfigured,
        isPrimary: options.isPrimary,
        realHome: options.realHome,
        homeDir: options.homeDir,
        env: options.env,
        now: options.now,
        log: options.log,
      });
      row.written = result.written === true;
      row.skipped = result.skipped || null;
    } catch (error) {
      // REPORT: one managed name's failure must not abort the run (or reject the caller).
      row.skipped = 'error';
      _report(options.report, error);
    }
    // Every managed outcome is visible — today's silent `skipped_managed` is what hid this gap.
    log(`[agent-bundle] codex managed ${name}: ${_managedOutcome(row)}`);
    rows.push(row);
  }
  return rows;
}

async function _runCodexInstall(dataDir, deps) {
  const hubPeerId = String((deps && deps.hubPeerId) == null ? '' : deps.hubPeerId).trim();
  if (!hubPeerId) return { results: [], managed: [], claudeResults: [] }; // no hub, no install
  const treeHash = await store.currentHubTree(dataDir, hubPeerId);
  if (!treeHash) return { results: [], managed: [], claudeResults: [] };
  const treeDir = path.join(store.storeRoot(dataDir), 'trees', treeHash.replace(/^sha256:/, ''));
  if (!(await _isDir(treeDir))) return { results: [], managed: [], claudeResults: [] }; // gone: not a fault

  const planOpts = {
    hubPeerId,
    homeDir: deps.homeDir,
    env: deps.env,
    isPrimary: deps.isPrimary,
    realHome: deps.realHome,
    log: deps.log,
  };
  const applyOpts = { hubPeerId, treeHash, now: deps.now, report: deps.report, log: deps.log };

  // Target 1 — the Codex install into `<homeDir>/.agents/skills`.
  const plan = await planBundleCodexInstall(treeDir, { target: 'codex', ...planOpts });
  const applied = await applyBundleCodexInstall(plan, applyOpts);
  // Runs even when `plan.writeAllowed` is false: the bundle root's refusal says nothing about
  // the managed root, and the installer applies its own gate to THAT root itself.
  const managed = await _installManagedForCodex(plan.plans, {
    env: deps.env,
    homeDir: deps.homeDir,
    isPrimary: deps.isPrimary,
    realHome: deps.realHome,
    isMcpConfigured: deps.isMcpConfigured,
    now: deps.now,
    report: deps.report,
    log: deps.log,
  });

  // Target 2 — the SAME tree's
  // `claude/.claude/skills/<name>/` items into the box's own Claude skills home, so a Claude session
  // created LOCALLY on the box (no hub bundle mount) still sees the hub's user skills. No managed step:
  // the managed names are `skipped_managed` on the plan and the box's plugin supplies them.
  const claudePlan = await planBundleCodexInstall(treeDir, { target: 'claude', ...planOpts });
  const claudeApplied = await applyBundleCodexInstall(claudePlan, applyOpts);

  return { results: applied.results, managed, claudeResults: claudeApplied.results };
}

/**
 * The boot trigger. One Codex
 * install per hub pointer this box holds, so a box that already has a tree catches up on its first
 * restart instead of waiting for the hub's tree to change. A desktop with no `hubs/*.json`
 * schedules nothing at all (the desktop behaviour is unchanged).
 *
 * NEVER rejects — the caller is a `void` line in the boot sequence: a store read fault is REPORTed
 * and scheduling stops (a store we cannot read would fail per hub anyway).
 *
 * @param {string} dataDir
 * @param {{ schedule?: (dataDir: string, deps: object) => Promise<object>, report?: Function } & object} [deps]
 *   `schedule` is injectable for tests (default: `scheduleBundleCodexInstall`); every other key is
 *   forwarded to it unchanged.
 * @returns {Promise<string[]>} the hub ids scheduled ([] when there are none, or on a store fault)
 */
async function scheduleCodexInstallForAllHubsAtBoot(dataDir, deps = {}) {
  const options = deps || {};
  const schedule = typeof options.schedule === 'function' ? options.schedule : scheduleBundleCodexInstall;
  try {
    const hubPeerIds = await store.hubPeerIds(dataDir);
    for (const hubPeerId of hubPeerIds) schedule(dataDir, { ...options, hubPeerId });
    return hubPeerIds;
  } catch (error) {
    // REPORT: a boot hook must never reject into its `void` caller; the next boot retries.
    _report(options.report, error);
    return [];
  }
}

/** Test-only: drop the single-flight latch so each test observes its own run. */
function _resetForTests() {
  _inFlight = null;
  _pending.clear();
}

/** Test-only: resolve once no run is in flight and none is queued. `settle` starts the queued run
 *  synchronously before any later continuation, so awaiting the current run and re-checking
 *  observes every follow-up without a timer. */
async function _whenIdleForTests() {
  while (_inFlight) await _inFlight;
}

module.exports = {
  planBundleCodexInstall,
  applyBundleCodexInstall,
  scheduleBundleCodexInstall,
  // The boot fan-out — one Codex install per hub pointer this box holds.
  scheduleCodexInstallForAllHubsAtBoot,
  dirHash,
  // `retireBoxSkill` moves an edited agent-bundle copy aside and must ALSO drop its root-record
  // entry, or the hub's next push would read the missing target as a user DELETION (`removed`) and
  // never re-install the pristine bundle copy. Both helpers are named here rather than re-derived.
  skillsRoot,
  dropRecordEntry: _dropRecordEntry,
  _resetForTests,
  _whenIdleForTests,
  // The managed step, named for the tests that assert its rows (and so a reader can find the
  // one place the hub's tree decides *presence* while the box's release decides *content*).
  _internals: { _installManagedForCodex },
};

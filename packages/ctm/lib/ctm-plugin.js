'use strict';

// Materialise the
// bundled CTM skills as a Claude Code plugin and a Codex plugin, both named `ctm`, into a
// content-addressed, immutable tree under CTM's data dir.
//
// Why a tree and not `--add-dir <install>/memda/skills/_templates`: the templates' layout is
// `templates/<agent>/SKILL.md`, not a plugin layout, and create-memda swaps install slots on upgrade
// (the old slot is removed), so a running session's skill files would change or vanish under it. A
// tree is never rewritten after creation, and its path carries the sha256 of the bytes it holds.
//
// The sha covers the SKILL.md files only (relPath + bytes, sorted) — plugin.json carries the version
// that is derived FROM the sha, so it cannot be part of the input.
//
// Nothing here is fatal to boot: the caller logs and reports, and a missing tree only costs the
// `--plugin-dir` flag on the next launch.

const fsp = require('node:fs/promises');
const nodeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { atomicWriteFile } = require('../atomic-write');
const { boolFlag } = require('./env-flags');
const installer = require('./coding-cli-skill-installer');
const links = require('@memda/shared/platform/link-primitives.js'); // the link primitives only, not the pointer set (test-reach)
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');
const { resolveCommand } = require('@memda/shared/platform/shell.js');

const CTM_PLUGIN_NAME = 'ctm';
const CTM_MARKETPLACE_NAME = 'ctm-local';
// The current tree (not yet referenced by a live session) plus the newest 19 older ones. A running
// session keeps its own sha path alive until it exits; the launch-arg liveness set is a later work item.
const KEEP_TREES = 20;
// It lists two skills
// and adds `fleet-sync` back -- its
// body now drives the CTM install's own `land` CLI over the machine-local repo list instead of a path
// inside the tools repo, so it is no longer tools-only.
const DESCRIPTION = 'CTM skills: /ctm:sa (Super Agent), /ctm:delegate and /ctm:fleet-sync';

// Same root the installer uses (coding-cli-skill-installer.js BUNDLED_TEMPLATES_ROOT): the running
// install's own bytes, never another box's.
const TEMPLATES_ROOT_DEFAULT = installer._internals.BUNDLED_TEMPLATES_ROOT;

const AGENTS = Object.freeze(['claude', 'codex']);
const MANIFEST_DIR = Object.freeze({ claude: '.claude-plugin', codex: '.codex-plugin' });
const TMP_PREFIX = '.tmp-';
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

/** The last successful ensure() result for this process, or null. */
let _lastTree = null;
/** The in-flight/settled default build for this process (see ensureDefaultCtmPluginTree). */
let _defaultTree = null;
/** The last syncCodexCtmPlugin outcome of this process, or null before the first call. */
let _lastCodexSync = null;
/** The last syncClaudeUserCtmPlugin outcome of this process, or null before the first call. */
let _lastClaudeUserSync = null;
/** The boot step's legacy-copy retirement rows, per agent (status reads them). */
let _retiredCopies = { claude: [], codex: [] };

/** The plugin lane is ON by default (no MCP precondition). `CTM_SKILLS_PLUGIN` turns
 *  it off with any of `boolFlag`'s off tokens (`0`, `false`, `no`, `off`); unset or empty keeps `true`,
 *  and any other value warns once and keeps the default (`lib/env-flags.js`). */
function ctmPluginEnabled() {
  return boolFlag('CTM_SKILLS_PLUGIN', true);
}

/** The tree the current process materialised (null before the first successful ensure). */
function getCtmPluginTree() {
  return _lastTree;
}

/**
 * The ONE build of this process, for the install's own data dir and package version. Both the boot
 * step and every Claude launch reach the tree through here, so a session restored during boot (which
 * launches before `scheduleManagedSkillsRefreshAtBoot` has run) still gets `--plugin-dir` instead of
 * racing the boot latch.
 *
 * Memoized: callers share one promise. A FAILED attempt clears the memo, so the next launch (or the
 * boot step) retries rather than pinning a broken tree for the life of the process.
 *
 * @returns {Promise<{sha12: string, version: string, treeDir: string, claudePluginDir: string, codexPluginDir: string, skills: string[]}>}
 */
function ensureDefaultCtmPluginTree() {
  if (_defaultTree) return _defaultTree;
  const memo = ensureCtmPluginTree({
    dataDir: require('./data-dir').getDataDir(),
    packageVersion: require('../package.json').version,
  }).catch((error) => {
    // HANDLE: the rejection reaches the caller; dropping the memo is what makes the build retryable.
    if (_defaultTree === memo) _defaultTree = null;
    throw error;
  });
  _defaultTree = memo;
  return memo;
}

function treesRoot(dataDir) {
  return path.join(dataDir, 'ctm-plugin', 'trees');
}

function treePaths(dataDir, sha12) {
  const treeDir = path.join(treesRoot(dataDir), sha12);
  return {
    treeDir,
    claudePluginDir: path.join(treeDir, 'claude'),
    codexPluginDir: path.join(treeDir, 'codex'),
  };
}

function pluginManifest({ version, codex }) {
  const manifest = { name: CTM_PLUGIN_NAME, version, description: DESCRIPTION };
  // Codex needs the explicit skills glob; Claude Code's convention reads `skills/` on its own.
  if (codex) manifest.skills = './skills/';
  return `${JSON.stringify(manifest)}\n`;
}

function compareRelPath(a, b) {
  if (a.relPath === b.relPath) return 0;
  return a.relPath < b.relPath ? -1 : 1;
}

/** sha256 over the sorted (relPath, bytes) list, truncated to 12 hex chars. */
function treeSha12(entries) {
  const hash = crypto.createHash('sha256');
  for (const entry of [...entries].sort(compareRelPath)) {
    hash.update(entry.relPath);
    hash.update('\0');
    hash.update(entry.bytes);
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

/** HANDLE: ENOENT is the ordinary "not built yet" answer; every other read error is real. */
async function pathExists(target) {
  try {
    await fsp.stat(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The entry at `target` as its OWN kind, never the link's target: `lstat` does not follow a link. The
 * win32 copy layout must inspect an entry that may be a junction a previous release left -- `stat`
 * follows such a junction and then Windows refuses to traverse it (`UNKNOWN` errno -4094,
 * `ERROR_UNTRUSTED_MOUNT_POINT`), which is what aborted the boot step before this helper existed.
 * `lstat` answers the link itself, so the caller can decide to replace it. ENOENT is the ordinary
 * "nothing here yet" answer; every other lstat error is real and propagates.
 *
 * @returns {Promise<import('node:fs').Stats|null>} the entry's own `Stats`, or null when it is absent
 */
async function lstatOrNull(target, { fs = nodeFs } = {}) {
  const fsp = fs.promises || nodeFs.promises;
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Does the directory `link` already resolve to `target`? A win32 junction records an
 * absolute, `\\?\`-prefixed target while a POSIX symlink records whatever text it was given, so the
 * comparison goes through realpath (which normalises both) rather than readlink. Anything that is not
 * a link -- missing, or a real directory -- answers false, so the caller knows it must be replaced.
 * Never throws: a missing path, a dangling link or an unreadable target all just answer false. Async
 * (the injected `fs.promises`, `node:fs/promises` by default) so no sync fs call runs on the boot /
 * main thread (`bin/main-thread-lint.js`; `writeMarketplace` is already async).
 */
async function linkResolvesTo(link, target, { fs = nodeFs } = {}) {
  const fsp = fs.promises || nodeFs.promises;
  try {
    if (!(await fsp.lstat(link)).isSymbolicLink()) return false;
  } catch {
    return false; // expected: nothing at `link` yet (the first boot), or an entry we cannot lstat
  }
  try {
    return (await fsp.realpath(link)) === (await fsp.realpath(target));
  } catch {
    return false; // expected: a dangling pointer, or a target that is not there
  }
}

/**
 * Drop an existing directory link so it can be re-created -- the LINK only, never the tree
 * it points at. `links.unlinkDir` rmdir's a win32 junction and unlinks a POSIX symlink, so a
 * recursive rm never walks into the target (the brief's prohibition). A missing link is the ordinary
 * first-boot answer; a real directory is left for the following rename to REPORT, exactly as before.
 * Async for the same reason as `linkResolvesTo`: the existence check goes through `fs.promises`.
 */
async function removeDirLinkOnly(link, { platform, fs }) {
  const fsp = fs.promises || nodeFs.promises;
  try {
    await fsp.lstat(link);
  } catch {
    return; // expected: no link at `link` yet
  }
  try {
    links.unlinkDir(link, { platform, fs });
  } catch {
    // expected: `link` is a real directory (not a link), which unlinkDir refuses to remove; the
    // rename below then fails and the caller REPORTs it.
  }
}

/** Every managed skill's two harness texts, as [relPath, bytes]. Throws when a template is missing. */
async function readTemplates(templatesRoot) {
  const names = Object.keys(installer.MANAGED_SKILLS).sort();
  const entries = [];
  for (const name of names) {
    for (const agent of AGENTS) {
      const file = path.join(
        templatesRoot,
        installer.MANAGED_SKILLS[name],
        'templates',
        installer._internals.templateAgentFor(agent),
        'SKILL.md',
      );
      let bytes;
      try {
        bytes = await fsp.readFile(file);
      } catch (error) {
        // RETHROW: a missing bundled template is a broken install, not a launch-time fallback.
        throw new Error(`ctm-plugin: missing ${agent} template for skill "${name}" at ${file}: ${error && error.message}`);
      }
      entries.push({ relPath: `${agent}/skills/${name}/SKILL.md`, bytes });
    }
  }
  return { names, entries };
}

async function writeFileAt(root, relPath, contents) {
  const target = path.join(root, ...relPath.split('/'));
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, contents);
}

async function writeTree(treeDir, { entries, version }) {
  for (const entry of entries) await writeFileAt(treeDir, entry.relPath, entry.bytes);
  for (const agent of AGENTS) {
    await writeFileAt(treeDir, `${agent}/${MANIFEST_DIR[agent]}/plugin.json`, pluginManifest({ version, codex: agent === 'codex' }));
  }
}

/**
 * Build (or reuse) the tree for the bundled templates. Idempotent: an existing tree dir is returned
 * untouched (immutable), so a tree only ever grows into a fresh sha.
 *
 * The tree is assembled in a sibling `<trees>/.tmp-<sha>-<pid>-<rand>/` dir and renamed into place,
 * so a reader never observes a partial tree; a losing concurrent builder drops its temp dir.
 *
 * @param {{dataDir?: string, packageVersion?: string, templatesRoot?: string}} [options]
 * @returns {Promise<{sha12: string, version: string, treeDir: string, claudePluginDir: string, codexPluginDir: string, skills: string[]}>}
 */
async function ensureCtmPluginTree({ dataDir, packageVersion, templatesRoot } = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new Error('ctm-plugin: dataDir is required');
  const root = typeof templatesRoot === 'string' && templatesRoot !== '' ? templatesRoot : TEMPLATES_ROOT_DEFAULT;
  const { names, entries } = await readTemplates(root);
  const sha12 = treeSha12(entries);
  const base = packageVersion === undefined || packageVersion === null || packageVersion === '' ? '0.0.0' : String(packageVersion);
  const version = `${base}+${sha12}`;
  const paths = treePaths(dataDir, sha12);
  const result = { sha12, version, ...paths, skills: names };

  if (await pathExists(paths.treeDir)) {
    _lastTree = result;
    return result;
  }

  await fsp.mkdir(treesRoot(dataDir), { recursive: true });
  const tmpDir = path.join(treesRoot(dataDir), `${TMP_PREFIX}${sha12}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  await writeTree(tmpDir, { entries, version });
  try {
    await fsp.rename(tmpDir, paths.treeDir);
  } catch (error) {
    // HANDLE: a concurrent builder won the race and already published this sha; the temp copy is
    // dropped and the published tree is the answer. Any other rename failure is re-thrown.
    await fsp.rm(tmpDir, { recursive: true, force: true });
    if (error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY')) {
      _lastTree = result;
      return result;
    }
    throw error;
  }
  _lastTree = result;
  return result;
}

/** REPORT: a single failed collection/removal is retried on the next boot, never fatal here. */
async function readDirEntries(dir, report) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    report(error);
    return [];
  }
}

async function statOrNull(target, report) {
  try {
    return await fsp.stat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    report(error);
    return null;
  }
}

/**
 * Keep the current tree + the newest `KEEP_TREES - 1` others (by directory mtime), remove the rest,
 * and sweep leftover `.tmp-*` dirs older than an hour (a crashed builder). Never throws for one
 * failed removal — the failure goes to the optional `report(error)` callback.
 *
 * @param {{dataDir?: string, currentSha12?: string, report?: (error: Error) => void}} [options]
 * @returns {Promise<{removed: string[]}>}
 */
async function gcCtmPluginTrees({ dataDir, currentSha12, report } = {}) {
  const removed = [];
  const reportError = typeof report === 'function' ? report : () => undefined;
  if (typeof dataDir !== 'string' || dataDir === '') return { removed };
  const root = treesRoot(dataDir);
  const dirents = await readDirEntries(root, reportError);
  const now = Date.now();
  const trees = [];
  const stale = [];
  for (const entry of dirents) {
    if (!entry.isDirectory()) continue;
    const full = path.join(root, entry.name);
    const stat = await statOrNull(full, reportError);
    if (!stat) continue;
    if (entry.name.startsWith(TMP_PREFIX)) {
      if (now - stat.mtimeMs > TMP_MAX_AGE_MS) stale.push(full);
      continue;
    }
    trees.push({ name: entry.name, full, mtimeMs: stat.mtimeMs });
  }
  const keep = new Set([currentSha12]);
  const newestOthers = trees
    .filter((tree) => tree.name !== currentSha12)
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.name < b.name ? -1 : 1))
    .slice(0, Math.max(0, KEEP_TREES - 1));
  for (const tree of newestOthers) keep.add(tree.name);
  for (const tree of trees) {
    if (!keep.has(tree.name)) stale.push(tree.full);
  }
  for (const target of stale) {
    try {
      await fsp.rm(target, { recursive: true, force: true });
      removed.push(target);
    } catch (error) {
      // REPORT: the next boot retries; a locked tree must not fail the sweep or boot.
      reportError(error);
    }
  }
  return { removed };
}

// ---- The Codex lane -------------------------------
//
// Codex gets its CTM skills as a PLUGIN installed from a LOCAL marketplace, never as copies under
// `$CODEX_HOME/skills`. Every Codex state change goes through the `codex` CLI -- CTM never
// edits `config.toml` by hand -- and the install is version-gated: the CLI is invoked only when the
// cached plugin version differs from the tree's.
//
// Measured on Codex 0.167 (scratch CODEX_HOME; a single probe):
//   * the marketplace manifest lives at `<marketplaceDir>/.agents/plugins/marketplace.json`;
//   * `source.path` MUST be relative (`./plugins/ctm`) -- an absolute path fails with
//     `Error: plugin \`ctm\` was not found in marketplace`;
//   * `<marketplaceDir>/plugins/ctm` as a SYMLINK to the tree's codex dir works, and `plugin add`
//     copies real files into `$CODEX_HOME/plugins/cache/ctm-local/ctm/<version>/`;
//   * `plugin marketplace list` prints a `MARKETPLACE  ROOT` header then `<name>  <root>` rows;
//   * `plugin list` prints blocks then a `PLUGIN  STATUS  VERSION  SOURCE` table with rows like
//     `ctm@ctm-local  installed, enabled  0.10.0+abcdef123456  <source>` (an uninstalled one reads
//     `not installed` with an empty version), and `No marketplace plugins found.` when there are none.
//     The code NO LONGER calls it: the lane reads `<CODEX_HOME>/plugins/cache/ctm-local/ctm/` instead,
//     because `plugin list` fails for the whole box when any other configured marketplace snapshot is
//     unreadable -- seen on a test box (boot exit 1) while the same command passed by
//     hand (openai/codex PR #21396);
//   * every codex command may print `WARNING: ...` lines on STDERR, so only STDOUT is parsed.

const EXEC_TIMEOUT_MS = 60 * 1000;
const EXEC_MAX_BUFFER = 1024 * 1024;
/** How much of a failing command's stdout and stderr the reported failure details carry,
 *  EACH. A failing `codex plugin list` prints a block per configured marketplace, so the cap is what
 *  keeps one boot's error line readable while still naming the command, the exit code and the cause. */
const FAILURE_OUTPUT_CHARS = 2000;
/** How much of the CLI's own first stderr line the `[managed-skills]` line
 *  carries, so the next round shows WHY a `codex plugin add …` exited non-zero -- not only the code. */
const FAILURE_LOG_CAUSE_CHARS = 200;
/** The Codex-repo marketplace manifest location, relative to the marketplace dir. */
const MARKETPLACE_MANIFEST_REL = Object.freeze(['.agents', 'plugins', 'marketplace.json']);
/** The `source.path` Codex resolves RELATIVE to the marketplace dir (the symlink below). */
const MARKETPLACE_PLUGIN_PATH = `./plugins/${CTM_PLUGIN_NAME}`;
/**
 * The Claude Code user-scope marketplace manifest, relative to its marketplace dir. Claude's
 * `source` is the plain relative string `./plugins/ctm` (measured on 2.1.319), not Codex's object.
 */
const CLAUDE_MARKETPLACE_MANIFEST_REL = Object.freeze(['.claude-plugin', 'marketplace.json']);

function marketplaceDirFor(dataDir) {
  return path.join(dataDir, 'ctm-plugin', 'marketplace');
}

/** The Claude user-scope marketplace lives BESIDE the Codex one, never on top of it. */
function claudeMarketplaceDirFor(dataDir) {
  return path.join(dataDir, 'ctm-plugin', 'claude-marketplace');
}

/** Is `target` a symlink? A path that is not there -- or that cannot be probed -- answers "no", so the
 *  sweep leaves it alone; a legacy link is only ever removed once it is positively identified. */
async function isSymlink(target) {
  try {
    return (await fsp.lstat(target)).isSymbolicLink();
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    // HANDLE: an unreadable entry is left alone; the removal sweep is best-effort by design.
    return false;
  }
}

/**
 * The name of the versioned plugin directory a tree's bytes are copied to. A tree carries its own
 * `sha12`; a bare `{ claudePluginDir }` fixture is named after the tree dir it sits in.
 *
 * @returns {string} e.g. `ctm-000000000000`
 */
function claudePluginDirName(tree) {
  const fromTree = typeof tree.sha12 === 'string' && /^[0-9a-f]+$/i.test(tree.sha12) ? tree.sha12 : null;
  const fromPath = fromTree || path.basename(path.dirname(tree.claudePluginDir));
  return `${CTM_PLUGIN_NAME}-${fromPath}`;
}

/** Recursive copy of a plugin tree into a fresh directory. Symlinks are NOT followed into: a
 *  link that appeared inside the tree is recreated as a link, so a copy can never walk out of the tree
 *  (and can never loop). */
async function copyDirRecursive(from, to, { platform = process.platform, fs = nodeFs, pending } = {}) {
  // Links are created only after every real entry of the tree has been copied: a win32 "file link"
  // is a hard link (or a copy), so its target has to exist already, and a link read before its
  // target would otherwise fail the whole copy. POSIX is unaffected -- its links are plain symlinks
  // created from the verbatim text, in any order.
  const own = pending || [];
  await fsp.mkdir(to, { recursive: true });
  for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) {
      // Recreated through the platform seam. The link's own type decides the helper -- a link to
      // a directory is a junction on win32 (a symlink there needs Developer Mode), a link to a file is
      // a hard link (or, across volumes, a copy). POSIX keeps the verbatim link text: opening the link
      // is never followed, so a copy still cannot walk out of the tree.
      const text = await fsp.readlink(source);
      let isDirectory = false;
      try {
        isDirectory = (await fsp.stat(source)).isDirectory(); // HANDLE: a dangling link is copied as a file link
      } catch { isDirectory = false; }
      // A junction records an ABSOLUTE target, so a relative link text is resolved against the
      // directory the copy places it in (the same object a relative text means after the copy moves).
      const linkTarget = platform === 'win32' && !path.isAbsolute(text) ? path.resolve(path.dirname(target), text) : text;
      own.push({ linkTarget, target, isDirectory });
    } else if (entry.isDirectory()) {
      await copyDirRecursive(source, target, { platform, fs, pending });
    } else {
      await fsp.copyFile(source, target);
    }
  }
  if (!pending) {
    for (const link of own) {
      if (link.isDirectory) links.linkDir(link.linkTarget, link.target, { platform, fs });
      else links.linkFile(link.linkTarget, link.target, { platform, fs });
    }
  }
}

/** Sort helper: newest mtime first, ties broken by name so a fixed fixture is deterministic. */
function byNewestFirst(a, b) {
  return (b.mtimeMs - a.mtimeMs) || (a.name < b.name ? -1 : 1);
}

/**
 * Retention for the copy layout: keep the directory the manifest now names plus the NEWEST other
 * `ctm-*` one, and remove the legacy `plugins/ctm` symlink. A session that loaded the previous version
 * in place may still read it until `/reload-plugins`, so exactly one previous dir stays. Removal
 * failures are REPORTed and never thrown -- the next boot retries the sweep.
 */
async function pruneClaudeMarketplacePluginDirs(pluginsDir, keepName, reportError) {
  const legacy = path.join(pluginsDir, CTM_PLUGIN_NAME);
  const older = [];
  for (const entry of await readDirEntries(pluginsDir, reportError)) {
    if (entry.name.startsWith('.')) continue; // a staging dir belongs to a builder in flight
    if (entry.name === CTM_PLUGIN_NAME) {
      // The pre-2.1.322 layout. Claude Code refuses to RESOLVE it now, so it is never read again --
      // but a `plugin list` still names the install, so the removal is REPORTed, never fatal.
      if (await isSymlink(legacy)) await removeQuietly(legacy, reportError);
      continue;
    }
    if (!entry.isDirectory() || !entry.name.startsWith(`${CTM_PLUGIN_NAME}-`) || entry.name === keepName) continue;
    const stat = await statOrNull(path.join(pluginsDir, entry.name), reportError);
    if (stat) older.push({ name: entry.name, full: path.join(pluginsDir, entry.name), mtimeMs: stat.mtimeMs });
  }
  // Keep the newest previous dir: a session loaded in place may still read it until /reload-plugins.
  for (const candidate of older.sort(byNewestFirst).slice(1)) {
    await removeQuietly(candidate.full, reportError);
  }
}

/** `rm -rf` a path, REPORTing (never throwing) a failure -- the next boot retries. */
async function removeQuietly(target, reportError) {
  try {
    await fsp.rm(target, { recursive: true, force: true });
  } catch (error) {
    reportError(error);
  }
}

/** The file a copy-layout plugin directory carries, naming the tree it is a copy of. Written
 *  INSIDE the copied directory, so it travels with the bytes it describes and needs no second ledger. */
const TREE_MARKER_FILE = '.ctm-tree';

/** Is the copy at `targetDir` already the tree the caller wants? The entry is read with
 *  `lstat`, never a following `stat`: a symlink or a win32 junction a previous release left is a
 *  refusal to traverse (`UNKNOWN`) for `stat`, and a LINK is never the real copy this layout wants, so
 *  both answer "no" and the caller replaces it through the seam. With no `treeMarker` a
 *  REAL directory's PRESENCE is the proof (exactly the "same sha => same name" rule the versioned
 *  Claude dirs rely on). With one, the marker file must record the SAME tree; a missing/unreadable
 *  marker (a pre-marker install) answers "no" so the next call replaces it once. */
async function copyDirIsCurrent(targetDir, treeMarker, { fs = nodeFs } = {}) {
  const entry = await lstatOrNull(targetDir, { fs });
  if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) return false;
  if (typeof treeMarker !== 'string') return true;
  const fsp = fs.promises || nodeFs.promises;
  try {
    return (await fsp.readFile(path.join(targetDir, TREE_MARKER_FILE), 'utf8')).trim() === treeMarker;
  } catch {
    return false; // expected: no marker yet (a legacy copy) or an unreadable one -- replace once
  }
}

/** Rename a freshly-staged copy ONTO `targetDir`, replacing whatever is there. `MoveFileEx`
 *  refuses to rename onto an existing directory entry (EPERM), so an existing REAL directory is first
 *  renamed ASIDE to a dot-prefixed sibling (the marketplace is never walked into) and removed only
 *  after the swap lands. An existing LINK (the win32 junction the earlier code left, or a POSIX
 *  symlink) is dropped through the seam instead -- `rmdir` on win32, `unlink` on POSIX -- so the tree
 *  it points at is never walked into and no rename-onto-a-junction is attempted. A failed swap puts the
 *  previous copy back, so the marketplace is never left without its plugin; the caller REPORTs
 *  and the next boot retries. */
async function swapDirIntoPlace(staging, targetDir, { platform = process.platform, fs = nodeFs, report } = {}) {
  const reportError = typeof report === 'function' ? report : () => undefined;
  const fsp = fs.promises || nodeFs.promises;
  // The entry is read with `lstat`, never a following `stat`: on win32 a junction a previous release
  // left answers here as the LINK it is (`stat` would follow it and throw `UNKNOWN`, the untrusted
  // mount point), so it is dropped through the seam below instead of resolved.
  const targetEntry = await lstatOrNull(targetDir, { fs });
  const targetExists = targetEntry !== null;
  const isLink = targetEntry !== null && targetEntry.isSymbolicLink();
  const aside = path.join(path.dirname(targetDir), `.${path.basename(targetDir)}-old-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  // Every directory move goes through the ONE win32-aware rename seam (nothing raw here): a link is
  // dropped through its own seam (the LINK only, never its target); a real directory is moved aside.
  if (targetExists && !isLink) await renameReplace(targetDir, aside, { platform, fs });
  if (isLink) links.unlinkDir(targetDir, { platform, fs });
  try {
    await renameReplace(staging, targetDir, { platform, fs });
  } catch (error) {
    // HANDLE: put the previous copy back so a failed swap never leaves the marketplace without its
    // plugin; the caller still REPORTs and the next boot retries from a clean staging dir. A dropped
    // link cannot be restored (its target is gone or replaced), so only the aside-rename case restores.
    if (targetExists && !isLink) {
      try { await renameReplace(aside, targetDir, { platform, fs }); } catch { /* expected: best-effort restore; the caller REPORTs the swap failure */ }
    }
    try { await fsp.rm(staging, { recursive: true, force: true }); } catch { /* expected: the staging copy may already be gone */ }
    throw error;
  }
  if (targetExists && !isLink) await removeQuietly(aside, reportError);
}

/** The content sha of a plugin directory, in the SAME `(relPath, bytes)` shape `treeSha12`
 *  uses, for a tree object that carries no `sha12` (a bare `{ codexPluginDir }` fixture). */
async function dirTreeSha12(dir) {
  const entries = [];
  const walk = async (current, prefix) => {
    for (const item of await fsp.readdir(current, { withFileTypes: true })) {
      const relPath = prefix ? `${prefix}/${item.name}` : item.name;
      const full = path.join(current, item.name);
      if (item.isDirectory()) await walk(full, relPath);
      else entries.push({ relPath, bytes: await fsp.readFile(full) });
    }
  };
  await walk(dir, '');
  return treeSha12(entries);
}

/** The marker for a tree -- its own `sha12` when it has one, else the content sha of the plugin
 *  directory (so a caller that only names a directory still gets hash-based idempotence). */
async function treeMarkerFor(tree, pluginDir) {
  if (tree && typeof tree.sha12 === 'string' && /^[0-9a-f]+$/i.test(tree.sha12)) return tree.sha12;
  return dirTreeSha12(pluginDir);
}

/**
 * The shared body of both marketplace writers (the Codex one and the Claude one): write the
 * manifest atomically, then materialise the plugin the manifest's `source` points at.
 *
 * `layout: 'symlink'` (the default, and what the CODEX lane keeps on POSIX): `plugins/ctm` is a
 * symlink to `pluginDir`. A link that ALREADY resolves to `pluginDir` is left exactly as it is --
 * nothing is created, removed or renamed (an idempotent boot). A stale or wrong link is
 * replaced: on win32 the old junction is removed first (a rename onto an existing directory entry is
 * EPERM), and the fresh staging link is renamed in through the win32-aware seam; on POSIX the staging
 * link is renamed straight over the target, so a reader never observes a missing or half-written link
 * and switching trees re-points the marketplace in one step. `layout: 'copy'`: `plugins/<pluginName>/`
 * is a REAL recursive copy of `pluginDir` -- Claude Code 2.1.322 refuses a marketplace source that
 * resolves outside the marketplace dir; Windows refuses to traverse a junction a standard user
 * created, so the win32 CODEX lane is a copy too, not a junction, staged as a dot-prefixed sibling and
 * renamed into place. A `treeMarker` records the tree a copy holds (a `.ctm-tree` file inside it), so
 * the same tree is a no-op and a new tree is replaced; with no `treeMarker` the directory's presence is
 * the proof (what the versioned Claude dirs use). `manifest` is written AFTER the plugin path exists.
 *
 * @param {{marketplaceDir: string, manifestRel: string[], manifest: object, pluginDir: string,
 *          layout?: 'symlink'|'copy', pluginName?: string, treeMarker?: string,
 *          prune?: (pluginsDir: string, keepName: string) => Promise<void>,
 *          report?: (error: Error) => void}} options
 * @returns {Promise<{marketplaceDir: string, pluginRel: string}>}
 */
async function writeMarketplace({
  marketplaceDir, manifestRel, manifest, pluginDir,
  layout = 'symlink', pluginName = CTM_PLUGIN_NAME, treeMarker, prune, report,
  platform = process.platform, fs = nodeFs,
}) {
  const reportError = typeof report === 'function' ? report : () => undefined;
  const manifestDir = path.join(marketplaceDir, ...manifestRel.slice(0, -1));
  const pluginsDir = path.join(marketplaceDir, 'plugins');
  await Promise.all([
    fsp.mkdir(manifestDir, { recursive: true }),
    fsp.mkdir(pluginsDir, { recursive: true }),
  ]);
  const staging = path.join(pluginsDir, `.${pluginName}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);

  if (layout === 'copy') {
    const targetDir = path.join(pluginsDir, pluginName);
    // On win32 the marketplace entry an agent CLI reads is a REAL DIRECTORY copy of the tree,
    // never a junction. A junction a standard user created is an UNTRUSTED MOUNT POINT, and Windows
    // refuses an agent CLI traversal of it ("The path cannot be traversed because it contains an
    // untrusted mount point"), which Codex reports as `plugin source path is not a directory`.
    // POSIX keeps its symlink (the `else` branch below).
    //
    // Idempotence: with no `treeMarker` a REAL directory's presence IS the proof (`copyDirIsCurrent`
    // reads the entry with `lstat`, so a symlink or a stale junction is never mistaken for the copy),
    // which is what keeps the versioned Claude dirs a byte-for-byte no-op. With a `treeMarker` the copy
    // records the tree it holds in a marker file, so the SAME tree is a no-op and a NEW tree (a new
    // sha) is replaced.
    if (!(await copyDirIsCurrent(targetDir, treeMarker, { fs }))) {
      await copyDirRecursive(pluginDir, staging, { platform, fs });
      if (typeof treeMarker === 'string') {
        await fsp.writeFile(path.join(staging, TREE_MARKER_FILE), `${treeMarker}\n`);
      }
      await swapDirIntoPlace(staging, targetDir, { platform, fs, report: reportError });
    }
  } else {
    const link = path.join(pluginsDir, pluginName);
    // The pointer only moves when it has to. A link that already resolves to `pluginDir`
    // -- the ordinary second boot, and the boot right after an install -- is left exactly as it is:
    // nothing is created, removed or renamed. That is what stops the win32 "! Skill setup failed:
    // EPERM: operation not permitted, rename ..." line on every boot.
    if (!(await linkResolvesTo(link, pluginDir, { fs }))) {
      // On win32 `plugins/ctm` is a junction, and `MoveFileEx` refuses to rename anything
      // onto an existing directory entry (EPERM). Take the stale link out first, THROUGH THE SEAM, so
      // only the link goes and never its target's contents. POSIX keeps its atomic replace: the
      // rename syscall swaps an existing symlink in one step, so this removal never runs there and no
      // reader ever observes a missing pointer.
      if (platform === 'win32') await removeDirLinkOnly(link, { platform, fs });
      // The staging link itself goes through the seam -- a junction on win32, a directory
      // symlink on POSIX.
      links.linkDir(pluginDir, staging, { platform, fs });
      try {
        // Through the win32-aware rename (one attempt on POSIX, retry-on-transient-lock on
        // win32), so the rename stays injectable and the retry policy lives in one place.
        await renameReplace(staging, link, { platform, fs });
      } catch (error) {
        // HANDLE: the caller REPORTs; dropping the staging link keeps the previous marketplace intact and
        // makes the next attempt start clean. A directory link is removed through the seam (rmdir on
        // win32, unlink on POSIX), never with a recursive rm that would walk into the target.
        try { links.unlinkDir(staging, { platform, fs }); } catch { /* expected: the staging link was already dropped */ }
        throw error;
      }
    }
  }

  // The manifest names the real directory, so the atomic manifest write is what switches the CLI
  // from the previous version to this one.
  await atomicWriteFile(path.join(marketplaceDir, ...manifestRel), `${JSON.stringify(manifest, null, 2)}\n`);
  // Only the copy layout has version dirs to prune; a symlink layout has exactly one entry.
  if (typeof prune === 'function') await prune(pluginsDir, pluginName);
  return { marketplaceDir, pluginRel: `./plugins/${pluginName}` };
}

/**
 * Point `<dataDir>/ctm-plugin/marketplace/` at `tree.codexPluginDir`: the Codex marketplace manifest
 * (atomic write) plus `plugins/ctm`, materialised for the platform.
 *
 * POSIX: `plugins/ctm` is a symlink to the tree (unchanged). win32: `plugins/ctm` is a REAL DIRECTORY
 * copy of the tree. Codex reads a marketplace source through the OS, and Windows refuses to
 * traverse a junction a standard user created -- it is an "untrusted mount point"
 * (ERROR_UNTRUSTED_MOUNT_POINT), which Codex reports as `plugin source path is not a directory`. A
 * real directory is traversable by any process. The copy carries a `.ctm-tree` marker naming the tree
 * it holds, so the same tree is a no-op and a NEW tree (a new sha) is replaced.
 *
 * @param {{dataDir?: string, tree?: {sha12?: string, codexPluginDir?: string},
 *          platform?: string, fs?: object}} [options]
 * @returns {Promise<{marketplaceDir: string}>}
 */
async function writeCodexMarketplace({ dataDir, tree, platform = process.platform, fs = nodeFs } = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new Error('ctm-plugin: dataDir is required');
  if (!tree || typeof tree.codexPluginDir !== 'string' || tree.codexPluginDir === '') {
    throw new Error('ctm-plugin: tree.codexPluginDir is required');
  }
  const win32 = platform === 'win32';
  return writeMarketplace({
    marketplaceDir: marketplaceDirFor(dataDir),
    manifestRel: MARKETPLACE_MANIFEST_REL,
    manifest: {
      name: CTM_MARKETPLACE_NAME,
      interface: { displayName: 'CTM' },
      plugins: [{
        name: CTM_PLUGIN_NAME,
        source: { source: 'local', path: MARKETPLACE_PLUGIN_PATH },
        policy: { installation: 'AVAILABLE' },
        category: 'Coding',
      }],
    },
    pluginDir: tree.codexPluginDir,
    layout: win32 ? 'copy' : 'symlink',
    treeMarker: win32 ? await treeMarkerFor(tree, tree.codexPluginDir) : undefined,
    platform,
    fs,
  });
}

/**
 * Point `<dataDir>/ctm-plugin/claude-marketplace/` at `tree.claudePluginDir` — the manifest layout
 * Claude Code reads from a LOCAL directory marketplace: `<dir>/.claude-plugin/marketplace.json` with
 * `{name, owner, plugins:[{name, source, description}]}` and `source` a RELATIVE path resolved
 * against the marketplace dir.
 *
 * The source is a REAL directory `<dir>/plugins/ctm-<sha12>/` (a recursive copy of the tree), not a
 * symlink: measured on Claude Code 2.1.322, a marketplace `source` that resolves outside
 * the marketplace dir is refused (`Plugin source path refused: ./plugins/ctm does not stay inside its
 * marketplace directory.`), which is exactly what a lost `extraKnownMarketplaces` key exposed on
 * a user's box. The version in the dir name lets the manifest switch atomically, and
 * the retention sweep keeps the newest previous version dir for sessions loaded in place.
 *
 * This is what a `claude` run CTM did NOT launch can be pointed at (`claude plugin marketplace add
 * <marketplaceDir>` + `claude plugin install ctm@ctm-local` at user scope), so retiring the legacy
 * `~/.claude/skills` copies does not cost a plain-terminal session its `/ctm:delegate`.
 *
 * Idempotent: the same tree reuses its existing dir (no bytes rewritten), a new tree lands in a new
 * dir, and no staging dir is ever left behind. Removal failures in the retention sweep are REPORTed
 * through the optional `report(error)`, never thrown.
 *
 * @param {{dataDir?: string, tree?: {sha12?: string, claudePluginDir?: string},
 *          report?: (error: Error) => void}} [options]
 * @returns {Promise<{marketplaceDir: string, pluginRel: string}>} `pluginRel` is the manifest
 *   `source`, `./plugins/ctm-<sha12>`.
 */
async function writeClaudeMarketplace({ dataDir, tree, report, platform = process.platform, fs = nodeFs } = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new Error('ctm-plugin: dataDir is required');
  if (!tree || typeof tree.claudePluginDir !== 'string' || tree.claudePluginDir === '') {
    throw new Error('ctm-plugin: tree.claudePluginDir is required');
  }
  const reportError = typeof report === 'function' ? report : () => undefined;
  const pluginName = claudePluginDirName(tree);
  return writeMarketplace({
    marketplaceDir: claudeMarketplaceDirFor(dataDir),
    manifestRel: CLAUDE_MARKETPLACE_MANIFEST_REL,
    manifest: {
      name: CTM_MARKETPLACE_NAME,
      owner: { name: 'CTM' },
      plugins: [{
        name: CTM_PLUGIN_NAME,
        source: `./plugins/${pluginName}`,
        description: 'CTM / Memda skills',
      }],
    },
    pluginDir: tree.claudePluginDir,
    layout: 'copy',
    pluginName,
    prune: (pluginsDir, keepName) => pruneClaudeMarketplacePluginDirs(pluginsDir, keepName, reportError),
    platform,
    fs,
  });
}

/**
 * The real CLI runner, shared by both lanes: bounded (60 s, 1 MiB), stdin ignored, the caller's env
 * unless it passes its own. Never rejects for a missing binary -- ENOENT (or a resolution refusal)
 * resolves as `{ code: null, missing: true }` so the caller can answer `codex_missing`/`claude_missing`
 * instead of a failure.
 *
 * DI: `platform`, `execFile` and `cliCacheFile` are test seams (production callers set none); every
 * other key is an execFile option, exactly as before.
 *
 * @param {string} bin 'codex' or 'claude'
 * @returns {Promise<{code: number|null, stdout: string, stderr: string, missing: boolean}>}
 */
function defaultRunCli(bin, args, options = {}) {
  const {
    platform = process.platform,
    execFile: execFileImpl = execFile,
    cliCacheFile,
    ...execOverrides
  } = options;
  const execOptions = {
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
    env: process.env,
    ...execOverrides,
  };
  // Every agent-CLI launch goes through the CLI cache's resolver (one install per CLI; a launchd PATH
  // may not carry the CLI) -- tests/agent-cli-single-resolver.test.js. An unknown name comes back as is.
  const command = require('./agent-cli-cache').resolveCliCommand(bin, { env: execOptions.env, cacheFile: cliCacheFile, platform }) || bin;
  return new Promise((resolve) => {
    let launch;
    try {
      // win32: a resolved `.cmd` shim cannot be CreateProcess'ed directly, so it goes through
      // the platform seam's `%ComSpec% /d /s /c …` wrapper (the extension-less POSIX shim npm also
      // drops beside it is refused by the seam rather than spawned). POSIX keeps today's direct exec.
      launch = platform === 'win32'
        ? resolveCommand(command, args, { platform, env: execOptions.env })
        : { file: command, args, verbatim: false };
    } catch {
      // HANDLE: an unresolvable CLI is the same "missing" ENOENT below reports -- the caller answers
      // `<bin>_missing` instead of a failed lane.
      resolve({ code: null, stdout: '', stderr: `${bin} not found`, missing: true });
      return;
    }
    const child = execFileImpl(
      launch.file,
      launch.args,
      launch.verbatim ? { ...execOptions, windowsVerbatimArguments: true } : execOptions,
      (error, stdout, stderr) => {
        if (error && error.code === 'ENOENT') {
          resolve({ code: null, stdout: '', stderr: error.message, missing: true });
          return;
        }
        resolve({
          code: error && typeof error.code === 'number' ? error.code : (error ? 1 : 0),
          stdout: stdout || '',
          stderr: stderr || '',
          missing: false,
        });
      },
    );
    child.stdin.end();
  });
}

/** The real `codex` runner: `defaultRunCli` bound to the Codex binary. */
function defaultRunCodex(args, options = {}) {
  return defaultRunCli('codex', args, options);
}

/** The real `claude` runner: `defaultRunCli` bound to the Claude Code binary. */
function defaultRunClaude(args, options = {}) {
  return defaultRunCli('claude', args, options);
}

/** One CLI invocation, normalised. A throwing runner is classified, never propagated: both lanes are
 *  best-effort maintenance and must not reject into the boot latch. */
async function runCliOnce(runCli, bin, args, options) {
  try {
    const result = await runCli(args, options);
    return {
      args,
      code: result ? result.code : 1,
      stdout: (result && result.stdout) || '',
      stderr: (result && result.stderr) || '',
      missing: Boolean(result && (result.missing || result.code === 'ENOENT')),
    };
  } catch (error) {
    // REPORT: the caller turns this into `<bin>_failed` (or `<bin>_missing`) and reports it.
    return {
      args,
      code: error && error.code === 'ENOENT' ? null : 1,
      stdout: '',
      stderr: (error && error.message) || String(error),
      missing: Boolean(error && error.code === 'ENOENT'),
    };
  }
}

/** `plugin marketplace list` rows: `<name>  <root>` (whitespace-separated), header dropped. */
function parseMarketplaceRows(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^MARKETPLACE\s+ROOT$/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}/);
    if (cols.length < 2) continue; // a block header or the "nothing here" sentence
    rows.push({ name: cols[0], root: cols[1] });
  }
  return rows;
}

/**
 * The details object a lane failure reports BESIDE its Error. The caller's report sink is
 * `(error, details) => report(scope, error, details)` (managed-skills-boot.js), so the failing command,
 * its exit code and the head of each stream reach the log instead of the Error landing in the scope
 * slot truncated to 160 chars.
 *
 * @returns {{agent: string, args: string[], code: number|null, stdout: string, stderr: string}}
 */
function failureDetails(agent, args, result) {
  const truncate = (text) => String(text || '').slice(0, FAILURE_OUTPUT_CHARS);
  return {
    agent,
    args: [...args],
    code: result && result.code !== undefined ? result.code : null,
    stdout: truncate(result && result.stdout),
    stderr: truncate(result && result.stderr),
  };
}

/** The one stderr line worth showing as a failure's CAUSE. A Node CLI that crashes
 *  prints its stack location first (`file:///…/codex.js:108`) and the real message after it, so taking
 *  the first non-empty line names the wrong thing. The first line that looks like an error message
 *  (`Error:`, `TypeError:`, a bare `error:`) wins; with none, the first non-empty line rides instead,
 *  and an empty stderr yields ''. Capped at FAILURE_LOG_CAUSE_CHARS so a chatty CLI cannot flood the
 *  log. Shared with the installer (`packages/installer/lib/ctm-plugin-install.js`), which prints the same
 *  cause beside its `skipped: <reason>` row. */
function failureCauseLine(failure) {
  const lines = String((failure && failure.stderr) || '')
    .split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const errorLine = lines.find((line) => /^\s*(\w+)?Error\b[:\s]/.test(line) || /\berror:/i.test(line));
  return (errorLine || lines[0] || '').slice(0, FAILURE_LOG_CAUSE_CHARS);
}

/** The one `[managed-skills]` line a failed lane logs -- the harness, the reason, the failing
 *  subcommand and its exit code. The brief form is exactly
 *  `[managed-skills] codex ctm plugin skipped - (codex_failed: plugin list exit 1)`.
 *
 *  It now appends the CLI's own stderr head after the exit code, because the earlier report
 *  could not tell a quoting fault from Codex refusing the add outright (no login, an unreachable
 *  marketplace) -- the exit code alone names neither: that head is `failureCauseLine`, so a Node
 *  CLI that crashes on WSL names its `Error:` line instead of the stack location above it; the full
 *  streams still ride on the reported details. */
function failureLogLine(agent, action, reason, failure) {
  const stderrHead = failureCauseLine(failure);
  const cause = stderrHead ? `: ${stderrHead}` : '';
  return `[managed-skills] ${agent} ctm plugin ${action} - (${reason}: ${failure.args.slice(0, 2).join(' ')} exit ${failure.code}${cause})`;
}

/** Is `target` a directory? A path that is not there (ENOENT/ENOTDIR) answers "no" -- the
 *  ordinary "not installed yet" answer. Any OTHER stat failure is REPORTed and still answers "no":
 *  `plugin add` is the fallback that either repairs the path or fails with the CLI's own message, so a
 *  stat fault must never turn into a thrown lane. `statFn` is `fs/promises.stat` unless a test injects
 *  its own (the cache layout is vendor-internal, so it is pinned through one seam). */
async function isDirectory(statFn, target, reportError) {
  try {
    return (await statFn(target)).isDirectory();
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    // REPORT: an unreadable cache path is worth the log line; the `plugin add` fallback is what runs.
    reportError(error);
    return false;
  }
}

/** Did the cache hold a version OTHER than the one just written? `plugin add` writes one version
 *  directory per released version, so another one means this run updated an existing install. A cache
 *  root that is not there (the first ever install) -- or that cannot be read, which is REPORTed -- means
 *  this was a fresh install. */
async function hasOtherVersionDir(readdirFn, cacheRoot, currentVersion, reportError) {
  try {
    const entries = await readdirFn(cacheRoot, { withFileTypes: true });
    return entries.some((entry) => entry.isDirectory() && entry.name !== currentVersion);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    // REPORT: the install itself succeeded; only the installed/updated label is less specific.
    reportError(error);
    return false;
  }
}

/** Same directory, tolerating a symlinked /tmp or a non-canonical spelling from the CLI. */
async function sameDirectory(a, b) {
  if (!a || !b) return false;
  const canonical = async (target) => {
    try {
      return await fsp.realpath(target);
    } catch {
      /* expected: an unregistered marketplace dir may not exist yet; compare the resolved spelling */
      return path.resolve(target);
    }
  };
  const [left, right] = await Promise.all([canonical(a), canonical(b)]);
  return left === right;
}

/**
 * Make Codex load CTM's skills as the plugin `ctm` from the
 * local marketplace `ctm-local`, re-installing only when the bundled version changed. Never throws;
 * every outcome is mirrored in the returned object (and, for the log, in one line).
 *
 * Order (each gate short-circuits): flag off -> not primary (`writeAllowed`) -> `marketplace list`,
 * adding (or re-pointing) `ctm-local` -> is `<codexHome>/plugins/cache/ctm-local/ctm/<tree.version>/skills`
 * a directory? -> `noop`. Otherwise `plugin add ctm@ctm-local`, and the outcome is `installed` when the
 * plugin cache held no other version directory, `updated` when it did.
 *
 * This removes `codex plugin list` from this decision: it fails as a whole when ANY configured
 * marketplace snapshot is unreadable (openai/codex PR #21396), which is how this lane reported
 * `codex_failed` at boot while the same command passed by hand. `plugin add` writes the
 * cache directory this lane stats, so the directory IS the installed-ness fact.
 *
 * There is no Memda-MCP precondition. The lane runs whenever the flag is on, the box is
 * primary and `codex` exists -- every CTM user gets the plugin.
 *
 * @param {{tree?: object, marketplaceDir?: string, isPrimary?: boolean, codexHome?: string,
 *          runCodex?: Function, log?: Function, report?: Function,
 *          statFn?: Function, readdirFn?: Function}} [options]
 *   `codexHome` is resolved through lib/codex-paths.js when omitted; when the CALLER passes it, every
 *   codex invocation gets `CODEX_HOME=<codexHome>` in its own env (a scratch home in tests).
 *   `statFn`/`readdirFn` default to `fs/promises` and are the injection points for tests.
 * @returns {Promise<{action: 'noop'|'installed'|'updated'|'skipped',
 *                    reason: null|'flag_off'|'not_primary'|'codex_missing'|'codex_failed',
 *                    installedVersion: string|null, failure?: object}>}
 */
async function syncCodexCtmPlugin({
  tree, marketplaceDir, isPrimary = false, codexHome, runCodex, log, report,
  statFn = fsp.stat, readdirFn = fsp.readdir,
} = {}) {
  const logLine = typeof log === 'function' ? log : () => undefined;
  const reportError = typeof report === 'function' ? report : () => undefined;
  const finish = (action, reason, installedVersion, failure) => {
    const outcome = { action, reason: reason || null, installedVersion: installedVersion || null };
    if (failure) outcome.failure = failure;
    _lastCodexSync = outcome;
    logLine(failure
      ? failureLogLine('codex', action, outcome.reason, failure)
      : `[managed-skills] codex ctm plugin ${action} ${outcome.installedVersion || '-'} (${outcome.reason === null ? 'ok' : outcome.reason})`);
    return outcome;
  };
  const failed = (args, result) => {
    if (result.missing) return finish('skipped', 'codex_missing', null); // no codex on this box: normal, not a fault
    const failure = failureDetails('codex', args, result);
    // REPORT: the Error names the command and exit code, the details carry its output.
    reportError(new Error(`codex ${args.join(' ')} exited ${result.code === null ? 'null' : result.code}`), failure);
    return finish('skipped', 'codex_failed', null, failure);
  };

  if (!ctmPluginEnabled()) return finish('skipped', 'flag_off', null);
  const explicitHome = codexHome !== undefined;
  const home = explicitHome ? codexHome : require('./codex-paths').codexHome();
  if (!(await installer.writeAllowed(home, { isPrimary }))) return finish('skipped', 'not_primary', null);

  const exec = typeof runCodex === 'function' ? runCodex : defaultRunCodex;
  const execOptions = explicitHome ? { env: { ...process.env, CODEX_HOME: home } } : undefined;
  const run = (args) => runCliOnce(exec, 'codex', args, execOptions);

  const listed = await run(['plugin', 'marketplace', 'list']);
  if (listed.missing || listed.code !== 0) return failed(listed.args, listed);
  const known = parseMarketplaceRows(listed.stdout).find((row) => row.name === CTM_MARKETPLACE_NAME);
  if (!known || !(await sameDirectory(known.root, marketplaceDir))) {
    if (known) {
      const removed = await run(['plugin', 'marketplace', 'remove', CTM_MARKETPLACE_NAME]);
      if (removed.missing || removed.code !== 0) return failed(removed.args, removed);
    }
    const added = await run(['plugin', 'marketplace', 'add', marketplaceDir]);
    if (added.missing || added.code !== 0) return failed(added.args, added);
  }

  // The plugin's OWN cache directory is the installed-ness fact.
  const cacheRoot = path.join(home, 'plugins', 'cache', CTM_MARKETPLACE_NAME, CTM_PLUGIN_NAME);
  if (await isDirectory(statFn, path.join(cacheRoot, tree.version, 'skills'), reportError)) {
    return finish('noop', null, tree.version);
  }

  const add = await run(['plugin', 'add', `${CTM_PLUGIN_NAME}@${CTM_MARKETPLACE_NAME}`]);
  if (add.missing || add.code !== 0) return failed(add.args, add);
  return finish(await hasOtherVersionDir(readdirFn, cacheRoot, tree.version, reportError) ? 'updated' : 'installed', null, tree.version);
}

// ---- The Claude Code USER-scope lane --------------------------------
//
// A CTM-launched `claude` gets `--plugin-dir <tree>/claude`. A `claude` run from a plain
// terminal does not, so once this retires the legacy `~/.claude/skills` copies that session would lose
// `/ctm:delegate`. This lane installs the SAME plugin at USER scope from the local directory marketplace
// (writeClaudeMarketplace), which is the same consent class as the Codex lane: every state
// change goes through the `claude` CLI, never through `settings.json` by hand.
//
// Measured on Claude Code 2.1.319 (scratch CLAUDE_CONFIG_DIR; a single probe):
//   * `claude plugin marketplace add <dir>` exits 0 both the first time and when already added;
//   * `claude plugin marketplace list --json` prints `[{"name":"ctm-local","source":"directory",
//     "path":"<dir>","installLocation":"<dir>"}]` (`[]` when nothing is registered);
//   * `claude plugin install ctm@ctm-local` enables `enabledPlugins["ctm@ctm-local"]` at USER scope;
//   * `claude plugin list --json` prints `[{"id":"ctm@ctm-local","version":…,"scope":"user",
//     "enabled":true,"folderVersion":…}]` (`[]` when nothing is installed), and after re-pointing the
//     symlink at a new tree `version` is stale while `folderVersion` is new — `claude plugin update
//     ctm@ctm-local` exits 0 and moves both;
//   * with BOTH a user-installed `ctm` and a `--plugin-dir` `ctm` loaded, the `--plugin-dir` copy wins
//     (measured), so a CTM-launched session keeps the server-matched tree;
//   * both list commands print JSON on STDOUT only, so nothing else is parsed.
//
// Re-measured on Claude Code 2.1.322 (scratch CLAUDE_CONFIG_DIR;
// Probe matrix — three facts the 2.1.319 lane did not know:
//   * with `extraKnownMarketplaces` gone from `~/.claude/settings.json` (the lost-key fault), a
//     marketplace `source` that resolves through a SYMLINK outside the marketplace dir is refused:
//     `Plugin source path refused: ./plugins/ctm does not stay inside its marketplace directory.`
//     (exit 1). The same state with a REAL directory copy updates fine, landing a versioned
//     `plugins/ctm-<sha12>` directory instead of a symlink;
//   * The key-loss case: `plugin marketplace list` KEEPS naming `ctm-local` after the key is lost, so the lane's
//     "already known" check proves nothing — `marketplace add` is idempotent AND restores the key
//     (`already on disk — declared in user settings`) — so always re-declare;
//   * with `enabledPlugins` gone the row reads `enabled: false`, and `plugin enable` writes it
//     back; an explicit `plugin disable` writes `false` — a lost key is ABSENT, not `false`, so the
//     lane may enable one and must respect the other: the CLI is the only writer; CTM reads
//     `settings.json` and never writes it.

/** The JSON a `claude … --json` subcommand printed: an array, or `[]` for empty stdout. */
function parseJsonArray(stdout, what) {
  const raw = String(stdout || '').trim();
  if (raw === '') return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`ctm-plugin: \`claude ${what}\` did not print a JSON array`);
  return parsed;
}

/**
 * Is `pluginId` explicitly disabled by the user's own `settings.json`? Read-ONLY — CTM never
 * writes this file (`plugin enable`/`plugin disable` are the CLI's job). `undefined` means "no
 * opinion recorded" (file absent, unparsable, or the key absent) and the lane may enable; `true`/`false`
 * are the user's explicit values (`plugin disable` writes `false`).
 *
 * Never throws: a settings file that cannot be read is REPORTed through `report(error)` and answers
 * `undefined`, because a read fault must not turn into a thrown lane.
 *
 * @param {string} configDir the Claude config dir (`$CLAUDE_CONFIG_DIR`)
 * @param {string} pluginId e.g. `ctm@ctm-local`
 * @param {{report?: (error: Error) => void}} [options]
 * @returns {Promise<true|false|undefined>}
 */
async function readClaudeEnabledPluginFlag(configDir, pluginId, { report } = {}) {
  if (typeof configDir !== 'string' || configDir === '') return undefined;
  const reportError = typeof report === 'function' ? report : () => undefined;
  let raw;
  try {
    raw = await fsp.readFile(path.join(configDir, 'settings.json'), 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    // REPORT: an unreadable settings.json counts as "key absent"; enabling is the safe direction.
    reportError(error);
    return undefined;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // REPORT: a settings.json CTM cannot parse is not evidence the user disabled the plugin.
    reportError(error);
    return undefined;
  }
  const value = parsed && typeof parsed === 'object' && parsed.enabledPlugins
    ? parsed.enabledPlugins[pluginId]
    : undefined;
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Make `claude` (that CTM did not launch) load CTM's skills as the USER-scope plugin `ctm` from
 * the local marketplace `ctm-local`, installing/updating it only when the tree's version moved. Never
 * throws; every outcome is mirrored in the returned object (and, for the log, in one line).
 *
 * Order (each gate short-circuits): flag off -> not primary (`writeAllowed` on the Claude config dir)
 * -> `plugin marketplace list --json` -> [remove when the listed path differs] -> `plugin marketplace
 * add` (always: the listing can name `ctm-local` while `settings.json` has lost the declaration)
 * -> `plugin list --json` -> [when `enabled: false` and no explicit `false` in
 * `settings.json` -> `plugin enable`] -> `plugin install`/`plugin update` when the installed version
 * differs from `tree.version`.
 *
 * There is no Memda-MCP precondition; the lane runs whenever the flag is on, the box is
 * primary and `claude` exists.
 *
 * @param {{tree?: object, marketplaceDir?: string, isPrimary?: boolean, configDir?: string,
 *          runCli?: Function, log?: Function, report?: Function}} [options]
 *   `configDir` is `$CLAUDE_CONFIG_DIR` when omitted; when the CALLER passes it, every `claude`
 *   invocation gets `CLAUDE_CONFIG_DIR=<configDir>` in its own env (a scratch config dir in tests).
 * @returns {Promise<{action: 'noop'|'installed'|'updated'|'enabled'|'skipped',
 *                    reason: null|'flag_off'|'not_primary'|'claude_missing'|'claude_failed'|'user_disabled',
 *                    installedVersion: string|null, enabled?: true, failure?: object}>} `action:
 *   'enabled'` means the plugin was disabled and is now enabled at the current version; `enabled:
 *   true` rides on an `updated`/`installed` outcome that also had to enable first.
 */
async function syncClaudeUserCtmPlugin({
  tree, marketplaceDir, isPrimary = false, configDir, runCli, log, report,
} = {}) {
  const logLine = typeof log === 'function' ? log : () => undefined;
  const reportError = typeof report === 'function' ? report : () => undefined;
  const finish = (action, reason, installedVersion, failure, enabled) => {
    const outcome = { action, reason: reason || null, installedVersion: installedVersion || null };
    if (enabled) outcome.enabled = true; // Only ever set when `plugin enable` ran
    if (failure) outcome.failure = failure;
    _lastClaudeUserSync = outcome;
    logLine(failure
      ? failureLogLine('claude', action, outcome.reason, failure)
      : `[managed-skills] claude ctm plugin ${action} ${outcome.installedVersion || '-'} (${outcome.reason === null ? 'ok' : outcome.reason})`);
    return outcome;
  };
  const failed = (args, result) => {
    if (result.missing) return finish('skipped', 'claude_missing', null); // no claude on this box: normal, not a fault
    const failure = failureDetails('claude', args, result);
    // REPORT: the Error names the command and exit code, the details carry its output.
    reportError(new Error(`claude ${args.join(' ')} exited ${result.code === null ? 'null' : result.code}`), failure);
    return finish('skipped', 'claude_failed', null, failure);
  };

  if (!ctmPluginEnabled()) return finish('skipped', 'flag_off', null);
  const explicitConfigDir = configDir !== undefined && configDir !== null;
  // The same "real home" rule the installer applies: a non-primary instance may only write a config
  // dir outside the real one (skillsRootFor('claude') is `<configDir>/skills`).
  const home = explicitConfigDir ? configDir : path.dirname(installer.skillsRootFor('claude'));
  if (!(await installer.writeAllowed(home, { isPrimary }))) return finish('skipped', 'not_primary', null);

  const exec = typeof runCli === 'function' ? runCli : defaultRunClaude;
  const execOptions = explicitConfigDir ? { env: { ...process.env, CLAUDE_CONFIG_DIR: home } } : undefined;
  const run = (args) => runCliOnce(exec, 'claude', args, execOptions);
  const pluginId = `${CTM_PLUGIN_NAME}@${CTM_MARKETPLACE_NAME}`;
  /** Report a malformed `--json` answer the same way a non-zero exit is reported: error +
   *  details pair, so the sink gets the command that printed it and what it printed. */
  const unparsable = (error, result) => {
    const failure = failureDetails('claude', result.args, result);
    reportError(error instanceof Error ? error : new Error(String(error)), failure);
    return finish('skipped', 'claude_failed', null, failure);
  };

  const listed = await run(['plugin', 'marketplace', 'list', '--json']);
  if (listed.missing || listed.code !== 0) return failed(listed.args, listed);
  let marketplaces;
  try {
    marketplaces = parseJsonArray(listed.stdout, 'plugin marketplace list --json');
  } catch (error) {
    // REPORT: a `--json` command that prints something else means the CLI contract moved; the lane
    // must not guess at its output.
    return unparsable(error, listed);
  }
  const known = marketplaces.find((row) => row && row.name === CTM_MARKETPLACE_NAME);
  // A listed marketplace only means the CLI's own registry knows it -- after `settings.json` lost
  // `extraKnownMarketplaces` the row is STILL printed while `plugin update` refuses the source.
  // `marketplace add` is idempotent and re-declares the local dir in the settings key, so it
  // runs every time; only a row pointing at a DIFFERENT dir needs the remove first.
  if (known && !(await sameDirectory(known.path, marketplaceDir))) {
    const removed = await run(['plugin', 'marketplace', 'remove', CTM_MARKETPLACE_NAME]);
    if (removed.missing || removed.code !== 0) return failed(removed.args, removed);
  }
  const added = await run(['plugin', 'marketplace', 'add', marketplaceDir]);
  if (added.missing || added.code !== 0) return failed(added.args, added);

  const pluginList = await run(['plugin', 'list', '--json']);
  if (pluginList.missing || pluginList.code !== 0) return failed(pluginList.args, pluginList);
  let plugins;
  try {
    plugins = parseJsonArray(pluginList.stdout, 'plugin list --json');
  } catch (error) {
    // REPORT: same contract-moved signal as above.
    return unparsable(error, pluginList);
  }
  const row = plugins.find((entry) => entry && entry.id === pluginId);

  // A row that exists but is disabled was never a healthy install. An explicit `false` in the
  // user's settings.json is their own `plugin disable` and wins; anything else (key absent after
  // the settings rewrite, unreadable file) is the fault this lane heals, so `plugin enable` runs.
  let enableRan = false;
  if (row && row.enabled === false) {
    if ((await readClaudeEnabledPluginFlag(home, pluginId, { report: reportError })) === false) {
      return finish('skipped', 'user_disabled', row.version);
    }
    const enabledResult = await run(['plugin', 'enable', pluginId]);
    if (enabledResult.missing || enabledResult.code !== 0) return failed(enabledResult.args, enabledResult);
    enableRan = true;
  }

  if (row && row.version === tree.version) {
    return enableRan
      ? finish('enabled', null, tree.version, undefined, true) // Enabled, already current
      : finish('noop', null, tree.version);
  }

  const verb = row ? 'update' : 'install';
  const synced = await run(['plugin', verb, pluginId]);
  if (synced.missing || synced.code !== 0) return failed(synced.args, synced);
  return finish(row ? 'updated' : 'installed', null, tree.version, undefined, enableRan);
}

/**
 * The status API reads this: the plugin lane's current state — the flag, the tree this process
 * materialised (null before the first successful build), the last Codex sync outcome (null before the
 * first attempt), the last Claude user-scope sync outcome (null before the first attempt), and
 * the legacy-copy retirement rows of this process (`{claude: [], codex: []}` before the boot step
 * runs).
 */
function getCtmPluginStatus() {
  return {
    enabled: ctmPluginEnabled(),
    tree: _lastTree,
    codex: _lastCodexSync,
    claudeUser: _lastClaudeUserSync,
    retired: _retiredCopies,
  };
}

/** The boot step publishes its legacy-copy retirement rows here (per agent), so the status API
 *  can show what was moved out of a harness skill root. Not an install state: plain in-memory rows. */
function setRetiredSkillCopies(rows) {
  _retiredCopies = {
    claude: Array.isArray(rows && rows.claude) ? rows.claude : [],
    codex: Array.isArray(rows && rows.codex) ? rows.codex : [],
  };
}

/** Test-only: drop the process-level tree cache and the default-build memo. */
function _resetForTests() {
  _lastTree = null;
  _defaultTree = null;
  _lastCodexSync = null;
  _lastClaudeUserSync = null;
  _retiredCopies = { claude: [], codex: [] };
}

module.exports = {
  CTM_PLUGIN_NAME,
  CTM_MARKETPLACE_NAME,
  KEEP_TREES,
  ctmPluginEnabled,
  ensureCtmPluginTree,
  ensureDefaultCtmPluginTree,
  getCtmPluginTree,
  getCtmPluginStatus,
  setRetiredSkillCopies,
  gcCtmPluginTrees,
  writeCodexMarketplace,
  writeClaudeMarketplace,
  syncCodexCtmPlugin,
  syncClaudeUserCtmPlugin,
  readClaudeEnabledPluginFlag,
  // Exported so the win32 ComSpec-wrapper behavior is pinned directly by tests/ctm-plugin.test.js.
  defaultRunCli,
  // The installer (packages/installer/lib/ctm-plugin-install.js) prints this beside its `skipped:` row.
  failureCauseLine,
  _resetForTests,
};

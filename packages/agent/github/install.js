'use strict';

// Write the two app-owned executables a connected machine needs.
//
//   <root>/bin/gh                  -> exec <pinned node> <gh-launcher.js> "$@"
//   <root>/bin/ctm-gh-credential   -> exec <pinned node> <credential-helper.js> "$@"
//
// The `<root>` policy is packages/shared/github-paths.js (MEMDA_INSTALL_ROOT, else <home>/.memda). Both
// wrappers pin the ABSOLUTE node binary and the ABSOLUTE module path, POSIX-quoted, and forward
// `"$@"` unchanged -- no token, no config root, no profile and no login ever appears in the
// generated text, and nothing is interpolated from a caller-supplied string without quoting.
//
// Writing is deliberately conservative: an existing symlink, a non-regular file, an unsafe
// directory component or a file whose first two lines are NOT this app's fixed header is refused
// rather than overwritten (a native `gh` in that directory must never be clobbered). Identical
// content with the canonical mode is a no-op, so a repeated install is idempotent, and every write
// goes through an EXCLUSIVELY created private temp file in the SAME directory followed by a rename:
// a name that already exists is somebody else's file and is never overwritten, never unlinked.
//
// Before a single byte is written the two referenced module files are confirmed readable and the
// pinned node binary is confirmed executable, so this module never reports an install whose wrapper
// would exec a missing module.
//
// Nothing here is wired to a running server yet: the launcher install runs after native
// qualification is saved. This is plain runtime code -- it imports no private credential helper.

const crypto = require('node:crypto');
const fsConstants = require('node:fs').constants;
const fsp = require('node:fs/promises');
const path = require('node:path');
const { resolveGithubPaths } = require('@memda/shared/github-paths');
const { githubError } = require('@memda/shared/github-account-selection');
const { posixSingleQuote } = require('@memda/shared/github-session-env');

// The fixed marker an owned wrapper carries as its SECOND line. A file that merely mentions the
// marker somewhere is NOT an owned wrapper and is never rewritten.
const OWNED_MARKER = '# memda-managed-github-wrapper v1';
const MODULE_DIR = __dirname;
// The package/repo root this module ships in; sourceRoot defaults to it.
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..');
const WRAPPER_MODE = 0o755;
const TEMP_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const GH_BASENAME = 'gh';
const CREDENTIAL_BASENAME = 'ctm-gh-credential';

/** The fixed two lines every owned wrapper starts with; foreign content never starts with them. */
function wrapperHeader() {
  return `#!/bin/sh\n${OWNED_MARKER}\n`;
}

/** The exact wrapper text for one module: a pinned absolute node, an absolute module, `"$@"`. */
function wrapperScript(nodePath, modulePath) {
  return `${wrapperHeader()}exec ${posixSingleQuote(nodePath)} ${posixSingleQuote(modulePath)} "$@"\n`;
}

/** Where this module's siblings live for a given source root (the default is this package). */
function resolveModuleDir(sourceRoot) {
  const root = typeof sourceRoot === 'string' && sourceRoot !== '' ? path.resolve(sourceRoot) : PACKAGE_ROOT;
  return path.join(root, path.relative(PACKAGE_ROOT, MODULE_DIR));
}

async function lstatOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw githubError('github_config_conflict');
  }
}

/**
 * Create `<root>` and every component down to `<binDir>` as a private directory. No component may
 * be a symlink or a non-directory: a symlinked ancestor would put the wrappers outside the root this
 * app owns.
 */
async function ensureOwnedDirectory(root, binDir) {
  if (typeof root !== 'string' || root === '' || typeof binDir !== 'string' || binDir === '') {
    throw githubError('invalid_argument');
  }
  const resolvedRoot = path.resolve(root);
  const resolvedBin = path.resolve(binDir);
  if (resolvedBin !== resolvedRoot && !resolvedBin.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw githubError('github_config_conflict');
  }
  const relative = path.relative(resolvedRoot, resolvedBin);
  const chain = [resolvedRoot];
  let current = resolvedRoot;
  for (const component of relative === '' ? [] : relative.split(path.sep)) {
    if (component === '') continue;
    current = path.join(current, component);
    chain.push(current);
  }
  for (const component of chain) {
    const stat = await lstatOrNull(component);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw githubError('github_config_conflict');
      continue;
    }
    try {
      // The chain above the owned root (a home directory, a mount point) may itself be missing;
      // recursive creation is harmless because every component from the root DOWN is re-verified
      // below, and nothing above the trusted root is claimed as owned.
      await fsp.mkdir(component, { mode: DIRECTORY_MODE, recursive: true });
    } catch (error) {
      // A concurrent creator is fine; anything else is not, and the verification below decides.
      if (!error || error.code !== 'EEXIST') throw githubError('github_config_conflict');
    }
    const created = await lstatOrNull(component);
    if (!created || created.isSymbolicLink() || !created.isDirectory()) throw githubError('github_config_conflict');
  }
}

/**
 * Remove ONLY a temp file this invocation created (tracked by the caller). An already-absent temp is
 * fine (the rename consumed it); any other failure is surfaced as the fixed conflict, never
 * swallowed as though the file were gone.
 */
async function discardOwnedTemp(temp) {
  try {
    await fsp.unlink(temp);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw githubError('github_config_conflict', { hint: 'temp_cleanup_failed' });
  }
}

/**
 * Write one owned wrapper. Refuses to touch a symlink, a non-regular file, or a regular file whose
 * first two lines are not this app's fixed header. Identical content with the canonical mode is a
 * no-op; identical content with a non-executable mode is repaired by the same atomic write, so
 * "installed" never means a file that cannot run.
 */
async function writeOwnedWrapper(target, content, { randomBytes = crypto.randomBytes } = {}) {
  const stat = await lstatOrNull(target);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) throw githubError('github_config_conflict');
    let existing = null;
    try {
      existing = await fsp.readFile(target, 'utf8');
    } catch {
      throw githubError('github_config_conflict');
    }
    if (!existing.startsWith(wrapperHeader())) throw githubError('github_config_conflict');
    if (existing === content && (stat.mode & 0o777) === WRAPPER_MODE) return;
  }

  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`);
  let handle = null;
  try {
    // EXCLUSIVE create: a file already at this name is not ours, so it is neither overwritten nor
    // unlinked -- the install refuses instead of adopting (or destroying) somebody else's file.
    handle = await fsp.open(temp, 'wx', TEMP_MODE);
  } catch {
    throw githubError('github_config_conflict');
  }
  let staged = false;
  try {
    await handle.writeFile(content);
    await handle.chmod(WRAPPER_MODE);
    await handle.sync();
    staged = true;
  } catch {
    staged = false;
  }
  try {
    await handle.close();
  } catch {
    staged = false;
  }
  if (!staged) {
    await discardOwnedTemp(temp);
    throw githubError('github_config_conflict');
  }
  try {
    await fsp.rename(temp, target);
  } catch {
    await discardOwnedTemp(temp);
    throw githubError('github_config_conflict');
  }
}

/** A referenced module must exist, be a regular file and be readable, or the install is refused. */
async function assertReadableModule(target) {
  let stat = null;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw githubError('cli_missing');
  }
  if (!stat.isFile()) throw githubError('cli_missing');
  try {
    await fsp.access(target, fsConstants.R_OK);
  } catch {
    throw githubError('cli_missing');
  }
}

/** The pinned node binary must be a regular executable file, or the wrapper could never run. */
async function assertExecutableNode(target) {
  let stat = null;
  try {
    stat = await fsp.stat(target);
  } catch {
    throw githubError('cli_unqualified');
  }
  if (!stat.isFile()) throw githubError('cli_unqualified');
  try {
    await fsp.access(target, fsConstants.X_OK);
  } catch {
    throw githubError('cli_unqualified');
  }
}

/**
 * Ensure both owned launchers exist and are current.
 *
 * @param {{paths?: object, env?: object, nodePath?: string, sourceRoot?: string,
 *          randomBytes?: (size: number) => Buffer}} [options]
 * @returns {Promise<{ghBin: string, credentialHelper: string}>} the owned wrapper paths
 */
async function ensureGithubLaunchers({
  paths = null, env = process.env, nodePath = null, sourceRoot = null, randomBytes = crypto.randomBytes,
} = {}) {
  const resolvedPaths = paths || resolveGithubPaths({ env });
  if (!resolvedPaths || typeof resolvedPaths.root !== 'string' || typeof resolvedPaths.binDir !== 'string'
    || typeof resolvedPaths.ghBin !== 'string' || typeof resolvedPaths.credentialHelper !== 'string') {
    throw githubError('invalid_argument');
  }
  const resolvedNode = nodePath == null ? process.execPath : nodePath;
  if (typeof resolvedNode !== 'string' || !path.isAbsolute(resolvedNode)) throw githubError('invalid_argument');
  // The two wrappers this app owns live at exactly <binDir>/gh and <binDir>/ctm-gh-credential. A
  // caller-supplied path that is anything else could point outside the owned root, so it is refused
  // before any directory is created or any byte is written.
  const resolvedBinDir = path.resolve(resolvedPaths.binDir);
  if (path.resolve(resolvedPaths.ghBin) !== path.join(resolvedBinDir, GH_BASENAME)
    || path.resolve(resolvedPaths.credentialHelper) !== path.join(resolvedBinDir, CREDENTIAL_BASENAME)) {
    throw githubError('github_config_conflict');
  }

  const moduleDir = resolveModuleDir(sourceRoot);
  const launcherModule = path.join(moduleDir, 'gh-launcher.js');
  const helperModule = path.join(moduleDir, 'credential-helper.js');
  // Confirm the default referenced modules and the pinned node BEFORE writing: an "installed" wrapper
  // that execs a missing module (or a non-executable node) is worse than a refused install.
  await assertReadableModule(launcherModule);
  await assertReadableModule(helperModule);
  await assertExecutableNode(resolvedNode);

  await ensureOwnedDirectory(resolvedPaths.root, resolvedPaths.binDir);
  await writeOwnedWrapper(resolvedPaths.ghBin, wrapperScript(resolvedNode, launcherModule), { randomBytes });
  await writeOwnedWrapper(resolvedPaths.credentialHelper, wrapperScript(resolvedNode, helperModule), { randomBytes });
  return { ghBin: resolvedPaths.ghBin, credentialHelper: resolvedPaths.credentialHelper };
}

module.exports = {
  OWNED_MARKER,
  wrapperScript,
  resolveModuleDir,
  ensureOwnedDirectory,
  ensureGithubLaunchers,
};

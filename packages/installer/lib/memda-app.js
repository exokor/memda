'use strict';

// Memda.app — the small signed Mach-O launcher that launchd runs for Memda.
//
// Why a bundle at all: macOS keys every TCC (privacy) grant to the *responsible process*. Under the
// old `exec node` chain that was a bare node path, which changes on every Node upgrade or home move,
// so grants were lost. Memda.app posix_spawns the pinned node as a CHILD and stays the parent, so
// every descendant inherits one stable identity. Nothing here changes what launchd runs: it renders
// the plist that uses it, behind its own opt-in.
//
// This module builds and signs the bundle, writes the launcher's config, and inspects the resulting
// Designated Requirement. Every dependency (execFile/fs/platform/home) is injected so the unit tests
// never touch a real ~/Applications, a real keychain or a real code-signing identity.
//
// Never read or write TCC state, never call tccutil, never call launchctl, and never create a
// certificate or touch a keychain. The signing identity is only ever LOOKED UP (security find-identity).

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const util = require('node:util');
const childProcess = require('node:child_process');
// The one atomic-write implementation, required the same way lib/service-unit.js does.
const { writeFileAtomicSync } = require('../../shared/platform/fs-replace.js');
const { InstallError } = require('./layout');

const APP_IDENTIFIER = 'com.memda.app';
const PERM_IDENTIFIER = 'com.memda.app.perm';
// The four source files whose bytes (plus the version) fingerprint the built bundle.
const SOURCE_FILES = Object.freeze(['launcher.c', 'memda-perm.swift', 'Info.plist', 'memda.entitlements']);
const SOURCE_HASH_NAME = 'memda-source.sha256';
const SOURCE_HASH_REL = path.join('Contents', 'Resources', SOURCE_HASH_NAME);
// The local self-signed identity lib/codesign-identity.js (CTM) creates out of band. Looked up here;
// never created.
const LOCAL_IDENTITY_NAME = 'Memda Local Signing';
// The Developer ID Application line of `security find-identity -v -p codesigning` is parsed the same
// way as packages/ctm/lib/codesign-identity.js:61 (`developerIdIdentityHash`): `<40-hex SHA-1>
// "Developer ID Application: <name> (<TEAM>)"`. The installer is a standalone npm package and must not
// require packages/ctm (tools/rewrite-cross-package-requires.js), so the small parse is copied.
const DEV_ID_PATTERN = /([0-9A-Fa-f]{40})\s+"Developer ID Application:[^"]*"/;

const defaultExecFile = util.promisify(childProcess.execFile);
// The four sources live under lib/ (not a top-level macos/), so the pack-release rule that `files`
// is exactly ['bin/','lib/','README.md'] keeps holding while the sources still ship.
const DEFAULT_SOURCE_DIR = path.join(__dirname, 'macos');

function darwinOnly(platform) {
  if (platform !== 'darwin') throw new InstallError('memda_app_darwin_only');
}

/** `<home>/Applications/Memda.app`. */
function defaultBundlePath(home, { platform = process.platform } = {}) {
  darwinOnly(platform);
  return path.join(home, 'Applications', 'Memda.app');
}

/** `<home>/Library/Application Support/Memda/launch.json` — outside the bundle, so writing it never
 *  breaks the code-signature seal. */
function defaultLaunchConfigPath(home, { platform = process.platform } = {}) {
  darwinOnly(platform);
  return path.join(home, 'Library', 'Application Support', 'Memda', 'launch.json');
}

/**
 * Pick the strongest available signing identity from `security find-identity -v -p codesigning`, in
 * this order:
 *   1. a Developer ID Application identity — returned as its 40-hex SHA-1, which `codesign --sign`
 *      takes unambiguously and which carries a stable Team Identifier (a stable TCC/PPPC target);
 *   2. the local "Memda Local Signing" identity (tier 2);
 *   3. ad-hoc `-` (tier 3).
 * A failing `security` reads as tier 3, never an error. This only ever LOOKS identities up: it never
 * creates, imports or trusts one.
 */
async function chooseSigningTier({ execFile = defaultExecFile, platform = process.platform } = {}) {
  darwinOnly(platform);
  let out = '';
  try {
    const result = await execFile('security', ['find-identity', '-v', '-p', 'codesigning']);
    out = String((result && result.stdout) || '');
  } catch (error) {
    out = String((error && error.stdout) || ''); /* expected: no security tool/keychain here -> tier 3 */
  }
  const devId = out.match(DEV_ID_PATTERN);
  if (devId) return { tier: 1, identity: devId[1] };
  if (out.includes(`"${LOCAL_IDENTITY_NAME}"`)) return { tier: 2, identity: LOCAL_IDENTITY_NAME };
  return { tier: 3, identity: '-' };
}

/**
 * sha256 over the four source files' bytes plus the version string and the signing identity.
 * The identity is part of the fingerprint on purpose: it is what makes a TCC/PPPC grant survive a
 * rebuild, so a change of identity (ad-hoc -> Developer ID, or between identities) must change the
 * recorded hash and force ensureMemdaApp to rebuild rather than reuse a differently-signed bundle.
 * Deterministic across runs. The NUL separator keeps version/identity from colliding.
 */
function computeSourceHash({ sourceDir = DEFAULT_SOURCE_DIR, version, identity = '-', fs = nodeFs, platform = process.platform } = {}) {
  darwinOnly(platform);
  const hash = crypto.createHash('sha256');
  for (const name of SOURCE_FILES) hash.update(fs.readFileSync(path.join(sourceDir, name)));
  // Ad-hoc ('-') keeps the pre-identity formula byte for byte: an existing ad-hoc bundle must NOT be
  // rebuilt just because this hash learned about identities -- an ad-hoc rebuild mints a new cdhash and
  // macOS drops every TCC grant when its responsible process changes.
  const id = String(identity);
  hash.update(Buffer.from(id === '-' ? String(version) : `${String(version)}\u0000${id}`, 'utf8'));
  return hash.digest('hex');
}

function sourceHashPath(bundlePath) {
  return path.join(bundlePath, SOURCE_HASH_REL);
}

/**
 * Build and sign Memda.app in a sibling temp dir, then swap it into place.
 *
 * @returns {Promise<{bundlePath: string, tier: number, rebuilt: true}>}
 */
async function buildMemdaApp({ bundlePath, version, tier = 3, identity = '-', execFile = defaultExecFile, fs = nodeFs, sourceDir = DEFAULT_SOURCE_DIR, platform = process.platform } = {}) {
  darwinOnly(platform);
  if (!bundlePath) throw new InstallError('memda_app_bundle_path_required');
  if (!version) throw new InstallError('memda_app_version_required');

  fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(bundlePath), '.memda-app-build-'));
  try {
    const macosDir = path.join(staging, 'Contents', 'MacOS');
    const helpersDir = path.join(staging, 'Contents', 'Helpers');
    const resourcesDir = path.join(staging, 'Contents', 'Resources');
    fs.mkdirSync(macosDir, { recursive: true });
    fs.mkdirSync(helpersDir, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });

    await execFile('cc', ['-O2', '-Wall', '-Werror', '-o', path.join(macosDir, 'Memda'), path.join(sourceDir, 'launcher.c')]);
    await execFile('swiftc', ['-O', '-o', path.join(helpersDir, 'memda-perm'), path.join(sourceDir, 'memda-perm.swift')]);

    const infoTemplate = fs.readFileSync(path.join(sourceDir, 'Info.plist'), 'utf8');
    fs.writeFileSync(path.join(staging, 'Contents', 'Info.plist'), infoTemplate.split('__VERSION__').join(String(version)));
    fs.writeFileSync(path.join(resourcesDir, SOURCE_HASH_NAME), `${computeSourceHash({ sourceDir, version, identity, fs, platform })}\n`);

    const entitlements = path.join(sourceDir, 'memda.entitlements');
    // Sign inside-out: the helper first, then the bundle that contains it.
    await execFile('codesign', ['--force', '--options', 'runtime', '--entitlements', entitlements, '--sign', identity, '--identifier', PERM_IDENTIFIER, path.join(helpersDir, 'memda-perm')]);
    await execFile('codesign', ['--force', '--options', 'runtime', '--entitlements', entitlements, '--sign', identity, '--identifier', APP_IDENTIFIER, staging]);
    await execFile('codesign', ['--verify', '--strict', '--deep', staging]);

    // Atomic swap: move any previous bundle aside, rename the new one in, delete the old ONLY after
    // the rename succeeded (so a failure leaves the previous bundle in place).
    let aside = null;
    if (fs.existsSync(bundlePath)) {
      aside = `${bundlePath}.old-${process.pid}`;
      fs.rmSync(aside, { recursive: true, force: true });
      fs.renameSync(bundlePath, aside);
    }
    try {
      fs.renameSync(staging, bundlePath);
    } catch (error) {
      if (aside && !fs.existsSync(bundlePath)) fs.renameSync(aside, bundlePath); // roll back
      throw error;
    }
    if (aside) fs.rmSync(aside, { recursive: true, force: true });
    return { bundlePath, tier, rebuilt: true };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Rebuild only when needed: when the bundle exists, its recorded source hash equals the freshly
 * computed one and `codesign --verify --strict` passes, return {rebuilt:false} without touching it.
 * Otherwise buildMemdaApp. This is what makes a second run a no-op. The signing identity is
 * resolved here and folded into that hash, so a bundle signed with a different identity (or with the
 * identity under which the marker was written) is rebuilt rather than silently kept.
 */
async function ensureMemdaApp(opts = {}) {
  const { fs = nodeFs, execFile = defaultExecFile, sourceDir = DEFAULT_SOURCE_DIR, platform = process.platform, version } = opts;
  darwinOnly(platform);
  const bundlePath = opts.bundlePath || defaultBundlePath(opts.home, { platform });
  // One resolution, used for BOTH the fingerprint we compare and the identity we would sign with, so
  // the two can never disagree. An explicit {tier, identity} (e.g. from create-memda's plan) wins.
  const signed = (opts.tier !== undefined && opts.identity !== undefined)
    ? { tier: opts.tier, identity: opts.identity }
    : await chooseSigningTier({ execFile, platform });

  let current = null;
  try { current = fs.readFileSync(sourceHashPath(bundlePath), 'utf8').trim(); } catch { current = null; /* expected: no bundle installed yet */ }
  let fresh = null;
  try { fresh = computeSourceHash({ sourceDir, version, identity: signed.identity, fs, platform }); } catch { fresh = null; /* expected: sources not readable yet -> build reports the real error */ }
  if (current && fresh && current === fresh) {
    try {
      await execFile('codesign', ['--verify', '--strict', bundlePath]);
      return { bundlePath, rebuilt: false };
    } catch {
      /* expected: the seal does not verify (moved/unsigned) -> fall through and rebuild */
    }
  }
  return buildMemdaApp({ ...opts, bundlePath, tier: signed.tier, identity: signed.identity });
}

/** Atomic write of the launcher's config: parent 0700, file 0600. */
function writeLaunchConfig({ path: configPath, node, entry, cwd, env = {}, fs = nodeFs, platform = process.platform } = {}) {
  darwinOnly(platform);
  if (!configPath) throw new InstallError('memda_app_config_path_required');
  const parent = path.dirname(configPath);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (typeof fs.chmodSync === 'function') fs.chmodSync(parent, 0o700);
  const payload = { node, entry, cwd, env: env || {} };
  writeFileAtomicSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, fs });
  if (typeof fs.chmodSync === 'function') fs.chmodSync(configPath, 0o600);
  return configPath;
}

/** The bundle's Designated Requirement (`codesign -d -r-`), or null when none is printed. */
async function designatedRequirement({ bundlePath, execFile = defaultExecFile, platform = process.platform } = {}) {
  darwinOnly(platform);
  let out = '';
  try {
    const result = await execFile('codesign', ['-d', '-r-', bundlePath]);
    out = `${(result && result.stdout) || ''}${(result && result.stderr) || ''}`;
  } catch (error) {
    out = `${(error && error.stdout) || ''}${(error && error.stderr) || ''}`; /* codesign prints -r- to stderr */
  }
  // Ad-hoc signatures print `# designated => cdhash H"…"`; other tiers print `designated => …`.
  const match = out.match(/^#?\s*designated =>\s*(.*)$/m);
  return match ? match[1].trim() : null;
}

module.exports = {
  APP_IDENTIFIER,
  PERM_IDENTIFIER,
  SOURCE_FILES,
  SOURCE_HASH_NAME,
  LOCAL_IDENTITY_NAME,
  defaultBundlePath,
  defaultLaunchConfigPath,
  chooseSigningTier,
  computeSourceHash,
  sourceHashPath,
  buildMemdaApp,
  ensureMemdaApp,
  writeLaunchConfig,
  designatedRequirement,
};

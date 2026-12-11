'use strict';

// The hub's OWN create-memda, packed
// once per hub version and shipped over the SSH stdin stream to a cloud box.
//
// WHY A PACK, NOT npm: (b) `npx create-memda@<hub version>` ties every cloud add to an npm
// publish (owner-tier), and the owner's git fleet runs ahead of npm. A hub-built `npm pack` is
// ~24 MB gzipped — trivial in one SSH stream — and the box then matches the hub's EXACT version. The
// npm path is only the FALLBACK for a hub with no checkout (e.g. an npm-installed hub), where the
// caller runs `npx --yes create-memda@<version>` and refuses `installer_version_unpublished` when
// that version is not on the registry.
//
// The build is the two steps packages/installer/build.sh runs (its `files` list is bin/ lib/ template/):
//   1. node packages/installer/scripts/build-template.js <repoRoot> <templateDir>
//   2. npm pack --json --pack-destination <dir>   (in packages/installer/, with CREATE_MEMDA_TEMPLATE_DIR)
// The result is cached at `<dataDir>/installer-cache/<version>-<sha12>.tgz`, so a second add with the
// same hub build rebuilds NOTHING — the cache hit is checked before any launch.
//
// (main-thread-lint): no `node:child_process` require and no literal launcher call token —
// `node`/`npm` run through the BROKERED launcher (lib/process-launch.js's execFile) passed as a
// PARAMETER default, so the fork lands in the ~60 MB spawn broker rather than the multi-GB CTM main
// process. The fs seam is promises-shaped for the same reason.
//
// Every side effect is injected (`execFile`, `fs`), so a unit test proves the caching and the npm
// fallback WITHOUT running the real 25 s build and without forking anything.

const os = require('node:os');
const path = require('node:path');
const nodeFs = require('node:fs');
const crypto = require('node:crypto');
const { execFile: launchThroughBroker } = require('./process-launch');

// The fs seam's default: the promises API (nothing here blocks the main thread).
const fsp = nodeFs.promises;
const BUILD_MAX_BUFFER = 1 << 20;

/** `fsp.access` as a boolean: a path that is not there is simply "not there". */
async function _exists(fsImpl, target) {
  try {
    await fsImpl.access(target);
    return true;
  } catch {
    return false; // expected: ENOENT on a probe path — absence, not an error
  }
}

/** The pack's sha256 over bytes the caller already read (a 24 MB tarball is never read twice). */
function _sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** One node-style launcher call as a promise; the error keeps stdout/stderr for the caller. */
function _run(runChild, cmd, args, options) {
  return new Promise((resolve, reject) => {
    runChild(cmd, args, options || {}, (error, stdout, stderr) => {
      if (error) {
        error.stdout = String(stdout || '');
        error.stderr = String(stderr || '');
        return reject(error);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Npm FALLBACK: is create-memda@<version> on the public registry? Behind the injected launcher, so
 * no test reaches the network. `false` (→ `installer_version_unpublished`) on any failure.
 */
async function checkPublishedVersion({ version, execFile = launchThroughBroker } = {}) {
  try {
    const { stdout } = await _run(execFile, 'npm', ['view', `create-memda@${version}`, 'version'], {
      timeout: 30000, maxBuffer: BUILD_MAX_BUFFER, encoding: 'utf8',
    });
    return String(stdout).trim().length > 0;
  } catch {
    return false; // expected: an unpublished version, or no registry — the caller's typed refusal
  }
}

/**
 * The hub's own create-memda tarball for `version` + `gitSha`, built once and cached.
 *
 * @param {object} deps
 * @param {string} deps.repoRoot the repo holding `packages/installer/`
 * @param {string} deps.dataDir the CTM data dir the cache lives under
 * @param {string} deps.version the hub's create-memda version
 * @param {string} [deps.gitSha] the hub build's sha (the cache key's suffix)
 * @param {Function} [deps.execFile] the launcher (defaults to the brokered one)
 * @param {object} [deps.fs] a PROMISES-shaped fs (defaults to `fs.promises`)
 * @returns {Promise<{path, sha256, bytes, version, cached?} | {fallback:'npm', version}>}
 *   The npm-fallback shape when `repoRoot` carries no `packages/installer/` checkout.
 */
async function ensureInstallerPack({ repoRoot, dataDir, version, gitSha, execFile = launchThroughBroker, fs: fsImpl } = {}) {
  const fsi = fsImpl || fsp;
  const sha12 = String(gitSha || '').slice(0, 12);
  const cacheDir = path.join(dataDir, 'installer-cache');
  const cached = path.join(cacheDir, `${version}-${sha12}.tgz`);

  if (await _exists(fsi, cached)) {
    const bytes = await fsi.readFile(cached);
    return { path: cached, sha256: _sha256Bytes(bytes), bytes: bytes.length, version, cached: true };
  }

  const createMemda = path.join(repoRoot, 'packages/installer');
  if (!(await _exists(fsi, path.join(createMemda, 'package.json')))) {
    return { fallback: 'npm', version };
  }

  const tmp = await fsi.mkdtemp(path.join(os.tmpdir(), 'ctm-installer-pack-'));
  try {
    const templateDir = path.join(createMemda, 'template');
    const buildEnv = { ...process.env, CREATE_MEMDA_TEMPLATE_DIR: templateDir };
    const runOpts = { env: buildEnv, timeout: 10 * 60 * 1000, maxBuffer: BUILD_MAX_BUFFER, encoding: 'utf8' };
    await _run(execFile, process.execPath, [path.join(createMemda, 'scripts', 'build-template.js'), repoRoot, templateDir], runOpts);
    const packDest = path.join(tmp, 'pack');
    await fsi.mkdir(packDest, { recursive: true });
    const { stdout } = await _run(execFile, 'npm', ['pack', '--json', '--pack-destination', packDest], { ...runOpts, cwd: createMemda });
    let filename = '';
    try {
      const parsed = JSON.parse(stdout);
      filename = (parsed && parsed[0] && parsed[0].filename) || '';
    } catch {
      filename = ''; // expected: an npm that printed no JSON — fall back to the directory listing
    }
    if (!filename) {
      filename = (await fsi.readdir(packDest)).find((name) => name.endsWith('.tgz')) || '';
    }
    if (!filename) throw new Error('installer_pack_empty');
    const bytes = await fsi.readFile(path.join(packDest, filename));
    await fsi.mkdir(cacheDir, { recursive: true });
    await fsi.writeFile(cached, bytes);
    return { path: cached, sha256: _sha256Bytes(bytes), bytes: bytes.length, version };
  } finally {
    try {
      await fsi.rm(tmp, { recursive: true, force: true });
    } catch { /* expected: best-effort temp cleanup — never fails the pack */ }
  }
}

module.exports = { ensureInstallerPack, checkPublishedVersion };

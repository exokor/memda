#!/usr/bin/env node
'use strict';

// fetch-gitleaks: install the pinned gitleaks release into the CTM/Memda user
// tools cache.
//
// The privacy engine resolves gitleaks from exactly ONE path:
//
//   ${XDG_CACHE_HOME:-$HOME/.cache}/ctm-memda/tools/gitleaks/<version>/gitleaks
//
// and reads "unmeasured" when it is missing. This script is the dev-checkout
// fetcher that fills it (gitleaks is installed by
// default for dev repos; never by an end-user product install).
//
// Guarantees:
//   * ONE pinned version (VERSION) and ONE pinned tarball sha256 per
//     platform/arch (PINNED_TARBALLS) -- the release's own checksums file is
//     never fetched, so a hostile release asset cannot re-pin itself;
//   * downloads come only from the pinned GitHub release URL, over https, and
//     the base URL is replaceable only by an in-process caller (never an env
//     var and never a CLI flag a user could point somewhere else);
//   * sha256 is verified BEFORE any extraction; a mismatch removes the partial
//     download and exits 1, naming the expected and actual digests;
//   * only the `gitleaks` member is extracted and installed 0755 through a
//     staging file + atomic rename inside the cache directory;
//   * nothing outside the cache directory is created or modified: no sudo, no
//     PATH change, no system package;
//   * idempotent: an existing target that runs `<target> version` and prints
//     VERSION is kept as-is and downloads nothing. The target may be a SYMLINK
//     to that binary (a hermetic runner links the host pin into its per-run
//     cache rather than copying it): the path is resolved, and the version probe
//     is the only thing that decides. Anything else at the target (dangling or
//     non-file link, wrong version, not executable, corrupt) is replaced through
//     the same verified path.
//
// Usage:
//   node tools/fetch-gitleaks.js [--json] [--from-file <tarball>] [--help]
//
//   --json              print one JSON object instead of the human lines
//   --from-file <path>  install from a local tarball (same pinned-sha check);
//                       never downloads
//
// Exit codes: 0 installed or already present; 1 download/verification failure;
//             2 unsupported platform or usage error.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFileSync } = require('node:child_process');

const VERSION = '8.30.1';
const BINARY_NAME = 'gitleaks';
const RELEASE_TAG = `v${VERSION}`;
const RELEASE_BASE_URL = `https://github.com/gitleaks/gitleaks/releases/download/${RELEASE_TAG}`;
const CACHE_NAMESPACE = path.join('ctm-memda', 'tools', BINARY_NAME);
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 120000;
const EXTRACT_TIMEOUT_MS = 60000;
const PROBE_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// The pin: official per-platform digests from the v8.30.1 release. Deliberately
// in-file -- never read from the network.
const PINNED_TARBALLS = Object.freeze({
  'darwin-arm64': Object.freeze({
    file: 'gitleaks_8.30.1_darwin_arm64.tar.gz',
    sha256: 'b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5',
  }),
  'darwin-x64': Object.freeze({
    file: 'gitleaks_8.30.1_darwin_x64.tar.gz',
    sha256: 'dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709',
  }),
  'linux-arm64': Object.freeze({
    file: 'gitleaks_8.30.1_linux_arm64.tar.gz',
    sha256: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
  }),
  'linux-x64': Object.freeze({
    file: 'gitleaks_8.30.1_linux_x64.tar.gz',
    sha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
  }),
});

const USAGE = [
  `usage: node tools/fetch-gitleaks.js [--json] [--from-file <tarball>] [--help]`,
  ``,
  `Installs gitleaks ${VERSION} at ${path.join('${XDG_CACHE_HOME:-$HOME/.cache}', CACHE_NAMESPACE, VERSION, BINARY_NAME)}.`,
  ``,
  `  --json              print one JSON object with path/sha256/version`,
  `  --from-file <path>  install from a local tarball (same pinned-sha check)`,
  `  --help              print this text`,
  ``,
  `Exit codes: 0 installed or already present; 1 download/verification failure;`,
  `            2 unsupported platform or usage error.`,
].join('\n');

class FetchGitleaksError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'FetchGitleaksError';
    this.exitCode = exitCode;
  }
}

// --- paths -----------------------------------------------------------------

function cacheBaseDir({ env = process.env, home = os.homedir() } = {}) {
  const xdg = typeof env.XDG_CACHE_HOME === 'string' ? env.XDG_CACHE_HOME.trim() : '';
  return xdg || path.join(home, '.cache');
}

function toolsDir(options = {}) {
  return path.join(cacheBaseDir(options), CACHE_NAMESPACE, VERSION);
}

function binaryPath(options = {}) {
  return path.join(toolsDir(options), BINARY_NAME);
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

// --- URL policy ------------------------------------------------------------

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

// The https rule is the production rule. The only relaxation is a loopback base
// URL handed in by an in-process caller (the local test stub) -- never an env
// var, never a CLI flag.
function allowsInsecureLoopback(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'http:' && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

function permittedUrl(rawUrl, { allowInsecureLoopback }) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new FetchGitleaksError(`invalid download URL: ${rawUrl}`, 1);
  }
  if (url.protocol === 'https:') return url;
  if (allowInsecureLoopback && url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return url;
  throw new FetchGitleaksError(`refusing to download ${url.href}: only https URLs are allowed`, 1);
}

// --- download --------------------------------------------------------------

async function discardBody(response) {
  try {
    if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
  } catch {
    /* expected: releasing a response body is best effort; the caller already has its verdict */
  }
}

async function writeBody(response, destFile, maxBytes) {
  let seen = 0;
  const cap = new Transform({
    transform(chunk, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(new FetchGitleaksError(`tarball is larger than the ${maxBytes}-byte cap`, 1));
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), cap, fs.createWriteStream(destFile, { flags: 'wx', mode: 0o600 }));
}

async function downloadTarball({ url, destFile, baseUrl, maxBytes, timeoutMs, fetchImpl }) {
  const allowInsecureLoopback = allowsInsecureLoopback(baseUrl);
  const controller = new AbortController();
  /* deadline-exempt: a bounded per-request abort (FETCH_TIMEOUT_MS) for this one release-tarball download, cleared when the download settles; not a recovery/activation deadline */
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let current = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const target = permittedUrl(current, { allowInsecureLoopback });
      let response;
      try {
        response = await fetchImpl(target, { redirect: 'manual', signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new FetchGitleaksError(`download timed out after ${timeoutMs} ms: ${target.href}`, 1);
        }
        const detail = error && error.message ? error.message : String(error);
        throw new FetchGitleaksError(`download failed for ${target.href}: ${detail}`, 1);
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await discardBody(response);
        if (!location) {
          throw new FetchGitleaksError(`HTTP ${response.status} from ${target.href} without a Location header`, 1);
        }
        current = new URL(location, target).href;
        continue;
      }
      if (!response.ok) {
        await discardBody(response);
        const statusText = response.statusText ? ` ${response.statusText}` : '';
        throw new FetchGitleaksError(`HTTP ${response.status}${statusText} from ${target.href}`, 1);
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await discardBody(response);
        throw new FetchGitleaksError(`tarball is ${declared} bytes, over the ${maxBytes}-byte cap`, 1);
      }
      await writeBody(response, destFile, maxBytes);
      return;
    }
    throw new FetchGitleaksError(`too many redirects (more than ${MAX_REDIRECTS}) fetching ${url}`, 1);
  } finally {
    clearTimeout(timer);
  }
}

// --- extraction and install -------------------------------------------------

function extractBinary(tarball, workDir) {
  const outDir = path.join(workDir, 'unpacked');
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  try {
    execFileSync('tar', ['-xzf', tarball, '-C', outDir, BINARY_NAME], {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: EXTRACT_TIMEOUT_MS,
    });
  } catch (error) {
    const stderr = Buffer.isBuffer(error.stderr) ? error.stderr.toString('utf8').trim() : '';
    throw new FetchGitleaksError(`could not extract ${BINARY_NAME} from ${tarball}${stderr ? `: ${stderr}` : ''}`, 1);
  }
  const extracted = path.join(outDir, BINARY_NAME);
  let stat;
  try {
    stat = fs.lstatSync(extracted);
  } catch {
    throw new FetchGitleaksError(`the tarball does not contain a ${BINARY_NAME} member`, 1);
  }
  if (!stat.isFile()) throw new FetchGitleaksError(`the ${BINARY_NAME} member is not a regular file`, 1);
  return extracted;
}

function installBinary(source, target) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const staging = path.join(dir, `.${BINARY_NAME}.staging-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.copyFileSync(source, staging);
    fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, target);
  } catch (error) {
    removeQuietly(staging);
    const detail = error && error.message ? error.message : String(error);
    throw new FetchGitleaksError(`could not install ${target}: ${detail}`, 1);
  }
  return target;
}

function removeQuietly(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    /* expected: removal is best effort; the caller reports its own failure */
  }
}

// --- existing install -------------------------------------------------------

function probeInstalledVersion(binary) {
  try {
    return execFileSync(binary, ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS });
  } catch {
    return null;
  }
}

function isPinnedVersionOutput(output, version = VERSION) {
  if (typeof output !== 'string') return false;
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)v?${escaped}(\\s|$)`).test(output.trim());
}

// 'ok' | 'missing' | 'not-executable' | 'wrong-version'
//
// statSync, never lstatSync: the pinned binary may be reached through a SYMLINK, which is exactly
// how a hermetic test runner seeds it (tools/lib-test-env.js#linkPinnedGitleaks links the host's
// 21 MB binary into the per-run cache rather than copying it). lstat sees the link itself, calls it
// not-a-file and returns 'missing', so the fetcher starts a download the runner's net guard refuses
// -- a CI gate's "install-hooks: FAILED to fetch" in the fixtures. Verification is
// unchanged and still the only thing that decides 'ok': the resolved path must be an EXECUTABLE
// regular file whose `<target> version` prints the pinned VERSION. A dangling or non-file symlink
// resolves to nothing (ENOENT / not a file) and is 'missing', i.e. replaced through the same
// verified download path as before.
function existingInstallStatus(target) {
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) return 'missing';
  if ((stat.mode & 0o111) === 0) return 'not-executable';
  return isPinnedVersionOutput(probeInstalledVersion(target)) ? 'ok' : 'wrong-version';
}

// --- install ----------------------------------------------------------------

async function installGitleaks(options = {}) {
  const {
    env = process.env,
    home = os.homedir(),
    platform = process.platform,
    arch = process.arch,
    baseUrl = RELEASE_BASE_URL,
    pinned = PINNED_TARBALLS,
    fromFile = null,
    fetchImpl = fetch,
    maxBytes = MAX_TARBALL_BYTES,
    timeoutMs = FETCH_TIMEOUT_MS,
    tmpRoot = os.tmpdir(),
  } = options;

  const key = `${platform}-${arch}`;
  const entry = pinned[key];
  if (!entry || !entry.file || !entry.sha256) {
    const supported = Object.keys(pinned).sort().join(', ');
    throw new FetchGitleaksError(
      `unsupported platform/arch: ${platform}/${arch} -- no pinned gitleaks ${VERSION} tarball for it (supported: ${supported})`,
      2,
    );
  }

  const target = binaryPath({ env, home });
  if (!fromFile) {
    const status = existingInstallStatus(target);
    if (status === 'ok') {
      return { code: 0, alreadyPresent: true, path: target, sha256: await sha256File(target), version: VERSION, platform: key };
    }
  }

  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'fetch-gitleaks-'));
  fs.chmodSync(workDir, 0o700);
  try {
    let tarball;
    if (fromFile) {
      tarball = path.resolve(fromFile);
      let stat;
      try {
        stat = fs.statSync(tarball);
      } catch {
        throw new FetchGitleaksError(`--from-file ${tarball} is not a readable file`, 2);
      }
      if (!stat.isFile()) throw new FetchGitleaksError(`--from-file ${tarball} is not a regular file`, 2);
    } else {
      tarball = path.join(workDir, entry.file);
      const url = `${String(baseUrl).replace(/\/+$/, '')}/${entry.file}`;
      await downloadTarball({ url, destFile: tarball, baseUrl, maxBytes, timeoutMs, fetchImpl });
    }

    const actual = await sha256File(tarball);
    if (actual !== entry.sha256) {
      const otherKey = Object.keys(pinned).find((candidate) => candidate !== key && pinned[candidate].sha256 === actual);
      const hint = otherKey ? ` (that digest is the ${otherKey} tarball)` : '';
      throw new FetchGitleaksError(`sha256 mismatch for ${entry.file}: expected ${entry.sha256}, got ${actual}${hint}`, 1);
    }

    const extracted = extractBinary(tarball, workDir);
    installBinary(extracted, target);
    return { code: 0, alreadyPresent: false, path: target, sha256: await sha256File(target), version: VERSION, platform: key };
  } finally {
    removeQuietly(workDir);
  }
}

// --- CLI --------------------------------------------------------------------

function parseArgs(argv) {
  const parsed = { json: false, fromFile: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') { parsed.json = true; continue; }
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--from-file' || arg.startsWith('--from-file=')) {
      const value = arg === '--from-file' ? argv[index + 1] : arg.slice('--from-file='.length);
      if (!value || (arg === '--from-file' && value.startsWith('--'))) {
        throw new FetchGitleaksError('--from-file needs a tarball path', 2);
      }
      parsed.fromFile = value;
      if (arg === '--from-file') index += 1;
      continue;
    }
    throw new FetchGitleaksError(`unknown argument: ${arg}`, 2);
  }
  return parsed;
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const log = typeof deps.log === 'function' ? deps.log : (line) => process.stdout.write(`${line}\n`);
  const errLog = typeof deps.errLog === 'function' ? deps.errLog : (line) => process.stderr.write(`${line}\n`);

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    errLog(`fetch-gitleaks: ${error.message}`);
    errLog(USAGE);
    return 2;
  }
  if (parsed.help) {
    log(USAGE);
    return 0;
  }

  try {
    const result = await installGitleaks({ ...deps, fromFile: parsed.fromFile });
    if (parsed.json) {
      log(JSON.stringify({
        version: result.version,
        platform: result.platform,
        path: result.path,
        sha256: result.sha256,
        alreadyPresent: result.alreadyPresent,
      }));
      return 0;
    }
    log(`${result.alreadyPresent ? 'already present' : 'installed'} ${result.path}`);
    log(`sha256 ${result.sha256}`);
    return 0;
  } catch (error) {
    errLog(`fetch-gitleaks: ${error && error.message ? error.message : String(error)}`);
    return error && error.exitCode === 2 ? 2 : 1;
  }
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`fetch-gitleaks: ${error && error.stack ? error.stack : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = {
  VERSION,
  RELEASE_BASE_URL,
  PINNED_TARBALLS,
  MAX_TARBALL_BYTES,
  FetchGitleaksError,
  cacheBaseDir,
  toolsDir,
  binaryPath,
  isPinnedVersionOutput,
  existingInstallStatus,
  installGitleaks,
  parseArgs,
  main,
};

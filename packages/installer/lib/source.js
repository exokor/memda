'use strict';

// Source acquisition.
//
// Every network path targets an IMMUTABLE release identity -- a tag plus the commit that tag must
// resolve to, and for the tarball path the archive's sha256 -- from lib/release-identity.js. There is
// no default branch and no moving ref: `--source <path>` (a local checkout) is the development path
// and needs no identity at all.
//
//   * git path: `git clone --branch <tag> --depth 1`, then `git rev-parse HEAD` must equal the
//     expected commit; on mismatch the clone is deleted and the install refused.
//   * tarball path: downloaded from an allow-list of hosts, checked on EVERY redirect hop, the bytes
//     hashed against the expected digest, every archive member validated, and only then extracted
//     into a staging directory beside the destination, which is renamed into place. Nothing outside
//     staging is ever written.
//
// The redirect loop lives HERE (not in the HTTPS client) so the allow-list is enforceable and
// unit-testable with an injected single-hop `deps.get`; bin/create-memda.js supplies the raw GET.

const nodeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { pipeline } = require('node:stream/promises');
const { InstallError } = require('./layout');
const { resolveIdentity, TARBALL_SHA_MESSAGE } = require('./release-identity');
const { readArchive, extractArchive } = require('./tar-members');
const { egressProxyActive } = require('../../shared/network/egress-proxy');

// Where a release archive may be fetched from. Enforced on every hop, never only the first.
const DOWNLOAD_HOSTS = ['github.com', 'codeload.github.com', 'objects.githubusercontent.com'];
const MAX_REDIRECTS = 5;

// The public repository URL is an open question; a published installer bakes it into
// lib/release-identity.json (and an explicit identity may name it with --repo).
const DEFAULT_REPO_URL = '';

const LOCAL_SKIP = new Set(['node_modules', '.git', 'internal']);
// Per-install state that belongs to the source checkout, never to a new install's copy: the setup
// page's user settings and the running instance's MCP endpoint record. Matched on the path relative
// to the checkout root, so a same-named file deeper in the tree is unaffected.
const LOCAL_SKIP_FILES = new Set(['.env', 'packages/agent/.mcp-endpoint.json']);

function skipLocal(rel) {
  const norm = rel.split(path.sep).join('/');
  return LOCAL_SKIP.has(norm.split('/')[0]) || LOCAL_SKIP_FILES.has(norm);
}

// `--source` copies ONLY the files git tracks, so a checkout's own ignore rules (`.gitignore`,
// `.git/info/exclude`, the global excludes file) still bound what leaves it. The previous behaviour
// added `--others --exclude-standard`, which carried every untracked-but-not-ignored file (a stray
// scratch script, a local build output) into a fresh install; the fallback when git enumeration
// failed was worse -- `fs.cpSync` of the whole tree, which lost ignore protection entirely and copied
// ignored files too.
//
// There is no "copy everything" fallback: a copy whose file set cannot be established is exactly the
// leak this fixes, so an enumeration failure is a REFUSAL. Untracked files a caller genuinely needs
// are named one by one in the explicit `manifest` option -- never discovered.
function listTrackedFiles(src, run) {
  const ls = run('git', ['-C', src, 'ls-files', '-z', '--cached']);
  if (!ls || ls.status !== 0) {
    throw new InstallError(`--source ${src}: \`git ls-files\` failed, so the set of tracked files to copy cannot be established (is git installed, and is ${src} a git checkout?); refusing to copy the directory wholesale, which could carry ignored files`);
  }
  return String(ls.stdout || '').split('\0').filter(Boolean);
}

// Extra, untracked files a caller opts into by naming them explicitly. Each entry must be a path
// inside the checkout; a `..` or absolute entry is refused rather than resolved. Nothing is added
// implicitly, so a caller that passes no manifest copies tracked files only.
function normaliseManifest(src, manifest) {
  if (manifest === null || manifest === undefined) return [];
  const list = Array.isArray(manifest) ? manifest : [manifest];
  const out = [];
  for (const raw of list) {
    const rel = String(raw === null || raw === undefined ? '' : raw).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!rel) continue;
    const abs = path.resolve(src, rel);
    if (abs !== src && !abs.startsWith(src + path.sep)) {
      throw new InstallError(`--source manifest entry ${JSON.stringify(String(raw))} resolves outside ${src}; refusing`);
    }
    out.push(rel);
  }
  return out;
}

function resolveRepoUrl({ flags = {}, env = process.env, identity = null } = {}) {
  const url = flags.repo || env.MEMDA_REPO_URL || (identity && identity.repoUrl) || DEFAULT_REPO_URL;
  if (!url) {
    throw new InstallError('no source repository configured: set MEMDA_REPO_URL (or --repo <url>), or pass --source <path-to-checkout> for a development install.');
  }
  return url;
}

// GitHub-style archive URL; other hosts need git.
function tarballUrl(repoUrl, ref) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(repoUrl);
  if (!m) throw new InstallError(`git is not available and ${repoUrl} is not a github.com repository, so no tarball URL can be derived`);
  return `https://github.com/${m[1]}/archive/${encodeURIComponent(ref)}.tar.gz`;
}

// https only, allow-listed hosts only. Called for the first URL and for every redirect target.
function assertAllowedUrl(url, allowedHosts = DOWNLOAD_HOSTS) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new InstallError(`refusing to download from ${url}: it is not a valid URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new InstallError(`refusing to download over ${parsed.protocol}// (https is required): ${url}`);
  }
  if (!allowedHosts.includes(parsed.hostname)) {
    throw new InstallError(`refusing to download from ${parsed.hostname}: only ${allowedHosts.join(', ')} may serve a release archive`);
  }
  // An explicit port is a different service on that host, not the release host.
  if (parsed.port && parsed.port !== '443') {
    throw new InstallError(`refusing to download from ${parsed.hostname}:${parsed.port}: only the default https port (443) on ${allowedHosts.join(', ')} may serve a release archive`);
  }
  return parsed;
}

async function writeBody(body, dest) {
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    nodeFs.writeFileSync(dest, body);
    return;
  }
  await pipeline(body, nodeFs.createWriteStream(dest));
}

// The installer process starts WITHOUT `NODE_USE_ENV_PROXY`, so its
// archive GET would leave directly even for a user whose machine has a proxy. While (and only while)
// a proxy is in effect, the single-hop GET is handed the per-agent escape
// (`new https.Agent({ proxyEnv: process.env })`); otherwise it is called exactly as before, with no
// second argument, so a no-proxy install is byte-identical.
function _downloadGetOptions() {
  return egressProxyActive() ? { agent: new https.Agent({ proxyEnv: process.env }) } : undefined;
}

// One download, following redirects itself and re-checking the allow-list on every hop. `deps.get`
// is the raw single-hop GET: it resolves { statusCode, headers, body }, never follows anything, and
// takes an optional options bag (`{ agent }`) the caller passes straight to `https.get`.
async function downloadArchive(deps, { url, dest, allowedHosts = DOWNLOAD_HOSTS, maxRedirects = MAX_REDIRECTS }) {
  if (typeof deps.get !== 'function') throw new InstallError('internal: no HTTPS GET was provided for the download');
  const getOptions = _downloadGetOptions();
  let current = url;
  for (let hop = 0; ; hop += 1) {
    if (hop > maxRedirects) throw new InstallError(`download of ${url} follows more than ${maxRedirects} redirects; refusing`);
    assertAllowedUrl(current, allowedHosts);
    const res = (await deps.get(current, getOptions)) || {};
    const status = res.statusCode;
    if (status >= 300 && status < 400) {
      if (res.body && typeof res.body.resume === 'function') res.body.resume();
      const location = res.headers && (res.headers.location || res.headers.Location);
      if (!location) throw new InstallError(`download of ${current} redirected without a Location header`);
      current = new URL(location, current).toString();
      continue;
    }
    if (status !== 200) throw new InstallError(`download of ${current} failed: HTTP ${status}`);
    await writeBody(res.body, dest);
    return current;
  }
}

function sha256File(fs, file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function copyLocalCheckout(srcRoot, destDir, { run, fs = nodeFs, manifest = null } = {}) {
  const src = path.resolve(srcRoot);
  if (!fs.existsSync(path.join(src, 'package.json'))) throw new InstallError(`--source ${src} is not a checkout (no package.json)`);
  // De-duplicate: a manifest entry may name a file git also tracks, and `cpSync` with
  // `errorOnExist` would refuse a second copy of the same destination.
  const files = [...new Set([...listTrackedFiles(src, run), ...normaliseManifest(src, manifest)])];
  fs.mkdirSync(destDir, { recursive: true });
  for (const rel of files) {
    if (skipLocal(rel)) continue;
    const from = path.join(src, rel);
    if (!fs.existsSync(from)) continue; // tracked but deleted in the working tree
    const to = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { dereference: false, force: false, errorOnExist: true });
  }
}

// The tag's commit, or a refusal. The clone is removed first: a checkout at the wrong revision is
// never left behind.
function verifyGitHead(deps, { destDir, identity }) {
  const fs = deps.fs || nodeFs;
  const head = deps.run('git', ['-C', destDir, 'rev-parse', 'HEAD']);
  const got = head && head.status === 0 ? String(head.stdout).trim().toLowerCase() : '';
  if (got === identity.commit) return;
  fs.rmSync(destDir, { recursive: true, force: true });
  throw new InstallError(`the checkout of ${identity.tag} is at ${got || 'an unknown commit'}, not the expected ${identity.commit}; refusing (removed ${destDir})`);
}

async function acquireTarball(deps, { identity, destDir }) {
  const fs = deps.fs || nodeFs;
  if (!identity.tarballSha256) throw new InstallError(TARBALL_SHA_MESSAGE);
  const url = tarballUrl(identity.repoUrl, identity.tag);
  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const archivePath = path.join(parent, `.download-${process.pid}.tar.gz`);
  const staging = `${destDir}.staging-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    await downloadArchive(deps, { url, dest: archivePath });
    const digest = sha256File(fs, archivePath);
    if (digest !== identity.tarballSha256) {
      throw new InstallError(`the archive from ${url} has sha256 ${digest}, not the expected ${identity.tarballSha256}; refusing`);
    }
    // Parse + validate BEFORE anything is created: a hostile member never reaches the filesystem.
    const archive = readArchive(fs.readFileSync(archivePath));
    fs.mkdirSync(staging, { recursive: true });
    extractArchive(archive, staging, { stripComponents: 1, fs });
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(staging, destDir);
  } finally {
    fs.rmSync(archivePath, { force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Fetch the source into `destDir` (which must not hold a checkout yet) and report what was fetched.
 * Returns { method, repoUrl, ref, commit, tarballSha256, localPath }; the identity fields are what
 * the install marker records.
 */
async function acquireSource(deps, { flags = {}, env = process.env, destDir, identity = null } = {}) {
  const fs = deps.fs || nodeFs;
  if (flags.source) {
    copyLocalCheckout(flags.source, destDir, { run: deps.run, fs, manifest: flags.sourceManifest || null });
    return { method: 'local', repoUrl: '', ref: '', commit: null, tarballSha256: null, localPath: path.resolve(flags.source) };
  }
  const target = identity || resolveIdentity({ flags, env, fs });
  if (!target.repoUrl) throw new InstallError('no source repository configured: pass --repo <url> or set MEMDA_REPO_URL');
  if (deps.run('git', ['--version']).status === 0) {
    const r = deps.runLive('git', ['clone', '--branch', target.tag, '--depth', '1', target.repoUrl, destDir]);
    if (r.status !== 0) throw new InstallError(`git clone of ${target.repoUrl} (${target.tag}) failed`);
    verifyGitHead(deps, { destDir, identity: target });
    return { method: 'git', repoUrl: target.repoUrl, ref: target.tag, commit: target.commit, tarballSha256: null, localPath: '' };
  }
  await acquireTarball(deps, { identity: target, destDir });
  return { method: 'tarball', repoUrl: target.repoUrl, ref: target.tag, commit: target.commit, tarballSha256: target.tarballSha256, localPath: '' };
}

module.exports = {
  DOWNLOAD_HOSTS, MAX_REDIRECTS, DEFAULT_REPO_URL, resolveRepoUrl, tarballUrl, assertAllowedUrl,
  downloadArchive, sha256File, listTrackedFiles, normaliseManifest, copyLocalCheckout, verifyGitHead,
  acquireTarball, acquireSource,
};

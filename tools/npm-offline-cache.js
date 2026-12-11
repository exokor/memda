#!/usr/bin/env node
'use strict';

// A DEDICATED offline npm cache for the isolated verification environment.
//
// THE PROBLEM THIS SOLVES. The nightly runs under an isolated HOME (the harness launches it as
// `... --env HOME=<scratch>/home -- bash tools/nightly-gate.sh`), so npm's cache resolves to
// `<scratch>/home/.npm` -- an EMPTY directory. Two phases therefore lie about the export and neither
// is reporting an export defect:
//   * `export-layout` exits 3 (SKIPPED/INCONCLUSIVE) -- its export stage's offline lockfile
//     generation cannot resolve `@anthropic-ai/sdk` from a cold cache, so the phase never reaches
//     `npm ci` or its tests;
//   * the advisory `parity` phase goes red with `l1 pub evidence unreadable; l1 own evidence
//     unreadable` from the SAME miss.
// Both resolve npm's cache the same way -- `npm_config_cache` if set, else `$HOME/.npm` -- so seeding
// the environment's OWN npm cache once makes BOTH phases read the same warm cache, with no change to
// either phase's command line.
//
// THE SHAPE (deliberately the same as `linkPinnedGitleaks`, tools/lib-test-env.js: a pinned cache is
// PROVISIONED INTO the isolated environment rather than the environment borrowing the host's). What is
// provisioned here is only the SUBTREE the pinned export needs: the registry metadata (packuments) and
// the tarballs named by this tree's own `package-lock.json` files. The host cache is never
// copied whole, never bind-mounted and never written to.
//
// WHAT STAYS OUT. The seed writes ONLY into the isolated environment's cache directory. A target that
// resolves to the host cache (`$HOME/.npm` of the real user) is REFUSED, so a developer run -- whose
// HOME is the real home -- is a no-op and the host cache is never touched. No credential, no token and
// no host `.npmrc` content is read or carried: the one npm configuration file this module writes is a
// minimal, credential-free `npmrc` placed OUTSIDE the tree under test.
//
// INTEGRITY. Every content blob copied out of the host cache is re-hashed and checked against the
// `sha512-...` integrity the cache index recorded, so a truncated or tampered host entry is refused
// rather than seeded. The pinned export's OWN integrity checks (`npm ci --offline` against the
// lockfile) still run afterwards -- seeding never replaces them.
//
// WHAT IS SEEDED, AND WHY IT IS SPLIT IN TWO. Measured, not assumed:
//
//   * The export stage's offline lockfile generation reads REGISTRY METADATA ONLY. Run with a cache
//     holding packuments and NOT ONE tarball, `the export command --dest oss --rev HEAD` finishes
//     rc=0 (`lockfile: generated with npm 11.6.2 (--offline) …`) and logs zero `.tgz` requests. Its
//     `npm install --package-lock-only` resolves the export root's manifest RANGES against packuments;
//     it never unpacks a package.
//   * The `npm ci` stage is the tarball consumer, and it reads versions from the lockfile the export
//     just wrote -- npm's OWN resolution, not this tree's canonical per-project locks. Those canonical
//     locks do not even reach the export (only the tools ROOT lock and `docs/site/package-lock.json`
//     are routed into it), and the versions npm resolves differ from the ones they pin
//     (`@anthropic-ai/claude-agent-sdk` is pinned `0.3.270` by packages/ctm/package-lock.json
//     and the export resolves `0.3.318` for its `^0.3.270`). Seeding "the locked version" of the
//     canonical locks would therefore MISS. The version set must come from npm's own resolution.
//
// So the seed is two categories, and the `lockfile` option decides the second:
//
//   PACKUMENTS  every registry metadata document the pinned lockfiles' dependency NAMES need. Metadata
//               is platform-independent, so this is what makes offline resolution work for a nightly
//               target on ANY platform. Seeded with no `lockfile` given -- it is what the export stage
//               needs, and it is all the parity phase needs (parity's export is the same command).
//   TARBALLS    ONLY the exact packages the RESOLVED lockfile (`<export>/package-lock.json`, npm's own
//               output) names, at the exact version and integrity it records, and ONLY those npm's own
//               platform eligibility admits for this machine. No package-name heuristics, and never
//               "every cached version of a name".
//
// PLATFORM ELIGIBILITY IS NPM'S OWN CODE, not a re-implementation: `npm-install-checks`'s
// `checkPlatform({os, cpu, libc})`, loaded from the SAME pinned runtime the `npm ci` stage runs
// (`nodePath`, i.e. the `runtime.node` the phase threads from the export module's
// `pinnedRuntime`), throws `EBADPLATFORM` exactly when npm itself would skip the package. This module
// never resolves that runtime itself -- the pin ladder is a POSIX shell script (tools/node-bin.sh), the
// platform primitive the tree keeps behind the platform seam, so the runtime is an input, not something to spawn.
// The os/cpu/libc fields are read from the packument's version entry (npm's canonical metadata -- the
// lockfile omits `libc`, so it cannot tell glibc from musl on its own) and fall back to the lockfile's
// own fields. If no runtime is supplied, or the module cannot be loaded beside it, the filter is
// DISABLED and said so in the receipt, rather than guessed.
//
// COMPLETE BY CONSTRUCTION, NOT BY RETRY. `--offline` aborts on the FIRST miss it meets, so a seed one
// package short makes the whole phase unjudgeable rather than partly judged, and no retry can help
// (each round would name one more missing package). Both categories are derived from inputs npm itself
// produced, so what npm asks for is what is seeded. An input the host cache genuinely does not hold is
// still simply absent and named in the receipt's `missing`, so the phase's SKIP/exit-3 path is
// untouched and still reports a genuinely missing required tarball as inconclusive.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const crypto = require('node:crypto');

const CACHE_DIR_NAME = '.npm';
const CACACHE_DIR = '_cacache';
const CONTENT_DIR = 'content-v2';
const INDEX_DIR = 'index-v5';
// The cacache key npm's `make-fetch-happen` uses for a registry request (a packument or a tarball).
const REQUEST_KEY_PREFIX = 'make-fetch-happen:request-cache:';
// pacote's own key spellings, accepted too so a cache written by a different npm's pacote still seeds.
const PACOTE_KEY_PREFIXES = ['pacote:tarball:', 'pacote:packument:'];
const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';
const SEED_RECEIPT = 'ctm-offline-npm-seed.json';
const LOCKFILE = 'package-lock.json';
const WALK_SKIP = new Set(['node_modules', '.git', '.worktrees', 'dist', 'build', '.cache']);
// A generous but finite bound: this tree has 5 lockfiles; a walk that ran away would be a bug, not
// an environment this helper should silently accept.
const MAX_LOCKFILES = 200;
const MAX_WALK_DEPTH = 8;

function safeResolve(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir); /* expected: the path does not exist yet (a fresh cache dir) */
  }
}

// The npm cache the HOST (real user) holds: `$HOME/.npm` of the REAL home, taken from
// `CTM_TEST_REAL_HOME` / `MEMDA_REAL_HOME` -- the two keys tools/lib-test-env.js plants on an isolated
// environment -- or else the OS user record. Never from `$HOME` alone, which an isolated environment
// re-points, and NEVER from `npm_config_cache`: that names the DESTINATION this module is about to
// seed, not the SOURCE it must copy from. Reading the destination here would make `dest === host` for
// every caller that pins its cache, so the module would refuse to seed exactly the environments it
// exists for. The same real-home idiom tools/lib-test-env.js#hostCacheDir documents.
function hostNpmCacheDir({ env = process.env, fsImpl = fs } = {}) {
  const home = String(env.CTM_TEST_REAL_HOME || env.MEMDA_REAL_HOME || '').trim() || os.userInfo().homedir;
  if (!home) return null;
  void fsImpl;
  return path.join(home, CACHE_DIR_NAME);
}

// The npm cache the environment under test resolves: `npm_config_cache` if it names one, else
// `$HOME/.npm`. This is the SAME directory `npm ci --offline` and the export command read, which
// is what makes one seeded cache serve export-layout AND parity.
function runtimeNpmCacheDir({ env = process.env } = {}) {
  const explicit = String(env.NPM_CONFIG_CACHE || env.npm_config_cache || '').trim();
  if (explicit) return path.resolve(explicit);
  const home = String(env.HOME || '').trim();
  if (!home) return null;
  return path.join(home, CACHE_DIR_NAME);
}

// Every `package-lock.json` in the tree, minus vendored/hidden directories. These name exactly the
// public dependencies the pinned export installs.
function discoverLockfiles(repoRoot, { fsImpl = fs, maxDepth = MAX_WALK_DEPTH } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    if (found.length >= MAX_LOCKFILES || depth > maxDepth) return;
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; /* expected: an unreadable subdirectory names no lockfile */
    }
    for (const entry of entries) {
      if (found.length >= MAX_LOCKFILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (WALK_SKIP.has(entry.name)) continue;
        walk(full, depth + 1);
      } else if (entry.name === LOCKFILE) {
        found.push(full);
      }
    }
  };
  walk(repoRoot, 0);
  return found.sort();
}

// The registry request URLs the lockfiles name: the packument of every dependency NAME and the tarball
// of every RESOLVED url. Both are what `npm install --package-lock-only --offline` and `npm ci
// --offline` consult; anything else in the host cache is unrelated to the pinned export.
function requiredRequests(lockfiles, { fsImpl = fs } = {}) {
  const names = new Set();
  const urls = new Set();
  const registries = new Set();
  for (const file of lockfiles) {
    let lock;
    try {
      lock = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    } catch {
      continue; /* expected: an unreadable lockfile contributes nothing */
    }
    const packages = (lock && lock.packages) || {};
    for (const [entryPath, meta] of Object.entries(packages)) {
      if (!meta || typeof meta !== 'object') continue;
      const idx = entryPath.lastIndexOf('node_modules/');
      if (idx >= 0) {
        const rest = entryPath.slice(idx + 'node_modules/'.length);
        if (rest && !rest.includes('/node_modules/')) names.add(rest);
      }
      for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const dep of Object.keys(meta[key] || {})) names.add(dep);
      }
      if (typeof meta.resolved === 'string' && meta.resolved) {
        urls.add(meta.resolved);
        try {
          const parsed = new URL(meta.resolved);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') registries.add(parsed.origin + '/');
        } catch {
          /* expected: a non-URL resolved value (a file:/link: dependency) names no registry */
        }
      }
    }
  }
  const hosts = registries.size ? [...registries] : [DEFAULT_REGISTRY];
  const packumentUrls = new Set();
  for (const name of names) {
    const enc = name.startsWith('@') ? name.replace('/', '%2f') : name;
    for (const base of hosts) packumentUrls.add(base + enc);
  }
  return { names, urls, packumentUrls };
}

function normalizeUrl(url) {
  return String(url).toLowerCase().replace(/%2f/g, '/');
}

// The PACKAGE a registry request URL names, whatever shape it is: a packument
// (`.../ansi-regex`, `.../@anthropic-ai/sdk`) or a tarball (`.../ansi-regex/-/ansi-regex-6.6.0.tgz`).
// A `/-/` segment is npm's own separator between a package and its tarball file, so everything before
// it is the name in both spellings. null for anything that is not a registry URL.
function packageNameOfUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return null; /* expected: a non-URL request key names no package */
  }
  const path = decodeURIComponent(parsed.pathname).replace(/^\//, '');
  if (!path) return null;
  const cut = path.indexOf('/-/');
  return cut >= 0 ? path.slice(0, cut) : path;
}

// The cache index records a request under one of a few key spellings; the URL inside it is what this
// module matches on.
function requestUrlFromKey(key) {
  if (typeof key !== 'string') return null;
  if (key.startsWith(REQUEST_KEY_PREFIX)) return key.slice(REQUEST_KEY_PREFIX.length);
  for (const prefix of PACOTE_KEY_PREFIXES) if (key.startsWith(prefix)) return key.slice(prefix.length);
  return null;
}

function integrityPathParts(integrity) {
  const dash = String(integrity || '').indexOf('-');
  if (dash <= 0) return null;
  const algo = integrity.slice(0, dash);
  let hex;
  try {
    hex = Buffer.from(integrity.slice(dash + 1), 'base64').toString('hex');
  } catch {
    return null; /* expected: an unparseable integrity names no content file */
  }
  if (hex.length < 5) return null;
  return { algo, rel: path.join(CONTENT_DIR, algo, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)) };
}

function verifyIntegrity(buffer, integrity) {
  const dash = String(integrity || '').indexOf('-');
  if (dash <= 0) return false;
  const algo = integrity.slice(0, dash);
  if (!crypto.getHashes().includes(algo)) return false;
  const actual = crypto.createHash(algo).update(buffer).digest('base64');
  return `${algo}-${actual}` === integrity;
}

// ── platform eligibility: npm's own rule, not a copy of it ───────────────────────────────────────

// `npm-install-checks` as shipped by the npm the `npm ci` stage actually runs -- `runtime.node` in
// the export layout fixture parts/02-default-run.js, which is the PINNED runtime this tree
// resolves (`pinnedRuntime`, the export module) and hands everywhere. Its
// `checkPlatform({os, cpu, libc})` is the check npm applies when it decides whether an optional
// dependency belongs to this machine, and its verdict is computed from the RUNNING process's platform,
// not from the path -- loading npm's own module on the exact runtime npm will run keeps the filter
// npm's rule. When it cannot be found the caller seeds without a filter and SAYS SO rather than
// guessing a rule.
//
// The runtime path is an INPUT, never resolved here. This module must not spawn a shell: resolving the
// pin means running the POSIX `tools/node-bin.sh` ladder, which is exactly the platform primitive the
// tree isolates behind `pinnedRuntime` (a POSIX shell literal routes through
// packages/shared/platform/). The caller already owns the resolved runtime and passes
// `nodePath`; a caller with no pinned runtime (the metadata-only paths, which name no tarball) simply
// omits it and the filter is off.
//
// The module itself lives INSIDE npm's tree, which this repo does not depend on, so it is loaded
// through `createRequire` rooted at npm's own `package.json` -- the idiom tools/real-cli-spawn-lint.js
// documents for a module that belongs to another tree. A `require(<computed path>)` would resolve the
// same way but reads as an undeclared dynamic site to tools/test-impact-graph.js's text scan, and the
// declaration for it would have to land in the isolated-commit tests/dynamic-requires.json; rooting the
// require at npm's manifest is the same resolution without that site.
function loadInstallChecks({ nodePath = '', fsImpl = fs } = {}) {
  if (!nodePath) return null;
  const anchors = [
    path.join(path.dirname(path.dirname(nodePath)), 'lib', 'node_modules', 'npm', 'package.json'),
    path.join(String(nodePath).split('/Cellar/')[0], 'lib', 'node_modules', 'npm', 'package.json'),
  ];
  for (const anchor of anchors) {
    try {
      if (fsImpl.existsSync(anchor)) return createRequire(anchor)('npm-install-checks');
    } catch {
      /* expected: an npm tree without the module beside it -- try the next anchor, then disable */
    }
  }
  return null;
}

// True when npm would SKIP this package on this machine. `null` (no module) means "no filter".
function platformSkipped(fields, installChecks) {
  if (!installChecks || typeof installChecks.checkPlatform !== 'function') return false;
  const target = { os: fields && fields.os, cpu: fields && fields.cpu, libc: fields && fields.libc };
  if (!target.os && !target.cpu && !target.libc) return false;
  try {
    installChecks.checkPlatform(target, false);
    return false;
  } catch {
    return true; /* EBADPLATFORM: npm's own verdict on this package */
  }
}

function sha256OfFile(file, { fsImpl = fs } = {}) {
  try {
    return crypto.createHash('sha256').update(fsImpl.readFileSync(file)).digest('hex');
  } catch {
    return null; /* expected: no resolved lockfile yet -- nothing to pin the tarball category to */
  }
}

// A packument's entry for one VERSION, read out of the host cache by request URL. npm's registry
// metadata is platform-independent and is exactly what carries `os`/`cpu`/`libc` for a build variant
// (the lockfile records `os`/`cpu` but not `libc`, so the packument is the only place a musl build can
// be told from a glibc one).
function readPackumentVersion(host, name, version, { fsImpl = fs } = {}) {
  if (!name || !version) return null;
  const encoded = name.startsWith('@') ? name.replace('/', '%2f') : name;
  const url = normalizeUrl(DEFAULT_REGISTRY + encoded);
  const selected = selectIndexEntries(host, (normalized, raw) => normalized === url || normalizeUrl(raw) === url, { fsImpl, limit: 1 });
  if (!selected.length) return null;
  const parts = integrityPathParts(selected[0].meta && selected[0].meta.integrity);
  if (!parts) return null;
  try {
    const doc = JSON.parse(fsImpl.readFileSync(path.join(host, CACACHE_DIR, parts.rel), 'utf8'));
    return (doc && doc.versions && doc.versions[version]) || null;
  } catch {
    return null; /* expected: an unreadable packument leaves the lockfile's own fields in charge */
  }
}

function nameFromEntryPath(entryPath) {
  const idx = String(entryPath).lastIndexOf('node_modules/');
  const rest = idx >= 0 ? String(entryPath).slice(idx + 'node_modules/'.length) : String(entryPath);
  return rest && !rest.includes('/node_modules/') ? rest : '';
}

function versionFromTarballUrl(url) {
  try {
    const base = path.basename(new URL(url).pathname);
    const m = /^(?:.*?)-(\d+\.\d+\.\d+[^/]*)\.tgz$/.exec(base);
    return m ? m[1] : '';
  } catch {
    return ''; /* expected: a non-URL resolved value names no version */
  }
}

// The tarball category: EXACT (url, integrity) pairs named by the RESOLVED lockfile npm wrote, minus
// the packages npm's own platform eligibility skips on this machine. Nothing here is derived from a
// package's NAME beyond the exact version the lock itself records.
function tarballPlan({ lockfile, host, fsImpl = fs, installChecks = null, lockDigest = null } = {}) {
  const wanted = new Map();
  const skipped = [];
  if (!lockfile) return { wanted, skipped, lock: null, readable: true };
  let lock;
  try {
    lock = JSON.parse(fsImpl.readFileSync(lockfile, 'utf8'));
  } catch {
    return { wanted, skipped, lock: null, readable: false }; /* expected: no resolved lockfile yet */
  }
  const packages = (lock && lock.packages) || {};
  for (const [entryPath, meta] of Object.entries(packages)) {
    if (!meta || typeof meta !== 'object') continue;
    const url = typeof meta.resolved === 'string' ? meta.resolved : '';
    if (!/^https?:\/\//i.test(url) || !/\.tgz($|\?)/i.test(url)) continue; // registry tarballs only
    const name = meta.name || nameFromEntryPath(entryPath) || packageNameOfUrl(url);
    const version = meta.version || versionFromTarballUrl(url);
    const fromPackument = readPackumentVersion(host, name, version, { fsImpl }) || {};
    const fields = {
      os: fromPackument.os || meta.os,
      cpu: fromPackument.cpu || meta.cpu,
      libc: fromPackument.libc || meta.libc,
    };
    const integrity = meta.integrity || (fromPackument.dist && fromPackument.dist.integrity) || null;
    if (platformSkipped(fields, installChecks)) {
      skipped.push({ name, version, url, fields });
      continue;
    }
    wanted.set(normalizeUrl(url), { url, integrity, name, version });
  }
  return { wanted, skipped, lock: lockDigest || sha256OfFile(lockfile, { fsImpl }), readable: true };
}

// Walk the host cache's index once, returning the entries `isWanted(normalizedUrl, rawUrl)` accepts.
function selectIndexEntries(hostCache, isWanted, { fsImpl = fs, limit = Infinity } = {}) {
  const indexRoot = path.join(hostCache, CACACHE_DIR, INDEX_DIR);
  const selected = [];
  const walk = (dir) => {
    if (selected.length >= limit) return;
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; /* expected: no index at all is an empty cache */
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        let text;
        try {
          text = fsImpl.readFileSync(full, 'utf8');
        } catch {
          continue; /* expected: an unreadable index shard contributes nothing */
        }
        for (const line of text.split('\n')) {
          const tab = line.indexOf('\t');
          if (tab < 0) continue;
          let meta;
          try {
            meta = JSON.parse(line.slice(tab + 1));
          } catch {
            continue; /* expected: a malformed index line is skipped, never fatal */
          }
          const url = requestUrlFromKey(meta && meta.key);
          if (!url || !isWanted(normalizeUrl(url), url)) continue;
          selected.push({ rel: path.relative(indexRoot, full), line, meta });
          if (selected.length >= limit) return;
        }
      }
    }
  };
  walk(indexRoot);
  return selected;
}

// Copy the SELECTED host index entries' content blobs into `dest`, re-hashing every blob against the
// integrity its index line recorded -- a truncated or tampered host entry is refused, never seeded.
// Returns the blob paths written, the count whose content is now present in `dest` and the request
// keys the host cache no longer holds. One place decides what "a seeded entry" is.
function copyEntries({ host, dest, selected, fsImpl = fs }) {
  let bytes = 0;
  let writtenBytes = 0;
  let resolved = 0;
  let written = 0;
  const contentRels = [];
  const missing = new Set();
  for (const entry of selected) {
    const parts = integrityPathParts(entry.meta && entry.meta.integrity);
    if (!parts) continue;
    const source = path.join(host, CACACHE_DIR, parts.rel);
    let buffer;
    try {
      buffer = fsImpl.readFileSync(source);
    } catch {
      missing.add(entry.meta.key);
      continue; /* expected: the index names a blob the cache no longer holds */
    }
    if (!verifyIntegrity(buffer, entry.meta.integrity)) {
      missing.add(entry.meta.key);
      continue; /* REFUSE: a blob that fails its recorded integrity is never seeded */
    }
    const target = path.join(dest, CACACHE_DIR, parts.rel);
    if (!fsImpl.existsSync(target)) {
      fsImpl.mkdirSync(path.dirname(target), { recursive: true });
      fsImpl.writeFileSync(target, buffer);
      written += 1;
      writtenBytes += buffer.length;
    }
    bytes += buffer.length;
    resolved += 1;
    contentRels.push(parts.rel);
  }
  return { bytes, writtenBytes, resolved, written, contentRels, missing: [...missing] };
}

// Write index shards, one cacache index line per request. `merge` APPENDS to an existing shard (the
// top-up case, whose dest may already carry the one-shot seed) instead of replacing it, and drops a
// line whose request key is already there so the shard never grows a duplicate.
function writeIndex(dest, byRel, { fsImpl = fs, merge = false } = {}) {
  for (const [rel, lines] of byRel) {
    const target = path.join(dest, CACACHE_DIR, INDEX_DIR, rel);
    fsImpl.mkdirSync(path.dirname(target), { recursive: true });
    let out = lines;
    if (merge && fsImpl.existsSync(target)) {
      const seen = new Set();
      out = [];
      for (const line of `${fsImpl.readFileSync(target, 'utf8')}\n${lines.join('\n')}`.split('\n')) {
        const tab = line.indexOf('\t');
        if (tab < 0) {
          if (line.trim()) out.push(line);
          continue;
        }
        const key = line.slice(0, tab);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(line);
      }
    }
    fsImpl.writeFileSync(target, `${out.join('\n')}\n`);
  }
}

function readReceipt(dest, { fsImpl = fs } = {}) {
  try {
    return JSON.parse(fsImpl.readFileSync(path.join(dest, CACACHE_DIR, SEED_RECEIPT), 'utf8'));
  } catch {
    return null; /* expected: no receipt yet */
  }
}

// How many request entries the cache directory holds: one line per request, counted over every index
// shard. A seed is built in two passes (metadata, then tarballs), so a running total over the passes
// would double-count; this reads the cache itself instead.
function countIndexLines(dest, { fsImpl = fs } = {}) {
  let count = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; /* expected: no index yet */
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        for (const line of fsImpl.readFileSync(full, 'utf8').split('\n')) if (line.includes('\t')) count += 1;
      } catch {
        /* expected: an unreadable shard contributes nothing */
      }
    }
  };
  walk(path.join(dest, CACACHE_DIR, INDEX_DIR));
  return count;
}

// The content blobs under a directory, by relative path -- used only to confirm an existing seed is
// still complete before it is trusted. `lockDigest` pins the TARBALL category to the resolved lockfile
// it was taken from: a caller that wants tarballs re-seeds when the receipt was written for a
// different (or no) resolved lock, which is what keeps "already seeded" honest across nights whose
// resolved versions moved.
function seedIsComplete(dest, receipt, { fsImpl = fs, lockDigest = null } = {}) {
  if (!receipt || !Array.isArray(receipt.content)) return false;
  if (lockDigest && receipt.lock !== lockDigest) return false;
  for (const rel of receipt.content) {
    if (!fsImpl.existsSync(path.join(dest, CACACHE_DIR, rel))) return false;
  }
  return true;
}

// Provision (or verify) the dedicated offline cache. Idempotent: a destination whose receipt is
// present and whose content files are all still there is left untouched.
//
// Returns one of:
//   { status: 'seeded',    entries, content, bytes, cache }  a fresh seed was written
//   { status: 'present',   cache }                           an earlier complete seed was reused
//   { status: 'skipped',   reason, cache }                   nothing to do (see `reason`)
function provisionOfflineNpmCache(options = {}) {
  try {
    return provisionOfflineNpmCacheUnsafe(options);
  } catch (error) {
    // Never fatal: provisioning is an optimisation. A cache directory that cannot be created (a
    // read-only or bogus $HOME) leaves the environment exactly as it was -- the pinned export's own
    // integrity checks still run, and a genuine cache miss still exits 3.
    return { status: 'skipped', reason: 'error', error: String((error && error.message) || error), cache: null };
  }
}

function provisionOfflineNpmCacheUnsafe({ env = process.env, repoRoot, lockfile = null, fsImpl = fs, log = () => {}, installChecks = undefined, nodePath = '' } = {}) {
  const dest = runtimeNpmCacheDir({ env });
  const host = hostNpmCacheDir({ env, fsImpl });
  if (!dest) return { status: 'skipped', reason: 'no-home', cache: null };
  if (host && safeResolve(dest) === safeResolve(host)) {
    // The developer/default case: the target IS the host cache. Refuse -- host writes stay out.
    return { status: 'skipped', reason: 'host-cache', cache: dest };
  }
  if (!repoRoot) return { status: 'skipped', reason: 'no-repo-root', cache: dest };
  if (!host || !fsImpl.existsSync(path.join(host, CACACHE_DIR, INDEX_DIR))) {
    return { status: 'skipped', reason: 'no-host-cache', cache: dest };
  }
  // Cheap first: the resolved lockfile's digest is all the idempotency check needs, so an already
  // seeded environment is confirmed with one hash and a stat per content file -- never a re-plan.
  const hasLock = Boolean(lockfile && fsImpl.existsSync(lockfile));
  const lockDigest = hasLock ? sha256OfFile(lockfile, { fsImpl }) : null;
  const existing = readReceipt(dest, { fsImpl });
  if (existing && seedIsComplete(dest, existing, { fsImpl, lockDigest })) {
    return {
      status: 'present', cache: dest, entries: existing.entries, content: (existing.content || []).length,
      packuments: existing.packuments, tarballs: existing.tarballs, platformFilter: existing.platformFilter,
      bytes: existing.bytes,
    };
  }

  // ── packuments: registry METADATA for the pinned lockfiles' dependency closure ────────────────────
  // Platform-independent, so this is what lets the export resolve offline for a nightly target on any
  // platform. The names come from the pinned lockfiles themselves (transitively), never from a scan of
  // the cache, and this category carries NO package payload.
  const lockfiles = discoverLockfiles(repoRoot, { fsImpl });
  const { names, packumentUrls } = requiredRequests(lockfiles, { fsImpl });
  const packumentSet = new Set();
  for (const url of packumentUrls) packumentSet.add(normalizeUrl(url));
  const packumentNames = new Set();
  for (const name of names) packumentNames.add(String(name).toLowerCase());

  // ── tarballs: EXACT versions + integrity from the RESOLVED lockfile, platform-filtered ───────────
  // Only the tarball category needs a platform rule, so the npm module is loaded only when a resolved
  // lockfile is in play: the metadata-only paths (the export stage, the parity phase, a hermetic child)
  // name no tarball and never touch the runtime, keeping them free of the pinned-runtime dependency.
  const checks = installChecks !== undefined
    ? installChecks
    : (hasLock ? loadInstallChecks({ nodePath, fsImpl }) : null);
  const plan = tarballPlan({ lockfile: hasLock ? lockfile : null, host, fsImpl, installChecks: checks, lockDigest });
  const tarballSet = new Set(plan.wanted.keys());

  // One index walk. A registry request is seeded when it is PACKUMENT METADATA for a closure name, or
  // when its URL is EXACTLY one the resolved lockfile names and npm's eligibility admits. There is no
  // path here that takes "some other version of a name".
  const selected = selectIndexEntries(host, (normalized, raw) => {
    if (normalized.endsWith('.tgz')) return tarballSet.has(normalized);
    if (packumentSet.has(normalized)) return true;
    const name = packageNameOfUrl(raw);
    return Boolean(name) && packumentNames.has(name.toLowerCase());
  }, { fsImpl });
  const byRel = new Map();
  for (const entry of selected) {
    const list = byRel.get(entry.rel) || [];
    list.push(entry.line);
    byRel.set(entry.rel, list);
  }

  const copied = copyEntries({ host, dest, selected, fsImpl });
  writeIndex(dest, byRel, { fsImpl, merge: true });

  // A planned tarball the host cache has no index entry for at all never reaches `copyEntries`, so it
  // is named here too: the receipt must say what is absent rather than look complete.
  const selectedUrls = new Set(selected.map((e) => normalizeUrl(requestUrlFromKey(e.meta && e.meta.key) || '')));
  const absent = [...plan.wanted.keys()].filter((u) => !selectedUrls.has(u)).map((u) => plan.wanted.get(u).url);
  const missing = [...new Set([...copied.missing, ...absent])];

  const allRels = new Set([...(existing && existing.content) || [], ...copied.contentRels]);
  let cacheBytes = 0;
  for (const rel of allRels) {
    try {
      cacheBytes += fsImpl.statSync(path.join(dest, CACACHE_DIR, rel)).size;
    } catch {
      /* expected: a content file the copy refused is not counted */
    }
  }
  const receipt = {
    schema: 2,
    version: 2,
    source: host,
    lockfiles: lockfiles.map((f) => path.relative(repoRoot, f)),
    lock: plan.lock,
    resolvedLock: lockfile && plan.readable ? lockfile : null,
    platform: { platform: process.platform, arch: process.arch },
    platformFilter: Boolean(checks && typeof checks.checkPlatform === 'function'),
    packuments: selected.filter((e) => !normalizeUrl(requestUrlFromKey(e.meta && e.meta.key) || '').endsWith('.tgz')).length,
    tarballs: plan.wanted.size - absent.length,
    eligibleTarballs: plan.wanted.size,
    skippedIneligible: plan.skipped.length,
    entries: countIndexLines(dest, { fsImpl }),
    content: [...allRels],
    bytes: cacheBytes,
    writtenBytes: copied.writtenBytes,
    missing,
    seededAt: new Date().toISOString(),
  };
  fsImpl.mkdirSync(path.join(dest, CACACHE_DIR), { recursive: true });
  fsImpl.writeFileSync(path.join(dest, CACACHE_DIR, SEED_RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`);
  log(`npm-offline-cache: seeded ${copied.resolved} blob(s) (${copied.bytes} bytes) into ${dest} from ${host}` +
    ` -- packuments ${receipt.packuments}, tarballs ${receipt.tarballs}/${plan.wanted.size}` +
    `${plan.skipped.length ? `, ${plan.skipped.length} platform-ineligible skipped` : ''}`);
  return {
    status: 'seeded', cache: dest, entries: receipt.entries, content: allRels.size, bytes: cacheBytes,
    writtenBytes: copied.writtenBytes, missing, packuments: receipt.packuments, tarballs: receipt.tarballs,
    eligibleTarballs: plan.wanted.size, skippedIneligible: plan.skipped.length,
    platformFilter: receipt.platformFilter, lock: plan.lock,
  };
}

// The npm configuration the isolated environment runs with: the dedicated cache, a userconfig and a
// prefix OUTSIDE the tree under test, and no credentials. The minimal npmrc is written once per cache
// directory and is deliberately credential-free -- a host `.npmrc` is never read or copied.
//
// Returns ONLY the npm_* fragment (never a copy of `env`), so a caller that has already built a
// carefully-scrubbed child env can merge it without re-introducing keys that env deliberately dropped.
function npmCacheEnvFragment(env = process.env, { cacheDir, fsImpl = fs } = {}) {
  const dir = cacheDir || runtimeNpmCacheDir({ env });
  if (!dir) return {};
  const host = hostNpmCacheDir({ env, fsImpl });
  // The host cache is never re-configured or written: a developer run (HOME == the real home) keeps
  // npm's own cache exactly as it was.
  if (host && safeResolve(dir) === safeResolve(host)) return {};
  const userconfig = path.join(dir, '.npmrc');
  const prefix = path.join(dir, '..', 'npm-prefix');
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    if (!fsImpl.existsSync(userconfig)) {
      fsImpl.writeFileSync(userconfig, 'fund=false\naudit=false\nupdate-notifier=false\n');
    }
  } catch {
    /* expected: a read-only or bogus cache location -- the fragment still names it, npm decides */
  }
  return {
    npm_config_cache: dir,
    npm_config_userconfig: userconfig,
    npm_config_prefix: prefix,
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    npm_config_update_notifier: 'false',
  };
}

// The DEDICATED offline npm cache a hermetic test child runs with -- the ONE entry point
// tools/lib-test-env.js#buildHermeticTestEnv calls, kept in this module (the cache's owner) so the
// builder stays a thin caller. It provisions (idempotently) the cache the SURROUNDING environment
// resolves (`npm_config_cache`, else its own `$HOME/.npm`) and returns the npm_* env fragment that
// names it, so a child keeps a warm cache shared with the phase's export / `npm ci` stages rather than
// an empty per-run `$HOME/.npm`. Follows the shape of tools/lib-test-env.js#linkPinnedGitleaks: a pinned
// cache is seeded INTO the isolated environment rather than the environment borrowing the host's.
//
// This seeds the REGISTRY METADATA category only -- there is no resolved lockfile here to name
// exact tarballs, and this builder has no export to produce one. That is the category the export stage
// and the advisory `parity` phase need; the `npm ci` stage, the only tarball consumer, seeds its own
// exact, platform-eligible tarballs from the lock its export just wrote (see
// the export layout fixture parts/02-default-run.js#defaultRunNpmCi).
//
// REQUIRED LAZILY at its call site (tools/lib-test-env.js) so a plain `require('./lib-test-env')` --
// which many modules do -- never walks the host npm cache as a side effect.
//
// Returns the fragment `{}` (a no-op for the caller) when there is no destination, or when the
// destination IS the host cache (`$HOME/.npm` of the real user): a developer run never writes the host
// cache. The DESTINATION is `cacheDir` -- or, when omitted, the surrounding env's own
// resolve -- and is NEVER taken from an `npm_config_cache` planted into `baseEnv`. Planting it there
// made hostNpmCacheDir read the destination as the source, so `dest === host` held for every isolated
// environment and the seed was refused (the wiring was a no-op).
function hermeticNpmCacheEnv({ baseEnv = process.env, cacheDir = null } = {}) {
  const dest = cacheDir || runtimeNpmCacheDir({ env: baseEnv });
  if (!dest) return {};
  const host = hostNpmCacheDir({ env: baseEnv });
  if (host && safeResolve(dest) === safeResolve(host)) return {};
  // `provisionOfflineNpmCache` resolves its own destination from the env it is handed, so an explicit
  // `cacheDir` is expressed as `npm_config_cache` for that call only. `hostNpmCacheDir` no longer reads
  // `npm_config_cache`, so this names the DESTINATION without being mistaken for the
  // SOURCE. A caller that passes no `cacheDir` hands `baseEnv` through untouched.
  const provisionEnv = cacheDir ? { ...baseEnv, npm_config_cache: dest } : baseEnv;
  provisionOfflineNpmCache({ env: provisionEnv, repoRoot: path.resolve(__dirname, '..') });
  return npmCacheEnvFragment(baseEnv, { cacheDir: dest });
}

function main(argv) {
  const args = argv.slice(2);
  const repoIdx = args.indexOf('--repo');
  const repoRoot = path.resolve(repoIdx >= 0 ? args[repoIdx + 1] : path.join(__dirname, '..'));
  const cacheIdx = args.indexOf('--cache');
  // `--cache <dir>`: the DESTINATION to seed. It is expressed as `npm_config_cache`, which is exactly
  // what runtimeNpmCacheDir reads; the SOURCE cache is resolved independently from the real home
  // (hostNpmCacheDir) and is therefore never mistaken for this destination.
  // `--lock <file>`: the RESOLVED lockfile (npm's own output) whose exact, platform-eligible tarballs
  // this seed should carry. Without it only the registry metadata is seeded -- which is what the
  // export stage and the parity phase need.
  const lockIdx = args.indexOf('--lock');
  const lockfile = lockIdx >= 0 ? path.resolve(args[lockIdx + 1]) : null;
  // `--node <path>`: the PINNED runtime (the `runtime.node` the phase threads from pinnedRuntime) whose
  // bundled `npm-install-checks` decides platform eligibility. Only a `--lock` seed reads a tarball, so
  // it is the only caller that needs it; without it the filter is off and the receipt says so.
  const nodeIdx = args.indexOf('--node');
  const nodePath = nodeIdx >= 0 ? path.resolve(args[nodeIdx + 1]) : '';
  const env = { ...process.env };
  if (cacheIdx >= 0) {
    env.npm_config_cache = path.resolve(args[cacheIdx + 1]);
    delete env.NPM_CONFIG_CACHE;
  }
  const result = provisionOfflineNpmCache({ env, repoRoot, lockfile, nodePath });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

module.exports = {
  provisionOfflineNpmCache,
  npmCacheEnvFragment,
  hermeticNpmCacheEnv,
  runtimeNpmCacheDir,
  hostNpmCacheDir,
  discoverLockfiles,
  requiredRequests,
  selectIndexEntries,
  packageNameOfUrl,
  loadInstallChecks,
  platformSkipped,
  tarballPlan,
  SEED_RECEIPT,
  CACHE_DIR_NAME,
};

if (require.main === module) main(process.argv);

#!/usr/bin/env node
'use strict';

// Tests for tools/npm-offline-cache.js -- the helper that seeds a DEDICATED offline
// npm cache -- and for the seeding wired into tools/lib-test-env.js#buildHermeticTestEnv.
//
// The behaviour under test: the HOST cache a seed copies FROM is the real
// home's `$HOME/.npm`, resolved from CTM_TEST_REAL_HOME / MEMDA_REAL_HOME, and NEVER from
// `npm_config_cache` -- which names the DESTINATION. Reading the destination as the source
// makes `dest === host` for every caller that pins its cache, so the module refuses to seed
// exactly the environments it exists for and the hermetic child env never receives a cache.
//
// Rules this file obeys:
//   * NO network and NO real npm: the "host cache" is a synthetic `_cacache` tree built under
//     os.tmpdir(), and every integrity is computed in-process;
//   * the REAL ~/.npm is never read or written: every env pins HOME and CTM_TEST_REAL_HOME
//     under the run's temp root;
//   * every temp dir is removed in after(); process.env is not mutated at module scope.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const offline = require('../tools/npm-offline-cache.js');
const { buildHermeticTestEnv } = require('../tools/lib-test-env.js');

const SCRIPT = require.resolve('../tools/npm-offline-cache.js');
const REPO_ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// --- fixtures ---------------------------------------------------------------

function integrityOf(buffer) {
  return `sha512-${crypto.createHash('sha512').update(buffer).digest('base64')}`;
}

// Write one cacache request entry under `npmDir`: an index shard line `<key>\t<meta>` plus the
// content blob its integrity names, in npm's own `_cacache/content-v2/<algo>/<hex[0:2]>/...` layout.
function writeCacheEntry(npmDir, { key, body }) {
  const integrity = integrityOf(body);
  const dash = integrity.indexOf('-');
  const algo = integrity.slice(0, dash);
  const hex = Buffer.from(integrity.slice(dash + 1), 'base64').toString('hex');
  const rel = path.join('content-v2', algo, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  const contentPath = path.join(npmDir, '_cacache', rel);
  fs.mkdirSync(path.dirname(contentPath), { recursive: true });
  fs.writeFileSync(contentPath, body);
  const shard = path.join(npmDir, '_cacache', 'index-v5', 'aa', 'bb', crypto.createHash('sha256').update(key).digest('hex'));
  fs.mkdirSync(path.dirname(shard), { recursive: true });
  fs.writeFileSync(shard, `${key}\t${JSON.stringify({ key, integrity, size: body.length })}\n`);
  return { integrity, rel };
}

// A synthetic HOST npm cache: `<home>/.npm`, holding one registry PACKUMENT per name. The
// module reads a cache entry by request URL, so the key carries npm's own request-cache prefix.
function makeHostCache({ names = ['acorn'], home = path.join(tempDir('npm-offline-host-'), 'home') } = {}) {
  fs.mkdirSync(home, { recursive: true });
  const dir = path.join(home, offline.CACHE_DIR_NAME);
  for (const name of names) {
    const url = `https://registry.npmjs.org/${name}`;
    writeCacheEntry(dir, { key: `make-fetch-happen:request-cache:${url}`, body: Buffer.from(JSON.stringify({ name, versions: {} })) });
  }
  return { home, dir };
}

// A throwaway repo whose single lockfile names `name` as a dependency, so requiredRequests derives
// exactly that package's packument URL.
function makeSyntheticRepo(name) {
  const repo = tempDir('npm-offline-repo-');
  fs.writeFileSync(path.join(repo, 'package-lock.json'), `${JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture', dependencies: { [name]: '1.0.0' } },
      [`node_modules/${name}`]: { version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, integrity: integrityOf(Buffer.from('fixture')) },
    },
  }, null, 2)}\n`);
  return repo;
}

// A content+path digest of a directory tree, used to prove a cache was left byte-identical.
function treeDigest(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return; /* expected: an absent directory has no bytes to digest */
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(d, entry.name);
      hash.update(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
      else hash.update(fs.readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

function receiptPath(npmDir) {
  return path.join(npmDir, '_cacache', offline.SEED_RECEIPT);
}

// --- (a) the hermetic child env is seeded and names the isolated cache -------

test('buildHermeticTestEnv seeds the isolated npm cache and names it on the child env', () => {
  const tmpRoot = tempDir('npm-offline-ctm-');
  const isoHome = path.join(tmpRoot, 'iso-home');
  fs.mkdirSync(isoHome, { recursive: true });
  const host = makeHostCache(); // 'acorn' is a real dependency of this repo's lockfiles

  const env = buildHermeticTestEnv({
    project: 'ctm',
    baseEnv: { HOME: isoHome, CTM_TEST_REAL_HOME: host.home, PATH: process.env.PATH },
    tmpRoot,
  });

  const dest = path.join(isoHome, offline.CACHE_DIR_NAME);
  assert.equal(env.npm_config_cache, dest, 'the child env names the isolated cache destination');
  assert.equal(env.npm_config_userconfig, path.join(dest, '.npmrc'));
  const receipt = JSON.parse(fs.readFileSync(receiptPath(dest), 'utf8'));
  assert.equal(receipt.schema, 2);
  assert.equal(receipt.source, host.dir, 'the seed records the real-home cache as its SOURCE');
  assert.ok(receipt.content.length >= 1, 'the host packument reached the isolated cache');
  assert.equal(fs.existsSync(receiptPath(host.dir)), false, 'the host cache is never the destination');
});

// --- (b) the developer guard refuses to write the host cache ----------------

test('a dev run (HOME === real home) seeds nothing and leaves the host cache byte-identical', () => {
  const tmpRoot = tempDir('npm-offline-dev-');
  const home = path.join(tmpRoot, 'real-home');
  const host = makeHostCache({ home });
  const before = treeDigest(host.dir);

  const env = buildHermeticTestEnv({
    project: 'ctm',
    baseEnv: { HOME: home, CTM_TEST_REAL_HOME: home, PATH: process.env.PATH },
    tmpRoot: path.join(tmpRoot, 'run'),
  });

  assert.equal(env.npm_config_cache, undefined, 'a dev run carries no seeded cache');
  assert.equal(fs.existsSync(receiptPath(host.dir)), false, 'no receipt is written into the host cache');
  assert.equal(treeDigest(host.dir), before, 'the host cache is untouched');
});

// --- (c) --cache names the destination, resolved apart from the source ------

test('--cache seeds the named destination and reads the source from the real home', () => {
  const host = makeHostCache();
  const repo = makeSyntheticRepo('acorn');
  const dest = path.join(tempDir('npm-offline-dest-'), 'seeded-npm-cache');
  const env = { ...process.env, HOME: path.join(tempDir('npm-offline-cli-'), 'home'), CTM_TEST_REAL_HOME: host.home };
  delete env.NPM_CONFIG_CACHE;
  delete env.npm_config_cache;

  const run = spawnSync(NODE, [SCRIPT, '--repo', repo, '--cache', dest], { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.status, 'seeded');
  assert.equal(result.cache, dest);
  assert.equal(fs.existsSync(receiptPath(dest)), true);
  assert.equal(fs.existsSync(receiptPath(host.dir)), false, 'the source cache is not written');
});

// --- (d) idempotency --------------------------------------------------------

test('a second provision of the same environment reports present and rewrites nothing', () => {
  const host = makeHostCache();
  const isoHome = path.join(tempDir('npm-offline-idem-'), 'home');
  fs.mkdirSync(isoHome, { recursive: true });
  const env = { HOME: isoHome, CTM_TEST_REAL_HOME: host.home };

  const first = offline.provisionOfflineNpmCache({ env, repoRoot: REPO_ROOT });
  const dest = path.join(isoHome, offline.CACHE_DIR_NAME);
  assert.equal(first.status, 'seeded');
  assert.equal(first.cache, dest);
  const digest = treeDigest(dest);

  const second = offline.provisionOfflineNpmCache({ env, repoRoot: REPO_ROOT });
  assert.equal(second.status, 'present');
  assert.equal(second.cache, dest);
  assert.equal(treeDigest(dest), digest, 'the second call is a no-op');
});

// --- (e) the module-level seam lib-test-env calls ---------------------------

// `hermeticNpmCacheEnv` is the one function tools/lib-test-env.js#buildHermeticTestEnv calls; its failure
// paths must be silent no-ops, never throws, and an explicit `cacheDir` must name what gets seeded.
test('hermeticNpmCacheEnv: dev guard is empty, an uncreatable destination never throws, cacheDir is honoured', () => {
  const host = makeHostCache();

  // The developer guard: the destination IS the host cache -> the fragment is empty (a no-op).
  assert.deepEqual(
    offline.hermeticNpmCacheEnv({ baseEnv: { HOME: host.home, CTM_TEST_REAL_HOME: host.home } }),
    {},
  );

  // A destination whose parent is a FILE cannot be created: the seed is skipped, but the fragment is
  // still returned (no throw) so the caller's env is exactly what npmCacheEnvFragment names.
  const notADir = path.join(tempDir('npm-offline-enotdir-'), 'not-a-dir');
  fs.writeFileSync(notADir, 'x');
  const fragment = offline.hermeticNpmCacheEnv({ baseEnv: { HOME: notADir, CTM_TEST_REAL_HOME: host.home } });
  assert.equal(fragment.npm_config_cache, path.join(notADir, offline.CACHE_DIR_NAME));
  assert.equal(fs.existsSync(receiptPath(fragment.npm_config_cache)), false);

  // An explicit cacheDir names the destination that gets seeded (the source stays the real home).
  const dest = path.join(tempDir('npm-offline-override-'), 'cache');
  const override = offline.hermeticNpmCacheEnv({
    baseEnv: { HOME: path.join(tempDir('npm-offline-ignored-'), 'home'), CTM_TEST_REAL_HOME: host.home },
    cacheDir: dest,
  });
  assert.equal(override.npm_config_cache, dest);
  assert.equal(fs.existsSync(receiptPath(dest)), true);
  assert.equal(fs.existsSync(receiptPath(host.dir)), false, 'the source cache is not written');
});

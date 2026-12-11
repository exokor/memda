'use strict';

// config-cache-path: loadConfig() mirrors config.json (tokens included) into a
// local cache, and THIS file pins the union of the two rules that decide where that mirror goes,
// in the order server-config.js applies them:
//
//   1. an INSTALLER-MADE instance (`MEMDA_INSTALL_ROOT`, set by packages/installer/lib/service.js
//      buildServiceEnv and by nothing else) mirrors into its own `<root>/run/config-cache.json`:
//      write, fallback read and mkdir there only, nothing under HOME;
//   2. every other process -- a primary, a hand-run server, a dev instance, an integration test --
//      mirrors only when its data dir IS that home's default data dir
//      (`<home>/.memda/data` -> `<home>/.memda/config-cache.json`); on any other data dir there is
//      no mirror at all: no write, no fallback read, no mkdir, one log line.
//
// Rule 2 is the hazard: a server that inherited the real HOME on another data directory
// overwrote the live install's fallback copy with its own tokens. Rule 1 is the installer-side
// behaviour: an install roots its cache in its own directory regardless of which HOME started it.
//
// Hermetic, and in-process: server-config.js resolves CONFIG_DIR at require time, so every case loads
// the module FRESH (require-cache eviction, the technique tests/server-config-cache-scope.test.js
// uses) with HOME / CTM_DATA_DIR / MEMDA_INSTALL_ROOT patched to temp paths, and restores the ambient
// env in a finally. Nothing here reads, writes or deletes a real home directory; tokens are invented.
// The file lives in tests-integration/ (its own process, its own temp world) and uses no
// tools-layout-only API, so it runs unchanged in any checkout layout.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const serverConfigPath = path.resolve(__dirname, '../lib/server-config.js');

const DATA_CONFIG = { token: 'data-dir-token-'.repeat(4), memdaToken: 'data-dir-memda-token-'.repeat(2) };
const HOME_CACHE = `${JSON.stringify({ token: 'home-cache-token-'.repeat(4) })}\n`;
const SKIP_LINE = '[server-config] config cache mirror skipped: data dir is not this home\'s default';

const tempRoots = [];
function mktemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

// `dataDir` undefined = no CTM_DATA_DIR override, so the module resolves the default under `home`.
// `installRoot` undefined/'' = the variable is not set at all (a hand-run process, the incident shape).
function withFreshServerConfig({ home, dataDir, installRoot }, fn) {
  const saved = {
    HOME: process.env.HOME,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
    MEMDA_INSTALL_ROOT: process.env.MEMDA_INSTALL_ROOT,
  };
  const logged = [];
  const realConsoleError = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(' ')); };
  process.env.HOME = home;
  delete process.env.MEMDA_DATA_DIR;
  if (dataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = dataDir;
  if (installRoot) process.env.MEMDA_INSTALL_ROOT = installRoot;
  else delete process.env.MEMDA_INSTALL_ROOT;
  delete require.cache[serverConfigPath];
  try {
    // eslint-disable-next-line global-require -- the eviction above is the point: the module must
    // re-run its require-time CONFIG_DIR resolution under this case's env.
    const mod = require('../lib/server-config.js');
    return fn(mod, logged);
  } finally {
    console.error = realConsoleError;
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    delete require.cache[serverConfigPath];
  }
}

const skipLines = (logged) => logged.filter((line) => line.includes(SKIP_LINE));

function writeConfig(dataDir, config) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// (a) an installer-made instance: the mirror lives in the install root, HOME is untouched
// ---------------------------------------------------------------------------

test('(a) install root set: the mirror is <root>/run/config-cache.json, and nothing lands under HOME', () => {
  const home = mktemp('ctm-config-path-insthome-');
  const root = path.join(home, 'inst');
  const dataDir = path.join(root, 'data');
  writeConfig(dataDir, DATA_CONFIG);

  withFreshServerConfig({ home, dataDir, installRoot: root }, (mod, logged) => {
    assert.equal(mod.CONFIG_DIR, path.resolve(dataDir), 'the module must resolve this test\'s data dir');
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
    assert.equal(skipLines(logged).length, 0, `an installer instance has a mirror, so it never skips: ${JSON.stringify(logged)}`);
  });

  const mirror = path.join(root, 'run', 'config-cache.json');
  assert.equal(fs.existsSync(mirror), true, 'the mirror must be written inside the install root');
  assert.equal(fs.statSync(mirror).mode & 0o777, 0o600, 'the mirror must be 0600');
  assert.deepEqual(JSON.parse(fs.readFileSync(mirror, 'utf8')), DATA_CONFIG);
  // `~/.memda` here is the HOME this install was started from -- the primary's. An installer
  // instance owns <root>, so it must not even create that directory.
  assert.equal(fs.existsSync(path.join(home, '.memda')), false, 'an installer instance must not create $HOME/.memda');

  // Fallback read: config.json unreadable => the same tokens come back from the install's own mirror.
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{ not json');
  withFreshServerConfig({ home, dataDir, installRoot: root }, (mod) => {
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG, 'the installer instance falls back to its own mirror');
  });
});

// ---------------------------------------------------------------------------
// (b) no install root, data dir elsewhere: the incident shape
// ---------------------------------------------------------------------------

test('(b) no install root, data dir elsewhere: no write, no read, nothing created under HOME', () => {
  const home = mktemp('ctm-config-path-noroot-home-');
  const dataDir = mktemp('ctm-config-path-noroot-data-');
  const homeCache = path.join(home, '.memda', 'config-cache.json');
  fs.mkdirSync(path.dirname(homeCache), { recursive: true });
  fs.writeFileSync(homeCache, HOME_CACHE, { mode: 0o600 });
  writeConfig(dataDir, DATA_CONFIG);
  const beforeBytes = fs.readFileSync(homeCache);
  const beforeStat = fs.statSync(homeCache);

  withFreshServerConfig({ home, dataDir }, (mod, logged) => {
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG, 'loadConfig must return its OWN data dir\'s config');
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
    assert.equal(mod.homeConfigCachePath(), null, 'the home mirror is not this install\'s cache');
    assert.equal(skipLines(logged).length, 1, `expected exactly one skip line, got: ${JSON.stringify(logged)}`);
  });

  assert.deepEqual(fs.readFileSync(homeCache), beforeBytes, 'the live install\'s mirror bytes changed');
  assert.equal(fs.statSync(homeCache).mtimeMs, beforeStat.mtimeMs, 'the live install\'s mirror mtime changed');

  // The same shape with no HOME install present at all: nothing may be created there.
  const bareHome = mktemp('ctm-config-path-bare-home-');
  const bareData = mktemp('ctm-config-path-bare-data-');
  writeConfig(bareData, DATA_CONFIG);
  withFreshServerConfig({ home: bareHome, dataDir: bareData }, (mod) => {
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
  });
  assert.equal(fs.existsSync(path.join(bareHome, '.memda')), false, '$HOME/.memda must not be created');

  // No read either: a corrupt config.json rethrows rather than adopting the HOME cache's tokens.
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{ not json');
  withFreshServerConfig({ home, dataDir }, (mod) => {
    let thrown = null;
    try {
      mod.loadConfig();
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, 'loadConfig must throw, not fall back to another install\'s cache');
    assert.doesNotMatch(String(thrown.message), /home-cache-token/, 'the HOME cache token leaked out');
  });
  assert.deepEqual(fs.readFileSync(homeCache), beforeBytes, 'the HOME cache must not be rewritten');
});

// ---------------------------------------------------------------------------
// (c) no install root, default data dir: the home mirror, exactly as before
// ---------------------------------------------------------------------------

test('(c) no install root, default data dir: <home>/.memda/config-cache.json, written 0600, used as fallback', () => {
  const home = mktemp('ctm-config-path-default-home-');
  const dataDir = path.join(home, '.memda', 'data'); // no override: the default under this HOME
  writeConfig(dataDir, DATA_CONFIG);
  const mirror = path.join(home, '.memda', 'config-cache.json');

  withFreshServerConfig({ home }, (mod, logged) => {
    assert.equal(mod.CONFIG_DIR, dataDir, 'with no override the data dir is $HOME/.memda/data');
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
    assert.equal(mod.homeConfigCachePath(), mirror);
    assert.equal(skipLines(logged).length, 0, 'the owning install logs no skip line');
  });

  assert.equal(fs.existsSync(mirror), true, 'the owning install writes its home mirror');
  assert.equal(fs.statSync(mirror).mode & 0o777, 0o600, 'the home mirror must be 0600');
  assert.deepEqual(JSON.parse(fs.readFileSync(mirror, 'utf8')), DATA_CONFIG);

  fs.writeFileSync(path.join(dataDir, 'config.json'), '{ not json');
  withFreshServerConfig({ home }, (mod) => {
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG, 'the owning install still falls back to its home mirror');
  });
});

// ---------------------------------------------------------------------------
// (d) both rules apply: the install root wins
// ---------------------------------------------------------------------------

test('(d) install root set AND a data dir outside it: the install-root rule wins (the installer sets both)', () => {
  // The sharpest form of the overlap: the data dir IS this home's default data dir (so rule 2 would
  // answer with the home mirror) while an install root is set. Rule 1 wins, because the installer
  // sets both -- the root is the instance's OWN place, the HOME is only the HOME it happened to be
  // started from (a `sudo`-less service manager, a shell that exported a different HOME, a test that
  // reuses the real one), and the home mirror belongs to whichever install owns that HOME.
  const home = mktemp('ctm-config-path-both-home-');
  const root = path.join(home, 'inst-elsewhere');
  const dataDir = path.join(home, '.memda', 'data');
  writeConfig(dataDir, DATA_CONFIG);
  const homeMirror = path.join(home, '.memda', 'config-cache.json');

  withFreshServerConfig({ home, dataDir, installRoot: root }, (mod, logged) => {
    assert.equal(mod.homeConfigCachePath(), homeMirror, 'rule 2 alone would have picked the home mirror');
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
    assert.equal(skipLines(logged).length, 0);
  });

  assert.equal(fs.existsSync(path.join(root, 'run', 'config-cache.json')), true,
    'the install-root rule must win even though the data dir is this home\'s default');
  assert.equal(fs.existsSync(homeMirror), false,
    'the home mirror must stay untouched: it belongs to the install that owns this HOME, not to this one');
});

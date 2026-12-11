'use strict';

// config-cache-scope: a server that inherits the real HOME but runs on another data
// directory must never write, read or mkdir the home install's `<home>/.memda/config-cache.json`
// mirror. A run that overwrites the live install's fallback copy with its
// own tokens is exactly the failure this file pins.
//
// server-config.js resolves CONFIG_DIR at require time, so every case here loads the module FRESH
// (require-cache eviction, the same technique tests/server-config.test.js uses for CTM_HOST) with
// HOME and CTM_DATA_DIR patched to temp paths, and restores the ambient env in a finally. Nothing
// in this file reads, writes or deletes a real home directory. Tokens are invented.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const serverConfigPath = path.resolve(__dirname, '../lib/server-config.js');

const HOME_CACHE = `${JSON.stringify({ token: 'home-cache-token-'.repeat(4) })}\n`;
const DATA_CONFIG = { token: 'data-dir-token-'.repeat(4), memdaToken: 'data-dir-memda-token-'.repeat(2) };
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

// `dataDir` is the data directory the module must resolve (undefined = no CTM_DATA_DIR override, so
// the default under `home`). Returns fn's value; the module is loaded with the patched env and its
// require-cache entry is dropped again afterwards, so no other file in this process can see it.
function withFreshServerConfig({ home, dataDir }, fn) {
  const saved = {
    HOME: process.env.HOME,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
  };
  const logged = [];
  const realConsoleError = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(' ')); };
  process.env.HOME = home;
  delete process.env.MEMDA_DATA_DIR;
  if (dataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[serverConfigPath];
  try {
    // eslint-disable-next-line global-require -- the cache eviction above is the point: the module
    // must re-run its require-time CONFIG_DIR resolution under this case's env.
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
// the scoping rule, directly
// ---------------------------------------------------------------------------

test('homeConfigCachePath() names the mirror only when the data dir IS this home\'s default', () => {
  const { homeConfigCachePath } = require('../lib/server-config.js');
  const home = '/tmp/scope-home-fixture';
  assert.equal(homeConfigCachePath({ dataDir: path.join(home, '.memda', 'data'), homeDir: home }),
    path.join(home, '.memda', 'config-cache.json'));
  // Another data directory: no mirror at all, never a path into this home.
  assert.equal(homeConfigCachePath({ dataDir: '/tmp/scope-other-data', homeDir: home }), null);
  // A home reached only through env (homeDir unset/empty) is still honoured.
  assert.equal(homeConfigCachePath({ dataDir: path.join(home, '.memda', 'data'), homeDir: '', env: { HOME: home } }),
    path.join(home, '.memda', 'config-cache.json'));
});

// ---------------------------------------------------------------------------
// data directory elsewhere: never write, never read, never mkdir $HOME/.memda
// ---------------------------------------------------------------------------

test('data dir elsewhere: the home mirror is byte-, mtime- and mode-identical after loadConfig', () => {
  const home = mktemp('ctm-config-scope-home-');
  const dataDir = mktemp('ctm-config-scope-data-');
  const cachePath = path.join(home, '.memda', 'config-cache.json');
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, HOME_CACHE, { mode: 0o600 });
  writeConfig(dataDir, DATA_CONFIG);

  const beforeBytes = fs.readFileSync(cachePath);
  const beforeStat = fs.statSync(cachePath);

  withFreshServerConfig({ home, dataDir }, (mod, logged) => {
    assert.equal(mod.CONFIG_DIR, path.resolve(dataDir), 'the module must resolve this test\'s data dir');
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG, 'loadConfig must return its OWN data dir\'s config');
    // A second call must not log a second skip line (once per process).
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
    assert.equal(mod.homeConfigCachePath(), null, 'the home mirror is not this install\'s cache');
    assert.equal(skipLines(logged).length, 1, `expected exactly one skip line, got: ${JSON.stringify(logged)}`);
  });

  assert.deepEqual(fs.readFileSync(cachePath), beforeBytes, 'home cache bytes changed');
  const afterStat = fs.statSync(cachePath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'home cache mtime changed');
  assert.equal(afterStat.mode & 0o777, beforeStat.mode & 0o777, 'home cache mode changed');
});

test('data dir elsewhere: no $HOME/.memda is created', () => {
  const home = mktemp('ctm-config-scope-barehome-');
  const dataDir = mktemp('ctm-config-scope-baredata-');
  writeConfig(dataDir, DATA_CONFIG);

  withFreshServerConfig({ home, dataDir }, (mod) => {
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
  });

  assert.equal(fs.existsSync(path.join(home, '.memda')), false, '$HOME/.memda must not be created');
});

test('data dir elsewhere: a corrupt config.json rethrows instead of returning the home cache tokens', () => {
  const home = mktemp('ctm-config-scope-badhome-');
  const dataDir = mktemp('ctm-config-scope-baddata-');
  const cachePath = path.join(home, '.memda', 'config-cache.json');
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, HOME_CACHE, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{ not json');

  const before = fs.readFileSync(cachePath);
  withFreshServerConfig({ home, dataDir }, (mod) => {
    let thrown = null;
    try {
      mod.loadConfig();
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, 'loadConfig must throw, not fall back to the live install\'s cache');
    assert.doesNotMatch(String(thrown.message), /home-cache-token/, 'the home cache token leaked out');
  });

  assert.deepEqual(fs.readFileSync(cachePath), before, 'the home cache must not be rewritten');
});

// ---------------------------------------------------------------------------
// the normal install: behaviour unchanged
// ---------------------------------------------------------------------------

test('normal install: the mirror is written 0600 with the config, and used when config.json is corrupt', () => {
  const home = mktemp('ctm-config-scope-normalhome-');
  const dataDir = path.join(home, '.memda', 'data'); // no override: the default under this HOME
  writeConfig(dataDir, DATA_CONFIG);
  const cachePath = path.join(home, '.memda', 'config-cache.json');

  withFreshServerConfig({ home }, (mod, logged) => {
    assert.equal(mod.CONFIG_DIR, dataDir, 'with no override the data dir is $HOME/.memda/data');
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
    assert.equal(mod.homeConfigCachePath(), cachePath);
    assert.equal(skipLines(logged).length, 0, 'the owning install logs no skip line');
  });

  assert.equal(fs.existsSync(cachePath), true, 'the mirror must be written for the owning install');
  assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600, 'mirror must be 0600');
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')), DATA_CONFIG);

  // Corrupt config.json: the fallback is this install's own cache, so the same tokens come back.
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{ not json');
  withFreshServerConfig({ home }, (mod) => {
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG, 'the owning install still falls back to its mirror');
  });
});

// ---------------------------------------------------------------------------
// symlinks: a symlinked HOME is still the owner; a data dir reached through a link elsewhere is not
// ---------------------------------------------------------------------------

test('a HOME that is itself a symlink still owns its mirror (no override)', () => {
  const realHome = mktemp('ctm-config-scope-realhome-');
  const linkParent = mktemp('ctm-config-scope-homelink-');
  const home = path.join(linkParent, 'home-link');
  fs.symlinkSync(realHome, home);
  const dataDir = path.join(home, '.memda', 'data');
  writeConfig(dataDir, DATA_CONFIG);

  withFreshServerConfig({ home, dataDir: undefined }, (mod) => {
    assert.equal(mod.homeConfigCachePath(), path.join(home, '.memda', 'config-cache.json'));
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(realHome, '.memda', 'config-cache.json'), 'utf8')), DATA_CONFIG);
});

test('a data dir reached through a symlink elsewhere is treated as another install (safe side)', () => {
  const home = mktemp('ctm-config-scope-linkhome-');
  const dataDir = path.join(home, '.memda', 'data');
  writeConfig(dataDir, DATA_CONFIG);
  const linkParent = mktemp('ctm-config-scope-link-');
  const link = path.join(linkParent, 'data-link');
  fs.symlinkSync(dataDir, link);

  withFreshServerConfig({ home, dataDir: link }, (mod) => {
    assert.equal(mod.homeConfigCachePath(), null);
    assert.deepEqual(mod.loadConfig(), DATA_CONFIG);
  });
  assert.equal(fs.existsSync(path.join(home, '.memda', 'config-cache.json')), false,
    'no mirror is written for a data dir that only matches through a link');
});

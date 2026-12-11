'use strict';
// The generic gws account router (~/.memda/bin/gws) routes the real gws CLI to a
// connected account by injecting a fresh access token (GOOGLE_WORKSPACE_CLI_TOKEN),
// independent of gws's own keyring. Pin the routing/selection behavior so multi-account
// agent sessions can't silently regress back to the "auth_method: none" login loop.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROUTER = path.join(__dirname, '..', 'skills', '_bundled', 'gws-workspace', 'gws-router');

// Build a hermetic sandbox: fake HOME with a routing map + a fake setup.js that prints
// tokens + a fake real `gws` that echoes the routing env it received.
function sandbox(map) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-router-'));
  const home = path.join(dir, 'home');
  const data = path.join(home, '.memda', 'data');
  const memdaBin = path.join(home, '.memda', 'bin');
  const realBin = path.join(dir, 'realbin');
  for (const d of [data, memdaBin, realBin]) fs.mkdirSync(d, { recursive: true });

  fs.writeFileSync(path.join(data, 'gws-account-map.json'), JSON.stringify(map));

  // Fake setup.js: `node setup.js --print-token <email>` → JSON token.
  const fakeSetup = path.join(dir, 'fake-setup.js');
  fs.writeFileSync(fakeSetup,
    "const i=process.argv.indexOf('--print-token');" +
    "if(i>=0){const e=process.argv[i+1];" +
    "if(e&&e.indexOf('fail')<0){process.stdout.write(JSON.stringify({access_token:'TOK-'+e,expires_at:9999999999}));process.exit(0);}" +
    "console.error('no_usable_token');process.exit(1);}" +
    "process.exit(0);");
  fs.writeFileSync(path.join(data, 'gws-setup-path'), fakeSetup);

  // Fake real gws on PATH: echo the routing env.
  const fakeGws = path.join(realBin, 'gws');
  fs.writeFileSync(fakeGws,
    '#!/usr/bin/env bash\n' +
    'echo "TOKEN=${GOOGLE_WORKSPACE_CLI_TOKEN:-<unset>}"\n' +
    'echo "CONFIG_DIR=${GOOGLE_WORKSPACE_CLI_CONFIG_DIR:-<unset>}"\n' +
    'echo "BACKEND=${GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND:-<unset>}"\n' +
    'echo "ARGS=$*"\n');
  fs.chmodSync(fakeGws, 0o755);

  // Wrapper installed ahead of the real gws on PATH.
  fs.copyFileSync(ROUTER, path.join(memdaBin, 'gws'));
  fs.chmodSync(path.join(memdaBin, 'gws'), 0o755);

  return { dir, home, memdaBin, realBin };
}

function runGws(box, extraEnv, args) {
  const nodeDir = path.dirname(process.execPath); // wrapper shells out to `node`
  const env = {
    HOME: box.home,
    PATH: `${box.memdaBin}:${box.realBin}:${nodeDir}:/usr/bin:/bin`,
    ...(extraEnv || {}),
  };
  // Clean any inherited gws env so assertions are deterministic.
  delete env.GOOGLE_WORKSPACE_CLI_TOKEN;
  delete env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR;
  delete env.GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND;
  Object.assign(env, extraEnv || {});
  const out = execFileSync(path.join(box.memdaBin, 'gws'), args || ['gmail', 'x'], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out;
}

function runGwsResult(box, extraEnv, args) {
  const nodeDir = path.dirname(process.execPath);
  const env = {
    HOME: box.home,
    PATH: `${box.memdaBin}:${box.realBin}:${nodeDir}:/usr/bin:/bin`,
    ...(extraEnv || {}),
  };
  delete env.GOOGLE_WORKSPACE_CLI_TOKEN;
  delete env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR;
  delete env.GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND;
  Object.assign(env, extraEnv || {});
  return spawnSync(path.join(box.memdaBin, 'gws'), args || ['gmail', 'x'], {
    env,
    encoding: 'utf8',
  });
}

const MAP = {
  version: 1,
  default: 'me@personal.example.com',
  accounts: {
    'me@personal.example.com': { configDir: '/cfg/personal', keyringBackend: 'file' },
    'me@work.example.com': { configDir: '/cfg/work', keyringBackend: 'file' },
  },
};

test('bare gws routes to the default account via token injection', () => {
  const box = sandbox(MAP);
  try {
    const out = runGws(box, {}, ['gmail', 'foo']);
    assert.match(out, /TOKEN=TOK-me@personal\.example\.com/);
    assert.match(out, /CONFIG_DIR=\/cfg\/personal/);
    assert.match(out, /ARGS=gmail foo/);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

test('GWS_ACCOUNT selects a specific connected account', () => {
  const box = sandbox(MAP);
  try {
    const out = runGws(box, { GWS_ACCOUNT: 'me@work.example.com' }, ['gmail']);
    assert.match(out, /TOKEN=TOK-me@work\.example\.com/);
    assert.match(out, /CONFIG_DIR=\/cfg\/work/);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

test('unknown GWS_ACCOUNT fails loudly with the connected roster', () => {
  const box = sandbox(MAP);
  try {
    const result = runGwsResult(box, { GWS_ACCOUNT: 'nobody@x.example.com' }, ['gmail']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /\[gws-router\] ERROR/);
    assert.match(result.stderr, /me@personal\.example\.com/);
    assert.match(result.stderr, /me@work\.example\.com/);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

test('token fetch failure falls back to config-dir + keyring routing', () => {
  const box = sandbox({ version: 1, default: 'fail@x.example.com', accounts: { 'fail@x.example.com': { configDir: '/cfg/fail', keyringBackend: 'file' } } });
  try {
    const result = runGwsResult(box, {}, ['gmail']);
    assert.match(result.stdout, /TOKEN=<unset>/);            // token print failed
    assert.match(result.stdout, /CONFIG_DIR=\/cfg\/fail/);   // fell back to config dir
    assert.match(result.stdout, /BACKEND=file/);
    assert.match(result.stderr, /WARNING: token routing unavailable.*WRONG account/);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

test('empty map is a clean passthrough (non-Memda users unaffected)', () => {
  const box = sandbox({ version: 1, default: null, accounts: {} });
  try {
    const out = runGws(box, {}, ['gmail']);
    assert.match(out, /TOKEN=<unset>/);
    assert.match(out, /CONFIG_DIR=<unset>/);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

test('cached token is reused without re-invoking setup (cache write + read)', () => {
  const box = sandbox(MAP);
  try {
    runGws(box, {}, ['gmail']); // populates cache
    const cache = JSON.parse(fs.readFileSync(path.join(box.home, '.memda', 'data', 'gws-token-cache.json'), 'utf8'));
    assert.strictEqual(cache['me@personal.example.com'].token, 'TOK-me@personal.example.com');
    assert.ok(cache['me@personal.example.com'].exp > 0);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

test('warm cache routes from a read-only data directory', () => {
  const box = sandbox(MAP);
  try {
    const data = path.join(box.home, '.memda', 'data');
    fs.writeFileSync(path.join(data, 'gws-token-cache.json'), JSON.stringify({
      'me@personal.example.com': { token: 'WARM-TOKEN', exp: Math.floor(Date.now() / 1000) + 3600 },
    }), { mode: 0o400 });
    fs.chmodSync(data, 0o500);
    const result = runGwsResult(box, {}, ['gmail']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /TOKEN=WARM-TOKEN/);
    assert.match(result.stderr, /\[gws\] → me@personal\.example\.com/);
  } finally {
    fs.chmodSync(path.join(box.home, '.memda', 'data'), 0o700);
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('--memda-whoami reports the selected identity and routing tier', () => {
  const box = sandbox(MAP);
  try {
    const result = runGwsResult(box, { GWS_ACCOUNT: 'me@work.example.com' }, ['--memda-whoami']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /me@work\.example\.com/);
    assert.match(result.stdout, /refresh|cache|config/i);
    assert.doesNotMatch(result.stdout, /ARGS=/, 'inspection does not exec the real gws');
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

// Wrapper detection is org-agnostic: core ships no rules; the account map's
// `wrapperDeny` (written from plugin-registered api.cliWrappers rules) or
// $MEMDA_GWS_WRAPPER_DENY marks a PATH `gws` as another wrapper to skip.
test('wrapperDeny rules skip a wrapper gws ahead of the real CLI; no rules -> first gws wins', () => {
  const box = sandbox({ ...MAP, wrapperDeny: [{ siblingFile: '_acme_wrapper.py' }] });
  try {
    const wrapBin = path.join(box.dir, 'acme-wrapper-bin');
    fs.mkdirSync(wrapBin, { recursive: true });
    fs.writeFileSync(path.join(wrapBin, 'gws'), '#!/bin/sh\necho WRAPPER\n');
    fs.chmodSync(path.join(wrapBin, 'gws'), 0o755);
    fs.writeFileSync(path.join(wrapBin, '_acme_wrapper.py'), '');
    const nodeDir = path.dirname(process.execPath);
    const run = (extraEnv) => execFileSync(path.join(box.memdaBin, 'gws'), ['gmail', 'x'], {
      env: { HOME: box.home, PATH: `${box.memdaBin}:${wrapBin}:${box.realBin}:${nodeDir}:/usr/bin:/bin`, ...extraEnv },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.match(run({}), /ARGS=gmail x/, 'map rule skips the wrapper and reaches the real gws');
    fs.writeFileSync(path.join(box.home, '.memda', 'data', 'gws-account-map.json'), JSON.stringify(MAP));
    assert.match(run({}), /WRAPPER/, 'with no rule the wrapper looks like the real CLI');
    assert.match(run({ MEMDA_GWS_WRAPPER_DENY: JSON.stringify([{ pathContains: 'acme-wrapper-bin' }]) }), /ARGS=gmail x/);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

// ── Installer-rooted gws routing (MEMDA_INSTALL_ROOT) vs the primary's ~/.memda layout ──────────
// MEMDA_DATA_DIR / CTM_DATA_DIR never move anything: only MEMDA_INSTALL_ROOT (installer) does.
const { spawnSync: _g1Spawn } = require('node:child_process');
const { resolveGwsPaths } = require('@memda/shared/gws-paths');
const SETUP = path.join(__dirname, '..', 'skills', '_bundled', 'gws-workspace', 'setup.js');
function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
function runSetup(env, body) {
  const out = _g1Spawn(process.execPath, ['-e', `const s = require(${JSON.stringify(SETUP)}); ${body}`], { env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return { result: JSON.parse(out.stdout.trim().split('\n').pop()), stderr: out.stderr };
}
function seedPrimary(home) {
  const primaryData = path.join(home, '.memda', 'data');
  const primaryBin = path.join(home, '.memda', 'bin');
  fs.mkdirSync(primaryData, { recursive: true });
  fs.mkdirSync(primaryBin, { recursive: true });
  const seeded = {
    [path.join(primaryData, 'gws-account-map.json')]: '{"version":1,"default":"a@x","accounts":{"a@x":{}}}',
    [path.join(primaryData, 'gws-setup-path')]: '/primary/checkout/setup.js',
    [path.join(primaryData, 'gws-token-cache.json')]: '{"a@x":{"token":"T","exp":1}}',
    [path.join(primaryBin, 'gws')]: '#!/bin/sh\n# Generic gws account router (older primary body)\n',
  };
  for (const [file, body] of Object.entries(seeded)) fs.writeFileSync(file, body);
  return seeded;
}

test('resolver: primary (no MEMDA_INSTALL_ROOT) is the historical ~/.memda layout, whatever the data dir env says', () => {
  for (const env of [{}, { MEMDA_DATA_DIR: '/migrated/data', CTM_DATA_DIR: '/migrated/data' }]) {
    const r = resolveGwsPaths({ env, homeDir: '/h' });
    assert.equal(r.mapFile, '/h/.memda/data/gws-account-map.json');
    assert.equal(r.setupPathFile, '/h/.memda/data/gws-setup-path');
    assert.equal(r.tokenCacheFile, '/h/.memda/data/gws-token-cache.json');
    assert.equal(r.routerBin, '/h/.memda/bin/gws');
    assert.equal(r.binDir, '/h/.memda/bin');
    assert.equal(r.sidecarFile, null);
  }
});

test('resolver: MEMDA_INSTALL_ROOT roots state in <root>/gws and the wrapper (+ sidecar) in <root>/bin', () => {
  const r = resolveGwsPaths({ env: { MEMDA_INSTALL_ROOT: '/inst', MEMDA_DATA_DIR: '/elsewhere/data' }, homeDir: '/h' });
  assert.equal(r.mapFile, '/inst/gws/gws-account-map.json');
  assert.equal(r.setupPathFile, '/inst/gws/gws-setup-path');
  assert.equal(r.tokenCacheFile, '/inst/gws/gws-token-cache.json');
  assert.equal(r.routerBin, '/inst/bin/gws');
  assert.equal(r.sidecarFile, '/inst/bin/gws.state-dir');
});

test('installer instance with a custom data dir: wrapper + sidecar in <root>/bin, state in <root>/gws, primary files byte-identical', () => {
  const home = tmp('gws-r8-home-');
  const root = tmp('gws-r8-root-');
  const seeded = seedPrimary(home);
  const env = { PATH: process.env.PATH, HOME: home, MEMDA_INSTALL_ROOT: root, MEMDA_DATA_DIR: path.join(home, 'custom-memda-data'), MEMDA_MCP_AUTO_CONFIG: '0' };
  const { result } = runSetup(env, 'const r = s.installGwsRouter(); const m = s.writeAccountRoutingMap(); console.log(JSON.stringify({ dest: r.dest, installed: r.installed, file: m.file }));');
  assert.equal(result.installed, true);
  assert.equal(result.dest, path.join(root, 'bin', 'gws'));
  assert.equal(result.file, path.join(root, 'gws', 'gws-account-map.json'));
  assert.equal(fs.readFileSync(path.join(root, 'bin', 'gws.state-dir'), 'utf8'), `${path.join(root, 'gws')}\n`);
  assert.ok(fs.existsSync(path.join(root, 'gws', 'gws-setup-path')));
  assert.equal(fs.existsSync(path.join(home, 'custom-memda-data')), false, 'the custom data dir is not used for gws');
  for (const [file, body] of Object.entries(seeded)) assert.equal(fs.readFileSync(file, 'utf8'), body, file);
});

test('primary with a non-default MEMDA_DATA_DIR keeps the legacy gws paths and writes no sidecar', () => {
  const home = tmp('gws-r8-phome-');
  fs.mkdirSync(path.join(home, '.memda', 'bin'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, MEMDA_DATA_DIR: path.join(home, 'migrated'), CTM_DATA_DIR: path.join(home, 'migrated'), MEMDA_MCP_AUTO_CONFIG: '0' };
  const { result } = runSetup(env, 'const r = s.installGwsRouter(); const m = s.writeAccountRoutingMap(); console.log(JSON.stringify({ dest: r.dest, file: m.file }));');
  assert.equal(result.dest, path.join(home, '.memda', 'bin', 'gws'));
  assert.equal(result.file, path.join(home, '.memda', 'data', 'gws-account-map.json'));
  assert.equal(fs.existsSync(path.join(home, '.memda', 'bin', 'gws.state-dir')), false);
  assert.equal(fs.existsSync(path.join(home, 'migrated')), false);
});

test('installGwsRouter never overwrites a gws that lacks the Memda marker (primary and installer destinations)', () => {
  const home = tmp('gws-r8-foreign-home-');
  const root = tmp('gws-r8-foreign-root-');
  const userGws = '#!/bin/sh\necho my own gws\n';
  fs.mkdirSync(path.join(home, '.memda', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.memda', 'bin', 'gws'), userGws);
  fs.writeFileSync(path.join(root, 'bin', 'gws'), userGws);
  const base = { PATH: process.env.PATH, HOME: home, MEMDA_MCP_AUTO_CONFIG: '0' };
  for (const env of [base, { ...base, MEMDA_INSTALL_ROOT: root }]) {
    const { result, stderr } = runSetup(env, 'const a = s.installGwsRouter(); const b = s.installGwsRouter(); console.log(JSON.stringify({ a, b }));');
    assert.equal(result.a.installed, false);
    assert.equal(result.a.skipped, 'foreign-gws');
    assert.equal((stderr.match(/not Memda's gws wrapper/g) || []).length, 1, 'logged once');
  }
  assert.equal(fs.readFileSync(path.join(home, '.memda', 'bin', 'gws'), 'utf8'), userGws);
  assert.equal(fs.readFileSync(path.join(root, 'bin', 'gws'), 'utf8'), userGws);
  assert.equal(fs.existsSync(path.join(root, 'bin', 'gws.state-dir')), false);
});

// Fake setup for the wrapper cases: --write-routing-map publishes into $MEMDA_GWS_STATE_DIR (the state dir the
// wrapper read from its sidecar); --print-token returns a token.
function writeFakeSetup(file) {
  fs.writeFileSync(file, `
    const fs = require('fs'), path = require('path');
    const a = process.argv;
    if (a.includes('--write-routing-map')) {
      fs.mkdirSync(process.env.MEMDA_GWS_STATE_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.MEMDA_GWS_STATE_DIR, 'gws-account-map.json'), JSON.stringify({ version: 1, default: 'inst@x', accounts: { 'inst@x': { configDir: '/x' } } }));
      process.exit(0);
    }
    const i = a.indexOf('--print-token');
    if (i >= 0) { process.stdout.write(JSON.stringify({ access_token: 'TOK-' + a[i + 1], expires_at: 9999999999 })); process.exit(0); }
  `);
}

test('wrapper called through a symlink reads the sidecar beside the REAL file and rebuilds ITS state dir, never the primary\'s', () => {
  const home = tmp('gws-r8-wrap-home-');
  const inst = tmp('gws-r8-wrap-inst-');
  const primaryData = path.join(home, '.memda', 'data');
  fs.mkdirSync(primaryData, { recursive: true });
  fs.writeFileSync(path.join(primaryData, 'gws-account-map.json'), JSON.stringify({ version: 1, default: 'primary@x', accounts: { 'primary@x': {} } }));
  fs.writeFileSync(path.join(primaryData, 'gws-token-cache.json'), JSON.stringify({ 'primary@x': { token: 'PRIMARY', exp: 0 } }));

  const bin = path.join(inst, 'bin');
  const state = path.join(inst, 'gws');
  const realBin = path.join(inst, 'realbin');
  const linkDir = path.join(inst, 'links');
  for (const d of [bin, state, realBin, linkDir]) fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(ROUTER, path.join(bin, 'gws'));
  fs.chmodSync(path.join(bin, 'gws'), 0o755);
  fs.writeFileSync(path.join(bin, 'gws.state-dir'), `${state}\n`);
  fs.symlinkSync(path.join(bin, 'gws'), path.join(linkDir, 'gws'));
  fs.writeFileSync(path.join(realBin, 'gws'), '#!/usr/bin/env bash\necho "TOKEN=${GOOGLE_WORKSPACE_CLI_TOKEN:-<unset>}"\n', { mode: 0o755 });
  const fakeSetup = path.join(inst, 'fake-setup.js');
  writeFakeSetup(fakeSetup);
  fs.writeFileSync(path.join(state, 'gws-setup-path'), fakeSetup);

  const env = { HOME: home, PATH: `${realBin}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
  const out = execFileSync(path.join(linkDir, 'gws'), ['x'], { env, encoding: 'utf8' });
  assert.match(out, /TOKEN=TOK-inst@x/);
  assert.ok(fs.existsSync(path.join(state, 'gws-account-map.json')));
  assert.ok(fs.existsSync(path.join(state, 'gws-token-cache.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(primaryData, 'gws-token-cache.json'), 'utf8'))['primary@x'].token, 'PRIMARY');
  assert.equal(fs.existsSync(path.join(primaryData, 'gws-setup-path')), false);
});

test('wrapper with no sidecar uses ~/.memda/data even when a sibling ../data exists', () => {
  const home = tmp('gws-r8-nosc-home-');
  const inst = tmp('gws-r8-nosc-inst-');
  const primaryData = path.join(home, '.memda', 'data');
  const decoy = path.join(inst, 'data');
  const bin = path.join(inst, 'bin');
  const realBin = path.join(inst, 'realbin');
  for (const d of [primaryData, decoy, bin, realBin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(primaryData, 'gws-account-map.json'), JSON.stringify({ version: 1, default: 'primary@x', accounts: { 'primary@x': { configDir: '/p' } } }));
  fs.writeFileSync(path.join(decoy, 'gws-account-map.json'), JSON.stringify({ version: 1, default: 'decoy@x', accounts: { 'decoy@x': { configDir: '/d' } } }));
  fs.copyFileSync(ROUTER, path.join(bin, 'gws'));
  fs.chmodSync(path.join(bin, 'gws'), 0o755);
  fs.writeFileSync(path.join(realBin, 'gws'), '#!/usr/bin/env bash\necho "CFG=${GOOGLE_WORKSPACE_CLI_CONFIG_DIR:-<unset>} TOKEN=${GOOGLE_WORKSPACE_CLI_TOKEN:-<unset>}"\n', { mode: 0o755 });
  const fakeSetup = path.join(inst, 'fake-setup.js');
  fs.writeFileSync(fakeSetup, "const a = process.argv; const i = a.indexOf('--print-token'); if (i >= 0) process.stdout.write(JSON.stringify({ access_token: 'TOK-' + a[i + 1], expires_at: 9999999999 }));");
  fs.writeFileSync(path.join(primaryData, 'gws-setup-path'), fakeSetup);
  const env = { HOME: home, PATH: `${bin}:${realBin}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
  const out = execFileSync(path.join(bin, 'gws'), ['x'], { env, encoding: 'utf8' });
  assert.match(out, /TOKEN=TOK-primary@x/);
  assert.doesNotMatch(out, /decoy/);
});

// A `gws` ahead of the real CLI that is another wrapper (it calls back into gws) must be
// skipped when a plugin-registered rule names it (map.wrapperDeny, written by setup.js).
test('a wrapperDeny rule skips another wrapper and routes to the real CLI', () => {
  const box = sandbox({ ...MAP, wrapperDeny: [{ siblingFile: '_wrapper_marker.py' }] });
  const otherBin = path.join(box.dir, 'otherbin');
  fs.mkdirSync(otherBin);
  fs.writeFileSync(path.join(otherBin, 'gws'), '#!/usr/bin/env bash\necho OTHER-WRAPPER\nexit 3\n');
  fs.chmodSync(path.join(otherBin, 'gws'), 0o755);
  fs.writeFileSync(path.join(otherBin, '_wrapper_marker.py'), '');
  const r = runGwsResult(box, { PATH: `${box.memdaBin}:${otherBin}:${box.realBin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /TOKEN=TOK-me@personal\.example\.com/);
  assert.doesNotMatch(r.stdout, /OTHER-WRAPPER/);
});

// With no rule for it (e.g. a map written before the plugin's rules existed), the bouncing
// wrapper looks like the real CLI. The router must still stop on the second re-entry
// instead of fork-bombing gws -> wrapper -> gws.
test('an unrecognised bouncing wrapper is stopped by the depth backstop', () => {
  const box = sandbox(MAP);
  fs.writeFileSync(path.join(box.realBin, 'gws'), `#!/usr/bin/env bash\nexec "${path.join(box.memdaBin, 'gws')}" "$@"\n`);
  fs.chmodSync(path.join(box.realBin, 'gws'), 0o755);
  const r = spawnSync(path.join(box.memdaBin, 'gws'), ['gmail', 'x'], {
    env: { HOME: box.home, PATH: `${box.memdaBin}:${box.realBin}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(r.error, undefined, 'the router must terminate on its own');
  assert.equal(r.status, 127, r.stdout + r.stderr);
  assert.match(r.stderr, /recursion guard/);
});

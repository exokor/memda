'use strict';
// The gws routing paths have ONE resolver (packages/shared/gws-paths.js), the python wrapper reads a `gws.state-dir`
// sidecar next to its real path and hands the state dir to the setup script it spawns, and the boot-time
// installer (skills/_bundled/gws-workspace/setup.js) writes that sidecar for a wrapper it OWNS.
//
// Three contracts pinned here:
//   1. resolveGwsPaths precedence: a handed MEMDA_GWS_STATE_DIR > MEMDA_INSTALL_ROOT > the ~/.memda default.
//      MEMDA_DATA_DIR / CTM_DATA_DIR never move gws routing (a migrated primary keeps ~/.memda).
//   2. the wrapper: sidecar names the state dir -> setup is spawned with MEMDA_GWS_STATE_DIR=<that dir>;
//      no sidecar / non-absolute sidecar -> the historical ~/.memda/data, with no handoff.
//   3. the writer: an installer-made instance gets <root>/bin/gws.state-dir naming <root>/gws, atomically and
//      only when the content changes; a wrapper that lacks Memda's marker is left alone and gets no sidecar.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ROUTER = path.join(ROOT, 'skills', '_bundled', 'gws-workspace', 'gws-router');
const SETUP = path.join(ROOT, 'skills', '_bundled', 'gws-workspace', 'setup.js');
const { resolveGwsPaths, SIDECAR_NAME } = require('@memda/shared/gws-paths');

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

// ── 1. the resolver ────────────────────────────────────────────────────────────────────────────────

test('resolver: no MEMDA_INSTALL_ROOT is the historical ~/.memda layout, whatever the data dir env says', () => {
  for (const env of [{}, { MEMDA_DATA_DIR: '/migrated/data', CTM_DATA_DIR: '/migrated/data' }]) {
    const r = resolveGwsPaths({ env, homeDir: '/h' });
    assert.equal(r.installRoot, null);
    assert.equal(r.mapFile, '/h/.memda/data/gws-account-map.json');
    assert.equal(r.setupPathFile, '/h/.memda/data/gws-setup-path');
    assert.equal(r.tokenCacheFile, '/h/.memda/data/gws-token-cache.json');
    assert.equal(r.binDir, '/h/.memda/bin');
    assert.equal(r.routerBin, '/h/.memda/bin/gws');
    assert.equal(r.sidecarFile, null);
  }
});

test('resolver: MEMDA_INSTALL_ROOT roots state in <root>/gws and the wrapper (+ sidecar) in <root>/bin', () => {
  const r = resolveGwsPaths({ env: { MEMDA_INSTALL_ROOT: '/inst', MEMDA_DATA_DIR: '/elsewhere/data' }, homeDir: '/h' });
  assert.equal(r.installRoot, '/inst');
  assert.equal(r.stateDir, '/inst/gws');
  assert.equal(r.mapFile, '/inst/gws/gws-account-map.json');
  assert.equal(r.setupPathFile, '/inst/gws/gws-setup-path');
  assert.equal(r.tokenCacheFile, '/inst/gws/gws-token-cache.json');
  assert.equal(r.routerBin, '/inst/bin/gws');
  assert.equal(r.sidecarFile, `/inst/bin/${SIDECAR_NAME}`);
  assert.equal(SIDECAR_NAME, 'gws.state-dir');
});

test('resolver: a handed MEMDA_GWS_STATE_DIR wins over the install root, and relative paths resolve', () => {
  const r = resolveGwsPaths({
    env: { MEMDA_INSTALL_ROOT: '/inst', MEMDA_GWS_STATE_DIR: '/handed/gws' },
    homeDir: '/h',
  });
  assert.equal(r.stateDir, '/handed/gws');
  assert.equal(r.mapFile, '/handed/gws/gws-account-map.json');
  assert.equal(r.tokenCacheFile, '/handed/gws/gws-token-cache.json');
  assert.equal(r.setupPathFile, '/handed/gws/gws-setup-path');
  // The wrapper/bin location still comes from the install root: only the state dir is handed.
  assert.equal(r.routerBin, '/inst/bin/gws');
  assert.equal(r.sidecarFile, `/inst/bin/${SIDECAR_NAME}`);

  const rel = resolveGwsPaths({ env: { MEMDA_GWS_STATE_DIR: 'relative/gws' }, homeDir: '/h' });
  assert.equal(rel.stateDir, path.resolve('relative/gws'));
});

test('resolver: home falls back to $HOME then os.homedir(), and installRoot normalizes', () => {
  const viaEnv = resolveGwsPaths({ env: { HOME: '/envhome' } });
  assert.equal(viaEnv.stateDir, '/envhome/.memda/data');
  const viaOs = resolveGwsPaths({ env: {} });
  assert.equal(viaOs.stateDir, path.join(os.homedir(), '.memda', 'data'));
  const trailing = resolveGwsPaths({ env: { MEMDA_INSTALL_ROOT: '/inst/../inst/' }, homeDir: '/h' });
  assert.equal(trailing.stateDir, '/inst/gws');
});

// ── 2. the wrapper: sidecar read -> MEMDA_GWS_STATE_DIR handoff ─────────────────────────────────────

// A hermetic install: <dir>/inst/bin/gws (a copy of the real wrapper) with a sidecar beside it, a fake real
// gws on PATH, and a stub setup script that records the env it was handed and publishes its map into
// $MEMDA_GWS_STATE_DIR (falling back to ~/.memda/data, which is what the wrapper means by "legacy").
//
// `sidecar` picks the case: 'own' = a sidecar naming <dir>/inst/gws; 'relative'/'blank' = a sidecar that is
// not an absolute path; 'none' = no sidecar. `expectedState` is the state dir the wrapper must publish into.
function wrapperSandbox(sidecar) {
  const dir = tmp('gws-paths-wrap-');
  const home = path.join(dir, 'home');
  const inst = path.join(dir, 'inst');
  const bin = path.join(inst, 'bin');
  const state = path.join(inst, 'gws');
  const legacy = path.join(home, '.memda', 'data');
  const realBin = path.join(dir, 'realbin');
  for (const d of [bin, state, legacy, realBin]) fs.mkdirSync(d, { recursive: true });

  fs.copyFileSync(ROUTER, path.join(bin, 'gws'));
  fs.chmodSync(path.join(bin, 'gws'), 0o755);
  if (sidecar === 'own') fs.writeFileSync(path.join(bin, SIDECAR_NAME), `${state}\n`);
  else if (sidecar === 'relative') fs.writeFileSync(path.join(bin, SIDECAR_NAME), 'relative/gws\n');
  else if (sidecar === 'blank') fs.writeFileSync(path.join(bin, SIDECAR_NAME), '\n');
  const expectedState = sidecar === 'own' ? state : legacy;

  fs.writeFileSync(path.join(realBin, 'gws'),
    '#!/usr/bin/env bash\necho "TOKEN=${GOOGLE_WORKSPACE_CLI_TOKEN:-<unset>}"\n', { mode: 0o755 });

  const record = path.join(dir, 'handoff.jsonl');
  const stub = path.join(dir, 'stub-setup.js');
  fs.writeFileSync(stub, `
    const fs = require('fs'), path = require('path');
    const handed = process.env.MEMDA_GWS_STATE_DIR || null;
    const target = handed || path.join(process.env.HOME, '.memda', 'data');
    fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), handed, target }) + '\\n');
    const i = process.argv.indexOf('--print-token');
    if (i >= 0) {
      process.stdout.write(JSON.stringify({ access_token: 'TOK-' + process.argv[i + 1], expires_at: 9999999999 }));
      process.exit(0);
    }
    if (process.argv.includes('--write-routing-map')) {
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'gws-account-map.json'),
        JSON.stringify({ version: 1, default: 'inst@x', accounts: { 'inst@x': { configDir: '/x' } } }));
    }
  `);
  // The wrapper finds the setup script through the gws-setup-path hint in ITS state dir.
  fs.writeFileSync(path.join(expectedState, 'gws-setup-path'), stub);

  return { dir, home, bin, state, legacy, realBin, record, stub, expectedState };
}

function runWrapper(box, wrapperPath, extraEnv) {
  const env = {
    HOME: box.home,
    PATH: `${box.realBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    ...(extraEnv || {}),
  };
  return execFileSync(wrapperPath || path.join(box.bin, 'gws'), ['gmail', 'x'], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function handoffs(box) {
  return fs.readFileSync(box.record, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

test('wrapper: the sidecar next to the wrapper names the state dir it hands to setup, never the primary\'s', () => {
  const box = wrapperSandbox('own');
  try {
    const out = runWrapper(box);
    assert.match(out, /TOKEN=TOK-inst@x/);
    // The wrapper published into the sidecar's state dir...
    assert.ok(fs.existsSync(path.join(box.state, 'gws-account-map.json')));
    assert.ok(fs.existsSync(path.join(box.state, 'gws-token-cache.json')));
    // ...and never into the primary's ~/.memda/data.
    assert.equal(fs.existsSync(path.join(box.legacy, 'gws-account-map.json')), false);
    assert.equal(fs.existsSync(path.join(box.legacy, 'gws-token-cache.json')), false);
    // Every setup invocation was handed MEMDA_GWS_STATE_DIR pointing at the sidecar's state dir.
    const calls = handoffs(box);
    assert.ok(calls.length >= 2, `expected --write-routing-map and --print-token, got ${JSON.stringify(calls)}`);
    for (const call of calls) assert.equal(call.handed, box.state);
    assert.ok(calls.some((c) => c.argv.includes('--write-routing-map')));
    assert.ok(calls.some((c) => c.argv.includes('--print-token')));
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

test('wrapper: no sidecar (or a non-absolute one) falls back to ~/.memda/data with no handoff', () => {
  for (const sidecar of ['none', 'relative', 'blank']) {
    const box = wrapperSandbox(sidecar);
    try {
      const out = runWrapper(box);
      assert.match(out, /TOKEN=TOK-inst@x/, `sidecar=${sidecar}`);
      assert.ok(fs.existsSync(path.join(box.legacy, 'gws-account-map.json')), `sidecar=${sidecar}`);
      assert.equal(fs.existsSync(path.join(box.state, 'gws-account-map.json')), false);
      for (const call of handoffs(box)) assert.equal(call.handed, null, `sidecar=${sidecar}`);
    } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
  }
});

test('wrapper: a symlinked gws reads the sidecar beside the REAL file', () => {
  const box = wrapperSandbox('own');
  try {
    const linkDir = path.join(box.dir, 'links');
    fs.mkdirSync(linkDir, { recursive: true });
    const link = path.join(linkDir, 'gws');
    fs.symlinkSync(path.join(box.bin, 'gws'), link);
    const out = runWrapper(box, link);
    assert.match(out, /TOKEN=TOK-inst@x/);
    assert.ok(fs.existsSync(path.join(box.state, 'gws-account-map.json')));
    for (const call of handoffs(box)) assert.equal(call.handed, box.state);
  } finally { fs.rmSync(box.dir, { recursive: true, force: true }); }
});

// ── 3. the writer: installGwsRouter writes the sidecar only for a wrapper it owns ───────────────────

function runSetup(env, body) {
  const out = spawnSync(process.execPath, ['-e', `const s = require(${JSON.stringify(SETUP)}); ${body}`], {
    env, encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stderr);
  return { result: JSON.parse(out.stdout.trim().split('\n').pop()), stderr: out.stderr };
}

test('writer: an installer-made instance gets bin/gws + gws.state-dir naming <root>/gws, primary files untouched', () => {
  const home = tmp('gws-paths-w-home-');
  const root = tmp('gws-paths-w-root-');
  const primaryData = path.join(home, '.memda', 'data');
  const primaryBin = path.join(home, '.memda', 'bin');
  fs.mkdirSync(primaryData, { recursive: true });
  fs.mkdirSync(primaryBin, { recursive: true });
  const seeded = {
    [path.join(primaryData, 'gws-account-map.json')]: '{"version":1,"default":"primary@x","accounts":{"primary@x":{}}}',
    [path.join(primaryData, 'gws-setup-path')]: '/primary/checkout/setup.js',
    [path.join(primaryBin, 'gws')]: '#!/bin/sh\n# Generic gws account router (older primary body)\n',
  };
  for (const [file, body] of Object.entries(seeded)) fs.writeFileSync(file, body);

  const env = { PATH: process.env.PATH, HOME: home, MEMDA_INSTALL_ROOT: root, MEMDA_MCP_AUTO_CONFIG: '0' };
  const { result } = runSetup(env, 'const r = s.installGwsRouter(); console.log(JSON.stringify(r));');
  assert.equal(result.installed, true);
  assert.equal(result.dest, path.join(root, 'bin', 'gws'));
  assert.equal(fs.readFileSync(path.join(root, 'bin', 'gws'), 'utf8'), fs.readFileSync(ROUTER, 'utf8'));
  assert.equal(fs.readFileSync(path.join(root, 'bin', SIDECAR_NAME), 'utf8'), `${path.join(root, 'gws')}\n`);
  // The instance's routing map + hint land in <root>/gws, never the primary's ~/.memda/data.
  const mapRes = runSetup(env, 'const m = s.writeAccountRoutingMap(); console.log(JSON.stringify({ file: m.file }));');
  assert.equal(mapRes.result.file, path.join(root, 'gws', 'gws-account-map.json'));
  assert.ok(fs.existsSync(path.join(root, 'gws', 'gws-setup-path')));
  for (const [file, body] of Object.entries(seeded)) assert.equal(fs.readFileSync(file, 'utf8'), body, file);
  assert.equal(fs.existsSync(path.join(primaryBin, SIDECAR_NAME)), false);
});

test('writer: an existing gws without Memda\'s marker is left untouched and gets no sidecar', () => {
  const home = tmp('gws-paths-f-home-');
  const root = tmp('gws-paths-f-root-');
  const foreign = '#!/bin/sh\necho "someone elses gws"\n';
  for (const bin of [path.join(home, '.memda', 'bin'), path.join(root, 'bin')]) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'gws'), foreign);
  }
  const base = { PATH: process.env.PATH, HOME: home, MEMDA_MCP_AUTO_CONFIG: '0' };
  for (const env of [base, { ...base, MEMDA_INSTALL_ROOT: root }]) {
    const { result, stderr } = runSetup(env, 'const a = s.installGwsRouter(); const b = s.installGwsRouter(); console.log(JSON.stringify({ a, b }));');
    assert.equal(result.a.installed, false);
    assert.equal(result.a.skipped, 'foreign-gws');
    assert.equal(result.b.skipped, 'foreign-gws');
    assert.equal((stderr.match(/not Memda's gws wrapper/g) || []).length, 1, 'warned once per process');
  }
  assert.equal(fs.readFileSync(path.join(home, '.memda', 'bin', 'gws'), 'utf8'), foreign);
  assert.equal(fs.readFileSync(path.join(root, 'bin', 'gws'), 'utf8'), foreign);
  assert.equal(fs.existsSync(path.join(root, 'bin', SIDECAR_NAME)), false);
});

test('writer: an unchanged sidecar is not rewritten; a wrong one is repaired atomically', () => {
  const home = tmp('gws-paths-r-home-');
  const root = tmp('gws-paths-r-root-');
  const sidecar = path.join(root, 'bin', SIDECAR_NAME);
  const env = { PATH: process.env.PATH, HOME: home, MEMDA_INSTALL_ROOT: root, MEMDA_MCP_AUTO_CONFIG: '0' };
  runSetup(env, 's.installGwsRouter(); console.log(JSON.stringify({ ok: true }));');
  const first = fs.statSync(sidecar, { bigint: true });
  runSetup(env, 's.installGwsRouter(); console.log(JSON.stringify({ ok: true }));');
  const second = fs.statSync(sidecar, { bigint: true });
  assert.equal(second.ino, first.ino, 'the identical sidecar is not replaced');
  assert.equal(second.mtimeNs, first.mtimeNs, 'the identical sidecar is not rewritten');

  fs.writeFileSync(sidecar, '/somewhere/else\n');
  runSetup(env, 's.installGwsRouter(); console.log(JSON.stringify({ ok: true }));');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), `${path.join(root, 'gws')}\n`);
  assert.deepEqual(fs.readdirSync(path.join(root, 'bin')).sort(), ['gws', SIDECAR_NAME], 'no temp file left behind');
});

test('writer: the primary (no MEMDA_INSTALL_ROOT) installs ~/.memda/bin/gws with no sidecar', () => {
  const home = tmp('gws-paths-p-home-');
  const env = { PATH: process.env.PATH, HOME: home, MEMDA_MCP_AUTO_CONFIG: '0' };
  const { result } = runSetup(env, 'const r = s.installGwsRouter(); console.log(JSON.stringify(r));');
  assert.equal(result.installed, true);
  assert.equal(result.dest, path.join(home, '.memda', 'bin', 'gws'));
  assert.equal(fs.existsSync(path.join(home, '.memda', 'bin', SIDECAR_NAME)), false);
});

test('writer: an explicit destination is not the wrapper the instance publishes, so no sidecar is written', () => {
  const home = tmp('gws-paths-t-home-');
  const root = tmp('gws-paths-t-root-');
  const other = path.join(tmp('gws-paths-t-other-'), 'bin', 'gws');
  const env = { PATH: process.env.PATH, HOME: home, MEMDA_INSTALL_ROOT: root, MEMDA_MCP_AUTO_CONFIG: '0' };
  const { result } = runSetup(env, `const r = s.installGwsRouter(${JSON.stringify(other)}); console.log(JSON.stringify(r));`);
  assert.equal(result.installed, true);
  assert.equal(result.dest, other);
  assert.equal(fs.existsSync(path.join(root, 'bin', SIDECAR_NAME)), false);
});

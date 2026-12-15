'use strict';

// The `create-memda update` launchd guard. An update stages its swap by renaming
// `source/` aside, so a launchd job that is still LOADED for that exact source must stop the update,
// naming the stop routes. Everything is injected: the layout, the service manifest and the `launchctl`
// answer -- no real install and no real launchctl.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../lib/layout');
const serviceUnit = require('../lib/service-unit');
const { update } = require('../lib/lifecycle');
const { fakeDeps, tmpDir } = require('./helpers');

const UID = typeof process.getuid === 'function' ? process.getuid() : 0;
const LABEL = 'com.memda.server';
const SVC = `gui/${UID}/${LABEL}`;

// A layout with a marker that says "installed", a source/ directory, and (optionally) the service
// manifest the kit leaves beside its own state. `print` is the launchctl `print` answer.
function fixture(t, { platform = 'darwin', manifest = 'default', print = { status: 0, stdout: '', stderr: '' } } = {}) {
  const base = tmpDir(t);
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const layout = L.resolveLayout({ flags: { dir: path.join(base, 'inst'), home }, env: {}, home, cwd: base });
  fs.mkdirSync(layout.source, { recursive: true });
  fs.writeFileSync(path.join(layout.source, 'package.json'), '{"name":"memda","engines":{"node":">=24.22.0"}}\n');
  L.writeMarker(layout, { status: 'installed', port: 3456, dataDir: layout.dataDir, installedAt: '2026-01-01T00:00:00.000Z' }, fs);

  const manifestFile = serviceUnit.manifestPath(home);
  const value = manifest === 'default'
    ? { schema: 1, platform: 'darwin', home, checkout: layout.source, serviceName: LABEL, plist: path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`) }
    : manifest;
  if (value !== null) {
    fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
    fs.writeFileSync(manifestFile, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
  }

  const f = fakeDeps();
  f.deps.home = home;
  f.deps.platform = platform;
  const runCalls = [];
  f.deps.run = (cmd, args, opts = {}) => {
    runCalls.push([cmd, ...args]);
    if (cmd === 'launchctl') return print;
    if (cmd === 'npm') return { status: 0, stdout: '11.0.0\n' };
    return { status: 0, stdout: '' };
  };
  return { base, home, layout, manifestFile, deps: f.deps, runCalls };
}

test('a loaded launchd job for this checkout stops the update, naming the stop routes', async (t) => {
  const w = fixture(t);
  const before = fs.readdirSync(w.layout.root).sort();
  await assert.rejects(
    update(w.deps, { layout: w.layout, flags: {} }),
    (error) => {
      assert.match(error.message, /still loaded/);
      assert.ok(error.message.includes(`create-memda stop --dir ${w.layout.root}`), error.message);
      assert.match(error.message, new RegExp(`create-memda service --checkout ${w.layout.source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --uninstall`));
      assert.match(error.message, new RegExp(`launchctl bootout ${SVC.replace(/[/]/g, '\\/')}`));
      return true;
    },
  );
  // It ran exactly the one read-only probe, and staged nothing.
  assert.deepEqual(w.runCalls, [['launchctl', 'print', SVC]]);
  assert.deepEqual(fs.readdirSync(w.layout.root).sort(), before, 'nothing was staged or renamed');
});

test('a job that is not loaded does not fire the guard (the update proceeds)', async (t) => {
  const w = fixture(t, { print: { status: 113, stdout: '', stderr: `Could not find service "${LABEL}" in domain for user gui: ${UID}\n` } });
  // With empty flags there is no release identity, so the update fails LATER -- which is exactly the
  // proof that it got past the guard.
  await assert.rejects(update(w.deps, { layout: w.layout, flags: {} }), (error) => {
    assert.doesNotMatch(error.message, /still loaded/);
    return true;
  });
  assert.ok(w.runCalls.some(([cmd]) => cmd === 'launchctl'), 'the guard still probed launchd');
});

test('probe: a non-darwin platform never probes launchd, even with a loaded job', async (t) => {
  const w = fixture(t, { platform: 'linux' });
  await assert.rejects(update(w.deps, { layout: w.layout, flags: {} }), (error) => {
    assert.doesNotMatch(error.message, /still loaded/);
    return true;
  });
  assert.equal(w.runCalls.filter(([cmd]) => cmd === 'launchctl').length, 0, 'no launchctl on linux');
});

test('probe: a manifest for a DIFFERENT checkout is not this install\'s job', async (t) => {
  const w = fixture(t);
  const manifest = JSON.parse(fs.readFileSync(w.manifestFile, 'utf8'));
  fs.writeFileSync(w.manifestFile, `${JSON.stringify({ ...manifest, checkout: path.join(w.base, 'other-checkout') }, null, 2)}\n`);
  await assert.rejects(update(w.deps, { layout: w.layout, flags: {} }), (error) => {
    assert.doesNotMatch(error.message, /still loaded/);
    return true;
  });
  assert.equal(w.runCalls.filter(([cmd]) => cmd === 'launchctl').length, 0, 'another checkout\'s job is not probed');
});

test('probe: no service manifest at all, and a manifest without checkout/serviceName, both skip the guard', async (t) => {
  for (const manifest of [null, { schema: 1, platform: 'darwin', home: '/x' }]) {
    const w = fixture(t, { manifest });
    await assert.rejects(update(w.deps, { layout: w.layout, flags: {} }), (error) => {
      assert.doesNotMatch(error.message, /still loaded/);
      return true;
    });
    assert.equal(w.runCalls.filter(([cmd]) => cmd === 'launchctl').length, 0);
  }
});

test('probe: an unreadable service manifest is treated as none (the update still runs)', async (t) => {
  const w = fixture(t, { manifest: 'not json at all\n' });
  await assert.rejects(update(w.deps, { layout: w.layout, flags: {} }), (error) => {
    assert.doesNotMatch(error.message, /still loaded/);
    return true;
  });
  assert.equal(w.runCalls.filter(([cmd]) => cmd === 'launchctl').length, 0);
});

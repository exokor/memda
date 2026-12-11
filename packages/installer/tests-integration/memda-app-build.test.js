'use strict';

// acceptance: build a real tier-3 (ad-hoc) Memda.app into a temp HOME, then run its launcher and
// its helper. On non-darwin, or without cc/swiftc/codesign, the whole file skips with a message.
// No launchctl, no TCC read/write, no real ~/Applications; HOME is a temp dir.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('../tests/helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const M = require('../lib/memda-app.js');

function hasTool(name) {
  const r = spawnSync(name, ['--version'], { stdio: 'ignore' });
  // clang/cc/codesign may not implement --version; ENOENT is the real signal.
  return !(r.error && r.error.code === 'ENOENT');
}

const skipReason = process.platform !== 'darwin'
  ? 'integration: Memda.app build is macOS-only'
  : (!hasTool('cc') || !hasTool('swiftc') || !hasTool('codesign')
    ? 'integration: cc/swiftc/codesign not all present'
    : false);

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-app-int-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The entry JS the launcher spawns: records its ppid + the launcher-injected env, then exits 0/3 or
// sleeps until it is signalled.
function writeEntry(dir) {
  const entry = path.join(dir, 'entry.js');
  fs.writeFileSync(entry, [
    "const fs = require('fs');",
    'const out = process.argv[2];',
    "if (out) fs.writeFileSync(out, JSON.stringify({ ppid: process.ppid, pid: process.pid, launcherPid: process.env.MEMDA_LAUNCHER_PID, bundle: process.env.MEMDA_APP_BUNDLE || null }));",
    "const code = Number(process.argv[3] || 0);",
    "if (process.argv[4] === 'sleep') { setTimeout(() => process.exit(code), 60000); } else { process.exit(code); }",
  ].join('\n'));
  return entry;
}

function rawDesignated(bundlePath) {
  const r = spawnSync('codesign', ['-d', '-r-', bundlePath], { encoding: 'utf8' });
  return `${r.stdout || ''}${r.stderr || ''}`;
}

test('Memda.app build + sign', { skip: skipReason }, async (t) => {
  const home = tmpHome(t);
  const bundlePath = M.defaultBundlePath(home);
  const launcher = path.join(bundlePath, 'Contents', 'MacOS', 'Memda');
  const helper = path.join(bundlePath, 'Contents', 'Helpers', 'memda-perm');
  const version = '1.2.3';

  const built = await M.buildMemdaApp({ bundlePath, version });
  assert.deepEqual(built, { bundlePath, tier: 3, rebuilt: true });

  await t.test('codesign --verify --strict exits 0', () => {
    const r = spawnSync('codesign', ['--verify', '--strict', bundlePath], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });

  await t.test('CFBundleIdentifier is com.memda.app', () => {
    const r = spawnSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(bundlePath, 'Contents', 'Info.plist')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'com.memda.app');
  });

  await t.test('spawn-not-exec, signal forwarding and exit codes', async (sub) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-app-run-')));
    sub.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const entry = writeEntry(dir);
    const configPath = M.defaultLaunchConfigPath(home);
    M.writeLaunchConfig({ path: configPath, node: process.execPath, entry, cwd: dir, env: {} });

    await sub.test('the child is a real child of the launcher and sees MEMDA_LAUNCHER_PID', () => {
      const out = path.join(dir, 'child.json');
      const r = spawnSync(launcher, ['--config', configPath, out, '0'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const rec = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.equal(rec.ppid, r.pid, 'child ppid is the launcher pid');
      assert.equal(Number(rec.launcherPid), r.pid, 'MEMDA_LAUNCHER_PID is the launcher pid');
      assert.equal(rec.bundle, bundlePath, 'MEMDA_APP_BUNDLE is the enclosing .app');
    });

    await sub.test('exit codes 0 and 3 propagate', () => {
      const out = path.join(dir, 'codes.json');
      assert.equal(spawnSync(launcher, ['--config', configPath, out, '0']).status, 0);
      assert.equal(spawnSync(launcher, ['--config', configPath, out, '3']).status, 3);
    });

    await sub.test('SIGTERM to the launcher ends the child within 2 s and exits 143', async () => {
      const out = path.join(dir, 'sleep.json');
      const child = spawn(launcher, ['--config', configPath, out, '0', 'sleep'], { stdio: 'ignore' });
      // Wait for the grandchild to have started (its record file exists), then signal the launcher.
      await new Promise((resolve) => {
        const started = Date.now();
        const poll = setInterval(() => {
          if (fs.existsSync(out) || Date.now() - started > 3000) { clearInterval(poll); resolve(); }
        }, 25);
      });
      const childPid = JSON.parse(fs.readFileSync(out, 'utf8')).pid;
      const t0 = Date.now();
      child.kill('SIGTERM');
      const code = await new Promise((resolve) => child.on('exit', resolve));
      const elapsed = Date.now() - t0;
      assert.equal(code, 143, 'launcher exits 128 + SIGTERM');
      assert.ok(elapsed < 2000, `child ended within 2 s (took ${elapsed} ms)`);
      let alive = true;
      try { process.kill(childPid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
      assert.equal(alive, false, 'the child was terminated too');
    });

    await sub.test('a config with a missing node gives exit 78 and one config: stderr line', () => {
      const bad = path.join(dir, 'bad.json');
      M.writeLaunchConfig({ path: bad, node: path.join(dir, 'no-such-node'), entry, cwd: dir, env: {} });
      const r = spawnSync(launcher, ['--config', bad], { encoding: 'utf8' });
      assert.equal(r.status, 78);
      const lines = r.stderr.split('\n').filter((line) => line.length > 0);
      assert.equal(lines.length, 1, `exactly one stderr line: ${JSON.stringify(r.stderr)}`);
      assert.ok(lines[0].startsWith('memda-launcher: config:'), lines[0]);
    });

    await sub.test('--config <path> is honoured (a non-default path is read)', () => {
      const elsewhere = path.join(dir, 'elsewhere.json');
      M.writeLaunchConfig({ path: elsewhere, node: process.execPath, entry, cwd: dir, env: {} });
      const out = path.join(dir, 'elsewhere-out.json');
      const r = spawnSync(launcher, ['--config', elsewhere, out, '0'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(out), 'the entry ran from the --config path');
    });

    await sub.test('the default config path under HOME is honoured', () => {
      const out = path.join(dir, 'home.json');
      const r = spawnSync(launcher, [out, '0'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(out), 'the entry ran from $HOME/Library/Application Support/Memda/launch.json');
    });
  });

  await t.test('the helper prints one JSON line with a status key', () => {
    const r = spawnSync(helper, ['status', 'screen'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1, r.stdout);
    const parsed = JSON.parse(lines[0]);
    assert.ok(typeof parsed.status === 'string', JSON.stringify(parsed));
  });

  await t.test('a second ensure is a no-op and the requirement is byte-identical', async () => {
    const before = rawDesignated(bundlePath);
    // Explicit: ensure now auto-picks a Developer ID / local identity; this test pins the ad-hoc build above.
    const again = await M.ensureMemdaApp({ bundlePath, home, version, tier: 3, identity: '-' });
    assert.equal(again.rebuilt, false);
    assert.equal(rawDesignated(bundlePath), before);
  });

  await t.test('rewriting launch.json leaves the bundle requirement byte-identical', async () => {
    const before = rawDesignated(bundlePath);
    const configPath = M.defaultLaunchConfigPath(home);
    M.writeLaunchConfig({ path: configPath, node: '/some/other/node', entry: '/some/other/entry.js', cwd: home, env: {} });
    assert.equal(rawDesignated(bundlePath), before);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).node, '/some/other/node');
  });
});

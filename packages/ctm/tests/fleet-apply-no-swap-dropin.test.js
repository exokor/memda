'use strict';

// the CTM server's heap was being swapped out on the box (VmSwap 476 MB 23 min after boot, 90 GB RAM
// free) and every swap-in stalled the main loop for seconds. The fix puts `MemorySwapMax=0` in the UNITS
// this repo generates (pinned by the two generator tests); the follow-up reaches the boxes already provisioned —
// without editing their hand-written unit — through a drop-in plus a LIVE `set-property --runtime`.
//
//   ensureCtmNoSwapDropIn writes the exact drop-in, is idempotent (second call → `present`, the
//          bytes unchanged), reads `unsupported` on a non-cgroup2 host (injected) or a non-Linux host,
//          and `failed` when the write throws — with NO real systemctl and NO real HOME.
//   fleet-apply's Linux path calls it right before the restart, and a `failed` verdict is
//          recorded on the result without aborting the apply.
//
// Everything is driven through injected dependencies (temp HOME, an injected `fs`, a recording
// `spawnSyncImpl`), so this file never writes `~/.config/systemd/user`, never runs `systemctl`, and
// never touches ports 3456/3457. The apply case stubs the idle wait through require.cache,
// the pattern tests/fleet-idle-restart-down.test.js already uses, so nothing is spawned.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ── fleet-apply's half, loaded ONCE with the idle wait stubbed ────────────────────────────────────
// runFleetApply destructures `waitForIdleAndRestart` at load time, so the stub must be in place
// BEFORE the require. The lib's real exports are restored immediately afterwards.
const libPath = require.resolve('../lib/fleet-idle-restart');
const realLib = require('../lib/fleet-idle-restart');
const TARGET = 'c'.repeat(40);
/** The order the run reached its two steps in: proof the drop-in sits BEFORE the restart. */
const order = [];
require.cache[libPath].exports = {
  ...realLib,
  waitForIdleAndRestart: async () => { order.push('restart'); return { status: 'confirmed', sha: TARGET }; },
};
const { runFleetApply, ensureCtmNoSwapDropIn } = require('../../../tools/fleet-apply.js');
require.cache[libPath].exports = realLib;

/** The exact bytes the tool writes — the comment line names the rule. */
const DROPIN_CONTENT = [
  '# Written by tools/fleet-apply.js — the no-swap drop-in',
  '[Service]',
  'MemorySwapMax=0',
  '',
].join('\n');

/** A temp HOME this case owns; removed when it is done. */
function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-noswap-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/** The drop-in path for `home` — spelled here so a written path is asserted against a literal. */
function dropInPath(home) {
  return path.join(home, '.config', 'systemd', 'user', 'ctm.service.d', '50-ctm-no-swap.conf');
}

/**
 * A stand-in for `/sys/fs/cgroup/cgroup.controllers`: its EXISTENCE is the whole cgroup-v2 probe, so a
 * case just needs a real file. This host is macOS (no `/sys/fs/cgroup` at all), which is exactly why
 * the probe is injectable — the Linux branch is exercised without a Linux kernel.
 */
function cgroupV2Marker(home) {
  const marker = path.join(home, 'cgroup.controllers');
  fs.writeFileSync(marker, '');
  return marker;
}

/** A `spawnSyncImpl` that records its call and answers `result` — no process is ever launched. */
function spawnRecorder(result = { status: 0, stdout: '', stderr: '' }) {
  const calls = [];
  const spawnSyncImpl = (cmd, args, options) => { calls.push({ cmd, args, options }); return result; };
  return { calls, spawnSyncImpl, lines: () => calls.map((c) => `${c.cmd} ${c.args.join(' ')}`) };
}

// ── The drop-in installer itself ──────────────────────────────────────────────────────────

describe('ensureCtmNoSwapDropIn writes the exact drop-in', () => {
  test('written: a fresh HOME gets the file, then daemon-reload and set-property --runtime', (t) => {
    const home = tempHome(t);
    const spawn = spawnRecorder();
    const result = ensureCtmNoSwapDropIn({
      platform: 'linux',
      homeDir: home,
      fs,
      spawnSyncImpl: spawn.spawnSyncImpl,
      cgroupControllersPath: cgroupV2Marker(home),
    });

    assert.equal(result.verdict, 'written');
    assert.equal(result.path, dropInPath(home));
    assert.equal(result.applied, true, 'set-property exited 0');
    assert.equal(result.error, undefined);
    assert.equal(fs.readFileSync(result.path, 'utf8'), DROPIN_CONTENT, 'the bytes are verbatim');
    // The LIVE application: a reload, then the runtime property on the unit — never a restart.
    assert.deepEqual(spawn.lines(), [
      'systemctl --user daemon-reload',
      'systemctl --user set-property --runtime ctm.service MemorySwapMax=0',
    ]);
  });

  test('present: the second call leaves the bytes unchanged and still applies the property live', (t) => {
    const home = tempHome(t);
    const marker = cgroupV2Marker(home);
    const first = spawnRecorder();
    const r1 = ensureCtmNoSwapDropIn({ platform: 'linux', homeDir: home, fs, spawnSyncImpl: first.spawnSyncImpl, cgroupControllersPath: marker });
    assert.equal(r1.verdict, 'written');
    const bytesAfterFirst = fs.readFileSync(r1.path);

    // The byte comparison below is what `present` rests on — not an mtime.
    const second = spawnRecorder();
    const r2 = ensureCtmNoSwapDropIn({ platform: 'linux', homeDir: home, fs, spawnSyncImpl: second.spawnSyncImpl, cgroupControllersPath: marker });
    assert.equal(r2.verdict, 'present');
    assert.equal(r2.applied, true, 'set-property still runs on an idempotent pass');
    assert.deepEqual(fs.readFileSync(r2.path), bytesAfterFirst, 'the file was not rewritten');
    assert.deepEqual(second.lines(), [
      'systemctl --user daemon-reload',
      'systemctl --user set-property --runtime ctm.service MemorySwapMax=0',
    ]);
  });

  test('a file already on disk with DIFFERENT bytes is overwritten (verdict written)', (t) => {
    const home = tempHome(t);
    fs.mkdirSync(path.dirname(dropInPath(home)), { recursive: true });
    fs.writeFileSync(dropInPath(home), '[Service]\nMemorySwapMax=512M\n');
    const spawn = spawnRecorder();
    const result = ensureCtmNoSwapDropIn({ platform: 'linux', homeDir: home, fs, spawnSyncImpl: spawn.spawnSyncImpl, cgroupControllersPath: cgroupV2Marker(home) });
    assert.equal(result.verdict, 'written');
    assert.equal(fs.readFileSync(result.path, 'utf8'), DROPIN_CONTENT);
  });

  test('unsupported: a non-Linux platform writes nothing and runs no service manager', (t) => {
    const home = tempHome(t);
    const spawn = spawnRecorder();
    for (const platform of ['darwin', 'win32']) {
      const result = ensureCtmNoSwapDropIn({ platform, homeDir: home, fs, spawnSyncImpl: spawn.spawnSyncImpl });
      assert.equal(result.verdict, 'unsupported', platform);
      assert.equal(result.applied, false);
      assert.equal(result.error, 'not-linux');
      assert.equal(fs.existsSync(result.path), false, 'no file is written off Linux');
    }
    assert.deepEqual(spawn.calls, [], 'no systemctl argvs exist on a non-Linux platform');
  });

  test('unsupported: a cgroup v1 host (no /sys/fs/cgroup/cgroup.controllers) is a no-op', (t) => {
    const home = tempHome(t);
    const spawn = spawnRecorder();
    const missing = path.join(home, 'no-such-cgroup.controllers');
    const result = ensureCtmNoSwapDropIn({
      platform: 'linux', homeDir: home, fs, spawnSyncImpl: spawn.spawnSyncImpl, cgroupControllersPath: missing,
    });
    assert.equal(result.verdict, 'unsupported');
    assert.equal(result.error, 'not-cgroup2');
    assert.equal(result.applied, false);
    assert.equal(fs.existsSync(result.path), false);
    assert.deepEqual(spawn.calls, []);
  });

  test('unsupported: an unreadable /sys/fs/cgroup is not cgroup2, never a throw', (t) => {
    const home = tempHome(t);
    const throwingFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'existsSync') return () => { throw new Error('EACCES: /sys/fs/cgroup'); };
        return Reflect.get(target, prop);
      },
    });
    const result = ensureCtmNoSwapDropIn({ platform: 'linux', homeDir: home, fs: throwingFs });
    assert.equal(result.verdict, 'unsupported');
    assert.equal(result.error, 'not-cgroup2');
  });

  test('failed: a write that throws is reported, and no service manager is run', (t) => {
    const home = tempHome(t);
    const spawn = spawnRecorder();
    const throwingFs = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'writeFileSync') return () => { throw new Error('EROFS: read-only file system'); };
        return Reflect.get(target, prop);
      },
    });
    const result = ensureCtmNoSwapDropIn({
      platform: 'linux', homeDir: home, fs: throwingFs, spawnSyncImpl: spawn.spawnSyncImpl, cgroupControllersPath: cgroupV2Marker(home),
    });
    assert.equal(result.verdict, 'failed');
    assert.equal(result.applied, false);
    assert.match(result.error, /EROFS: read-only file system/);
    assert.equal(fs.existsSync(result.path), false);
    assert.deepEqual(spawn.calls, [], 'the file is the prerequisite; nothing else runs after a write failure');
  });

  test('a set-property that fails is reported on `applied`, but the file stays (verdict stays written)', (t) => {
    const home = tempHome(t);
    const spawn = spawnRecorder({ status: 1, stdout: '', stderr: 'Failed to set unit properties: No such unit' });
    const result = ensureCtmNoSwapDropIn({ platform: 'linux', homeDir: home, fs, spawnSyncImpl: spawn.spawnSyncImpl, cgroupControllersPath: cgroupV2Marker(home) });
    assert.equal(result.verdict, 'written', 'the drop-in is on disk for the next boot');
    assert.equal(result.applied, false);
    assert.match(result.error, /No such unit/);
    assert.equal(fs.readFileSync(result.path, 'utf8'), DROPIN_CONTENT);
  });

  test('a service manager that cannot even be launched is captured, not thrown', (t) => {
    const home = tempHome(t);
    const result = ensureCtmNoSwapDropIn({
      platform: 'linux',
      homeDir: home,
      fs,
      cgroupControllersPath: cgroupV2Marker(home),
      spawnSyncImpl: () => { throw Object.assign(new Error('spawnSync systemctl ENOENT'), { code: 'ENOENT' }); },
    });
    assert.equal(result.verdict, 'written');
    assert.equal(result.applied, false);
    assert.match(result.error, /ENOENT/);
  });
});

// ── fleet-apply's Linux path ──────────────────────────────────────────────────────────────

/** Every git read an apply makes, answered from the fixture: main, clean, HEAD == target, ff lands. */
function applyGit() {
  return async (args) => {
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { code: 0, stdout: 'main\n', stderr: '' };
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { code: 0, stdout: `${TARGET}\n`, stderr: '' };
    if (args[0] === 'status') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'merge' || args[0] === 'merge-base') return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
}

describe('the apply calls the drop-in before the restart, and never aborts on it', () => {
  /** A drop-in installer stub: it records `noSwap` in `order` FIRST, so the sequence is observable. */
  function noSwapSpy(verdict) {
    const calls = [];
    const fn = (options) => { calls.push(options); order.push('noSwap'); return verdict; };
    return { calls, fn };
  }

  function runApply({ ensureNoSwapDropIn, platform = 'linux', lines = [] }) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-noswap-data-'));
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-noswap-repo-'));
    return runFleetApply({
      to: TARGET,
      dataDir,
      repoRoot,
      platform,
      ensureNoSwapDropIn,
      runGit: applyGit(),
      runCmd: async () => ({ code: 0, stdout: '', stderr: '' }),
      fetchImpl: async () => { throw new Error('no HTTP in this case: the wait is stubbed'); },
      log: (line) => lines.push(line),
    }).finally(() => {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(repoRoot, { recursive: true, force: true });
    });
  }

  test('linux: the drop-in runs ONCE, before the restart, and its verdict lands on the result', async () => {
    order.length = 0;
    const spy = noSwapSpy({ verdict: 'written', path: '/home/x/.config/systemd/user/ctm.service.d/50-ctm-no-swap.conf', applied: true });
    const lines = [];
    const outcome = await runApply({ ensureNoSwapDropIn: spy.fn, lines });

    assert.equal(outcome.code, 0, JSON.stringify(lines));
    assert.equal(outcome.verdict, 'updated');
    assert.deepEqual(spy.calls, [{ platform: 'linux' }], 'the Linux path hands the installer its platform');
    assert.deepEqual(order, ['noSwap', 'restart'], 'the drop-in precedes the restart step');
    assert.deepEqual(outcome.noSwap, {
      verdict: 'written', path: '/home/x/.config/systemd/user/ctm.service.d/50-ctm-no-swap.conf', applied: true,
    });
    assert.ok(lines.some((line) => line.startsWith('no-swap drop-in written')), JSON.stringify(lines));
  });

  test('a FAILED verdict does not abort the apply — it is logged and the run still reports updated', async () => {
    order.length = 0;
    const spy = noSwapSpy({ verdict: 'failed', path: '/home/x/.config/systemd/user/ctm.service.d/50-ctm-no-swap.conf', applied: false, error: 'EROFS' });
    const lines = [];
    const outcome = await runApply({ ensureNoSwapDropIn: spy.fn, lines });

    assert.equal(outcome.code, 0, JSON.stringify(lines));
    assert.equal(outcome.verdict, 'updated', 'the restart the box came for still happens');
    assert.equal(outcome.noSwap.verdict, 'failed');
    assert.deepEqual(order, ['noSwap', 'restart']);
    assert.ok(lines.some((line) => line === 'no-swap drop-in FAILED (EROFS) — continuing'), JSON.stringify(lines));
  });

  test('an installer that THROWS is recorded as failed and never aborts', async () => {
    order.length = 0;
    const ensureNoSwapDropIn = () => { order.push('noSwap'); throw new Error('boom'); };
    const lines = [];
    const outcome = await runApply({ ensureNoSwapDropIn, lines });

    assert.equal(outcome.code, 0, JSON.stringify(lines));
    assert.equal(outcome.verdict, 'updated');
    assert.equal(outcome.noSwap.verdict, 'failed');
    assert.match(outcome.noSwap.error, /boom/);
    assert.deepEqual(order, ['noSwap', 'restart']);
  });

  test('darwin: the Linux branch is skipped — the installer is not called and noSwap stays null', async () => {
    order.length = 0;
    const calls = [];
    const ensureNoSwapDropIn = (options) => { calls.push(options); return { verdict: 'unsupported', path: '', applied: false }; };
    const lines = [];
    const outcome = await runApply({ ensureNoSwapDropIn, platform: 'darwin', lines });

    assert.equal(outcome.code, 0, JSON.stringify(lines));
    assert.deepEqual(calls, [], 'macOS never reaches the systemd drop-in');
    assert.equal(outcome.noSwap, null);
    assert.deepEqual(order, ['restart']);
  });

  test('an un-injected default in a TEST process is inert: no real ~/.config write, no real systemctl', async (t) => {
    // The safety property: NODE_TEST_CONTEXT stamps every node --test child, and this file proves
    // the default leaves `noSwap` null rather than reaching the real HOME (the very reason the existing
    // integration tests, which do not inject, stay untouched).
    if (!process.env.NODE_TEST_CONTEXT) {
      t.skip('the inert default is only observable under the node --test runner (NODE_TEST_CONTEXT)');
      return;
    }
    order.length = 0;
    const lines = [];
    const outcome = await runApply({ ensureNoSwapDropIn: undefined, lines });
    assert.equal(outcome.verdict, 'updated');
    assert.equal(outcome.noSwap, null, 'the default was inert — nothing reached a real service manager');
    assert.deepEqual(order, ['restart']);
  });
});

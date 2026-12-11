'use strict';

// Tests for tools/box-forward.js `install-unit` / `uninstall-unit` — the systemd --user half of
// the pool-forward install: the Linux branch `ctm-pool route add` installs a pool forward through.
//
// Rules the file obeys:
//   * `systemctl` is never called for real — the launcher is injected (in-process tests) or
//     replaced by a BOX_FORWARD_SYSTEMCTL stub script (CLI tests);
//   * process.env.BOX_FORWARD_SYSTEMCTL is set in before() and restored in after(), never at
//     module top level;
//   * every temp dir is removed in after();
//   * no credential-shaped literal appears here.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const SCRIPT = require.resolve('../tools/box-forward.js');
const bf = require('../tools/box-forward.js');

const tempDirs = [];
let stubDir = null;
let systemctlLog = null;
let savedSystemctl;

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStub(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -u\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function unitOpts(over = {}) {
  return {
    verb: 'install-unit',
    label: 'ctm-pool-forward-box-b',
    target: 'box-b.test',
    lan: '192.0.2.10',
    awayPort: 2201,
    forwards: ['3610:127.0.0.1:3456'],
    user: null,
    hostKeyAlias: 'box-b.test',
    awayPathHome: '/tmp/away-home',
    stateDir: '/tmp/box-forward-state',
    unitDir: '/tmp/box-forward-units',
    node: '/usr/local/bin/node',
    ...over,
  };
}

/** A launcher that records each argv and answers `status` (0 unless overridden). */
function fakeLauncher({ status = 0, error = null } = {}) {
  const calls = [];
  const launcher = (argv) => {
    calls.push(argv);
    return error ? { status: 1, error } : { status };
  };
  launcher.calls = calls;
  return launcher;
}

before(() => {
  savedSystemctl = process.env.BOX_FORWARD_SYSTEMCTL;
  stubDir = makeTempDir('box-forward-systemctl-');
  systemctlLog = path.join(stubDir, 'systemctl.log');
  process.env.BOX_FORWARD_SYSTEMCTL = writeStub(
    stubDir,
    'systemctl',
    `printf '%s\\n' "$@" >> ${JSON.stringify(systemctlLog)}`,
  );
});

after(() => {
  if (savedSystemctl === undefined) delete process.env.BOX_FORWARD_SYSTEMCTL;
  else process.env.BOX_FORWARD_SYSTEMCTL = savedSystemctl;
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// --- renderUnit ---------------------------------------------------------------

test('renderUnit runs node <script> run <args> and installs into default.target', () => {
  const args = bf.plistArgs(bf.parseArgs([
    'install-unit', '--label', 'ctm-pool-forward-box-b', '--target', 'box-b.test', '--lan', '192.0.2.10',
    '--away-port', '2201', '--forward', '3610:127.0.0.1:3456', '--state-dir', '/tmp/box-forward-state',
  ]));
  const text = bf.renderUnit({ label: 'ctm-pool-forward-box-b', node: '/usr/local/bin/node', script: SCRIPT, args });

  assert.match(text, /^\[Unit\]$/m);
  assert.match(text, /^Description=CTM pool forward ctm-pool-forward-box-b$/m);
  assert.match(text, /^\[Service\]$/m);
  assert.match(text, /^Type=simple$/m);
  assert.match(text, /^Restart=always$/m);
  assert.match(text, /^RestartSec=10$/m);
  assert.match(text, /^\[Install\]$/m);
  assert.match(text, /^WantedBy=default\.target$/m);

  const exec = /^ExecStart=(.*)$/m.exec(text);
  assert.ok(exec, 'ExecStart is present');
  // The unit's ExecStart is a single systemd-quoted command line: node <abs script> run <args>.
  assert.ok(exec[1].startsWith(`/usr/local/bin/node ${bf.systemdQuote(SCRIPT)} run --label ctm-pool-forward-box-b `),
    exec[1]);
  assert.ok(exec[1].includes('--forward 3610:127.0.0.1:3456'), exec[1]);
  assert.ok(exec[1].includes('--state-dir /tmp/box-forward-state'), exec[1]);
  assert.equal((text.match(/\\\n/g) || []).length, 0, 'no line continuations');
});

test('systemdQuote leaves a plain word alone and quotes one that needs it', () => {
  assert.equal(bf.systemdQuote('/usr/bin/node'), '/usr/bin/node');
  assert.equal(bf.systemdQuote('a b'), '"a b"');
  assert.equal(bf.systemdQuote('say"hi'), '"say\\"hi"');
});

// --- installUnit / uninstallUnit (injected launcher) --------------------------

test('installUnit writes the unit, then daemon-reloads and enables it — in that order', () => {
  const unitDir = makeTempDir('box-forward-units-');
  const launcher = fakeLauncher();
  const result = bf.installUnit(unitOpts({ unitDir }), { launcher });

  const unitPath = path.join(unitDir, 'ctm-pool-forward-box-b.service');
  assert.equal(result.unitPath, unitPath);
  assert.ok(fs.existsSync(unitPath), 'the unit file exists');
  assert.deepEqual(launcher.calls, [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'ctm-pool-forward-box-b.service'],
  ]);
  assert.deepEqual(result.calls, launcher.calls, 'the calls are reported back to the caller');
});

test('installUnit throws (so the CLI exits 1) when the launcher fails, leaving the unit written', () => {
  const unitDir = makeTempDir('box-forward-units-fail-');
  assert.throws(
    () => bf.installUnit(unitOpts({ unitDir }), { launcher: fakeLauncher({ status: 5 }) }),
    /systemctl --user daemon-reload exited 5/,
  );
  assert.ok(fs.existsSync(path.join(unitDir, 'ctm-pool-forward-box-b.service')), 'the file is written before enable');
});

test('uninstallUnit disables, removes the unit and reloads — tolerating a failing launcher', () => {
  const unitDir = makeTempDir('box-forward-units-rm-');
  const unitPath = path.join(unitDir, 'ctm-pool-forward-box-b.service');
  fs.writeFileSync(unitPath, '[Unit]\n');

  const launcher = fakeLauncher();
  const result = bf.uninstallUnit(unitOpts({ verb: 'uninstall-unit', unitDir }), { launcher });
  assert.equal(fs.existsSync(unitPath), false, 'the unit is removed');
  assert.deepEqual(launcher.calls, [
    ['--user', 'disable', '--now', 'ctm-pool-forward-box-b.service'],
    ['--user', 'daemon-reload'],
  ]);
  assert.equal(result.unitPath, unitPath);

  // Idempotent: a launcher that exits non-zero does not stop the removal or throw.
  const again = makeTempDir('box-forward-units-rm2-');
  assert.doesNotThrow(
    () => bf.uninstallUnit(unitOpts({ verb: 'uninstall-unit', unitDir: again }), { launcher: fakeLauncher({ status: 9 }) }),
  );
});

// --- parseArgs / refusals -----------------------------------------------------

test('install-unit requires the run args and refuses a label outside ctm-pool-forward-*', () => {
  assert.throws(() => bf.parseArgs(['install-unit', '--label', 'ctm-pool-forward-x']), (err) => {
    assert.equal(err.exitCode, 64, err.message);
    return true;
  });
  assert.throws(
    () => bf.parseArgs(['install-unit', '--label', 'ctm-pool-forward-x', '--target', 'box.test',
      '--lan', '10.0.0.1', '--away-port', '2201']),
    (err) => {
      assert.equal(err.exitCode, 64);
      assert.match(err.message, /needs at least one --forward/);
      return true;
    },
  );
  for (const verb of ['install-unit', 'uninstall-unit']) {
    for (const label of ['local.ctm-x', 'com.memda.box', 'ctm-pool-forward-']) {
      assert.throws(
        () => bf.parseArgs([verb, '--label', label, '--target', 'box.test', '--lan', '10.0.0.1',
          '--away-port', '2201', '--forward', '3610:127.0.0.1:3456']),
        (err) => {
          assert.equal(err.exitCode, 2, `${verb} ${label}`);
          assert.match(err.message, /refusing label/);
          return true;
        },
        `${verb} ${label}`,
      );
    }
  }
  const parsed = bf.parseArgs(['install-unit', '--label', 'ctm-pool-forward-x', '--target', 'box.test',
    '--lan', '10.0.0.1', '--away-port', '2201', '--forward', '3610:127.0.0.1:3456', '--unit-dir', '/tmp/u']);
  assert.equal(parsed.verb, 'install-unit');
  assert.equal(parsed.unitDir, '/tmp/u');
  assert.deepEqual(parsed.forwards, ['3610:127.0.0.1:3456']);
});

// --- the CLI ------------------------------------------------------------------

test('CLI install-unit writes the unit and runs systemctl --user through BOX_FORWARD_SYSTEMCTL', () => {
  fs.rmSync(systemctlLog, { force: true });
  const unitDir = makeTempDir('box-forward-cli-units-');
  const result = spawnSync(process.execPath, [
    SCRIPT, 'install-unit',
    '--label', 'ctm-pool-forward-box-b',
    '--target', 'box-b.test',
    '--lan', '192.0.2.10',
    '--away-port', '2201',
    '--forward', '3610:127.0.0.1:3456',
    '--unit-dir', unitDir,
    '--node', '/usr/local/bin/node',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /installed ctm-pool-forward-box-b \(/);

  const unitPath = path.join(unitDir, 'ctm-pool-forward-box-b.service');
  assert.ok(fs.existsSync(unitPath), 'the unit exists');
  assert.match(fs.readFileSync(unitPath, 'utf8'), /^ExecStart=\/usr\/local\/bin\/node /m);

  assert.deepEqual(fs.readFileSync(systemctlLog, 'utf8').trim().split('\n'), [
    '--user', 'daemon-reload',
    '--user', 'enable', '--now', 'ctm-pool-forward-box-b.service',
  ]);
  assert.notEqual(process.env.BOX_FORWARD_SYSTEMCTL, 'systemctl', 'the real systemctl is never called');
});

test('CLI uninstall-unit removes the unit and disables it, and a bad label is refused with exit 2', () => {
  fs.rmSync(systemctlLog, { force: true });
  const unitDir = makeTempDir('box-forward-cli-units-rm-');
  const unitPath = path.join(unitDir, 'ctm-pool-forward-box-b.service');
  fs.writeFileSync(unitPath, '[Unit]\n');

  const result = spawnSync(process.execPath, [
    SCRIPT, 'uninstall-unit', '--label', 'ctm-pool-forward-box-b', '--unit-dir', unitDir,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(unitPath), false, 'the unit is removed');
  assert.deepEqual(fs.readFileSync(systemctlLog, 'utf8').trim().split('\n'), [
    '--user', 'disable', '--now', 'ctm-pool-forward-box-b.service',
    '--user', 'daemon-reload',
  ]);

  // A label outside the pool namespace never reaches systemd.
  fs.rmSync(systemctlLog, { force: true });
  const refused = spawnSync(process.execPath, [
    SCRIPT, 'install-unit', '--label', 'local.ctm-x', '--target', 'box.test', '--lan', '10.0.0.1',
    '--away-port', '2201', '--forward', '3610:127.0.0.1:3456', '--unit-dir', unitDir,
  ], { encoding: 'utf8' });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /refusing label 'local\.ctm-x'/);
  assert.equal(fs.existsSync(systemctlLog), false, 'systemctl was never called');
  assert.equal(fs.existsSync(path.join(unitDir, 'local.ctm-x.service')), false, 'nothing was written');
});

test('CLI install-unit keeps every safety rail: never a local CTM port, never non-loopback', () => {
  const unitDir = makeTempDir('box-forward-cli-units-refuse-');
  const base = ['install-unit', '--label', 'ctm-pool-forward-box-b', '--target', 'box.test',
    '--lan', '10.0.0.1', '--away-port', '2201', '--forward', '3610:127.0.0.1:3456'];

  const reserved = spawnSync(process.execPath, [SCRIPT, 'frobnicate'], { encoding: 'utf8' });
  assert.equal(reserved.status, 64, 'an unknown verb prints usage and exits 64');

  for (const bad of [
    ['--forward', '3456:127.0.0.1:3456'],
    ['--forward', '0.0.0.0:3610:127.0.0.1:3456'],
    ['--forward', '3610:0.0.0.0:3456'],
    ['--away-port', '22'],
    ['--lan', 'not-an-ip'],
  ]) {
    const result = spawnSync(process.execPath, [SCRIPT, ...base, ...bad, '--unit-dir', unitDir], { encoding: 'utf8' });
    assert.equal(result.status, 2, `${bad.join(' ')} → ${result.stderr}`);
    assert.match(result.stderr, /refusing/);
  }
  assert.equal(fs.readdirSync(unitDir).length, 0, 'nothing was written');
});

test('tools/box-forward.js exports the systemd surface and still parses under node --check', () => {
  for (const name of ['renderUnit', 'installUnit', 'uninstallUnit', 'systemdQuote', 'unitFilePath']) {
    assert.equal(typeof bf[name], 'function', `${name} is exported`);
  }
  assert.equal(bf.UNIT_LABEL_RE.source, '^ctm-pool-forward-[a-z0-9-]+$');
  assert.equal(bf.unitFilePath('/tmp/u', 'ctm-pool-forward-x'), '/tmp/u/ctm-pool-forward-x.service');
  const syntax = spawnSync(process.execPath, ['--check', SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

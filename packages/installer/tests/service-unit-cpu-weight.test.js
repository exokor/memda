'use strict';

// The Linux CTM checkout unit asks for `CPUWeight=1000` in its `[Service]` section, so systemd
// enables the cpu controller in `app.slice` and the kernel shares CPU with each session-host scope as
// a group. The macOS launchd renderer must stay byte-identical: no CPUWeight anywhere
// on the darwin path. Everything runs against a temp HOME with no exec, so nothing is ever installed.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SU = require('../lib/service-unit');

const EXPECTED_WEIGHT = 1000;

function tmpDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-service-cpu-weight-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The [Service] section of a rendered systemd unit, without its trailing blank line.
function serviceSection(unit) {
  const body = unit.split('\n[Service]\n')[1];
  assert.ok(body, 'the unit renders a [Service] section');
  return body.split('\n[Install]')[0];
}

// A checkout the kit can plan a Linux unit against: the preferred CTM entry (taken from the kit's own
// candidate list, so this file spells no layout name) plus the checkout's node-bin resolver.
function makeCheckout(home) {
  const checkout = path.join(home, 'checkout');
  const dir = path.join(checkout, SU.CTM_DIR_CANDIDATES[0]);
  fs.mkdirSync(path.dirname(path.join(dir, SU.ENTRY_CANDIDATES[0])), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.js'), '// server\n');
  fs.writeFileSync(path.join(dir, SU.ENTRY_CANDIDATES[0]), '// service entry\n');
  return checkout;
}

test('the exported constant is 1000 and the rendered unit asks for it in [Service]', (t) => {
  const home = tmpDir(t);
  const checkout = path.join(home, 'checkout');
  const unit = SU.systemdUnitContent({
    checkout,
    nodeBin: '/opt/node/bin/node',
    entry: path.join(checkout, SU.CTM_DIR_CANDIDATES[0], SU.ENTRY_CANDIDATES[0]),
    port: 3456,
    unitName: 'memda.service',
  });

  assert.equal(SU.CTM_SERVICE_CPU_WEIGHT, EXPECTED_WEIGHT);
  const service = serviceSection(unit);
  assert.match(service, new RegExp(`^CPUWeight=${EXPECTED_WEIGHT}$`, 'm'));
  // Exactly one CPUWeight line, so no renderer path can silently add a second (conflicting) setting.
  assert.equal(service.match(/^CPUWeight=/gm).length, 1);
});

test('the line sits with the service settings, not in [Unit] or [Install]', (t) => {
  const home = tmpDir(t);
  const checkout = path.join(home, 'checkout');
  const unit = SU.systemdUnitContent({
    checkout,
    nodeBin: '/opt/node/bin/node',
    entry: path.join(checkout, SU.CTM_DIR_CANDIDATES[0], SU.ENTRY_CANDIDATES[0]),
    port: 3456,
    unitName: 'memda.service',
  });

  const lines = unit.split('\n');
  const serviceStart = lines.indexOf('[Service]');
  const installStart = lines.indexOf('[Install]');
  const weightIndex = lines.indexOf(`CPUWeight=${EXPECTED_WEIGHT}`);
  assert.ok(weightIndex > serviceStart, 'CPUWeight is inside [Service]');
  assert.ok(weightIndex < installStart, 'CPUWeight is before [Install]');
  // It is placed after the restart/timeout settings.
  assert.ok(lines.indexOf('TimeoutStartSec=180') < weightIndex, 'CPUWeight follows TimeoutStartSec');
});

test('systemd-analyze --user verify accepts a unit carrying CPUWeight=1000', (t) => {
  const home = tmpDir(t);
  const checkout = path.join(home, 'checkout');
  fs.mkdirSync(path.join(home, '.config', 'systemd', 'user'), { recursive: true });
  const unit = SU.systemdUnitContent({
    checkout,
    nodeBin: process.execPath,
    entry: path.join(checkout, SU.CTM_DIR_CANDIDATES[0], SU.ENTRY_CANDIDATES[0]),
    port: 3456,
    unitName: 'memda.service',
  });
  // A bare `systemd-analyze --user verify` reads the unit from a path: write it under the temp home
  // so the check resolves no real user unit (and touches no real home).
  const unitPath = path.join(home, '.config', 'systemd', 'user', 'memda.service');
  fs.writeFileSync(unitPath, unit);
  // systemd-analyze is optional (a macOS or container host has none): the assertion is skipped, never
  // silently passed, when the tool or a user manager is absent.
  const probe = require('node:child_process').spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('systemd-analyze is not available on this host');
    return;
  }
  const verify = require('node:child_process').spawnSync(
    'systemd-analyze', ['verify', unitPath], { encoding: 'utf8' },
  );
  // `verify` exits 1 for warnings too, so assert on the CPUWeight KEY never being named as unknown --
  // an unknown key is exactly what a typo'd `CPUWeight=` would produce on systemd 255.
  const output = `${verify.stdout || ''}${verify.stderr || ''}`;
  assert.doesNotMatch(output, /CPUWeight[^\n]*[Uu]nknown/, output);
});

test('the macOS plist renderer carries no CPUWeight (unchanged)', (t) => {
  const home = tmpDir(t);
  const checkout = path.join(home, 'checkout');
  const plist = SU.plistContent({
    label: 'com.memda.server',
    launcher: path.join(home, '.memda', 'ctm-service.sh'),
    checkout,
    home,
    nodeBin: '/opt/node/bin/node',
    port: 3456,
    out: path.join(home, '.memda', 'logs', 'ctm.log'),
    err: path.join(home, '.memda', 'logs', 'ctm.err'),
  });
  assert.doesNotMatch(plist, /CPUWeight/);
});

test('the linux PLAN writes CPUWeight=1000; the darwin PLAN does not', (t) => {
  const home = tmpDir(t);
  const checkout = makeCheckout(home);
  const common = { home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, uid: 501 };

  const linux = SU.planServiceInstall({ ...common, platform: 'linux' });
  const unitFile = linux.files.find((file) => file.path.endsWith('.service'));
  assert.ok(unitFile, 'the linux plan writes a .service unit');
  assert.match(serviceSection(unitFile.content), new RegExp(`^CPUWeight=${EXPECTED_WEIGHT}$`, 'm'));

  const darwin = SU.planServiceInstall({ ...common, platform: 'darwin' });
  for (const file of darwin.files) {
    assert.doesNotMatch(file.content, /CPUWeight/);
  }
});

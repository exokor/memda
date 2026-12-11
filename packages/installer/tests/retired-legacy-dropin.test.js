'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The
// retired-legacy systemd drop-in. Everything runs against a temp HOME with an injected exec, so no
// real systemctl/launchctl ever runs and no real home is touched (the same rule as
// cutover-aux-units.test.js).
//
// The cutover's own service step runs `systemctl --user disable --now <legacyUnit>` (planLegacyDisable)
// and the aux step writes the drop-in + `daemon-reload` (applyAuxSwitch). Rollback deletes the drop-in
// (rollbackAuxSwitch) before the service undo re-enables the legacy unit. The exec below records, at
// each call, whether the drop-in file exists — that is the ordering evidence.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CURRENT, LEGACY } = require('../lib/brand');
const serviceUnit = require('../lib/service-unit');
const aux = require('../lib/cutover/aux-units');

const UID = 501;

function tmpHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-retired-dropin-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// An exec that records every call together with whether the drop-in existed at that instant.
function orderingExec(dropInPath) {
  const calls = [];
  const exec = (file, args = []) => {
    calls.push({ line: `${file} ${args.join(' ')}`, dropInExists: fs.existsSync(dropInPath) });
    return { status: 0, stdout: '', stderr: '' };
  };
  return { exec, calls };
}

test('retiredLegacyDropIn returns the path and ExecCondition content', () => {
  const home = '/home/example';
  const { path: dropInPath, content } = serviceUnit.retiredLegacyDropIn({
    home,
    legacyUnit: 'ctm.service',
    checkoutUnit: LEGACY.checkoutServiceUnit,
  });
  assert.equal(dropInPath, path.join(home, '.config', 'systemd', 'user', 'ctm.service.d', '60-retired-by-cutover.conf'));
  assert.equal(content, `[Service]\nExecCondition=/bin/sh -c '! systemctl --user is-enabled -q ${LEGACY.checkoutServiceUnit}'\n`);
  // Re-exported from aux-units.js too (the brief names both files).
  assert.equal(aux.retiredLegacyDropIn, serviceUnit.retiredLegacyDropIn);
});

test('retiredLegacyDropIn yields no descriptor without both units', () => {
  assert.deepEqual(serviceUnit.retiredLegacyDropIn({ home: '/h', legacyUnit: 'ctm.service' }), { path: null, content: null });
  assert.deepEqual(serviceUnit.retiredLegacyDropIn({ home: '/h', checkoutUnit: LEGACY.checkoutServiceUnit }), { path: null, content: null });
});

test('apply writes the drop-in after disable --now and reloads; rollback deletes it before enable', (t) => {
  const home = tmpHome(t);
  const unitDir = path.join(home, '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const legacyUnitPath = path.join(unitDir, LEGACY.serviceUnit);
  const legacyBytes = '[Service]\nExecStart=/usr/bin/node /legacy/bin/server.js\nEnvironmentFile=-/legacy/.env\n';
  fs.writeFileSync(legacyUnitPath, legacyBytes);
  fs.writeFileSync(path.join(unitDir, CURRENT.checkoutServiceUnit), '[Service]\nExecStart=/usr/bin/node /new/bin/server.js\n');

  const legacy = serviceUnit.planLegacyDisable({ platform: 'linux', brand: { legacy: LEGACY, current: CURRENT } });
  assert.equal(legacy.unit, LEGACY.serviceUnit);
  const dropIn = serviceUnit.retiredLegacyDropIn({ home, legacyUnit: legacy.unit, checkoutUnit: legacy.checkoutUnit });
  const { exec, calls } = orderingExec(dropIn.path);

  // The service step: `disable --now` the legacy unit (the drop-in does not exist yet).
  serviceUnit.runCommands(exec, legacy.commands, { log: () => {} });
  assert.equal(fs.existsSync(dropIn.path), false, 'nothing wrote the drop-in before the disable');

  // The aux step: plan + apply writes the drop-in and reloads.
  const plan = aux.planAuxSwitch([], {
    platform: 'linux', home, newCheckout: path.join(home, 'new'), legacyCheckout: path.join(home, 'legacy'), uid: UID, fs,
  });
  assert.equal(plan.retireLegacy.path, dropIn.path);
  aux.applyAuxSwitch(plan, { fs, exec, log: () => {} });

  assert.equal(fs.existsSync(dropIn.path), true, 'apply wrote the drop-in');
  assert.equal(fs.readFileSync(dropIn.path, 'utf8'), dropIn.content);
  const disableCall = calls.find((call) => call.line === `systemctl --user disable ${LEGACY.serviceUnit}`);
  assert.ok(disableCall, 'the legacy unit was disabled');
  assert.equal(disableCall.dropInExists, false, 'the drop-in is written AFTER the disable');
  const reload = calls.find((call) => call.line === 'systemctl --user daemon-reload');
  assert.ok(reload, 'a daemon-reload ran');
  assert.equal(reload.dropInExists, true, 'the reload happens after the drop-in is written');
  // The legacy unit FILE is byte-identical (rollback is one file delete).
  assert.equal(sha256(legacyUnitPath), crypto.createHash('sha256').update(legacyBytes).digest('hex'));

  // Rollback: delete the drop-in, THEN the service undo re-enables the legacy unit.
  calls.length = 0;
  aux.rollbackAuxSwitch(plan, { fs, exec, log: () => {} });
  assert.equal(fs.existsSync(dropIn.path), false, 'rollback deleted the drop-in');
  assert.equal(fs.existsSync(path.dirname(dropIn.path)), false, 'rollback removed the `.d` dir it created');
  serviceUnit.runCommands(exec, [{ file: 'systemctl', args: ['--user', 'enable', LEGACY.serviceUnit] }], { log: () => {} });
  const enableCall = calls.find((call) => call.line === `systemctl --user enable ${LEGACY.serviceUnit}`);
  assert.ok(enableCall, 'the legacy unit was re-enabled');
  assert.equal(enableCall.dropInExists, false, 'the drop-in is deleted BEFORE the re-enable');
  assert.equal(sha256(legacyUnitPath), crypto.createHash('sha256').update(legacyBytes).digest('hex'), 'the legacy unit file is unchanged');
});

test('no drop-in and no daemon-reload when the legacy unit is not installed', (t) => {
  const home = tmpHome(t);
  // The unit dir exists (other units are installed) but the legacy unit itself does not.
  fs.mkdirSync(path.join(home, '.config', 'systemd', 'user'), { recursive: true });
  const plan = aux.planAuxSwitch([], {
    platform: 'linux', home, newCheckout: path.join(home, 'new'), legacyCheckout: path.join(home, 'legacy'), uid: UID, fs,
  });
  assert.equal(plan.retireLegacy, null, 'nothing to retire without the legacy unit file');
  const calls = [];
  const exec = (file, args = []) => { calls.push(`${file} ${args.join(' ')}`); return { status: 0, stdout: '', stderr: '' }; };
  const applied = aux.applyAuxSwitch(plan, { fs, exec, log: () => {} });
  assert.deepEqual(applied.steps, []);
  assert.deepEqual(calls, [], 'no daemon-reload is run for a unit that is not there');
});

test('darwin plans no drop-in (launchd has none) and applies nothing extra', (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'Library', 'LaunchAgents', `${LEGACY.serviceLabel}.plist`), '<?xml version="1.0"?>\n<plist version="1.0"><dict></dict></plist>\n');
  const plan = aux.planAuxSwitch([], {
    platform: 'darwin', home, newCheckout: path.join(home, 'new'), legacyCheckout: path.join(home, 'legacy'), uid: UID, fs,
  });
  assert.equal(plan.retireLegacy, null);
  assert.equal(serviceUnit.retiredLegacyDropIn({ home, legacyUnit: null, checkoutUnit: null }).path, null);
});

test('dry run of the aux step writes no drop-in and runs nothing', (t) => {
  const home = tmpHome(t);
  const unitDir = path.join(home, '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  fs.writeFileSync(path.join(unitDir, LEGACY.serviceUnit), '[Service]\nExecStart=/usr/bin/node /legacy/bin/server.js\n');
  const plan = aux.planAuxSwitch([], {
    platform: 'linux', home, newCheckout: path.join(home, 'new'), legacyCheckout: path.join(home, 'legacy'), uid: UID, fs,
  });
  const calls = [];
  const exec = (file, args = []) => { calls.push(`${file} ${args.join(' ')}`); return { status: 0, stdout: '', stderr: '' }; };
  aux.applyAuxSwitch(plan, { fs, exec, dryRun: true, log: () => {} });
  assert.equal(fs.existsSync(plan.retireLegacy.path), false);
  assert.deepEqual(calls, []);
});

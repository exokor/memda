'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// CB-12: the aux-units step (packages/installer/lib/cutover/aux-units.js). Everything runs against a temp HOME
// with an injected exec, so no real systemctl/launchctl ever runs and no real home is touched.
//
// The fixtures are SYNTHETIC jobs (`example-*`) whose service definitions name a fake legacy checkout,
// a fake legacy data home, or somewhere else entirely -- never an owner job, machine or checkout. One
// unit seeds a sentinel value in its `Environment=` line; the discovery test asserts that value appears
// nowhere in what discovery or planning returns.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CURRENT, LEGACY } = require('../lib/brand');
const serviceUnit = require('../lib/service-unit');
const aux = require('../lib/cutover/aux-units');

// A sentinel that must never leave the unit file (it lives in an `Environment=` line).
const SENTINEL = 'EXAMPLE_SENTINEL_VALUE_must_not_leak';
const UID = 501;

function tmpRoot(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-aux-units-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A synthetic machine: a HOME, a legacy checkout, a legacy data home and the new checkout. The script
// files exist in both checkouts unless `newScripts` says otherwise, so a pure prefix swap has a target.
function makeWorld(t, { platform = 'linux', newScripts = ['nightly.js', 'renew.js', 'forward.js'] } = {}) {
  const root = tmpRoot(t);
  const home = path.join(root, 'home');
  const legacyCheckout = path.join(root, 'legacy-checkout');
  const legacyHome = path.join(root, 'legacy-home');
  const newCheckout = path.join(root, 'new-checkout');
  const unitDir = aux.unitDirFor(platform, home);
  for (const dir of [path.join(legacyCheckout, 'scripts'), path.join(legacyHome, 'launchers'), unitDir, path.join(newCheckout, 'scripts')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const name of ['nightly.js', 'renew.js', 'forward.js']) fs.writeFileSync(path.join(legacyCheckout, 'scripts', name), `// ${name}\n`);
  for (const name of newScripts) fs.writeFileSync(path.join(newCheckout, 'scripts', name), `// ${name}\n`);
  fs.writeFileSync(path.join(legacyHome, 'launchers', 'run.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(home, 'other.js'), '// elsewhere\n');
  return { root, home, legacyCheckout, legacyHome, newCheckout, unitDir };
}

function legacyUnit({ checkout, dataHome, sentinel = false }) {
  return [
    '[Unit]',
    'Description=example tunnel',
    '',
    '[Service]',
    `WorkingDirectory=${checkout}`,
    `ExecStart=/usr/bin/node ${checkout}/scripts/nightly.js tick`,
    ...(dataHome ? [`EnvironmentFile=-${dataHome}/.env`] : []),
    ...(sentinel ? [`Environment=EXAMPLE_TOKEN=${SENTINEL}`] : []),
    'Restart=on-failure',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

// A legacy nightly job's unit shape: a quoted absolute node plus a quoted script path.
function quotedUnit(checkout, script) {
  return [
    '[Service]',
    'Type=oneshot',
    `ExecStart="/usr/bin/node" "${checkout}/scripts/${script}" tick`,
    '',
  ].join('\n');
}

function forwardPlist(checkout) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>example.forward</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/usr/bin/ssh</string>',
    `    <string>${checkout}/scripts/forward.js</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${checkout}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>EXAMPLE_TOKEN</key>',
    `    <string>${SENTINEL}</string>`,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// Every file under `root` except `skip`: relative path -> { sha256, mode }.
function hashTree(root, skip = []) {
  const lines = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (skip.some((prefix) => full === prefix || full.startsWith(`${prefix}${path.sep}`))) continue;
      if (entry.isDirectory()) {
        walk(full);
        lines.push(`${path.relative(root, full)}/`);
      } else {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        lines.push(`${path.relative(root, full)} ${digest} ${(fs.statSync(full).mode & 0o777).toString(8)}`);
      }
    }
  };
  walk(root);
  return lines.join('\n');
}

function recordingExec() {
  const calls = [];
  const exec = (file, args = []) => { calls.push(`${file} ${args.join(' ')}`); return { status: 0, stdout: '', stderr: '' }; };
  return { exec, calls };
}

function seedLinuxWorld(t) {
  const world = makeWorld(t);
  const write = (name, text) => fs.writeFileSync(path.join(world.unitDir, name), text);
  write('example-tunnel.service', legacyUnit({ checkout: world.legacyCheckout, sentinel: true }));
  write('example-tunnel.timer', '[Timer]\nOnUnitActiveSec=30min\nUnit=example-tunnel.service\n');
  write('example-renew.service', quotedUnit(world.legacyCheckout, 'renew.js'));
  write('example-renew.timer', '[Timer]\nOnUnitActiveSec=24h\nUnit=example-renew.service\n');
  // A job whose path is the legacy DATA home: manual, never rewritten.
  write('example-data.service', [
    '[Service]',
    `ExecStart=/bin/bash ${path.join(world.legacyHome, 'launchers', 'run.sh')}`,
    '',
  ].join('\n'));
  // A job that names a path in the legacy checkout that does not exist in the new checkout: manual.
  write('example-gone.service', [
    '[Service]',
    `ExecStart=/usr/bin/node ${path.join(world.legacyCheckout, 'scripts', 'gone.js')}`,
    '',
  ].join('\n'));
  // Somewhere else entirely: not discovered.
  write('example-elsewhere.service', `[Service]\nExecStart=/usr/bin/node ${path.join(world.home, 'other.js')}\n`);
  // The two jobs the switch owns: the legacy main service and the new checkout's own unit.
  write(LEGACY.serviceUnit, `[Service]\nExecStart=/usr/bin/node ${path.join(world.legacyCheckout, 'scripts', 'nightly.js')}\n`);
  write(CURRENT.checkoutServiceUnit, `[Service]\nExecStart=/usr/bin/node ${path.join(world.newCheckout, 'scripts', 'nightly.js')}\n`);
  return world;
}

function discover(world, platform = 'linux') {
  return aux.discoverAuxJobs({ platform, home: world.home, legacyRoots: [world.legacyCheckout, world.legacyHome], fs });
}

function planFor(world, platform = 'linux') {
  return aux.planAuxSwitch(discover(world, platform), {
    platform,
    home: world.home,
    newCheckout: world.newCheckout,
    legacyCheckout: world.legacyCheckout,
    legacyHome: world.legacyHome,
    uid: UID,
    fs,
  });
}

const stepFor = (plan, id) => plan.steps.find((step) => step.id === id);

// ---- discovery ---------------------------------------------------------------------------------

test('linux discovery returns exactly the jobs that name a legacy root, and no Environment value', (t) => {
  const world = seedLinuxWorld(t);
  const jobs = discover(world);
  assert.deepEqual(jobs.map((job) => job.id), [
    'example-data.service',
    'example-gone.service',
    'example-renew.service',
    'example-tunnel.service',
  ]);
  // The main legacy service and the new checkout's own unit are the switch's, never aux jobs.
  assert.ok(!jobs.some((job) => job.unit === LEGACY.serviceUnit));
  assert.ok(!jobs.some((job) => job.unit === CURRENT.checkoutServiceUnit));
  // The job that names somewhere else is not discovered.
  assert.ok(!jobs.some((job) => job.id === 'example-elsewhere.service'));
  // Only the three allowed keys are ever returned, and the sentinel `Environment=` value is not among
  // them (the unit file itself still holds it: nothing rewrites an env line).
  for (const job of jobs) {
    for (const entry of job.paths) assert.ok(aux.LINUX_KEYS.includes(entry.key), `unexpected key ${entry.key}`);
  }
  assert.ok(!JSON.stringify(jobs).includes(SENTINEL), 'a job object must not carry an Environment value');
  assert.ok(!JSON.stringify(planFor(world)).includes(SENTINEL), 'a plan must not carry an Environment value');
  assert.ok(fs.readFileSync(path.join(world.unitDir, 'example-tunnel.service'), 'utf8').includes(SENTINEL));
  // The data-home job records the legacy data home as the root it matched.
  const data = jobs.find((job) => job.id === 'example-data.service');
  assert.deepEqual(data.legacy.map((entry) => entry.root), [world.legacyHome]);
  // The legacy-checkout jobs record the checkout as their root.
  const tunnel = jobs.find((job) => job.id === 'example-tunnel.service');
  assert.ok(tunnel.legacy.every((entry) => entry.root === world.legacyCheckout));
  // A service and its sibling timer are one job.
  assert.deepEqual(tunnel.companion, { unit: 'example-tunnel.timer', file: path.join(world.unitDir, 'example-tunnel.timer') });
  assert.equal(jobs.find((job) => job.id === 'example-renew.service').companion.unit, 'example-renew.timer');
});

test('linux discovery finds nothing when the unit directory does not exist', (t) => {
  const root = tmpRoot(t);
  const jobs = aux.discoverAuxJobs({ platform: 'linux', home: path.join(root, 'home'), legacyRoots: [path.join(root, 'legacy-checkout')], fs });
  assert.deepEqual(jobs, []);
});

test('discovery refuses an unsupported platform', () => {
  assert.throws(() => aux.discoverAuxJobs({ platform: 'win32', home: '/tmp', legacyRoots: [], fs }), /only linux and darwin/);
});

// ---- planning ----------------------------------------------------------------------------------

test('a pure prefix swap is planned as a rewrite and applied in place; a data-home job is manual', (t) => {
  const world = seedLinuxWorld(t);
  const plan = planFor(world);
  const script = path.join(world.legacyCheckout, 'scripts', 'nightly.js');
  const swapped = path.join(world.newCheckout, 'scripts', 'nightly.js');

  const tunnel = stepFor(plan, 'example-tunnel.service');
  assert.equal(tunnel.action, 'rewrite');
  // Both the WorkingDirectory and the ExecStart path are swapped (order follows the unit file).
  assert.ok(tunnel.replacements.some((item) => item.from === script && item.to === swapped));
  assert.ok(tunnel.replacements.some((item) => item.from === world.legacyCheckout && item.to === world.newCheckout));
  assert.deepEqual(tunnel.backup, { path: path.join(world.unitDir, 'example-tunnel.service'), mode: fs.statSync(path.join(world.unitDir, 'example-tunnel.service')).mode & 0o777 });
  // The timer moves with its service.
  assert.ok(tunnel.stopCommands.some((command) => command.args.includes('example-tunnel.timer')));
  assert.ok(tunnel.startCommands.some((command) => command.args.includes('example-tunnel.timer')));

  // The quoted ExecStart shape (`"@NODE_BIN@" "@ROOT@/…"`) swaps the same way.
  const renew = stepFor(plan, 'example-renew.service');
  assert.equal(renew.action, 'rewrite');
  assert.deepEqual(renew.replacements, [{ from: path.join(world.legacyCheckout, 'scripts', 'renew.js'), to: path.join(world.newCheckout, 'scripts', 'renew.js') }]);

  const data = stepFor(plan, 'example-data.service');
  assert.equal(data.action, 'manual');
  assert.equal(data.reason, aux.MANUAL_REASONS.DATA_HOME);
  assert.equal(data.backup, null);
  assert.deepEqual(data.startCommands, []);

  const gone = stepFor(plan, 'example-gone.service');
  assert.equal(gone.action, 'manual');
  assert.equal(gone.reason, aux.MANUAL_REASONS.MISSING_TARGET);
  assert.match(gone.detail, /gone\.js/);

  const { exec, calls } = recordingExec();
  const applied = aux.applyAuxSwitch(plan, { fs, exec });
  assert.deepEqual(applied.steps.map((step) => step.action), plan.steps.map((step) => step.action));
  assert.deepEqual(applied.steps.map((step) => step.action), ['manual', 'manual', 'rewrite', 'rewrite']);
  const written = fs.readFileSync(path.join(world.unitDir, 'example-tunnel.service'), 'utf8');
  assert.ok(written.includes(swapped), 'the rewritten unit names the new checkout');
  assert.ok(!written.includes(script), 'the rewritten unit no longer names the legacy checkout');
  assert.ok(written.includes(`/usr/bin/node ${swapped} tick`));
  // A manual job is disabled, never rewritten.
  assert.ok(fs.readFileSync(path.join(world.unitDir, 'example-data.service'), 'utf8').includes(world.legacyHome));
  assert.ok(calls.some((line) => line === 'systemctl --user disable --now example-tunnel.service'));
  assert.ok(calls.some((line) => line === 'systemctl --user enable --now example-tunnel.service'));
  assert.ok(calls.some((line) => line === 'systemctl --user disable --now example-data.service'));
  assert.ok(!calls.some((line) => line === 'systemctl --user enable --now example-data.service'));
  // The backup carries the original bytes and is user-private.
  const backup = tunnel.backups[0];
  assert.equal(fs.readFileSync(backup.backup, 'utf8'), legacyUnit({ checkout: world.legacyCheckout, sentinel: true }));
  assert.equal(fs.statSync(backup.backup).mode & 0o777, 0o600);
  assert.equal(backup.backup.startsWith(plan.backupDir), true);
});

test('a path that names a legacy root but is not under the checkout is manual, not a guess', (t) => {
  const world = makeWorld(t);
  const other = path.join(world.root, 'somewhere-else', 'job.js');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, '// job\n');
  fs.writeFileSync(path.join(world.unitDir, 'example-odd.service'), `[Service]\nExecStart=/usr/bin/node ${other}\n`);
  const jobs = aux.discoverAuxJobs({ platform: 'linux', home: world.home, legacyRoots: [world.root], fs });
  assert.equal(jobs.length, 1);
  const plan = aux.planAuxSwitch(jobs, { platform: 'linux', home: world.home, newCheckout: world.newCheckout, legacyCheckout: world.legacyCheckout, legacyHome: world.legacyHome, uid: UID, fs });
  assert.equal(plan.steps[0].action, 'manual');
  assert.equal(plan.steps[0].reason, aux.MANUAL_REASONS.NOT_A_SWAP);
});

test('planAuxSwitch refuses a missing home/checkout and an unsupported platform', () => {
  assert.throws(() => aux.planAuxSwitch([], { platform: 'linux', home: '', newCheckout: '/n', legacyCheckout: '/l', fs }), /needs home/);
  assert.throws(() => aux.planAuxSwitch([], { platform: 'win32', home: '/h', newCheckout: '/n', legacyCheckout: '/l', fs }), /only linux and darwin/);
});

// ---- apply / rollback --------------------------------------------------------------------------

test('apply then rollback returns the HOME tree to its exact pre-state, with disable/enable pairs', (t) => {
  const world = seedLinuxWorld(t);
  const stateDir = serviceUnit.cutoverDir(world.home, CURRENT);
  const before = hashTree(world.home, [stateDir]);
  const plan = planFor(world);
  // What the driver records in the journal at 'started' -- BEFORE the effect, so it carries no
  // `backups` at all. The rollback must still find them.
  const journalPlan = JSON.parse(JSON.stringify(plan));
  const { exec, calls } = recordingExec();

  const applied = aux.applyAuxSwitch(plan, { fs, exec });
  assert.equal(applied.ok, true);
  assert.ok(calls.some((line) => line.startsWith('systemctl --user disable --now example-tunnel.service')));
  assert.ok(calls.some((line) => line.startsWith('systemctl --user enable --now example-renew.service')));

  // The journal only ever sees the plan: it is JSON-serializable and carries no file bytes.
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(plan)));
  assert.ok(!JSON.stringify(plan).includes(SENTINEL));

  calls.length = 0;
  // The rollback reads the plan back out of the journal, so it works from the PRE-APPLY copy: the
  // in-memory `backups` array apply filled does not survive a process boundary.
  const rolled = aux.rollbackAuxSwitch(journalPlan, { fs, exec });
  assert.equal(rolled.ok, true);
  assert.deepEqual(rolled.steps, [...plan.steps].reverse().map((step) => step.id));
  assert.equal(hashTree(world.home, [stateDir]), before, 'the HOME tree is back to its pre-apply bytes and modes');
  // Every disabled job is re-enabled exactly once, and every rewritten job put back.
  for (const unit of ['example-tunnel.service', 'example-renew.service', 'example-data.service', 'example-gone.service']) {
    assert.ok(calls.includes(`systemctl --user enable --now ${unit}`), `re-enabled ${unit}`);
  }
  assert.ok(!fs.readFileSync(path.join(world.unitDir, 'example-tunnel.service'), 'utf8').includes(world.newCheckout));
});

test('a dry run of apply and rollback writes nothing and runs nothing', (t) => {
  const world = seedLinuxWorld(t);
  const stateDir = serviceUnit.cutoverDir(world.home, CURRENT);
  const before = hashTree(world.home, [stateDir]);
  const plan = planFor(world);
  const { exec, calls } = recordingExec();
  assert.equal(aux.applyAuxSwitch(plan, { fs, exec, dryRun: true }).dryRun, true);
  assert.equal(aux.rollbackAuxSwitch(plan, { fs, exec, dryRun: true }).dryRun, true);
  assert.deepEqual(calls, []);
  assert.equal(hashTree(world.home, [stateDir]), before);
  assert.ok(!fs.existsSync(stateDir), 'a dry run creates no state dir');
});

test('rollback of a plan that was never applied restores nothing and does not throw', (t) => {
  const world = seedLinuxWorld(t);
  const plan = planFor(world);
  const { exec } = recordingExec();
  assert.equal(aux.rollbackAuxSwitch(plan, { fs, exec }).ok, true);
  assert.equal(fs.readFileSync(path.join(world.unitDir, 'example-tunnel.service'), 'utf8'), legacyUnit({ checkout: world.legacyCheckout, sentinel: true }));
});

// ---- darwin ------------------------------------------------------------------------------------

test('darwin: discovery, re-render, bootout/bootstrap and rollback of the plist', (t) => {
  const world = makeWorld(t, { platform: 'darwin' });
  fs.writeFileSync(path.join(world.unitDir, 'example.forward.plist'), forwardPlist(world.legacyCheckout));
  fs.writeFileSync(path.join(world.unitDir, `${LEGACY.serviceLabel}.plist`), forwardPlist(world.legacyCheckout));
  fs.writeFileSync(path.join(world.unitDir, 'example.elsewhere.plist'), forwardPlist(world.home));

  const jobs = aux.discoverAuxJobs({ platform: 'darwin', home: world.home, legacyRoots: [world.legacyCheckout, world.legacyHome], fs });
  assert.deepEqual(jobs.map((job) => job.id), ['example.forward.plist']);
  assert.equal(jobs[0].label, 'example.forward');
  assert.ok(!JSON.stringify(jobs).includes(SENTINEL), 'a plist EnvironmentVariables value is never read');

  const plan = aux.planAuxSwitch(jobs, { platform: 'darwin', home: world.home, newCheckout: world.newCheckout, legacyCheckout: world.legacyCheckout, legacyHome: world.legacyHome, uid: UID, fs });
  assert.equal(plan.steps[0].action, 'rewrite');
  // The mode the plist had BEFORE the rewrite -- the rollback must restore it, not the backup's 0600.
  const plist = path.join(world.unitDir, 'example.forward.plist');
  const originalMode = fs.statSync(plist).mode & 0o777;
  const journalPlan = JSON.parse(JSON.stringify(plan));
  const { exec, calls } = recordingExec();
  aux.applyAuxSwitch(plan, { fs, exec });
  assert.deepEqual(calls, [
    `launchctl bootout gui/${UID}/example.forward`,
    `launchctl bootstrap gui/${UID} ${plist}`,
  ]);
  const rewritten = fs.readFileSync(plist, 'utf8');
  assert.ok(rewritten.includes(path.join(world.newCheckout, 'scripts', 'forward.js')));
  assert.ok(!rewritten.includes(world.legacyCheckout));

  calls.length = 0;
  // The journal round-trip again: the moved-aside plist must be found from the pre-apply plan alone.
  aux.rollbackAuxSwitch(journalPlan, { fs, exec });
  assert.equal(fs.readFileSync(plist, 'utf8'), forwardPlist(world.legacyCheckout));
  assert.equal(fs.statSync(plist).mode & 0o777, originalMode);
  assert.deepEqual(calls, [`launchctl bootstrap gui/${UID} ${plist}`]);
  // The moved-aside original is kept in the switch's own state dir (user-private), not deleted.
  const backup = path.join(plan.backupDir, '0-example.forward.plist');
  assert.equal(fs.readFileSync(backup, 'utf8'), forwardPlist(world.legacyCheckout));
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
});

// ---- the relay client job ----------------------------------------------------------------------

// The per-instance relay client job (the relay plugin installs it): a linux systemd unit
// `ctm-relay-client-<12 hex>.service` or a launchd label under `local.ctm-relay-client`. Its program
// runs from a checkout OUTSIDE the legacy data home, and its ONLY legacy references are the data-home
// paths in its `--config/--state/--ingress/--policy` args.
const RELAY_INSTANCE = '0f1e2d3c4b5a'; // exactly 12 hex
const RELAY_LINUX_UNIT = `ctm-relay-client-${RELAY_INSTANCE}.service`;
const RELAY_DARWIN_LABEL = `local.ctm-relay-client.${RELAY_INSTANCE}`;

// The relay client's own checkout: a directory under the temp root, outside the legacy data home and
// outside both legacy roots, so its program is not itself a legacy reference.
function relayCheckout(world) {
  const bin = path.join(world.root, 'relay-checkout', 'plugins', 'relay', 'bin', 'ctm-relay-client.js');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '// relay client\n');
  return bin;
}

function relayLinuxUnit({ bin, dataHome }) {
  return [
    '[Service]',
    'Type=simple',
    `ExecStart=/usr/bin/node ${bin} run --config ${dataHome}/data/relay/client/tunnel.json --state ${dataHome}/data/relay/client/state.json --ingress ${dataHome}/data/relay/ingress.sock --policy ${dataHome}/data/relay/settings.json --instance ${RELAY_INSTANCE}`,
    '',
  ].join('\n');
}

function relayPlist({ label, bin, dataHome }) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${label}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/usr/bin/node</string>',
    `    <string>${bin}</string>`,
    '    <string>run</string>',
    '    <string>--config</string>',
    `    <string>${dataHome}/data/relay/client/tunnel.json</string>`,
    '    <string>--state</string>',
    `    <string>${dataHome}/data/relay/client/state.json</string>`,
    '    <string>--ingress</string>',
    `    <string>${dataHome}/data/relay/ingress.sock</string>`,
    '    <string>--policy</string>',
    `    <string>${dataHome}/data/relay/settings.json</string>`,
    '  </array>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function planWithData(world, jobs, platform = 'linux') {
  return aux.planAuxSwitch(jobs, {
    platform,
    home: world.home,
    newCheckout: world.newCheckout,
    legacyCheckout: world.legacyCheckout,
    legacyHome: world.legacyHome,
    newDataHome: path.join(world.home, CURRENT.homeDirName),
    uid: UID,
    fs,
  });
}

test('linux: a per-instance relay client job is stopped, rewritten onto the new data home and started again', (t) => {
  const world = makeWorld(t);
  const bin = relayCheckout(world);
  const file = path.join(world.unitDir, RELAY_LINUX_UNIT);
  const original = relayLinuxUnit({ bin, dataHome: world.legacyHome });
  fs.writeFileSync(file, original);

  const jobs = discover(world);
  assert.deepEqual(jobs.map((job) => job.id), [RELAY_LINUX_UNIT]);

  const newDataHome = path.join(world.home, CURRENT.homeDirName);
  const plan = planWithData(world, jobs);
  const step = plan.steps[0];
  assert.equal(step.action, 'rewrite');
  assert.equal(step.relayClient, true);
  assert.equal(step.reason, null);
  // Only the four data-home args are re-pointed, in the order the unit names them; the program (in its
  // own checkout) is not a legacy reference and is untouched.
  assert.deepEqual(step.replacements.map((item) => item.from), [
    path.join(world.legacyHome, 'data', 'relay', 'client', 'tunnel.json'),
    path.join(world.legacyHome, 'data', 'relay', 'client', 'state.json'),
    path.join(world.legacyHome, 'data', 'relay', 'ingress.sock'),
    path.join(world.legacyHome, 'data', 'relay', 'settings.json'),
  ]);
  for (const item of step.replacements) assert.equal(item.to, item.from.replace(world.legacyHome, newDataHome));
  // Same stop -> rewrite -> start as any rewrite: stop the job, reload the definition, enable it again
  // --now (a FRESH process), so the service manager is no longer running the OLD ExecStart.
  assert.deepEqual(step.stopCommands, [{ file: 'systemctl', args: ['--user', 'disable', '--now', RELAY_LINUX_UNIT] }]);
  assert.deepEqual(step.startCommands, [
    { file: 'systemctl', args: ['--user', 'daemon-reload'] },
    { file: 'systemctl', args: ['--user', 'enable', '--now', RELAY_LINUX_UNIT] },
  ]);
  assert.deepEqual(step.undoCommands, step.startCommands);
  assert.equal(step.moveAside, false, 'linux keeps the unit file, like any rewrite');

  const { exec, calls } = recordingExec();
  aux.applyAuxSwitch(plan, { fs, exec });
  assert.deepEqual(calls, [
    `systemctl --user disable --now ${RELAY_LINUX_UNIT}`,
    'systemctl --user daemon-reload',
    `systemctl --user enable --now ${RELAY_LINUX_UNIT}`,
  ], 'the job is stopped, the definition reloaded and the job started again');
  const written = fs.readFileSync(file, 'utf8');
  assert.ok(written.includes(path.join(newDataHome, 'data', 'relay', 'client', 'tunnel.json')), 'the rewritten unit names the new data home');
  assert.ok(written.includes(bin), 'the program path is untouched');
  assert.ok(!written.includes(world.legacyHome), 'no legacy data-home path remains');
  // The backup carries the original bytes and is user-private.
  const backup = step.backups[0];
  assert.equal(fs.readFileSync(backup.backup, 'utf8'), original);
  assert.equal(fs.statSync(backup.backup).mode & 0o777, 0o600);
});

test('darwin: a per-instance relay client plist is stopped, rewritten and bootstrapped again', (t) => {
  const world = makeWorld(t, { platform: 'darwin' });
  const bin = relayCheckout(world);
  const file = path.join(world.unitDir, `${RELAY_DARWIN_LABEL}.plist`);
  const original = relayPlist({ label: RELAY_DARWIN_LABEL, bin, dataHome: world.legacyHome });
  fs.writeFileSync(file, original);

  const jobs = aux.discoverAuxJobs({ platform: 'darwin', home: world.home, legacyRoots: [world.legacyCheckout, world.legacyHome], fs });
  assert.deepEqual(jobs.map((job) => job.id), [`${RELAY_DARWIN_LABEL}.plist`]);
  assert.equal(jobs[0].label, RELAY_DARWIN_LABEL);

  const newDataHome = path.join(world.home, CURRENT.homeDirName);
  const plan = planWithData(world, jobs, 'darwin');
  const step = plan.steps[0];
  assert.equal(step.action, 'rewrite');
  assert.equal(step.relayClient, true);
  // Same bootout -> rewrite -> bootstrap as any rewrite, and the plist is MOVED into the backup dir
  // like any darwin rewrite (launchd boots the job out by label anyway).
  assert.equal(step.moveAside, true);
  assert.deepEqual(step.stopCommands, [{ file: 'launchctl', args: ['bootout', `gui/${UID}/${RELAY_DARWIN_LABEL}`] }]);
  assert.deepEqual(step.startCommands, [{ file: 'launchctl', args: ['bootstrap', `gui/${UID}`, file] }]);
  assert.deepEqual(step.undoCommands, step.startCommands);

  const journalPlan = JSON.parse(JSON.stringify(plan));
  const { exec, calls } = recordingExec();
  aux.applyAuxSwitch(plan, { fs, exec });
  assert.deepEqual(calls, [
    `launchctl bootout gui/${UID}/${RELAY_DARWIN_LABEL}`,
    `launchctl bootstrap gui/${UID} ${file}`,
  ], 'the job is booted out, the plist rewritten and the job bootstrapped again');
  const rewritten = fs.readFileSync(file, 'utf8');
  assert.ok(rewritten.includes(path.join(newDataHome, 'data', 'relay', 'client', 'tunnel.json')));
  assert.ok(!rewritten.includes(world.legacyHome));
  assert.equal(fs.existsSync(file), true, 'the rewritten plist is where launchd reads it');
  // The moved-aside original is kept (0600) in the switch's own state dir.
  const backup = step.backups[0];
  assert.equal(fs.readFileSync(backup.backup, 'utf8'), original);
  assert.equal(fs.statSync(backup.backup).mode & 0o777, 0o600);

  // A rollback from the journal copy (which carries no `backups` array) restores the original bytes
  // and bootstraps the original job again.
  calls.length = 0;
  aux.rollbackAuxSwitch(journalPlan, { fs, exec });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(calls, [`launchctl bootstrap gui/${UID} ${file}`]);
});

test('anything else under the legacy data home stays manual, exactly as today', (t) => {
  const world = makeWorld(t);
  const write = (name, execStart) => fs.writeFileSync(path.join(world.unitDir, name), `[Service]\nExecStart=${execStart}\n`);
  // A non-relay job under <old>/data: manual (the DATA_HOME rule).
  write('example-data.service', `/bin/bash ${path.join(world.legacyHome, 'data', 'job.sh')}`);
  // A relay-shaped name whose program is NOT ctm-relay-client.js: manual.
  write(`ctm-relay-client-${RELAY_INSTANCE}.service`, `/usr/bin/node ${path.join(world.legacyHome, 'data', 'relay', 'other.js')}`);
  // A relay-named job running ctm-relay-client.js but whose data path is NOT under <old>/data: manual.
  const bin = relayCheckout(world);
  write('ctm-relay-client-112233445566.service', `/usr/bin/node ${bin} run --config ${path.join(world.legacyHome, 'config', 'relay.json')}`);

  const jobs = discover(world);
  const plan = planWithData(world, jobs);
  for (const step of plan.steps) {
    assert.equal(step.action, 'manual', `${step.id} must stay manual`);
    assert.equal(step.reason, aux.MANUAL_REASONS.DATA_HOME);
  }
});

test('planAuxSwitch refuses when a relay definition vanished between discovery and planning', (t) => {
  const world = makeWorld(t);
  const bin = relayCheckout(world);
  const file = path.join(world.unitDir, RELAY_LINUX_UNIT);
  fs.writeFileSync(file, relayLinuxUnit({ bin, dataHome: world.legacyHome }));
  const jobs = discover(world);
  fs.rmSync(file);
  assert.throws(() => planWithData(world, jobs), /no longer readable/);
});

test('a relay unit name with the wrong instance-id shape is not the relay client', () => {
  const brand = { legacy: LEGACY, current: CURRENT };
  assert.equal(aux.isRelayClientName({ platform: 'linux', unit: `ctm-relay-client-${RELAY_INSTANCE}.service` }, brand), true);
  assert.equal(aux.isRelayClientName({ platform: 'linux', unit: 'ctm-relay-client-abc.service' }, brand), false, 'too few hex chars');
  assert.equal(aux.isRelayClientName({ platform: 'linux', unit: 'ctm-relay-client-0f1e2d3c4b5a6c.service' }, brand), false, 'too many hex chars');
  assert.equal(aux.isRelayClientName({ platform: 'linux', unit: 'ctm-relay-client-0f1e2d3c4b5g.service' }, brand), false, 'a non-hex character');
  assert.equal(aux.isRelayClientName({ platform: 'linux', unit: 'ctm-relay-client-OTHER.service' }, brand), false);
  assert.equal(aux.isRelayClientName({ platform: 'darwin', label: RELAY_DARWIN_LABEL }, brand), true);
  assert.equal(aux.isRelayClientName({ platform: 'darwin', label: 'local.ctm-relay-client' }, brand), true);
  assert.equal(aux.isRelayClientName({ platform: 'darwin', label: 'com.example.other' }, brand), false);
});

// ---- namedPaths --------------------------------------------------------------------------------

test('namedPaths reads only the allowed keys and expands the home specifier', () => {
  const text = [
    '[Service]',
    'WorkingDirectory=%h/src/legacy',
    'ExecStart=/usr/bin/node /opt/legacy/scripts/run.js --flag',
    'EnvironmentFile=-%h/legacy/.env',
    'Environment=EXAMPLE_TOKEN=/opt/legacy/scripts/run.js',
    '',
  ].join('\n');
  const paths = aux.namedPaths({ platform: 'linux', text, home: '/home/user' });
  assert.deepEqual(paths, [
    { key: 'WorkingDirectory', value: '/home/user/src/legacy' },
    { key: 'ExecStart', value: '/usr/bin/node' },
    { key: 'ExecStart', value: '/opt/legacy/scripts/run.js' },
    { key: 'EnvironmentFile', value: '/home/user/legacy/.env' },
  ]);
  assert.ok(!paths.some((entry) => entry.key === 'Environment'));
  assert.equal(aux.swapPrefix('/legacy/scripts/run.js', '/legacy', '/new'), '/new/scripts/run.js');
  assert.equal(aux.swapPrefix('/other/run.js', '/legacy', '/new'), null);
  // A longer path that merely starts with the same bytes is not a match for a prefix swap.
  assert.equal(aux.swapPaths('/legacy/scripts/run.js-extended /legacy/scripts/run.js', [{ from: '/legacy/scripts/run.js', to: '/new/x.js' }]), '/legacy/scripts/run.js-extended /new/x.js');
});

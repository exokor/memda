'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The checkout service kit (packages/installer/lib/service-unit.js). Everything runs against a temp HOME
// with an injected exec, so no systemctl/launchctl ever runs and no real home is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const nodeChild = require('node:child_process');
const { EventEmitter } = require('node:events');
const brand = require('../lib/brand');
const SU = require('../lib/service-unit');
// The sandbox's fake service manager, and the guarded exec that only ever
// reaches it through CUTOVER_FAKE_SERVICE_BIN.
const { writeFakeServiceManager } = require('../lib/cutover/fake-service-manager');
const { makeServiceExec } = require('../lib/service-exec');
const { fakeDeps } = require('./helpers');
// The two layout spellings of THIS tree, resolved from the layout tables rather than written out:
// the CTM project dir (the checkout's own name here, `packages/ctm` in the OSS export) and the bin dir
// (`bin` here, `tools` in the export), which is what the export's path-literal pass rewrites in the
// kit's own `path.join(checkout, 'bin', ...)` (layout-literal-lint; tools/lib-repo-layout.js,
// packages/shared/repo-root.js -- both module specifiers the export rewrites).
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');
const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);
// The CTM package's own service entry, relative to the CTM dir. It is NOT the repo-level bin dir
// (which the export renames): the package keeps its bin/ in both layouts, so take the kit's own
// candidate instead of composing it here.
const SERVICE_ENTRY_REL = SU.ENTRY_CANDIDATES[0];

const { CURRENT, LEGACY, renameSpelling } = brand;

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-service-unit-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A checkout in the tree's own CTM layout (`CTM_DIR`) or the export layout (`packages/ctm`). The
// service entry (`<ctm dir>/<bin dir>/ctm-service-entry.js`) is the file the kit prefers;
// `entry: 'server'` omits it so the server.js fallback can be exercised.
function makeCheckout(home, layout = 'tools', name = 'checkout', { entry = 'service-entry' } = {}) {
  const root = path.join(home, name);
  const dir = layout === 'tools' ? path.join(root, CTM_DIR) : path.join(root, 'packages', 'ctm');
  fs.mkdirSync(path.dirname(path.join(dir, SERVICE_ENTRY_REL)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.js'), '// server\n');
  if (entry === 'service-entry') fs.writeFileSync(path.join(dir, SERVICE_ENTRY_REL), '// service entry\n');
  fs.mkdirSync(path.join(root, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  return root;
}

// The entry the kit should choose for a checkout/layout, given `entry`.
function expectedEntry(checkout, layout, entry) {
  const dir = layout === 'tools' ? path.join(checkout, CTM_DIR) : path.join(checkout, 'packages', 'ctm');
  return entry === 'service-entry' ? path.join(dir, SERVICE_ENTRY_REL) : path.join(dir, 'server.js');
}

// Every FILE under dir: relative path -> { sha256, mode }. Directories are not compared (an empty
// leftover directory is not a byte).
function snapshotFiles(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(path.relative(dir, full), {
        sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        mode: fs.statSync(full).mode & 0o777,
      });
    }
  };
  walk(dir);
  return out;
}

function recordedExec() {
  const calls = [];
  return { calls, exec: (file, args = []) => { calls.push([file, ...args]); return { status: 0, stdout: '', stderr: '' }; } };
}

test('linux: the unit lands under the systemd user dir and runs the checkout entry', (t) => {
  const home = tmpHome(t);
  for (const layout of ['tools', 'export']) {
    const checkout = makeCheckout(home, layout, `co-${layout}`);
    const plan = SU.planServiceInstall({
      platform: 'linux', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, brand: { legacy: LEGACY, current: CURRENT },
    });
    assert.equal(plan.serviceName, CURRENT.checkoutServiceUnit, 'the unit name is the checkout unit');
    assert.equal(plan.files[0].path, path.join(home, '.config', 'systemd', 'user', CURRENT.checkoutServiceUnit));
    const content = plan.files[0].content;
    assert.match(content, /\[Service\]/);
    assert.match(content, /Type=simple/);
    assert.match(content, new RegExp(`WorkingDirectory=${checkout}`));
    assert.match(content, new RegExp(`EnvironmentFile=-${path.join(checkout, '.env')}`));
    const entry = expectedEntry(checkout, layout, 'service-entry');
    assert.match(content, new RegExp(`ExecStart=/opt/node/bin/node ${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.match(content, /Restart=on-failure/);
    assert.match(content, /RestartSec=5/);
    assert.match(content, /TimeoutStartSec=180/);
    assert.match(content, /WantedBy=default\.target/);
    assert.match(content, /Environment=CTM_PORT=3456/);
    assert.deepEqual(plan.commands, [{ file: 'systemctl', args: ['--user', 'daemon-reload'] }]);
    assert.deepEqual(plan.startCommands, [{ file: 'systemctl', args: ['--user', 'enable', '--now', CURRENT.checkoutServiceUnit] }]);
  }
});

test('linux: a checkout that is neither layout is refused, naming both candidates', (t) => {
  const home = tmpHome(t);
  const checkout = path.join(home, 'empty');
  fs.mkdirSync(checkout, { recursive: true });
  assert.throws(() => SU.planServiceInstall({
    platform: 'linux', home, checkout, nodeBin: '/n', port: 1, brand: { legacy: LEGACY, current: CURRENT },
  }), /no CTM entry/);
});

test('darwin: neither the plist nor the launcher carries a .env value, and the launcher does not source it', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home, 'export');
  const secret = 'sk-sentinel-do-not-leak-0123456789';
  fs.writeFileSync(path.join(checkout, '.env'), `SOME_API_KEY=${secret}\nCTM_PORT=3456\n`);
  const plan = SU.planServiceInstall({
    platform: 'darwin', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, uid: 501, brand: { legacy: LEGACY, current: CURRENT },
  });
  const plist = plan.files.find((file) => file.path.endsWith('.plist'));
  const launcher = plan.files.find((file) => file.path.endsWith(SU.LAUNCHER_NAME));
  assert.equal(plist.path, path.join(home, 'Library', 'LaunchAgents', `${CURRENT.serviceLabel}.plist`));
  assert.ok(!plist.content.includes(secret), 'a .env value must never appear in the plist');
  assert.ok(!plist.content.includes('SOME_API_KEY'), 'a .env key must never appear in the plist');
  assert.equal(launcher.path, SU.launcherPath(home, CURRENT));
  // The launcher must NOT source the .env in the shell: dotenv is not shell, so a value containing
  // `$(...)` or backticks would execute. The process loads it itself.
  assert.ok(!launcher.content.includes(secret), 'no .env value in the launcher');
  assert.ok(!launcher.content.includes('SOME_API_KEY'), 'no .env key in the launcher');
  assert.ok(!launcher.content.includes('.env'), 'the launcher never names the .env');
  assert.ok(!/^\s*(set -a|\.|source)\b/m.test(launcher.content), 'no `set -a`/`source`/`.` of the .env');
  const entry = expectedEntry(checkout, 'export', 'service-entry');
  assert.match(launcher.content, new RegExp(`^cd "${checkout}" \\|\\| exit 78$`, 'm'));
  assert.match(launcher.content, new RegExp(`^exec "/opt/node/bin/node" "${entry}"$`, 'm'));
  assert.match(plist.content, /<key>ProgramArguments<\/key>/);
  assert.match(plist.content, new RegExp(launcher.path));
  assert.match(plist.content, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist.content, new RegExp(path.join(home, CURRENT.homeDirName, 'logs', 'ctm.log')));
  assert.equal(plan.manifest.sentinel, SU.sentinelPath(home, CURRENT));
});

test('the systemd unit keeps its EnvironmentFile (parity with the legacy unit)', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home, 'tools');
  const plan = SU.planServiceInstall({ platform: 'linux', home, checkout, nodeBin: '/n', port: 1, brand: { legacy: LEGACY, current: CURRENT } });
  assert.match(plan.files[0].content, new RegExp(`EnvironmentFile=-${path.join(checkout, '.env')}`));
});

test('install then uninstall leaves the files under HOME byte-identical', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home, 'tools');
  const { calls, exec } = recordedExec();
  const before = snapshotFiles(home);
  const plan = SU.planServiceInstall({ platform: 'linux', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, brand: { legacy: LEGACY, current: CURRENT } });
  const applied = SU.applyPlan(plan, { exec });
  assert.deepEqual(applied.ran, plan.commands);
  assert.ok(fs.existsSync(plan.manifestPath), 'the manifest is written beside the kit state');
  const uninstall = SU.planServiceUninstall({ home, brand: { legacy: LEGACY, current: CURRENT } });
  SU.applyUninstall(uninstall, { exec });
  assert.deepEqual(snapshotFiles(home), before, 'uninstall removes exactly what install wrote');
  assert.deepEqual(calls, [
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'disable', '--now', CURRENT.checkoutServiceUnit],
  ]);
});

test('a replaced file is backed up on install and restored byte for byte on uninstall', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home, 'tools');
  const unit = path.join(home, '.config', 'systemd', 'user', CURRENT.checkoutServiceUnit);
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  const original = '# the operator\'s own unit\n[Service]\nExecStart=/bin/true\n';
  fs.writeFileSync(unit, original, { mode: 0o640 });
  const { exec } = recordedExec();

  const plan = SU.planServiceInstall({ platform: 'linux', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, brand: { legacy: LEGACY, current: CURRENT } });
  assert.deepEqual(plan.replace, [unit], 'the existing unit is the file this install replaces');
  SU.applyPlan(plan, { exec });
  assert.notEqual(fs.readFileSync(unit, 'utf8'), original, 'install overwrote it');
  const manifest = JSON.parse(fs.readFileSync(plan.manifestPath, 'utf8'));
  assert.equal(manifest.backedUp.length, 1);

  const uninstall = SU.planServiceUninstall({ home, brand: { legacy: LEGACY, current: CURRENT } });
  SU.applyUninstall(uninstall, { exec });
  assert.equal(fs.readFileSync(unit, 'utf8'), original, 'the original bytes are back');
  assert.equal(fs.statSync(unit).mode & 0o777, 0o640, 'and so is its mode');
});

test('a dry run writes nothing and runs nothing', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home, 'tools');
  const before = snapshotFiles(home);
  const { calls, exec } = recordedExec();
  const plan = SU.planServiceInstall({ platform: 'linux', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, brand: { legacy: LEGACY, current: CURRENT } });
  const out = SU.applyPlan(plan, { exec, dryRun: true });
  assert.equal(out.dryRun, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshotFiles(home), before);
});

test('linux: the legacy unit is only disabled (kept on disk); darwin returns no stop command', () => {
  const linux = SU.planLegacyDisable({ platform: 'linux', brand: { legacy: LEGACY, current: CURRENT } });
  assert.equal(linux.unit, LEGACY.serviceUnit);
  assert.deepEqual(linux.commands, [{ file: 'systemctl', args: ['--user', 'disable', LEGACY.serviceUnit] }]);
  const darwin = SU.planLegacyDisable({ platform: 'darwin', brand: { legacy: LEGACY, current: CURRENT } });
  assert.deepEqual(darwin.commands, [], 'the migrator already booted the legacy label out');
});

test('the checkout unit name spells the brand and never equals the legacy unit, in both spellings', () => {
  // tools: equal-to-legacy brand, so the two units differ only because the new one spells the brand.
  assert.equal(CURRENT.checkoutServiceUnit, 'memda.service');
  assert.equal(CURRENT.serviceUnit, 'ctm.service');
  assert.notEqual(CURRENT.checkoutServiceUnit, CURRENT.serviceUnit);
  // the export side, as the export transform rewrites the brand spellings.
  const EXPORT_SPELLINGS = Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']);
  const exported = {
    checkoutServiceUnit: renameSpelling(LEGACY.checkoutServiceUnit, LEGACY.spellings, EXPORT_SPELLINGS),
    serviceUnit: renameSpelling(LEGACY.serviceUnit, LEGACY.spellings, EXPORT_SPELLINGS),
  };
  assert.equal(exported.checkoutServiceUnit, 'memda.service');
  assert.equal(exported.serviceUnit, 'ctm.service');
  assert.notEqual(exported.checkoutServiceUnit, exported.serviceUnit, 'the new unit is distinct from the legacy one in the export too');
});

test('the data-dir env keys are the legacy spellings with the current ones derived', () => {
  // Spelled structurally, not as literals: the export renames brand spellings in this file, while
  // LEGACY sits in brand.js's keep block and is never renamed. CURRENT is derived from LEGACY.
  assert.equal(LEGACY.dataDirEnvKeys.length, 2);
  assert.equal(LEGACY.dataDirEnvKeys[0], 'CTM_DATA_DIR', 'the CTM key carries no brand spelling');
  const brandKey = LEGACY.dataDirEnvKeys[1];
  assert.ok(brandKey.endsWith('_DATA_DIR') && LEGACY.spellings.includes(brandKey.slice(0, -'_DATA_DIR'.length)), 'the second key is <legacy brand>_DATA_DIR');
  assert.deepEqual([...CURRENT.dataDirEnvKeys], LEGACY.dataDirEnvKeys.map((key) => renameSpelling(key, LEGACY.spellings, CURRENT.spellings)));
});

test('the files the kit plans are user-private: plist/unit 0600, launcher 0700', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home, 'tools');
  const darwin = SU.planServiceInstall({ platform: 'darwin', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, uid: 501, brand: { legacy: LEGACY, current: CURRENT } });
  const plist = darwin.files.find((file) => file.path.endsWith('.plist'));
  const launcher = darwin.files.find((file) => file.path.endsWith(SU.LAUNCHER_NAME));
  assert.equal(plist.mode, 0o600, 'the plist is 0600 (it names the checkout, its logs and the port)');
  assert.equal(launcher.mode, 0o700, 'the launcher is executable by its owner only');
  const linux = SU.planServiceInstall({ platform: 'linux', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, brand: { legacy: LEGACY, current: CURRENT } });
  assert.equal(linux.files[0].mode, 0o600, 'the systemd unit is 0600 too');
  assert.deepEqual(linux.dirs, [], 'linux writes no log directory');
});

test('applyPlan writes those modes on disk and creates the log dir', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home, 'tools');
  const { calls, exec } = recordedExec();
  const plan = SU.planServiceInstall({ platform: 'darwin', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, uid: 501, brand: { legacy: LEGACY, current: CURRENT } });
  SU.applyPlan(plan, { exec });
  for (const file of plan.files) {
    assert.equal(fs.statSync(file.path).mode & 0o777, file.mode, `${file.path} landed at its own mode`);
    assert.equal(fs.statSync(file.path).mode & 0o077, 0, `${file.path} is not readable by group or other`);
  }
  assert.equal(fs.statSync(plan.manifestPath).mode & 0o777, 0o600, 'the manifest is 0600');
  assert.deepEqual(calls, [], 'darwin runs no install command of its own');
  // launchd opens StandardOutPath itself and never creates its directory (install-service.sh mkdir -p'd it).
  assert.ok(fs.statSync(path.join(home, CURRENT.homeDirName, 'logs')).isDirectory(), 'the log dir exists');
});

test('legacyPlistPath names the LEGACY label under the home LaunchAgents dir', () => {
  assert.equal(
    SU.legacyPlistPath('/tmp/some-home', { legacy: LEGACY, current: CURRENT }),
    path.join('/tmp/some-home', 'Library', 'LaunchAgents', `${LEGACY.serviceLabel}.plist`),
  );
});

test('resolveServerEntry prefers the service entry, falls back to server.js, for both layouts', (t) => {
  const home = tmpHome(t);
  // tools layout, service entry present
  const tools = makeCheckout(home, 'tools', 'tools');
  assert.equal(SU.resolveServerEntry(tools), expectedEntry(tools, 'tools', 'service-entry'));
  // same checkout without the service entry -> server.js
  fs.rmSync(path.join(tools, CTM_DIR, SERVICE_ENTRY_REL));
  assert.equal(SU.resolveServerEntry(tools), path.join(tools, CTM_DIR, 'server.js'));
  // export layout
  const exported = makeCheckout(home, 'export', 'exported');
  assert.equal(SU.resolveServerEntry(exported), expectedEntry(exported, 'export', 'service-entry'));
  fs.rmSync(path.join(exported, 'packages', 'ctm', SERVICE_ENTRY_REL));
  assert.equal(SU.resolveServerEntry(exported), path.join(exported, 'packages', 'ctm', 'server.js'));
});

// --- The win32 service -------------------------------------------------
//
// Every win32 branch is reached from Linux with `platform: 'win32'` and injected dependencies; no
// `schtasks`, no PowerShell and no real service manager runs. The fixture paths are made up.

const WIN_HOME = 'C:\\Users\\example-user';
const WIN_CHECKOUT = 'C:\\Users\\example-user\\memda';
const WIN_NODE = 'C:\\Users\\example-user\\memda\\runtimes\\24.22.0\\win32-x64\\runtime\\node.exe';
const WIN_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const FIXED_ENDPOINT = Object.freeze({
  kind: 'pipe', address: '\\\\.\\pipe\\memda-0123456789abcdef0123456789abcdef',
  id: '0123456789abcdef0123456789abcdef', secretHex: 'ab'.repeat(32),
});

// A filesystem that reports the CTM service entry as present, so the win32 plan renders deterministic
// paths without building a Windows-shaped tree on Linux. Only the entry under THIS tree's own CTM dir
// exists: accepting any candidate dir let the kit's first candidate win, which is the tools spelling in
// every layout, so the exported tree's plan named a CTM dir it does not have.
const winFs = { existsSync: (p) => SU.ENTRY_CANDIDATES.some((rel) => String(p) === path.join(WIN_CHECKOUT, CTM_DIR, rel)) };

function win32Plan(overrides = {}) {
  return SU.planServiceInstall({
    platform: 'win32',
    home: WIN_HOME,
    checkout: WIN_CHECKOUT,
    nodeBin: WIN_NODE,
    port: 3456,
    userSid: WIN_SID,
    endpoint: FIXED_ENDPOINT,
    fs: winFs,
    brand: { legacy: LEGACY, current: CURRENT },
    ...overrides,
  });
}

test('win32: the plan is the task XML and launch.json, and its commands are the schtasks lines', () => {
  const plan = win32Plan();
  const label = CURRENT.serviceLabel;
  const dir = path.join(WIN_HOME, CURRENT.homeDirName, 'service', label);
  assert.deepEqual(plan.files.map((file) => file.path), [
    path.join(dir, 'task.xml'),
    path.join(dir, 'launch.json'),
  ]);
  assert.equal(plan.files[0].encoding, 'utf16le', 'declares UTF-16 and the plan carries the encoding');
  assert.equal(plan.files[0].mode, 0o600);
  assert.equal(plan.files[1].mode, 0o600);
  assert.deepEqual(plan.commands, [{ file: 'schtasks', args: ['/Create', '/TN', label, '/XML', path.join(dir, 'task.xml'), '/F'] }]);
  assert.deepEqual(plan.startCommands, [{ file: 'schtasks', args: ['/Run', '/TN', label] }]);
  assert.deepEqual(plan.stopCommands, [], 'has no /End: stopping goes through the supervisor');
  assert.deepEqual(plan.queryCommands, [{ file: 'schtasks', args: ['/Query', '/TN', label, '/FO', 'CSV', '/NH'] }]);
  assert.deepEqual(plan.removeCommands, [{ file: 'schtasks', args: ['/Delete', '/TN', label, '/F'] }]);
  const launch = JSON.parse(plan.files[1].content);
  assert.deepEqual(launch, {
    schema: 1,
    node: WIN_NODE,
    entry: path.join(WIN_CHECKOUT, CTM_DIR, SERVICE_ENTRY_REL),
    cwd: WIN_CHECKOUT,
    env: { CTM_PORT: '3456', CTM_HOST: '127.0.0.1' },
    log: path.join(WIN_HOME, CURRENT.homeDirName, 'logs', 'ctm.log'),
    form: 'A',
    endpoint: FIXED_ENDPOINT,
  });
});

test('win32: the rendered task XML is the document, with the label escaped', () => {
  const label = CURRENT.serviceLabel;
  const supervisor = path.win32.join(WIN_CHECKOUT, 'bin', 'memda-supervise.js');
  const xml = win32Plan().files[0].content;
  assert.equal(xml, [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo><Description>${label}</Description></RegistrationInfo>`,
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${WIN_SID}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${WIN_SID}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    `  <Actions Context="Author"><Exec><Command>${WIN_NODE}</Command><Arguments>&quot;${supervisor}&quot; --label ${label}</Arguments>`
      + `<WorkingDirectory>${WIN_CHECKOUT}</WorkingDirectory></Exec></Actions>`,
    '</Task>',
    '',
  ].join('\n'));
  // A label carrying XML metacharacters cannot break the document (rendered, never concatenated raw).
  const escaped = win32Plan({ brand: { legacy: LEGACY, current: { ...CURRENT, serviceLabel: 'com.example&co<1>' } } }).files[0].content;
  assert.match(escaped, /<Description>com\.example&amp;co&lt;1&gt;<\/Description>/);
  assert.ok(!escaped.includes('com.example&co<1>'));
});

test('win32: no file or command on the service path names a .sh, .cmd or .ps1', () => {
  const plan = win32Plan();
  const texts = [
    ...plan.files.map((file) => `${file.path}\n${file.content}`),
    ...[...plan.commands, ...plan.startCommands, ...plan.stopCommands, ...plan.queryCommands, ...plan.removeCommands]
      .map((command) => `${command.file} ${command.args.join(' ')}`),
  ];
  for (const text of texts) assert.ok(!/\.(?:sh|cmd|ps1)\b/i.test(text), `no shell launcher on the win32 path: ${text.split('\n')[0]}`);
});

test('win32: the plan runs through the fake service manager and never executes schtasks', (t) => {
  const sandbox = tmpHome(t);
  const root = path.join(sandbox, 'sandbox');
  fs.mkdirSync(root, { recursive: true });
  const fake = writeFakeServiceManager({
    dir: path.join(sandbox, 'fakebin'),
    root,
    home: path.join(sandbox, 'home'),
    systemdUserDir: path.join(sandbox, 'systemd'),
    agentsDir: path.join(sandbox, 'agents'),
  });
  assert.ok(fake.wrappers.some((wrapper) => wrapper.endsWith(`${path.sep}schtasks`)), 'the schtasks personality is written');
  const calls = [];
  const exec = makeServiceExec({
    env: { CUTOVER_FAKE_SERVICE_BIN: fake.dir },
    realHome: false,
    run: (file, args, opts = {}) => {
      calls.push([file, ...args]);
      // The REAL generated wrapper runs, so its schtasks personality (and its call log) is exercised.
      // `spawn` is never reached: the install verb is `/Create`, which only records the task.
      const result = nodeChild.spawnSync(file, args, { encoding: 'utf8', ...opts });
      return { status: result.status === null ? 127 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
    },
  });
  // The plan is applied for real, so its home is the sandbox: the whole Windows tree the install
  // writes lands under `t`'s temp dir and never in the checkout (the rendered paths stay the same
  // shape, only their root moves).
  const plan = win32Plan({ home: path.join(sandbox, 'home') });
  SU.applyPlan(plan, { exec });
  assert.ok(calls.length > 0, 'the install command ran');
  for (const [file] of calls) assert.ok(file.startsWith(fake.dir), `every command resolved to the fake bin, not the real one: ${file}`);
  assert.ok(calls.some(([file, verb]) => file.endsWith('schtasks') && verb === '/Create'));
  // ... and the SAME exec refuses a real manager with no fake bin configured (the rule is unchanged).
  const guarded = makeServiceExec({ env: {}, realHome: false, run: () => { throw new Error('must not run'); } });
  assert.throws(() => guarded('schtasks', ['/Query', '/TN', 'com.memda.server']), /schtasks/);
  // The fake recorded the call in the shared call log (the same file the other two personalities use).
  const logged = fs.readFileSync(fake.calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const created = logged.find((entry) => entry.bin.endsWith('schtasks') && entry.argv[0] === '/Create');
  assert.ok(created, 'the schtasks personality recorded /Create');
  assert.equal(created.flavor, 'win32');
  // Its read-only verb answers with the one CSV line the caller parses, and writes no state.
  const query = nodeChild.spawnSync(path.join(fake.dir, 'schtasks'), ['/Query', '/TN', CURRENT.serviceLabel, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  assert.equal(query.status, 0);
  assert.match(query.stdout, /^"com\.memda\.server","N\/A","Ready"\n$/);
});

test('win32: the runtime comes from the release runtime policy and no script runs', () => {
  const ran = [];
  const node = SU.resolveNodeBin({
    platform: 'win32',
    arch: 'x64',
    home: WIN_HOME,
    runtimePolicy: { nodeVersion: '24.22.0' },
    run: (file, args) => { ran.push([file, ...args]); return { status: 0, stdout: '' }; },
    fs: { existsSync: (p) => String(p).endsWith(path.join('24.22.0', 'win32-x64', 'runtime', 'node.exe')) },
  });
  assert.ok(node.endsWith(path.join('24.22.0', 'win32-x64', 'runtime', 'node.exe')));
  assert.deepEqual(ran, [], 'no bash, no script and no `which` runs on win32');
  // With no policy runtime present the pinned runtime this process runs on is used -- still no script.
  const fallback = SU.resolveNodeBin({ platform: 'win32', home: WIN_HOME, fs: { existsSync: () => false }, run: () => { throw new Error('must not run'); } });
  assert.equal(fallback, process.execPath);
});

test('win32: stopService kills the tree and never looks up a process group', async (t) => {
  const home = tmpHome(t);
  let alive = true;
  const calls = { killTree: [], killGroup: [], run: [] };
  const deps = fakeDeps({
    platform: 'win32',
    isAlive: () => alive,
    killTree: async (pid, opts) => { calls.killTree.push([pid, opts]); alive = false; },
    killGroup: (pid, sig) => { calls.killGroup.push([pid, sig]); },
    run: (cmd, args) => { calls.run.push([cmd, ...args]); return { status: 0, stdout: '' }; },
  }).deps;
  fs.writeFileSync(path.join(home, 'ctm.pid'), `${JSON.stringify({ pid: 4242, port: 3456 })}\n`);
  const layout = { pidFile: path.join(home, 'ctm.pid'), source: home, dataDir: path.join(home, '.memda'), logFile: path.join(home, 'ctm.log'), root: home, logsDir: path.join(home, 'logs'), runDir: path.join(home, 'run') };
  const svc = require('../lib/service');
  const out = await svc.stopService(deps, layout, { port: 3456 }, { timeoutSeconds: 1 });
  assert.deepEqual(out, { stopped: true, pid: 4242 });
  assert.equal(calls.killTree.length, 1, 'taskkill stops the tree once');
  assert.deepEqual(calls.killGroup, [], 'no process-group signal is sent on win32');
  assert.ok(!calls.run.some(([cmd]) => cmd === 'ps'), 'the process-group lookup is skipped on win32');
});

test('win32: install then uninstall leaves the service directory empty again', (t) => {
  const home = tmpHome(t);
  const plan = SU.planServiceInstall({
    platform: 'win32', home, checkout: WIN_CHECKOUT, nodeBin: WIN_NODE, port: 3456,
    userSid: WIN_SID, endpoint: FIXED_ENDPOINT, fs: winFs, brand: { legacy: LEGACY, current: CURRENT },
  });
  const { exec } = recordedExec();
  SU.applyPlan(plan, { exec });
  const xmlPath = plan.files[0].path;
  // Declares UTF-16: the bytes on disk are a UTF-16LE document with its BOM.
  const bytes = fs.readFileSync(xmlPath);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], 'the task document carries a UTF-16 BOM');
  assert.equal(bytes.subarray(2).toString('utf16le'), plan.files[0].content);
  const manifest = JSON.parse(fs.readFileSync(plan.manifestPath, 'utf8'));
  assert.equal(manifest.platform, 'win32');
  assert.deepEqual(manifest.stopCommands, []);
  const uninstall = SU.planServiceUninstall({ home, brand: { legacy: LEGACY, current: CURRENT } });
  assert.deepEqual(uninstall.commands, [], 'win32 uninstall runs no stop verb');
  SU.applyUninstall(uninstall, { exec });
  assert.ok(!fs.existsSync(xmlPath));
});

// ── the win32 service carries the egress proxy ─────────────────────────
//
// On Windows the service env is decided in ONE place: the launch record, which
// `tools/memda-supervise.js` spreads OVER its own environment when it spawns the server (the task XML
// has no env element -- Task Scheduler's schema carries none). Two breaks are closed together:
// the plan never threaded the egress block into `launch.json`, and `start` never captured the
// invoking shell's proxy on win32. An EMPTY block makes the record byte-identical to the earlier
// render, so a user with no proxy sees no change at all.

const EGRESS_KEYS = Object.freeze([
  'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
]);
const WIN_PROXY_URL = 'http://127.0.0.1:7890';

/** The win32 entry-present stub plus a readable `.env`: the ONE read `egressEntriesFor` makes. */
function winFsWithEnv(envText) {
  return {
    existsSync: winFs.existsSync,
    readFileSync: (file) => {
      if (String(file).endsWith('.env')) return envText;
      throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    },
  };
}

/** The one `launch.json` a win32 plan writes, parsed (the win32 plan is exactly task.xml+launch.json). */
function win32LaunchRecord(plan) {
  return JSON.parse(plan.files.find((file) => file.path.endsWith('launch.json')).content);
}

test('win32: a checkout .env with CTM_EGRESS_PROXY puts all 7 egress keys in launch.json env', () => {
  const plan = win32Plan({ fs: winFsWithEnv(`CTM_EGRESS_PROXY=${WIN_PROXY_URL}\n`) });
  const launch = win32LaunchRecord(plan);
  // Port and host stay exactly where they were; the block is additive.
  assert.equal(launch.env.CTM_PORT, '3456');
  assert.equal(launch.env.CTM_HOST, '127.0.0.1');
  for (const key of EGRESS_KEYS) assert.equal(launch.env[key] !== undefined, true, key);
  assert.equal(launch.env.HTTPS_PROXY, WIN_PROXY_URL);
  assert.equal(launch.env.NO_PROXY, 'localhost,127.0.0.1,::1,.localhost,.local');
  assert.equal(launch.env.NODE_USE_ENV_PROXY, '1');
  // The task XML is NOT a second carrier: Task Scheduler's document has no env element at all.
  assert.equal(plan.files[0].content.includes('HTTPS_PROXY'), false, 'the task XML never carries env');
});

test('win32: memda-supervise spawns the server with the record\'s egress vars in process.env', async (t) => {
  const plan = win32Plan({ fs: winFsWithEnv(`CTM_EGRESS_PROXY=${WIN_PROXY_URL}\n`) });
  const launch = win32LaunchRecord(plan);
  // The REAL supervisor, with only its process-boundary deps stubbed: no child process, no clock,
  // no pipe. `baseEnv` stands in for the supervisor's own inherited environment, which the record
  // must layer OVER (Node on win32 needs the inherited SystemRoot/PATH).
  const { createSupervisor } = require('../../../tools/memda-supervise.js');
  const child = new EventEmitter();
  let spawned = null;
  const supervisor = createSupervisor({
    label: CURRENT.serviceLabel,
    readLaunch: () => launch,
    baseEnv: { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
    spawn: (file, args, options) => { spawned = { file, args, options }; return child; },
    openLog: () => 7,
    closeLog: () => {},
    listen: async () => ({ close: async () => {} }),
  });
  await supervisor.start();
  assert.equal(spawned.file, launch.node, 'the plan\'s own runtime node is spawned');
  assert.deepEqual(spawned.args, [launch.entry]);
  assert.equal(spawned.options.cwd, launch.cwd);
  for (const key of EGRESS_KEYS) assert.equal(spawned.options.env[key], launch.env[key], key);
  assert.equal(spawned.options.env.CTM_PORT, '3456');
  assert.equal(spawned.options.env.SystemRoot, 'C:\\Windows', 'the record layers OVER the inherited env');
});

test('win32: with no CTM_EGRESS_PROXY the launch record env is exactly {CTM_PORT, CTM_HOST}', () => {
  const withHostOnly = win32LaunchRecord(win32Plan({ fs: winFsWithEnv('CTM_HOST=127.0.0.1\n') }));
  const withNoEnvFile = win32LaunchRecord(win32Plan());
  const literal = '{"CTM_PORT":"3456","CTM_HOST":"127.0.0.1"}';
  assert.equal(JSON.stringify(withHostOnly.env), literal);
  assert.equal(JSON.stringify(withNoEnvFile.env), literal, 'an absent .env renders the same empty block');
  // Key order AND serialization are the earlier render: `env` is the only thing that could move.
  assert.equal(JSON.stringify(withHostOnly.env), JSON.stringify({ CTM_PORT: '3456', CTM_HOST: '127.0.0.1' }));
  // A `direct` setting is "no proxy", not a proxy -- the block stays empty.
  assert.equal(JSON.stringify(win32LaunchRecord(win32Plan({ fs: winFsWithEnv('CTM_EGRESS_PROXY=direct\n') })).env), literal);
});

// --- The generated darwin fake manager tells the truth ---------------------------------
//
// The installer tests above inject their own exec, so nothing here has to know how the fake behaves.
// These three checks pin the fake's own fidelity to real launchd -- the three facts the reinstall
// fix rests on. Each runs the generated launcher by its ABSOLUTE path, which is
// what a `CUTOVER_FAKE_SERVICE_BIN` exec does.

// Run one generated `launchctl` verb against the fake in `fake`. The generated wrapper execs the
// adapter with `launchctl` as argv[1], which is how the adapter picks the darwin personality.
function runFakeLaunchctl(fake, args) {
  const result = nodeChild.spawnSync(process.execPath, [path.join(fake.dir, 'launchctl'), ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function fakeManagerFor(t) {
  const sandbox = tmpHome(t);
  const home = path.join(sandbox, 'home');
  const fake = writeFakeServiceManager({
    dir: path.join(sandbox, 'fakebin'),
    root: path.join(sandbox, 'root'),
    home,
    systemdUserDir: path.join(home, '.config', 'systemd', 'user'),
    agentsDir: path.join(home, 'Library', 'LaunchAgents'),
  });
  const plan = SU.planServiceInstall({
    platform: 'darwin', home, checkout: makeCheckout(home, 'tools'), nodeBin: '/opt/node/bin/node', port: 3456, uid: 501,
    brand: { legacy: LEGACY, current: CURRENT },
  });
  for (const file of plan.files) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true });
    fs.writeFileSync(file.path, file.content, { mode: file.mode });
  }
  return { fake, plan, svc: `gui/501/${CURRENT.serviceLabel}` };
}

test('fake launchd: bootstrapping a loaded job exits 5 with EIO and records status 5', (t) => {
  const { fake, plan, svc } = fakeManagerFor(t);
  const plist = plan.manifest.plist;
  const first = runFakeLaunchctl(fake, ['bootstrap', 'gui/501', plist]);
  assert.equal(first.status, 0, first.stderr);
  const second = runFakeLaunchctl(fake, ['bootstrap', 'gui/501', plist]);
  assert.equal(second.status, 5);
  assert.equal(second.stderr, 'Bootstrap failed: 5: Input/output error\n');
  // The call log carries the failure, so a test can find it without reading stderr.
  const calls = fs.readFileSync(fake.calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const failed = calls.at(-1);
  assert.equal(failed.verb, 'bootstrap');
  assert.equal(failed.status, 5);
  assert.equal(failed.results[0].action, 'bootstrap-failed');
  // And `print` still reports it loaded (the first bootstrap took).
  assert.equal(runFakeLaunchctl(fake, ['print', svc]).status, 0);
});

test('fake launchd: state.lingerPrints keeps a booted-out label loaded for N prints', (t) => {
  const { fake, plan, svc } = fakeManagerFor(t);
  runFakeLaunchctl(fake, ['bootstrap', 'gui/501', plan.manifest.plist]);
  runFakeLaunchctl(fake, ['bootout', svc]);
  // Arm the linger knob the way a test would: it is plain state on disk.
  const state = JSON.parse(fs.readFileSync(fake.state, 'utf8'));
  state.lingerPrints = { ...(state.lingerPrints || {}), [CURRENT.serviceLabel]: 2 };
  fs.writeFileSync(fake.state, `${JSON.stringify(state, null, 2)}\n`);
  // The next two prints read loaded ...
  assert.equal(runFakeLaunchctl(fake, ['print', svc]).status, 0);
  assert.equal(runFakeLaunchctl(fake, ['print', svc]).status, 0);
  // ... and, the count spent, the third is gone.
  const third = runFakeLaunchctl(fake, ['print', svc]);
  assert.equal(third.status, 113);
  const after = JSON.parse(fs.readFileSync(fake.state, 'utf8'));
  assert.equal(after.lingerPrints[CURRENT.serviceLabel], 0, 'the knob is decremented, never negative');
});

test('fake launchd: printing an absent label exits 113 naming the label and uid', (t) => {
  const { fake } = fakeManagerFor(t);
  const missing = runFakeLaunchctl(fake, ['print', 'gui/501/com.example.absent']);
  assert.equal(missing.status, 113);
  assert.equal(missing.stderr, 'Could not find service "com.example.absent" in domain for user gui: 501\n');
  // An installed-but-booted-out label reads the same way (no linger armed).
  const { svc } = fakeManagerFor(t);
  assert.equal(runFakeLaunchctl(fake, ['print', svc]).status, 113);
});


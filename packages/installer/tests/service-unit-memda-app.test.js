'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The opt-in Memda.app launcher for the checkout service kit.
//
// `--memda-app` renders a plist that runs the signed app bundle executable (which posix_spawns node
// and stays its parent) instead of the ctm-service.sh script launcher, and writes the app's launch
// config. The script launcher stays the DEFAULT: without the flag the plist and launcher are
// byte-identical to the earlier rendering.
//
// Everything runs against a temp HOME with stubbed/recorded effects: no launchctl, no real
// ~/Library or ~/Applications, no app build (that module is owned by another worker and is
// intercepted here).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nodeChild = require('node:child_process');
const SU = require('../lib/service-unit');
const { CURRENT, LEGACY } = require('../lib/brand');
const { InstallError } = require('../lib/layout');
const { main } = require('../bin/create-memda');
const { fakeDeps, tmpDir } = require('./helpers');
// The CTM project dir of THIS tree (the kit resolves the server entry relative to it). The node-bin.sh
// seam is the kit's own literal `bin` dir (service-unit.js resolveNodeBin), so the fixture puts it
// there.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');

const CTM_DIR = projectDirs().ctm;
const SERVICE_ENTRY_REL = SU.ENTRY_CANDIDATES[0];
const BRAND = { legacy: LEGACY, current: CURRENT };

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-memda-app-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A checkout in this tree's CTM layout, with the service entry and the node-bin.sh resolver the kit
// reads at `<checkout>/bin/node-bin.sh` outside a dry run.
function makeCheckout(home, name = 'checkout') {
  const root = path.join(home, name);
  const dir = path.join(root, CTM_DIR);
  fs.mkdirSync(path.join(dir, path.dirname(SERVICE_ENTRY_REL)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.js'), '// server\n');
  fs.writeFileSync(path.join(dir, SERVICE_ENTRY_REL), '// service entry\n');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  return root;
}

// A stand-in app bundle: only the executable's existence is what the plan checks.
function makeBundle(home) {
  const bundlePath = SU.defaultMemdaAppBundlePath(home);
  const exec = SU.memdaAppExecPath(bundlePath);
  fs.mkdirSync(path.dirname(exec), { recursive: true });
  fs.writeFileSync(exec, '// signed app placeholder\n', { mode: 0o755 });
  return bundlePath;
}

function darwinPlan(home, checkout, overrides = {}) {
  return SU.planServiceInstall({
    platform: 'darwin', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, uid: 501,
    brand: BRAND, fs, ...overrides,
  });
}

function recordedExec() {
  const calls = [];
  return { calls, exec: (file, args = []) => { calls.push([file, ...args]); return { status: 0, stdout: '', stderr: '' }; } };
}

// Parse a rendered plist. On darwin, with libc's own plutil (the AC's rule); otherwise a regex over
// the arrays this renderer emits.
function parsePlist(text, dir) {
  if (process.platform === 'darwin') {
    const file = path.join(dir, `probe-${Math.random().toString(16).slice(2)}.plist`);
    fs.writeFileSync(file, text);
    try {
      return JSON.parse(nodeChild.execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  const arrayFor = (key) => {
    const match = text.match(new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`));
    return match ? [...match[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1]) : undefined;
  };
  return { ProgramArguments: arrayFor('ProgramArguments'), AssociatedBundleIdentifiers: arrayFor('AssociatedBundleIdentifiers') };
}

// A spy on the CLI's LAZY `require('../lib/memda-app')` (owned by another worker, absent here), so a
// test can prove whether the CLI reached the app builder at all.
function spyMemdaApp(t) {
  const Module = require('node:module');
  const calls = [];
  const original = Module._load;
  Module._load = function intercepted(request, parent, isMain) {
    if (/(^|\/)memda-app(\.js)?$/.test(String(request))) {
      calls.push({ request });
      return {
        ensureMemdaApp: (opts) => { calls.push({ calledWith: opts }); return { bundlePath: opts.bundlePath, tier: 3, rebuilt: true }; },
      };
    }
    return original.apply(this, arguments);
  };
  t.after(() => { Module._load = original; });
  return calls;
}

// --- The app plist ------------------------------------------------------------------------

test('with memdaApp the darwin plist runs the bundle executable, passes --config, and names the bundle id', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home);
  const bundlePath = makeBundle(home);
  const exec = SU.memdaAppExecPath(bundlePath);
  assert.equal(exec, path.join(bundlePath, 'Contents', 'MacOS', 'Memda'));
  assert.ok(exec.endsWith('/Memda.app/Contents/MacOS/Memda'), exec);

  const plan = darwinPlan(home, checkout, { memdaApp: { bundlePath } });
  const plist = plan.files.find((file) => file.path.endsWith('.plist'));
  const parsed = parsePlist(plist.content, home);
  assert.deepEqual(parsed.ProgramArguments, [exec, '--config', SU.memdaLaunchConfigPath(home)]);
  assert.deepEqual(parsed.AssociatedBundleIdentifiers, [SU.MEMDA_APP_BUNDLE_ID]);
  assert.equal(SU.MEMDA_APP_BUNDLE_ID, 'com.memda.app');

  // Everything else the plist carries is unchanged from the script form.
  assert.match(plist.content, /<key>WorkingDirectory<\/key>\s*<string>[^<]*<\/string>/);
  assert.match(plist.content, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist.content, /<key>StandardOutPath<\/key>/);
  assert.match(plist.content, /<key>CTM_MANAGED_BY_LAUNCHD<\/key>/);

  // The script launcher is NOT written under the flag.
  assert.equal(plan.files.some((file) => file.path.endsWith(SU.LAUNCHER_NAME)), false);
  assert.equal(plan.files.some((file) => file.path === SU.launcherPath(home, CURRENT)), false);
});

// --- the default rendering is byte-identical to the earlier output -------------------------------

// The exact bytes the earlier renderer produced, re-derived here as a checked-in literal.
// `plistContent`/`launcherContent` were verified against HEAD's module by a probe.
function expectedLauncher({ checkout, nodeBin, entry }) {
  return [
    '#!/bin/sh',
    '# rendered by create-memda (service-unit.js); the process loads its own environment file itself.',
    `cd ${JSON.stringify(checkout)} || exit 78`,
    `exec ${JSON.stringify(nodeBin)} ${JSON.stringify(entry)}`,
    '',
  ].join('\n');
}

function expectedPlist({ home, checkout, nodeBin = '/opt/node/bin/node', port = 3456 }) {
  const nodeDir = path.dirname(nodeBin);
  const launcher = path.join(home, CURRENT.homeDirName, CURRENT.binDirName, SU.LAUNCHER_NAME);
  const logs = path.join(home, CURRENT.homeDirName, 'logs');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${CURRENT.serviceLabel}</string>`,
    '  <!-- Interactive: CTM is the user\'s live workbench; keep it out of launchd\'s utility band -->',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${launcher}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${checkout}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${nodeDir}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>`,
    '    <key>HOME</key>',
    `    <string>${home}</string>`,
    '    <key>CTM_PORT</key>',
    `    <string>${port}</string>`,
    '    <key>CTM_MANAGED_BY_LAUNCHD</key>',
    '    <string>1</string>',
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>ExitTimeOut</key>',
    '  <integer>60</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${path.join(logs, 'ctm.log')}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${path.join(logs, 'ctm.err')}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

test('without memdaApp the darwin plist and launcher are byte-identical to the earlier rendering', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home);
  const plan = darwinPlan(home, checkout);
  const plist = plan.files.find((file) => file.path.endsWith('.plist'));
  const launcher = plan.files.find((file) => file.path.endsWith(SU.LAUNCHER_NAME));
  const entry = SU.resolveServerEntry(checkout, fs);

  assert.equal(plist.content, expectedPlist({ home, checkout }));
  assert.equal(launcher.content, expectedLauncher({ checkout, nodeBin: '/opt/node/bin/node', entry }));
  // No app-only key leaks into the default form, and the launcher is the single program argument.
  assert.equal(plist.content.includes('--config'), false);
  assert.equal(plist.content.includes('AssociatedBundleIdentifiers'), false);
  assert.equal(plist.content.includes('Memda.app'), false);
  assert.deepEqual(parsePlist(plist.content, home).ProgramArguments, [SU.launcherPath(home, CURRENT)]);
});

// --- the plan writes the app launch config -------------------------------------------------------

test('the plan writes launch.json 0600 in a 0700 dir with node/entry/cwd/env', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home);
  const bundlePath = makeBundle(home);
  const { exec } = recordedExec();

  const plan = darwinPlan(home, checkout, { memdaApp: { bundlePath } });
  const configPath = SU.memdaLaunchConfigPath(home);
  assert.equal(configPath, path.join(home, 'Library', 'Application Support', 'Memda', 'launch.json'));
  const configFile = plan.files.find((file) => file.path === configPath);
  assert.equal(configFile.mode, 0o600);
  assert.deepEqual(plan.dirModes, { [path.dirname(configPath)]: 0o700 });

  SU.applyPlan(plan, { fs, exec });
  const written = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(written, { node: '/opt/node/bin/node', entry: SU.resolveServerEntry(checkout, fs), cwd: checkout, env: {} });
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600, 'the launch config is 0600');
  assert.equal(fs.statSync(path.dirname(configPath)).mode & 0o777, 0o700, 'its directory is 0700');
  // The plist landed; the script launcher did not.
  assert.equal(fs.existsSync(path.join(home, 'Library', 'LaunchAgents', `${CURRENT.serviceLabel}.plist`)), true);
  assert.equal(fs.existsSync(SU.launcherPath(home, CURRENT)), false);
});

test('a pre-existing launch.json is backed up on install and restored byte for byte on uninstall', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home);
  const bundlePath = makeBundle(home);
  const configPath = SU.memdaLaunchConfigPath(home);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const original = '{"node":"/old/node","entry":"/old/entry.js","cwd":"/old","env":{}}\n';
  fs.writeFileSync(configPath, original, { mode: 0o600 });
  const { exec } = recordedExec();

  const plan = darwinPlan(home, checkout, { memdaApp: { bundlePath } });
  assert.deepEqual(plan.replace, [configPath], 'the existing config is the file this install replaces');
  SU.applyPlan(plan, { fs, exec });
  assert.notEqual(fs.readFileSync(configPath, 'utf8'), original);
  const manifest = JSON.parse(fs.readFileSync(plan.manifestPath, 'utf8'));
  assert.equal(manifest.backedUp.length, 1);
  assert.equal(manifest.backedUp[0].path, configPath);

  const uninstall = SU.planServiceUninstall({ home, uid: 501, brand: BRAND });
  SU.applyUninstall(uninstall, { fs, exec });
  assert.equal(fs.readFileSync(configPath, 'utf8'), original, 'the previous bytes are back');
});

// --- A missing app refuses rather than falling back ---------------------------------------

test('a missing bundle with the flag throws InstallError memda_app_missing and plans no plist', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home);
  const bundlePath = SU.defaultMemdaAppBundlePath(home); // never built
  let error;
  try { darwinPlan(home, checkout, { memdaApp: { bundlePath } }); } catch (e) { error = e; }
  assert.ok(error instanceof InstallError, 'an InstallError is thrown');
  assert.equal(error.code, 'memda_app_missing');
  assert.match(error.message, /--build-memda-app/, 'the message names the flag that builds it');
  assert.equal(fs.existsSync(path.join(home, 'Library', 'LaunchAgents')), false, 'no plist is planned');
});

test('only a planned build may skip the missing-app check (`willBuild`)', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home);
  const bundlePath = SU.defaultMemdaAppBundlePath(home); // never built
  // A build is planned (`--build-memda-app`, incl. its dry run): the plan is rendered for the app.
  const planned = darwinPlan(home, checkout, { memdaApp: { bundlePath }, willBuild: true });
  const plist = planned.files.find((file) => file.path.endsWith('.plist'));
  assert.deepEqual(parsePlist(plist.content, home).ProgramArguments, [SU.memdaAppExecPath(bundlePath), '--config', SU.memdaLaunchConfigPath(home)]);
  // No build planned: refuse, even though nothing is written either way.
  let error;
  try { darwinPlan(home, checkout, { memdaApp: { bundlePath }, willBuild: false }); } catch (e) { error = e; }
  assert.equal(error && error.code, 'memda_app_missing');
});

test('memdaApp on a non-darwin platform refuses by name, before resolving anything', () => {
  for (const platform of ['linux', 'win32']) {
    let error;
    try {
      SU.planServiceInstall({ platform, home: '/h', checkout: '/no/such/checkout', nodeBin: '/n', port: 1, fs, memdaApp: { bundlePath: '/b/Memda.app' } });
    } catch (e) { error = e; }
    assert.ok(error instanceof InstallError, platform);
    assert.equal(error.code, 'memda_app_darwin_only', platform);
  }
});

// --- rollback ------------------------------------------------------------------------------------

test('rollback: a run without the flag renders the script launcher again and leaves launch.json inert', (t) => {
  const home = tmpHome(t);
  const checkout = makeCheckout(home);
  const bundlePath = makeBundle(home);
  const configPath = SU.memdaLaunchConfigPath(home);
  const { exec } = recordedExec();

  // Opt in.
  SU.applyPlan(darwinPlan(home, checkout, { memdaApp: { bundlePath } }), { fs, exec });
  assert.equal(fs.existsSync(configPath), true);
  assert.equal(fs.existsSync(SU.launcherPath(home, CURRENT)), false);

  // Roll back: the SAME command, no flag.
  const rollback = darwinPlan(home, checkout);
  const plist = rollback.files.find((file) => file.path.endsWith('.plist'));
  assert.deepEqual(parsePlist(plist.content, home).ProgramArguments, [SU.launcherPath(home, CURRENT)]);
  assert.equal(plist.content.includes('AssociatedBundleIdentifiers'), false);
  SU.applyPlan(rollback, { fs, exec });
  assert.equal(fs.existsSync(SU.launcherPath(home, CURRENT)), true, 'the script launcher is written again');
  // The stale launch.json is left in place: it is inert without the app plist, and a later opt-in
  // reuses or replaces it.
  assert.equal(fs.existsSync(configPath), true, 'launch.json is left in place by the rollback');
});

// --- CLI -----------------------------------------------------------------------------------------

function cli(t, extra = {}) {
  const base = tmpDir(t);
  const f = fakeDeps({ home: base, cwd: base, ...extra });
  return { base, ...f };
}

test('CLI: service --memda-app --dry-run --json prints the memdaApp block', async (t) => {
  const c = cli(t);
  const checkout = makeCheckout(c.base);
  makeBundle(c.base); // a plain dry run still requires the app to exist
  assert.equal(await main(['service', '--checkout', checkout, '--home', c.base, '--memda-app', '--dry-run', '--json'], c.deps), 0);
  const out = JSON.parse(c.calls.logs.join('\n'));
  assert.deepEqual(out.memdaApp, {
    bundlePath: path.join(c.base, 'Applications', 'Memda.app'),
    configPath: path.join(c.base, 'Library', 'Application Support', 'Memda', 'launch.json'),
    tier: null,
  });
  // The dry run wrote the plist/config into no real home (nothing is written on a dry run).
  assert.equal(fs.existsSync(path.join(c.base, 'Library')), false);
});

test('CLI --memda-app --dry-run with a missing bundle still exits 1 naming --build-memda-app', async (t) => {
  const c = cli(t);
  const checkout = makeCheckout(c.base);
  assert.equal(await main(['service', '--checkout', checkout, '--home', c.base, '--memda-app', '--dry-run'], c.deps), 1);
  assert.match(c.calls.logs.join('\n'), /--build-memda-app/);
  assert.equal(fs.existsSync(path.join(c.base, 'Library')), false, 'nothing is written');
});

test('CLI: --build-memda-app --dry-run records "would build" and never reaches ensureMemdaApp', async (t) => {
  const calls = spyMemdaApp(t);
  const c = cli(t);
  const checkout = makeCheckout(c.base);
  // No bundle exists: only the build flag may plan past that (it plans a build).
  assert.equal(await main(['service', '--checkout', checkout, '--home', c.base, '--build-memda-app', '--dry-run'], c.deps), 0);
  assert.match(c.calls.logs.join('\n'), /would build the Memda app at /);
  assert.equal(calls.length, 0, 'the dry run never loads or calls the app builder');
});

// A `run` seam whose node-bin.sh lookup answers with a real absolute path (the running node), so the
// non-dry-run node resolution succeeds without touching the network or a node install. `launchctl print`
// answers the way a machine whose job is not loaded does -- exit 113 with launchd's own `Could not find
// service` -- so the reinstall's settle poll and its converging start both read a free job.
const nodeRun = () => (cmd, args = []) => {
  if (cmd === 'launchctl' && args[0] === 'print') return { status: 113, stdout: '', stderr: 'Could not find service\n' };
  return cmd === 'bash' ? { status: 0, stdout: `${process.execPath}\n` } : { status: 0, stdout: '' };
};

test('CLI: a real --build-memda-app calls ensureMemdaApp once and reports its tier', async (t) => {
  const calls = spyMemdaApp(t);
  // httpGet answers both readiness probes (livez on the port, /healthz on port + 1).
  const c = cli(t, { run: nodeRun(), httpGet: async () => 200 });
  const checkout = makeCheckout(c.base);
  makeBundle(c.base); // the plan checks the bundle executable exists
  assert.equal(await main(['service', '--checkout', checkout, '--home', c.base, '--build-memda-app', '--json'], c.deps), 0);
  const built = calls.find((entry) => entry.calledWith);
  assert.ok(built, 'ensureMemdaApp was called');
  assert.equal(built.calledWith.bundlePath, path.join(c.base, 'Applications', 'Memda.app'));
  assert.equal(built.calledWith.platform, 'darwin');
  const out = JSON.parse(c.calls.logs.join('\n'));
  assert.equal(out.memdaApp.tier, 3);
});

test('CLI: a real --memda-app with a missing bundle exits 1 naming --build-memda-app', async (t) => {
  const c = cli(t, { run: nodeRun() });
  const checkout = makeCheckout(c.base);
  assert.equal(await main(['service', '--checkout', checkout, '--home', c.base, '--memda-app'], c.deps), 1);
  assert.match(c.calls.logs.join('\n'), /--build-memda-app/);
  assert.equal(fs.existsSync(path.join(c.base, 'Library', 'LaunchAgents')), false);
});

'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeFs = require('node:fs');
const path = require('node:path');
const { runDoctor, doctorFailed, formatDoctor, instancePorts } = require('../lib/doctor');
const { fakeDeps, tmpDir } = require('./helpers');

const level = (results, id) => results.find((r) => r.id === id).level;
const GB = 1024 ** 3;

// `free` is the number of free bytes the fake volume reports.
async function doctor(t, overrides = {}, opts = {}, free = 50 * GB) {
  const root = tmpDir(t);
  const { deps } = fakeDeps(overrides);
  deps.fs = { ...nodeFs, statfsSync: () => ({ bavail: free, bsize: 1 }) };
  return runDoctor(deps, { layout: { root }, port: 7556, repoUrl: 'https://example.invalid/r', ...opts });
}

test('a healthy machine passes every check', async (t) => {
  const r = await doctor(t);
  assert.equal(doctorFailed(r), false);
  for (const id of ['node', 'platform', 'npm', 'git', 'xcode-clt', 'ports', 'disk', 'repo']) assert.equal(level(r, id), 'ok', id);
  assert.match(formatDoctor(r), /\[ ok \] node/);
});

test('old Node fails; node equal to the minimum passes; a higher source minimum is honoured', async (t) => {
  assert.equal(level(await doctor(t, { nodeVersion: 'v24.21.9' }), 'node'), 'fail');
  assert.equal(level(await doctor(t, { nodeVersion: 'v24.22.0' }), 'node'), 'ok');
  assert.equal(level(await doctor(t, { nodeVersion: 'v26.0.0' }, { minNode: '27.0.0' }), 'node'), 'fail');
});

test('non-macOS fails', async (t) => {
  assert.equal(level(await doctor(t, { platform: 'linux' }), 'platform'), 'fail');
});

test('missing Xcode CLT warns (does not fail); missing git warns; missing npm fails', async (t) => {
  const base = fakeDeps().deps.run;
  const r1 = await doctor(t, { run: (c, a) => (c === 'xcode-select' ? { status: 2, stdout: '' } : base(c, a)) });
  assert.equal(level(r1, 'xcode-clt'), 'warn');
  assert.equal(doctorFailed(r1), false);
  const r2 = await doctor(t, { run: (c, a) => (c === 'git' ? { status: 127, stdout: '' } : base(c, a)) });
  assert.equal(level(r2, 'git'), 'warn');
  const r3 = await doctor(t, { run: (c, a) => (c === 'npm' ? { status: 127, stdout: '' } : base(c, a)) });
  assert.equal(level(r3, 'npm'), 'fail');
});

test('busy ports are named; a running install owns its ports', async (t) => {
  const busy = new Set([7557, 7560]);
  const r = await doctor(t, { isPortFree: async (p) => !busy.has(p) });
  assert.equal(level(r, 'ports'), 'fail');
  assert.match(r.find((x) => x.id === 'ports').message, /7557, 7560/);
  assert.equal(level(await doctor(t, { isPortFree: async () => false }, { running: true }), 'ports'), 'ok');
  assert.deepEqual(instancePorts(7556), [7556, 7557, 7558, 7559, 7560]);
});

test('disk thresholds', async (t) => {
  assert.equal(level(await doctor(t, {}, {}, 0.5 * GB), 'disk'), 'fail');
  assert.equal(level(await doctor(t, {}, {}, 2 * GB), 'disk'), 'warn');
  assert.equal(level(await doctor(t, {}, {}, 50 * GB), 'disk'), 'ok');
});

test('an unset repo URL is only a warning, and irrelevant with a local source', async (t) => {
  assert.equal(level(await doctor(t, {}, { repoUrl: '' }), 'repo'), 'warn');
  const r = await doctor(t, {}, { repoUrl: '', hasLocalSource: true });
  assert.equal(r.find((x) => x.id === 'repo'), undefined);
});

test('a base port with no room for n+4 fails the ports check', async (t) => {
  const r = await doctor(t, {}, { port: 65532 });
  assert.equal(level(r, 'ports'), 'fail');
  assert.match(r.find((x) => x.id === 'ports').message, /65535/);
  assert.equal(level(await doctor(t, {}, { port: 65531 }), 'ports'), 'ok');
});

// --- the four win32 checks ---------------------------------------------------
//
// Every OS probe is injected, so the whole Windows path runs on Linux: no PowerShell, no icacls, no
// Windows machine. Each check has one pass and one fail case.

const {
  windowsBuildCheck, windowsOneDriveCheck, windowsHardLinkCheck, windowsRootsCheck,
  MIN_WINDOWS_BUILD, runDoctor: runDoctorWin,
} = require('../lib/doctor');

const WIN_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const WIN_HOME = 'C:\\Users\\example-user';
const WIN_DATA = 'C:\\Users\\example-user\\.memda';

// The ACL document the verify script prints (secure-fs aclFor), as an injected `run` would return it.
function aclRun(acl) {
  return async () => ({ stdout: JSON.stringify(acl), stderr: '' });
}

test('windows-build: 17763 passes, an older build fails', () => {
  assert.deepEqual(windowsBuildCheck({ release: '10.0.22631' }).ok, true);
  assert.equal(windowsBuildCheck({ release: '10.0.22631' }).id, 'windows-build');
  assert.equal(windowsBuildCheck({ release: `10.0.${MIN_WINDOWS_BUILD}` }).ok, true, 'the floor itself passes');
  const old = windowsBuildCheck({ release: '10.0.10240' });
  assert.equal(old.ok, false);
  assert.match(old.detail, /17763/);
  assert.equal(windowsBuildCheck({ release: '' }).ok, false);
});

test('windows-onedrive: a data directory under OneDrive fails, one outside it passes', () => {
  const ok = windowsOneDriveCheck({ env: { OneDrive: 'C:\\Users\\example-user\\OneDrive' }, dataDir: WIN_DATA });
  assert.equal(ok.ok, true);
  const fail = windowsOneDriveCheck({
    env: { OneDrive: 'C:\\Users\\example-user\\OneDrive' },
    dataDir: 'C:\\Users\\example-user\\OneDrive\\.memda',
  });
  assert.equal(fail.ok, false);
  assert.match(fail.detail, /OneDrive/);
  // A sibling whose name merely starts with the same letters is NOT under it.
  assert.equal(windowsOneDriveCheck({ env: { OneDrive: 'C:\\OneDrive' }, dataDir: 'C:\\OneDriveX\\.memda' }).ok, true);
  assert.equal(windowsOneDriveCheck({ env: {}, dataDir: WIN_DATA }).ok, true, 'no OneDrive configured is a pass');
});

test('windows-hardlink: the injected self-test decides, and a throw is a failure not a crash', () => {
  assert.equal(windowsHardLinkCheck({ dataDir: WIN_DATA, hardLinkSelfTest: () => ({ ok: true, detail: 'ok' }) }).ok, true);
  const fail = windowsHardLinkCheck({ dataDir: WIN_DATA, hardLinkSelfTest: () => ({ ok: false, detail: 'no hard links' }) });
  assert.equal(fail.ok, false);
  assert.match(fail.detail, /no hard links/);
  const threw = windowsHardLinkCheck({ dataDir: WIN_DATA, hardLinkSelfTest: () => { throw new Error('EPERM'); } });
  assert.equal(threw.ok, false);
  assert.match(threw.detail, /EPERM/);
});

test('windows-roots: both roots verified, and a rejection names the offending SID', async () => {
  const good = { user: WIN_SID, protected: true, rules: [{ sid: WIN_SID, rights: 2032127, allow: true, inherited: false }] };
  const ok = await windowsRootsCheck({
    platform: 'win32', dataRoot: WIN_DATA, home: WIN_HOME, run: aclRun(good), env: {},
    fs: { mkdirSync: () => {}, realpathSync: { native: (p) => p }, lstatSync: () => ({ isSymbolicLink: () => false }) },
  });
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /firewall/i, 'the bind address and firewall note travel with the check');
  const bad = { user: WIN_SID, protected: true, rules: [{ sid: 'S-1-1-0', rights: 2032127, allow: true, inherited: false }] };
  const fail = await windowsRootsCheck({
    platform: 'win32', dataRoot: WIN_DATA, home: WIN_HOME, run: aclRun(bad), env: {},
    fs: { mkdirSync: () => {} },
  });
  assert.equal(fail.ok, false);
  assert.match(fail.detail, /S-1-1-0/);
});

test('runDoctor on win32 reports the four checks and no macOS one', async (t) => {
  const good = { user: WIN_SID, protected: true, rules: [{ sid: WIN_SID, rights: 2032127, allow: true, inherited: false }] };
  const root = tmpDir(t);
  const { deps } = fakeDeps({
    platform: 'win32',
    release: '10.0.22631',
    env: { OneDrive: 'C:\\Users\\example-user\\OneDrive' },
    home: WIN_HOME,
    runAsync: aclRun(good),
    hardLinkSelfTest: () => ({ ok: true, detail: 'hard links work' }),
  });
  deps.fs = { ...nodeFs, statfsSync: () => ({ bavail: 50 * GB, bsize: 1 }) };
  const results = await runDoctorWin(deps, { layout: { root, dataDir: path.join(root, '.memda') }, port: 7556, repoUrl: '' });
  const ids = results.map((r) => r.id);
  for (const id of ['windows-build', 'windows-onedrive', 'windows-hardlink', 'windows-roots']) {
    assert.ok(ids.includes(id), `${id} is reported`);
    assert.equal(level(results, id), 'ok', id);
  }
  assert.ok(!ids.includes('xcode-clt'));
  assert.ok(!ids.includes('platform'), 'win32 replaces the macOS platform row');
  assert.equal(doctorFailed(results), false);
});

// --- the plugin-config brand check ---------------------------------------
//
// The rule is the plugin host's own `legacyConfigHint` (packages/shared/plugin-host), asked through a
// computed require, so the test drives it with a scratch HOME and the real rule. The legacy directory
// name is read from the installer's own brand table, never spelt here.
const { LEGACY } = require('../lib/brand.js');

function writeBrandConfig(home, dirName, body) {
  const dir = path.join(home, dirName);
  nodeFs.mkdirSync(dir, { recursive: true });
  nodeFs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(body));
}

test('a plugin list only in the legacy brand config fails plugin-config-brand', async (t) => {
  const home = tmpDir(t);
  writeBrandConfig(home, LEGACY.homeDirName, { plugins: ['/srv/plugins/voice'] });

  const r = await doctor(t, { home });

  assert.equal(level(r, 'plugin-config-brand'), 'fail');
  const row = r.find((x) => x.id === 'plugin-config-brand');
  assert.ok(row.message.includes(path.join(home, LEGACY.homeDirName, 'config.json')), row.message);
  assert.ok(row.message.includes(path.join(home, '.memda', 'config.json')), row.message);
  assert.match(row.hint, /create-memda doctor/);
  assert.equal(doctorFailed(r), true);
});

test('the same HOME passes once the current brand config lists a plugin', async (t) => {
  const home = tmpDir(t);
  writeBrandConfig(home, LEGACY.homeDirName, { plugins: ['/srv/plugins/voice'] });
  writeBrandConfig(home, '.memda', { plugins: ['/srv/plugins/voice'] });

  const r = await doctor(t, { home });

  assert.equal(level(r, 'plugin-config-brand'), 'ok');
  assert.equal(doctorFailed(r), false);
});

test('no legacy brand config at all passes', async (t) => {
  const home = tmpDir(t);
  const r = await doctor(t, { home });
  assert.equal(level(r, 'plugin-config-brand'), 'ok');
});

test('MEMDA_PLUGINS_CONFIG set passes even with a legacy brand config present', async (t) => {
  const home = tmpDir(t);
  writeBrandConfig(home, LEGACY.homeDirName, { plugins: ['/srv/plugins/voice'] });

  const r = await doctor(t, { home, env: { MEMDA_PLUGINS_CONFIG: path.join(home, 'explicit.json') } });

  assert.equal(level(r, 'plugin-config-brand'), 'ok');
});

// Shapes beyond the two ids above. Each drives the real rule through the same seam; none may throw, and a
// HOME the rule cannot read is "ok", never a guessed failure.

test('a legacy config that is a directory is unreadable, so the check passes without throwing', async (t) => {
  const home = tmpDir(t);
  nodeFs.mkdirSync(path.join(home, LEGACY.homeDirName, 'config.json'), { recursive: true });

  const r = await doctor(t, { home });

  assert.equal(level(r, 'plugin-config-brand'), 'ok');
  assert.equal(doctorFailed(r), false);
});

test('a legacy config whose only entries are non-strings strands no plugin, so the check passes', async (t) => {
  const home = tmpDir(t);
  writeBrandConfig(home, LEGACY.homeDirName, { plugins: [{ id: 'voice' }, 7, '', '   '] });

  const r = await doctor(t, { home });

  assert.equal(level(r, 'plugin-config-brand'), 'ok');
});

test('an empty-string MEMDA_PLUGINS_CONFIG is not "set": the rule still reads the current config', async (t) => {
  const home = tmpDir(t);
  writeBrandConfig(home, LEGACY.homeDirName, { plugins: ['/srv/plugins/voice'] });

  // The host itself resolves the config path the same way (`defaultConfigPath`: a truthy value wins),
  // so an empty string means "unset" on both sides and the hint still fires.
  const r = await doctor(t, { home, env: { MEMDA_PLUGINS_CONFIG: '' } });

  assert.equal(level(r, 'plugin-config-brand'), 'fail');
});

test('with no plugin host on disk there is no rule to ask, so the check is skipped rather than guessed', async (t) => {
  const home = tmpDir(t);
  writeBrandConfig(home, LEGACY.homeDirName, { plugins: ['/srv/plugins/voice'] });
  const seen = [];
  const root = tmpDir(t);
  const { deps } = fakeDeps({ home });
  // Every candidate the resolver probes is absent: this stands in for an installer whose core is not
  // unpacked yet (the check must not invent a failure from a missing core).
  deps.fs = { ...nodeFs, existsSync: (p) => { seen.push(p); return false; } };
  const results = await runDoctor(deps, { layout: { root }, port: 7556, repoUrl: 'https://example.invalid/r' });

  assert.equal(results.find((r) => r.id === 'plugin-config-brand'), undefined);
  assert.ok(seen.length > 0, 'the resolver probed the layout for a core');
});

'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// `create-memda service` for an installer-made install (lib/install-service.js), and `start` / `stop` /
// `update` / `uninstall` once that service exists. Everything runs in a temp HOME with injected deps: a
// stateful fake `launchctl` (loaded or not, ports held or free), so no real launchd job is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../lib/layout');
const SU = require('../lib/service-unit');
const IS = require('../lib/install-service');
const { update, uninstall } = require('../lib/lifecycle');
const { main } = require('../bin/create-memda');
const { fakeDeps, tmpDir } = require('./helpers');
const { CURRENT } = require('../lib/brand');

// Nothing listens here, so the CLI's restart gate reads `no_ctm` and proceeds. Never 3456/3457.
const PORT = 49971;

// An install as `create-memda install` leaves it: <root>/source holding a CTM tree, the marker beside it,
// one plugin recorded in plugins/. HOME is a temp dir of its own.
function installFixture(t, { running = false } = {}) {
  const base = tmpDir(t);
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const layout = L.resolveLayout({ flags: { dir: path.join(base, 'inst') }, env: {}, home, cwd: base });
  const ctm = path.join(layout.source, 'packages', 'ctm');
  fs.mkdirSync(path.join(ctm, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(ctm, 'server.js'), '// server\n');
  fs.writeFileSync(path.join(ctm, SU.ENTRY_CANDIDATES[0]), '// service entry\n');
  fs.mkdirSync(path.join(layout.source, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(layout.source, 'package.json'), '{"name":"memda","engines":{"node":">=24.22.0"}}\n');
  L.writeMarker(layout, { status: 'installed', port: PORT, dataDir: layout.dataDir, installedAt: '2026-01-01T00:00:00.000Z' }, fs);

  // The fake launchd: one job, loaded or not; a loaded job holds the instance ports and answers health.
  const state = { loaded: false, listening: false };
  const f = fakeDeps({ home, cwd: base });
  f.deps.home = home;
  f.deps.uid = 501;
  f.deps.httpGet = async () => (state.listening ? 200 : 0);
  f.deps.isPortFree = async () => !state.listening;
  const inner = f.deps.run;
  f.deps.run = (cmd, args, opts) => {
    if (cmd === 'launchctl') {
      f.calls.run.push([cmd, ...args]);
      if (args[0] === 'print') return state.loaded ? { status: 0, stdout: 'state = running\n', stderr: '' } : { status: 113, stdout: '', stderr: `Could not find service "${args[1]}"` };
      if (args[0] === 'bootout') { const was = state.loaded; Object.assign(state, { loaded: false, listening: false }); return was ? { status: 0, stdout: '', stderr: '' } : { status: 3, stdout: '', stderr: 'No such process' }; }
      if (args[0] === 'bootstrap') { Object.assign(state, { loaded: true, listening: true }); return { status: 0, stdout: '', stderr: '' }; }
      return { status: 0, stdout: '', stderr: '' };
    }
    return inner(cmd, args, opts);
  };
  if (running) {
    f.alive.add(4242);
    fs.mkdirSync(layout.runDir, { recursive: true });
    fs.writeFileSync(layout.pidFile, JSON.stringify({ pid: 4242, port: PORT }));
  }
  return { base, home, layout, state, ...f };
}

const launchctlCalls = (calls) => calls.run.filter((c) => c[0] === 'launchctl' && c[1] !== 'print').map((c) => c.slice(0, 2).join(' '));

test('installForCheckout recognises only an install source/ with a finished marker', (t) => {
  const s = installFixture(t);
  const found = IS.installForCheckout(s.layout.source, { home: s.home });
  assert.equal(found.layout.root, s.layout.root);
  assert.equal(found.layout.dataDir, s.layout.dataDir);
  assert.equal(found.marker.port, PORT);
  assert.equal(IS.installForCheckout(s.layout.root, { home: s.home }), null, 'the root itself is not a checkout');
  assert.equal(IS.installForCheckout(path.join(s.base, 'other', 'source'), { home: s.home }), null, 'no marker, no install');
  L.writeMarker(s.layout, { status: 'installing', port: PORT, dataDir: s.layout.dataDir });
  assert.throws(() => IS.installForCheckout(s.layout.source, { home: s.home }), /unfinished install/);
});

test('the install env is the one `start` uses, minus inherited values and the keys the definition owns', (t) => {
  const s = installFixture(t);
  const env = IS.installServiceEnv(s.layout, PORT);
  assert.equal(env.MEMDA_INSTALL_ROOT, s.layout.root);
  assert.equal(env.CTM_DATA_DIR, s.layout.dataDir);
  assert.equal(env.MEMDA_DATA_DIR, s.layout.dataDir);
  assert.equal(env.MEMDA_PORT, String(PORT + 1));
  assert.equal(env.MEMDA_PLUGINS_CONFIG, path.join(s.layout.pluginsDir, 'config.json'));
  assert.equal(env.MEMDA_PLUGINS_PATH, s.layout.pluginsDir);
  for (const key of IS.DEFINITION_OWNED_KEYS) assert.equal(env[key], undefined, key);
  // Nothing inherited: no secret from the caller's environment can reach the plist.
  // (CTM_TLS_KEY is `start`'s own empty override, never a value.)
  assert.deepEqual(Object.entries(env).filter(([k, v]) => /KEY|TOKEN$|SECRET/.test(k) && v !== ''), []);
});

test('the plist for an install carries its env; a plain checkout plist is unchanged', (t) => {
  const s = installFixture(t);
  const base = { platform: 'darwin', home: s.home, checkout: s.layout.source, nodeBin: '/opt/node/bin/node', port: PORT, uid: 501 };
  const plain = SU.planServiceInstall(base);
  const withInstall = SU.planServiceInstall({ ...base, install: { root: s.layout.root, env: IS.installServiceEnv(s.layout, PORT) } });
  const plistOf = (plan) => plan.files.find((f) => f.path.endsWith('.plist')).content;
  assert.doesNotMatch(plistOf(plain), /MEMDA_INSTALL_ROOT/);
  const text = plistOf(withInstall);
  for (const [key, value] of [['MEMDA_INSTALL_ROOT', s.layout.root], ['CTM_DATA_DIR', s.layout.dataDir], ['MEMDA_PLUGINS_CONFIG', path.join(s.layout.pluginsDir, 'config.json')]]) {
    assert.ok(text.includes(`<key>${key}</key>\n    <string>${value}</string>`), key);
  }
  assert.equal(text.match(/<key>CTM_PORT<\/key>/g).length, 1, 'CTM_PORT is rendered once');
  assert.match(text, /<key>CTM_MANAGED_BY_LAUNCHD<\/key>\n {4}<string>1<\/string>/);
  assert.equal(text.match(/<key>CTM_MANAGED_BY_LAUNCHD<\/key>/g).length, 1);
  assert.deepEqual(withInstall.manifest.install, { root: s.layout.root });
  // The linux unit carries the same env.
  const unit = SU.planServiceInstall({ ...base, platform: 'linux', install: { root: s.layout.root, env: IS.installServiceEnv(s.layout, PORT) } }).files[0].content;
  assert.match(unit, new RegExp(`^Environment=MEMDA_INSTALL_ROOT=${s.layout.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
});

test('service --install, stop, update, start and uninstall work together for an install', async (t) => {
  const s = installFixture(t);
  // (a) install the job: the marker's port is used, the plist carries the install env, the job is loaded.
  assert.equal(await main(['service', '--checkout', s.layout.source, '--home', s.home], s.deps), 0, s.calls.logs.join('\n'));
  assert.equal(s.state.loaded, true);
  const plist = path.join(s.home, 'Library', 'LaunchAgents', `${CURRENT.serviceLabel}.plist`);
  const text = fs.readFileSync(plist, 'utf8');
  assert.ok(text.includes(`<string>${PORT}</string>`), 'the marker port, not the default');
  assert.ok(text.includes(`<key>MEMDA_INSTALL_ROOT</key>\n    <string>${s.layout.root}</string>`));
  assert.ok(IS.installedJobFor(s.deps, s.layout), 'the manifest names this install');

  // `status` reports the job, not the (absent) pid file.
  s.calls.logs.length = 0;
  assert.equal(await main(['status', '--dir', s.layout.root], s.deps), 0);
  assert.match(s.calls.logs.join('\n'), new RegExp(`^running pid=- service=${CURRENT.serviceLabel.replace(/\./g, '\\.')} `));

  // `start` on a running job does not spawn a second CTM.
  s.calls.logs.length = 0;
  assert.equal(await main(['start', '--dir', s.layout.root], s.deps), 0);
  assert.match(s.calls.logs.join('\n'), /^Already running/);
  assert.equal(s.calls.spawn.length, 0);

  // (e) `stop` writes the sentinel, boots the job out, returns with the ports free and signals no pid.
  s.calls.run.length = 0;
  s.calls.logs.length = 0;
  assert.equal(await main(['stop', '--dir', s.layout.root], s.deps), 0);
  assert.equal(s.state.loaded, false);
  assert.equal(s.state.listening, false);
  assert.ok(fs.existsSync(SU.sentinelPath(s.home)), 'the no-respawn sentinel keeps the recovery helper away');
  assert.deepEqual(launchctlCalls(s.calls), ['launchctl bootout']);
  assert.deepEqual(s.calls.kill, []);
  assert.match(s.calls.logs.join('\n'), /^Stopped \(service /);

  // (f) `update` succeeds with the service installed and stopped.
  await update(s.deps, { layout: s.layout, flags: { source: s.layout.source } }).catch((error) => {
    // A --source update copies a git checkout; this fixture is not one. Only the service guard matters here.
    assert.doesNotMatch(error.message, /still loaded|stop the service first/);
  });

  // `start` clears the sentinel and loads the job again.
  s.calls.run.length = 0;
  assert.equal(await main(['start', '--dir', s.layout.root], s.deps), 0);
  assert.equal(s.state.loaded, true);
  assert.equal(fs.existsSync(SU.sentinelPath(s.home)), false);
  assert.deepEqual(launchctlCalls(s.calls), ['launchctl bootstrap']);
  assert.equal(s.calls.spawn.length, 0, 'no `npm start` beside the job');

  // `uninstall` of the install refuses while its service is installed.
  await main(['stop', '--dir', s.layout.root], s.deps);
  await assert.rejects(uninstall(s.deps, { layout: s.layout, flags: { yes: true } }), /a service is installed for .*service --checkout .* --uninstall/);
  assert.ok(fs.existsSync(s.layout.source));

  // (g) `service --uninstall` removes what it wrote; the install's own start/stop are back to the pid file.
  assert.equal(await main(['service', '--checkout', s.layout.source, '--home', s.home, '--uninstall'], s.deps), 0, s.calls.logs.join('\n'));
  assert.equal(fs.existsSync(plist), false);
  assert.equal(IS.installedJobFor(s.deps, s.layout), null);
});

test('service --install refuses while the install runs from `create-memda start`', async (t) => {
  const s = installFixture(t, { running: true });
  assert.equal(await main(['service', '--checkout', s.layout.source, '--home', s.home], s.deps), 1);
  assert.match(s.calls.logs.join('\n'), /running outside a service; stop it first/);
  assert.deepEqual(launchctlCalls(s.calls), []);
});

test('service --install refuses, naming both ABIs, when no usable Node matches the node_modules ABI', async (t) => {
  const s = installFixture(t);
  L.writeMarker(s.layout, { status: 'installed', port: PORT, dataDir: s.layout.dataDir, installedAt: '2026-01-01T00:00:00.000Z',
    nodePath: path.join(s.base, 'gone', 'node'), nodeAbi: '999' }, fs);
  assert.equal(await main(['service', '--checkout', s.layout.source, '--home', s.home], s.deps), 1);
  assert.match(s.calls.logs.join('\n'), /built for Node ABI 999[\s\S]*is ABI 141/);
  assert.deepEqual(launchctlCalls(s.calls), []);
});

test('stop waits for the ports and refuses, naming them, when they never free', async (t) => {
  const s = installFixture(t);
  assert.equal(await main(['service', '--checkout', s.layout.source, '--home', s.home], s.deps), 0);
  s.deps.isPortFree = async () => false; // a daemon that never lets go
  const job = IS.installedJobFor(s.deps, s.layout);
  await assert.rejects(IS.stopInstalledJob(s.deps, s.layout, { port: PORT }, job, { timeoutSeconds: 2 }), new RegExp(`ports ${PORT}, .* still in use`));
});

test('without a service manifest for this install, start/stop keep the pid-file path', (t) => {
  const s = installFixture(t);
  assert.equal(IS.installedJobFor(s.deps, s.layout), null);
  assert.equal(IS.installedJobFor({ ...s.deps, platform: 'linux' }, s.layout), null);
});

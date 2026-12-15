'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../lib/layout');
const S = require('../lib/service');
const { fakeDeps, tmpDir } = require('./helpers');

function setup(t, overrides = {}) {
  const base = tmpDir(t);
  const layout = L.resolveLayout({ flags: { dir: path.join(base, 'inst') }, env: {}, home: base, cwd: base });
  fs.mkdirSync(path.join(layout.source, 'node_modules'), { recursive: true });
  const marker = { port: 7556, dataDir: layout.dataDir };
  const f = fakeDeps(overrides);
  return { base, layout, marker, ...f };
}

test('the service environment drops inherited CTM/Memda settings and pins ports and data dir', () => {
  const layout = { dataDir: '/d', pluginsDir: '/r/plugins' };
  const env = S.buildServiceEnv({
    PATH: '/usr/bin', HOME: '/h', CTM_PORT: '5000', CTM_PROCESS_ROLE: 'primary', MEMDA_API_TOKEN: 'secret', MEMDA_PROCESS_ROLE: 'memda-daemon',
    MEMDA_PLUGINS_CONFIG: '/x', MEMDA_MCP_AUTO_CONFIG: '0', OAUTH_PROXY_PORT: '1', DEV_CTM_PORT: '9', ANTHROPIC_API_KEY: 'keep',
  }, layout, 7556, '/opt/node/bin');
  assert.equal(env.CTM_PORT, '7556');
  assert.equal(env.MEMDA_PORT, '7557');
  assert.equal(env.OAUTH_PROXY_PORT, '7558');
  assert.equal(env.MEMDA_MCP_GATEWAY_PORT, '7560');
  assert.equal(env.MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE, '/d/live-data/mcp-gateway-admin-7560.token');
  assert.equal(env.MEMDA_MCP_GATEWAY_CONFIG, '/d/mcp-gateway.json', 'the gateway config is the install\'s own, never ~/.memda');
  assert.equal(env.MEMDA_MCP_GATEWAY_SURVIVE, '0', 'stop must not strand the gateway on n+4');
  assert.equal(env.CTM_DATA_DIR, '/d');
  assert.equal(env.MEMDA_DATA_DIR, '/d');
  assert.equal(env.CTM_PROCESS_ROLE, undefined);
  assert.equal(env.MEMDA_API_TOKEN, undefined);
  assert.equal(env.MEMDA_PROCESS_ROLE, undefined);
  assert.equal(env.MEMDA_PLUGINS_CONFIG, '/r/plugins/config.json', 'an inherited value is replaced by the install\'s own plugin config');
  assert.equal(env.MEMDA_PLUGINS_PATH, '/r/plugins');
  assert.equal(env.DEV_CTM_PORT, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, 'keep');
  assert.equal(env.MEMDA_MCP_AUTO_CONFIG, '0', 'the documented opt-out survives');
  assert.equal(env.HOME, '/h');
  assert.ok(env.PATH.startsWith('/opt/node/bin:'));
});

test('start launches `npm start` in the source dir and waits for both health endpoints', async (t) => {
  const s = setup(t);
  let up = false;
  s.deps.httpGet = async (url) => (up ? 200 : 0);
  const origSpawn = s.deps.spawnDetached;
  s.deps.spawnDetached = (...a) => { up = true; return origSpawn(...a); };
  const st = await S.startService(s.deps, s.layout, s.marker, { waitSeconds: 10 });
  assert.equal(st.running, true);
  assert.equal(s.calls.spawn.length, 1);
  assert.deepEqual([s.calls.spawn[0].cmd, ...s.calls.spawn[0].args], ['npm', 'start', '--silent']);
  assert.equal(s.calls.spawn[0].cwd, s.layout.source);
  assert.equal(s.calls.spawn[0].env.CTM_PORT, '7556');
  assert.equal(s.calls.spawn[0].env.MEMDA_INSTALL_ROOT, s.layout.root);
  assert.equal(JSON.parse(fs.readFileSync(s.layout.pidFile, 'utf8')).pid, 4242);
  assert.ok(fs.existsSync(s.layout.dataDir));
});

test('start refuses busy ports without launching anything', async (t) => {
  const s = setup(t, { isPortFree: async (p) => p !== 7558 });
  await assert.rejects(S.startService(s.deps, s.layout, s.marker), /port\(s\) 7558 already in use/);
  assert.equal(s.calls.spawn.length, 0);
});

test('start refuses a busy MCP gateway port (n+4)', async (t) => {
  const s = setup(t, { isPortFree: async (p) => p !== 7560 });
  await assert.rejects(S.startService(s.deps, s.layout, s.marker), /port\(s\) 7560 already in use/);
  assert.equal(s.calls.spawn.length, 0);
});

test('start fails clearly when the service never becomes healthy', async (t) => {
  const s = setup(t);
  await assert.rejects(S.startService(s.deps, s.layout, s.marker, { waitSeconds: 3 }), /did not become healthy/);
});

test('start is a no-op when already running; stop uses the repo stop script then the process group', async (t) => {
  const s = setup(t, { httpGet: async () => 200 });
  s.alive.add(4242);
  fs.mkdirSync(s.layout.runDir, { recursive: true });
  fs.writeFileSync(s.layout.pidFile, JSON.stringify({ pid: 4242, port: 7556 }));
  const st = await S.startService(s.deps, s.layout, s.marker);
  assert.equal(st.alreadyRunning, true);
  assert.equal(s.calls.spawn.length, 0);

  const r = await S.stopService(s.deps, s.layout, s.marker);
  assert.equal(r.stopped, true);
  assert.deepEqual(s.calls.run.filter((c) => c[0] === 'npm'), [['npm', 'run', '--silent', 'stop']]);
  assert.deepEqual(s.calls.kill, [[4242, 'SIGTERM']]);
  assert.equal(fs.existsSync(s.layout.pidFile), false);
});

test('a stale pid file (dead pid, or a pid that is not our group leader) is never signalled', async (t) => {
  const s = setup(t);
  fs.mkdirSync(s.layout.runDir, { recursive: true });
  fs.writeFileSync(s.layout.pidFile, JSON.stringify({ pid: 4242, port: 7556 }));
  assert.deepEqual(await S.stopService(s.deps, s.layout, s.marker), { stopped: false, reason: 'not running' });

  const reused = setup(t, { run: (c, a) => (c === 'ps' ? { status: 0, stdout: '1\n' } : { status: 0, stdout: '' }) });
  reused.alive.add(4242);
  fs.mkdirSync(reused.layout.runDir, { recursive: true });
  fs.writeFileSync(reused.layout.pidFile, JSON.stringify({ pid: 4242, port: 7556 }));
  assert.equal((await S.stopService(reused.deps, reused.layout, reused.marker)).stopped, false);
  assert.equal(reused.calls.kill.length, 0);
});

test('start refuses a marker port whose n+4 exceeds 65535, naming the limit', async (t) => {
  const s = setup(t);
  await assert.rejects(S.startService(s.deps, s.layout, { ...s.marker, port: 65532 }), /n\+4 must be <= 65535/);
  await assert.rejects(S.startService(s.deps, s.layout, { ...s.marker, port: 'x' }), /n\+4 must be <= 65535/);
  assert.equal(s.calls.spawn.length, 0);
  const ok = await S.startService(s.deps, s.layout, { ...s.marker, port: 65531 }, { noWait: true });
  assert.equal(ok.port, 65531);
});

test('start refuses, spawning nothing, when node_modules were built for another Node ABI', async (t) => {
  const s = setup(t); // the invoking Node is ABI 141 (fakeDeps)
  const marker = { ...s.marker, nodePath: path.join(s.base, 'gone', 'node'), nodeAbi: '147' };
  await assert.rejects(S.startService(s.deps, s.layout, marker, { noWait: true }), (e) => {
    assert.match(e.message, /built for Node ABI 147/);
    assert.match(e.message, /is ABI 141/);
    assert.match(e.message, /create-memda update/);
    return true;
  });
  assert.equal(s.calls.spawn.length, 0);
  assert.equal(fs.existsSync(s.layout.pidFile), false);
});

test('start runs CTM with the recorded Node when the invoking Node has another ABI', async (t) => {
  const s = setup(t);
  const recorded = path.join(s.base, 'node-recorded', 'bin', 'node');
  fs.mkdirSync(path.dirname(recorded), { recursive: true });
  fs.writeFileSync(recorded, '');
  const baseRun = s.deps.run;
  s.deps.run = (cmd, args) => (cmd === recorded ? { status: 0, stdout: '147\n' } : baseRun(cmd, args));
  await S.startService(s.deps, s.layout, { ...s.marker, nodePath: recorded, nodeAbi: '147' }, { noWait: true });
  assert.equal(s.calls.spawn.length, 1);
  assert.ok(s.calls.spawn[0].env.PATH.startsWith(`${path.dirname(recorded)}:`), s.calls.spawn[0].env.PATH);
});

test('start refuses when the recorded Node was replaced in place by one with another ABI', async (t) => {
  const s = setup(t);
  const recorded = path.join(s.base, 'node-recorded', 'bin', 'node');
  fs.mkdirSync(path.dirname(recorded), { recursive: true });
  fs.writeFileSync(recorded, '');
  const baseRun = s.deps.run;
  s.deps.run = (cmd, args) => (cmd === recorded ? { status: 0, stdout: '150\n' } : baseRun(cmd, args));
  await assert.rejects(S.startService(s.deps, s.layout, { ...s.marker, nodePath: recorded, nodeAbi: '147' }, { noWait: true }),
    /built for Node ABI 147 \(recorded Node: .*now ABI 150\).*is ABI 141/);
  assert.equal(s.calls.spawn.length, 0);
});

test('start uses the invoking Node when it matches the recorded ABI, and when the marker predates the record', async (t) => {
  const s = setup(t);
  await S.startService(s.deps, s.layout, { ...s.marker, nodePath: path.join(s.base, 'gone', 'node'), nodeAbi: '141' }, { noWait: true });
  assert.ok(s.calls.spawn[0].env.PATH.startsWith('/opt/node/bin:'));
  fs.rmSync(s.layout.pidFile);
  const legacy = setup(t);
  await S.startService(legacy.deps, legacy.layout, legacy.marker, { noWait: true });
  assert.ok(legacy.calls.spawn[0].env.PATH.startsWith('/opt/node/bin:'));
});
